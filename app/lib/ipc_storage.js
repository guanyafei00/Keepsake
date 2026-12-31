// 存储治理 IPC（V07-02 W3）：storage:usage / cleanupPreview / cleanup / setProtected
// 铁律：preview 永不物理删；cleanup 必须显式 confirm:true 且只动 outDir 内；
// 保护集持久化在 settings.storageProtected（字符串数组，上限 5000）。
// V07-09：cleanup 不再物理直删——候选移入应用回收站（recycle.moveInto，可恢复，
// 到期 purge 走系统回收站兜底）；deleted 字段同构保留（path=原路径）。
'use strict';
const fs = require('fs');
const path = require('path');
const storage = require('./storage');
const recycle = require('./recycle');
const delmemo = require('./delmemo');   // V08-E1：勾选「不再下载」的清理，把来源链接记进删除记忆

let _ctxFn = null;   // () => ({ getOutDir, settings, log })（main 注册时注入）

function ctxFn() { return (typeof _ctxFn === 'function') ? (_ctxFn() || {}) : {}; }
function outDir() {
  const c = ctxFn();
  return (typeof c.getOutDir === 'function' && c.getOutDir()) ? path.resolve(String(c.getOutDir())) : null;
}
function protectedSet() {
  const c = ctxFn();
  const s = c.settings && c.settings.get ? c.settings.get() : {};
  return new Set((Array.isArray(s.storageProtected) ? s.storageProtected : []).map(storage.normKey));
}

function registerIpc(ipcMain) {
  ipcMain.handle('storage:usage', () => {
    const root = outDir();
    if (!root) return { ok: false, reason: '未配置下载目录' };
    const c = ctxFn();
    const st = c.settings && c.settings.get ? c.settings.get() : {};
    const u = storage.usageStat(root, { force: true });   // UI 手动刷新=显式意图，force 全量重算；queue 的 usedBytesFn 走 60s 缓存口径
    const q = storage.quotaState({ usedBytes: u.exists ? u.bytes : null, quotaMB: st.storageQuotaMB });
    let freeMB = null;
    try { if (typeof fs.statfsSync === 'function') { const s = fs.statfsSync(root); freeMB = Math.floor(s.bavail * s.bsize / 1048576); } } catch (e) { /* 检测失败不阻断 */ }
    return {
      ok: true, dir: root, exists: u.exists, bytes: u.bytes, files: u.files, incomplete: u.incomplete,
      usedMB: Math.round(u.bytes / 10485.76) / 100,
      quotaMB: q.quotaMB, over: q.over, remainingBytes: q.remainingBytes, freeMB,
    };
  });

  ipcMain.handle('storage:cleanupPreview', (e, rule) => {
    const root = outDir();
    if (!root) return { ok: false, reason: '未配置下载目录' };
    const entries = storage.scanEntries(root);
    const plan = storage.buildRetentionPlan(entries, rule || {}, protectedSet());
    return {
      ok: true,
      candidates: plan.candidates.map(f => ({ path: f.path, size: f.size, kind: f.kind, mtime: f.mtime, groupKey: f.groupKey })),
      totalBytes: plan.totalBytes, entryCount: entries.length, candidateCount: plan.candidates.length,
      skippedProtectedCount: plan.skippedProtected.length,
    };
  });

  ipcMain.handle('storage:cleanup', (e, { rule, confirm, paths, noRedownload } = {}) => {
    const root = outDir();
    if (!root) return { ok: false, reason: '未配置下载目录' };
    if (confirm !== true) return { ok: false, reason: '缺少 confirm:true（清理预览不物理删，实删必须显式确认）' };
    const c = ctxFn();
    const entries = storage.scanEntries(root);
    const plan = storage.buildRetentionPlan(entries, rule || {}, protectedSet());
    let candidates = plan.candidates;
    // TOCTOU 防：给了显式 paths 就只删用户预览确认过的那批（预览→执行间新增/移动的文件绝不波及）
    if (Array.isArray(paths) && paths.length) {
      const want = new Set(paths.map(storage.normKey));
      candidates = candidates.filter(f => want.has(storage.normKey(f.path)));
    }
    const r = recycle.moveInto(root, candidates, protectedSet(), { noRedownload: noRedownload === true });   // V07-09 移入回收站；V08-E1 可勾选不再下载
    if (r.ok) storage.refreshUsage();   // 用量缓存已过期，强制重算
    // V08-E1：勾选「不再下载」→ 移入条目的来源 URL（如有）写入删除记忆（无来源记录的老文件记不到，按实际数报）
    let remembered = 0;
    if (r.ok && noRedownload === true) {
      const urls = [];
      for (const m of (r.moved || [])) for (const u of (Array.isArray(m.urls) ? m.urls : [])) urls.push(u);
      if (urls.length) { const dm = delmemo.remember(urls); remembered = dm.added || 0; }
    }
    if (r.ok && c.log && typeof c.log.info === 'function') c.log.info('storage', '清理完成：移入回收站 ' + r.moved.length + ' 个文件，释放 ' + r.freedBytes + ' 字节，失败 ' + r.failed.length + '，不再下载记忆 +' + remembered);
    return { ok: r.ok, reason: r.reason, deleted: r.moved || [], failed: r.failed || [], skippedProtected: r.skippedProtected || [], freedBytes: r.freedBytes || 0, recycle: true, recycleCount: (r.moved || []).length, noRedownload: noRedownload === true, remembered };
  });

  ipcMain.handle('storage:setProtected', (e, { add, remove } = {}) => {
    const c = ctxFn();
    if (!c.settings || !c.settings.set) return { ok: false, reason: 'settings 不可用' };
    const cur = c.settings.get();
    const curArr = Array.isArray(cur.storageProtected) ? cur.storageProtected : [];
    const byKey = new Map(curArr.map(v => [storage.normKey(v), v]));
    const next = new Set(curArr);
    let added = 0, removed = 0;
    for (const p of (Array.isArray(add) ? add : [])) {
      const s = String(p || '').trim();
      if (!s) continue;
      if (!byKey.has(storage.normKey(s))) { next.add(s); byKey.set(storage.normKey(s), s); added++; }
    }
    for (const p of (Array.isArray(remove) ? remove : [])) {
      const k = storage.normKey(p);
      if (byKey.has(k)) { next.delete(byKey.get(k)); byKey.delete(k); removed++; }
    }
    if (next.size > 5000) return { ok: false, reason: '保护条目超过上限 5000' };
    const r = c.settings.set({ storageProtected: [...next] });
    if (r._saveOk === false) return { ok: false, reason: '设置落盘失败，保护清单未变更' };
    return { ok: true, added, removed, total: next.size };
  });
}

function configure(fn) { _ctxFn = typeof fn === 'function' ? fn : null; }

module.exports = { registerIpc, configure };
