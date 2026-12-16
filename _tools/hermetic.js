#!/usr/bin/env node
'use strict';
// hermetic 测试工具（审计 5.1 要求）：让阻断测试在任意检出/运行环境可复现——
// ① CRLF 免疫：git autocrlf=true 检出会把 LF 源码转成 CRLF，契约测试的
//    多行锚点（'\n}\n// ...'）在 CI(LF) 全绿、本机(CRLF) 全红。readSrc 统一
//    归一化，测试不再依赖检出行尾。
// ② electron mock：纯 Node 环境注入 stub，测试 require('electron') 不炸。
// ③ 能力探测：spawn 外部可执行/监听端口/fsync 受限环境（沙箱/CI 精简容器）
//    用例应 SKIP 而非 FAIL——环境限制不是产品回归。
const fs = require('fs');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');

// ① 源码读取：CRLF/CR → LF 归一化
function readSrc(relOrAbs) {
  const p = path.isAbsolute(relOrAbs) ? relOrAbs : path.join(ROOT, relOrAbs);
  return fs.readFileSync(p, 'utf8').replace(/\r\n/g, '\n').replace(/\r/g, '\n');
}

// ② electron stub：测试进程内 Module 钩子，require('electron') 返回最小可用面
let _electronInstalled = false;
function installElectronMock() {
  if (_electronInstalled) return;
  _electronInstalled = true;
  const stub = {
    ipcMain: { handle: () => {}, on: () => {} },
    ipcRenderer: { invoke: async () => ({}), send: () => {}, on: () => {} },
    app: { getPath: () => '/tmp/keepsake-mock', getVersion: () => '0.0.0-mock', on: () => {}, whenReady: async () => ({}) },
    BrowserWindow: function () { return { webContents: { send: () => {} }, loadFile: async () => {}, on: () => {} }; },
    shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {} },
    dialog: { showMessageBox: async () => ({ response: 0 }), showOpenDialog: async () => ({ canceled: true, filePaths: [] }), showSaveDialog: async () => ({ canceled: true, filePath: undefined }) },
    safeStorage: { isEncryptionAvailable: () => false, encryptString: b => Buffer.from(b), decryptString: b => b },
    net: { fetch: async () => { throw new Error('mock'); } },
    utilityProcess: { fork: () => { throw new Error('mock'); } },
  };
  stub.BrowserWindow.getAllWindows = () => [];
  const Module = require('module');
  const orig = Module._resolveFilename;
  Module._resolveFilename = function (request, ...rest) {
    if (request === 'electron') {
      // 条件化 mock：真实 electron 可解析（Electron 运行时/装了 devDependency）就用真的，
      // 只有纯 Node/未装 electron 的环境才落到 stub——不干扰任何正常环境。
      try { return orig.call(this, 'electron', ...rest); } catch (e) { return __filename; }
    }
    return orig.call(this, request, ...rest);
  };
  const origLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    const mod = origLoad.call(this, request, parent, isMain);
    if (request === 'electron' && mod === module.exports && !mod.__electronStub) {
      module.exports = Object.assign({}, module.exports, stub, { __electronStub: true });
      return module.exports;
    }
    return mod;
  };
}

// ③ 能力探测（结果缓存，进程内只测一次）
const _probe = {};
function probe(name) {
  if (_probe[name] !== undefined) return _probe[name];
  let ok = false;
  try {
    if (name === 'spawnExternal') {
      // 沙箱可能只放行 node/git，用 cmd/true 探测外部可执行放行度
      const r = spawnSync(process.platform === 'win32' ? 'cmd.exe' : 'true', ['/c', 'echo ok'], { timeout: 5000 });
      ok = r.status === 0 && String(r.stdout || '').includes('ok');
    } else if (name === 'fsync') {
      const f = path.join(fs.mkdtempSync(path.join(require('os').tmpdir(), 'ks-probe-')), 'f');
      const fd = fs.openSync(f, 'w');
      fs.fsyncSync(fd); fs.closeSync(fd); ok = true;
    }
  } catch (e) { ok = false; }
  _probe[name] = ok;
  return ok;
}
function listenProbe() {
  if (_probe.listen !== undefined) return _probe.listen;
  return new Promise(res => {
    const net = require('net');
    const srv = net.createServer();
    srv.once('error', () => { _probe.listen = false; res(false); });
    srv.listen(0, '127.0.0.1', () => srv.close(() => { _probe.listen = true; res(true); }));
    setTimeout(() => { try { srv.close(); } catch (e) {} if (_probe.listen === undefined) { _probe.listen = false; res(false); } }, 3000);
  });
}

module.exports = { ROOT, readSrc, installElectronMock, probe, listenProbe,
  execFixture, probeOpts, quickProbeX, isWin };

// ④ 平台自适应可执行 fixture：POSIX 用 sh（真实 spawn 路径），win32 用
//    process.execPath 跑 JS（spawn 无 shell，.sh/.bat 在 Windows 必败——
//    Node 18+ 对 .bat/.cmd 无 shell 直接 EINVAL，.sh 根本不是 PE）。
//    返回 fixture 内容；pad 保证过 512KB 大小闸（whisper 闸 256KB）。
function execFixture(code, pad = 600 * 1024) {
  if (process.platform === 'win32') {
    return 'process.exit(' + code + ');\n//' + 'a'.repeat(pad);
  }
  return '#!/bin/sh\nexit ' + code + '\n' + '#'.repeat(pad);
}
function isWin() { return process.platform === 'win32'; }

// ⑤ 探测注入缝：engineMissing/needEngines/healBadCopies/installLocalEngine
//    均接受 opts.probeImpl / probeImpl。win32 下注入「node 跑 fixture」实现，
//    与产品探测路径（spawn → close code）语义一致，POSIX 不注入走真 quickProbe。
function probeOpts(eb) {
  if (!isWin()) return {};
  return { probeImpl: p => eb._quickProbeDetailed(process.execPath, [p], 30000).then(r => r.ok) };
}
// 直接调 _quickProbe 的用例（跨平台 fixture 探测）：win 走 node+参数注入
function quickProbeX(eb, p, args, timeoutMs) {
  if (!isWin()) return eb._quickProbe(p, args, timeoutMs);
  return eb._quickProbeDetailed(process.execPath, [p, ...args], timeoutMs).then(r => r.ok);
}
