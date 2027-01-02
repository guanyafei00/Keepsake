// V09-03 同步引擎：本地目录 / WebDAV 双目标，同步元数据（标签·星标·笔记·收藏夹·保存的搜索）。
// 设计口径（对齐排期验收标准「双端改同一标签冲突可解释；断网重连不丢数据」）：
//   - 只同步元数据，媒体文件不入同步范围（媒体可选为后续工单）。
//   - 快照格式：JSON（schema 版本 + 设备 ID + 条目集合），文件名 keepsake-sync.json。
//   - 合并规则（默认 merge 策略）：
//       标签：并集（双端各加各的，不丢）；来源语义随条目带出（auto/manual 手动优先）
//       星标：并集（任一端收藏即收藏）
//       笔记：按 updated 时间戳较新者胜；双方都更新过且内容不同 → 记为冲突并在报告里说明取舍
//       收藏夹 / 保存的搜索：按名称并集
//     冲突策略可配：merge（默认）/ local（一律以本地为准）/ remote（一律以远端为准）。
//   - 远端不可达：返回错误但不动本地数据（断网重连后再跑，不丢数据）。
//   - 应用远端合并结果时只做幂等增量：先比对本地现状，只写真正缺失/不同的项。
//   - 笔记时间戳保真：应用远端笔记时写回其原 updated，不盖本地当前时间——
//     否则本地被"刷新"成比远端更新的时间戳，下一轮远端的真实新修改永远判为更旧，
//     远端修改再也拉不下来（单向锁死）。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SCHEMA = 1;
const SYNC_FILE = 'keepsake-sync.json';
let _cfg = null;
function configure(c) { _cfg = c || _cfg; }
function cfgOk() { return !!(_cfg && _cfg.tags && typeof _cfg.tags.data === 'function'); }

// ---------- 本地现状视图（供幂等应用与来源判断） ----------

// 把 tags.data() 归一化成「应用前现状」，供 applySnapshot 做差量比对。
// 兼容两种 notes 形态：真实实现给对象 {key: text} + notesFull 数组；旧 mock 给数组。
function localView() {
  const t = _cfg.tags;
  const d = t.data();
  const tagIdByName = new Map();
  const nameByTagId = new Map();
  for (const tg of (d.tags || [])) { tagIdByName.set(tg.name, tg.id); nameByTagId.set(Number(tg.id), tg.name); }
  // 已指派：entryKey → Set(标签名)
  const assigned = {};
  for (const [key, ids] of Object.entries(d.entryTags || {})) {
    const set = new Set();
    for (const id of ids || []) {
      const n = nameByTagId.get(Number(id));
      if (n) set.add(n);
    }
    assigned[key] = set;
  }
  // 来源：entryKey → {标签名: source}（真实实现提供 entryTagSources；无则按 manual 兜底）
  let srcMap = {};
  try { if (typeof t.entryTagSources === 'function') srcMap = t.entryTagSources() || {}; } catch (e) { srcMap = {}; }
  // 笔记：entryKey → {text, updated}
  const notes = {};
  const full = Array.isArray(d.notesFull) ? d.notesFull : null;
  if (full) {
    for (const n of full) if (n && n.key) notes[n.key] = { text: String(n.note || ''), updated: Number(n.updated || 0) };
  } else if (d.notes && !Array.isArray(d.notes)) {
    for (const [k, v] of Object.entries(d.notes)) notes[k] = { text: String(v || ''), updated: 0 };
  } else if (Array.isArray(d.notes)) {
    for (const n of d.notes) if (n && n.key) notes[n.key] = { text: String(n.note || ''), updated: Number(n.updated || 0) };
  }
  return {
    tags: d.tags || [],
    tagIdByName,
    assigned,
    sources: srcMap,
    notes,
    stars: new Set(d.stars || []),
    collNames: new Set((d.collections || []).map(c => c.name)),
    searchNames: new Set((d.searches || []).map(s => s.name)),
    tagColorOf: (name) => {
      const tg = (d.tags || []).find(x => x.name === name);
      return tg ? (tg.color || '') : '';
    },
  };
}

// ---------- 快照 ----------

