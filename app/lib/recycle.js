// V07-09 应用回收站：存储治理清理的物理删改两级缓冲——候选文件先 move 进
// userData/recycle/（同盘 rename，跨盘 copy+unlink），账本 recycle.json 记原路径；
// 保留期内可应用内恢复（restore 回原位，冲突换名不覆盖）；到期 purge 走 shell.trashItem
// （系统回收站最终兜底，双保险）。账本是派生数据：文件被手删时 list 对账自动剔除。
// 铁律沿用 storage.js：move 前复验 isInsideRoot + 保护集；fs/clock/trash 全部可注入，单测离线。
'use strict';
const fs = require('fs');
const path = require('path');
const { atomicWrite } = require('./jsonfile');
const { isInsideRoot, normKey } = require('./storage');

const LEDGER_CAP = 5000;   // 账本条目上限（与 storageProtected 同级；到期清理自然收敛，超限拒绝新移入防无限膨胀）

let _ctx = { dirOf: null, log: null, trashImpl: null, retainDaysOf: null, nowFn: null, renameImpl: null, copyImpl: null, unlinkImpl: null, ledgerCap: LEDGER_CAP, urlsOf: null };
let _ledger = null;   // { v:1, items: [...] }

function _urlsOf(p) {
  let arr = [];
  try { arr = typeof _ctx.urlsOf === 'function' ? (_ctx.urlsOf(p) || []) : []; } catch (e) { arr = []; }
  const out = [];
  for (const u of (Array.isArray(arr) ? arr : [arr])) {
    const s = String(u == null ? '' : u).trim();
    if (s && !out.includes(s)) out.push(s);
  }
  return out;
}
function _now() { return typeof _ctx.nowFn === 'function' ? _ctx.nowFn() : Date.now(); }
function _retainDays() {
  const v = Number(typeof _ctx.retainDaysOf === 'function' ? _ctx.retainDaysOf() : 30);
  return (Number.isFinite(v) && v >= 0) ? v : 30;
}
function _dir() { const d = typeof _ctx.dirOf === 'function' ? _ctx.dirOf() : null; return d ? path.join(path.resolve(String(d)), 'recycle') : null; }
function _ledgerFile() { const d = _dir(); return d ? path.join(d, 'recycle.json') : null; }

function _save() {
  const f = _ledgerFile();
  if (!f) return false;
  try { atomicWrite(f, JSON.stringify(_ledger)); return true; } catch (e) {
    if (_ctx.log && _ctx.log.warn) { try { _ctx.log.warn('recycle', '回收站账本保存失败: ' + e.message); } catch (e2) {} }
    return false;
  }
}
function _ledgerOk() { return _ledger && _ledger.items instanceof Array; }

function ledger() {
  if (_ledgerOk()) return _ledger;
  _ledger = { v: 1, items: [] };
  const f = _ledgerFile();
  if (!f) return _ledger;
  try {
    const d = JSON.parse(fs.readFileSync(f, 'utf8'));
    if (d && d.items instanceof Array) {
      _ledger.items = d.items.filter(it => it && typeof it.id === 'string' && typeof it.file === 'string' && typeof it.origPath === 'string');
    }
  } catch (e) { /* ENOENT=首用；损坏=当空重建（派生数据，回收站目录文件才是真身） */ }
  return _ledger;
}

function configure(next = {}) {
  if (next.dirOf !== undefined) _ctx.dirOf = typeof next.dirOf === 'function' ? next.dirOf : null;
  if (next.log !== undefined) _ctx.log = next.log || null;
  if (next.trashImpl !== undefined) _ctx.trashImpl = typeof next.trashImpl === 'function' ? next.trashImpl : null;
  if (next.retainDaysOf !== undefined) _ctx.retainDaysOf = typeof next.retainDaysOf === 'function' ? next.retainDaysOf : null;
  if (next.nowFn !== undefined) _ctx.nowFn = typeof next.nowFn === 'function' ? next.nowFn : null;
  if (next.renameImpl !== undefined) _ctx.renameImpl = typeof next.renameImpl === 'function' ? next.renameImpl : null;   // 单测注入模拟 EXDEV
  if (next.copyImpl !== undefined) _ctx.copyImpl = typeof next.copyImpl === 'function' ? next.copyImpl : null;
  if (next.unlinkImpl !== undefined) _ctx.unlinkImpl = typeof next.unlinkImpl === 'function' ? next.unlinkImpl : null;
  if (next.ledgerCap !== undefined) _ctx.ledgerCap = Math.max(1, Number(next.ledgerCap) || LEDGER_CAP);   // 单测注入小上限
  if (next.urlsOf !== undefined) _ctx.urlsOf = typeof next.urlsOf === 'function' ? next.urlsOf : null;   // V08-E1：原路径→来源 URL（删除记忆用，main 注入 source.archiveByPath）
  if (next.dirOf !== undefined) _ledger = null;   // 换目录重读账本
}

