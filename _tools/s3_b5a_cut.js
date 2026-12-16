#!/usr/bin/env node
// S3 B5a：cookie/pixiv 域切除（动态锚点，从后往前）
'use strict';
const fs = require('fs');
const P = 'app/main.js';
const lines = fs.readFileSync(P, 'utf8').split('\n');
const findLine = (needle, from = 0) => {
  const i = lines.findIndex((l, idx) => idx >= from && l.includes(needle));
  if (i < 0) throw new Error(`找不到锚点: ${needle}`);
  return i + 1;
};
const start = findLine("ipcMain.handle('cookie:info'");
const pixivLogout = findLine("ipcMain.handle('pixiv:logout'");
const end = pixivLogout;   // pixiv:logout 是单行 handler
if (!lines[end - 1].includes('pixiv:logout')) throw new Error('pixiv:logout 行断言失败');
const cookieFileDef = findLine('function cookieFile()');
const cookieFileCmt = cookieFileDef - 1;   // 前导注释行（===== Cookie 管理 =====）
if (!lines[cookieFileCmt - 1].includes('Cookie 管理')) throw new Error('cookieFile 前导注释断言失败: ' + lines[cookieFileCmt - 1]);
const cfgAnchor = findLine('queueMod.configure');
console.log('定位:', { start, pixivLogout, cookieFileDef, cfgAnchor });
// 从后往前：cookieFile 定义(2116) 在 cookie 区(2117+)之前——先删大区间再删小声明
lines.splice(start - 1, end - start + 1, '  cookieMod.registerIpc(ipcMain);');
lines.splice(cookieFileCmt - 1, cookieFileDef - cookieFileCmt + 1);
// configure 注入
lines.splice(cfgAnchor, 0,
  "const cookieMod = require('./lib/ipc_cookie');",
  "cookieMod.configure(() => ({ win, shell, dialog, enginePick, userData }));");
fs.writeFileSync(P, lines.join('\n'));
console.log('B5a 切除完成，main.js 新行数:', lines.length);