// 由 tags 模块导出快照 → 归一化为「条目名 → 状态」的可合并结构
function localSnapshot() {
  const d = _cfg.tags.data();
  const id2name = new Map();
  for (const t of (d.tags || [])) id2name.set(Number(t.id), t.name);
  const entries = {};
  const touch = (key) => { if (!entries[key]) entries[key] = { key, tags: [], tagSources: {}, star: false, note: null, updated: 0 }; return entries[key]; };
  for (const [key, ids] of Object.entries(d.entryTags || {})) {
    const e = touch(key);
    for (const id of ids || []) { const n = id2name.get(Number(id)); if (n && !e.tags.includes(n)) e.tags.push(n); }
  }
  for (const key of (d.stars || [])) touch(key).star = true;
  // 笔记：优先用带时间戳的 notesFull（V09-03 新增）；兼容 allNotes 的对象形态 {key: text}（无时间戳 → 0）
  const noteList = Array.isArray(d.notesFull)
    ? d.notesFull
    : (d.notes && !Array.isArray(d.notes) ? Object.entries(d.notes).map(([k, v]) => ({ key: k, note: v, updated: 0 })) : (d.notes || []));
  for (const n of noteList) {
    if (!n) continue;
    const e = touch(n.key);
    e.note = { text: String(n.note || ''), updated: Number(n.updated || 0) };
    if (Number(n.updated || 0) > e.updated) e.updated = Number(n.updated || 0);
  }
  // 指派来源（auto/manual）：随条目带出，避免同步时把自动标签污染成手动
  let srcMap = {};
  try { if (typeof _cfg.tags.entryTagSources === 'function') srcMap = _cfg.tags.entryTagSources() || {}; } catch (e) { srcMap = {}; }
  for (const [key, e] of Object.entries(entries)) {
    const per = srcMap[key] || {};
    for (const name of e.tags) e.tagSources[name] = per[name] === 'auto' ? 'auto' : 'manual';
  }
  // 标签级来源：全部指派都是自动 → auto（否则 manual）
  const tagSrc = {};
  for (const [key, e] of Object.entries(entries)) {
    for (const name of e.tags) {
      const s = e.tagSources[name] || 'manual';
      tagSrc[name] = (tagSrc[name] === 'manual' || s === 'manual') ? 'manual' : 'auto';
    }
  }
  return {
    schema: SCHEMA,
    device: String(_cfg.deviceId || 'unknown'),
    updatedAt: Date.now(),
    entries,
    tags: (d.tags || []).map(t => ({ name: t.name, color: t.color || '', source: tagSrc[t.name] || 'manual' })),
    collections: (d.collections || []).map(c => ({ name: c.name })),
    searches: (d.searches || []).map(s => ({ name: s.name, filter: s.filter || null })),
  };
}

function normSnap(s) {
  if (!s || typeof s !== 'object') return null;
  if (Number(s.schema) !== SCHEMA) return null;
  const entries = {};
  for (const [key, v] of Object.entries(s.entries || {})) {
    if (!v || typeof v !== 'object') continue;
    const sources = {};
    if (v.tagSources && typeof v.tagSources === 'object') {
      for (const [n, src] of Object.entries(v.tagSources)) sources[n] = src === 'auto' ? 'auto' : 'manual';
    }
    entries[key] = {
      key,
      tags: Array.isArray(v.tags) ? v.tags.filter(x => typeof x === 'string') : [],
      tagSources: sources,
      star: !!v.star,
      note: v.note && typeof v.note === 'object' ? { text: String(v.note.text || ''), updated: Number(v.note.updated || 0) } : null,
      updated: Number(v.updated || 0),
    };
    // 旧快照（无 tagSources）：标签按 manual 处理（与旧行为一致）
    for (const n of entries[key].tags) if (!sources[n]) sources[n] = 'manual';
  }
  return {
    schema: SCHEMA,
    device: String(s.device || 'unknown'),
    updatedAt: Number(s.updatedAt || 0),
    entries,
    tags: Array.isArray(s.tags) ? s.tags.filter(t => t && t.name) : [],
    collections: Array.isArray(s.collections) ? s.collections.filter(c => c && c.name) : [],
    searches: Array.isArray(s.searches) ? s.searches.filter(x => x && x.name) : [],
  };
}

