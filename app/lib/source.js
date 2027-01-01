// 来源索引：媒体文件 → 来源链接/下载方式（订阅 or 单条）
// ArchiveItem 归档清单：源头(url)/何时抓(capturedAt)/应有(expectedFiles+expectedKnown)/
// 现有(actualFiles，复核时重 stat)/文件清单(files[].rp/size/verifiedAt/sha256 可选)。
// 1.7 archiveId = meta.contentId/archiveId 显式优先，否则规范化 URL（剥跟踪/敏感参数）；
//     expected 未知不反推（expectedFiles=null, expectedKnown=false）；目录产出展开为文件；
//     verifyArchive 复核存在性/大小（可选 sha256 真算）；淘汰计数显形（stats）。
// 1.4 remapOutDir：换 outDir 时来源索引键与清单相对路径重映射。
// 4.3 防抖合并写：record/recordArchive 默认防抖落盘，flush() 退出前强制落盘；
//     configure 先 flush 旧 pending 再切换/重读。
// 1.8 save/saveManifests/flush 返回结构化结果，失败经 onSaveError 显形。
const { atomicWrite, readJson } = require('./jsonfile');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const sstore = require('./sqlite_store');

let FILE = null;
let map = Object.create(null);   // P2 安全组② 空原型：迁移包键 __proto__ 不得污染 Object.prototype
const MAX = 20000;
let MFILE = null;
let OUTDIR = null;
let manifests = Object.create(null);   // 同上
// S1 第二增量：driver='sqlite' 时 source-index/manifests 行级落 SQLite（同一 DB 两表，k=索引键/archiveId）。
// JSON 文件只读保留为回滚快照（显式 flushJsonSnapshot() 刷新：before-quit/备份前）。
// 迁移口径：表空且 JSON 有货 → 无损导入；表非空 → DB 是主存储（JSON 视为过期快照不读）。失败如实回落 JSON。
let _dbIdx = null, _dbMan = null;
let _persistedIdx = new Map(), _persistedMan = new Map();   // SQLite 脏行增量写基线（k → JSON 串）
// 差异增量落库：entries 为当前全量 [k,obj]（顺序即 seq），只 UPSERT 变化的、只删消失的。
function _writeDelta(rows, persisted, entries) {
  const changed = []; const keep = new Set(); const next = new Map();
  for (let i = 0; i < entries.length; i++) {
    const k = entries[i][0], obj = entries[i][1];
    keep.add(k);
    let js; try { js = JSON.stringify(obj); } catch (e) { js = ''; }
    next.set(k, js);
    if (persisted.get(k) !== js) changed.push([k, obj, i]);
  }
  const removed = [];
  for (const k of persisted.keys()) if (!keep.has(k)) removed.push(k);
  const r = rows.reconcileDelta(changed, removed);
  return { rows: entries.length, r, next };
}
const MAX_ARCHIVES = 2000;
const MAX_FILES_PER_ARCHIVE = 5000;
let _evictedIndex = 0;
let _evictedArchives = 0;
let _lastSaveError = null;
let _onSaveError = null;
let _debounceMs = 500;
let _saveTimer = null;
let _dirtyIndex = false;
let _dirtyManifest = false;

function onSaveError(cb) { _onSaveError = typeof cb === 'function' ? cb : null; }
function lastSaveError() { return _lastSaveError; }
function _reportSaveError(e) {
  _lastSaveError = e;
  if (_onSaveError) { try { _onSaveError(e); } catch (e2) {} }
  return { ok: false, error: e, reason: e && e.message };
}
// P2 安全组② 原型污染：迁移包 archiveId/索引键可为 __proto__——普通对象上
// manifests['__proto__'] 读到 Object.prototype（真值），后续 cur.files= 等
// 赋值直接写进主进程 Object.prototype。双防：①map/manifests 恒为空原型对象
// （赋值只建自有属性）；②导入/记录入口显式拒危险键（合法 archiveId 是
// URL/contentId、索引键是绝对路径，永不等于这三者）。
const DANGEROUS_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const isDangerousKey = k => DANGEROUS_KEYS.has(String(k));
function toNullProto(obj) {
  const out = Object.create(null);
  if (obj && typeof obj === 'object') for (const k of Object.keys(obj)) out[k] = obj[k];
  return out;
}

