// A1 删帖证据状态机单测（2026-12-10，纯 Node 零依赖）：judgeGone 纯函数全分支
// 覆盖：确认阈值 3 轮 / 疑似消失 2 轮 / 复活清除 / 窗口滑动宽容 / 部分返回证据冻结 /
//       合集全量比对 / rss 只追新不做删帖 / 账本 append-only 派生
'use strict';
const assert = require('assert');
const { judgeGone, GONE_CONFIRM_ROUNDS } = require('../app/lib/subs.js');

let passed = 0, fail = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { console.error('  FAIL ' + name); console.error('    ' + (e && e.message)); process.exitCode = 1; fail++; }
}
const NOW = 1700000000000;
function mkSub(over) {
  return Object.assign({ kind: 'bilibili', known: ['a', 'b', 'c'], lastSeen: ['a', 'b', 'c'], goneSeen: {} }, over);
}
const itemsOf = ids => ids.map(id => ({ id }));

console.log('== judgeGone（A1 删帖证据状态机）==');

test('阈值常量 = 3 轮', () => {
  assert.strictEqual(GONE_CONFIRM_ROUNDS, 3);
});

test('第 1 轮缺席：仅疑似消失（n=1），不判定删除', () => {
  const sub = mkSub();
  const r = judgeGone(sub, itemsOf(['b', 'c']), NOW);
  assert.strictEqual(r.gone.length, 0);
  assert.strictEqual(r.suspected.a.n, 1); assert.strictEqual(r.suspected.a.firstMissingAt, NOW);
  assert.strictEqual(r.blocked, false);
});

test('第 2 轮连续缺席：仍疑似（n=2），不判定删除（原 2 轮即判已废除）', () => {
  const sub = mkSub({ goneSeen: { a: { n: 1, t: NOW - 10 * 60 * 1000 } } });
  const r = judgeGone(sub, itemsOf(['b', 'c']), NOW);
  assert.strictEqual(r.gone.length, 0);
  assert.strictEqual(r.suspected.a.n, 2);
});

test('第 3 轮连续缺席：确认删除，rounds 记录轮数供账本', () => {
  const sub = mkSub({ goneSeen: { a: { n: 2, t: NOW - 10 * 60 * 1000, firstMissingAt: NOW - 2 * 3600 * 1000, lastMissingAt: NOW - 10 * 60 * 1000 } } });
  const r = judgeGone(sub, itemsOf(['b', 'c']), NOW);
  assert.deepStrictEqual(r.gone, ['a']);
  assert.strictEqual(r.rounds.a, 3);
  assert.ok(r.goneAtNew.a <= NOW);
  assert.strictEqual(Object.keys(r.suspected).length, 0);   // 确认后移出疑似
  assert.strictEqual(r.gs.a, undefined);   // 从 goneSeen 移除
});

test('复活即清除：缺席后再次出现，疑似计数归零', () => {
  const sub = mkSub({ goneSeen: { a: { n: 2, t: NOW - 10 * 60 * 1000 } } });
  const r = judgeGone(sub, itemsOf(['a', 'b', 'c']), NOW);
  assert.strictEqual(r.gone.length, 0);
  assert.strictEqual(r.suspected.a, undefined);
  assert.strictEqual(r.gs.a, undefined);
});

test('窗口滑动宽容：新帖把最老条目挤出列表不算缺席', () => {
  const sub = mkSub({ known: ['a', 'b', 'c', 'd'], lastSeen: ['a', 'b', 'c', 'd'] });
  // d 被新帖 e 挤出（缺 1 条，fresh=1 条 → missing 1 条全被宽容吃掉）
  const r = judgeGone(sub, itemsOf(['e', 'a', 'b', 'c']), NOW);
  assert.strictEqual(r.gone.length, 0);
  assert.deepStrictEqual(r.suspected, {});
});

