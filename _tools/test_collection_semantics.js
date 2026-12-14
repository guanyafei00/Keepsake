// 清单语义 evals 固定案例（2026-12-14 大项目批次②，纯 Node 零依赖）
// 覆盖：整夹移除/换号/cookie失效空清单/中间插入/移出加回/大清单partial/
//       favlist 误判修复/清单默认60分钟+手动档/首次三选一计划/移除与删帖账本分离
'use strict';
const assert = require('assert');
const subs = require('../app/lib/subs.js');
const { classify, judgeCollection, deriveRemovedState, ownerGate, collectionFirstPlan,
  parseYtDlpPlaylist, intervalDue, listSemanticsOf, COLLECTION_DEFAULT_INTERVAL_MIN } = subs;

let passed = 0, fail = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { console.error('  FAIL ' + name); console.error('    ' + (e && e.message)); process.exitCode = 1; fail++; }
}
const NOW = 1700000000000;
const itemsOf = ids => ids.map(id => ({ id }));
const mkColl = over => Object.assign({ kind: 'bili-favorites', listSemantics: 'collection',
  known: ['a', 'b', 'c'], doneIds: ['a', 'b', 'c'], removedEvents: [], removedSeen: {},
  goneEvents: [], sourceDeleted: 0 }, over);

console.log('== 清单语义 evals ==');

test('favlist 误判修复：收藏夹链接认 bili-favorites 不当 UP 主', () => {
  const c = classify('https://space.bilibili.com/12345/favlist?fid=678');
  assert.strictEqual(c.kind, 'bili-favorites'); assert.strictEqual(c.uid, '12345'); assert.strictEqual(c.fid, '678');
  assert.strictEqual(classify('https://space.bilibili.com/12345').kind, 'bilibili');
  assert.strictEqual(classify('https://space.bilibili.com/12345/lists/9').kind, 'bili-collection');
  assert.strictEqual(listSemanticsOf({ kind: 'bili-favorites' }), 'collection');
  assert.strictEqual(listSemanticsOf({ kind: 'bilibili' }), 'author');
});

test('整夹移除：连续 2 轮完整清单缺席才落 removed 账，gone 账本不动', () => {
  const sub = mkColl();
  const r1 = judgeCollection(sub, itemsOf([]), NOW);   // 空清单先冻结（见下例），整夹移除用非空残单演
  assert.strictEqual(r1.blocked, true);
  const r2 = judgeCollection(sub, itemsOf(['x']), NOW);
  assert.deepStrictEqual(r2.removed, [], '第 1 轮只疑似不落账');
  const r3 = judgeCollection({ ...sub, removedSeen: r2.rs }, itemsOf(['x']), NOW + 3600e3);
  assert.deepStrictEqual(r3.removed.sort(), ['a', 'b', 'c']);
  // 落账模拟：removedEvents 增长，goneEvents/sourceDeleted 保持 0（移出≠删帖）
  const ev = r3.removed.map(id => ({ id, at: NOW, type: 'removed' }));
  assert.strictEqual(deriveRemovedState({ removedEvents: ev }).length, 3);
  assert.strictEqual(sub.goneEvents.length, 0); assert.strictEqual(sub.sourceDeleted, 0);
});

test('换号：owner 不一致暂停，一致/首次绑定放行', () => {
  assert.strictEqual(ownerGate({ ownerId: '111' }, { ownerId: '222' }), 'mismatch');
  assert.strictEqual(ownerGate({ ownerId: '111' }, { ownerId: '111' }), 'ok');
  assert.strictEqual(ownerGate({ ownerId: null }, { ownerId: '111' }), 'bind');
  assert.strictEqual(ownerGate({ ownerId: '111' }, {}), 'ok', '取不到 owner 不误暂停（靠空清单冻结兜底）');
});

