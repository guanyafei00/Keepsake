// 弹幕转 ASS evals（2026-12-14 大项目批次⑦，纯 Node 零依赖，离线）
// 覆盖：bvid/分P 解析、弹幕 XML 解析（实体/模式过滤）、ASS 布局
//       （滚动轨道复用与丢弃、顶部/底部、颜色 BGR、转义、时间格式）、
//       cid 解析（view/pagelist）、cookie 头只取 bilibili 域、
//       字幕分类识别 .ass 不误判（不算文本源、不挡自动转写）、settings 默认开。
// 真机待验：view/pagelist/list.so 在用户本机+登录态可达性、热门视频条数上限、
//           分P cid 对应、播放器/Emby 加载 .zh-CN.default.ass 效果。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const danmaku = require('../app/lib/danmaku.js');
const subtitles = require('../app/lib/subtitles.js');
const settings = require('../app/lib/settings.js');

let passed = 0, fail = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { console.error('  FAIL ' + name); console.error('    ' + (e && e.message)); process.exitCode = 1; fail++; }
}

console.log('== 弹幕转 ASS evals ==');

test('bvid/分P/ass 路径解析', () => {
  assert.strictEqual(danmaku.bvidOf('https://www.bilibili.com/video/BV1xx411c7mD?p=2'), 'BV1xx411c7mD');
  assert.strictEqual(danmaku.bvidOf('标题 [BV1xx411c7mD_p2].mp4'), 'BV1xx411c7mD');
  assert.strictEqual(danmaku.bvidOf('https://www.bilibili.com/video/av170001'), null);
  assert.strictEqual(danmaku.pageOf('标题 [BV1xx411c7mD_p3].mp4'), 3);
  assert.strictEqual(danmaku.pageOf('https://www.bilibili.com/video/BV1xx411c7mD?p=2'), 2);
  assert.strictEqual(danmaku.pageOf('标题 p2 讲解.mp4'), null);   // 标题里的 p2 不误判分P
  assert.strictEqual(danmaku.assPathFor('/dl/标题 [BV1].mp4'), '/dl/标题 [BV1].zh-CN.default.ass');
});

test('弹幕 XML 解析：字段/实体/高级弹幕过滤/排序', () => {
  const xml = `<?xml version="1.0"?><i>
    <d p="12.5,1,25,16777215,1700000000,0,abc,111">第二条 &amp; &lt;3</d>
    <d p="3.0,5,25,16711680,1700000000,0,abc,112">顶部红字</d>
    <d p="4.0,7,25,0,1700000000,0,abc,113">高级定位跳过</d>
    <d p="5.0,8,25,0,1700000000,0,abc,114">代码弹幕跳过</d>
    <d p="bad,1,25,0,0,0,x,115">坏时间跳过</d>
    <d p="6.0,4,18,255,1700000000,0,abc,116">底部蓝字 &#65;</d>
  </i>`;
  const list = danmaku.parseDanmakuXml(xml);
  assert.strictEqual(list.length, 3);
  assert.strictEqual(list[0].text, '顶部红字'); assert.strictEqual(list[0].mode, 5);
  assert.strictEqual(list[0].color, 16711680);
  assert.strictEqual(list[1].text, '底部蓝字 A');
  assert.strictEqual(list[2].text, '第二条 & <3');
  assert.deepStrictEqual(danmaku.parseDanmakuXml('<i></i>'), []);
  assert.deepStrictEqual(danmaku.parseDanmakuXml(null), []);
});

test('ASS 布局：滚动 move/顶部底部 pos/颜色 BGR/转义/时间格式', () => {
  const { ass, count, dropped } = danmaku.buildAss([
    { time: 1, mode: 1, color: 0xffffff, text: '滚动白字' },
    { time: 2, mode: 5, color: 0xff0000, text: '顶部{红}字' },
    { time: 3, mode: 4, color: 0x0000ff, text: '底部蓝字' },
    { time: 3661.5, mode: 6, color: 0xffffff, text: '反向' },
  ]);
  assert.strictEqual(count, 4); assert.strictEqual(dropped, 0);
  assert.ok(ass.includes('PlayResX: 1920') && ass.includes('Style: Danmaku,Microsoft YaHei,36'));
  assert.ok(/\\move\(1920,0,-\d+,0\)/.test(ass));                       // 滚动右→左
  assert.ok(ass.includes('\\an8\\pos(960,0)') && ass.includes('\\c&H0000FF&'));   // 顶部红字 BGR
  assert.ok(ass.includes('\\an2\\pos(960,1080)') && ass.includes('\\c&HFF0000&')); // 底部蓝字 BGR
  assert.ok(ass.includes('顶部｛红｝字'));                                // 花括号转义不破 ASS 覆盖标签
  assert.ok(ass.includes('1:01:01.50'));                                  // h:mm:ss.cc
  assert.strictEqual(danmaku.assTime(0), '0:00:00.00');
  assert.strictEqual(danmaku.assTime(65.25), '0:01:05.25');
});