// list 时对账：真身文件已失踪（用户手清 recycle 目录/盘故障）→ 静默剔除，恢复如实失败
function list() {
  const lg = ledger();
  const t = _now();
  const items = [];
  let dropped = 0;
  for (const it of lg.items) {
    if (fs.existsSync(it.file)) items.push(it);
    else dropped++;
  }
  if (dropped) { lg.items = items; _save(); }
  let bytes = 0;
  for (const it of items) bytes += Number(it.size) || 0;
  return { ok: true, items, bytes, retainDays: _retainDays(), now: t };
}

// 候选移入回收站。candidates 与 buildRetentionPlan.candidates 同构（{path,size,kind,...}）。
// 复验保护集与 root 内（与 applyCleanup 同口径——调用方已滤，这里再防 TOCTOU 类漂移）。
// opts.noRedownload=true（V08-E1）：条目标记「不再下载」并记下来源 URL（供 delmemo 记忆）。
function moveInto(root, candidates, protectedPaths, opts = {}) {
  const r = path.resolve(String(root || ''));
  if (!r || r === path.parse(r).root) return { ok: false, reason: '未配置下载目录（或为盘符根），拒绝清理' };
  const destDir = _dir();
  if (!destDir) return { ok: false, reason: '回收站目录不可用（userData 未就绪）' };
  const prot = protectedPaths instanceof Set ? protectedPaths : new Set(Array.isArray(protectedPaths) ? protectedPaths : []);
  const lg = ledger();
  const cap = Math.max(1, Number(_ctx.ledgerCap) || LEDGER_CAP);
  const moved = [], failed = [], skippedProtected = [];
  let freedBytes = 0;
  for (const f of (Array.isArray(candidates) ? candidates : [])) {
    const p = String(f && f.path || '');
    if (lg.items.length >= cap) { failed.push({ path: p, reason: '回收站账本已达上限 ' + cap + ' 条，请先清理过期项或彻底删除' }); continue; }   // 批量中途超限也如实报，不静默丢
    if (!isInsideRoot(p, r)) { failed.push({ path: p, reason: '不在下载目录内，拒绝删除' }); continue; }
    if (prot.has(normKey(p))) { skippedProtected.push(f); continue; }
    let st = null;
    try { st = fs.statSync(p); } catch (e) { failed.push({ path: p, reason: '文件不存在或不可访问' }); continue; }
    const id = Date.now().toString(36) + '-' + Math.random().toString(36).slice(2, 8);
    const dest = path.join(destDir, id + path.extname(p));
    try {
      fs.mkdirSync(destDir, { recursive: true });
      try {
        if (_ctx.renameImpl) _ctx.renameImpl(p, dest); else fs.renameSync(p, dest);
      } catch (e) {
        if (e.code !== 'EXDEV') throw e;   // 跨盘：copy+unlink（清理是后台低频操作，大文件慢可接受）
        if (_ctx.copyImpl) _ctx.copyImpl(p, dest); else fs.copyFileSync(p, dest);
        if (_ctx.unlinkImpl) _ctx.unlinkImpl(p); else fs.unlinkSync(p);
      }
      const now = _now();
      const retain = _retainDays();
      const noRe = !!(opts && opts.noRedownload);
      const urls = noRe ? _urlsOf(p) : [];
      const entry = { id, origPath: p, file: dest, name: path.basename(p), size: st.size, kind: String(f.kind || ''), deletedAt: now, expireAt: retain > 0 ? now + retain * 86400000 : null };
      if (noRe) { entry.noRedownload = true; entry.urls = urls; }
      lg.items.push(entry);
      moved.push({ id, path: p, size: st.size, kind: f.kind, noRedownload: noRe, urls });
      freedBytes += st.size;
      // 空父目录向上清（同 applyCleanup 口径：只清到 root 下，root 保留）
      let dir = path.dirname(p);
      while (isInsideRoot(dir, r)) {
        try { fs.rmdirSync(dir); dir = path.dirname(dir); } catch (e) { break; }
      }
    } catch (e) {
      failed.push({ path: p, reason: String(e && e.code || e && e.message || '移入回收站失败') });
    }
  }
  _save();
  return { ok: true, moved, failed, skippedProtected, freedBytes };
}

function _find(id) { const lg = ledger(); return lg.items.find(x => x.id === id) || null; }

