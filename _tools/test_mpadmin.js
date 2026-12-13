#!/usr/bin/env node
// 公众号历史回溯（mpadmin）阻断测试：响应解析 fixture / 节流配额熔断 / doneIds 比对（P1②）/ 关闭搜索
'use strict';
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const mp = require('../app/lib/mpadmin');

// ---- searchbiz 解析 ----
const sb = mp.parseSearchBiz({ base_resp: { ret: 0, err_msg: 'ok' }, total: 2, list: [
  { fakeid: 'MzA1', nickname: '半山书房', alias: 'banshan' },
  { fakeid: 'MzA2', nickname: '半山书房分号', alias: '' },
]});
assert(sb.ok && sb.candidates.length === 2 && sb.candidates[0].fakeid === 'MzA1');
assert.strictEqual(mp.pickCandidate(sb.candidates, '半山书房').fakeid, 'MzA1', 'exact nickname wins');
assert.strictEqual(mp.pickCandidate(sb.candidates, 'banshan').fakeid, 'MzA1', 'alias match');
assert.strictEqual(mp.pickCandidate(sb.candidates, '不存在的号'), null, 'no fuzzy pick');
// 关闭搜索：空列表明确报错
const closed = mp.parseSearchBiz({ base_resp: { ret: 0 }, list: [], total: 0 });
assert(!closed.ok && closed.kind === 'search-closed' && /允许搜索/.test(closed.reason));
// 频控/失效分类
assert.strictEqual(mp.parseSearchBiz({ base_resp: { ret: 200013, err_msg: 'freq control' } }).kind, 'risk');
assert.strictEqual(mp.parseSearchBiz({ base_resp: { ret: 200003, err_msg: 'invalid session' } }).kind, 'expired');
assert.strictEqual(mp.classifyBaseResp({ base_resp: { ret: -1, err_msg: 'system error' } }).kind, 'error');
console.log('mpadmin searchbiz: passed');

// ---- appmsgpublish 解析（嵌套 JSON 字符串主形态）----
const publishInfo = JSON.stringify({ appmsgex: [
  { aid: '2650001_1', title: '旧文章一', link: 'https://mp.weixin.qq.com/s/AbC_123-xyz', cover: 'https://mmbiz.qpic.cn/a.jpg', digest: '摘要', create_time: 1700000000, is_deleted: false },
  { aid: '2650001_2', title: '同批第二篇', link: 'https://mp.weixin.qq.com/s?__biz=MzA1&mid=2650001&idx=2&sn=abc', create_time: 1700000000 },
]});
const page = mp.parsePublishPage({ base_resp: { ret: 0 }, publish_page: JSON.stringify({ total_count: 42, publish_list: [{ publish_info: publishInfo }] }) });
assert(page.ok && page.total === 42 && page.rawCount === 1 && page.items.length === 2);
assert.strictEqual(page.items[0].title, '旧文章一');
assert.strictEqual(mp.linkToken(page.items[0].link), 'AbC_123-xyz');
assert.strictEqual(mp.linkToken(page.items[1].link), null, 'long link has no token');
// 回落形态：publish_list 对象数组 + app_msg_list 旧形态
const page2 = mp.parsePublishPage({ base_resp: { ret: 0 }, publish_page: { total_count: 1, publish_list: [{ appmsgex: [{ aid: '9_1', title: 't', link: 'https://mp.weixin.qq.com/s/Tok_en1', is_deleted: true }] }] } });
assert(page2.ok && page2.items[0].deleted === true);
const page3 = mp.parsePublishPage({ base_resp: { ret: 0 }, app_msg_list: [{ appmsgid: 7, title: '旧形态', link: 'https://mp.weixin.qq.com/s/Old_Tok1', create_time: 1 }] });
assert(page3.ok && page3.items[0].aid === '7');
assert.strictEqual(mp.parsePublishPage({ base_resp: { ret: 200013, err_msg: 'freq' } }).kind, 'risk');
console.log('mpadmin publish parse: passed');