// 跟踪/敏感参数剥离（archiveId 规范化 + 迁移包 URL 清洗共用口径）
// P3：敏感/跟踪参数精确名匹配（仅 utm_/share_/mc_ 三个真前缀族走前缀）——旧全前缀正则
// 会误删 author（auth 前缀）/keynote（key）/signal（sign）等内容参数，archiveId 随之漂移。
const TRACKING_EXACT = new Set(['spm', 'from', 'ref', 'referrer', 'fbclid', 'gclid', 'yclid', 'igshid',
  'xsec_token', 'token', 'access_token', 'refresh_token', 'id_token', 'auth', 'authorization',
  'sign', 'signature', 'expires', 'expiry', 'key', 'api_key', 'apikey', 'secret', 'client_secret',
  'password', 'passwd', 'session', 'sessionid', 'session_id', 'cookie']);
const isTrackingParam = k => {
  const l = String(k).toLowerCase();
  if (TRACKING_EXACT.has(l) || /^(utm_|share_|mc_)/.test(l)) return true;
  // P3 与 backup.cleanUrl 同口径：敏感参数变体（accessToken/api-key/
  // auth_token/clientSecret 等）归一化后精确/后缀判定，不落盘
  const n = l.replace(/[-_.]/g, '');
  return /(?:token|secret|apikey|password)$/.test(n)
    || ['auth','authorization','bearer','sign','signature','sig','expires','expiry','expire','key','credential','credentials','session','sessionid','cookie','pwd'].includes(n);
};
// 落盘 URL 清洗：只收 http(s)，剥凭据/fragment/敏感参数；非法给 null
function cleanStoredUrl(url) {
  if (typeof url !== 'string' || !url.trim() || url.length > 2048) return null;
  try {
    const u = new URL(url.trim());
    if (!['https:', 'http:'].includes(u.protocol)) return null;
    return normalizeArchiveUrl(u.toString());
  } catch (e) { return null; }
}
function normalizeArchiveUrl(url) {
  const raw = String(url || '').trim();
  try {
    const u = new URL(raw);
    u.hash = '';
    u.username = ''; u.password = '';   // P3：URL 内嵌凭据不进 archiveId/索引
    for (const k of [...u.searchParams.keys()]) if (isTrackingParam(k)) u.searchParams.delete(k);
    u.searchParams.sort();
    return u.toString();
  } catch (e) { return raw; }
}
function archiveIdOf(meta) {
  if (meta && (meta.archiveId || meta.contentId)) return String(meta.archiveId || meta.contentId);
  return normalizeArchiveUrl(meta && meta.url);
}

