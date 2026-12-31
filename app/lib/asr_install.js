// V08-01b 一键安装 Python 转写依赖（软件内完成，不用用户去终端敲 pip）：
//   - 安装包列表是固定白名单（引擎 id → pip 包名），不接受渲染端传入的包名/命令，不经过 shell；
//   - 命令固定为 <python> -m pip install --disable-pip-version-check --no-input --progress-bar off <pkgs...>；
//   - 子进程输出按行回调（供 UI 显示进度日志），尾部截断保留供失败原因；超时强杀、可取消；
//   - 全程零第三方依赖，spawn 可注入以便离线单测。
'use strict';
const { spawn } = require('child_process');

const INSTALL_TIMEOUT_MS = 15 * 60 * 1000;
const TAIL_MAX = 8192;
const LINE_MAX = 300;
const SETTLE_FALLBACK_MS = 1500;

// 引擎 → pip 包（固定白名单，不接受外部传入）
const PACKAGES = Object.freeze({
  'faster-whisper': Object.freeze(['faster-whisper']),
  'sensevoice': Object.freeze(['funasr', 'torch', 'torchaudio', 'modelscope']),
});

function packagesFor(engineId) {
  if (typeof engineId !== 'string' || !Object.prototype.hasOwnProperty.call(PACKAGES, engineId)) return null;
  return PACKAGES[engineId].slice();
}

function buildInstallCmd(engineId, pythonCmd) {
  const pkgs = packagesFor(engineId);
  if (!pkgs) return null;
  const cmd = String(pythonCmd || 'python');
  if (!cmd.trim()) return null;
  return {
    cmd,
    args: ['-m', 'pip', 'install', '--disable-pip-version-check', '--no-input', '--progress-bar', 'off', ...pkgs],
  };
}

// 通用子进程 runner：{ promise, cancel }；promise 永不 reject，resolve { ok, code, canceled, timedOut, error?, tail }
function runProcess(cmd, args, opts = {}) {
  const timeoutMs = Number(opts.timeoutMs) > 0 ? Number(opts.timeoutMs) : INSTALL_TIMEOUT_MS;
  const onLine = typeof opts.onLine === 'function' ? opts.onLine : null;
  const spawnFn = typeof opts.spawnImpl === 'function' ? opts.spawnImpl : spawn;
  let child = null, settled = false, canceled = false, timedOut = false, timer = null, settleTimer = null;
  let tail = '', pending = '';
  let resolveFn;
  const promise = new Promise(res => { resolveFn = res; });

  function finish(extra) {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    if (settleTimer) clearTimeout(settleTimer);
    if (pending && onLine) { try { onLine(pending.slice(0, LINE_MAX)); } catch (e) {} }
    resolveFn({ canceled, timedOut, tail, ...extra });
  }
  function emitLines(text) {
    pending += text;
    if (pending.length > 8192) pending = pending.slice(-8192);
    const parts = pending.split(/\r?\n/);
    pending = parts.pop() || '';
    for (const ln of parts) {
      if (!ln.trim() || !onLine) continue;
      try { onLine(ln.slice(0, LINE_MAX)); } catch (e) {}
    }
  }
  function onData(d) {
    const s = d.toString();
    tail = (tail + s);
    if (tail.length > TAIL_MAX) tail = tail.slice(-TAIL_MAX);
    emitLines(s);
  }
  function killChild() {
    try { if (child && typeof child.kill === 'function') child.kill('SIGKILL'); } catch (e) {}
  }
  function armSettleFallback() {
    if (settleTimer || settled) return;
    settleTimer = setTimeout(() => {
      finish({ ok: false, code: null, error: canceled ? '已取消安装' : (timedOut ? '安装超时（' + Math.round(timeoutMs / 60000) + ' 分钟未完成）' : '安装进程未响应') });
    }, SETTLE_FALLBACK_MS);
  }

  try { child = spawnFn(cmd, args, { windowsHide: true }); }
  catch (e) {
    setImmediate(() => finish({ ok: false, code: null, error: '启动安装进程失败：' + String((e && e.message) || e) }));
    return { promise, cancel() {} };
  }
  if (child.stdout && typeof child.stdout.on === 'function') child.stdout.on('data', onData);
  if (child.stderr && typeof child.stderr.on === 'function') child.stderr.on('data', onData);
  child.on('error', e => {
    finish({ ok: false, code: null, error: '启动 Python 失败：' + String((e && e.message) || e) });
  });
  child.on('close', code => {
    finish({ ok: !canceled && !timedOut && code === 0, code: typeof code === 'number' ? code : null });
  });
  timer = setTimeout(() => {
    if (settled) return;
    timedOut = true;
    killChild();
    armSettleFallback();
  }, timeoutMs);
  if (settled) clearTimeout(timer);

  return {
    promise,
    cancel() {
      if (settled) return;
      canceled = true;
      killChild();
      armSettleFallback();
    },
  };
}

// 安装指定引擎的 Python 依赖：{ promise, cancel }；未知/内置引擎直接失败（不启动任何子进程）
function installDeps(opts = {}) {
  const cmd = buildInstallCmd(opts.engineId, opts.pythonCmd);
  if (!cmd) {
    return {
      promise: Promise.resolve({ ok: false, code: null, canceled: false, timedOut: false, error: '不支持一键安装该引擎（仅支持 Python 插件引擎）', tail: '' }),
      cancel() {},
    };
  }
  return runProcess(cmd.cmd, cmd.args, { spawnImpl: opts.spawnImpl, timeoutMs: opts.timeoutMs, onLine: opts.onLine });
}

module.exports = {
  INSTALL_TIMEOUT_MS, PACKAGES, packagesFor, buildInstallCmd, runProcess, installDeps,
};
