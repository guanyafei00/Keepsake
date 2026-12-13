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

// 夜审计引擎⑧：等锁超时。持锁方内部 spawn 已有超时兜底（spawn_timeout），
// 但下载慢/持锁方异常挂死时后来者旧实现无限排队、整条引擎链静默锁死。
// 等待超过 timeoutMs（默认 30 分钟，覆盖慢网大引擎下载）即拒绝并显形，
// 不执行 fn（绝不与持锁方并发踩同一引擎文件）；调用方可稍后重试。
const LOCK_WAIT_TIMEOUT_MS = 30 * 60 * 1000;
function withEngineLock(engine, fn, opts = {}) {
  const key = lockKey(engine);
  const prev = _chains.get(key) || Promise.resolve();
  const waitMs = opts.timeoutMs > 0 ? opts.timeoutMs : LOCK_WAIT_TIMEOUT_MS;
  let timer = null;
  const waited = Promise.race([
    prev.then(() => 'acquired', () => 'acquired'),
    new Promise(res => { timer = setTimeout(() => res('timeout'), waitMs); if (timer.unref) timer.unref(); }),
  ]).then(v => { if (timer) clearTimeout(timer); return v; });
  const run = waited.then(v => {
    if (v === 'timeout') {
      const e = new Error('引擎 ' + key + ' 正被其他操作占用（等待超过 ' + Math.round(waitMs / 60000) + ' 分钟），已放弃本次操作，稍后重试');
      e.code = 'ENGINE_LOCK_TIMEOUT';
      throw e;
    }
    return fn();
  });
  // 队尾吞掉结果/异常，后来者只等顺序不继承失败；无人排队时清理防 Map 膨胀。
  // 夜审计⑧：队尾必须同时等 prev 与 run——等锁超时放弃者若只以自身
  // run 作队尾，后来者会在原持锁方未结束时就被放行并发踩文件。
  const tail = prev.then(() => run.then(() => {}, () => {}), () => run.then(() => {}, () => {}));
  _chains.set(key, tail);
  tail.then(() => { if (_chains.get(key) === tail) _chains.delete(key); });
  return run;
}

module.exports = { withEngineLock, lockKey, LOCK_WAIT_TIMEOUT_MS, _pending: () => [..._chains.keys()] };
