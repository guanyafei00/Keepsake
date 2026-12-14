#!/usr/bin/env node
// 2026-12-14 bug-hunt 后端域回归 evals（subs/backup/danmaku/medialib）。
// 覆盖 P0#3/#4、P1 后端 7、P2 后端 12（partial 触发弹幕/媒体库在
// queue.js 跨域，见报告）、P3 本域条目。离线确定性：拉取走注入点。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const subs = require('../app/lib/subs.js');
const backup = require('../app/lib/backup.js');
const danmaku = require('../app/lib/danmaku.js');
const medialib = require('../app/lib/medialib.js');

let passed = 0, failed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { failed++; process.exitCode = 1; console.error('  FAIL ' + name + '\n    ' + (e && e.message)); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-bughunt-'));
const subsFile = path.join(tmp, 'subs.json');
const cookieFile = path.join(tmp, 'cookies.txt');
function configureWith(list, cookieText) {
  fs.writeFileSync(subsFile, JSON.stringify(list));
  if (cookieText != null) fs.writeFileSync(cookieFile, cookieText);
  subs.setCookieBrowser('');
  subs.setCollectionFetcher(null); subs.setGdlFetcher(null);
  subs.setXhsFetcher(null);
  subs.configure({ binDir: tmp, cookiePath: cookieFile, file: subsFile, enginesDir: tmp });
}
const itemsOf = ids => ids.map(id => ({ id, type: 'video', text: id }));

(async () => {
console.log('== bug-hunt 后端域 evals ==');

await test('P0#3 classify 锚定 host：冒认/内网 URL 拒绝，canonical 重构', () => {
  assert.strictEqual(subs.classify('https://evil.com/space.bilibili.com/123/lists/9'), null);
  assert.strictEqual(subs.classify('http://127.0.0.1:8080/pixiv.net/users/123/bookmarks'), null);
  assert.strictEqual(subs.classify('https://space.bilibili.com.evil.com/123/lists/9'), null);
  assert.strictEqual(subs.classify('https://evil.com/x.com/frank'), null);
  const c = subs.classify('https://user:pass@www.pixiv.net/users/123?token=abc#frag');
  assert.strictEqual(c.url, 'https://www.pixiv.net/users/123', '凭据/token/fragment 剥除');
  const col = subs.classify('http://space.bilibili.com/123/lists/9?spm=1');
  assert.strictEqual(col.url, 'https://space.bilibili.com/123/lists/9');
});

await test('P1 无 fid 收藏夹不误判 UP 主 + add 明确拒绝', () => {
  const c = subs.classify('https://space.bilibili.com/123/favlist');
  assert.strictEqual(c.kind, 'bili-favorites'); assert.strictEqual(c.needFid, true);
  configureWith([]);
  const r = subs.add('https://space.bilibili.com/123/favlist');
  assert.strictEqual(r.ok, false); assert.ok(/fid/.test(r.reason));
  assert.strictEqual(subs.list().length, 0);
});

await test('P3 classify 形态误认：Pinterest/IG/Reddit', () => {
  assert.strictEqual(subs.classify('https://www.pinterest.com/alice/boards/').gdlForm, null, 'boards 是用户 tab 不是画板');
  assert.strictEqual(subs.classify('https://www.pinterest.co.uk/alice/').kind, 'gdl', '地区域用户页可认');
  assert.strictEqual(subs.classify('https://www.pinterest.com/alice/my-board/').gdlForm, 'pinterest-board');
  assert.strictEqual(subs.classify('https://www.instagram.com/explore/'), null);
  assert.strictEqual(subs.classify('https://www.instagram.com/reels/'), null);
  assert.strictEqual(subs.classify('https://www.reddit.com/r/foo/comments/abc/title/'), null, '单帖不是订阅');
  assert.strictEqual(subs.classify('https://www.reddit.com/r/foo/').kind, 'gdl');
  assert.strictEqual(subs.classify('https://www.reddit.com/user/foo/submitted').kind, 'gdl');
});

await test('P0#4 partial 首检不吞新条目：锚点推进+完整轮补中间篇', async () => {
  configureWith([{ id: 'x1', kind: 'xhs-user', url: 'https://www.xiaohongshu.com/user/profile/u1',
    name: 'x', known: [], checked: 0, baselined: false, intervalMin: 30 }]);
  const rounds = [
    { items: itemsOf(['a', 'b']), partial: true },
    { items: itemsOf(['new1', 'a', 'b']), partial: true },
    { items: itemsOf(['new2', 'new1', 'a', 'b', 'old']), partial: false },
  ];
  let i = 0;
  subs.setXhsFetcher(async () => rounds[i++]);
  const seen = [];
  const onNew = (s, it) => { seen.push(it.id); return true; };
  await subs.checkSub(subs.get('x1'), onNew);
  assert.deepStrictEqual(seen, [], '首轮 partial 只记锚点不下存量');
  await subs.checkSub(subs.get('x1'), onNew);
  assert.deepStrictEqual(seen, ['new1'], '后续 partial 轮新条目入队不被吞');
  await subs.checkSub(subs.get('x1'), onNew);
  assert.deepStrictEqual(seen, ['new1', 'new2'], '完整轮补锚点前中间篇，锚点后历史不下');
  assert.strictEqual(subs.get('x1').baselined, true);
});

await test('P1 readded 落账时序：入队失败不落账、下轮重试成功才落', async () => {
  configureWith([{ id: 'p1', kind: 'youtube-playlist', subtype: 'playlist', listId: 'PLx123',
    url: 'https://www.youtube.com/playlist?list=PLx123', name: 'pl', known: ['a', 'b'],
    doneIds: [], checked: 3, baselined: true, intervalMin: 60, listSemantics: 'collection',
    removedEvents: [{ id: 'a', at: 1000, type: 'removed' }] }]);
  subs.setCollectionFetcher(async () => itemsOf(['a', 'b']));
  let r = await subs.checkSub(subs.get('p1'), () => false);
  let ev = subs.get('p1').removedEvents;
  assert.strictEqual(ev[ev.length - 1].type, 'removed', '入队被拒时不写 readded');
  r = await subs.checkSub(subs.get('p1'), () => true);
  ev = subs.get('p1').removedEvents;
  assert.strictEqual(ev[ev.length - 1].type, 'readded', '入队成功后才落 readded');
  assert.strictEqual(r.enqueued, 1);
});

await test('P1 WL/LL 换号：同条数零重叠/近零重叠/partial 都暂停', async () => {
  const mk = known => ({ kind: 'youtube-playlist', subtype: 'watchlater', baselined: true, known });
  assert.strictEqual(subs.detectListSwap(mk(['1','2','3','4','5','6']), itemsOf(['a','b','c','d','e','f'])), true, '同条数换号');
  const known20 = Array.from({ length: 20 }, (_, i) => 'k' + i);
  assert.strictEqual(subs.detectListSwap(mk(known20), itemsOf(['k0', ...Array.from({ length: 19 }, (_, i) => 'n' + i)])), true, '留1条重叠绕不过');
  assert.strictEqual(subs.detectListSwap(mk(known20), itemsOf(known20.slice(0, 10))), false, '正常延续不误判');
  configureWith([{ id: 'wl', kind: 'youtube-playlist', subtype: 'watchlater', listId: 'WL',
    url: 'https://www.youtube.com/playlist?list=WL', name: 'wl', known: ['1','2','3','4','5','6'],
    checked: 3, baselined: true, intervalMin: 60, listSemantics: 'collection' }]);
  const partialItems = itemsOf(['a','b','c','d','e','f']); partialItems.partial = true;
  subs.setCollectionFetcher(async () => partialItems);
  let enq = 0;
  const r = await subs.checkSub(subs.get('wl'), () => { enq++; return true; });
  assert.strictEqual(r.swapSuspect, true); assert.strictEqual(enq, 0, 'partial 换号清单不入队');
});

await test('P1 backfill 过 owner/swap 闸', async () => {
  configureWith([{ id: 'fv', kind: 'bili-favorites', uid: '111', fid: '9',
    url: 'https://space.bilibili.com/111/favlist?fid=9', name: 'fv', known: ['a'],
    checked: 3, baselined: true, intervalMin: 60, listSemantics: 'collection', ownerId: '111' }]);
  const it = itemsOf(['a', 'b']); it.ownerId = '222';
  subs.setCollectionFetcher(async () => it);
  await assert.rejects(() => subs.backfill('fv', () => {}), /不一致.*回溯|回溯.*暂停/);
  configureWith([{ id: 'wl2', kind: 'youtube-playlist', subtype: 'liked', listId: 'LL',
    url: 'https://www.youtube.com/playlist?list=LL', name: 'll', known: ['1','2','3','4','5','6'],
    checked: 3, baselined: true, intervalMin: 60, listSemantics: 'collection' }]);
  subs.setCollectionFetcher(async () => itemsOf(['a','b','c','d','e','f']));
  await assert.rejects(() => subs.backfill('wl2', () => {}), /换号|接受新清单/);
});

await test('P1 迁移包不丢 removedEvents/ownerId/manual间隔/autoAudio', async () => {
  const sub = { kind: 'x', url: 'https://x.com/i/bookmarks', name: 'X 书签', gdlForm: 'x-bookmarks',
    manualOnly: true, intervalMin: -1, autoAudio: true, known: ['k1'], checked: 2, baselined: true,
    ownerId: '999', listSemantics: 'collection',
    removedEvents: [{ id: 'a', at: 1000, type: 'removed' }], removedSeen: { b: { n: 1, firstMissingAt: 5 } },
    invalidIds: ['z'] };
  const bundle = backup.buildBundle({ settings: {}, subs: [sub], includeSourceIndex: false });
  const rec = bundle.subs[0];
  assert.strictEqual(rec.intervalMin, -1, 'manual 间隔随包');
  assert.strictEqual(rec.autoAudio, true);
  assert.deepStrictEqual(rec.removedEvents, sub.removedEvents);
  assert.strictEqual(rec.ownerId, '999');
  let captured = null;
  const out = await backup.apply(bundle, { settingsSetter: () => {},
    subsAdd: (url, name, extra, increment) => { captured = { extra, increment }; return { ok: true, sub: { url } }; },
    subsUrls: [] });
  assert.strictEqual(out.subsAdded, 1);
  assert.strictEqual(captured.extra.intervalMin, -1, '导入恢复 manual');
  assert.strictEqual(captured.extra.autoAudio, true);
  assert.deepStrictEqual(captured.increment.removedEvents, sub.removedEvents);
  assert.strictEqual(captured.increment.ownerId, '999');
  assert.deepStrictEqual(captured.increment.invalidIds, ['z']);
});

await test('P1 gdl 收藏窗口扩到 100 并显形边界', async () => {
  const known = Array.from({ length: 100 }, (_, i) => 'f' + i);
  configureWith([{ id: 'g1', kind: 'gdl', gdlForm: 'pixiv-bookmarks',
    url: 'https://www.pixiv.net/users/123/bookmarks', name: '收藏', known,
    checked: 3, baselined: true, intervalMin: 60 }]);
  let asked = 0;
  subs.setGdlFetcher(async (url, max) => { asked = max; return known.map(id => ({ id, type: 'gdl', text: id })); });
  const r = await subs.checkSub(subs.get('g1'), () => true);
  assert.strictEqual(asked, 100);
  assert.ok(/100 条窗口/.test(r.warning || ''), '拉满窗口显形');
});

await test('P1 owner 命名空间未证不误判 + 浏览器模式不读陈旧 cookies.txt', () => {
  const fav = { kind: 'bili-favorites', ownerId: '111' };
  assert.strictEqual(subs.ownerGate(fav, { ownerId: '某UP主昵称' }), 'ok', '昵称不可比不 mismatch');
  assert.strictEqual(subs.ownerGate({ kind: 'bili-favorites', ownerId: null }, { ownerId: '昵称' }), 'ok', '昵称不绑 owner');
  assert.strictEqual(subs.ownerGate(fav, { ownerId: '222' }), 'mismatch');
  assert.strictEqual(subs.ownerGate(fav, { ownerId: '111' }), 'ok');
  const cookie = '.bilibili.com\tTRUE\t/\tTRUE\t1893456000\tDedeUserID\t424242\n';
  configureWith([], cookie);
  let r = subs.add('https://www.bilibili.com/watchlater');
  assert.strictEqual(r.sub.ownerId, '424242', 'cookies.txt 模式绑登录 uid');
  subs.remove(r.sub.id);
  subs.setCookieBrowser('chrome');
  r = subs.add('https://www.bilibili.com/watchlater');
  assert.strictEqual(r.sub.ownerId, null, '浏览器模式不拿陈旧 cookies.txt 绑 owner');
  subs.setCookieBrowser('');
});

await test('P2 最近50取尾端 / favTime 序', () => {
  const coll = { kind: 'youtube-playlist', listSemantics: 'collection' };
  const arr = itemsOf(['old1', 'old2', 'mid', 'new1', 'new2']);
  assert.deepStrictEqual(subs.recentCut(arr, 2, coll).enqueue.map(i => i.id), ['new1', 'new2']);
  const timed = [{ id: 'a', favTime: 300 }, { id: 'b', favTime: 100 }, { id: 'c', favTime: 200 }];
  assert.deepStrictEqual(subs.recentCut(timed, 2, coll).enqueue.map(i => i.id), ['a', 'c']);
  assert.deepStrictEqual(subs.recentCut(arr, 2, { kind: 'youtube' }).enqueue.map(i => i.id), ['old1', 'old2'], '作者订阅最新在前不变');
});

await test('P2 合法清空收敛 + removed 确认时间跨度', () => {
  const NOW = 1700000000000;
  const sub = { kind: 'youtube-playlist', known: ['a', 'b'], doneIds: [], removedEvents: [], removedSeen: {} };
  let r = subs.judgeCollection(sub, [], NOW);
  assert.strictEqual(r.blocked, true, '首轮空冻结');
  r = subs.judgeCollection({ ...sub, emptyStreak: r.emptyStreak, firstEmptyAt: r.firstEmptyAt }, [], NOW + 3600e3);
  assert.strictEqual(r.blocked, true);
  r = subs.judgeCollection({ ...sub, emptyStreak: r.emptyStreak, firstEmptyAt: r.firstEmptyAt }, [], NOW + 2 * 3600e3);
  assert.deepStrictEqual(r.removed.sort(), ['a', 'b'], '3轮跨2h真清空落账');
  // removed 跨度：手动连查两轮不确认
  let j = subs.judgeCollection(sub, itemsOf(['x']), NOW);
  j = subs.judgeCollection({ ...sub, removedSeen: j.rs }, itemsOf(['x']), NOW + 60e3);
  assert.deepStrictEqual(j.removed, [], '1分钟后第二轮不确认');
  j = subs.judgeCollection({ ...sub, removedSeen: j.rs }, itemsOf(['x']), NOW + 31 * 60e3);
  assert.deepStrictEqual(j.removed.sort(), ['a', 'b'], '跨30分钟确认');
});

await test('P2 unavailable 误伤收紧 + invalidIds 透出', async () => {
  const norm = subs.normalizeYtDlpItems([
    { id: '1', title: 'Deleted video' },
    { id: '2', title: '[Deleted video]' },
    { id: '3', title: 'age gated', availability: 'needs_auth' },
    { id: '4', title: 'x', availability: 'private' },
  ]);
  assert.deepStrictEqual(norm.map(i => !!i.unavailable), [false, true, false, true]);
  configureWith([{ id: 'p2', kind: 'youtube-playlist', subtype: 'playlist', listId: 'PLy123',
    url: 'https://www.youtube.com/playlist?list=PLy123', name: 'pl', known: ['a'],
    checked: 3, baselined: true, intervalMin: 60, listSemantics: 'collection' }]);
  subs.setCollectionFetcher(async () => [{ id: 'a', type: 'video', text: 'a' },
    { id: 'bad', type: 'video', text: '[Deleted video]', unavailable: true }]);
  const r = await subs.checkSub(subs.get('p2'), () => true);
  assert.strictEqual(r.invalidCount, 1);
  assert.deepStrictEqual(r.invalidIds, ['bad']);
  assert.ok(/失效/.test(r.warning || ''));
  assert.strictEqual(subs.list()[0].invalidCount, 1, 'list 透出 invalidCount');
});

await test('P2 首选 total 低估不绕确认', () => {
  assert.strictEqual(subs.collectionFirstPlan(480, { totalCount: 900 }).options[0].needsConfirm, true);
  assert.strictEqual(subs.collectionFirstPlan(480).options[0].needsConfirm, false);
});

await test('P2 acceptSwap 清残留派生状态', () => {
  configureWith([{ id: 'wl3', kind: 'youtube-playlist', subtype: 'watchlater', listId: 'WL',
    url: 'https://www.youtube.com/playlist?list=WL', name: 'wl', known: ['a'], doneIds: ['d1'],
    checked: 5, baselined: true, intervalMin: 60, listSemantics: 'collection',
    swapSuspect: { at: 1 }, removedEvents: [{ id: 'a', at: 1, type: 'removed' }],
    lastSeen: ['a'], goneSeen: { a: { n: 1 } }, invalidIds: ['z'], gapPending: true, ownerId: 'UCx' }]);
  const r = subs.update('wl3', { acceptSwap: true });
  assert.strictEqual(r.ok, true);
  const s = subs.get('wl3');
  assert.deepStrictEqual(s.removedEvents, []); assert.deepStrictEqual(s.lastSeen, []);
  assert.deepStrictEqual(s.invalidIds, []); assert.ok(!s.gapPending && !s.swapSuspect);
  assert.deepStrictEqual(s.doneIds, ['d1'], 'doneIds 保留');
});

await test('P2 removedEvents 截断压实不丢最新事件', () => {
  const ev = [{ id: 'keep', at: 1, type: 'removed' }];
  for (let i = 0; i < 6000; i++) ev.push({ id: 'x' + (i % 100), at: i + 2, type: 'removed' });
  const { events, dropped } = subs.compactLedger(ev, 5000);
  assert.ok(events.length <= 5000 && dropped > 0);
  assert.ok(events.some(e => e.id === 'keep'), '最旧但为该 id 最新事件必留');
  assert.strictEqual(subs.deriveRemovedState({ removedEvents: events }).includes('keep'), true);
});

await test('P2 存量订阅形态迁移 + 冒认 url 暂停', () => {
  configureWith([
    { id: 'old1', kind: 'bilibili', url: 'https://space.bilibili.com/111/favlist?fid=9',
      name: '旧收藏夹', known: ['d1'], checked: 5, baselined: true, intervalMin: 0 },
    { id: 'old2', kind: 'x', url: 'https://x.com/i/bookmarks', name: '书签',
      known: [], checked: 0, baselined: false, intervalMin: 10 },
    { id: 'evil', kind: 'bili-collection', url: 'https://evil.com/space.bilibili.com/1/lists/2',
      name: 'evil', known: [], checked: 0, baselined: false, intervalMin: 60 },
  ]);
  const o1 = subs.get('old1');
  assert.strictEqual(o1.kind, 'bili-favorites', '误判 kind 纠正');
  assert.strictEqual(o1.fid, '9'); assert.strictEqual(o1.listSemantics, 'collection');
  assert.strictEqual(o1.baselined, false, '纠正后重置基线防洪水');
  const o2 = subs.get('old2');
  assert.strictEqual(o2.manualOnly, true); assert.strictEqual(o2.intervalMin, -1, '风险门控落地');
  const ev = subs.get('evil');
  assert.strictEqual(ev.invalidUrl, true); assert.strictEqual(ev.userPaused, true);
});

await test('P2 sidecar 原子写+一处失败不断批+封面魔数后缀', () => {
  const dir = fs.mkdtempSync(path.join(tmp, 'ml-'));
  const video = path.join(dir, '标题 [BV1].mp4'); fs.writeFileSync(video, 'v');
  const cover = path.join(dir, 'cover.jpg');
  fs.writeFileSync(cover, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]));   // png 字节装 .jpg 名
  const r = medialib.writeSidecars({ videoPath: video, meta: { title: 't' }, coverPath: cover });
  assert.strictEqual(r.errors.length, 0);
  // 一处失败不断批：封面是目录（复制必失败）时 nfo 照常写、失败进 errors
  const video2 = path.join(dir, '另一条 [BV2].mp4'); fs.writeFileSync(video2, 'v');
  const badCover = path.join(dir, 'badcover.jpg'); fs.mkdirSync(badCover);
  const r2 = medialib.writeSidecars({ videoPath: video2, meta: { title: 't' }, coverPath: badCover });
  assert.ok(r2.written.some(p => p.endsWith('.nfo')), 'poster 失败不挡 nfo');
  assert.strictEqual(r2.errors.length, 2, 'poster/fanart 失败逐项进 errors');
  assert.ok(r.written.some(p => p.endsWith('-poster.png')), 'poster 按魔数 .png 且照常写');
  assert.ok(r.written.some(p => p.endsWith('-fanart.png')));
  assert.ok(!fs.readdirSync(dir).some(f => f.includes('.tmp-')), '临时文件清理干净');
});

await test('P2 danmaku 总超时预算 + httpGet 绝对超时', async () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app/lib/danmaku.js'), 'utf-8');
  assert.ok(/totalTimeoutMs/.test(src) && /deadline/.test(src) && /absTimer/.test(src));
  const t0 = Date.now();
  const r = await danmaku.httpGet('https://127.0.0.1:9/x', null, 800);
  assert.strictEqual(r, null);
  assert.ok(Date.now() - t0 < 5000, '不无限挂');
});

