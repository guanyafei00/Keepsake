// YouTube 播放列表 evals（2026-12-14 大项目批次④，纯 Node 零依赖）
// 覆盖：list= 解析区分 PL/WL/LL、watch+list 歧义标记、频道/单视频不误判、
//       WL/LL 换号启发式（零重叠+条数剧变）、全量 diff 中间插入、itemUrl
// 真机待验：yt-dlp WL/LL 大清单完整性、Private/Deleted 占位呈现、cookie 中途失效形态
'use strict';
const assert = require('assert');
const subs = require('../app/lib/subs.js');
const { classify, detectListSwap, judgeCollection, itemUrl, listSemanticsOf } = subs;

let passed = 0, fail = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { console.error('  FAIL ' + name); console.error('    ' + (e && e.message)); process.exitCode = 1; fail++; }
}
const NOW = 1700000000000;
const itemsOf = ids => ids.map(id => ({ id }));

console.log('== YouTube 播放列表 evals ==');

test('list= 解析：PL/WL/LL 区分 subtype 并归一', () => {
  const pl = classify('https://www.youtube.com/playlist?list=PLrAXtmErZgOeiKm4sgNOknGvNjby9efdf');
  assert.strictEqual(pl.kind, 'youtube-playlist'); assert.strictEqual(pl.subtype, 'playlist');
  assert.strictEqual(classify('https://www.youtube.com/playlist?list=WL').subtype, 'watchlater');
  assert.strictEqual(classify('https://www.youtube.com/playlist?list=LL').subtype, 'liked');
  assert.strictEqual(classify('https://music.youtube.com/playlist?list=OLAK5uy_abc-123').subtype, 'playlist');
  assert.strictEqual(listSemanticsOf({ kind: 'youtube-playlist' }), 'collection');
});

test('watch?v=&list= 歧义标记：带 videoId 与整列表链接，不擅自定版', () => {
  const c = classify('https://www.youtube.com/watch?v=dQw4w9WgXcQ&list=PLabc123&index=3');
  assert.strictEqual(c.kind, 'youtube-playlist'); assert.strictEqual(c.ambiguous, true);
  assert.strictEqual(c.videoId, 'dQw4w9WgXcQ');
  assert.strictEqual(c.url, 'https://www.youtube.com/playlist?list=PLabc123');
  const c2 = classify('https://www.youtube.com/watch?list=WL&v=dQw4w9WgXcQ');
  assert.strictEqual(c2.ambiguous, true); assert.strictEqual(c2.subtype, 'watchlater');
});

test('不误判：单视频/频道仍走原路', () => {
  assert.strictEqual(classify('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), null);
  assert.strictEqual(classify('https://www.youtube.com/@somechannel').kind, 'youtube');
  assert.strictEqual(classify('https://www.youtube.com/@somechannel/playlists').kind, 'youtube');
});

test('换号启发式：WL 零重叠+条数剧变暂停，有重叠/条数相近/普通PL 不暂停', () => {
  const wl = { kind: 'youtube-playlist', subtype: 'watchlater', baselined: true,
    known: Array.from({ length: 100 }, (_, i) => 'v' + i) };
  assert.strictEqual(detectListSwap(wl, itemsOf(Array.from({ length: 10 }, (_, i) => 'n' + i))), true, '零重叠且缩到 1/10');
  assert.strictEqual(detectListSwap(wl, itemsOf(Array.from({ length: 300 }, (_, i) => 'n' + i))), true, '零重叠且涨到 3 倍');
  assert.strictEqual(detectListSwap(wl, itemsOf(['v0', ...Array.from({ length: 9 }, (_, i) => 'n' + i)])), false, '有重叠=同账号');
  assert.strictEqual(detectListSwap(wl, itemsOf(Array.from({ length: 90 }, (_, i) => 'n' + i))), true, '零重叠≥5条即判换号（条数相近也可绕过，2026-12-14 P1修）');
  assert.strictEqual(detectListSwap({ ...wl, subtype: 'playlist' }, itemsOf(['n1'])), false, '普通 PL 不套');
  const partial = itemsOf(['n1']); partial.partial = true;
  assert.strictEqual(detectListSwap(wl, partial), false, 'partial 小样本不判（零重叠但<5条）');
  assert.strictEqual(detectListSwap({ ...wl, baselined: false }, itemsOf(['n1'])), false, '未建基线不判');
});

test('全量 diff：手动排序/中间插入不漏，移出走 removed 不走 gone', () => {
  const sub = { kind: 'youtube-playlist', subtype: 'playlist', listSemantics: 'collection',
    known: ['a', 'b', 'c'], doneIds: ['a', 'b', 'c'], removedEvents: [], removedSeen: {} };
  const r = judgeCollection(sub, itemsOf(['c', 'NEW', 'a']), NOW);
  assert.deepStrictEqual(r.fresh.map(i => i.id), ['NEW']);
  assert.deepStrictEqual(r.removed, [], 'b 第 1 轮缺席只疑似');
  const r2 = judgeCollection({ ...sub, removedSeen: r.rs }, itemsOf(['c', 'NEW', 'a']), NOW + 3600e3);
  assert.deepStrictEqual(r2.removed, ['b']);
});

test('itemUrl：播放列表条目拼 watch 链接', () => {
  assert.strictEqual(itemUrl({ kind: 'youtube-playlist' }, { id: 'dQw4w9WgXcQ' }),
    'https://www.youtube.com/watch?v=dQw4w9WgXcQ');
});

console.log(`== YouTube 播放列表 evals：${passed} PASS / ${fail} FAIL ==`);
if (fail) process.exit(1);