// ---------- 合并 ----------

function union(a, b) { return [...new Set([...(a || []), ...(b || [])])]; }

// 合并两份快照 → { merged, conflicts[] }
function mergeSnapshots(local, remote, policy) {
  const pol = policy === 'local' || policy === 'remote' ? policy : 'merge';
  const L = local || { entries: {}, tags: [], collections: [], searches: [] };
  const R = remote || { entries: {}, tags: [], collections: [], searches: [] };
  const conflicts = [];
  const entries = {};

  const keys = union(Object.keys(L.entries || {}), Object.keys(R.entries || {}));
  for (const key of keys) {
    const l = L.entries[key], r = R.entries[key];
    if (l && !r) { entries[key] = l; continue; }
    if (r && !l) { entries[key] = r; continue; }
    const both = { key, tags: [], tagSources: {}, star: false, note: null, updated: Math.max(l.updated || 0, r.updated || 0) };
    // 标签：并集（merge/local/remote 一致保留；remote 策略也保留本地标签——标签是集合语义，删标签走显式操作）
    both.tags = union(l.tags, r.tags);
    // 来源语义：手动优先（任一端是手动指派即按手动处理，不因同步把自动标签降级）
    for (const n of both.tags) {
      const ls = (l.tagSources && l.tagSources[n]) || 'manual';
      const rs = (r.tagSources && r.tagSources[n]) || 'manual';
      both.tagSources[n] = (ls === 'manual' || rs === 'manual') ? 'manual' : 'auto';
    }
    both.star = l.star || r.star;
    // 笔记：时间戳较新者胜
    const ln = l.note, rn = r.note;
    if (ln && rn) {
      if (ln.text === rn.text) both.note = { text: ln.text, updated: Math.max(ln.updated || 0, rn.updated || 0) };
      else if (pol === 'local') { both.note = ln; conflicts.push({ key, field: 'note', policy: 'local', reason: '按策略保留本地笔记', local: ln.text, remote: rn.text }); }
      else if (pol === 'remote') { both.note = rn; conflicts.push({ key, field: 'note', policy: 'remote', reason: '按策略保留远端笔记', local: ln.text, remote: rn.text }); }
      else if (Number(ln.updated || 0) > Number(rn.updated || 0)) { both.note = ln; conflicts.push({ key, field: 'note', policy: 'merge', reason: '本地笔记更新时间较新，采用本地', local: ln.text, remote: rn.text }); }
      else if (Number(rn.updated || 0) > Number(ln.updated || 0)) { both.note = rn; conflicts.push({ key, field: 'note', policy: 'merge', reason: '远端笔记更新时间较新，采用远端', local: ln.text, remote: rn.text }); }
      else {
        // 时间戳相同但内容不同：无法判定——按策略，并在报告里明确说明
        const keep = pol === 'remote' ? rn : ln;
        both.note = keep;
        conflicts.push({ key, field: 'note', policy: pol === 'merge' ? 'local' : pol, reason: '双方笔记更新时间相同但内容不同，无法判定新旧，按策略取舍', local: ln.text, remote: rn.text });
      }
    } else both.note = ln || rn;
    entries[key] = both;
  }

  const merged = {
    schema: SCHEMA,
    device: String((local && local.device) || 'unknown'),
    updatedAt: Date.now(),
    entries,
    tags: union((L.tags || []).map(t => t.name), (R.tags || []).map(t => t.name)).map(name => {
      const t = (L.tags || []).find(x => x.name === name) || (R.tags || []).find(x => x.name === name) || { name };
      // 标签级来源：任一端为 manual 即 manual
      const ls = (L.tags || []).find(x => x.name === name);
      const rs = (R.tags || []).find(x => x.name === name);
      const src = (ls && ls.source === 'manual') || (rs && rs.source === 'manual') ? 'manual' : ((ls && ls.source) || (rs && rs.source) || 'manual');
      return { name: t.name, color: t.color || '', source: src };
    }),
    collections: union((L.collections || []).map(c => c.name), (R.collections || []).map(c => c.name)).map(name => ({ name })),
    searches: union((L.searches || []).map(s => s.name), (R.searches || []).map(s => s.name)).map(name => {
      const s = (L.searches || []).find(x => x.name === name) || (R.searches || []).find(x => x.name === name) || { name };
      return { name, filter: s.filter || null };
    }),
  };
  return { merged, conflicts };
}

