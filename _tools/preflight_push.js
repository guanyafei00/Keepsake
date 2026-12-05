#!/usr/bin/env node
// push 前预检（2026-12-05 审计转化：记忆「git add 前必扫未跟踪凭据」→ 机制强制）
// 检查工作区未跟踪文件中是否有凭据类文件（cookie/token/secret/credential），
// 任何命中即退出码 1——防止 B 站登录态等被 git add -A 推上公开仓库（0.3.1 实锤泄露面）。
// 用法：node _tools/preflight_push.js   （在仓库根执行）
'use strict';
const { execSync } = require('child_process');

const out = execSync('git ls-files --others --exclude-standard', { encoding: 'utf8' });
const files = out.split('\n').filter(Boolean);
const RE = /cookie|credential|token|secret|sso|session|登录态/i;
const hits = files.filter(f => RE.test(f));
if (hits.length) {
  hits.forEach(h => console.error('CREDENTIAL RISK (未跟踪):', h));
  console.error('处理：加入 .gitignore 或删除后重试。禁止直接 add。');
  process.exit(1);
}
console.log('PREFLIGHT PASS:', files.length, '个未跟踪文件，无凭据类命中');
