// 任务C收尾：真机待验中本地可验部分的录制样本 evals（2026-12-14，纯 Node 离线）
// 样本按各引擎真实输出形态构造（字段名/行格式照 yt-dlp flat-playlist、
// gallery-dl --simulate、yt-dlp/gallery-dl stdout、B站 list.so XML、
// yt-dlp info-json 的公开形态），不联网、不带登录态：
//   提取器：B站收藏夹/稍后再看/失效占位、YouTube PL/WL、gallery-dl simulate、
//           yt-dlp 封面/速度进度行、弹幕 XML、info-json
//   封面落地/对账、QuickLook 逻辑（空格/缩略图/上下/多选）、
//   受控浮条（双钮/closed shadow/域名锁）、Emby nfo/poster 命名
// 本批实证修复：PL 重复条目 fresh 双入队+完整清单被误判 partial、
//   null/idless 占位条目静默丢弃误判移出、[BV.._p2] 分P封面/info 对不上、
//   .info.json 双扩展名对账永不命中、进度 Unknown 残留旧速度/ETA、
//   premieredOf 假日期、弹幕十六进制实体、QuickLook 空格不关闭/无上下键/
//   目标不在候选集时打开第一条冒充。
// 仍需真机：各提取器在用户本机+登录态的实际字段（fav_time/失效占位呈现）、
//   gallery-dl 各站 simulate 文件名形态、浮条真实点击、Emby/Jellyfin 入库、
//   弹幕接口可达性与播放器加载。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const subs = require('../app/lib/subs.js');
const queue = require('../app/lib/queue.js');
const medialib = require('../app/lib/medialib.js');
const danmaku = require('../app/lib/danmaku.js');
const embed = require('../app/lib/embed_browser.js');

let passed = 0, fail = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { console.error('  FAIL ' + name); console.error('    ' + (e && e.message)); process.exitCode = 1; fail++; }
}
const NOW = 1700000000000;
const collSub = (over) => Object.assign({ kind: 'bili-favorites', listSemantics: 'collection',
  known: [], doneIds: [], removedEvents: [], removedSeen: {} }, over || {});

console.log('== 录制样本 evals（任务C） ==');

// ---- B站收藏夹 flat 形态 ----
test('B站收藏夹录制样本：flat entries 解析/失效占位/owner/总数', () => {
  const items = subs.parseYtDlpPlaylist({
    _type: 'playlist', id: '123456789', title: '默认收藏夹', playlist_count: 3,
    uploader: '某UP主', uploader_id: 987654,
    entries: [
      { _type: 'url', ie_key: 'BiliBili', id: 'BV1xx411c7mD', title: '正常视频',
        url: 'https://www.bilibili.com/video/BV1xx411c7mD', duration: 312, view_count: 1000 },
      { _type: 'url', ie_key: 'BiliBili', id: 'BV1yy411c7mE', title: '已失效视频',
        url: 'https://www.bilibili.com/video/BV1yy411c7mE' },
      { _type: 'url', ie_key: 'BiliBili', id: 'BV1zz411c7mF', title: '另一条',
        url: 'https://www.bilibili.com/video/BV1zz411c7mF', fav_time: 1699000000 },
    ],
  }, 0);
  assert.strictEqual(items.length, 3);
  assert.strictEqual(items.totalCount, 3);
  assert.strictEqual(items.ownerId, '987654');
  assert.strictEqual(items.partial, undefined);
  assert.strictEqual(items[1].unavailable, true);
  assert.strictEqual(items[2].favTime, 1699000000);
  const r = subs.judgeCollection(collSub({ known: ['BV1yy411c7mE'] }), items, NOW);
  assert.deepStrictEqual(r.fresh.map(i => i.id), ['BV1xx411c7mD', 'BV1zz411c7mF'], '失效占位不入队');
  assert.deepStrictEqual(r.invalid, ['BV1yy411c7mE']);
  assert.deepStrictEqual(r.removed, [], '失效占位仍可见不判移出');
});

