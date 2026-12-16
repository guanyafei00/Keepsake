// 引擎子进程登记表（审查第二批 P2）：退出清场只杀自己登记过的 PID 进程树，
// 绝不按镜像名全系统杀（旧 taskkill /IM / pkill -f 会误杀用户其他
// yt-dlp/ffmpeg/whisper）。各 spawn 点 register(child)，退出/关闭自动注销。
const fs = require('fs');
const path = require('path');
const { spawn, execFileSync } = require('child_process');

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

// POSIX 同步枚举全进程父子关系：ps -eo pid=,ppid=（macOS/Linux 通用）。
// 失败返回 null（调用方回落 pkill -P）。execFileSyncImpl 可注入（单测）。
function posixParentMap(opts = {}) {
  const execImpl = opts.execFileSyncImpl || execFileSync;
  try {
    const out = execImpl('ps', ['-eo', 'pid=,ppid='],
      { encoding: 'utf8', timeout: 3000, maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    const parent = new Map();
    for (const line of String(out).split('\n')) {
      const m = /^\s*(\d+)\s+(\d+)\s*$/.exec(line);
      if (m) parent.set(Number(m[1]), Number(m[2]));
    }
    return parent.size ? parent : null;
  } catch (e) { return null; }
}
// 从父子表 BFS 出 root 的全部后代（深者后列，杀时逆序先杀叶）。
function descendantsOf(root, parent) {
  const children = new Map();
  for (const [pid, ppid] of parent) {
    if (!children.has(ppid)) children.set(ppid, []);
    children.get(ppid).push(pid);
  }
  const out = [], seen = new Set([root]), queue = [root];
  while (queue.length) {
    const cur = queue.shift();
    for (const c of children.get(cur) || []) {
      if (seen.has(c) || c === process.pid) continue;
      seen.add(c); out.push(c); queue.push(c);
    }
  }
  return out;
}

// 杀一棵登记进程树：win taskkill /pid /T；posix 同步枚举全部后代杀净
// （旧实现 pkill -P 只杀直接子代，孙代 reparent 后成孤儿继续写文件）。
// 顺序：先 SIGSTOP 冻结整树防枚举间隙再 fork → 二次枚举补漏 → 逆序
// SIGKILL 后代 → SIGKILL 本体。绝不按名全系统杀、绝不杀进程组
// （spawn 未 detached，-pid 会误杀自身组）。ps 不可用时回落 pkill -P。
// spawnImpl/killImpl/execFileSyncImpl 可注入（单测）。
function killTreePid(pid, opts = {}) {
  const spawnImpl = opts.spawnImpl || spawn;
  const killImpl = opts.killImpl || ((p, sig) => process.kill(p, sig));
  const platform = opts.platform || process.platform;
  pid = Number(pid);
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
  const parent = posixParentMap(opts);
  if (!parent) {
    try {
      const p = spawnImpl('pkill', ['-9', '-P', String(pid)], { stdio: 'ignore' });
      if (p && p.on) p.on('error', () => {});
      if (p && p.unref) p.unref();
    } catch (e) {}
    try { killImpl(pid, 'SIGKILL'); } catch (e) {}
    return true;
  }
  let tree = descendantsOf(pid, parent);
  for (const p of [...tree, pid]) { try { killImpl(p, 'SIGSTOP'); } catch (e) {} }
  const parent2 = posixParentMap(opts);
  if (parent2) {
    const again = descendantsOf(pid, parent2);
    for (const p of again) if (!tree.includes(p)) { tree.push(p); try { killImpl(p, 'SIGSTOP'); } catch (e) {} }
  }
  for (const p of [...tree].reverse()) { try { killImpl(p, 'SIGKILL'); } catch (e) {} }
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

module.exports = { register, livePids, killTreePid, killAllRegistered, _resetForTest,
  _posixParentMap: posixParentMap, _descendantsOf: descendantsOf };
