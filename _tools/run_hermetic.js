#!/usr/bin/env node
// 5.1 hermetic 测试入口（审计要求）：纯 Node/任意检出/受限沙箱可复现的 unit 全量。
// 与 test_unit.js 同一登记表驱动，差异：
//   ① 子进程带 hermetic 预加载（条件化 electron mock）
//   ② 测试已通过 _tools/hermetic.js 做到 CRLF 免疫 + 平台自适应 fixture + 探测注入缝
// 用法：node _tools/run_hermetic.js   （任一失败非零退出）
'use strict';
const path = require('path');
const { spawnSync } = require('child_process');
const { parseRegistry } = require('./check_test_registry.js');
const ROOT = path.join(__dirname, '..');
const rows = (parseRegistry() || []).filter(r => r.category === 'unit' && r.blocking === '是' && r.path !== '_tools/test_unit.js' && r.path !== '_tools/run_hermetic.js');
if (!rows.length) { console.error('FAIL: 登记表无 unit 阻断测试'); process.exit(1); }
const preload = path.join(__dirname, 'hermetic_preload.js');
const env = Object.assign({}, process.env, {
  NODE_OPTIONS: [process.env.NODE_OPTIONS, '--require ' + preload.replace(/\\/g, '/')].filter(Boolean).join(' '),
  KEEPSAKE_HERMETIC: '1',
});
let failed = 0;
for (const r of rows) {
  const res = spawnSync(process.execPath, [path.join(ROOT, r.path)], { stdio: 'inherit', timeout: 180000, env });
  const ok = res.status === 0;
  console.log(`${ok ? 'PASS' : 'FAIL'} | hermetic | ${r.path}`);
  if (!ok) failed++;
}
console.log(`----\nhermetic unit: ${rows.length - failed}/${rows.length} 通过`);
process.exit(failed ? 1 : 0);
