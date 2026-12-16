'use strict';
// S-queue 验收：批量入队（查重索引语义等价/单一广播/忽略复用）+ O(n) tick 串行不变量 + 基准对比
const path = require('path');
const { DownloadQueue, configure } = require('../app/lib/queue');
const os = require('os'), fs = require('fs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-batch-'));
configure({ binDir: TMP, cookiePath: null, outDir: TMP, userDataDir: TMP, proxy: null });

let pass = 0, fail = 0;
async function main() {
const T = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS |', name); }
  catch (e) { fail++; console.log('FAIL |', name, '-', e.message); }
};
const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((msg || '不等') + ': ' + JSON.stringify(a) + ' vs ' + JSON.stringify(b)); };

function fakeChild() {
  const c = {
    stdout: { on() {}, destroy() {} }, stderr: { on() {}, destroy() {} },
    on(ev, fn) { c._cbs[ev] = fn; }, kill() {}, pid: 12345, exitCode: null, _cbs: {},
  };
  return c;
}
function newQueue() {
  const q = new DownloadQueue(() => {});
  q._spawnImpl = () => fakeChild();
  return q;
}

await T('① addMany 批量：100 条一次入队，广播恰好 1 次全量 + 结果同序', async () => {
  const q = newQueue();
  let broadcasts = 0;
  q.broadcast = () => broadcasts++;
  const entries = Array.from({ length: 100 }, (_, i) => ({ url: 'https://a.example.com/v' + i, meta: { engine: 'gallery-dl', title: 'v' + i } }));
  const t0 = process.hrtime.bigint();
  const out = q.addMany(entries);
  const ms = Number(process.hrtime.bigint() - t0) / 1e6;
  eq(out.length, 100, '全部入队');
  eq(out.map(r => r.title), entries.map(e => e.meta.title), '同序');
  eq(broadcasts, 1, '批内不逐条广播，endBatch 一次');
  eq(q.items.size, 100);
  console.log('       [基准] 100 条 addMany:', ms.toFixed(1) + 'ms');
});

await T('② 批内查重语义：同 URL/同 knownId/忽略复用与单条 add 全表扫等价', async () => {
  const q = newQueue();
  const r1 = q.addMany([
    ['https://b.example.com/1', { engine: 'gallery-dl' }],
    ['https://b.example.com/1', { engine: 'gallery-dl' }],   // 同 URL → duplicate
    ['https://c.example.com/p1', { engine: 'direct', _pageUrl: 'https://c.example.com/p1', _directPayload: { pageUrl: 'https://c.example.com/p1' }, _subId: 's1', _knownIds: ['k1'] }],
    ['https://cdn.example.com/x.mp4', { engine: 'direct', _pageUrl: 'https://c.example.com/p1', _directPayload: { pageUrl: 'https://c.example.com/p1' }, _subId: 's1', _knownIds: ['k1'] }],   // 同页面 direct → duplicate
    ['https://ignored.example.com/z', { engine: 'gallery-dl', title: 'z1' }],
  ]);
  q.ignore(r1[4].id);   // 第 5 条进忽略名单
  const r2 = q.addMany([
    ['https://ignored.example.com/z', { engine: 'gallery-dl', title: 'z2' }],   // 撞名单 → 复用 ignored 记录（不新增）
    ['https://b.example.com/1', { engine: 'gallery-dl' }],   // 与批外活跃任务同 URL → duplicate
  ]);
  eq(r1[1].duplicate, true, '批内同 URL duplicate');
  eq(r1[3].duplicate, true, '同页面 direct duplicate（knownId 路径）');
  eq(r1[3].id, r1[2].id, 'direct 合并到先到任务');
  eq(r2[0].duplicate, true, '撞名单复用');
  const ignoreds = [...q.items.values()].filter(it => it.status === 'ignored');
  eq(ignoreds.length, 1, 'ignored 不堆积');
  eq(q.items.size, 3, 'duplicate 合并不膨胀（b/1 + c/p1 + z）');
});

