// 订阅检查轮次合并（夜审计漏下⑤）：旧实现所有轮次无界排进 _subChain——
// 单轮超过轮询间隔（10 分钟）时定时轮不断积压，轮次首尾相接变成连续
// 打站（风控面），手动连点同步也逐个排队重跑整轮。
// 合并语义：
//   - 同时只跑一轮（串行不变）；
//   - 定时全轮（fromTimer）在有轮次运行/排队时直接丢弃本 tick
//     （下一 tick 自然补上，不积压、不连续打站）；
//   - 手动全轮最多排队一轮，后来者共享同一 Promise；
//   - 单查按订阅 id 合并（同 id 运行/排队中共享结果），不同 id 排队
//     （上限=订阅数，用户显式动作不丢）。
'use strict';

function createCheckCoalescer(runFn) {
  let running = null;          // {key, promise}
  const queue = [];            // {key, opts, promise, resolve, reject}
  const keyOf = onlyId => (onlyId ? 'sub:' + onlyId : 'full');

  function pump() {
    if (running || !queue.length) return;
    const job = queue.shift();
    running = job;
    let p;
    try { p = Promise.resolve(runFn(job.onlyId, job.opts)); }
    catch (e) { p = Promise.reject(e); }
    job.promise = p;
    p.then(job.resolve, job.reject);
    p.then(() => { if (running === job) running = null; pump(); },
           () => { if (running === job) running = null; pump(); });
  }

  function schedule(onlyId = null, opts = {}) {
    const key = keyOf(onlyId);
    if (!running && !queue.length) {
      const job = { key, onlyId, opts, promise: null, resolve: null, reject: null };
      job.promise = new Promise((res, rej) => { job.resolve = res; job.reject = rej; });
      queue.push(job); pump();
      return job.promise;
    }
    // 定时全轮撞上运行/排队轮次：丢弃本 tick（返回空结果，调用方不关心）
    if (!onlyId && opts.fromTimer) return Promise.resolve([]);
    if (running && running.key === key) return running.promise;
    const pending = queue.find(j => j.key === key);
    if (pending) return pending.promise;
    const job = { key, onlyId, opts, promise: null, resolve: null, reject: null };
    job.promise = new Promise((res, rej) => { job.resolve = res; job.reject = rej; });
    queue.push(job); pump();
    return job.promise;
  }

  return { schedule, _state: () => ({ running: running ? running.key : null, queued: queue.map(j => j.key) }) };
}

module.exports = { createCheckCoalescer };
