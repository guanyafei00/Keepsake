// V07-07 知识组织 IPC（+3 通道：tags:data / tags:query / tags:mutate）。
// mutate 用 op 派发压缩通道数（15 种操作共用一条）；成功一律回带最新 data()，
// UI 单往返刷新。db = userData/tags.db（进程内惰性打开一次），绝不触碰其他存储文件。
'use strict';
const tags = require('./tags');

let dbPathOf, log, _opened = false;

function ensure() {
  if (_opened) return;
  tags.configure({ dbPath: dbPathOf(), log });
  _opened = true;
}

function configure(inj) { dbPathOf = inj.dbPathOf; log = inj.log; }

// W8③ prune 自动挂钩：只在「完整且在线」的扫描结果后清理悬空键。
// 口径与 textindex 全量摘除一致（complete !== false 且 !offline）——offline/截断扫描
// 绝不剪，防拔盘时把用户标签/星标/备注/合集当悬空数据误删。
function pruneAfterScan(scanRes) {
  try {
    if (!scanRes || scanRes.offline || scanRes.complete === false) return { ok: true, skipped: true, removed: 0 };
    const keys = [];
    for (const g of (scanRes.groups || [])) for (const f of (g.files || [])) if (f && f.path) keys.push(f.path);
    ensure();
    const r = tags.prune(keys);
    if (r.ok && r.removed > 0 && log) log.info('tags', '完整扫描后清理悬空知识数据 ' + r.removed + ' 行');
    return { ok: true, skipped: false, removed: r.removed || 0 };
  } catch (e) {
    if (log) log.warn('tags', 'pruneAfterScan 失败（不影响扫描）: ' + e.message);
    return { ok: false, reason: e.message, removed: 0 };
  }
}

// W8④ 导出标签列：entry_key → 标签名串（惰性 ensure，db 打不开返回空串不阻塞导出）
function entryTagNames(entryKey) {
  try { ensure(); return tags.entryTagNames(entryKey); } catch (e) { return ''; }
}

function registerIpc(ipcMain) {
  ipcMain.handle('tags:data', () => {
    try { ensure(); return { ok: true, data: tags.data() }; }
    catch (e) { if (log) log.warn('tags', '打开 tags.db 失败: ' + e.message); return { ok: false, reason: e.message }; }
  });
  ipcMain.handle('tags:query', (e, filter) => {
    try { ensure(); return { ok: true, keys: tags.query(filter || {}) }; }
    catch (err) { return { ok: false, reason: err.message }; }
  });
  ipcMain.handle('tags:mutate', (e, { op, args } = {}) => {
    try {
      ensure();
      return tags.applyMutation(tags, op, args);
    } catch (err) { return { ok: false, reason: err.message }; }
  });
}

module.exports = { configure, registerIpc, pruneAfterScan, entryTagNames, ensure };