// ---------- 应用（幂等增量） ----------

// 把合并后的快照应用到本地（只补差，不删本地独有项）
function applySnapshot(snap) {
  const t = _cfg.tags;
  const applied = { tags: 0, notes: 0, stars: 0, collections: 0, searches: 0 };
  const view = localView();
  const tagIds = new Map(view.tagIdByName);
  // 快照里的标签定义（名称 → 颜色/来源）：新建标签时沿用远端颜色与来源
  const snapTags = new Map((snap.tags || []).map(x => [x.name, x]));
  const ensureTag = (name, source) => {
    if (tagIds.has(name)) return tagIds.get(name);
    const def = snapTags.get(name) || {};
    const r = t.createTag(name, def.color || '', source === 'auto' ? 'auto' : 'manual');
    if (r && r.ok !== false && r.id) { tagIds.set(name, r.id); return r.id; }
    const again = (t.listTags() || []).find(x => x.name === name);
    return again ? again.id : null;
  };
  // 指派：优先用不改写来源的 assignSource（保住 V08-06 自动标签语义）；无该 API 时退回 assign
  const assignTag = (tagId, key, source) => {
    if (typeof t.assignSource === 'function') return t.assignSource(tagId, [key], true, source);
    return t.assign(tagId, [key], true);
  };
  for (const [key, e] of Object.entries(snap.entries || {})) {
    const done = view.assigned[key] || new Set();
    for (const name of (e.tags || [])) {
      if (done.has(name)) continue;                       // 已指派 → 幂等跳过，不重复写不重复计数
      const id = ensureTag(name, (e.tagSources && e.tagSources[name]) || 'manual');
      if (!id) continue;
      const r = assignTag(id, key, (e.tagSources && e.tagSources[name]) || 'manual');
      if (r && r.ok !== false) { applied.tags++; done.add(name); }
    }
    if (e.star && !view.stars.has(key)) { const r = t.star([key], true); if (r && r.ok !== false) { applied.stars++; view.stars.add(key); } }
    if (e.note) {
      const cur = view.notes[key];
      // 内容相同 → 不写（保住本地 updated，避免把本地"刷新"成比远端更新的时间戳）。
      // 空文本＝远端清空笔记（tags.noteSet('') 实际删行）：必须写回，否则本地旧笔记残留，
      // 下一轮又被本地快照带出、远端清空永远同步不过来（V09 自查修复）。
      if ((!cur || cur.text !== e.note.text) && (e.note.text || cur)) {
        const r = t.noteSet(key, e.note.text, e.note.updated);
        if (r && r.ok !== false) { applied.notes++; view.notes[key] = { text: e.note.text, updated: e.note.updated }; }
      }
    }
  }
  for (const c of (snap.collections || [])) {
    if (view.collNames.has(c.name)) continue;
    const r = t.collCreate(c.name);
    if (r && r.ok !== false) { view.collNames.add(c.name); applied.collections++; }
  }
  for (const s of (snap.searches || [])) {
    if (view.searchNames.has(s.name)) continue;
    const r = t.searchSave(s.name, s.filter || null);
    if (r && r.ok !== false) { view.searchNames.add(s.name); applied.searches++; }
  }
  return applied;
}

// ---------- 目标（远端） ----------

