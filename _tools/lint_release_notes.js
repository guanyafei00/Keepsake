#!/usr/bin/env node
// Release notes 红线 lint（2026-12-05 审计转化：记忆文本 → 机制强制）
// 红线来源（原 .workbuddy/memory/MEMORY.md 铁律 2/5/6）：
//   · 只做不说：微信视频号/小红书/公众号追更能力不进 release notes
//   · 对外文案禁 AI 味：不堆 emoji、不满屏 bold、不宣传腔
//   · 定位统一：禁「下载器/破解/去水印」；删帖检测不吹独家
// 用法：node _tools/lint_release_notes.js <notes.txt>   （或 --self 自测）
// 退出码：0=通过 1=违规（违规明细打到 stdout）
'use strict';
const fs = require('fs');

const FORBIDDEN_TERMS = [
  // 受控平台（追更能力只做不说，任何出现即违规——notes 历史上从未出现）
  '视频号', '小红书', '公众号', '微信读书', 'weread', 'xiaohongshu',
  // 定位统一
  '破解', '去水印', '下载器', '独家', '赋能', '一站式', '碾压', '竞品没有',
  // AI 味宣传腔
  ' revolutionary', ' game-changer', '最强', '完美',
];

const EMOJI_RE = /[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/u;

function lint(text) {
  const hits = [];
  for (const t of FORBIDDEN_TERMS) {
    if (text.toLowerCase().includes(t.toLowerCase())) hits.push('禁词: ' + t);
  }
  const emojis = text.match(new RegExp(EMOJI_RE.source, 'gu')) || [];
  if (emojis.length) hits.push('emoji x' + emojis.length + '（对外文案不堆 emoji）');
  // 满屏 bold：超过 8 个 ** 粗体段视为堆砌
  const boldCount = (text.match(/\*\*[^*]+\*\*/g) || []).length;
  if (boldCount > 8) hits.push('bold 段 ' + boldCount + ' 个（>8 视为宣传腔堆砌）');
  return hits;
}

function selfTest() {
  const bad1 = '## 更新点\n- 支持小红书订阅追更 🎉\n- **独家** 破解能力 **赋能** **一站式** **最强** **完美** **revolutionary** **game-changer** 体验';
  const good1 = '## 更新点\n- 订阅检查失败时自动暂停并通知\n- 队列支持批量重试\n- 修复若干稳定性问题';
  const r1 = lint(bad1), r2 = lint(good1);
  const ok = r1.length >= 3 && r2.length === 0;
  console.log('selftest bad hits:', r1.length, JSON.stringify(r1));
  console.log('selftest good hits:', r2.length);
  if (!ok) { console.error('SELFTEST FAIL'); process.exit(1); }
  console.log('SELFTEST PASS');
  return;
}

if (process.argv[2] === '--self') { selfTest(); process.exit(0); }
const file = process.argv[2];
if (!file || !fs.existsSync(file)) { console.error('用法: node _tools/lint_release_notes.js <notes.txt> | --self'); process.exit(1); }
const hits = lint(fs.readFileSync(file, 'utf8'));
if (hits.length) { hits.forEach(h => console.log('VIOLATION:', h)); process.exit(1); }
console.log('LINT PASS');
