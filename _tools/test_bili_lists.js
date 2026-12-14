// B站收藏夹深化+稍后再看 evals（2026-12-14 大项目批次③，纯 Node 零依赖）
// 覆盖：watchlater 链接认领/归一、失效条目不入队不判移出、fav_time 保留、
//       cookie uid owner 绑定解析、稍后再看移除只记账（judge 层）、只读铁律（无写接口字符串）
// 真机待验：yt-dlp BilibiliWatchlater/BilibiliFavoritesList flat 输出形态、失效占位呈现、fav_time 字段
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const subs = require('../app/lib/subs.js');
const { classify, judgeCollection, parseYtDlpPlaylist, parseBiliCookieUid, listSemanticsOf, itemUrl } = subs;

let passed = 0, fail = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { console.error('  FAIL ' + name); console.error('    ' + (e && e.message)); process.exitCode = 1; fail++; }
}
const NOW = 1700000000000;

console.log('== B站清单 evals ==');

test('稍后再看链接认 bili-watchlater 并归一（两种形态）', () => {
  for (const u of ['https://www.bilibili.com/watchlater', 'https://www.bilibili.com/watchlater/#/list',
    'https://www.bilibili.com/list/watchlater', 'www.bilibili.com/watchlater?spm_id_from=333']) {
    const c = classify(u);
    assert.strictEqual(c && c.kind, 'bili-watchlater', u);
    assert.strictEqual(c.url, 'https://www.bilibili.com/watchlater');
  }
  assert.strictEqual(listSemanticsOf({ kind: 'bili-watchlater' }), 'collection');
  // 单视频不误认
  assert.strictEqual(classify('https://www.bilibili.com/video/BV1xx411c7mD'), null);
});

test('失效条目：占位识别 + 不入队 + 不判移出 + invalid 显形', () => {
  const items = parseYtDlpPlaylist({ playlist_count: 3, entries: [
    { id: 'BV1', title: '正常视频' },
    { id: 'BV2', title: '已失效视频' },
    { id: 'BV3', title: '某视频', availability: 'private' },
  ] }, 0);
  assert.strictEqual(items[0].unavailable, undefined);
  assert.strictEqual(items[1].unavailable, true);
  assert.strictEqual(items[2].unavailable, true);
  const sub = { kind: 'bili-favorites', listSemantics: 'collection', known: ['BV2'], doneIds: [], removedEvents: [], removedSeen: {} };
  const r = judgeCollection(sub, items, NOW);
  assert.deepStrictEqual(r.fresh.map(i => i.id), ['BV1'], '失效条目不入队');
  assert.deepStrictEqual(r.invalid.sort(), ['BV2', 'BV3']);
  assert.deepStrictEqual(r.removed, [], '失效占位仍在清单里，不判移出');
});

test('fav_time 若可得保留，拿不到不编造', () => {
  const items = parseYtDlpPlaylist({ entries: [
    { id: 'BV1', title: 'a', fav_time: 1699000000 },
    { id: 'BV2', title: 'b', timestamp: 1698000000 },
    { id: 'BV3', title: 'c' },
  ] }, 0);
  assert.strictEqual(items[0].favTime, 1699000000);
  assert.strictEqual(items[1].favTime, 1698000000);
  assert.strictEqual(items[2].favTime, undefined);
});

test('owner 绑定：cookies.txt DedeUserID 解析（稍后再看绑 uid）', () => {
  const txt = [
    '# Netscape HTTP Cookie File',
    '.bilibili.com\tTRUE\t/\tFALSE\t1893456000\tSESSDATA\tabc',
    '#HttpOnly_.bilibili.com\tTRUE\t/\tFALSE\t1893456000\tDedeUserID\t12345678',
    '.youtube.com\tTRUE\t/\tTRUE\t1893456000\tDedeUserID\t999',
  ].join('\n');
  assert.strictEqual(parseBiliCookieUid(txt), '12345678');
  assert.strictEqual(parseBiliCookieUid(''), null);
  assert.strictEqual(parseBiliCookieUid('.bilibili.com\tTRUE\t/\tFALSE\t0\tSESSDATA\tx'), null);
});

test('稍后再看条目 URL 与收藏夹同构', () => {
  const sub = { kind: 'bili-watchlater' };
  assert.strictEqual(itemUrl(sub, { id: 'BV1xx' }), 'https://www.bilibili.com/video/BV1xx');
  assert.strictEqual(itemUrl(sub, { id: 'BV1', url: 'https://www.bilibili.com/video/BV1?p=2' }), 'https://www.bilibili.com/video/BV1?p=2');
});

test('只读铁律：subs.js 无 B站写接口调用', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'lib', 'subs.js'), 'utf-8');
  for (const bad of ['toview/add', 'toview/del', 'toview/clear', 'fav/resource/deal', 'fav/folder/add', 'fav/folder/del'])
    assert.ok(!src.includes(bad), '不得出现写接口 ' + bad);
});

console.log(`== B站清单 evals：${passed} PASS / ${fail} FAIL ==`);
if (fail) process.exit(1);
