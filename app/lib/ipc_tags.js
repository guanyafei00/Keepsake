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

module.exports = { configure, registerIpc };
