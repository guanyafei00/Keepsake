// 来源索引（用户需求）：媒体文件 → 来源链接/下载方式（订阅 or 单条）
// 数据来源：队列任务完成时记录（任务知道 URL 与产出的全部文件路径）。
// 存 userData/source-index.json——下载目录保持纯净（不往里面写 sidecar 文件）。
// 局限（诚实声明）：只对索引建立之后的下载生效，历史文件无来源记录。
//
// A2 第二步（立项 §A2）：ArchiveItem 归档清单层——任一档案可答五问：
// 源头是什么(url)、何时抓(capturedAt)、应有几件(expectedFiles)、现有几件(actualFiles)、最后验证时间(files[].verifiedAt)。
// archiveId = sourceUrl（URL 即档案 ID：重试补齐/重复下载天然合流到同一档案，淘汰按档案粒度）。
// 绝对路径仍是上面 map 的键（定位缓存，消费方不动）；清单独立存 archive-manifest.json。
// sha256 是可选档（大文件默认不哈希，字段在位、算哈希的开关待拍板），verifiedAt = 记录时 fs.stat 存在性+大小核验。
const { atomicWrite, readJson } = require('./jsonfile');
const fs = require('fs');
const path = require('path');

let FILE = null;
let map = {};
const MAX = 20000;   // 上限防无限膨胀：超过时淘汰最旧的记录

let MFILE = null;    // archive-manifest.json
let OUTDIR = null;   // relativePath 基准
let manifests = {};  // archiveId(url) -> manifest
const MAX_ARCHIVES = 2000;
const MAX_FILES_PER_ARCHIVE = 5000;

function configure({ file, manifestFile, outDir }) {
  FILE = file;
  if (manifestFile !== undefined) {
    MFILE = manifestFile;
    manifests = readJson(MFILE, {}, v => v && typeof v === 'object' && !Array.isArray(v));
  }
  if (outDir !== undefined) OUTDIR = outDir;
  map = readJson(FILE, {}, v => v && typeof v === 'object' && !Array.isArray(v));
  // 自愈迁移（2026-11-26）：历史上 via 误用字幕标志 _subs 判定，导致订阅内容标成 task、
  // 开转写的手动内容标成 sub。存量记录里 subId 是可靠字段（订阅任务入队必带），据此纠正。
  let fixed = 0;
  for (const k of Object.keys(map)) {
    const r = map[k];
    if (!r || typeof r !== 'object') continue;
    const want = r.subId ? 'sub' : 'task';
    if (r.via !== want) { r.via = want; fixed++; }
  }
  if (fixed) { try { save(); } catch (e) {} }
}

function save() {
  try {
    const keys = Object.keys(map);
    if (keys.length > MAX) {
      keys.sort((a, b) => (map[a].at || 0) - (map[b].at || 0));
      for (const k of keys.slice(0, keys.length - MAX)) delete map[k];
    }
    atomicWrite(FILE, JSON.stringify(map));
  } catch (e) { /* 日志索引写失败不影响主流程 */ }
}

// files: 单路径或路径数组；meta: { url, via: 'sub'|'task', subId, title }
function record(files, meta) {
  const list = Array.isArray(files) ? files : [files];
  let dirty = false;
  for (const f of list) {
    if (!f || typeof f !== 'string') continue;
    map[f] = { ...meta, at: Date.now() };
    dirty = true;
  }
  if (dirty) save();
  return dirty;
}

function get(p) { return map[p] || null; }
function size() { return Object.keys(map).length; }

// UI v4 §7 数据前提（规格唯一授权的后端改动）：归档完成时异步补存快照字段。
// files 同任务产出共享一份 snap（引用同对象）；只补不覆盖基础字段，老记录无 snap → UI 降级显示。
// snap: { cover: 封面路径（视频抽帧/图集首图引用）, dur: 视频秒数, count: 图集张数, size: 字节, text: 原文案, date: 发布时间 }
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
  if (dirty) save();
}

// A3 迁移连续性：迁移包整包恢复来源索引（键=绝对路径）。
// 合并语义：本机已有的键保留本机记录（本机为真，不覆盖），只补缺失键——绝不静默覆盖现有数据
function restoreAll(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return 0;
  let n = 0;
  for (const k of Object.keys(obj)) {
    if (typeof k !== 'string' || !k) continue;
    const r = obj[k];
    if (!r || typeof r !== 'object' || Array.isArray(r)) continue;
    if (map[k]) continue;
    map[k] = r; n++;
  }
  if (n) save();
  return n;
}

// ===== A2 第二步：ArchiveItem 清单 =====
// 绝对路径 → 相对 outDir 的 rp；出 outDir 的文件诚实存绝对路径（不伪造相对性）
function toRp(abs) {
  if (!OUTDIR) return abs;
  try {
    const rp = path.relative(OUTDIR, abs);
    if (!rp || rp.startsWith('..') || path.isAbsolute(rp)) return abs;
    return rp;
  } catch (e) { return abs; }
}

