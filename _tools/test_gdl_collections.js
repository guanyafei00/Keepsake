// gallery-dl 收藏形态放行 evals（2026-12-14 大项目批次⑤，纯 Node 零依赖）
// 覆盖：Pixiv 收藏/Pinterest 画板/DeviantArt/Flickr/Tumblr mid 风险放行+命名+60 分钟默认；
//       Instagram 已保存/X 书签·喜欢·列表风险门控默认仅手动、间隔只许手动/60；
//       单帖/用户页不误判。引擎 simulate 输出形态不验（待真机，见调研 §8.5）。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const subs = require('../app/lib/subs.js');
const { classify } = subs;

let passed = 0, fail = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { console.error('  FAIL ' + name); console.error('    ' + (e && e.message)); process.exitCode = 1; fail++; }
}

console.log('== gallery-dl 放行 evals ==');

test('mid 风险收藏形态逐个放行+命名', () => {
  const cases = [
    ['https://www.pixiv.net/users/12345/bookmarks/artworks', 'pixiv-bookmarks', 'Pixiv 收藏 · 12345'],
    ['https://www.pixiv.net/users/12345/bookmarks/artworks?restrict=private', 'pixiv-bookmarks', 'Pixiv 收藏 · 12345'],
    ['https://www.pinterest.com/alice/my-board/', 'pinterest-board', 'Pinterest 画板 · my-board'],
    ['https://www.pinterest.co.uk/alice/my-board/section-1/', 'pinterest-board', 'Pinterest 画板 · my-board'],
    ['https://www.deviantart.com/bob/favourites/', 'deviantart-favourites', 'DeviantArt 收藏 · bob'],
    ['https://www.deviantart.com/bob/favourites/98765/some-folder', 'deviantart-favourites', 'DeviantArt 收藏 · bob'],
    ['https://www.deviantart.com/bob/collections', 'deviantart-favourites', 'DeviantArt 收藏 · bob'],
    ['https://www.flickr.com/photos/carol/favorites', 'flickr-favorites', 'Flickr 收藏 · carol'],
    ['https://www.flickr.com/photos/carol/albums/721777', 'flickr-album', 'Flickr 相册 · carol'],
    ['https://www.tumblr.com/liked/by/dave', 'tumblr-likes', 'Tumblr 喜欢 · dave'],
  ];
  for (const [url, form, name] of cases) {
    const c = classify(url);
    assert.ok(c && c.kind === 'gdl', url);
    assert.strictEqual(c.gdlForm, form, url);
    assert.strictEqual(c.nameHint, name, url);
    assert.strictEqual(c.manualOnly, false, url);
  }
});

test('高风险门控：IG 已保存/X 书签·喜欢·列表 manualOnly', () => {
  const ig = classify('https://www.instagram.com/eve/saved/');
  assert.strictEqual(ig.gdlForm, 'instagram-saved'); assert.strictEqual(ig.manualOnly, true);
  assert.strictEqual(ig.nameHint, 'Instagram 已保存 · eve');
  assert.strictEqual(classify('https://www.instagram.com/eve/saved/my-collection/').gdlForm, 'instagram-saved');
  const xb = classify('https://x.com/i/bookmarks');
  assert.strictEqual(xb.kind, 'x'); assert.strictEqual(xb.gdlForm, 'x-bookmarks'); assert.strictEqual(xb.manualOnly, true);
  assert.strictEqual(classify('https://x.com/frank/likes').gdlForm, 'x-likes');
  assert.strictEqual(classify('https://x.com/i/lists/123456').gdlForm, 'x-list');
});

test('不误判：单帖拒绝、用户页仍是用户页', () => {
  assert.strictEqual(classify('https://www.pinterest.com/pin/12345/'), null);
  assert.strictEqual(classify('https://www.instagram.com/p/ABC123/'), null);
  assert.strictEqual(classify('https://x.com/frank/status/123456'), null);
  assert.strictEqual(classify('https://www.pinterest.com/alice/').gdlForm, null);
  assert.strictEqual(classify('https://www.instagram.com/eve/').gdlForm, null);
  assert.strictEqual(classify('https://x.com/frank').kind, 'x');
  assert.strictEqual(classify('https://x.com/frank').gdlForm, undefined);
});

test('添加待遇：mid 收藏 60 分钟默认+形态命名；门控清单仅手动+警告+间隔闸', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-gdl-'));
  subs.configure({ binDir: dir, cookiePath: path.join(dir, 'cookies.txt'), file: path.join(dir, 'subs.json') });
  const a = subs.add('https://www.pinterest.com/alice/my-board/');
  assert.strictEqual(a.ok, true); assert.strictEqual(a.sub.name, 'Pinterest 画板 · my-board');
  assert.strictEqual(a.sub.intervalMin, 60); assert.strictEqual(a.sub.gdlForm, 'pinterest-board');
  const b = subs.add('https://x.com/i/bookmarks');
  assert.strictEqual(b.ok, true); assert.strictEqual(b.sub.name, 'X 书签');
  assert.strictEqual(b.sub.intervalMin, -1, '默认仅手动');
  assert.ok(/仅手动同步/.test(b.warning || ''), '添加时明示门控');
  // 间隔闸：门控清单拒绝 10/30，只许手动/60
  assert.strictEqual(subs.update(b.sub.id, { intervalMin: 10 }).sub.intervalMin, -1);
  assert.strictEqual(subs.update(b.sub.id, { intervalMin: 30 }).sub.intervalMin, -1);
  assert.strictEqual(subs.update(b.sub.id, { intervalMin: 60 }).sub.intervalMin, 60);
  assert.strictEqual(subs.update(b.sub.id, { intervalMin: -1 }).sub.intervalMin, -1);
  // mid 收藏可调 30/60/手动
  assert.strictEqual(subs.update(a.sub.id, { intervalMin: 30 }).sub.intervalMin, 30);
  fs.rmSync(dir, { recursive: true, force: true });
});

console.log(`== gallery-dl 放行 evals：${passed} PASS / ${fail} FAIL ==`);
if (fail) process.exit(1);
