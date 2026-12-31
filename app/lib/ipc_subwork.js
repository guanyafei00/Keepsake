// V08-02 字幕工作台 IPC（8 条通道）：
//   sub:open（媒体/字幕 → 句列表 + 草稿恢复）、sub:saveDraft、sub:export、sub:discardDraft、
//   sub:glossaryGet/Set、sub:aiPolish（AI 润色 diff）、sub:aiTranslate（批量翻译）
// 全部限定下载目录内文件（insideOutDir）；AI 走用户自带 Key（ai.run），不联网也能编辑/导出。
'use strict';
const subwork = require('./subwork');
const ai = require('./ai');
const fs = require('fs');

let _getCtx = null;
function configure(getCtx) { _getCtx = getCtx; }
function ctx() {
  if (!_getCtx) throw new Error('ipc_subwork 未 configure（main.js 启动序错误）');
  return _getCtx();
}

function registerIpc(ipcMain) {
  const { win, userData, insideOutDir, toastMsg, _engineFetchImpl } = ctx();

  ipcMain.handle('sub:open', (e, { filePath } = {}) => {
    const resolved = insideOutDir(filePath);
    if (!resolved) return { ok: false, reason: '只允许打开下载目录内的文件' };
    if (!fs.existsSync(resolved)) return { ok: false, reason: '文件不存在' };
    const r = subwork.resolveOpen({ filePath: resolved, userData });
    if (r.ok) r.glossary = subwork.loadGlossary(userData);
    return r;
  });

  ipcMain.handle('sub:saveDraft', (e, { srtPath, cues } = {}) => {
    const resolved = insideOutDir(srtPath);
    if (!resolved) return { ok: false, reason: '只允许保存下载目录内字幕的草稿' };
    return subwork.saveDraft(userData, resolved, cues);
  });

  ipcMain.handle('sub:export', (e, { srtPath, cues, mode } = {}) => {
    const resolved = insideOutDir(srtPath);
    if (!resolved) return { ok: false, reason: '只允许导出下载目录内的字幕' };
    const r = subwork.exportWorkbook({ srtPath: resolved, cues, mode, userData });
    if (r.ok) {
      const name = require('path').basename(r.files[0] || resolved);
      toastMsg(mode === 'bilingual' ? '双语字幕已导出 ✓ ' + name : mode === 'txt' ? '文字稿已导出 ✓ ' + name : '字幕已保存 ✓ ' + name);
      if (win && !win.isDestroyed()) win.webContents.send('library:changed');
    }
    return r;
  });

  ipcMain.handle('sub:discardDraft', (e, { srtPath } = {}) => {
    const resolved = insideOutDir(srtPath);
    if (!resolved) return { ok: false, reason: '只允许清理下载目录内字幕的草稿' };
    return subwork.clearDraft(userData, resolved);
  });

  ipcMain.handle('sub:glossaryGet', () => ({ ok: true, terms: subwork.loadGlossary(userData) }));

  ipcMain.handle('sub:glossarySet', (e, { terms } = {}) => subwork.saveGlossary(userData, terms));

  ipcMain.handle('sub:aiPolish', async (e, { cues, ids, glossary } = {}) => {
    if (!ai.ready()) return { ok: false, reason: '请先在设置页配置 AI 接口（润色用）' };
    try {
      return await subwork.polishCues(cues, {
        ids,
        glossary,
        translator: prompt => ai.run('srtPolish', prompt, { fetchImpl: _engineFetchImpl || undefined }),
      });
    } catch (err) { return { ok: false, reason: String((err && err.message) || err).slice(0, 300) }; }
  });

  ipcMain.handle('sub:aiTranslate', async (e, { cues, ids } = {}) => {
    if (!ai.ready()) return { ok: false, reason: '请先在设置页配置 AI 接口（翻译用）' };
    try {
      return await subwork.translateMissing(cues, {
        ids,
        translator: prompt => ai.run('srtTranslate', prompt, { fetchImpl: _engineFetchImpl || undefined }),
      });
    } catch (err) { return { ok: false, reason: String((err && err.message) || err).slice(0, 300) }; }
  });
}

module.exports = { configure, registerIpc };
