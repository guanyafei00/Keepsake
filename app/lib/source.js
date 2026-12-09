// 来源索引（用户需求）：媒体文件 → 来源链接/下载方式（订阅 or 单条）
// 数据来源：队列任务完成时记录（任务知道 URL 与产出的全部文件路径）。
// 存 userData/source-index.json——下载目录保持纯净（不往里面写 sidecar 文件）。
// 局限（诚实声明）：只对索引建立之后的下载生效，历史文件无来源记录。
const { atomicWrite, readJson } = require('./jsonfile');

let FILE = null;
let map = {};
const MAX = 20000;   // 上限防无限膨胀：超过时淘汰最旧的记录

function configure({ file }) {
  FILE = file;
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

module.exports = { configure, record, get, size, updateSnap, restoreAll };
