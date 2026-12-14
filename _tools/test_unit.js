#!/usr/bin/env node
// 2.2 test:unit 运行器：按 docs/TESTING.md 登记表跑全部 unit+阻断测试（确定性、离线）。
// P2 evals_* 已入登记表由本运行器统一驱动，不再硬编码绕过登记。
// 任一失败即非零退出（发布流水线 test job 据此变红、不产安装包）。
'use strict';
const path = require('path');
const { spawnSync } = require('child_process');
const { parseRegistry } = require('./check_test_registry.js');
const ROOT = path.join(__dirname, '..');
const rows = (parseRegistry() || []).filter(r => r.category === 'unit' && r.blocking === '是' && r.path !== '_tools/test_unit.js');
if (!rows.length) { console.error('FAIL: 登记表无 unit 阻断测试'); process.exit(1); }
let failed = 0;
for (const r of rows) {
  const res = spawnSync(process.execPath, [path.join(ROOT, r.path)], { stdio: 'inherit', timeout: 180000 });
  const ok = res.status === 0;
  console.log(`${ok ? 'PASS' : 'FAIL'} | unit | ${r.path}`);
  if (!ok) failed++;
}
console.log(`----\nunit: ${rows.length - failed}/${rows.length} 通过`);
process.exit(failed ? 1 : 0);