// V08-E1：标记/取消「不再下载」。开启时按原路径补查来源 URL（旧账本条目无 urls 也能补上）；
// 关闭时保留返回 urls 供调用方从 delmemo 撤销记忆。文件本体与恢复能力不受影响。
function setNoRedownload(id, on) {
  const it = _find(String(id || ''));
  if (!it) return { ok: false, reason: '回收站中无此条目' };
  if (on) {
    const urls = _urlsOf(it.origPath);
    const merged = [];
    for (const u of [...(Array.isArray(it.urls) ? it.urls : []), ...urls]) if (u && !merged.includes(u)) merged.push(u);
    it.noRedownload = true;
    it.urls = merged;
    _save();
    return { ok: true, id: it.id, noRedownload: true, urls: merged, origPath: it.origPath };
  }
  const prev = Array.isArray(it.urls) ? it.urls.slice() : [];
  delete it.noRedownload;
  delete it.urls;
  _save();
  return { ok: true, id: it.id, noRedownload: false, urls: prev, origPath: it.origPath };
}

// 恢复：move 回原位；父目录不存在 mkdir -p；目标被占 → 换名不覆盖（name-恢复N.ext）
function restore(id) {
  const it = _find(id);
  if (!it) return { ok: false, reason: '回收站中无此条目（可能已恢复/已过期清理/账本被对账剔除）' };
  if (!fs.existsSync(it.file)) {   // 真身失踪：剔除并如实报错
    const lg = ledger();
    lg.items = lg.items.filter(x => x.id !== id);
    _save();
    return { ok: false, reason: '回收站文件已不存在（可能被手动清理）' };
  }
  let target = String(it.origPath || '');
  if (!target) return { ok: false, reason: '账本缺原路径，无法恢复' };
  try {
    fs.mkdirSync(path.dirname(target), { recursive: true });
    if (fs.existsSync(target)) {
      const ext = path.extname(target);
      const stem = target.slice(0, target.length - ext.length);
      let found = false;
      for (let i = 1; i < 1000; i++) {
        const alt = stem + '-恢复' + i + ext;
        if (!fs.existsSync(alt)) { target = alt; found = true; break; }
      }
      // 冲突位耗尽：如实失败，绝不回落到被占用的原目标——POSIX rename 会静默覆盖它（毁掉用户新文件）
      if (!found) return { ok: false, reason: '原路径被占用，且换名位（-恢复N）已耗尽，恢复中止（回收站条目保留）' };
    }
    if (_ctx.renameImpl) _ctx.renameImpl(it.file, target); else fs.renameSync(it.file, target);
    const lg = ledger();
    lg.items = lg.items.filter(x => x.id !== id);
    _save();
    if (_ctx.log && _ctx.log.info) { try { _ctx.log.info('recycle', '回收站恢复: ' + it.name + ' → ' + target); } catch (e2) {} }
    // V08-E1：透出删除记忆标记与 urls——调用方（main）据此从 delmemo 撤销「不再下载」
    return { ok: true, restoredPath: target, origPath: it.origPath, noRedownload: !!it.noRedownload, urls: Array.isArray(it.urls) ? it.urls.slice() : [] };
  } catch (e) {
    return { ok: false, reason: '恢复失败（' + String(e && e.code || e.message || '未知') + '）' };
  }
}

// 彻底删/到期清：走 trashImpl（真机=shell.trashItem 进系统回收站——最终兜底双保险，绝不静默直删）
async function _discard(it) {
  const trash = _ctx.trashImpl || (async (p) => { const { shell } = require('electron'); await shell.trashItem(p); });
  await trash(it.file);
}

async function removeForever(id) {
  const it = _find(id);
  if (!it) return { ok: false, reason: '回收站中无此条目' };
  try {
    await _discard(it);
    const lg = ledger();
    lg.items = lg.items.filter(x => x.id !== id);
    _save();
    return { ok: true };
  } catch (e) {
    return { ok: false, reason: '彻底删除失败（' + String(e && e.message || '未知') + '），条目保留' };
  }
}

// 到期清理：expireAt !== null && expireAt <= now。retainDays=0（永不自动清）的条目 expireAt=null 天然跳过。
async function purgeExpired(now) {
  const t = now instanceof Date ? now.getTime() : (Number(now) || _now());
  const lg = ledger();
  const due = lg.items.filter(it => it.expireAt != null && it.expireAt <= t);
  const purged = [], failed = [];
  for (const it of due) {
    try {
      await _discard(it);
      lg.items = lg.items.filter(x => x.id !== it.id);
      purged.push({ id: it.id, name: it.name, origPath: it.origPath, expireAt: it.expireAt });
    } catch (e) {
      failed.push({ id: it.id, name: it.name, reason: String(e && e.message || '未知') });
    }
  }
  if (purged.length) _save();
  return { ok: failed.length === 0, purged, failed };
}

module.exports = { configure, moveInto, list, restore, removeForever, purgeExpired, setNoRedownload, LEDGER_CAP };