function configure({ file, manifestFile, outDir, debounceMs, driver }) {
  flush();   // 切换/重读前先落盘 pending，防防抖丢写
  if (debounceMs !== undefined) _debounceMs = Math.max(0, Number(debounceMs) || 0);
  FILE = file;
  if (manifestFile !== undefined) {
    MFILE = manifestFile;
    manifests = toNullProto(MFILE ? readJson(MFILE, {}, v => v && typeof v === 'object' && !Array.isArray(v)) : {});
  }
  if (outDir !== undefined) OUTDIR = outDir;
  map = toNullProto(FILE ? readJson(FILE, {}, v => v && typeof v === 'object' && !Array.isArray(v)) : {});
  // S1 双驱动：JSON 读入后、条目清洗前决定主存储——DB 非空则整表覆盖内存（JSON 是过期快照），
  // DB 空则把 JSON 迁入；清洗/修 fixed 逻辑对最终态统一生效，两条路径行为一致。
  // 重开前关旧连接（Windows 文件锁 + 连接泄漏）
  const _oldIdx = _dbIdx, _oldMan = _dbMan;
  _dbIdx = null; _dbMan = null;
  if (_oldIdx) { try { _oldIdx.close(); } catch (e) {} }
  if (_oldMan) { try { _oldMan.close(); } catch (e) {} }
  if (driver === 'sqlite') {
    if (!sstore.sqliteAvailable()) console.warn('[source] driver=sqlite 但 node:sqlite 不可用，回落 JSON');
    else {
      let rowsIdx = null, rowsMan = null;
      try {
        const dbPath = String(FILE || '').replace(/\.[^.\\/]+$/, '') + '.db';
        rowsIdx = sstore.openRows(dbPath, { table: 'source_index' });
        rowsMan = sstore.openRows(dbPath, { table: 'manifests' });
        // P1 迁移标记（2026-12-19）：每张表只首次且空表时从 JSON 导入一次；清空后重启不回导。
        if (sstore.getMeta(rowsIdx.db, 'index.imported') !== '1') {
          if (rowsIdx.count() === 0) {
            const entries = Object.entries(map);
            if (entries.length) rowsIdx.reconcile(entries);
          }
          sstore.setMeta(rowsIdx.db, 'index.imported', '1');
        }
        // DB 是权威主存储：即使 0 行也必须覆盖内存，防止清空/淘汰后旧 JSON 快照复活
        map = toNullProto(Object.fromEntries(rowsIdx.rowsOut()));
        if (sstore.getMeta(rowsMan.db, 'manifests.imported') !== '1') {
          if (rowsMan.count() === 0) {
            const entries = Object.entries(manifests);
            if (entries.length) rowsMan.reconcile(entries);
          }
          sstore.setMeta(rowsMan.db, 'manifests.imported', '1');
        }
        manifests = toNullProto(Object.fromEntries(rowsMan.rowsOut()));
        _dbIdx = rowsIdx; _dbMan = rowsMan;
        // 脏行增量写基线（DB 当前态；后续清洗/迁移产生的改动由 flush 差异捕获）
        _persistedIdx = new Map();
        for (const [k, v] of Object.entries(map)) { try { _persistedIdx.set(k, JSON.stringify(v)); } catch (e) {} }
        _persistedMan = new Map();
        for (const [k, v] of Object.entries(manifests)) { try { _persistedMan.set(k, JSON.stringify(v)); } catch (e) {} }
      } catch (e) {
        if (rowsIdx) { try { rowsIdx.close(); } catch (e2) {} }
        if (rowsMan) { try { rowsMan.close(); } catch (e2) {} }
        _dbIdx = null; _dbMan = null; _persistedIdx = new Map(); _persistedMan = new Map();
        console.warn('[source] SQLite 打开/迁移失败，回落 JSON:', e.message);
      }
    }
  }
  // P3 条目级清洗：顶层是对象不代表条目合法——null/数组/字符串条目会让 _writeIndex 排序、
  // recordArchive 合并直接 TypeError。坏条目剔除（文件本身另有 .bak 兜底），好条目原样保留。
  for (const k of Object.keys(map)) {
    const r = map[k];
    if (isDangerousKey(k)) { delete map[k]; continue; }   // P2② 存量污染键读入即剔
    if (!r || typeof r !== 'object' || Array.isArray(r)) delete map[k];
    else if (r.snap !== undefined && (!r.snap || typeof r.snap !== 'object' || Array.isArray(r.snap))) delete r.snap;
  }
  for (const k of Object.keys(manifests)) {
    const m = manifests[k];
    if (isDangerousKey(k)) { delete manifests[k]; continue; }
    if (!m || typeof m !== 'object' || Array.isArray(m)) { delete manifests[k]; continue; }
    m.files = (Array.isArray(m.files) ? m.files : []).filter(f => f && typeof f === 'object' && isSafeRp(f.rp));   // P3 安全①：存量清单穿越 rp 读入即剔
    if (!Number.isFinite(Number(m.capturedAt))) m.capturedAt = 0;
  }
  let fixed = 0;
  for (const k of Object.keys(map)) {
    const r = map[k];
    if (!r || typeof r !== 'object') continue;
    const want = r.subId ? 'sub' : 'task';
    if (r.via !== want) { r.via = want; fixed++; }
  }
  // P3 存量 URL 清洗：旧版原样落盘的敏感参数在读入时剥除并回写
  for (const k of Object.keys(map)) {
    const r = map[k];
    if (r && typeof r.url === 'string') { const c = cleanStoredUrl(r.url); if (c !== r.url) { r.url = c; fixed++; } }
    if (r && typeof r.archiveId === 'string' && /^https?:\/\//i.test(r.archiveId)) {
      const c = cleanStoredUrl(r.archiveId); if (c && c !== r.archiveId) { r.archiveId = c; fixed++; }
    }
  }
  for (const k of Object.keys(manifests)) {
    const m = manifests[k];
    if (m && typeof m.url === 'string') { const c = cleanStoredUrl(m.url); if (c && c !== m.url) { m.url = c; fixed++; } }
  }
  if (fixed) { save(); saveManifests(); }
}

