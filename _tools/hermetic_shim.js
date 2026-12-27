'use strict';
// Hermetic test shim (audit/local verification only; NOT shipped in app).
// - Stubs `electron` when the real module isn't installed (pure Node/CI sandbox)
// - Tolerates EPERM/EINVAL from fsync on sandboxed Windows temp volumes
// Loaded via NODE_OPTIONS=--require <this file>.
const Module = require('module');
const fs = require('fs');
const os = require('os');
const path = require('path');

// ---- fsync tolerance (sandbox temp FS rejects FlushFileBuffers with EPERM) ----
const _origFsyncSync = fs.fsyncSync;
fs.fsyncSync = function (fd) {
  try { return _origFsyncSync.call(fs, fd); }
  catch (e) { if (e && (e.code === 'EPERM' || e.code === 'EINVAL' || e.code === 'ENOTSUP')) return; throw e; }
};
const _origFsync = fs.fsync;
fs.fsync = function (fd, cb) {
  try {
    return _origFsync.call(fs, fd, (err) => {
      if (err && (err.code === 'EPERM' || err.code === 'EINVAL' || err.code === 'ENOTSUP')) return cb && cb(null);
      return cb && cb(err);
    });
  } catch (e) { if (cb) cb(null); }
};

// ---- electron stub ----
function makeAnyStub() {
  const fn = function () {};
  return new Proxy(fn, {
    get(t, p) {
      if (p === 'then') return undefined; // not a thenable
      if (p === Symbol.toPrimitive) return () => '';
      if (p === 'toString') return () => '[electron-stub]';
      if (!(p in t)) t[p] = makeAnyStub();
      return t[p];
    },
    apply() { return makeAnyStub(); },
    construct() { return makeAnyStub(); },
  });
}
const tmpRoot = path.join(os.tmpdir(), 'keepsake-electron-stub-' + process.pid);
try { fs.mkdirSync(tmpRoot, { recursive: true }); } catch (e) {}
const electronStub = new Proxy({
  app: {
    getPath: (name) => path.join(tmpRoot, String(name || 'userData')),
    getVersion: () => '0.5.2',
    isPackaged: false,
    whenReady: () => Promise.resolve(),
    quit: () => {}, exit: () => {}, on: () => {}, once: () => {},
    disableHardwareAcceleration: () => {}, commandLine: { appendSwitch: () => {} },
    requestSingleInstanceLock: () => true, setPath: () => {},
    getLoginItemSettings: () => ({ openAtLogin: false }), setLoginItemSettings: () => {},
    getAppPath: () => process.cwd(),
  },
  safeStorage: {
    isEncryptionAvailable: () => true,
    encryptString: (s) => Buffer.from('STUB:' + String(s), 'utf8'),
    decryptString: (b) => {
      const t = Buffer.from(b).toString('utf8');
      if (!t.startsWith('STUB:')) throw new Error('stub decrypt: bad ciphertext');
      return t.slice(5);
    },
  },
  ipcMain: { handle: () => {}, on: () => {}, removeHandler: () => {} },
  ipcRenderer: { invoke: async () => ({}), on: () => {}, send: () => {} },
  contextBridge: { exposeInMainWorld: () => {} },
  BrowserWindow: makeAnyStub(),
  session: { defaultSession: makeAnyStub(), fromPartition: () => makeAnyStub() },
  shell: makeAnyStub(), dialog: makeAnyStub(), Menu: makeAnyStub(), Tray: makeAnyStub(),
  Notification: makeAnyStub(), clipboard: makeAnyStub(), protocol: makeAnyStub(),
  screen: makeAnyStub(), desktopCapturer: makeAnyStub(), net: makeAnyStub(),
  utilityProcess: makeAnyStub(), webContents: makeAnyStub(),
}, {
  get(t, p) {
    if (p in t) return t[p];
    if (p === 'then') return undefined;
    if (p === '__esModule') return false;
    return makeAnyStub();
  },
});

const _origLoad = Module._load;
Module._load = function (request, parent, isMain) {
  if (request === 'electron') {
    try { return _origLoad.call(this, request, parent, isMain); }
    catch (e) { return electronStub; }
  }
  return _origLoad.call(this, request, parent, isMain);
};
