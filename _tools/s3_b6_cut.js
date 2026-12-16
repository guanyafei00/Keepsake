#!/usr/bin/env node
// S3 B6：mcp/ai/app-open 三域切除（动态锚点，从后往前删除防行号漂移）
'use strict';
const fs = require('fs');
const P = 'app/main.js';
const lines = fs.readFileSync(P, 'utf8').split('\n');
const findLine = (needle, from = 0) => {
  const i = lines.findIndex((l, idx) => idx >= from && l.includes(needle));
  if (i < 0) throw new Error(`找不到锚点: ${needle}`);
  return i + 1;
};
// 闭合行精确匹配（trim 后整行等于 '});'）——openPath 行含 '});' 子串会误命中
const findClose = (from = 0) => {
  const i = lines.findIndex((l, idx) => idx >= from && l.trim() === '});');
  if (i < 0) throw new Error('找不到闭合行');
  return i + 1;
};
// —— 各块边界（1-based 行号）——
const mcpStart = findLine("ipcMain.handle('settings:setMcp'");
const mcpCopy = findLine('fs.copyFileSync(src, r.filePath);', mcpStart - 1);
const mcpEnd = findClose(mcpCopy - 1);
if (!lines[mcpEnd - 1].includes('});')) throw new Error('mcp:export 尾断言失败: ' + lines[mcpEnd - 1]);

const aiCfgCmt = findLine('// ===== AI 文稿后处理（BYOK');
const aiRunRet = findLine('return { ok: true, text: out, file: outFile };', aiCfgCmt - 1);
const aiCfgEnd = findClose(aiRunRet - 1);
if (!lines[aiCfgEnd - 1].includes('});')) throw new Error('ai:run 尾断言失败: ' + lines[aiCfgEnd - 1]);

const aiPackCmt = findLine('// ===== 发给 AI（2026-11-29');
const aiPackRet = findLine('return { ok: true, chars: md.length, frames: frames.length, hasScript: !!script };', aiPackCmt - 1);
const aiPackEnd = findClose(aiPackRet - 1);
if (!lines[aiPackEnd - 1].includes('});')) throw new Error('ai:pack 尾断言失败: ' + lines[aiPackEnd - 1]);

const appCmt = findLine('// 打开外部链接（订阅「源头已删除」明细点回源用）');
const appFileRet = findLine("return shell.openPath(resolved).then(err => err ? { ok: false, reason: err } : { ok: true });", findLine("ipcMain.handle('app:openFile'", appCmt - 1) - 1);
const appEnd = findClose(appFileRet - 1);
if (!lines[appEnd - 1].includes('});')) throw new Error('app:openFile 尾断言失败: ' + lines[appEnd - 1]);

const cfgAnchor = findLine('subsMod.configure(() => ({');
console.log('定位:', { mcpStart, mcpEnd, aiPackCmt, aiPackEnd, aiCfgCmt, aiCfgEnd, appCmt, appEnd, cfgAnchor });

// 从后往前切除
lines.splice(appCmt - 1, appEnd - appCmt + 1, '  appMod.registerIpc(ipcMain);');   // app:open* 块 → registerIpc
lines.splice(aiCfgCmt - 1, aiCfgEnd - aiCfgCmt + 1);                              // ai:getConfig…ai:run 段整体删除
lines.splice(aiPackCmt - 1, aiPackEnd - aiPackCmt + 1, '  aiMod.registerIpc(ipcMain);');   // ai:pack 块 → registerIpc
lines.splice(mcpStart - 1, mcpEnd - mcpStart + 1, '  mcpMod.registerIpc(ipcMain);');       // mcp 块 → registerIpc
// configure 惰性注入（同既有模块模式）
lines.splice(cfgAnchor + 1, 0,
  "const mcpMod = require('./lib/ipc_mcp');",
  "const aiMod = require('./lib/ipc_ai');",
  "const appMod = require('./lib/ipc_app');",
  "mcpMod.configure(() => ({ settings, settingsSaveResult, userData, dialog, win }));",
  "aiMod.configure(() => ({ win, userData, settings, settingsSaveResult, insideOutDir, stripFileExt, aiTextSource, snapFfmpeg, probeDuration }));",
  "appMod.configure(() => ({ insideAllowedDir }));");
fs.writeFileSync(P, lines.join('\n'));
console.log('B6 切除完成，main.js 新行数:', lines.length);
