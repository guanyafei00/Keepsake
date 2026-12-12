#!/usr/bin/env node
// Win 引擎 Release 资产生成（安装包不带引擎，首启从 Keepsake Release 下载）：
// 源文件仍在仓库 app/resources/bin（bili-probe.exe + whisper/ 全集），发布时
// 先按 app/resources/bin-manifest.json 逐个验哈希（源文件被换/损坏当场红），
// 再平铺复制到输出目录并生成 bili-probe-win.json / whisper-win.json
// （{version, asset, sha256, size, files:[{asset,sha256,size}]}，客户端
// engines_boot.parseWinEngineManifest 全集校验、fail-closed）。
// 用法：node _tools/gen_win_engine_manifests.js <outDir>
'use strict';
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const BIN = path.join(ROOT, 'app', 'resources', 'bin');
// 与 engines_boot.WIN_WHISPER_FILES 同一枚举（测试断言两处一致，防漂移）
const WHISPER_FILES = ['whisper-cli.exe', 'whisper.dll', 'ggml.dll', 'ggml-base.dll',
  'ggml-cpu-x64.dll', 'ggml-cpu-sse42.dll', 'ggml-cpu-haswell.dll', 'ggml-cpu-alderlake.dll',
  'ggml-cpu-cannonlake.dll', 'ggml-cpu-cascadelake.dll', 'ggml-cpu-icelake.dll',
  'ggml-cpu-sandybridge.dll', 'ggml-cpu-skylakex.dll'];

// bili-probe 自报版本单一来源：app/tools/bili_probe.py PROBE_VERSION
function biliProbeVersion() {
  const src = fs.readFileSync(path.join(ROOT, 'app', 'tools', 'bili_probe.py'), 'utf8');
  const m = /PROBE_VERSION\s*=\s*'([^']+)'/.exec(src);
  if (!m) throw new Error('app/tools/bili_probe.py 未找到 PROBE_VERSION，win manifest 生成中止');
  return m[1];
}
function sha256File(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

function generate(outDir, opts = {}) {
  const binDir = opts.binDir || BIN;
  const version = opts.version
    || JSON.parse(fs.readFileSync(path.join(ROOT, 'app', 'package.json'), 'utf8')).version;
  const pinned = JSON.parse(fs.readFileSync(
    path.join(path.dirname(binDir), 'bin-manifest.json'), 'utf8')).files || {};
  // 源文件清单：仓库相对路径 → Release 资产名（whisper 平铺，客户端落 engines/whisper/）
  const sources = [
    { rel: 'bili-probe.exe', asset: 'bili-probe.exe', engine: 'bili-probe' },
    ...WHISPER_FILES.map(f => ({ rel: 'whisper/' + f, asset: f, engine: 'whisper' })),
  ];
  const entries = { 'bili-probe': [], whisper: [] };
  for (const src of sources) {
    const fp = path.join(binDir, src.rel);
    if (!fs.existsSync(fp)) throw new Error('win 引擎源文件缺失: ' + src.rel);
    const sha256 = sha256File(fp);
    if (pinned[src.rel] && pinned[src.rel] !== sha256) {
      throw new Error('win 引擎源文件哈希与 bin-manifest.json 不符: ' + src.rel
        + '（更新二进制须同步更新 bin-manifest.json 与 docs/BINARIES.md）');
    }
    if (!pinned[src.rel]) throw new Error('bin-manifest.json 未登记 win 引擎源文件: ' + src.rel);
    entries[src.engine].push({ asset: src.asset, sha256, size: fs.statSync(fp).size, _src: fp });
  }
  fs.mkdirSync(outDir, { recursive: true });
  const written = [];
  for (const [engine, files] of Object.entries(entries)) {
    for (const f of files) {
      fs.copyFileSync(f._src, path.join(outDir, f.asset));
      written.push(f.asset);
    }
    const pub = files.map(({ asset, sha256, size }) => ({ asset, sha256, size }));
    const manifest = {
      version,
      // P2 第五批①：bili-probe 引擎自报版本（PROBE_VERSION 日期版）与
      // app 列车版本分离，客户端版本比较/防降级以 engineVersion 为准；
      // whisper 上游版本未登记（docs/BINARIES.md 待回填），暂以列车
      // version+哈希同一性判定，不编造上游版本号。
      ...(engine === 'bili-probe' ? { engineVersion: biliProbeVersion() } : {}),
      asset: pub[0].asset,
      sha256: pub[0].sha256,
      size: pub[0].size,
      files: pub,
      note: engine === 'whisper'
        ? 'whisper.cpp win 动态链接全集（exe + DLL），首启下载落 engines/whisper/'
        : 'B 站检查探针 win 版，首启下载落 engines/',
    };
    const name = engine + '-win.json';
    fs.writeFileSync(path.join(outDir, name), JSON.stringify(manifest, null, 2) + '\n');
    written.push(name);
  }
  return written;
}

if (require.main === module) {
  const outDir = process.argv[2];
  if (!outDir) { console.error('用法: node _tools/gen_win_engine_manifests.js <outDir>'); process.exit(2); }
  try {
    const written = generate(path.resolve(outDir));
    console.log('WIN ENGINE ASSETS PASS: ' + written.join(', '));
  } catch (e) { console.error('FAIL:', e.message); process.exit(1); }
}
module.exports = { generate, WHISPER_FILES, biliProbeVersion };