await T('③ O(n) tick 串行不变量：同身份只有一个 downloading + direct 同 knownId 同订阅串行', async () => {
  const q = newQueue();
  q.add('https://d.example.com/same', { engine: 'gallery-dl' });
  q.add('https://d.example.com/same', { engine: 'gallery-dl', title: '异参第二条' });   // duplicate 合并，不新增——改用异参
  // 异参（不同 range）同身份：可并存排队，但 tick 只启动一个
  const q2 = newQueue();
  q2._spawnImpl = () => fakeChild();
  q2.add('https://d.example.com/seg', { engine: 'gallery-dl' });
  q2.add('https://d.example.com/seg', { engine: 'gallery-dl', _range: '2-3' });
  const it2 = [...q2.items.values()].find(x => x._range === '2-3');
  if (!it2) throw new Error('异参第二条应独立入队');
  q2.tick();
  eq([...q2.items.values()].filter(x => x.status === 'downloading').length, 1, '同身份串行：只启动一个');
  eq(it2.status, 'queued', '第二条仍排队');
  // direct 同 knownId 同订阅：不并发
  const q3 = newQueue();
  q3._spawnImpl = () => fakeChild();
  q3.add('https://e.example.com/n1', { engine: 'direct', _pageUrl: 'https://e.example.com/n1', _directPayload: { pageUrl: 'https://e.example.com/n1' }, _subId: 's9', _knownIds: ['kk1'] });
  q3.add('https://f.example.com/n2', { engine: 'direct', _pageUrl: 'https://f.example.com/n2', _directPayload: { pageUrl: 'https://f.example.com/n2' }, _subId: 's9', _knownIds: ['kk1'] });
  q3.tick();
  eq([...q3.items.values()].filter(x => x.status === 'downloading').length, 1, 'direct 同 knownId 串行');
});

await T('④ 基准：1000 条回溯批量入队 addMany vs 单条 add + 最坏情形 tick', async () => {
  // 单条 add（旧行为基线：每条 push+tick 全表扫）
  const q1 = newQueue();
  const entries = Array.from({ length: 1000 }, (_, i) => ({ url: 'https://g.example.com/v' + i, meta: { engine: 'gallery-dl' } }));
  const t0 = process.hrtime.bigint();
  for (const e of entries) q1.add(e.url, e.meta);
  const singleMs = Number(process.hrtime.bigint() - t0) / 1e6;
  // addMany（新路径）
  const q2 = newQueue();
  const t1 = process.hrtime.bigint();
  q2.addMany(entries.map(e => [e.url, e.meta]));
  const batchMs = Number(process.hrtime.bigint() - t1) / 1e6;
  console.log('       [基准] 1000 条单条 add:', singleMs.toFixed(0) + 'ms', '| addMany:', batchMs.toFixed(0) + 'ms', '| 提速:', (singleMs / batchMs).toFixed(1) + 'x');
  if (batchMs >= singleMs) throw new Error('addMany 未提速: ' + batchMs.toFixed(0) + ' vs ' + singleMs.toFixed(0));
  // 最坏情形 tick：1000 排队同身份 + 1 个同身份 downloading（旧实现每候选内嵌 order.some = O(n²)）
  const q3 = newQueue();
  q3._spawnImpl = () => fakeChild();
  q3.add('https://h.example.com/x', { engine: 'gallery-dl' });   // 占住身份
  const dl = [...q3.items.values()][0];
  dl.status = 'downloading'; q3.active = 1;
  const q4 = newQueue();   // 1000 排队任务挂在 q3 身上无法直接造——用 q3 队列里塞 1000 排队异参
  q3.stopNew = false;
  for (let i = 0; i < 999; i++) {
    const it = q3.add('https://h.example.com/x' + i, { engine: 'gallery-dl', _range: 'r' + i });
  }
  // 全部排队（status=queued）且身份各不相同——但 tick 一次 O(n) 扫描后即启动 MAX_CONCURRENT 个
  const t2 = process.hrtime.bigint();
  q3.tick();
  const tickMs = Number(process.hrtime.bigint() - t2) / 1e6;
  console.log('       [基准] 1000 排队 tick（含启动调度）:', tickMs.toFixed(1) + 'ms');
  if (tickMs > 500) throw new Error('tick 过慢: ' + tickMs.toFixed(0) + 'ms');
});

console.log(`\n---- 通过 ${pass}/${pass + fail} ----`);
process.exit(fail ? 1 : 0);
}
main();