// ---- doneIds 比对计划（P1②：只跳已处置，known 基线见过不跳）----
const mpId = 'MP_WXS_123';
const items = [
  { aid: '1_1', title: '已存', link: 'https://mp.weixin.qq.com/s/AbC_123-xyz' },
  { aid: '1_2', title: '新篇', link: 'https://mp.weixin.qq.com/s/New_Tok2' },
  { aid: '1_3', title: '队列中', link: 'https://mp.weixin.qq.com/s/Que_Tok3' },
  { aid: '1_4', title: '已删已存', link: 'https://mp.weixin.qq.com/s/Del_Tok4', deleted: true },
  { aid: '1_5', title: '已删未存', link: 'https://mp.weixin.qq.com/s/Del_Tok5', deleted: true },
];
const knownId = mp.knownIdFor(mpId, items[0]);
assert.strictEqual(knownId, 'MP_WXS_123_AbC~123-xyz', 'weread reviewId format (_ encoded as ~)');
const plan = mp.planBackfillItems(items, {
  mpId,
  doneIds: [knownId, mp.knownIdFor(mpId, items[3])],
  queuedUrls: ['https://mp.weixin.qq.com/s/Que_Tok3'],
});
assert.strictEqual(plan.enqueue.length, 1);
assert.strictEqual(plan.enqueue[0].item.title, '新篇');
assert.strictEqual(plan.skippedDone, 1);
assert.strictEqual(plan.skippedQueued, 1);
assert.deepStrictEqual(plan.deletedDone, [mp.knownIdFor(mpId, items[3])]);
console.log('mpadmin plan: passed');

// ---- 节流闸 + 日配额 ----
(async () => {
  let t = 100000;
  const gate = mp.createThrottleGate(3000, () => t);
  const order = [];
  const p1 = gate.run(async () => { order.push('a'); });
  const p2 = gate.run(async () => { order.push('b'); });
  await p1;
  t += 3000;   // 推进时钟满足间隔（真实 setTimeout 仍会等，闸内 wait 按注入时钟算已满足后仍 setTimeout(wait)）
  await p2;
  assert.deepStrictEqual(order, ['a', 'b']);

  let now = new Date('2026-12-11T10:00:00').getTime();
  const q = mp.createDailyQuota(2, () => now);
  assert(q.tryConsume() && q.tryConsume());
  assert(!q.tryConsume(), 'quota exhausted blocks');
  assert.strictEqual(q.snapshot().used, 2);
  now += 24 * 3600 * 1000;
  assert(q.tryConsume(), 'next day quota resets');
  assert.strictEqual(q.snapshot().used, 1);
  console.log('mpadmin throttle/quota: passed');

  // ---- subs.recordGone 删帖账本复用 ----
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-mp-'));
  const subs = require('../app/lib/subs');
  const subsFile = path.join(tmp, 'subs.json');
  fs.writeFileSync(subsFile, JSON.stringify([{ id: 'w1', kind: 'weread', mpId, name: '半山书房', known: [knownId] }]));
  subs.configure({ binDir: tmp, cookiePath: path.join(tmp, 'c.txt'), file: subsFile });
  const r1 = subs.recordGone('w1', [knownId]);
  assert(r1.ok && r1.added === 1);
  assert.strictEqual(subs.get('w1').sourceDeleted, 1);
  const r2 = subs.recordGone('w1', [knownId]);
  assert.strictEqual(r2.added, 0, 'no duplicate ledger entry');
  console.log('mpadmin recordGone: passed');
  // ---- 复审修复：searchBiz 分页找精确命中（首 5 条无目标不误报关闭搜索）----
  mp.configure({ userData: tmp });
  let calls = 0;
  const fakeGet = async url => {
    calls++;
    const begin = Number((url.match(/begin=(\d+)/) || [])[1] || 0);
    const list = begin === 0
      ? Array.from({ length: 5 }, (_, i) => ({ fakeid: 'F' + i, nickname: '半山书房分号' + i, alias: '' }))
      : [{ fakeid: 'TARGET', nickname: '半山书房', alias: '' }];
    return { ok: true, json: { base_resp: { ret: 0 }, total: 6, list } };
  };
  const sr = await mp.searchBiz('半山书房', fakeGet);
  assert(sr.ok && mp.pickCandidate(sr.candidates, '半山书房').fakeid === 'TARGET', 'search paginates to exact match');
  assert.strictEqual(calls, 2);
  assert.strictEqual(mp.classifyBaseResp({ base_resp: { ret: -1, err_msg: 'operate too often' } }).kind, 'error', 'rate substring must not false-positive risk');
  console.log('mpadmin search pagination: passed');
  console.log('mpadmin: all passed');
})().catch(e => { console.error(e); process.exit(1); });
