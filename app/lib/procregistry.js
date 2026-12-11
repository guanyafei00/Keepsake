// 引擎子进程登记表（审查第二批 P2）：退出清场只杀自己登记过的 PID 进程树，
// 绝不按镜像名全系统杀（旧 taskkill /IM / pkill -f 会误杀用户其他
// yt-dlp/ffmpeg/whisper）。各 spawn 点 register(child)，退出/关闭自动注销。
const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');

const _live = new Map();   // pid -> child

function register(child) {
  if (!child || !child.pid) return child;
  _live.set(child.pid, child);
  const drop = () => { if (_live.get(child.pid) === child) _live.delete(child.pid); };
  try { child.once('exit', drop); child.once('error', drop); } catch (e) {}
  return child;
}

function livePids() {
  const out = [];
  for (const [pid, child] of _live) {
    if (child.exitCode !== null && child.exitCode !== undefined) { _live.delete(pid); continue; }
    out.push(pid);
  }
  return out;
}

// 杀一棵登记进程树：win taskkill /pid /T；posix 先 pkill -P 杀直接子进程再杀本体
// （引擎的 ffmpeg 合并子进程是直接子代；孙代由子代被杀后 reparent 的风险残留，
// 但绝不回退到按名全系统杀）。spawnImpl/killImpl 可注入（单测）。
function killTreePid(pid, opts = {}) {
  const spawnImpl = opts.spawnImpl || spawn;
  const killImpl = opts.killImpl || ((p, sig) => process.kill(p, sig));
  const platform = opts.platform || process.platform;
  if (!pid || pid === process.pid) return false;
  if (platform === 'win32') {
    try {
      const tkAbs = path.join(process.env.SystemRoot || process.env.WINDIR || 'C:\\Windows', 'System32', 'taskkill.exe');
      const tk = fs.existsSync(tkAbs) ? tkAbs : 'taskkill';
      const p = spawnImpl(tk, ['/pid', String(pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' });
      if (p && p.on) p.on('error', () => { try { killImpl(pid, 'SIGKILL'); } catch (e) {} });
      if (p && p.unref) p.unref();
      return true;
    } catch (e) { try { killImpl(pid, 'SIGKILL'); } catch (e2) {} return true; }
  }
  try {
    const p = spawnImpl('pkill', ['-9', '-P', String(pid)], { stdio: 'ignore' });
    if (p && p.on) p.on('error', () => {});
    if (p && p.unref) p.unref();
  } catch (e) {}
  try { killImpl(pid, 'SIGKILL'); } catch (e) {}
  return true;
}

// 退出清场：只杀登记表里还活着的 PID，返回实际下手的 pid 列表
function killAllRegistered(opts = {}) {
  const pids = livePids();
  for (const pid of pids) killTreePid(pid, opts);
  _live.clear();
  return pids;
}

function _resetForTest() { _live.clear(); }

module.exports = { register, livePids, killTreePid, killAllRegistered, _resetForTest };
