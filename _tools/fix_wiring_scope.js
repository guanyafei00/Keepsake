#!/usr/bin/env node
// 找 bug 修复 #1：B2-B6 接线块误落在 new DownloadQueue 回调体内
// 症状：queue 构造不触发回调 → 启动后全部域模块 ctx 未注入（handler 一调就炸）；
//       setDeltaBroadcast 每次 push 重置基线（delta 退化为每次全量）。
// 修法：require/configure 块上移到队列构造之前（与 backfillMod 同位）；
//       setDeltaBroadcast 移到回调闭合之后。
'use strict';
const fs = require('fs');
const P = 'app/main.js';
const lines = fs.readFileSync(P, 'utf8').split('\n');

const L = (n) => lines[n - 1];
// 锚点断言
if (!L(835).includes('queue = new DownloadQueue(snapshot => {')) throw new Error('835 锚点失败: ' + L(835));
if (!L(836).includes("const wereadMod = require('./lib/ipc_weread');")) throw new Error('836 锚点失败: ' + L(836));
if (!L(855).includes('settingsMod.configure(')) throw new Error('855 锚点失败: ' + L(855));
if (L(851).indexOf('queue.setDeltaBroadcast') !== 0) throw new Error('851 锚点失败: ' + L(851));
if (!L(852).includes("const cookieMod = require('./lib/ipc_cookie');")) throw new Error('852 锚点失败: ' + L(852));

// 1) 摘出接线块 836-855（20 行），拆成 configure 块与 setDeltaBroadcast
const block = lines.splice(835, 20);   // 0-based: 索引 835 = 行 836
const deltaLine = block.find(l => l.startsWith('queue.setDeltaBroadcast'));
const cfgBlock = block.filter(l => !l.startsWith('queue.setDeltaBroadcast'));
const deltaComment = block.find(l => l.includes('S5b'));   // 注释行在 deltaLine 之前一行
if (!deltaLine || !cfgBlock.length) throw new Error('块内摘取失败');

// 2) configure 块插到 833（backfillMod.configure）之后
lines.splice(833, 0, ...cfgBlock);

// 3) setDeltaBroadcast 插到回调闭合之后（动态定位构造行，再配平）
const ctorIdx = lines.findIndex(l => l.includes('queue = new DownloadQueue(snapshot => {'));
if (ctorIdx < 0) throw new Error('找不到队列构造行');
let depth = 0, opened = false, closeLine = -1;
for (let i = ctorIdx; i < lines.length; i++) {   // 0-based 从构造行起
  for (const ch of lines[i]) { if (ch === '{') { depth++; opened = true; } else if (ch === '}') depth--; }
  if (opened && depth <= 0) { closeLine = i + 1; break; }
}
if (closeLine < 0 || !lines[closeLine - 1].includes('});')) throw new Error('回调闭合定位失败: ' + closeLine);
lines.splice(closeLine, 0, deltaComment, deltaLine);

fs.writeFileSync(P, lines.join('\n'));
console.log('修复完成：configure 块 → 行 834 起；setDeltaBroadcast → 行 ' + (closeLine + 2) + '；main.js 新行数 ' + lines.length);