test('B站稍后再看录制样本：截断标 partial 冻结移除、fresh 照常', () => {
  const items = subs.parseYtDlpPlaylist({
    _type: 'playlist', title: '稍后再看', playlist_count: 500,
    entries: [{ _type: 'url', ie_key: 'BiliBili', id: 'BV1aa411c7mA', title: '新加的',
      url: 'https://www.bilibili.com/video/BV1aa411c7mA' }],
  }, 0);
  assert.strictEqual(items.partial, true);
  const r = subs.judgeCollection(collSub({ kind: 'bili-watchlater', known: ['BV1old'], doneIds: ['BV1old'] }), items, NOW);
  assert.strictEqual(r.blocked, true);
  assert.deepStrictEqual(r.removed, []);
  assert.deepStrictEqual(r.fresh.map(i => i.id), ['BV1aa411c7mA']);
});

test('null/idless 占位条目：标 partial 不误判移出（身份不可知的洞）', () => {
  const items = subs.parseYtDlpPlaylist({ playlist_count: 3, entries: [
    { id: 'BV1', title: '正常' }, null, { title: '无 id 无 url 的占位' },
  ] }, 0);
  assert.deepStrictEqual(items.map(i => i.id), ['BV1']);
  assert.strictEqual(items.partial, true);
  const r = subs.judgeCollection(collSub({ known: ['BV1', 'BVgone'], doneIds: ['BV1', 'BVgone'],
    removedSeen: { BVgone: { n: 99, firstMissingAt: NOW - 86400e3 } } }), items, NOW);
  assert.deepStrictEqual(r.removed, [], '占位洞存在时不判移出，哪怕缺席轮数已满');
  // 窗口拉取（maxItems>0）不标 partial：窗口外条目本就不判移出
  const win = subs.parseYtDlpPlaylist({ playlist_count: 3, entries: [null] }, 25);
  assert.strictEqual(win.partial, undefined);
});

