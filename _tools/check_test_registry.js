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
  const out = [];
  const scan = (dir, re) => {
    const abs = path.join(ROOT, dir);
    if (!fs.existsSync(abs)) return;
    for (const f of fs.readdirSync(abs)) if (re.test(f)) out.push(dir + '/' + f);
  };
  scan('_tools', /^test_.*\.js$/);
  scan('app/test', /\.test\.js$/);
  scan('test', /\.test\.js$/);
  scan('app/tools', /^test-.*\.js$/);
  scan('app/tools/e2e', /\.js$/);
  return out.sort();
}

const rows = parseRegistry();
if (!rows) { console.error('FAIL: 缺 docs/TESTING.md 测试分类登记表'); process.exit(1); }
const fails = [];
const registered = new Map(rows.map(r => [r.path, r]));
for (const f of testFilesOnDisk())
  if (!registered.has(f)) fails.push(`未登记测试脚本: ${f}（先在 docs/TESTING.md 分类再提交）`);
for (const r of rows) {
  if (!CATEGORIES.includes(r.category)) fails.push(`${r.path}: 类别非法 "${r.category}"（须 ${CATEGORIES.join('/')}）`);
  for (const k of ['network', 'login', 'writes', 'platform', 'duration', 'blocking'])
    if (!r[k]) fails.push(`${r.path}: 登记字段 ${k} 为空`);
  if ((r.category === 'live' || r.network === '是') && r.blocking === '是')
    fails.push(`${r.path}: 联网/live 测试不得阻断发布（只许手动/定时）`);
  if (r.blocking === '是' && !fs.existsSync(path.join(ROOT, r.path)))
    fails.push(`${r.path}: 阻断发布的测试文件不存在`);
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