test('ASS 轨道：同轨防重叠、轨道满丢弃计数、尾巴入屏后复用', () => {
  // 滚动区 50% ×1080 / 行高45 = 12 轨；同一时刻塞 20 条 → 12 条上屏 8 条丢弃
  const many = Array.from({ length: 20 }, (_, i) => ({ time: 10, mode: 1, color: 0xffffff, text: '弹幕' + i }));
  const r1 = danmaku.buildAss(many);
  assert.strictEqual(r1.count, 12); assert.strictEqual(r1.dropped, 8);
  assert.ok(r1.ass.includes('dropped(no free track): 8'));
  // 短弹幕尾巴很快入屏：t=0 与 t=1 的短条可同轨（freeAt=12*72/(1920+72)≈0.43）
  const r2 = danmaku.buildAss([
    { time: 0, mode: 1, color: 0xffffff, text: '短' },
    { time: 1, mode: 1, color: 0xffffff, text: '短' },
  ], { scrollArea: 0.05 });   // 只留 1 轨验证复用
  assert.strictEqual(r2.count, 2);
  const ys = [...r2.ass.matchAll(/\\move\(1920,(\d+),/g)].map(m => m[1]);
  assert.deepStrictEqual(ys, ['0', '0']);
  // 顶部停留 5s 内同轨不复用：1 轨时第二条丢弃
  const r3 = danmaku.buildAss([
    { time: 0, mode: 5, color: 0xffffff, text: '顶一' },
    { time: 2, mode: 5, color: 0xffffff, text: '顶二' },
    { time: 6, mode: 5, color: 0xffffff, text: '顶三' },
  ], { height: 200 });   // stillRows=floor(200*0.25/45)=1
  assert.strictEqual(r3.count, 2); assert.strictEqual(r3.dropped, 1);
});

test('cid 解析：view pages/pagelist/分P钳制/坏 JSON', () => {
  const view = JSON.stringify({ code: 0, data: { cid: 111, pages: [{ cid: 111 }, { cid: 222 }] } });
  assert.strictEqual(danmaku.cidFromView(view, 1), 111);
  assert.strictEqual(danmaku.cidFromView(view, 2), 222);
  assert.strictEqual(danmaku.cidFromView(view, 9), 222);   // 超界钳到最后一P
  assert.strictEqual(danmaku.cidFromView('{"code":-404}', 1), null);
  assert.strictEqual(danmaku.cidFromView('<html>出错啦</html>', 1), null);
  const pl = JSON.stringify({ code: 0, data: [{ cid: 333 }, { cid: 444 }] });
  assert.strictEqual(danmaku.cidFromPagelist(pl, 2), 444);
  assert.strictEqual(danmaku.cidFromPagelist('nope', 1), null);
});

test('cookie 头只取 bilibili 域（含 HttpOnly 行）', () => {
  const txt = [
    '# Netscape HTTP Cookie File',
    '.bilibili.com\tTRUE\t/\tTRUE\t1893456000\tSESSDATA\tfake-sess',
    '#HttpOnly_.bilibili.com\tTRUE\t/\tTRUE\t1893456000\tbili_jct\tfake-jct',
    '.youtube.com\tTRUE\t/\tTRUE\t1893456000\tSID\tfake-yt',
    'evilbilibili.com\tTRUE\t/\tTRUE\t1893456000\tX\tfake',
    'badline',
  ].join('\n');
  const h = danmaku.biliCookieHeader(txt);
  assert.strictEqual(h, 'SESSDATA=fake-sess; bili_jct=fake-jct');
  assert.strictEqual(danmaku.biliCookieHeader(''), null);
});

test('字幕分类：.ass 认弹幕但不算文本源（不挡转写/不喂摘要）', () => {
  const stem = '标题 [BV1]';
  assert.deepStrictEqual(subtitles.classifySubtitleName(stem, stem + '.zh-CN.default.ass'),
    { lang: 'zh-CN', kind: 'danmaku' });
  assert.deepStrictEqual(subtitles.classifySubtitleName(stem, stem + '.en.ass'),
    { lang: 'en', kind: 'ass' });
  assert.strictEqual(subtitles.classifySubtitleName(stem, stem + '.extra.ass'), null);
  assert.strictEqual(subtitles.classifySubtitleName(stem, '别的视频.zh-CN.default.ass'), null);
  // 只有弹幕 ASS 时：hasSubtitle=false（自动转写照常兜底），includeAss 才列出
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-danmaku-'));
  try {
    const video = path.join(dir, stem + '.mp4');
    fs.writeFileSync(video, 'x');
    fs.writeFileSync(path.join(dir, stem + '.zh-CN.default.ass'), '[Script Info]\n');
    assert.strictEqual(subtitles.hasSubtitle(video), false);
    assert.strictEqual(subtitles.findSubtitle(video), null);
    assert.strictEqual(subtitles.listSubtitles(video, { includeAss: true }).length, 1);
    fs.writeFileSync(path.join(dir, stem + '.srt'), '1\n00:00:01,000 --> 00:00:02,000\n你好\n');
    assert.strictEqual(subtitles.hasSubtitle(video), true);
    assert.ok(subtitles.findSubtitle(video).path.endsWith('.srt'));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('settings biliDanmaku 默认开+归一化+publicGet 透传', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-settings-'));
  try {
    settings.configure({ file: path.join(dir, 'settings.json'), defaultOutDir: dir });
    assert.strictEqual(settings.get().biliDanmaku, true);
    assert.strictEqual(settings.publicGet().biliDanmaku, true);
    settings.set({ biliDanmaku: false });
    assert.strictEqual(settings.get().biliDanmaku, false);
    settings.set({ biliDanmaku: 1 });
    assert.strictEqual(settings.get().biliDanmaku, true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

console.log(`----\ndanmaku: ${passed} passed, ${fail} failed`);
if (fail) process.exit(1);
