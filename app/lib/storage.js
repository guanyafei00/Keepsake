// 存储治理（V07-02 W3）：用量统计 / 配额判定 / 保留策略计划（dry-run）/ 物理清理
// 边界：本模块只做「治理决策 + 文件删除执行」，队列暂停/恢复在 queue.js（_quotaHeld），
// 保护集持久化在 settings（storageProtected），IPC 出口在 ipc_storage.js。
// 铁律：preview 永不物理删；applyCleanup 只删 outDir 内路径；保护条目任何路径都不删。
'use strict';
const fs = require('fs');
const path = require('path');

// ---- 用量统计：fs 遍历 + TTL 缓存（遍历大库不便宜，60s 内复用；手动 refresh 清缓存） ----
let _usageCache = null;   // { root, bytes, files, at, incomplete }
const USAGE_TTL_MS = 60000;
const MAX_SCAN_FILES = 200000;   // 上限保护：超过即 incomplete=true，绝不全量卡死

function usageStat(dir, { force } = {}) {
  const root = path.resolve(String(dir || ''));
  if (!root || !fs.existsSync(root)) return { bytes: 0, files: 0, exists: false, incomplete: false };
  if (!force && _usageCache && _usageCache.root === root && Date.now() - _usageCache.at < USAGE_TTL_MS) {
    return { bytes: _usageCache.bytes, files: _usageCache.files, exists: true, incomplete: _usageCache.incomplete };
  }
  let bytes = 0, files = 0, incomplete = false;
  const stack = [root];
  while (stack.length) {
    const cur = stack.pop();
    let ents;
    try { ents = fs.readdirSync(cur, { withFileTypes: true }); } catch (e) { incomplete = true; continue; }
    for (const ent of ents) {
      const p = path.join(cur, ent.name);
      if (ent.isDirectory()) { stack.push(p); continue; }
      files++;
      if (files > MAX_SCAN_FILES) { incomplete = true; stack.length = 0; break; }
      try { bytes += fs.statSync(p).size; } catch (e) { incomplete = true; }
    }
  }
  _usageCache = { root, bytes, files, at: Date.now(), incomplete };
  return { bytes, files, exists: true, incomplete };
}
function refreshUsage() { _usageCache = null; }

// ---- 配额判定（纯函数，queue.js 同口径复用） ----
// quotaMB=0 → 不限（over=false）；unknown=用量未知（统计失败/未扫）→ null（跳过检测，绝不因检测失败阻断）
function quotaState({ usedBytes, quotaMB, freeMB } = {}) {
  const q = Math.max(0, Math.floor(Number(quotaMB) || 0));
  const used = Number(usedBytes);
  if (!q || !Number.isFinite(used) || used < 0) return { quotaMB: q, usedBytes: Number.isFinite(used) ? used : null, over: false, remainingBytes: null, freeMB: Number.isFinite(Number(freeMB)) ? Math.floor(Number(freeMB)) : null };
  const remaining = Math.max(0, q * 1048576 - used);
  return { quotaMB: q, usedBytes: Math.floor(used), over: used >= q * 1048576, remainingBytes: remaining, freeMB: Number.isFinite(Number(freeMB)) ? Math.floor(Number(freeMB)) : null };
}

// ---- 条目分类（与 medialib 视频口径一致；文章=归档目录 4 件套或 md/html/txt） ----
const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.avi', '.flv', '.m4v', '.ts']);
const IMAGE_EXTS = new Set(['.jpg', '.jpeg', '.png', '.gif', '.webp', '.bmp', '.avif']);
const AUDIO_EXTS = new Set(['.mp3', '.m4a', '.aac', '.flac', '.wav', '.ogg', '.opus']);
const DOC_EXTS = new Set(['.md', '.html', '.htm', '.txt', '.srt', '.json']);
function kindOf(p) {
  const ext = path.extname(String(p || '')).toLowerCase();
  if (VIDEO_EXTS.has(ext)) return 'video';
  if (IMAGE_EXTS.has(ext)) return 'image';
  if (AUDIO_EXTS.has(ext)) return 'audio';
  if (DOC_EXTS.has(ext)) return 'article';
  return 'other';
}

// ---- 扫描 outDir 产出保留策略候选输入（文件级，带分组键 site|uploader） ----
// 目录形态：outDir/<site>/<uploader>/<file>（下载器既有布局）；深层不算分组，groupKey=null
function scanEntries(dir, { force } = {}) {
  const root = path.resolve(String(dir || ''));
  if (!root || !fs.existsSync(root)) return [];
  const out = [];
  const stack = [{ p: root, depth: 0 }];
  while (stack.length && out.length <= MAX_SCAN_FILES) {
    const { p, depth } = stack.pop();
    let ents;
    try { ents = fs.readdirSync(p, { withFileTypes: true }); } catch (e) { continue; }
    for (const ent of ents) {
      const fp = path.join(p, ent.name);
      if (ent.isDirectory()) {
        if (depth < 12) stack.push({ p: fp, depth: depth + 1 });
        continue;
      }
      let st;
      try { st = fs.statSync(fp); } catch (e) { continue; }
      const rel = path.relative(root, fp);
      const segs = rel.split(path.sep);
      out.push({
        path: fp, size: st.size, mtime: st.mtimeMs,
        kind: kindOf(fp),
        groupKey: segs.length >= 3 ? segs[0] + '|' + segs[1] : null,
        src: segs.length >= 3 ? { site: segs[0], uploader: segs[1] } : null,
        hasText: /\.(srt|md|txt|json|html?)$/i.test(fp),
      });
    }
  }
  out.sort((a, b) => b.mtime - a.mtime);
  return out;
}