function _writeIndex() {
  if (!FILE) return { ok: false, reason: '未配置 source-index 文件' };
  try {
    const keys = Object.keys(map);
    if (keys.length > MAX) {
      keys.sort((a, b) => ((map[a] || {}).at || 0) - ((map[b] || {}).at || 0));
      const drop = keys.slice(0, keys.length - MAX);
      for (const k of drop) delete map[k];
      _evictedIndex += drop.length;
    }
    if (_dbIdx) {
      // 2026-12-19 脏行增量写：只写变化/淘汰的行（原每次 flush 全表 stringify+UPSERT）
      const out = _writeDelta(_dbIdx, _persistedIdx, Object.entries(map));
      _persistedIdx = out.next;
      _dirtyIndex = false;
      _lastSaveError = null;
      return { ok: true, evictedIndex: _evictedIndex, rows: out.rows };
    }
    atomicWrite(FILE, JSON.stringify(map));
    _dirtyIndex = false;
    _lastSaveError = null;
    return { ok: true, evictedIndex: _evictedIndex };
  } catch (e) { return _reportSaveError(e); }
}
function _writeManifests() {
  if (!MFILE) return { ok: true, noop: true };
  try {
    const keys = Object.keys(manifests);
    if (keys.length > MAX_ARCHIVES) {
      keys.sort((a, b) => ((manifests[a] || {}).capturedAt || 0) - ((manifests[b] || {}).capturedAt || 0));
      const drop = keys.slice(0, keys.length - MAX_ARCHIVES);
      for (const k of drop) delete manifests[k];
      _evictedArchives += drop.length;
    }
    if (_dbMan) {
      const out = _writeDelta(_dbMan, _persistedMan, Object.entries(manifests));
      _persistedMan = out.next;
      _dirtyManifest = false;
      return { ok: true, evictedArchives: _evictedArchives, rows: out.rows };
    }
    atomicWrite(MFILE, JSON.stringify(manifests));
    _dirtyManifest = false;
    return { ok: true, evictedArchives: _evictedArchives };
  } catch (e) { return _reportSaveError(e); }
}
// 回滚锚点：DB 模式下把内存态写回 JSON 文件（before-quit/备份前调用；JSON 模式下 save 已是同一动作）
function flushJsonSnapshot() {
  const out = { ok: true };
  if (!FILE) return out;
  try { atomicWrite(FILE, JSON.stringify(map)); } catch (e) { out.ok = false; out.reason = e.message; }
  if (MFILE) { try { atomicWrite(MFILE, JSON.stringify(manifests)); } catch (e) { out.ok = false; out.reason = e.message; } }
  return out;
}
// 立即落盘（显式调用语义不变）
function save() { return _writeIndex(); }
function saveManifests() { return _writeManifests(); }
// 防抖调度（record 路径用）；debounceMs=0 时同步写
function _schedule(which) {
  if (which === 'index') _dirtyIndex = true; else _dirtyManifest = true;
  if (_debounceMs <= 0) return flush();
  if (_saveTimer) return { ok: true, deferred: true };
  _saveTimer = setTimeout(() => { _saveTimer = null; flush(); }, _debounceMs);
  if (_saveTimer.unref) _saveTimer.unref();
  return { ok: true, deferred: true };
}
function flush() {
  if (_saveTimer) { clearTimeout(_saveTimer); _saveTimer = null; }
  let r = { ok: true };
  if (_dirtyIndex) r = _writeIndex();
  if (_dirtyManifest) { const m = _writeManifests(); if (!m.ok) r = m; }
  return r;
}
function stats() {
  return { indexSize: Object.keys(map).length, archiveCount: Object.keys(manifests).length,
    evictedIndex: _evictedIndex, evictedArchives: _evictedArchives,
    lastSaveError: _lastSaveError ? _lastSaveError.message : null };
}

