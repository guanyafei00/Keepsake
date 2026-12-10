#!/usr/bin/env node
// 3.6 Markdown 本地链接/路径存在检查：README、docs/**、THIRD-PARTY-NOTICES、PR 模板、根治理文档。
// 只查本地相对链接（含图片），跳过 http(s)/mailto/纯锚点；锚点后缀剥掉后验文件存在。
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');

function mdFiles() {
  const out = [];
  const add = p => { if (fs.existsSync(path.join(ROOT, p))) out.push(p); };
  ['README.md', 'THIRD-PARTY-NOTICES.md', 'CONTRIBUTING.md', 'SECURITY.md', 'SUPPORT.md',
   'CODE_OF_CONDUCT.md', '.github/PULL_REQUEST_TEMPLATE.md'].forEach(add);
  (function walk(dir) {
    for (const e of fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true })) {
      const p = dir + '/' + e.name;
      if (e.isDirectory()) walk(p); else if (e.name.endsWith('.md')) out.push(p);
    }
  })('docs');
  return out;
}

let checked = 0; const fails = [];
for (const rel of mdFiles()) {
  const src = fs.readFileSync(path.join(ROOT, rel), 'utf8').replace(/```[\s\S]*?```/g, '');
  const re = /!?\[[^\]]*\]\(([^)\s]+)(?:\s+"[^"]*")?\)/g;
  let m;
  while ((m = re.exec(src))) {
    let target = m[1].replace(/^<|>$/g, '');
    if (/^(https?:|mailto:|#)/i.test(target)) continue;
    target = decodeURIComponent(target.split('#')[0]);
    if (!target) continue;
    checked++;
    const abs = path.resolve(path.dirname(path.join(ROOT, rel)), target);
    if (!fs.existsSync(abs)) fails.push(`${rel}: 本地链接不存在 -> ${m[1]}`);
  }
}
if (fails.length) { fails.forEach(f => console.error('FAIL:', f)); process.exit(1); }
console.log(`LINKS PASS: ${mdFiles().length} 个 Markdown 文件，${checked} 条本地链接全部存在`);