test('cookie 失效空清单：此前非空时冻结移除判定，fresh 不误报', () => {
  const sub = mkColl();
  const r = judgeCollection(sub, itemsOf([]), NOW);
  assert.strictEqual(r.blocked, true); assert.strictEqual(r.blockReason, 'empty');
  assert.deepStrictEqual(r.removed, []);
  const r2 = judgeCollection({ ...sub, removedSeen: r.rs }, itemsOf([]), NOW + 3600e3);
  assert.deepStrictEqual(r2.removed, [], '连续空清单也不落账');
  // 真空夹（known 也空）不冻结
  assert.strictEqual(judgeCollection(mkColl({ known: [], doneIds: [] }), itemsOf([]), NOW).blocked, false);
});

test('中间插入：全量 diff 不漏任意位置新增', () => {
  const sub = mkColl();
  const r = judgeCollection(sub, itemsOf(['a', 'NEW1', 'b', 'NEW2', 'c']), NOW);
  assert.deepStrictEqual(r.fresh.map(i => i.id), ['NEW1', 'NEW2']);
  assert.deepStrictEqual(r.removed, []);
});

test('移出加回：已下载过只撤销标记不重下；未下载过视为新增入队', () => {
  const ev = [{ id: 'a', at: NOW - 1000, type: 'removed' }, { id: 'b', at: NOW - 1000, type: 'removed' }];
  const sub = mkColl({ removedEvents: ev, doneIds: ['a'] });   // a 下过，b 没下过
  const r = judgeCollection(sub, itemsOf(['a', 'b', 'c']), NOW);
  assert.deepStrictEqual(r.readded.sort(), ['a', 'b']);
  assert.deepStrictEqual(r.fresh.map(i => i.id), ['b'], '只有未下载的 b 重入队');
});

test('大清单 partial：总数透传判截断，冻结移除、fresh 照常', () => {
  const j = { title: '大收藏夹', playlist_count: 5000, uploader_id: 42,
    entries: Array.from({ length: 120 }, (_, i) => ({ id: 'BV' + i, title: 't' + i })) };
  const items = parseYtDlpPlaylist(j, 0);
  assert.strictEqual(items.totalCount, 5000); assert.strictEqual(items.ownerId, '42');
  assert.strictEqual(items.partial, true);
  const sub = mkColl({ known: ['old1', 'old2'], doneIds: ['old1', 'old2'] });
  const r = judgeCollection(sub, items, NOW);
  assert.strictEqual(r.blocked, true); assert.deepStrictEqual(r.removed, [], 'partial 不判移出');
  assert.strictEqual(r.fresh.length, 120, 'partial 轮 fresh 仍可入队');
  // 完整清单不标 partial
  const full = parseYtDlpPlaylist({ playlist_count: 2, entries: [{ id: 'x' }, { id: 'y' }] }, 0);
  assert.strictEqual(full.partial, undefined);
  // 窗口拉取（maxItems>0）条数<总数是设计窗口，不标 partial
  const win = parseYtDlpPlaylist({ playlist_count: 5000, entries: [{ id: 'x' }] }, 25);
  assert.strictEqual(win.partial, undefined);
});

test('清单默认间隔 60 分钟；手动档自动轮询永不到期', () => {
  assert.strictEqual(COLLECTION_DEFAULT_INTERVAL_MIN, 60);
  assert.strictEqual(intervalDue({ intervalMin: 60, lastCheck: NOW }, NOW + 30 * 60e3, 10), false);
  assert.strictEqual(intervalDue({ intervalMin: 60, lastCheck: NOW }, NOW + 61 * 60e3, 10), true);
  assert.strictEqual(intervalDue({ intervalMin: -1, lastCheck: 0 }, NOW + 999 * 3600e3, 10), false);
});

test('首次三选一计划：条数预检 + 大清单全部下载需确认', () => {
  const small = collectionFirstPlan(30);
  assert.strictEqual(small.defaultKey, 'all');
  assert.strictEqual(small.options[0].needsConfirm, false);
  assert.strictEqual(small.options[1].maxBackfill, 50);
  assert.strictEqual(small.options[2].key, 'newOnly');
  assert.strictEqual(collectionFirstPlan(5000).options[0].needsConfirm, true);
});

console.log(`== 清单语义 evals：${passed} PASS / ${fail} FAIL ==`);
if (fail) process.exit(1);
