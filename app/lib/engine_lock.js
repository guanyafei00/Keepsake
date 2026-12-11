// per-engine 互斥锁（审查第三批 P2）：引擎更新（autoupdate.updateEngine）、
// 首启下载（engines_boot.ensureEngines）、手动导入（installLocalEngine）共用同一把锁，
// 防并发踩同一引擎的 .new/.bak/.part 暂存文件。不同引擎互不阻塞。
// 锁键归一：去 .exe 后缀、whisper-cli→whisper（同一落点 whisper/whisper-cli）。
'use strict';

const _chains = new Map();   // key -> 队尾 promise（永不 reject）

function lockKey(engine) {
  const k = String(engine || '').trim().toLowerCase().split(/[\\/]/).pop().replace(/\.exe$/, '');
  return k === 'whisper-cli' ? 'whisper' : k;
}

function withEngineLock(engine, fn) {
  const key = lockKey(engine);
  const prev = _chains.get(key) || Promise.resolve();
  const run = prev.then(() => fn(), () => fn());
  // 队尾吞掉结果/异常，后来者只等顺序不继承失败；无人排队时清理防 Map 膨胀
  const tail = run.then(() => {}, () => {});
  _chains.set(key, tail);
  tail.then(() => { if (_chains.get(key) === tail) _chains.delete(key); });
  return run;
}

module.exports = { withEngineLock, lockKey, _pending: () => [..._chains.keys()] };