function record(files, meta) {
  const list = Array.isArray(files) ? files : [files];
  let dirty = false;
  for (const f of list) {
    if (!f || typeof f !== 'string' || isDangerousKey(f)) continue;
    // P3：重记同一文件（重试/补下）不得抹掉既有 snap（封面/文案/时长快照，buildSnap 异步补存）——
    // meta 未带 snap 时保留旧值；带了才以新为准。
    const prev = map[f];
    const cleanMeta = { ...(meta || {}) };
    if (cleanMeta.url !== undefined) cleanMeta.url = cleanStoredUrl(cleanMeta.url);   // P3 URL 清洗后落盘
    map[f] = { ...cleanMeta, archiveId: meta && meta.url ? archiveIdOf(meta) : (meta && meta.archiveId) || null, at: Date.now() };
    if ((!meta || meta.snap === undefined) && prev && prev.snap) map[f].snap = prev.snap;
    dirty = true;
  }
  if (dirty) _schedule('index');
  return dirty;
}
function get(p) { return map[p] || null; }
// V09-04：按订阅列出已归档文件（播客「只保留最新 N 期」清理需要知道该订阅产出过哪些文件）。
// 只回路径与时间戳，不回完整条目（含 URL/凭据衍生信息，避免外泄面扩大）。
function listBySub(subId) {
  const id = String(subId || '');
  if (!id) return [];
  const out = [];
  for (const [p, r] of Object.entries(map)) {
    if (!r || typeof r !== 'object') continue;
    if (String(r.subId || '') !== id) continue;
    out.push({ path: p, at: Number(r.at) || 0 });
  }
  return out;
}
function size() { return Object.keys(map).length; }

function updateSnap(files, snap) {
  if (!snap || typeof snap !== 'object') return;
  const list = Array.isArray(files) ? files : [files];
  let dirty = false;
  for (const f of list) {
    const r = map[f];
    if (!r || typeof r !== 'object') continue;
    r.snap = snap;
    dirty = true;
  }
  if (dirty) _schedule('index');
}

