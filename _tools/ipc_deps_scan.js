#!/usr/bin/env node
// S3 依赖粗检：给定 main.js 行区间，输出块内自由变量（引用但未在块内声明的顶层符号）
// 用法: node _tools/ipc_deps_scan.js <startLine> <endLine> [startLine2 endLine2 ...]
// 粗检目的：生成 register(deps) 的候选依赖清单，人工确认后建模块。非 AST，结果需人工审。
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const mainSrc = fs.readFileSync(path.join(ROOT, 'app/main.js'), 'utf8');
const mainLines = mainSrc.split('\n');
const args = process.argv.slice(2).map(Number);
if (args.length < 2 || args.length % 2) { console.error('用法: node ipc_deps_scan.js <start> <end> [...]'); process.exit(1); }

// main.js 顶层声明集（缩进 0 的 const/let/var/function + require 解构）
const topLevel = new Set();
for (const l of mainLines) {
  const m = l.match(/^(?:const|let|var)\s+([A-Za-z_$][\w$]*)/);
  if (m) topLevel.add(m[1]);
  const m2 = l.match(/^function\s+([A-Za-z_$][\w$]*)/);
  if (m2) topLevel.add(m2[1]);
  const m3 = l.match(/^(?:const|let|var)\s*\{([^}]*)\}\s*=\s*require/);
  if (m3) m3[1].split(',').forEach(x => { const id = x.trim().split(/[:\s]/)[0]; if (id) topLevel.add(id); });
}

// 块文本
let block = '';
for (let i = 0; i < args.length; i += 2) {
  const [s, e] = [args[i], args[i + 1]];
  block += mainLines.slice(s - 1, e).join('\n') + '\n';
}

// 块内声明的标识符（const/let/var/function/class/参数/箭头函数）
const declared = new Set();
for (const m of block.matchAll(/(?:const|let|var)\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
for (const m of block.matchAll(/function\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
for (const m of block.matchAll(/class\s+([A-Za-z_$][\w$]*)/g)) declared.add(m[1]);
for (const m of block.matchAll(/\(?\s*([A-Za-z_$][\w$]*(?:\s*,\s*[A-Za-z_$][\w$]*)*)\s*\)?\s*=>/g))
  m[1].split(',').forEach(x => { const id = x.trim().replace(/^\(|\)$/g, '').trim(); if (/^[A-Za-z_$][\w$]*$/.test(id)) declared.add(id); });
for (const m of block.matchAll(/function\s*\(([^)]*)\)/g)) m[1].split(',').forEach(x => { const id = x.trim(); if (/^[A-Za-z_$][\w$]*$/.test(id)) declared.add(id); });

// 块内引用的标识符
const used = new Set();
for (const m of block.matchAll(/(?<![\w$.:'"])([A-Za-z_$][\w$]*)/g)) used.add(m[1]);

// 自由变量 = used - declared，且属于 main.js 顶层声明集
const NODE_BUILTIN = new Set(['require','module','exports','process','Buffer','console','Math','JSON','Object','Array','String','Number','Boolean','Date','Error','Promise','Set','Map','RegExp','parseInt','parseFloat','isNaN','setTimeout','setInterval','clearTimeout','clearInterval','URL','URLSearchParams','crypto','fs','path','os']);
const free = [...used].filter(id => topLevel.has(id) && !declared.has(id) && !NODE_BUILTIN.has(id)).sort();
console.log('自由变量候选（deps 清单，需人工审）:');
console.log(free.join(', '));