// files: 绝对路径数组；meta: { url(必), via, subId, title, expectedFiles }
// 合并语义（重试补齐/重复下载同 URL）：files 按 rp 并集，已有记录只在新核验成功时刷新 size/verifiedAt；
// capturedAt 取首次（min），expectedFiles 取历史最大。返回落好的 manifest。
function recordArchive(files, meta) {
  if (!meta || !meta.url || typeof meta.url !== 'string') return null;
  const id = meta.url;
  const now = Date.now();
  const m = manifests[id] || {
    url: id, via: meta.via || 'task', subId: meta.subId || null, title: meta.title || '',
    capturedAt: now, expectedFiles: 0, actualFiles: 0, files: [],
  };
  m.capturedAt = Math.min(m.capturedAt, now);
  if (meta.title && !m.title) m.title = String(meta.title).slice(0, 300);
  if (meta.subId && !m.subId) m.subId = meta.subId;
  if (m.via === 'task' && meta.via === 'sub') m.via = 'sub';   // 归属以带 subId 的记录为准
  const byRp = new Map(m.files.map(f => [f.rp, f]));
  for (const abs of (Array.isArray(files) ? files : [files])) {
    if (!abs || typeof abs !== 'string') continue;
    const rp = toRp(abs);
    let size = null, verifiedAt = null;
    try { const st = fs.statSync(abs); if (st.isFile()) { size = st.size; verifiedAt = now; } } catch (e) { /* 文件已被移走：rp 留名，核验留空（诚实） */ }
    const prev = byRp.get(rp);
    if (prev) { if (size != null) { prev.size = size; prev.verifiedAt = verifiedAt; } }
    else byRp.set(rp, { rp, size, verifiedAt, sha256: null });   // sha256 可选档：默认不算（大文件代价）
  }
  m.files = [...byRp.values()].slice(0, MAX_FILES_PER_ARCHIVE);
  m.actualFiles = m.files.filter(f => f.verifiedAt).length;
  m.expectedFiles = Math.max(m.expectedFiles || 0, meta.expectedFiles || 0, m.files.length);
  manifests[id] = m;
  saveManifests();
  return m;
}

function archiveGet(url) { return (url && manifests[url]) || null; }

// 按文件路径反查档案：先查定位缓存拿 url，再取清单。无记录 → null（UI 显形「未记录」，不伪造）
function archiveByPath(p) {
  const rec = map[p];
  if (!rec || !rec.url) return null;
  return archiveGet(rec.url);
}

function archiveCount() { return Object.keys(manifests).length; }

function saveManifests() {
  if (!MFILE) return;
  try {
    const keys = Object.keys(manifests);
    if (keys.length > MAX_ARCHIVES) {   // 淘汰按档案（archiveId）粒度，绝不拆半个档案
      keys.sort((a, b) => (manifests[a].capturedAt || 0) - (manifests[b].capturedAt || 0));
      for (const k of keys.slice(0, keys.length - MAX_ARCHIVES)) delete manifests[k];
    }
    atomicWrite(MFILE, JSON.stringify(manifests));
  } catch (e) { /* 清单写失败不影响主流程 */ }
}

// 迁移包恢复清单：同 archiveId 合并（rp 并集、核验成功的 size/verifiedAt 刷新、capturedAt 取早）
function restoreManifests(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return 0;
  let n = 0;
  for (const id of Object.keys(obj)) {
    const inc = obj[id];
    if (!inc || typeof inc !== 'object' || !inc.url || !Array.isArray(inc.files)) continue;
    const cur = manifests[id];
    if (!cur) { manifests[id] = inc; n++; continue; }
    const byRp = new Map(cur.files.map(f => [f.rp, f]));
    for (const f of inc.files) {
      if (!f || !f.rp) continue;
      const prev = byRp.get(f.rp);
      if (!prev) byRp.set(f.rp, f);
      else if (f.verifiedAt && (!prev.verifiedAt || f.verifiedAt > prev.verifiedAt)) { prev.size = f.size; prev.verifiedAt = f.verifiedAt; }
    }
    cur.files = [...byRp.values()].slice(0, MAX_FILES_PER_ARCHIVE);
    cur.capturedAt = Math.min(cur.capturedAt || Date.now(), inc.capturedAt || Date.now());
    cur.expectedFiles = Math.max(cur.expectedFiles || 0, inc.expectedFiles || 0, cur.files.length);
    cur.actualFiles = cur.files.filter(f => f.verifiedAt).length;
    if (inc.title && !cur.title) cur.title = inc.title;
    if (inc.subId && !cur.subId) cur.subId = inc.subId;
    n++;
  }
  if (n) saveManifests();
  return n;
}

module.exports = { configure, record, get, size, updateSnap, restoreAll, recordArchive, archiveGet, archiveByPath, archiveCount, restoreManifests };