// 本地目录目标
const localTarget = {
  kind: 'local',
  async read(dir) {
    const fp = path.join(path.resolve(dir), SYNC_FILE);
    try {
      const raw = await fs.promises.readFile(fp, 'utf8');
      return { ok: true, snapshot: JSON.parse(raw), file: fp };
    } catch (e) {
      if (e && e.code === 'ENOENT') return { ok: true, snapshot: null, file: fp, missing: true };
      return { ok: false, reason: '读取本地同步文件失败：' + String((e && e.message) || e) };
    }
  },
  async write(dir, snap) {
    const fp = path.join(path.resolve(dir), SYNC_FILE);
    try {
      await fs.promises.mkdir(path.dirname(fp), { recursive: true });
      await fs.promises.writeFile(fp, JSON.stringify(snap, null, 2), 'utf8');
      return { ok: true, file: fp };
    } catch (e) { return { ok: false, reason: '写入本地同步文件失败：' + String((e && e.message) || e) }; }
  },
};
// WebDAV 目标（PROPFIND 列目录 + GET 读 + PUT 写 + Basic 认证）
function webdavTarget(cfg) {
  const base = String(cfg.url || '').replace(/\/+$/, '');
  const file = cfg.file || SYNC_FILE;
  const auth = cfg.username ? 'Basic ' + Buffer.from(String(cfg.username) + ':' + String(cfg.password || '')).toString('base64') : '';
  const headers = (extra) => Object.assign({ 'User-Agent': 'Keepsake/0.9' }, extra || {}, auth ? { Authorization: auth } : {});
  return {
    kind: 'webdav',
    async read() {
      try {
        const r = await fetch(base + '/' + encodeURIComponent(file), { method: 'GET', headers: headers(), redirect: 'follow' });
        if (r.status === 404) return { ok: true, snapshot: null, missing: true };
        if (!r.ok) return { ok: false, reason: 'WebDAV 读取失败：HTTP ' + r.status + (r.status === 401 ? '（用户名或密码不对）' : '') };
        const txt = await r.text();
        let snap = null;
        try { snap = JSON.parse(txt); } catch (e) { return { ok: false, reason: '远端同步文件不是合法 JSON（可能被其他程序覆盖）' }; }
        return { ok: true, snapshot: snap };
      } catch (e) {
        return { ok: false, reason: 'WebDAV 无法连接：' + netHint(e) };
      }
    },
    async write(dir, snap) {
      try {
        const r = await fetch(base + '/' + encodeURIComponent(file), { method: 'PUT', headers: headers({ 'Content-Type': 'application/json' }), body: JSON.stringify(snap, null, 2) });
        if (!r.ok) return { ok: false, reason: 'WebDAV 写入失败：HTTP ' + r.status + (r.status === 401 ? '（用户名或密码不对）' : r.status === 409 ? '（目录不存在）' : '') };
        return { ok: true };
      } catch (e) {
        return { ok: false, reason: 'WebDAV 无法连接：' + netHint(e) };
      }
    },
  };
}

function netHint(e) {
  const m = String((e && e.message) || e);
  if (/ENOTFOUND|getaddrinfo|EAI_AGAIN/i.test(m)) return '域名解析失败（检查地址与网络）';
  if (/ECONNREFUSED/i.test(m)) return '连接被拒绝（服务未启动或端口不对）';
  if (/ETIMEDOUT/i.test(m)) return '连接超时（检查网络与代理）';
  return m.slice(0, 120);
}

// ---------- 主流程 ----------

function targetOf(cfg) {
  if (!cfg) return null;
  if (cfg.kind === 'webdav') {
    if (!String(cfg.url || '').trim()) return null;      // 未填地址 → 不构造目标（否则会往错误地址发请求）
    return webdavTarget(cfg);
  }
  // 本地目录目标：目录必须显式配置——path.resolve('') 会落到进程 CWD
  // （Electron 安装目录），曾导致未配置目标点同步时把同步文件写进程序目录。
  if (!String(cfg.dir || '').trim()) return null;
  return localTarget;
}

