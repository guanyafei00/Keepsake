#!/usr/bin/env node
// 模块 deps 核对：每个 ipc_*.js 内 ctx() 解构的属性集 vs main.js configure 工厂提供的属性集
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const mods = ['ipc_backfill', 'ipc_weread', 'ipc_asr', 'ipc_subwork', 'ipc_subs', 'ipc_queue', 'ipc_cookie', 'ipc_settings', 'ipc_mcp', 'ipc_ai', 'ipc_app'];
let bad = 0;
for (const m of mods) {
  const src = fs.readFileSync(path.join(ROOT, 'app/lib/' + m + '.js'), 'utf8');
  // 收集模块内所有 ctx 解构：const { a, b } = ctx() / ctx?.() / _getCtx()  及零散 ctx().x
  const need = new Set();
  for (const mm of src.matchAll(/(?:const|let)\s*\{([^}]+)\}\s*=\s*(?:_?getCtx|ctx)\s*\(\)/g))
    mm[1].split(',').forEach(s => { const k = s.trim().split(/[:=]/)[0].trim(); if (k) need.add(k); });
  for (const mm of src.matchAll(/\b(?:_?getCtx|ctx)\s*\(\)\s*\.\s*([A-Za-z_$][\w$]*)/g)) need.add(mm[1]);
  // main.js 工厂提供的属性
  const main = fs.readFileSync(path.join(ROOT, 'app/main.js'), 'utf8');
  const cfgRe = new RegExp(m.replace('ipc_', '') + 'Mod\\.configure\\(\\(\\) => \\(\\{([^}]*)\\}\\)\\)');
  const cfg = main.match(cfgRe);
  if (!cfg) { console.log(m + ': main.js 找不到 configure 工厂！'); bad++; continue; }
  const have = new Set(cfg[1].split(',').map(s => s.trim().split(':')[0].trim()).filter(Boolean));
  const missing = [...need].filter(k => !have.has(k));
  const unused = [...have].filter(k => !need.has(k));
  if (missing.length) { console.log(m + ' ✗ 漏 deps: ' + missing.join(', ')); bad++; }
  else console.log(m + ' ✓ deps 完整' + (unused.length ? '（未用: ' + unused.join(',') + '）' : ''));
}
console.log(bad ? 'FAIL | 共 ' + bad + ' 个模块 deps 缺失' : 'PASS | 全部 11 个模块 deps 完整 ✓');
process.exit(bad ? 1 : 0);
