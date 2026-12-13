#!/usr/bin/env node
// 2.1 ASAR 内容断言：打包产物必须含 main/preload/index/mcp-entry/字体/lib 全部模块/生产依赖。
// 用法：
//   node _tools/check_asar.js <app.asar>     断言真实归档内容（CI 构建后跑，删任一关键文件即红）
//   node _tools/check_asar.js --check-config 断言 app/package.json build.files 覆盖关键文件（构建前跑）
//   node _tools/check_asar.js --selftest     合成完整/缺文件两份 asar，验证断言本身能红能绿
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');

function requiredEntries() {
  const req = ['package.json', 'main.js', 'preload.js', 'index.html', 'mcp-entry.js',
    // P2 安全组⑧：pin 锚文件必须随包（lib/*.js 枚举漏 .json——删/漏打包
    // pin 文件时客户端全部清单 fail-closed，出货即砖而 CI 曾全绿）
    'lib/engine_manifest_pins.json',
    'fonts/Geist-Variable.woff2',
    'node_modules/@mozilla/readability/package.json',
    'node_modules/@mozilla/readability/Readability.js'];
  for (const f of fs.readdirSync(path.join(APP, 'lib')).filter(f => f.endsWith('.js')).sort())
    req.push('lib/' + f);
  return req;
}

function listAsar(buf) {
  const headerSize = buf.readUInt32LE(4);
  const h = buf.slice(8, 8 + headerSize);
  const strLen = h.readUInt32LE(4);
  const tree = JSON.parse(h.slice(8, 8 + strLen).toString('utf8'));
  const out = [];
  (function walk(node, prefix) {
    for (const [name, meta] of Object.entries(node.files || {})) {
      const p = prefix ? prefix + '/' + name : name;
      if (meta.files) walk(meta, p); else out.push(p);
    }
  })(tree, '');
  return out;
}

function checkEntries(entries) {
  const set = new Set(entries);
  return requiredEntries().filter(r => !set.has(r));
}

function checkConfig() {
  const pkg = JSON.parse(fs.readFileSync(path.join(APP, 'package.json'), 'utf8'));
  const files = (pkg.build && pkg.build.files) || [];
  const fails = [];
  for (const want of ['main.js', 'preload.js', 'index.html', 'mcp-entry.js', 'fonts/**/*', 'lib/**/*'])
    if (!files.includes(want)) fails.push(`build.files 缺 "${want}"（现: ${files.join(', ') || '空'}）`);
  // 安装包体积机制（分架构+最大压缩）：mac 恰 [x64,arm64] 双 dmg、禁 universal 回潮；
  // compression maximum（electron-builder 顶层，win nsis/mac dmg 同吃）
  const macArch = pkg.build && pkg.build.mac && pkg.build.mac.target && pkg.build.mac.target[0] && pkg.build.mac.target[0].arch;
  if (JSON.stringify(macArch) !== '["x64","arm64"]')
    fails.push(`mac target arch 须为 ["x64","arm64"] 分架构（现: ${JSON.stringify(macArch)}）`);
  if (!pkg.build || pkg.build.compression !== 'maximum')
    fails.push(`build.compression 须为 "maximum"（现: ${pkg.build && pkg.build.compression}）`);
  // dmg 文件名必须显式带 ${arch}：electron-builder 默认命名剥掉默认架构（x64）后缀，
  // x64 包会变成无后缀名，release.yml 双 dmg 断言与 README 选包说明全对不上（v0.4.4 首跑实证）
  const dmgName = pkg.build && pkg.build.dmg && pkg.build.dmg.artifactName;
  if (dmgName !== '${productName}-${version}-${arch}.${ext}')
    fails.push(`build.dmg.artifactName 须为 "\${productName}-\${version}-\${arch}.\${ext}"（现: ${dmgName}）`);
  // Win 安装包不带引擎（五件套首启下载）：extraResources 禁 resources/bin 回潮
  const winExtra = (pkg.build && pkg.build.win && pkg.build.win.extraResources) || [];
  for (const e of winExtra) {
    if (/resources[\\/]bin/.test(String(e.from || '')) || /^bin[\\/]/.test(String(e.to || '')))
      fails.push(`win extraResources 含随包引擎 ${e.from} -> ${e.to}（应首启下载）`);
  }
  // P2⑧ pin 文件形态：releaseTag 合法、8 份清单键齐全、值 null 或 64 位
  // 摘要（CI gen_manifest_pins 打包前覆盖生成；仓库内 null 是未锚定占位，
  // 形态坏了 gen/客户端都会砖，配置级先红）
  try {
    const pins = JSON.parse(fs.readFileSync(path.join(APP, 'lib', 'engine_manifest_pins.json'), 'utf8'));
    if (!/^v\d+\.\d+\.\d+$/.test(String(pins.releaseTag || '')))
      fails.push(`engine_manifest_pins.json releaseTag 非法: ${pins.releaseTag}`);
    const wantPins = ['gallery-dl-mac.json', 'ffmpeg-mac.json', 'bili-probe-mac.json', 'whisper-mac.json',
      'bili-probe-win.json', 'whisper-win.json', 'engine-stable.json', 'engine-dev.json'];
    for (const k of wantPins) {
      if (!(k in (pins.manifests || {}))) fails.push(`engine_manifest_pins.json 缺清单键 ${k}`);
      else if (pins.manifests[k] !== null && !/^[0-9a-f]{64}$/.test(String(pins.manifests[k])))
        fails.push(`engine_manifest_pins.json ${k} 摘要形态非法: ${pins.manifests[k]}`);
    }
  } catch (e) { fails.push('engine_manifest_pins.json 校验失败: ' + e.message); }
  // 生产依赖由 electron-builder 按 dependencies 自动收集；断言它仍声明在 dependencies 而非 dev
  if (!(pkg.dependencies && pkg.dependencies['@mozilla/readability']))
    fails.push('@mozilla/readability 不在 dependencies，打包不会收集');
  try {
    const crypto = require('crypto');
    const man = JSON.parse(fs.readFileSync(path.join(APP, 'resources', 'bin-manifest.json'), 'utf8'));
    for (const [rel, want] of Object.entries(man.files || {})) {
      const fp = path.join(APP, 'resources', 'bin', rel);
      if (!fs.existsSync(fp)) { fails.push('bin 缺文件 ' + rel); continue; }
      const got = crypto.createHash('sha256').update(fs.readFileSync(fp)).digest('hex');
      if (got !== want) fails.push('bin 哈希不符 ' + rel);
    }
  } catch (e) { fails.push('bin-manifest 校验失败: ' + e.message); }
  return fails;
}

