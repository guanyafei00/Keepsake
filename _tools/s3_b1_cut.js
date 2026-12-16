#!/usr/bin/env node
// S3 B1：main.js 回溯子系统切除脚本（从后往前按行号操作，每段前断言锚点内容防切错行）
'use strict';
const fs = require('fs');
const P = 'app/main.js';
const lines = fs.readFileSync(P, 'utf8').split('\n');
const assertLine = (n, expect) => {
  const actual = lines[n - 1];
  if (!actual.includes(expect)) throw new Error(`锚点断言失败 行${n} 期望含 "${expect}"，实际: ${actual.slice(0, 120)}`);
};
// 断言（先全部验证，再动刀）
assertLine(831, '回溯补位状态');
assertLine(839, '_pendingBackfillTimer');
assertLine(847, 'drainBackfills');
assertLine(1833, 'drainBackfills');
assertLine(3042, 'runBackfill(real, { auto: true })');
assertLine(3065, 'runGapBackfill(real).catch');
assertLine(3430, '公众号历史回溯');
assertLine(3537, 'finished, ...mpBackfillSnapshot');
assertLine(3544, '}');
assertLine(3545, "mpadmin:state");
assertLine(3574, '});');
assertLine(3575, '回溯下载');
assertLine(3746, 'return r2;');
assertLine(3747, '}');
assertLine(3754, 'await runBackfill(real);');
assertLine(3058, 'runBackfill'); // 注释「失败退避在 runBackfill 内记录」
assertLine(2819, 'xhsDate'); // 全局完整性哨兵
assertLine(841, 'new DownloadQueue');

// 从后往前切（行号不漂移）
const cut = (s, e) => lines.splice(s - 1, e - s + 1);
// 3754: subs:backfill 内 runBackfill 调用 → 模块引用
assertLine(3754, 'runBackfill');
lines[3754 - 1] = lines[3754 - 1].replace('await runBackfill(real);', 'await backfillMod.runBackfill(real);');
// 3575-3747: 调度引擎四函数 + 前导注释块删除
cut(3575, 3747);
// 3545-3574: mpadmin:* handlers → registerIpc 一行
assertLine(3545, 'mpadmin:state');
cut(3545, 3574);
lines.splice(3545 - 1, 0, '  backfillMod.registerIpc(ipcMain);');
// 3430-3544: 公众号回溯辅助函数区删除
assertLine(3430, '公众号历史回溯');
cut(3430, 3544);
// 3065: runGapBackfill 调用
assertLine(3065, 'runGapBackfill');
lines[3065 - 1] = lines[3065 - 1].replace('runGapBackfill(real).catch', 'backfillMod.runGapBackfill(real).catch');
// 3042: runBackfill 自动回溯调用
assertLine(3042, 'runBackfill');
lines[3042 - 1] = lines[3042 - 1].replace('runBackfill(real, { auto: true })', 'backfillMod.runBackfill(real, { auto: true })');
// 3058 注释（行号在 3042 之后但 3065 之前，3042 行替换不影响行数——单行替换）——行号未漂移
assertLine(3058, 'runBackfill');
lines[3058 - 1] = lines[3058 - 1].replace('runBackfill 内记录', 'backfillMod.runBackfill 内记录');
// 1833: drainBackfills 调用
assertLine(1833, 'drainBackfills');
lines[1833 - 1] = lines[1833 - 1].replace('try { drainBackfills(); }', 'try { backfillMod.drainBackfills(); }');
// 847: 队列回调 drainBackfills
assertLine(847, 'drainBackfills');
lines[847 - 1] = lines[847 - 1].replace('try { drainBackfills(); }', 'try { backfillMod.drainBackfills(); }');
// 831-839: 状态声明区 → require + 惰性 configure（箭头闭包运行时求值防 TDZ）
cut(831, 839);
lines.splice(831 - 1, 0,
  '// 回溯子系统已整体迁出 app/lib/ipc_backfill.js（S3 B1）：回溯调度引擎 + 公众号历史回溯 + mpadmin:* IPC。',
  '// configure 必须在队列构造（下方 new DownloadQueue）之前——queue.push() 启动恢复会同步触发回调调',
  '// drainBackfills()；deps 用惰性箭头闭包，运行时求值，防各符号声明位置 TDZ。',
  'const backfillMod = require(\'./lib/ipc_backfill\');',
  'backfillMod.configure(() => ({ queue, win, toastMsg, subStillActive, kwMatch, engineForFeedItem, enqueueXhsNote, xhsDate, _wereadGate }));');

fs.writeFileSync(P, lines.join('\n'));
console.log('B1 切除完成，main.js 新行数:', lines.length);
