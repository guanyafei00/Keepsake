#!/usr/bin/env node
// 2.1/2.2/2.4/3.6 contract 门禁：ASAR 断言自测、链接、发布预检、工作流、测试登记、设计审计。
// npm test = test:unit + 本脚本；任一红即阻断发布。
'use strict';
const path = require('path');
const { spawnSync } = require('child_process');
const checks = [
  ['check_asar.js', '--selftest'],
  ['check_asar.js', '--check-config'],
  ['check_links.js'],
  ['check_release.js'],
  ['check_workflows.js'],
  ['check_test_registry.js'],
  ['audit_design_v2.js'],
];
let failed = 0;
for (const [script, ...argv] of checks) {
  const res = spawnSync(process.execPath, [path.join(__dirname, script), ...argv], { stdio: 'inherit', timeout: 120000 });
  const ok = res.status === 0;
  console.log(`${ok ? 'PASS' : 'FAIL'} | contract | ${script} ${argv.join(' ')}`);
  if (!ok) failed++;
}
console.log(`----\ncontract: ${checks.length - failed}/${checks.length} 通过`);
process.exit(failed ? 1 : 0);