// ---- 保留策略计划（纯函数 dry-run 核心）：rule 匹配 → 候选；保护集一票否决 ----
// rule: { maxAgeDays?, kinds?: string[], groupKeys?: string[], minSizeMB?, maxSizeMB?, hasText?: bool }
// hasText 语义：true=只清已有文稿的（转写完不再需要的原件）；false=只清无文稿的；undefined=不按此维度
function buildRetentionPlan(entries, rule, protectedPaths) {
  const r = rule || {};
  const prot = protectedPaths instanceof Set ? protectedPaths : new Set(Array.isArray(protectedPaths) ? protectedPaths : []);
  const kinds = Array.isArray(r.kinds) && r.kinds.length ? new Set(r.kinds) : null;
  const groups = Array.isArray(r.groupKeys) && r.groupKeys.length ? new Set(r.groupKeys) : null;
  // fail-safe 数值解析：规则提供了该维度但值非法（NaN/负数）→ 规则整体无效，不产生任何候选
  //（清理场景宁可清不掉也绝不因坏值误删；UI 层另有输入钳制）
  const numDim = (v) => (v != null && Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
  // 0 = 不限（UI/全局口径），不是坏值；非法=非有限数值或负数 → 规则整体无效，不产生任何候选
  const invalidNum = (v) => (v != null && !(Number.isFinite(Number(v)) && Number(v) >= 0));
  const maxAge = numDim(r.maxAgeDays);
  const minSize = numDim(r.minSizeMB);
  const maxSize = numDim(r.maxSizeMB);
  const now = Date.now();
  const candidates = [], skippedProtected = [];
  let totalBytes = 0, protectedBytes = 0;
  for (const f of (Array.isArray(entries) ? entries : [])) {
    if (!f || typeof f.path !== 'string' || !f.path) continue;
    if (prot.has(normKey(f.path))) { skippedProtected.push(f); protectedBytes += Number(f.size) || 0; continue; }
    if (invalidNum(r.maxAgeDays) || invalidNum(r.minSizeMB) || invalidNum(r.maxSizeMB)) continue;   // 坏规则 fail-safe：一律不匹配
    if (kinds && !kinds.has(f.kind)) continue;
    if (groups && (!f.groupKey || !groups.has(f.groupKey))) continue;
    if (maxAge != null && (!f.mtime || now - f.mtime < maxAge * 86400000)) continue;
    const mb = (Number(f.size) || 0) / 1048576;
    if (minSize != null && mb < minSize) continue;
    if (maxSize != null && mb > maxSize) continue;
    if (r.hasText === true && !f.hasText) continue;
    if (r.hasText === false && f.hasText) continue;
    candidates.push(f);
    totalBytes += Number(f.size) || 0;
  }
  return { candidates, skippedProtected, totalBytes, protectedBytes, rule: r };
}
function normKey(p) { return String(p || '').toLowerCase(); }   // 保护集匹配折叠大小写（win/darwin 不敏感 FS 口径）

// ---- 物理清理：只删 root 内；逐条 unlink；空父目录向上清到 root 为止 ----
function isInsideRoot(child, root) {
  const c = path.resolve(String(child || ''));
  const r = path.resolve(String(root || ''));
  if (!r || r === path.parse(r).root) return false;   // 空根/盘符根一律拒绝（防手滑清盘）
  const fold = (x) => {
    // win/darwin 大小写不敏感；win 文件系统对目录名尾部点/空格不敏感（`out.` 指向 `out`）——
    // 逐段剥尾部点/空格（与 W2 backup_center canonPath 同口径），防 `out.\x` 绕过重叠判定
    let s = String(x);
    if (process.platform === 'win32' || process.platform === 'darwin') s = s.toLowerCase();
    if (process.platform === 'win32') s = s.split('\\').map(seg => seg.replace(/[. ]+$/, '')).join('\\');
    return s;
  };
  const cf = fold(c), rf = fold(r);
  if (cf === rf) return false;
  const rel = path.relative(rf, cf);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
}
function applyCleanup(root, candidates, protectedPaths) {
  const r = path.resolve(String(root || ''));
  if (!r || r === path.parse(r).root) return { ok: false, reason: '未配置下载目录（或为盘符根），拒绝清理' };
  const prot = protectedPaths instanceof Set ? protectedPaths : new Set(Array.isArray(protectedPaths) ? protectedPaths : []);
  const deleted = [], failed = [], skippedProtected = [];
  let freedBytes = 0;
  for (const f of (Array.isArray(candidates) ? candidates : [])) {
    const p = String(f && f.path || '');
    if (!isInsideRoot(p, r)) { failed.push({ path: p, reason: '不在下载目录内，拒绝删除' }); continue; }
    if (prot.has(normKey(p))) { skippedProtected.push(f); continue; }
    let st = null;
    try { st = fs.statSync(p); } catch (e) { failed.push({ path: p, reason: '文件不存在或不可访问' }); continue; }
    try {
      fs.unlinkSync(p);
      deleted.push({ path: p, size: st.size, kind: f.kind });
      freedBytes += st.size;
      // 空父目录向上清（只清到 root 下第一层，root 本身保留）
      let dir = path.dirname(p);
      while (isInsideRoot(dir, r)) {
        try { fs.rmdirSync(dir); dir = path.dirname(dir); } catch (e) { break; }   // 非空/失败即停
      }
    } catch (e) {
      failed.push({ path: p, reason: String(e && e.code || e && e.message || '删除失败') });
    }
  }
  return { ok: true, deleted, failed, skippedProtected, freedBytes };
}

module.exports = { usageStat, refreshUsage, quotaState, kindOf, scanEntries, buildRetentionPlan, normKey, isInsideRoot, applyCleanup, USAGE_TTL_MS, MAX_SCAN_FILES };