test('部分返回轮证据冻结：不新增候选、既有疑似不累加、blocked=true', () => {
  const sub = mkSub({ lastSeen: ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h', 'i', 'j'], goneSeen: { a: { n: 1, t: NOW - 10 * 60 * 1000 } } });
  // 只拉回 2 条（<60%）：b..j 里缺的全不计，a 的 n 也不涨
  const r = judgeGone(sub, itemsOf(['b', 'c']), NOW);
  assert.strictEqual(r.blocked, true);
  assert.strictEqual(r.gone.length, 0);
  assert.strictEqual(r.suspected.a.n, 1, '既有疑似不得在证据冻结轮累加');
  assert.strictEqual(Object.keys(r.gs).filter(k => r.gs[k].n > 1).length, 0);
});

test('合集型全量比对：全量窗口直接比对（每轮候选都会出现，观察期累加路径）', () => {
  const sub = mkSub({ kind: 'bili-collection', known: ['a', 'b', 'c'], lastSeen: ['a', 'b', 'c'], goneSeen: {} });
  const r1 = judgeGone(sub, itemsOf(['b', 'c']), NOW);
  assert.strictEqual(r1.suspected.a.n, 1);
  const r2 = judgeGone({ ...sub, goneSeen: r1.gs }, itemsOf(['b', 'c']), NOW + 1);
  assert.strictEqual(r2.suspected.a.n, 2);
  const r3 = judgeGone({ ...sub, goneSeen: r2.gs }, itemsOf(['b', 'c']), NOW + 2 * 3600 * 1000);
  assert.deepStrictEqual(r3.gone, ['a'], '合集型候选每轮出现也必须能涨到阈值（历史漏报 bug 回归位）');
});

test('rss/weread 只追新：不做源头删除感知，gs 置空', () => {
  const sub = mkSub({ kind: 'rss', goneSeen: { a: { n: 2, t: NOW } } });
  const r = judgeGone(sub, itemsOf(['b', 'c']), NOW);
  assert.strictEqual(r.gone.length, 0);
  assert.deepStrictEqual(r.gs, {});
  assert.strictEqual(Object.keys(r.suspected).length, 0);
});

test('观察期过期：滑出窗口的残留计数 30 分钟后清除（防自然滑出误判）', () => {
  // a 已滑出 lastSeen（不在 missing 里），只剩 gs 残留计数；本轮仍不可见且非候选 → 过期清除
  const sub = mkSub({ lastSeen: ['b', 'c', 'd'], goneSeen: { a: { n: 2, t: NOW - 31 * 60 * 1000 } } });
  const r = judgeGone(sub, itemsOf(['b', 'c', 'd']), NOW);
  assert.strictEqual(r.gone.length, 0, '过期残留不得直接判删除');
  assert.strictEqual(r.suspected.a, undefined);
  assert.strictEqual(r.gs.a, undefined);
});

test('gdl 型 20 条窗口：挤出不误判 + 真缺席 3 轮确认', () => {
  // 清单最新在前（与 latestCut 同假设）：id19 最新 … id0 最老。
  // 第三批①位置模型后旧夹具（id0 在队首）与枚举顺序语义冲突，按真实顺序修正、断言意图不变。
  const ids = Array.from({ length: 20 }, (_, i) => 'id' + (19 - i));
  const sub = mkSub({ kind: 'gdl', known: ids, lastSeen: ids });
  // 新帖 id20 挤出最老 id0：尾部缺席被 fresh 位移解释，不计
  const r1 = judgeGone(sub, ['id20', ...ids.slice(0, 19)].map(id => ({ id })), NOW);
  assert.strictEqual(Object.keys(r1.suspected).length, 0);
  // id0 真删（无新帖、清单变短）：连续 3 轮确认
  let gs = {};
  let r = judgeGone({ ...sub, goneSeen: gs }, ids.slice(0, 19).map(id => ({ id })), NOW);
  gs = r.gs;
  r = judgeGone({ ...sub, goneSeen: gs }, ids.slice(0, 19).map(id => ({ id })), NOW + 3600 * 1000);
  gs = r.gs;
  r = judgeGone({ ...sub, goneSeen: gs }, ids.slice(0, 19).map(id => ({ id })), NOW + 2 * 3600 * 1000);
  assert.deepStrictEqual(r.gone, ['id0']);
});

console.log(`\n=== 结果：${passed} PASS / ${fail} FAIL ===`);
process.exit(fail ? 1 : 0);
