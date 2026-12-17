#!/usr/bin/env node
// 验证：① 回调体与 B1 前原貌一致（仅 drainBackfills→backfillMod.drainBackfills 改名）
//       ② 模块 require 无重复声明
'use strict';
const { execSync } = require('child_process');
const fs = require('fs');
const balanceClose = (lines, from) => {
  let depth = 0, opened = false;
  for (let i = from; i < lines.length; i++) {
    for (const ch of lines[i]) { if (ch === '{') { depth++; opened = true; } else if (ch === '}') depth--; }
    if (opened && depth <= 0) return i;
  }
  return -1;
};
const oldMain = execSync('git show b26b417~1:app/main.js', { maxBuffer: 200 * 1024 * 1024 }).toString().split('\n');
const oldCtor = oldMain.findIndex(l => l.includes('queue = new DownloadQueue(snapshot => {'));
const oc = balanceClose(oldMain, oldCtor);
const oldBody = oldMain.slice(oldCtor + 1, oc).join('\n').replace(/\bdrainBackfills\b/g, 'X.drainBackfills');

const newLines = fs.readFileSync('app/main.js', 'utf8').split('\n');
const ci = newLines.findIndex(l => l.includes('queue = new DownloadQueue(snapshot => {'));
const nc = balanceClose(newLines, ci);
const newBody = newLines.slice(ci + 1, nc).join('\n').replace(/\bbackfillMod\.drainBackfills\b/g, 'X.drainBackfills');

if (oldBody === newBody) console.log('① 回调体与 B1 前原貌逐行一致 ✓');
else {
  const a = oldBody.split('\n'), b = newBody.split('\n');
  console.log('① 不一致！行数:', a.length, b.length);
  let shown = 0;
  for (let i = 0; i < Math.max(a.length, b.length) && shown < 8; i++)
    if (a[i] !== b[i]) { console.log('  差异行', i + 1, JSON.stringify((a[i] || '').slice(0, 70)), 'vs', JSON.stringify((b[i] || '').slice(0, 70))); shown++; }
}
// ② require 去重
const mods = ['weread', 'asr', 'subs', 'queue', 'mcp', 'ai', 'app', 'cookie', 'settings', 'backfill'];
let dup = 0;
for (const m of mods) {
  const hits = newLines.map((l, i) => ({ l, i })).filter(x => x.l.includes('const ' + m + 'Mod = require('));
  if (hits.length !== 1) { console.log('② ' + m + 'Mod require 声明数 = ' + hits.length + '（异常）'); dup++; }
}
console.log(dup === 0 ? '② 10 个模块 require 各恰好 1 处 ✓' : '② 存在异常声明 ' + dup + ' 个');
console.log('回调体范围: 新 ' + (ci + 2) + '-' + nc + ' | 老 ' + (oldCtor + 2) + '-' + (oc + 1));