// 迁移恢复来源索引：本机已有键保留；opts.remapFrom/remapTo 时旧机绝对路径重映射到新 outDir
function restoreAll(obj, opts = {}) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return 0;
  let n = 0;
  for (const k0 of Object.keys(obj)) {
    if (typeof k0 !== 'string' || !k0 || isDangerousKey(k0)) continue;   // P2② 危险键不入索引
    const r = obj[k0];
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    let k = k0;
    if (opts.remapFrom && opts.remapTo) k = _remapPath(k0, opts.remapFrom, opts.remapTo);
    if (isDangerousKey(k) || map[k]) continue;
    const rec = { ...r };
    if (typeof rec.url === 'string') rec.url = cleanStoredUrl(rec.url);
    map[k] = rec; n++;
  }
  if (n) _schedule('index');
  return n;
}
function _remapPath(p, from, to) {
  const rel = path.relative(from, p);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) {
    // 跨盘/异构路径：按 basename 兜底拼到新 outDir（清单 rp 才是主定位，此为索引键兜底）
    return path.join(to, path.basename(p));
  }
  return path.join(to, rel);
}
// 1.4 outDir 变更重映射：索引键 old→new，OUTDIR 同步更新（清单 rp 相对路径天然可移植）
function remapOutDir(oldDir, newDir) {
  if (!oldDir || !newDir || oldDir === newDir) { if (newDir) OUTDIR = newDir; return { indexRemapped: 0 }; }
  let n = 0;
  const next = Object.create(null);
  for (const k of Object.keys(map)) {
    const rel = path.relative(oldDir, k);
    if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) { next[path.join(newDir, rel)] = map[k]; n++; }
    else next[k] = map[k];
  }
  map = next;
  OUTDIR = newDir;
  _schedule('index');
  flush();
  return { indexRemapped: n };
}

// P3（夜审计·安全①）：清单 rp 是导入数据（迁移包/存量清单文件），不得
// 穿越出 OUTDIR——旧 fromRp 对绝对路径原样返回、相对路径直接 join，
// rp='../../etc/passwd' 或绝对路径让 verifyArchive 对任意路径 stat、
// sha256 档整文件读入算哈希，成任意路径存在性/大小/哈希 oracle。
// 口径与 backup.safeRp 同源并收紧：拒绝对/UNC/盘符相对（C:foo）/前导
// 分隔符/NUL/任一 .. 段；fromRp 再做 resolve containment 双保险，
// verifyArchive 对 symlink realpath 出界同样拒（见下）。
function isSafeRp(rp) {
  if (typeof rp !== 'string' || !rp || rp.length > 1024 || rp.includes('\0')) return false;
  if (path.isAbsolute(rp) || /^[a-zA-Z]:/.test(rp) || /^[\\/]/.test(rp)) return false;
  return !rp.split(/[\\/]/).includes('..');
}
function toRp(abs) {
  if (!OUTDIR) return null;
  try {
    const rp = path.relative(OUTDIR, abs);
    if (!rp || rp.startsWith('..' + path.sep) || rp === '..' || path.isAbsolute(rp)) return null;   // OUTDIR 外文件不入清单（rp 只许相对安全路径）
    return rp;
  } catch (e) { return null; }
}
function fromRp(rp) {
  if (!OUTDIR || !isSafeRp(rp)) return null;
  const abs = path.resolve(OUTDIR, ...rp.split(/[\\/]/).filter(s => s && s !== '.'));
  const base = path.resolve(OUTDIR);
  if (abs !== base && !abs.startsWith(base + path.sep)) return null;
  return abs;
}
// 目录产出展开为文件清单（递归，上限保护）
function expandFiles(files) {
  const out = [];
  const walk = p => {
    if (out.length >= MAX_FILES_PER_ARCHIVE) return;
    let st;
    try { st = fs.statSync(p); } catch (e) { out.push(p); return; }   // 不存在：留名显形
    if (st.isDirectory()) {
      let names = [];
      try { names = fs.readdirSync(p).sort(); } catch (e) { return; }
      for (const name of names) walk(path.join(p, name));
    } else out.push(p);
  };
  for (const f of (Array.isArray(files) ? files : [files])) {
    if (f && typeof f === 'string') walk(f);
  }
  return out;
}