// ---- YouTube PL/WL flat 形态 ----
test('YouTube PL 录制样本：Private/Deleted 占位+同视频两次去重不误判 partial', () => {
  const items = subs.parseYtDlpPlaylist({
    _type: 'playlist', id: 'PLabc', title: 'My Playlist', playlist_count: 4,
    channel: 'Some Channel', channel_id: 'UCxxxx',
    entries: [
      { _type: 'url', ie_key: 'Youtube', id: 'dQw4w9WgXcQ', title: 'Never Gonna',
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', duration: 213 },
      { _type: 'url', ie_key: 'Youtube', id: 'priv1234567', title: '[Private video]',
        url: 'https://www.youtube.com/watch?v=priv1234567' },
      { _type: 'url', ie_key: 'Youtube', id: 'del12345678', title: '[Deleted video]',
        url: 'https://www.youtube.com/watch?v=del12345678' },
      { _type: 'url', ie_key: 'Youtube', id: 'dQw4w9WgXcQ', title: 'Never Gonna',
        url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ' },
    ],
  }, 0);
  assert.strictEqual(items.length, 3, '重复条目去重');
  assert.strictEqual(items.partial, undefined, '条数含重复不算截断');
  assert.strictEqual(items.ownerId, 'UCxxxx');
  const r = subs.judgeCollection(collSub({ kind: 'youtube-playlist', subtype: 'playlist' }), items, NOW);
  assert.deepStrictEqual(r.fresh.map(i => i.id), ['dQw4w9WgXcQ'], 'fresh 不双入队');
  assert.deepStrictEqual(r.invalid.sort(), ['del12345678', 'priv1234567']);
  assert.strictEqual(r.blocked, false, '完整清单移除判定不冻结');
});

test('YouTube WL 录制样本：无 owner 时靠条数/重叠，完整清单不冻结', () => {
  const items = subs.parseYtDlpPlaylist({
    _type: 'playlist', id: 'WL', title: 'Watch later', playlist_count: 2,
    entries: [
      { _type: 'url', ie_key: 'Youtube', id: 'aaaaaaaaaaa', title: 'A', url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa' },
      { _type: 'url', ie_key: 'Youtube', id: 'bbbbbbbbbbb', title: 'B', url: 'https://www.youtube.com/watch?v=bbbbbbbbbbb' },
    ],
  }, 0);
  assert.strictEqual(items.ownerId, undefined);
  assert.strictEqual(items.partial, undefined);
  const r = subs.judgeCollection(collSub({ kind: 'youtube-playlist', subtype: 'watchlater',
    known: ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'], doneIds: ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'] }), items, NOW);
  assert.deepStrictEqual(r.removed, [], '第 1 轮缺席只疑似');
  const r2 = subs.judgeCollection(collSub({ kind: 'youtube-playlist', subtype: 'watchlater',
    known: ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'], doneIds: ['aaaaaaaaaaa', 'bbbbbbbbbbb', 'ccccccccccc'],
    removedSeen: r.rs }), items, NOW + 3600e3);
  assert.deepStrictEqual(r2.removed, ['ccccccccccc'], '确认轮数满判移出（不走 gone）');
});

test('重复条目一失效一正常：以正常为准入队', () => {
  const items = subs.parseYtDlpPlaylist({ playlist_count: 2, entries: [
    { id: 'x1', title: '[Private video]' }, { id: 'x1', title: '恢复公开了' },
  ] }, 0);
  assert.strictEqual(items.length, 1);
  assert.strictEqual(items[0].unavailable, undefined);
  assert.strictEqual(items[0].text, '恢复公开了');
});

// ---- gallery-dl simulate 形态 ----
test('gallery-dl simulate 录制样本：CRLF/噪声行/重复文件名/seq 原位', () => {
  const out = '[pixiv][info] Starting\r\n# pixiv/12345_作品名_p0.jpg\r\n' +
    '# pixiv/12345_作品名_p1.jpg\r\n# pixiv/12345_作品名_p0.jpg\r\n# pixiv/67890_另一作.jpg\r\n';
  const items = subs.parseGdlSimulate(out, 0, '');
  assert.deepStrictEqual(items.map(i => [i.id, i.seq]), [
    ['pixiv/12345_作品名_p0.jpg', 1], ['pixiv/12345_作品名_p1.jpg', 2], ['pixiv/67890_另一作.jpg', 4],
  ]);
  assert.strictEqual(items.partial, undefined);
});

test('gallery-dl simulate 失败形态：空+报错抛错、空+非零抛错、有内容非零标 partial', () => {
  assert.throws(() => subs.parseGdlSimulate('', 1, '[pixiv][error] HttpError: 403 Forbidden\n'), /403/);
  assert.throws(() => subs.parseGdlSimulate('', 1, ''), /退出码 1/);
  assert.deepStrictEqual(subs.parseGdlSimulate('', 0, '').length, 0, '真空清单（退出 0 无报错）不抛');
  const partial = subs.parseGdlSimulate('# a/1.jpg\n', 1, '[x][error] boom\n');
  assert.strictEqual(partial.length, 1);
  assert.strictEqual(partial.partial, true);
});

// ---- yt-dlp stdout 录制行：封面/进度/速度 ----
function mkTask(engine) {
  return { engine, status: 'downloading', progress: 0, title: 'https://example.com/v',
    _files: [], _coverFiles: [], _infoFiles: [], fileCount: 0, coverPath: null };
}
test('yt-dlp 录制行：封面落地/info 落地/DASH 分片/Merger/after_move 对账', () => {
  const dq = new queue.DownloadQueue(() => {});
  const it = mkTask('yt-dlp');
  dq.parseOutput(it, [
    '[BiliBili] BV1xx411c7mD: Downloading webpage',
    '[info] Writing video thumbnail to: /dl/.keepsake/covers/BiliBili-BV1xx411c7mD.jpg',
    '[info] Writing video metadata as JSON to: /dl/.keepsake/info/BiliBili-BV1xx411c7mD.info.json',
    '[info] Writing video subtitles to: /dl/bilibili/UP主/标题 [BV1xx411c7mD].zh-Hans.srt',
    '[download] Destination: /dl/bilibili/UP主/标题 [BV1xx411c7mD].f137.mp4',
    '[download] 100% of  50.00MiB in 00:00:10 at 5.00MiB/s',
    '[download] Destination: /dl/bilibili/UP主/标题 [BV1xx411c7mD].f140.m4a',
    '[Merger] Merging formats into "/dl/bilibili/UP主/标题 [BV1xx411c7mD].mp4"',
    '/dl/bilibili/UP主/标题 [BV1xx411c7mD].mp4',
    '',
  ].join('\n'));
  assert.strictEqual(it.coverPath, '/dl/.keepsake/covers/BiliBili-BV1xx411c7mD.jpg');
  assert.deepStrictEqual(it._infoFiles, ['/dl/.keepsake/info/BiliBili-BV1xx411c7mD.info.json']);
  assert.deepStrictEqual(it._files, ['/dl/bilibili/UP主/标题 [BV1xx411c7mD].mp4'],
    '分片临时名/封面/info/字幕不进产出记账');
  assert.strictEqual(it.title, '标题 [BV1xx411c7mD]', 'URL 占位标题回填文件名');
  assert.strictEqual(queue.matchCoverForFile(it._files[0], it._coverFiles), it.coverPath);
  assert.strictEqual(queue.matchInfoForFile(it._files[0], it._infoFiles), it._infoFiles[0],
    '.info.json 双扩展名对账命中');
});

test('yt-dlp 进度行形态：frag/Unknown/完成行速度与 ETA', () => {
  const dq = new queue.DownloadQueue(() => {});
  const it = mkTask('yt-dlp');
  dq.parseOutput(it, '[download]  45.3% of  100.00MiB at    2.34MiB/s ETA 00:23 (frag 3/10)\n');
  assert.strictEqual(it.progress, 45.3); assert.strictEqual(it.speed, '2.34MiB/s'); assert.strictEqual(it.eta, '00:23');
  dq.parseOutput(it, '[download]  46.0% of ~ 100.00MiB at  Unknown B/s ETA Unknown\n');
  assert.strictEqual(it.progress, 46);
  assert.strictEqual(it.speed, null, 'Unknown 清旧速度不冒充实时值');
  assert.strictEqual(it.eta, null, 'Unknown 清旧 ETA');
  dq.parseOutput(it, '[download]  46.5% of  100.00MiB at  512.00KiB/s ETA 01:02:03\n');
  assert.strictEqual(it.speed, '512.00KiB/s'); assert.strictEqual(it.eta, '01:02:03');
  // chunk 截断行：半行不处理，补齐后才生效
  dq.parseOutput(it, '[download]  50.0% of 100MiB at 1.00MiB/s ETA 00:0');
  assert.strictEqual(it.progress, 46.5);
  dq.parseOutput(it, '9\n');
  assert.strictEqual(it.progress, 50); assert.strictEqual(it.eta, '00:09');
  // ERROR 行留痕
  dq.parseOutput(it, 'ERROR: [BiliBili] BV1: Video unavailable\n');
  assert.ok(/Video unavailable/.test(it.error));
});

test('gallery-dl stdout 录制行：# 跳过/新下载/限流等待/ERROR', () => {
  const dq = new queue.DownloadQueue(() => {});
  const it = mkTask('gallery-dl');
  it._knownIds = ['alice/1.jpg', 'alice/2.jpg'];
  dq.parseOutput(it, '# /dl/pinterest/alice/1.jpg\n/dl/pinterest/alice/2.jpg\n' +
    '[pinterest][info] Waiting for 2 minutes (rate limit)\n');
  // 🔴#5 修复后口径：fileCount 只计本次新下载（跳过行不计，防「已完成 N 个文件」虚高）；
  // _producedIds 仍双条都记（对账口径不变）
  assert.strictEqual(it.fileCount, 1);
  assert.deepStrictEqual(it._producedIds.sort(), ['alice/1.jpg', 'alice/2.jpg']);
  assert.ok(/站点限流/.test(it.error));
});

// ---- 封面落地/对账矩阵 ----
test('封面对账矩阵：分P尾缀/负号开头 id/后缀陷阱/Windows 路径', () => {
  const covers = ['/dl/.keepsake/covers/BiliBili-BV1xx411c7mD.jpg',
    '/dl/.keepsake/covers/Youtube--abc1234567.webp'];
  assert.strictEqual(queue.matchCoverForFile('/dl/标题 [BV1xx411c7mD_p2].mp4', covers), covers[0], '分P剥 _p2 对账');
  assert.strictEqual(queue.matchCoverForFile('/dl/t [-abc1234567].mp4', covers), covers[1], 'YT id 负号开头');
  assert.strictEqual(queue.matchCoverForFile('/dl/t [BV1].mp4',
    ['/dl/.keepsake/covers/BiliBili-XBV1.jpg', '/dl/.keepsake/covers/BiliBili-BV12.jpg']), null, '后缀陷阱不冒认');
  assert.strictEqual(queue.matchCoverForFile('C:\\dl\\标题 [BV1xx411c7mD].mp4',
    ['C:\\dl\\.keepsake\\covers\\BiliBili-BV1xx411c7mD.jpg']),
    'C:\\dl\\.keepsake\\covers\\BiliBili-BV1xx411c7mD.jpg');
  assert.strictEqual(queue.matchCoverForFile('/dl/无 id 标题.mp4', covers), null);
  // 落地路径守卫：covers/info 隐藏目录内才认，形似目录不认
  assert.strictEqual(queue.isCoverFilePath('/dl/.keepsake/covers/X-1.jpg'), true);
  assert.strictEqual(queue.isCoverFilePath('C:\\dl\\.keepsake\\covers\\X-1.webp'), true);
  assert.strictEqual(queue.isCoverFilePath('/dl/.keepsake/coversx/X-1.jpg'), false);
  assert.strictEqual(queue.isCoverFilePath('/dl/bilibili/UP/封面.jpg'), false, '归档目录里的图不算原封面落地');
  assert.strictEqual(queue.isInfoFilePath('/dl/.keepsake/info/BiliBili-BV1.info.json'), true);
  assert.strictEqual(queue.isInfoFilePath('/dl/.keepsake/infox/BiliBili-BV1.json'), false);
  // 参数模板：封面/info 都落隐藏目录、按 extractor-id 命名
  assert.ok(queue.coverArgs('/dl').join(' ').includes('.keepsake') &&
    queue.coverArgs('/dl').join(' ').includes('%(extractor_key)s-%(id)s'));
  assert.ok(queue.infoJsonArgs('/dl').includes('--write-info-json'));
});

// ---- 弹幕 XML 录制形态 ----
test('弹幕 XML 录制样本：完整头元素/十六进制实体/模式过滤/池字段', () => {
  const xml = '<?xml version="1.0" encoding="UTF-8"?><i>' +
    '<chatserver>chat.bilibili.com</chatserver><chatid>123456</chatid><mission>0</mission>' +
    '<maxlimit>3000</maxlimit><state>0</state><real_name>0</real_name><source>k-v</source>' +
    '<d p="1.50000,1,25,16777215,1700000000,0,abcd1234,900001">第一条</d>' +
    '<d p="2.00000,1,25,16711680,1700000001,0,abcd1234,900002">&#x4f60;&#x597d;&amp;世界</d>' +
    '<d p="3.00000,7,25,0,1700000002,0,abcd1234,900003">高级弹幕跳过</d>' +
    '<d p="4.00000,9,25,0,1700000003,0,abcd1234,900004">BAS 跳过</d>' +
    '<d p="5.00000,5,18,255,1700000004,1,abcd1234,900005">顶部小字</d></i>';
  const list = danmaku.parseDanmakuXml(xml);
  assert.strictEqual(list.length, 3);
  assert.strictEqual(list[1].text, '你好&世界');
  assert.strictEqual(list[2].mode, 5); assert.strictEqual(list[2].size, 18);
  const { ass, count } = danmaku.buildAss(list);
  assert.strictEqual(count, 3);
  assert.ok(ass.includes('你好&世界'));
});

// ---- info-json 录制形态 + Emby 命名 ----
test('info-json 录制样本（B站/YouTube）→ nfo meta 与 Emby sidecar 命名', () => {
  const biliInfo = {
    id: 'BV1xx411c7mD', title: '某视频 & 标题', description: '简介\n第二行',
    uploader: 'UP主甲', uploader_id: '987654', timestamp: 1735689600,
    upload_date: '20250101', tags: ['科技', '评测'], categories: ['科技'],
    webpage_url: 'https://www.bilibili.com/video/BV1xx411c7mD',
    extractor_key: 'BiliBili', duration: 312,
  };
  const m = medialib.metaFromInfo(biliInfo, { dateAdded: 1735776000000 });
  assert.strictEqual(m.site, 'bilibili'); assert.strictEqual(m.sourceId, 'BV1xx411c7mD');
  const nfo = medialib.buildNfo(m);
  assert.ok(nfo.includes('<title>某视频 &amp; 标题</title>'));
  assert.ok(/<premiered>2025-01-01<\/premiered>/.test(nfo) || /<premiered>2024-12-31<\/premiered>/.test(nfo),
    'timestamp 本地时区归一');
  assert.strictEqual((nfo.match(/<tag>科技<\/tag>/g) || []).length, 1, 'tags+categories 去重');
  const ytInfo = { id: 'dQw4w9WgXcQ', title: 'YT', channel: 'Chan', upload_date: '20091025',
    webpage_url: 'https://www.youtube.com/watch?v=dQw4w9WgXcQ', extractor_key: 'Youtube' };
  const m2 = medialib.metaFromInfo(ytInfo, {});
  assert.strictEqual(m2.uploader, 'Chan');
  assert.ok(medialib.buildNfo(m2).includes('<premiered>2009-10-25</premiered>'));
  // Emby/Jellyfin 同名匹配：nfo 与视频同 stem，poster/fanart 带后缀
  const p = medialib.sidecarPaths('/dl/bilibili/UP主甲/某视频 [BV1xx411c7mD].mp4', '.jpg');
  assert.strictEqual(p.nfo, '/dl/bilibili/UP主甲/某视频 [BV1xx411c7mD].nfo');
  assert.strictEqual(p.poster, '/dl/bilibili/UP主甲/某视频 [BV1xx411c7mD]-poster.jpg');
  assert.strictEqual(p.fanart, '/dl/bilibili/UP主甲/某视频 [BV1xx411c7mD]-fanart.jpg');
  // 假日期不进 nfo
  assert.strictEqual(medialib.premieredOf('20251340'), null);
  assert.strictEqual(medialib.premieredOf('20250230'), null);
  assert.strictEqual(medialib.premieredOf('20240229'), '2024-02-29', '闰日合法');
  assert.strictEqual(medialib.premieredOf('20230229'), null, '非闰年 2-29 非法');
});

// ---- QuickLook 逻辑（vm 抽真实函数跑） ----
test('QuickLook 逻辑：多选优先/组过滤/上下循环/缩略图跳转/目标回退', () => {
  const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf-8') + fs.readFileSync(path.join(__dirname, '../app/ui.js'), 'utf-8') + fs.readFileSync(path.join(__dirname, '../app/ui.css'), 'utf-8');   // S5a
  const start = html.indexOf('let _qpList');
  const end = html.indexOf('function isLibDrawerOpen');
  assert.ok(start > 0 && end > start, '抽取 QuickLook 函数块');
  const F = (p, kind, g) => ({ f: { path: p, name: p.split('/').pop(), kind }, g: { key: g } });
  const all = [F('/a/1.jpg', 'image', 'g1'), F('/a/2.mp4', 'video', 'g1'),
    F('/a/3.txt', 'text', 'g1'), F('/b/4.mp3', 'audio', 'g2'), F('/b/5.png', 'image', 'g2')];
  const ov = { style: {}, innerHTML: '', focus() {}, querySelector: () => null, querySelectorAll: () => [] };
  const ctx = {
    console, _lastLibClick: null, libGroup: null, libSelSet: new Set(),
    libraryItems: () => all, localImgUrl: p => 'file://' + p,
    esc: s => String(s), escAttr: s => String(s), escHtmlAttr: s => String(s), ico: () => '',
    $: id => (id === 'quickPreview' ? ov : null),
    document: { createElement: () => ov, body: { appendChild() {} } },
  };
  vm.createContext(ctx);
  vm.runInContext(html.slice(start, end), ctx);
  let renders = 0;
  ctx.renderQuickPreview = () => { renders++; };
  const qp = () => vm.runInContext('({ list: _qpList, idx: _qpIdx })', ctx);   // let 不挂 ctx，经 vm 读真值

  // 多选优先：只预览选中集里的媒体条目，文本条目过滤
  ctx.libSelSet = new Set(['/a/3.txt', '/b/5.png', '/a/1.jpg']);
  ctx.openQuickPreview('/a/1.jpg');
  assert.deepStrictEqual([...qp().list].map(i => i.f.path), ['/a/1.jpg', '/b/5.png']);
  assert.strictEqual(qp().idx, 0);
  // 上下/左右同走 qpNav 循环
  ctx.qpNav(1); assert.strictEqual(qp().idx, 1);
  ctx.qpNav(1); assert.strictEqual(qp().idx, 0, '末尾循环回头');
  ctx.qpNav(-1); assert.strictEqual(qp().idx, 1, '开头向上循环到末尾');
  // 缩略图跳转 + 越界不跳
  ctx.qpJump({ dataset: { qpI: '0' } }); assert.strictEqual(qp().idx, 0);
  ctx.qpJump({ dataset: { qpI: '99' } }); assert.strictEqual(qp().idx, 0);
  ctx.qpJump({ dataset: { qpI: 'x' } }); assert.strictEqual(qp().idx, 0);
  // 组过滤
  ctx.libSelSet = new Set(); ctx.libGroup = 'g2';
  ctx.openQuickPreview('/b/4.mp3');
  assert.deepStrictEqual([...qp().list].map(i => i.f.path), ['/b/4.mp3', '/b/5.png']);
  // 目标不在候选集（别组文件）：退化单文件预览，绝不打开第一条冒充
  ctx.openQuickPreview('/a/2.mp4');
  assert.deepStrictEqual([...qp().list].map(i => i.f.path), ['/a/2.mp4']);
  // 目标非媒体：不开
  ctx.libGroup = null; vm.runInContext('_qpList = []', ctx);
  ctx.openQuickPreview('/a/3.txt');
  assert.strictEqual(qp().list.length, 0);
  assert.ok(renders > 0);
  // 空格开关/上下键接线（键盘 handler 匿名，源码断言）
  assert.ok(html.includes("closeQuickPreview(); return; }") &&
    html.includes("['ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown']"), '空格关闭+上下键接线');
});

// ---- 受控浮条：双钮/closed shadow/域名锁 ----
test('受控浮条：双钮动作/closed shadow/几何与 isTrusted 闸', () => {
  const pre = fs.readFileSync(path.join(__dirname, '../app/lib/embed_preload.js'), 'utf-8');
  assert.ok(pre.includes("mk('归档当前作者'") && pre.includes("'author'"), '左钮归档作者');
  assert.ok(pre.includes("mk('下载当前作品'") && pre.includes("'archive'"), '右钮下载作品');
  assert.ok(pre.includes("attachShadow({ mode: 'closed' })"), 'closed shadow 页面不可达');
  assert.ok(!pre.includes("mode: 'open'"), '不得 open shadow');
  assert.ok(pre.includes('ev.isTrusted') && pre.includes('isSaneBarGeometry(b, host, ev)'), '点击双闸');
  assert.ok(pre.includes('域名锁定本站'), '窗底域名锁说明');
  // 几何纯函数边界（embed_browser 镜像）
  const base = { btnRect: { width: 120, height: 36 }, hostRect: { width: 400, height: 60 },
    btnOffsetWidth: 120, btnOffsetHeight: 36, opacities: [1], innerWidth: 440, ancestorStyles: [{}] };
  assert.strictEqual(embed.isSaneBarGeometry(base), true);
  assert.strictEqual(embed.isSaneBarGeometry({ ...base, btnRect: { width: 440, height: 36 } }), false, '全屏拉伸拒');
  assert.strictEqual(embed.isSaneBarGeometry({ ...base, opacities: [0] }), false, '透明拒');
  assert.strictEqual(embed.isSaneBarGeometry({ ...base, ancestorStyles: [{ translate: '10px' }] }), false, '独立变换移位拒');
});

test('域名锁矩阵：每站白名单/子域/仿冒后缀/userinfo/协议/跨站', () => {
  for (const [site, cfg] of Object.entries(embed.SITES)) {
    assert.strictEqual(embed.isAllowedUrl(site, cfg.home), true, site + ' home 放行');
    for (const h of cfg.hosts) {
      assert.strictEqual(embed.isAllowedUrl(site, 'https://' + h + '/x'), true, site + ' ' + h);
      assert.strictEqual(embed.isAllowedUrl(site, 'https://sub.' + h + '/x'), true, site + ' 子域 ' + h);
      assert.strictEqual(embed.isAllowedUrl(site, 'https://' + h + '.evil.com/x'), false, site + ' 后缀仿冒 ' + h);
      // 前缀仿冒：evil<host> 若恰是另一白名单域的子域（如 evilchannels.weixin.qq.com
      // 之于 weixin.qq.com）则按子域口径合法放行，不算仿冒
      if (!cfg.hosts.some(h2 => ('evil' + h).endsWith('.' + h2)))
        assert.strictEqual(embed.isAllowedUrl(site, 'https://evil' + h + '/x'), false, site + ' 前缀仿冒 ' + h);
      assert.strictEqual(embed.isAllowedUrl(site, 'https://' + h + '@evil.com/x'), false, site + ' userinfo 伪造');
      assert.strictEqual(embed.isAllowedUrl(site, 'http://' + h + '/x'), false, site + ' http 拒');
    }
    assert.strictEqual(embed.isAllowedUrl(site, 'javascript:alert(1)'), false);
    assert.strictEqual(embed.isAllowedUrl(site, 'file:///etc/passwd'), false);
    assert.strictEqual(embed.isAllowedUrl(site, 'not a url'), false);
  }
  assert.strictEqual(embed.isAllowedUrl('xhs', 'https://www.douyin.com/'), false, '跨站域名不串');
  assert.strictEqual(embed.isAllowedUrl('nosuchsite', 'https://www.xiaohongshu.com/'), false);
});

console.log(`----\nrecorded-shapes: ${passed} passed, ${fail} failed`);
if (fail) process.exit(1);