await test('P2 checkSub 落盘失败显形', async () => {
  configureWith([{ id: 'x2', kind: 'xhs-user', url: 'https://www.xiaohongshu.com/user/profile/u2',
    name: 'x', known: ['a'], checked: 3, baselined: true, intervalMin: 30 }]);
  subs.setXhsFetcher(async () => ({ items: itemsOf(['a']) }));
  fs.rmSync(subsFile); fs.mkdirSync(subsFile);   // 目标变目录 → atomicWrite 必失败
  try {
    const r = await subs.checkSub(subs.get('x2'), () => true);
    assert.strictEqual(r.saveOk, false);
    assert.ok(/保存失败/.test(r.warning || ''));
  } finally { fs.rmSync(subsFile, { recursive: true, force: true }); }
});

await test('P3 danmaku 黑字/cid下标/轨道追尾/pageOf/cookie重复', () => {
  const black = danmaku.buildAss([{ time: 0, mode: 1, color: 0, text: '黑字' }]);
  assert.ok(black.ass.includes('\\c&H000000&'), '纯黑显式标签不变白');
  const view = JSON.stringify({ data: { pages: [{ page: 2, cid: 222 }, { page: 1, cid: 111 }] } });
  assert.strictEqual(danmaku.cidFromView(view, 1), 111, '按 page 字段不按下标');
  assert.strictEqual(danmaku.cidFromView(view, 3), null, '无此P不钳制冒认');
  assert.strictEqual(danmaku.pageOf('标题_p2_讲解.mp4'), null);
  assert.strictEqual(danmaku.pageOf('标题 [BV1xx411c7mD_p3].mp4'), 3);
  assert.strictEqual(danmaku.pageOf('https://www.youtube.com/watch?v=x&p=2'), null);
  const h = danmaku.biliCookieHeader([
    '.bilibili.com\tTRUE\t/\tTRUE\t1893456000\tSESSDATA\told',
    '.bilibili.com\tTRUE\t/\tTRUE\t1893456000\tSESSDATA\tnew',
  ].join('\n'));
  assert.strictEqual(h, 'SESSDATA=new', '同名 cookie 只留最新');
  // 追尾：1 轨，前条短、后条长且间隔只够尾巴入屏 → 后条会追上，应丢弃
  const chase = danmaku.buildAss([
    { time: 0, mode: 1, color: 0xffffff, text: '短' },
    { time: 0.6, mode: 1, color: 0xffffff, text: '这是一条非常非常长的弹幕文本用来追尾前面的短弹幕啊啊啊啊啊' },
  ], { scrollArea: 0.05 });
  assert.strictEqual(chase.count, 1, '长弹幕追尾被轨道闸挡下');
  assert.strictEqual(chase.dropped, 1);
});

