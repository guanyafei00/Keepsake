#!/usr/bin/env node
// S3 B5b：settings 域（除 export/import）切除（动态锚点，从后往前——先大后小行号）
'use strict';
const fs = require('fs');
const P = 'app/main.js';
const lines = fs.readFileSync(P, 'utf8').split('\n');
const findLine = (needle, from = 0) => {
  const i = lines.findIndex((l, idx) => idx >= from && l.includes(needle));
  if (i < 0) throw new Error(`找不到锚点: ${needle}`);
  return i + 1;
};
// 三段：A=setter 区（setUpdateUrl 起 → setBackfillParallel 尾）、B=get/recover/pickDir/setProxy/app:outDir、C=setMcp/setMcpTool
const aStart = findLine("ipcMain.handle('settings:setUpdateUrl'");
const aEnd = findLine("return { ok: true, backfillParallel: nN };", aStart - 1) + 1;
if (!lines[aEnd - 1].includes('});')) throw new Error('A 段尾断言失败: ' + lines[aEnd - 1]);
const bStart = findLine("ipcMain.handle('app:outDir'");
const setProxyEnd = findLine("return { ok: true, proxy: _pubProxy, hasProxyAuth: _hasAuth };", findLine("ipcMain.handle('settings:setProxy'") - 1) + 1;
if (!lines[setProxyEnd - 1].includes('});')) throw new Error('B 段 setProxy 尾断言失败');
const cStart = findLine("ipcMain.handle('settings:setMcpTool'");
if (!lines[cStart - 1].includes('settings:setMcpTool')) throw new Error('C 断言失败');
const cfgAnchor = findLine('cookieMod.configure');
console.log('定位:', { aStart, aEnd, bStart, setProxyEnd, cStart, cfgAnchor });
// 从后往前：C（setMcpTool 单行）→ B 区（app:outDir 到 setProxy 尾）→ A 区 → configure 注入
lines.splice(cStart - 1, 1, '  // settings:setMcp/setMcpTool 已迁 app/lib/ipc_settings.js（S3 B5b）');
lines.splice(bStart - 1, setProxyEnd - bStart + 1, '  settingsMod.registerIpc(ipcMain);');
lines.splice(aStart - 1, aEnd - aStart + 1, '  // settings setter 区已迁 app/lib/ipc_settings.js（S3 B5b）');
lines.splice(cfgAnchor, 0,
  "const settingsMod = require('./lib/ipc_settings');",
  "settingsMod.configure(() => ({ win, dialog, userData, settingsSaveResult, settingsDto, applyClipboardWatch, toastMsg, queue, _engineProxyReady, _engineFetchImpl, STORE_DRIVER }));");
fs.writeFileSync(P, lines.join('\n'));
console.log('B5b 切除完成，main.js 新行数:', lines.length);