/** 执行一次同步：拉取 → 合并 → 应用本地 → 推送 → 返回报告 */
async function run(opts) {
  const o = opts || {};
  if (!cfgOk()) return { ok: false, reason: '同步模块未配置' };
  try { if (typeof _cfg.ensure === 'function') _cfg.ensure(); }
  catch (e) { return { ok: false, reason: '本机知识库不可用：' + String((e && e.message) || e).slice(0, 120) }; }
  const cfg = Object.assign({}, (_cfg.getSettings() || {}).sync || {}, o.target || {});
  const target = targetOf(cfg);
  if (!target) {
    const kind = cfg.kind === 'webdav' ? 'WebDAV' : '本地目录';
    return { ok: false, reason: '未配置同步目标（' + kind + '目标需要先填写' + (kind === 'WebDAV' ? '地址' : '目录') + '并保存）' };
  }
  const policy = o.policy || cfg.conflictPolicy || 'merge';

  const remoteRes = await target.read(cfg.dir || cfg.path || '');
  if (!remoteRes.ok) return { ok: false, reason: remoteRes.reason, stage: 'pull' };
  const remote = normSnap(remoteRes.snapshot);
  if (remoteRes.snapshot && !remote) return { ok: false, reason: '远端同步文件版本不兼容（schema 不是 ' + SCHEMA + '）', stage: 'pull' };

  const local = normSnap(localSnapshot());
  const { merged, conflicts } = mergeSnapshots(local, remote, policy);
  let applied = { tags: 0, notes: 0, stars: 0, collections: 0, searches: 0 };
  try { applied = applySnapshot(merged); }
  catch (e) { return { ok: false, reason: '写回本地失败：' + String((e && e.message) || e).slice(0, 120), stage: 'apply', conflicts }; }
  const writeRes = await target.write(cfg.dir || cfg.path || '', merged);
  if (!writeRes.ok) return { ok: false, reason: writeRes.reason, stage: 'push', conflicts };

  let pulled = 0, pushed = 0;
  for (const k of Object.keys(merged.entries)) {
    if (!local.entries[k]) pulled++;
    else if (JSON.stringify(local.entries[k]) !== JSON.stringify(merged.entries[k])) pushed++;
  }
  const report = {
    ok: true,
    device: merged.device,
    at: merged.updatedAt,
    entries: Object.keys(merged.entries).length,
    pulled, pushed,
    applied,
    conflicts,
    conflictSummary: conflicts.length ? '检测到 ' + conflicts.length + ' 处笔记冲突，已按「' + policy + '」策略处理' : '无冲突',
    target: target.kind,
  };
  try { _cfg.setSettings({ syncLast: { at: report.at, conflicts: conflicts.length, target: target.kind } }); } catch (e) {}
  if (_cfg.log) { try { _cfg.log('sync', '同步完成：拉取 ' + pulled + ' / 推送 ' + pushed + ' / 冲突 ' + conflicts.length); } catch (e) {} }
  return report;
}

function state() {
  const s = (_cfg && _cfg.getSettings ? _cfg.getSettings() : {}) || {};
  const c = s.sync || {};
  return {
    kind: c.kind || 'local',
    dir: c.dir || '',
    url: c.url || '',
    username: c.username || '',
    hasPassword: !!c.password,
    conflictPolicy: c.conflictPolicy || 'merge',
    last: s.syncLast || null,
  };
}

// 对外暴露的目标信息：绝不回传明文密码（渲染层只需知道"有没有配密码"）
function publicTarget(t) {
  const o = t || {};
  return {
    kind: o.kind || 'local',
    dir: o.dir || '',
    url: o.url || '',
    username: o.username || '',
    conflictPolicy: o.conflictPolicy || 'merge',
    hasPassword: !!o.password,
  };
}

function configureTarget(patch) {
  if (!cfgOk()) return { ok: false, reason: '同步模块未配置' };
  const s = _cfg.getSettings() || {};
  const cur = Object.assign({}, s.sync || {});
  const next = Object.assign({}, cur, patch || {});
  if (next.kind === 'local' && !next.dir) return { ok: false, reason: '本地目录目标需要填写目录路径' };
  if (next.kind === 'webdav' && !next.url) return { ok: false, reason: 'WebDAV 目标需要填写地址' };
  const r = _cfg.setSettings({ sync: next });
  if (r && r._saveOk === false) return { ok: false, reason: '保存失败：' + (r._saveError || '磁盘写入失败') };
  return { ok: true, target: publicTarget(next) };
}

module.exports = { configure, run, state, configureTarget, publicTarget, localSnapshot, mergeSnapshots, normSnap, applySnapshot, SCHEMA, SYNC_FILE, _crypto: crypto };
