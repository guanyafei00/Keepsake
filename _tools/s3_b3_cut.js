#!/usr/bin/env node
// S3 B3：subs/storage/lib:openSource/archive/risk 域切除（动态锚点，从后往前）
'use strict';
const fs = require('fs');
const P = 'app/main.js';
const lines = fs.readFileSync(P, 'utf8').split('\n');
const findLine = (needle, from = 0) => {
  const i = lines.findIndex((l, idx) => idx >= from && l.includes(needle));
  if (i < 0) throw new Error(`找不到锚点: ${needle}`);
  return i + 1;
};
const start = findLine("ipcMain.handle('subs:getStatus'");
const resumeStart = findLine("ipcMain.handle('subs:resume'");
const end = findLine('return { ok: true };', resumeStart - 1) + 1;   // subs:resume 的 });
if (!lines[end - 1].includes('});')) throw new Error('subs:resume 尾行断言失败: ' + lines[end - 1]);
const cfgAnchor = findLine('asrMod.configure(() => ({');
lines.splice(start - 1, end - start + 1, '  subsMod.registerIpc(ipcMain);');
lines.splice(cfgAnchor, 0,
  "const subsMod = require('./lib/ipc_subs');",
  "subsMod.configure(() => ({ win, shell, dialog, queue, checkAllSubs, insideOutDir, CHECK_INTERVAL_MS, CHECK_ROUND_HOST_QUOTA, stripFileExt }));");
fs.writeFileSync(P, lines.join('\n'));
console.log('B3 切除完成，main.js 新行数:', lines.length);