function makeAsar(entries) {
  const tree = { files: {} };
  let offset = 0; const blobs = [];
  for (const e of entries) {
    const parts = e.split('/'); let node = tree;
    for (const p of parts.slice(0, -1)) { node.files[p] = node.files[p] || { files: {} }; node = node.files[p]; }
    const data = Buffer.from('x');
    node.files[parts[parts.length - 1]] = { size: data.length, offset: String(offset) };
    offset += data.length; blobs.push(data);
  }
  const json = Buffer.from(JSON.stringify(tree), 'utf8');
  const pickle = Buffer.alloc(8 + json.length + ((4 - (json.length % 4)) % 4));
  pickle.writeUInt32LE(4 + json.length, 0); pickle.writeUInt32LE(json.length, 4); json.copy(pickle, 8);
  const head = Buffer.alloc(8); head.writeUInt32LE(4, 0); head.writeUInt32LE(pickle.length, 4);
  return Buffer.concat([head, pickle, ...blobs]);
}

function selftest() {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-asar-selftest-'));
  const full = requiredEntries();
  const okFile = path.join(tmp, 'full.asar'); fs.writeFileSync(okFile, makeAsar(full));
  const badFile = path.join(tmp, 'bad.asar');
  fs.writeFileSync(badFile, makeAsar(full.filter(e => e !== 'mcp-entry.js' && !e.startsWith('fonts/'))));
  const okMissing = checkEntries(listAsar(fs.readFileSync(okFile)));
  const badMissing = checkEntries(listAsar(fs.readFileSync(badFile)));
  fs.rmSync(tmp, { recursive: true, force: true });
  if (okMissing.length) { console.error('SELFTEST FAIL: 完整 asar 被误报缺', okMissing); process.exit(1); }
  if (!badMissing.includes('mcp-entry.js') || !badMissing.some(m => m.startsWith('fonts/'))) {
    console.error('SELFTEST FAIL: 缺文件 asar 未被抓出，实际缺失清单', badMissing); process.exit(1);
  }
  console.log(`ASAR SELFTEST PASS: 完整包 ${full.length} 项全过；删 mcp-entry+字体被抓出（${badMissing.join(', ')}）`);
}

const arg = process.argv[2];
if (arg === '--selftest') selftest();
else if (arg === '--check-config') {
  const fails = checkConfig();
  if (fails.length) { fails.forEach(f => console.error('FAIL:', f)); process.exit(1); }
  console.log('ASAR CONFIG PASS: build.files 覆盖 main/preload/index/mcp-entry/fonts/lib，生产依赖在 dependencies');
} else if (arg) {
  if (!fs.existsSync(arg)) { console.error('FAIL: asar 不存在:', arg); process.exit(1); }
  const entries = listAsar(fs.readFileSync(arg));
  const missing = checkEntries(entries);
  if (missing.length) { missing.forEach(m => console.error('FAIL: asar 缺关键文件', m)); process.exit(1); }
  console.log(`ASAR PASS: ${entries.length} 项，关键 ${requiredEntries().length} 项齐全（${arg}）`);
} else { console.error('用法: node _tools/check_asar.js <app.asar>|--check-config|--selftest'); process.exit(2); }
