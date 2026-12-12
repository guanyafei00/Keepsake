#!/usr/bin/env node
// 2.4/2.5 发布预检：tag 与版本、lockfile 根一致、Release Notes、更新清单、平台矩阵、ASAR。
// 用法：node _tools/check_release.js [--tag vX.Y.Z] [--notes <file>] [--update-manifest <update.json>]
//        [--expect-sha256 <hex>] [--asar <app.asar>]
// 无参时跑仓库内静态一致性（CI test job 用）；带 tag/notes/manifest 时为发布前硬闸。
'use strict';
const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const args = {};
for (let i = 2; i < process.argv.length; i += 2) args[process.argv[i].replace(/^--/, '')] = process.argv[i + 1];
const fails = [];
const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'app/package.json'), 'utf8'));
const lock = JSON.parse(fs.readFileSync(path.join(ROOT, 'app/package-lock.json'), 'utf8'));

// lockfile 根一致（名/版本/许可证/依赖声明）+ 每包 integrity
const lockRoot = (lock.packages && lock.packages['']) || {};
if (lock.name !== pkg.name) fails.push(`lockfile name=${lock.name} != package.json ${pkg.name}`);
if (lock.version !== pkg.version) fails.push(`lockfile version=${lock.version} != package.json ${pkg.version}`);
if (lockRoot.version !== pkg.version) fails.push(`lockfile 根 version=${lockRoot.version} != ${pkg.version}`);
if (lockRoot.license !== pkg.license) fails.push(`lockfile 根 license=${lockRoot.license} != package.json ${pkg.license}`);
for (const field of ['dependencies', 'devDependencies', 'optionalDependencies']) {
  const a = JSON.stringify(lockRoot[field] || {}), b = JSON.stringify(pkg[field] || {});
  if (a !== b) fails.push(`lockfile 根 ${field} 与 package.json 不一致: lock=${a} pkg=${b}`);
}
let noIntegrity = 0;
for (const [name, meta] of Object.entries(lock.packages || {})) {
  if (!name) continue;
  if (meta.resolved && !meta.integrity) { noIntegrity++; if (noIntegrity <= 5) fails.push(`lockfile ${name} 有 resolved 无 integrity`); }
}
if (noIntegrity > 5) fails.push(`lockfile 共 ${noIntegrity} 个包缺 integrity`);

// dmg-license 锁定为精确 devDependency（2.4）
const dmg = (pkg.optionalDependencies && pkg.optionalDependencies['dmg-license']) || (pkg.devDependencies && pkg.devDependencies['dmg-license']);
if (!dmg || !/^\d+\.\d+\.\d+$/.test(dmg)) fails.push(`dmg-license 未锁精确版本（现: ${dmg || '未声明'}）`);

// tag = v${version}
if (args.tag && args.tag !== 'v' + pkg.version)
  fails.push(`tag ${args.tag} != v${pkg.version}（package.json version）`);

// Release Notes 存在且版本一致
if (args.notes) {
  if (!fs.existsSync(args.notes)) fails.push(`Release Notes 不存在: ${args.notes}`);
  else {
    const notes = fs.readFileSync(args.notes, 'utf8');
    if (!notes.includes(pkg.version)) fails.push(`Release Notes 未提及版本 ${pkg.version}: ${args.notes}`);
    if (notes.trim().length < 50) fails.push(`Release Notes 过短（疑似占位）: ${args.notes}`);
  }
}

// 更新清单版本/URL/SHA-256 一致
if (args['update-manifest']) {
  let man;
  try { man = JSON.parse(fs.readFileSync(args['update-manifest'], 'utf8')); }
  catch (e) { fails.push(`更新清单不可解析: ${e.message}`); }
  if (man) {
    if (man.version !== pkg.version) fails.push(`更新清单 version=${man.version} != ${pkg.version}`);
    if (!/^https:\/\//.test(man.url || '')) fails.push(`更新清单 url 非 https: ${man.url}`);
    if (man.url && !man.url.includes(pkg.version)) fails.push(`更新清单 url 未含版本 ${pkg.version}: ${man.url}`);
    if (!/^[0-9a-f]{64}$/i.test(man.sha256 || '')) fails.push('更新清单 sha256 不是 64 位十六进制');
    if (args['expect-sha256'] && (man.sha256 || '').toLowerCase() !== args['expect-sha256'].toLowerCase())
      fails.push('更新清单 sha256 与实际安装包哈希不一致');
    if (!man.sig) fails.push('更新清单缺签名 sig');
    // P2 第五批③：发布侧不许再出无过期 legacy 清单（客户端兼容到
    // 2027-03-31 后拒绝重放）；带日期但已过期/残缺同样当场红。
    const _hasIssued = man.issuedAt !== undefined && man.issuedAt !== null;
    const _hasExpires = man.expiresAt !== undefined && man.expiresAt !== null;
    if (!_hasIssued && !_hasExpires)
      fails.push('更新清单为无 issuedAt/expiresAt 的 legacy 格式（可无限重放）——请用新版 tools/sign_update.js 重签');
    else if (_hasIssued !== _hasExpires)
      fails.push('更新清单 issuedAt/expiresAt 残缺（须成对入签）——请用新版签名工具重签');
    else if (!(Number(man.expiresAt) > Date.now()))
      fails.push('更新清单已过期（expiresAt=' + man.expiresAt + '）——请重签后部署');
  }
}

// 平台能力矩阵存在且含三平台（2.5 以矩阵为准）
const matrixPath = path.join(ROOT, 'docs/PLATFORM_MATRIX.md');
if (!fs.existsSync(matrixPath)) fails.push('缺 docs/PLATFORM_MATRIX.md（平台能力矩阵）');
else {
  const matrix = fs.readFileSync(matrixPath, 'utf8');
  for (const want of ['Windows', 'macOS Intel', 'macOS Apple Silicon', '转写', 'MCP', '自动更新'])
    if (!matrix.includes(want)) fails.push(`平台矩阵缺条目: ${want}`);
}

// ASAR 关键文件（给了产物才查；配置级断言常驻）
try { execFileSync(process.execPath, [path.join(__dirname, 'check_asar.js'), '--check-config'], { stdio: 'pipe' }); }
catch (e) { fails.push('ASAR 配置断言失败: ' + String(e.stdout || '') + String(e.stderr || '')); }
if (args.asar) {
  try { execFileSync(process.execPath, [path.join(__dirname, 'check_asar.js'), args.asar], { stdio: 'pipe' }); }
  catch (e) { fails.push('ASAR 内容断言失败: ' + String(e.stdout || '') + String(e.stderr || '')); }
}

if (fails.length) { fails.forEach(f => console.error('FAIL:', f)); process.exit(1); }
console.log(`RELEASE PRECHECK PASS: version=${pkg.version} lockfile 根一致+integrity 齐全` +
  `${args.tag ? ' tag=' + args.tag : ''}${args.notes ? ' notes ✓' : ''}${args['update-manifest'] ? ' update-manifest ✓' : ''} 平台矩阵 ✓`);
