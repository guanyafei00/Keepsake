// 原生转写引擎运行时安装（V09-06）
//
// 背景：原生引擎（Sherpa-ONNX 等）不需要 Python，但需要一个「运行时本体」。
// 本项目哲学（docs/BINARIES.md）：安装包本体不带任何引擎二进制，运行时由软件
// 在用户机器上按可信哈希下载到 userData/engines/<runtimeId>/。
//
// sherpa-onnx 选的是 npm 官方包（纯 WASM 实现，win/mac × x64/arm64 通吃，
// 无 Node ABI 绑定，Electron 升级不必重编）。运行时目录形态 = npm 包内容
// （package.json / index.js / *.wasm），引擎脚本用 require(<runtimeDir>) 加载。
//
// 供应链 fail-closed：tarball 必须带可信 sha256（64 位十六进制），否则拒绝下载；
// 解包做路径穿越防护（app/lib/tar.js），只落普通文件与目录，不落符号链接。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const tar = require('./tar');
const dlFetch = require('./dl_fetch');

// 运行时清单（新增运行时在此登记：版本 / 来源 / 体积 / SHA-256 / 许可证）
const RUNTIMES = {
  'sherpa-onnx': {
    id: 'sherpa-onnx',
    dir: 'sherpa-onnx',
    label: 'Sherpa-ONNX 运行时',
    version: '2.0.4',
    license: 'Apache-2.0',
    source: 'npm 官方包 sherpa-onnx@2.0.4（纯 WASM 实现）',
    tarball: 'sherpa-onnx-2.0.4.tgz',
    size: 4707521,
    sha256: '93ce683c7464732dc245a7a75574d4195da429b5229015364b91b34da8fcc879',
    sources: [
      'https://registry.npmjs.org/sherpa-onnx/-/sherpa-onnx-2.0.4.tgz',
      'https://registry.npmmirror.com/sherpa-onnx/-/sherpa-onnx-2.0.4.tgz',
    ],
    strip: 1,   // 去掉 npm 包的 package/ 前缀
    entry: 'index.js',
  },
};

function runtimeSpec(runtimeId) { return RUNTIMES[String(runtimeId || '')] || null; }
function runtimeDir(enginesDir, runtimeId) {
  const spec = runtimeSpec(runtimeId);
  if (!spec || !enginesDir) return '';
  return path.join(enginesDir, spec.dir);
}
// 已就绪＝目录里有入口文件（不只看目录存在）
function runtimeInstalled(enginesDir, runtimeId) {
  const spec = runtimeSpec(runtimeId);
  if (!spec) return false;
  const dir = runtimeDir(enginesDir, runtimeId);
  if (!dir) return false;
  try {
    return fs.existsSync(path.join(dir, spec.entry)) && fs.existsSync(path.join(dir, 'package.json'));
  } catch (e) { return false; }
}

// 安装运行时：下载 tarball（多源自动切换）→ sha256 校验 → 解包到临时目录 → 原子换位
// spec 形如 RUNTIMES['sherpa-onnx']（核心逻辑与清单分离，便于用别的清单复用同一安装流程）
async function installSpec(spec, opts = {}) {
  if (!spec || !spec.dir || !spec.entry) throw new Error('运行时清单不完整');
  if (!/^[0-9a-f]{64}$/i.test(String(spec.sha256 || ''))) throw new Error('运行时缺少可信 sha256，拒绝下载');
  const enginesDir = opts.enginesDir;
  if (!enginesDir) throw new Error('未指定引擎目录');
  const target = path.join(enginesDir, spec.dir);
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const failures = [];
  let buf = null;
  for (const src of spec.sources || []) {
    if (opts.signal && opts.signal.aborted) throw dlFetch.canceledError();
    try {
      const b = await dlFetch.fetchBytes(src, {
        fetchImpl: opts.fetchImpl || null,
        timeoutMs: opts.timeoutMs > 0 ? opts.timeoutMs : 5 * 60 * 1000,
        transport: opts.transport,
        lookupImpl: opts.lookupImpl,
        signal: opts.signal || null,
      });
      if (opts.signal && opts.signal.aborted) throw dlFetch.canceledError();
      const hash = crypto.createHash('sha256').update(b).digest('hex');
      if (hash !== String(spec.sha256).toLowerCase()) throw new Error('SHA-256 校验失败（下载源内容与官方包不一致）');
      buf = b;
      break;
    } catch (e) {
      if (opts.signal && opts.signal.aborted) throw dlFetch.canceledError();
      if (e && e.canceled) throw e;
      failures.push({ src, err: e });
    }
  }
  if (!buf) {
    throw new Error('运行时下载失败：' + failures.map(f => String(f.src).replace(/^https:\/\/[^/]+/, '') + '：' + (f.err && f.err.message || f.err)).join('；'));
  }
  if (onProgress) { try { onProgress(70); } catch (e) {} }
  // 先解到临时目录，成功后再换位（半解包不会冒充可用运行时）
  const tmp = path.join(enginesDir, '.tmp-runtime-' + spec.dir + '-' + process.pid);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  try {
    tar.extractTgz(buf, tmp, { strip: spec.strip || 0 });
    if (!fs.existsSync(path.join(tmp, spec.entry))) throw new Error('解包后缺少入口文件 ' + spec.entry);
    try { fs.rmSync(target, { recursive: true, force: true }); } catch (e) {}
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.renameSync(tmp, target);
  } catch (e) {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e2) {}
    throw new Error('运行时安装失败：' + (e && e.message || e));
  }
  // 落一份来源标记，便于排查（版本/哈希/时间），不含任何敏感信息
  try {
    fs.writeFileSync(path.join(target, '.keepsake-runtime.json'), JSON.stringify({
      id: spec.id, version: spec.version, sha256: spec.sha256, license: spec.license, source: spec.source, at: new Date().toISOString(),
    }, null, 2), 'utf-8');
  } catch (e) {}
  if (onProgress) { try { onProgress(100); } catch (e) {} }
  return target;
}

async function installRuntime(runtimeId, opts = {}) {
  const spec = runtimeSpec(runtimeId);
  if (!spec) throw new Error('未知运行时：' + String(runtimeId || ''));
  return installSpec(spec, opts);
}

module.exports = { RUNTIMES, runtimeSpec, runtimeDir, runtimeInstalled, installRuntime, installSpec };
