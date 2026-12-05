#!/usr/bin/env node
// asar 包完整性验证（2026-12-05 审计转化：记忆「热更 asar 必须带 package.json」五步流程 → 机制强制）
// 零依赖解析 asar 头部（不依赖 asar 模块）：
//   ① 存在 package.json 且 JSON 可解析
//   ② package.json 的 main 入口在归档文件清单里
//   ③ 归档体积在合理区间
// 用法：node _tools/verify_asar.js <app.asar> [--min-mb 0.5] [--max-mb 5]
// 退出码：0=通过 1=失败
'use strict';
const fs = require('fs');

function parseAsarHeader(buf) {
  // asar 格式：0-3 uint32(=4)，4-7 uint32 headerPickleSize，8 起 header pickle
  const headerSize = buf.readUInt32LE(4);
  const h = buf.slice(8, 8 + headerSize);
  // header pickle: 0-3 uint32 payload size，4-7 uint32 string len，8 起 JSON
  const strLen = h.readUInt32LE(4);
  const json = h.slice(8, 8 + strLen).toString('utf8');
  return { headerSize, files: JSON.parse(json) };
}

function main() {
  const file = process.argv[2];
  if (!file || !fs.existsSync(file)) { console.error('用法: node _tools/verify_asar.js <app.asar>'); process.exit(1); }
  const minMb = parseFloat(process.argv[process.argv.indexOf('--min-mb') + 1] || '0.3');
  const maxMb = parseFloat(process.argv[process.argv.indexOf('--max-mb') + 1] || '5');
  const buf = fs.readFileSync(file);
  const sizeMb = buf.length / 1048576;
  const fails = [];
  if (sizeMb < minMb || sizeMb > maxMb) fails.push(`体积异常 ${sizeMb.toFixed(2)}MB（区间 ${minMb}-${maxMb}MB）——防套娃膨胀/截断`);

  let files, pkg;
  try {
    files = parseAsarHeader(buf).files;
  } catch (e) { console.error('FAIL: 头部解析失败', e.message); process.exit(1); }
  if (!files.files) { console.error('FAIL: 头部无 files 键（不是有效 asar）'); process.exit(1); }
  const names = Object.keys(files.files);
  if (!names.includes('package.json')) {
    fails.push('归档内无 package.json——Electron 找不到 main 入口，启动即秒退（11-11 实锤事故）');
  } else {
    const pjMeta = files.files['package.json'];
    const dataStart = 8 + buf.readUInt32LE(4);
    const pjRaw = buf.slice(dataStart + parseInt(pjMeta.offset, 10), dataStart + parseInt(pjMeta.offset, 10) + pjMeta.size).toString('utf8');
    try {
      pkg = JSON.parse(pjRaw);
      if (!names.includes(pkg.main || 'main.js') && !names.includes(pkg.main + '.js')) {
        fails.push(`package.json main="${pkg.main}" 不在归档清单（清单含 ${names.length} 项）`);
      }
    } catch (e) { fails.push('package.json JSON 解析失败: ' + e.message); }
  }
  if (fails.length) { fails.forEach(f => console.error('FAIL:', f)); process.exit(1); }
  console.log(`ASAR VERIFY PASS: ${sizeMb.toFixed(2)}MB, ${names.length} 项, package.json main="${pkg.main}" 在清单`);
}

main();
