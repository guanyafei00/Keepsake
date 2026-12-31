// V08-E1 删除记忆（不再下载）：用户删掉并选择「不再下载」的内容，记住其来源 URL，
// 订阅增量检查 / 回溯入队前命中即跳过（记 known 不再重下）。
// 设计要点：
// - 存储独立于回收站账本（userData/deleted-memory.json）——回收站到期清理/彻底删后记忆仍在，
//   「彻底删了也不再下载」是用户真实意图；恢复（restore）或关闭标记时由调用方 forget 撤销。
// - URL 规整只做空白裁剪 + 片段剥离（片段不参与服务端内容定位）；非 http(s) 一律拒收（不记忆垃圾值）。
// - 上限 CAP（默认 5000）超限拒绝新增并如实报 skipped（与 recycle 账本同口径：不静默丢旧记忆）。
'use strict';
const fs = require('fs');
const path = require('path');
const { atomicWrite } = require('./jsonfile');

const CAP = 5000;

let _ctx = { file: null, log: null, cap: CAP };
let _state = null;   // { v:1, items: [{ url, addedAt }] }

function normUrl(u) {
  let s = String(u == null ? '' : u).trim();
  if (!s) return '';
  const h = s.indexOf('#');
  if (h >= 0) s = s.slice(0, h).trim();
  if (!/^https?:\/\//i.test(s)) return '';
  return s;
}

function _cap() { const v = Number(_ctx.cap); return (Number.isFinite(v) && v >= 1) ? Math.floor(v) : CAP; }
function _now() { return Date.now(); }
function _log(msg) { if (_ctx.log && _ctx.log.warn) { try { _ctx.log.warn('delmemo', msg); } catch (e) {} } }
function _file() { return _ctx.file ? String(_ctx.file) : null; }

function _load() {
  if (_state && _state.items instanceof Array) return _state;
  _state = { v: 1, items: [] };
  const f = _file();
  if (!f) return _state;
  try {
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (d && d.items instanceof Array) {
      const seen = new Set();
      for (const it of d.items) {
        const u = normUrl(it && it.url);
        if (!u || seen.has(u)) continue;
        seen.add(u);
        _state.items.push({ url: u, addedAt: Number(it.addedAt) || 0 });
      }
    }
  } catch (e) { /* ENOENT=首用；损坏=当空重建（记忆是用户意图记录，损坏宁可重记不崩） */ }
  return _state;
}

function _save() {
  const f = _file();
  if (!f) return false;
  try {
    fs.mkdirSync(path.dirname(f), { recursive: true });
    atomicWrite(f, JSON.stringify(_state));
    return true;
  } catch (e) { _log('删除记忆保存失败: ' + (e && e.message)); return false; }
}

function configure(next = {}) {
  if (next.file !== undefined) { _ctx.file = next.file ? String(next.file) : null; _state = null; }
  if (next.log !== undefined) _ctx.log = next.log || null;
  if (next.cap !== undefined) _ctx.cap = Number(next.cap) || CAP;
}

function remember(urls, meta) {
  const st = _load();
  const cap = _cap();
  const have = new Set(st.items.map(x => x.url));
  let added = 0, skipped = 0;
  for (const raw of (Array.isArray(urls) ? urls : [urls])) {
    const u = normUrl(raw);
    if (!u) continue;
    if (have.has(u)) continue;   // 已记过不重复
    if (st.items.length >= cap) { skipped++; continue; }   // 超限如实报，不顶替旧记忆
    st.items.push({ url: u, addedAt: _now(), ...(meta && meta.path ? { path: String(meta.path) } : {}) });
    have.add(u); added++;
  }
  if (added) _save();
  return { ok: true, added, skipped, count: st.items.length };
}

function forget(urls) {
  const st = _load();
  const want = new Set();
  for (const raw of (Array.isArray(urls) ? urls : [urls])) { const u = normUrl(raw); if (u) want.add(u); }
  if (!want.size) return { ok: true, removed: 0, count: st.items.length };
  const before = st.items.length;
  st.items = st.items.filter(x => !want.has(x.url));
  const removed = before - st.items.length;
  if (removed) _save();
  return { ok: true, removed, count: st.items.length };
}

function isBlocked(url) {
  const u = normUrl(url);
  if (!u) return false;
  return _load().items.some(x => x.url === u);
}

function list() {
  const st = _load();
  return { ok: true, count: st.items.length, items: st.items.slice().sort((a, b) => (b.addedAt || 0) - (a.addedAt || 0)) };
}

module.exports = { configure, normUrl, remember, forget, isBlocked, list, CAP };