await test('P3 medialib XML非法/ISO假日期/来源URL清洗', () => {
  assert.strictEqual(medialib.xmlEscape('a\ufffeb\uffffc\ud800d'), 'abcd');
  assert.strictEqual(medialib.premieredOf('2025-02-30'), null);
  assert.strictEqual(medialib.premieredOf('2025-13-01'), null);
  assert.strictEqual(medialib.premieredOf('2025-02-28'), '2025-02-28');
  const nfo = medialib.buildNfo({ title: 't', sourceUrl: 'https://user:pass@x.com/v?xsec_token=abc&id=1' });
  assert.ok(nfo.includes('https://x.com/v?id=1') && !nfo.includes('xsec_token') && !nfo.includes('pass'));
  assert.ok(!medialib.buildNfo({ title: 't', sourceUrl: 'javascript:alert(1)' }).includes('<source>'));
});

await test('P3 intervalMin 非法显形拒绝', () => {
  configureWith([{ id: 'g2', kind: 'gdl', gdlForm: 'instagram-saved', manualOnly: true,
    url: 'https://www.instagram.com/eve/saved', name: 'ig', known: [], checked: 0,
    baselined: false, intervalMin: -1 }]);
  const r = subs.update('g2', { intervalMin: 10 });
  assert.strictEqual(r.ok, false); assert.ok(/间隔/.test(r.reason));
  assert.strictEqual(subs.get('g2').intervalMin, -1);
  assert.strictEqual(subs.update('g2', { intervalMin: 60 }).ok, true);
});

await test('P3 stdout 上限守卫 + 映射表 goneAt 钳制', () => {
  const src = fs.readFileSync(path.join(__dirname, '..', 'app/lib/subs.js'), 'utf-8');
  assert.ok(/128 \* 1024 \* 1024/.test(src) && /32 \* 1024 \* 1024/.test(src), '引擎 stdout 有上限');
  const s = { goneEvents: [], goneAt: {}, goneCountFloor: 0 };
  for (let i = 0; i < 6000; i++) s.goneAt['id' + i] = i + 1;
  subs.deriveGoneState(s);
  assert.ok(Object.keys(s.goneAt).length <= 5000);
});

console.log(`----\nbackend evals: ${passed}/${passed + failed} 通过`);
fs.rmSync(tmp, { recursive: true, force: true });
})().catch(e => { console.error(e); process.exit(1); });