function recordArchive(files, meta) {
  if (!meta || !meta.url || typeof meta.url !== 'string') return null;
  const id = archiveIdOf(meta);
  if (isDangerousKey(id)) return null;   // P2② contentId/archiveId 注入 __proto__ 拒记账
  const now = Date.now();
  const m = manifests[id] || {
    archiveId: id, url: cleanStoredUrl(meta.url) || normalizeArchiveUrl(meta.url), via: meta.via || 'task', subId: meta.subId || null, title: meta.title || '',
    capturedAt: now, expectedFiles: null, expectedKnown: false, actualFiles: 0, files: [],
  };
  m.archiveId = id;
  m.url = cleanStoredUrl(m.url) || m.url;
  m.capturedAt = Math.min(m.capturedAt || now, now);
  if (meta.title && !m.title) m.title = String(meta.title).slice(0, 300);
  if (meta.subId && !m.subId) m.subId = meta.subId;
  if (m.via === 'task' && meta.via === 'sub') m.via = 'sub';
  if (!Array.isArray(m.files)) m.files = [];   // P3：存量清单 files 坏类型不崩合并
  const byRp = new Map(m.files.filter(f => f && isSafeRp(f.rp)).map(f => [f.rp, f]));
  for (const abs of expandFiles(files)) {
    const rp = toRp(abs);
    if (!rp) continue;   // P3 安全①：OUTDIR 外产出不入清单（rp 只许安全相对路径，防清单成任意路径 oracle）
    let size = null, verifiedAt = null;
    try { const st = fs.statSync(abs); if (st.isFile()) { size = st.size; verifiedAt = now; } } catch (e) {}
    const prev = byRp.get(rp);
    if (prev) { if (size != null) { prev.size = size; prev.verifiedAt = verifiedAt; prev.missing = false; } }
    else byRp.set(rp, { rp, size, verifiedAt, sha256: null });
  }
  m.files = [...byRp.values()].slice(0, MAX_FILES_PER_ARCHIVE);
  m.actualFiles = m.files.filter(f => f.verifiedAt && !f.missing).length;
  // 1.7 expected 只认显式传入，未知不反推
  if (meta.expectedFiles !== undefined && meta.expectedFiles !== null && Number.isFinite(Number(meta.expectedFiles))) {
    m.expectedKnown = true;
    m.expectedFiles = Math.max(m.expectedKnown && m.expectedFiles ? m.expectedFiles : 0, Number(meta.expectedFiles));
  }
  if (!m.expectedKnown) m.expectedFiles = null;
  manifests[id] = m;
  _schedule('manifest');
  return m;
}

function archiveGet(urlOrId) {
  if (!urlOrId || isDangerousKey(urlOrId)) return null;
  return manifests[urlOrId] || manifests[normalizeArchiveUrl(urlOrId)] || null;
}
function archiveByPath(p) {
  const rec = map[p];
  if (!rec) return null;
  if (rec.archiveId && manifests[rec.archiveId]) return manifests[rec.archiveId];
  if (!rec.url) return null;
  return archiveGet(rec.url);
}
function archiveCount() { return Object.keys(manifests).length; }

