#!/usr/bin/env node
// S3 B4：lib:summarize + 识别/队列/受控窗域切除（动态锚点，从后往前）
'use strict';
const fs = require('fs');
const P = 'app/main.js';
const lines = fs.readFileSync(P, 'utf8').split('\n');
const findLine = (needle, from = 0) => {
  const i = lines.findIndex((l, idx) => idx >= from && l.includes(needle));
  if (i < 0) throw new Error(`找不到锚点: ${needle}`);
  return i + 1;
};
const sumStart = findLine("ipcMain.handle('lib:summarize'");
const sumEnd = findLine("return { ok: true, out: outFile, md, docs: txts.length };", sumStart - 1) + 1;
if (!lines[sumEnd - 1].includes('});')) throw new Error('lib:summarize 尾断言失败: ' + lines[sumEnd - 1]);
const qStart = findLine('// 识别 / 队列');
const addDirectEnd = findLine("return { ok: !!item, id: item && item.id };", findLine("ipcMain.handle('queue:addDirect'") - 1) + 1;
if (!lines[addDirectEnd - 1].includes('});')) throw new Error('addDirect 尾断言失败: ' + lines[addDirectEnd - 1]);
const xhsDecl = findLine('let _xhsExpiredToasted = false;');
const ksDecl = findLine('let _ksExpiredToasted = false;');
const zhihuDecl = findLine('let _zhihuExpiredToasted = false;');
const cfgAnchor = findLine('subsMod.configure');
console.log('定位:', { sumStart, sumEnd, qStart, addDirectEnd, xhsDecl, ksDecl, zhihuDecl, cfgAnchor });
// 校验三声明相邻（2811-2816 区，中间隔 weread 已删）
if (Math.abs(ksDecl - xhsDecl) > 2 || Math.abs(zhihuDecl - ksDecl) > 2) throw new Error('三状态声明不相邻，人工核查');
// 从后往前：先删三状态声明（大行号先）
lines.splice(zhihuDecl - 1, 1);
lines.splice(ksDecl - 1, 1);
lines.splice(xhsDecl - 1, 1);
// 检查循环引用改写（行内替换）
for (let i = 0; i < lines.length; i++) {
  lines[i] = lines[i]
    .replace(/!_xhsExpiredToasted/g, '!queueMod.toastState.xhs').replace(/_xhsExpiredToasted = true/g, 'queueMod.toastState.xhs = true')
    .replace(/!_ksExpiredToasted/g, '!queueMod.toastState.ks').replace(/_ksExpiredToasted = true/g, 'queueMod.toastState.ks = true')
    .replace(/!_zhihuExpiredToasted/g, '!queueMod.toastState.zhihu').replace(/_zhihuExpiredToasted = true/g, 'queueMod.toastState.zhihu = true');
}
// 识别/队列区（后段，含 addDirect）删除
lines.splice(qStart - 1, addDirectEnd - qStart + 1, '  // 识别/队列/受控窗域已迁 app/lib/ipc_queue.js（S3 B4）');
// lib:summarize → registerIpc 调用点（registerIpc 一次注册全部，放原 lib:summarize 位置）
lines.splice(sumStart - 1, sumEnd - sumStart + 1, '  queueMod.registerIpc(ipcMain);');
// configure 注入
lines.splice(cfgAnchor, 0,
  "const queueMod = require('./lib/ipc_queue');",
  "queueMod.configure(() => ({ queue, embed, win, insideOutDir, stripFileExt, aiTextSource, saveRemoteCover, markSelfCopiedUrl }));");
fs.writeFileSync(P, lines.join('\n'));
console.log('B4 切除完成，main.js 新行数:', lines.length);
