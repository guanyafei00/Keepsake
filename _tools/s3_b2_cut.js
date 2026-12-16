#!/usr/bin/env node
// S3 B2：main.js weread/asr/srt 域切除（从后往前按行号，每段前断言锚点防切错行）
'use strict';
const fs = require('fs');
const P = 'app/main.js';
const lines = fs.readFileSync(P, 'utf8').split('\n');
const assertLine = (n, expect) => {
  const actual = lines[n - 1];
  if (!actual.includes(expect)) throw new Error(`锚点断言失败 行${n} 期望含 "${expect}"，实际: ${actual.slice(0, 120)}`);
};
// 定位（动态行号，防漂移）
const findLine = (needle, from = 0) => {
  const i = lines.findIndex((l, idx) => idx >= from && l.includes(needle));
  if (i < 0) throw new Error(`找不到锚点: ${needle}`);
  return i + 1;
};

const asrStart = findLine("ipcMain.handle('asr:models'");
const srtBurnEnd = findLine("return { ok: true };", findLine("ipcMain.handle('srt:burn'") - 1);   // srt:burn 块内 return
const asrEnd = srtBurnEnd + 1;   // });
assertLine(asrEnd, '});');
const wereadStart = findLine("ipcMain.handle('weread:login'");
const wereadClear = findLine("ipcMain.handle('weread:clearExpired'");
const wereadEnd = findLine('return { ok: true };', wereadClear - 1) + 1;   // });
assertLine(wereadEnd, '});');
const toastedDecl = findLine('let _wereadExpiredToasted = false;');
const asrDlDecl = findLine('const _asrDownloading = new Set();');
const asrCancelDecl = findLine('const _asrCanceling = new Set();');
const cfgAnchor = findLine('backfillMod.configure(() => ({');
const refRows = lines.map((l, i) => l.includes('_wereadExpiredToasted') ? i + 1 : null).filter(Boolean);
console.log('行号定位:', { asrStart, asrEnd, wereadStart, wereadEnd, toastedDecl, asrDlDecl, asrCancelDecl, cfgAnchor, refRows });

// 校验：引用行只有声明 + weread:login 复位 + 检查循环读写
const expected = new Set([toastedDecl, wereadStart + 4]);   // weread:login 内复位行
for (const r of refRows) if (!expected.has(r) && r !== toastedDecl) assertLine(r, '_wereadExpiredToasted');

// 从后往前切
// 1) asr/srt 区 → registerIpc
lines.splice(asrStart - 1, asrEnd - asrStart + 1, '  asrMod.registerIpc(ipcMain);');
// 2) weread 区 → registerIpc
lines.splice(wereadStart - 1, wereadEnd - wereadStart + 1, '  wereadMod.registerIpc(ipcMain);');
// 3) 检查循环 _wereadExpiredToasted 引用 → 模块状态（行内替换，行数不变）
for (let i = 0; i < lines.length; i++) {
  if (lines[i].includes('_wereadExpiredToasted')) {
    lines[i] = lines[i].replace(/!_wereadExpiredToasted/g, '!wereadMod.toastState.expiredToasted')
                       .replace(/_wereadExpiredToasted = true/g, 'wereadMod.toastState.expiredToasted = true')
                       .replace(/_wereadExpiredToasted = false/g, 'wereadMod.toastState.expiredToasted = false');
  }
}
// 4) 声明删除（ toastedDecl 在 2900 区，asrDl 669 区——先删大行号）
lines.splice(toastedDecl - 1, 1);
// 5) _asrDownloading/_asrCanceling 声明删除（相邻两行，删大行号者）
lines.splice(asrCancelDecl - 1, 1);
lines.splice(asrDlDecl - 1, 1);
// 6) configure 区加两个模块
lines.splice(cfgAnchor, 0,
  "const wereadMod = require('./lib/ipc_weread');",
  "wereadMod.configure(() => ({ win, checkAllSubs, _wereadGate }));",
  "const asrMod = require('./lib/ipc_asr');",
  "asrMod.configure(() => ({ win, settingsSaveResult, insideOutDir, enqueueTranscribe, enqueueTranslate, enqueueBurn, asrQueue, toastMsg }));");

fs.writeFileSync(P, lines.join('\n'));
console.log('B2 切除完成，main.js 新行数:', lines.length);
