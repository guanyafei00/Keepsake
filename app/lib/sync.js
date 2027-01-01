// V09-03 同步引擎：本地目录 / WebDAV 双目标，同步元数据（标签·星标·笔记·收藏夹·保存的搜索）。
// 设计口径（对齐排期验收标准「双端改同一标签冲突可解释；断网重连不丢数据」）：
//   - 只同步元数据，媒体文件不入同步范围（媒体可选为后续工单）。
//   - 快照格式：JSON（schema 版本 + 设备 ID + 条目集合），文件名 keepsake-sync.json。
//   - 合并规则（默认 merge 策略）：
//       标签：并集（双端各加各的，不丢）
//       星标：并集（任一端收藏即收藏）
//       笔记：按 updated 时间戳较新者胜；双方都更新过且内容不同 → 记为冲突并在报告里说明取舍
//       收藏夹 / 保存的搜索：按名称并集
//     冲突策略可配：merge（默认）/ local（一律以本地为准）/ remote（一律以远端为准）。
//   - 远端不可达：返回错误但不动本地数据（断网重连后再跑，不丢数据）。
//   - 应用远端合并结果时只做幂等增量（tags.applyMutation），不覆盖本地未同步的改动。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SCHEMA = 1;
const SYNC_FILE = 'keepsake-sync.json';
let _cfg = null;
function configure(c) { _cfg = c || _cfg; }
function cfgOk() { return !!(_cfg && _cfg.tags && typeof _cfg.tags.data === 'function'); }

// ---------- 快照 ----------

// 由 tags 模块导出快照 → 归一化为「条目名 → 状态」的可合并结构
function localSnapshot() {
  const d = _cfg.tags.data();
  const id2name = new Map();
  for (const t of (d.tags || [])) id2name.set(Number(t.id), t.name);
  const entries = {};
  const touch = (key) => { if (!entries[key]) entries[key] = { key, tags: [], star: false, note: null, updated: 0 }; return entries[key]; };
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
  return {
    schema: SCHEMA,
    device: String(_cfg.deviceId || 'unknown'),
    updatedAt: Date.now(),
    entries,
    tags: (d.tags || []).map(t => ({ name: t.name, color: t.color || '' })),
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
    entries[key] = {
      key,
      tags: Array.isArray(v.tags) ? v.tags.filter(x => typeof x === 'string') : [],
      star: !!v.star,
      note: v.note && typeof v.note === 'object' ? { text: String(v.note.text || ''), updated: Number(v.note.updated || 0) } : null,
      updated: Number(v.updated || 0),
    };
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
    const both = { key, tags: [], star: false, note: null, updated: Math.max(l.updated || 0, r.updated || 0) };
    // 标签：并集（merge/local/remote 一致保留；remote 策略也保留本地标签——标签是集合语义，删标签走显式操作）
    both.tags = union(l.tags, r.tags);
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
      return { name: t.name, color: t.color || '' };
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
  const tagIds = new Map();
  for (const tg of (t.listTags() || [])) tagIds.set(tg.name, tg.id);
  const ensureTag = (name) => {
    if (tagIds.has(name)) return tagIds.get(name);
    const r = t.createTag(name, '');
    if (r && r.ok !== false && r.id) { tagIds.set(name, r.id); return r.id; }
    const again = (t.listTags() || []).find(x => x.name === name);
    return again ? again.id : null;
  };
  for (const [key, e] of Object.entries(snap.entries || {})) {
    const ids = [];
    for (const name of (e.tags || [])) { const id = ensureTag(name); if (id) ids.push(id); }
    if (ids.length) { const r = t.assign(ids[0], [key], true); if (r && r.ok !== false) applied.tags++; }
    // 同一条目的其余标签也要挂上
    for (let i = 1; i < ids.length; i++) { const r = t.assign(ids[i], [key], true); if (r && r.ok !== false) applied.tags++; }
    if (e.star) { const r = t.star([key], true); if (r && r.ok !== false) applied.stars++; }
    if (e.note && e.note.text) { const r = t.noteSet(key, e.note.text); if (r && r.ok !== false) applied.notes++; }
  }
  const collNames = new Set((t.collList() || []).map(c => c.name));
  for (const c of (snap.collections || [])) {
    if (collNames.has(c.name)) continue;
    const r = t.collCreate(c.name);
    if (r && r.ok !== false) { collNames.add(c.name); applied.collections++; }
  }
  const searchNames = new Set((t.searchList() || []).map(s => s.name));
  for (const s of (snap.searches || [])) {
    if (searchNames.has(s.name)) continue;
    const r = t.searchSave(s.name, s.filter || null);
    if (r && r.ok !== false) { searchNames.add(s.name); applied.searches++; }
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
  if (cfg.kind === 'webdav') return webdavTarget(cfg);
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
  if (!target) return { ok: false, reason: '未配置同步目标' };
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

function configureTarget(patch) {
  if (!cfgOk()) return { ok: false, reason: '同步模块未配置' };
  const s = _cfg.getSettings() || {};
  const cur = Object.assign({}, s.sync || {});
  const next = Object.assign({}, cur, patch || {});
  if (next.kind === 'local' && !next.dir) return { ok: false, reason: '本地目录目标需要填写目录路径' };
  if (next.kind === 'webdav' && !next.url) return { ok: false, reason: 'WebDAV 目标需要填写地址' };
  const r = _cfg.setSettings({ sync: next });
  if (r && r._saveOk === false) return { ok: false, reason: '保存失败：' + (r._saveError || '磁盘写入失败') };
  return { ok: true, target: next };
}

module.exports = { configure, run, state, configureTarget, localSnapshot, mergeSnapshots, normSnap, applySnapshot, SCHEMA, SYNC_FILE, _crypto: crypto };