// 1.7 复核：重 stat 每个文件，缺失/大小变化显形；opts.sha256=true 时真算哈希（可选档）
function _sha256FileSync(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1 << 20);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { try { fs.closeSync(fd); } catch (e) {} }
  return h.digest('hex');
}
function verifyArchive(urlOrId, opts = {}) {
  const m = archiveGet(urlOrId);
  if (!m) return null;
  const now = Date.now();
  let actual = 0, missing = 0;
  if (!Array.isArray(m.files)) m.files = [];
  let realBase = null;
  try { realBase = fs.realpathSync(OUTDIR); } catch (e) {}
  for (const f of m.files) {
    const abs = fromRp(f.rp);
    try {
      if (!abs) throw new Error('unsafe rp');   // P3 安全①：穿越/绝对 rp 不 stat、不读（防任意路径 oracle）
      // symlink 出界同样拒：rp 本身在 OUTDIR 内但指向外部文件时 realpath
      // 必须仍在 realpath(OUTDIR) 内（OUTDIR 本身是 symlink 时以其真身为准）
      if (!realBase) throw new Error('outDir unavailable');
      const real = fs.realpathSync(abs);
      if (real !== realBase && !real.startsWith(realBase + path.sep)) throw new Error('rp escapes outDir');
      const st = fs.statSync(real);
      if (!st.isFile()) throw new Error('not file');
      f.sizeChanged = f.size !== null && f.size !== undefined && st.size !== f.size;
      f.size = st.size;
      f.verifiedAt = now;
      f.missing = false;
      if (opts.sha256) f.sha256 = _sha256FileSync(real);   // 流式哈希：大文件不再整包读进内存/超限误判缺失
      actual++;
    } catch (e) {
      f.missing = true;
      f.verifiedAt = null;
      missing++;
    }
  }
  m.actualFiles = actual;
  m.missingFiles = missing;
  m.lastVerifiedAt = now;
  _schedule('manifest');
  return m;
}

function restoreManifests(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return 0;
  let n = 0;
  for (const id0 of Object.keys(obj)) {
    const inc = obj[id0];
    if (!inc || typeof inc !== 'object' || !inc.url || !Array.isArray(inc.files)) continue;
    const id = inc.archiveId || id0;
    if (typeof id !== 'string' || !id || isDangerousKey(id) || isDangerousKey(id0)) continue;   // P2② 原型污染入口
    const cur = manifests[id];
    if (!cur) {
      manifests[id] = { ...inc, files: inc.files.filter(f => f && isSafeRp(f.rp)).slice(0, MAX_FILES_PER_ARCHIVE),   // P3 安全①：导入 rp 穿越剔除（source 层自守，不靠 backup 先清洗）
        url: cleanStoredUrl(inc.url) || inc.url, archiveId: id,
        expectedKnown: inc.expectedKnown !== undefined ? !!inc.expectedKnown : (inc.expectedFiles ? true : false),
        expectedFiles: inc.expectedFiles ? inc.expectedFiles : null };
      n++; continue;
    }
    if (!Array.isArray(cur.files)) cur.files = [];   // P3 同上
    const byRp = new Map(cur.files.filter(f => f && isSafeRp(f.rp)).map(f => [f.rp, f]));
    for (const f of inc.files) {
      if (!f || !isSafeRp(f.rp)) continue;   // P3 安全①
      const prev = byRp.get(f.rp);
      if (!prev) byRp.set(f.rp, f);
      else if (f.verifiedAt && (!prev.verifiedAt || f.verifiedAt > prev.verifiedAt)) { prev.size = f.size; prev.verifiedAt = f.verifiedAt; }
    }
    cur.files = [...byRp.values()].slice(0, MAX_FILES_PER_ARCHIVE);
    cur.capturedAt = Math.min(cur.capturedAt || Date.now(), inc.capturedAt || Date.now());
    if (inc.expectedFiles) { cur.expectedKnown = true; cur.expectedFiles = Math.max(cur.expectedFiles || 0, inc.expectedFiles); }
    cur.actualFiles = cur.files.filter(f => f.verifiedAt && !f.missing).length;
    if (inc.title && !cur.title) cur.title = inc.title;
    if (inc.subId && !cur.subId) cur.subId = inc.subId;
    n++;
  }
  if (n) _schedule('manifest');
  return n;
}

module.exports = { configure, record, get, listBySub, size, updateSnap, restoreAll, recordArchive, archiveGet, archiveByPath, archiveCount, restoreManifests,
  save, saveManifests, flush, flushJsonSnapshot, stats, verifyArchive, remapOutDir, normalizeArchiveUrl, cleanStoredUrl, archiveIdOf, expandFiles, onSaveError, lastSaveError, isSafeRp };
