#!/usr/bin/env node
'use strict';
// main.js 启动烟雾测试（找 bug 轮新增）：
// ① 在 mock electron 下完整加载 app/main.js（顶层 + whenReady→createWindow 异步链），
//    抓「ctx 引用不存在变量」「TDZ」「注册遗漏」这类静态/单测都测不到的启动期错误；
// ② 断言启动后 ipcMain 注册的通道集合与 _tools/ipc_channels_baseline.txt（155 条）完全一致。
const fs = require('fs');
const path = require('path');
const os = require('os');
const Module = require('module');

const ROOT = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-smoke-'));

// ---- mock electron（ipcMain 记录通道；其余 Proxy 兜底链式安全）----
const handleChannels = new Map();   // channel → 'handle'|'on'
const ipcMainStub = {
  // 重复注册即抛错，对齐真实 Electron 语义：此前 mock 静默吞掉重复，
  // S3 双批迁移把 settings:setMcp 迁进 ipc_mcp/ipc_settings 各一份，
  // 本测试假绿、真 E2E 启动即崩（Attempted to register a second handler）。
  handle: (ch) => { if (handleChannels.has(ch)) throw new Error('Attempted to register a second handler for \'' + ch + '\''); handleChannels.set(ch, 'handle'); },
  on: (ch) => { if (handleChannels.has(ch)) throw new Error('Attempted to register a second listener for \'' + ch + '\''); handleChannels.set(ch, 'on'); },
};
function autoStub(name) {
  const t = function () {};
  return new Proxy(t, {
    get(t, prop) {
      if (prop === 'then') return undefined;
      if (prop === Symbol.toPrimitive) return () => '';
      if (prop === 'isDestroyed') return () => true;   // 恒真 → 主进程跳过一切 send
      if (!t[prop]) t[prop] = autoStub(name + '.' + String(prop));
      return t[prop];
    },
    apply() { return autoStub(name + '()'); },
    construct() { return autoStub('new ' + name); },
  });
}
const appStub = {
  getPath: () => tmp,
  setPath: () => {},
  getVersion: () => '0.0.0-smoke',
  isPackaged: false,
  requestSingleInstanceLock: () => true,
  whenReady: () => Promise.resolve({}),
  on: () => {},
  quit: () => {}, exit: () => {},
  disableHardwareAcceleration: () => {},
  commandLine: { appendSwitch: () => {} },
};
const stub = {
  ipcMain: ipcMainStub,
  ipcRenderer: { invoke: async () => ({}), send: () => {}, on: () => {} },
  app: appStub,
  BrowserWindow: function () { return autoStub('BrowserWindow'); },
  Menu: { buildFromTemplate: () => autoStub('Menu') },
  Tray: function () { return autoStub('Tray'); },
  nativeImage: { createFromPath: () => autoStub('nativeImage'), createEmpty: () => autoStub('empty') },
  Notification: { isSupported: () => false },
  clipboard: { readText: () => '', writeText: () => {} },
  screen: autoStub('screen'),
  session: autoStub('session'),
  shell: { openExternal: async () => {}, openPath: async () => '', showItemInFolder: () => {}, trashItem: async () => {} },
  dialog: autoStub('dialog'),
  safeStorage: { isEncryptionAvailable: () => false, encryptString: b => Buffer.from(b), decryptString: b => b },
  net: { request: () => autoStub('net.request'), fetch: async () => { throw new Error('smoke-mock'); } },
  protocol: { registerSchemesAsPrivileged: () => {}, handle: () => {}, registerFileProtocol: () => true, registerBufferProtocol: () => true },
  utilityProcess: { fork: () => { throw new Error('smoke-mock'); } },
};
const origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') return stub;
  return origLoad.call(this, request, parent, isMain);
};

// ---- 加载 main.js 并 flush 启动链 ----
async function main() {
let failed = '';
try {
  require(path.join(ROOT, 'app/main.js'));
  // flush 微/宏任务：whenReady→createWindow→全部 registerIpc 是同步链，一批微任务足够
  for (let i = 0; i < 5; i++) await new Promise(r => setImmediate(r));
} catch (e) {
  failed = (e && e.stack || String(e)).split('\n').slice(0, 6).join('\n');
}

if (failed) {
  console.error('FAIL | main.js 加载抛错:\n' + failed);
  process.exit(1);
}

// ---- 通道面与基线比对 ----
const baseline = fs.readFileSync(path.join(ROOT, '_tools/ipc_channels_baseline.txt'), 'utf8')
  .split('\n').map(s => s.trim().replace(/'$/, '')).filter(Boolean);   // 基线行形如 " channel'"
const got = [...handleChannels.keys()].sort();
const baseSet = new Set(baseline);
const missing = baseline.filter(c => !handleChannels.has(c));
const extra = got.filter(c => !baseSet.has(c));
if (missing.length || extra.length) {
  console.error('FAIL | 通道面不一致: 缺 ' + JSON.stringify(missing.slice(0, 8)) + ' 多 ' + JSON.stringify(extra.slice(0, 8)));
  process.exit(1);
}
console.log('PASS | main.js 启动烟雾：加载无异常 + IPC 注册 ' + got.length + '/' + baseline.length + ' 与基线一致');
process.exit(0);
}
main().catch(e => { console.error('FAIL | smoke 异常: ' + (e && e.stack || e)); process.exit(1); });
