#!/usr/bin/env node
// 2.2 测试分类登记检查：docs/TESTING.md 是唯一登记表（路径|类别|联网|登录态|写位置|平台|耗时|阻断发布）。
// 仓库里每个测试脚本必须登记；unit+阻断=是 的必须真实存在。只有确定性测试进 CI。
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const CATEGORIES = ['unit', 'contract', 'integration', 'live', 'manual'];

function parseRegistry() {
  const doc = path.join(ROOT, 'docs/TESTING.md');
  if (!fs.existsSync(doc)) return null;
  const rows = [];
  for (const line of fs.readFileSync(doc, 'utf8').split('\n')) {
    const m = /^\|\s*`([^`]+)`\s*\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|([^|]*)\|/.exec(line);
    if (m) rows.push({ path: m[1].trim(), category: m[2].trim(), network: m[3].trim(),
      login: m[4].trim(), writes: m[5].trim(), platform: m[6].trim(), duration: m[7].trim(), blocking: m[8].trim() });
  }
  return rows;
}

function testFilesOnDisk() {
  // P3 假绿修复：递归扫描（旧版只扫顶层，子目录新测试不登记也过；且漏 test-*.js 在 _tools、
  // *.test.js 在 app/tools 等形态）。node_modules 与 qa-state 等产物目录跳过。
  const out = [];
  const SKIP = new Set(['node_modules', 'qa-state', '.git', 'dist']);
  const walk = dir => {
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) return;
    for (const ent of fs.readdirSync(abs, { withFileTypes: true })) {
      if (ent.isDirectory()) { if (!SKIP.has(ent.name)) walk(dir + '/' + ent.name); }
      else if (/^(test[_-].*|evals_.*|.*\.test)\.js$/.test(ent.name)) out.push(dir + '/' + ent.name);   // P2 evals_* 同为回归测试，未登记不得绕过门禁
    }
  };
  for (const d of ['_tools', 'app/test', 'test', 'app/tools']) walk(d);
  // e2e harness 全部 js 都是测试/运行器（旧口径保留）
  const e2e = path.join(ROOT, 'app/tools/e2e');
  if (fs.existsSync(e2e)) for (const f of fs.readdirSync(e2e))
    if (/\.js$/.test(f) && !out.includes('app/tools/e2e/' + f)) out.push('app/tools/e2e/' + f);
  return out.sort();
}

const rows = parseRegistry();
if (!rows) { console.error('FAIL: 缺 docs/TESTING.md 测试分类登记表'); process.exit(1); }
const fails = [];
const registered = new Map();
for (const r of rows) {
  if (registered.has(r.path)) fails.push(`登记表重复行: ${r.path}（P3：重复登记会掩盖类别/阻断口径冲突）`);
  registered.set(r.path, r);
}
for (const f of testFilesOnDisk())
  if (!registered.has(f)) fails.push(`未登记测试脚本: ${f}（先在 docs/TESTING.md 分类再提交）`);
for (const r of rows) {
  if (!CATEGORIES.includes(r.category)) fails.push(`${r.path}: 类别非法 "${r.category}"（须 ${CATEGORIES.join('/')}）`);
  for (const k of ['network', 'login', 'writes', 'platform', 'duration', 'blocking'])
    if (!r[k]) fails.push(`${r.path}: 登记字段 ${k} 为空`);
  if ((r.category === 'live' || r.network === '是') && r.blocking === '是')
    fails.push(`${r.path}: 联网/live 测试不得阻断发布（只许手动/定时）`);
  if (!['是', '否'].includes(r.blocking)) fails.push(`${r.path}: 阻断发布字段非法 "${r.blocking}"（须 是/否）`);
  if (!['是', '否', '可选'].includes(r.network)) fails.push(`${r.path}: 联网字段非法 "${r.network}"（须 是/否/可选）`);
  // 全部登记行都必须真实存在（P3：旧版只查阻断行，非阻断行指向已删文件也假绿）
  if (!fs.existsSync(path.join(ROOT, r.path)))
    fails.push(`${r.path}: 登记的测试文件不存在`);
}
for (const want of ['_tools/test_gone_states.js', '_tools/test_backup_a3.js',
                    '_tools/test_archive_manifest.js', '_tools/test_risk_tiers.js']) {
  const r = registered.get(want);
  if (!r || r.category !== 'unit' || r.blocking !== '是')
    fails.push(`${want} 必须登记为 unit 且阻断发布（2.2）`);
}
if (fails.length) { fails.forEach(f => console.error('FAIL:', f)); process.exit(1); }
const unit = rows.filter(r => r.category === 'unit' && r.blocking === '是');
console.log(`TEST REGISTRY PASS: ${rows.length} 个脚本全登记，unit 阻断 ${unit.length} 个进 CI`);
module.exports = { parseRegistry };
