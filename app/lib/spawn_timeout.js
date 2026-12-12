// 带超时+排空管道的 spawn（夜审计引擎⑧）：引擎链上的辅助进程
// （PowerShell 解压、xattr/codesign 加固）旧实现无超时且不排空
// stdout/stderr——子进程写满管道缓冲（64KB）即阻塞、或自身挂死，
// 调用方 Promise 永不结算，per-engine 锁被占死、整条引擎链锁死。
// 本 helper：超时 SIGKILL、双管道持续排空（只保留尾部上限防 OOM）、
// error/exit 只结算一次。永不 reject：{code, out, err, timedOut, error}。
'use strict';
const { spawn } = require('child_process');

function runSpawn(cmd, args, opts = {}) {
  const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : 60000;
  const maxOut = opts.maxOut > 0 ? opts.maxOut : 64 * 1024;
  return new Promise(resolve => {
    let child;
    try {
      child = spawn(cmd, args || [], { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'], ...(opts.spawnOpts || {}) });
    } catch (e) {
      return resolve({ code: null, out: '', err: '', timedOut: false, error: e });
    }
    let out = '', err = '', done = false;
    const append = (cur, d) => {
      const s = cur + d;
      return s.length > maxOut ? s.slice(s.length - maxOut) : s;
    };
    if (child.stdout) child.stdout.on('data', d => { out = append(out, d); });
    if (child.stderr) child.stderr.on('data', d => { err = append(err, d); });
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      try { child.kill('SIGKILL'); } catch (e) {}
      resolve({ code: null, out, err, timedOut: true, error: new Error(cmd + ' 超时 ' + timeoutMs + 'ms 已终止') });
    }, timeoutMs);
    if (timer.unref) timer.unref();
    child.on('error', e => {
      if (done) return;
      done = true; clearTimeout(timer);
      resolve({ code: null, out, err, timedOut: false, error: e });
    });
    child.on('close', code => {
      if (done) return;
      done = true; clearTimeout(timer);
      resolve({ code, out, err, timedOut: false, error: null });
    });
  });
}

module.exports = { runSpawn };
