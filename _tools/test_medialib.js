// 媒体库出口 evals（2026-12-14 大项目批次⑥，纯 Node 零依赖）
// 覆盖：nfo 组装（字段/转义/缺字段省略/发布时间归一）、info JSON 映射、
//       sidecar 命名与落盘（不覆盖存量、非 jpg 封面保留扩展名）、
//       queue info-json 参数与路径守卫、settings 默认关。
// 真机待验：yt-dlp infojson 输出模板与 [info] 行形态、Emby/Jellyfin 实际入库识别。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const medialib = require('../app/lib/medialib.js');
const queue = require('../app/lib/queue.js');
const settings = require('../app/lib/settings.js');

let passed = 0, fail = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { console.error('  FAIL ' + name); console.error('    ' + (e && e.message)); process.exitCode = 1; fail++; }
}

console.log('== 媒体库出口 evals ==');

test('nfo 全字段组装', () => {
  const nfo = medialib.buildNfo({
    title: '某视频', description: '简介第一行\n第二行', uploader: 'UP主甲',
    publishedAt: 1735689600, tags: ['科技', '评测'], sourceUrl: 'https://www.bilibili.com/video/BV1xx411c7mD',
    sourceId: 'BV1xx411c7mD', site: 'bilibili', dateAdded: 1735776000000,
  });
  assert.ok(nfo.startsWith('<?xml version="1.0" encoding="UTF-8"'));
  assert.ok(nfo.includes('<title>某视频</title>'));
  assert.ok(nfo.includes('<plot>简介第一行\n第二行</plot>'));
  assert.ok(nfo.includes('<actor>') && nfo.includes('<name>UP主甲</name>'));
  assert.ok(/<premiered>\d{4}-\d{2}-\d{2}<\/premiered>/.test(nfo));
  assert.ok(nfo.includes('<tag>科技</tag>') && nfo.includes('<tag>评测</tag>'));
  assert.ok(nfo.includes('<uniqueid type="bilibili" default="true">BV1xx411c7mD</uniqueid>'));
  assert.ok(nfo.trimEnd().endsWith('</movie>'));
});

test('nfo XML 转义与控制字符剥离', () => {
  const nfo = medialib.buildNfo({
    title: 'A & B <C> "D" \'E\'\u0001\u001f', description: 'x]]>&amp;',
    uploader: '<script>', tags: ['a&b'],
  });
  assert.ok(nfo.includes('<title>A &amp; B &lt;C&gt; &quot;D&quot; &apos;E&apos;</title>'));
  assert.ok(!nfo.includes('\u0001') && !nfo.includes('<script>'));
  assert.ok(nfo.includes('<tag>a&amp;b</tag>'));
});

test('nfo 缺字段省略不编造（无发布时间不写 premiered/year）', () => {
  const nfo = medialib.buildNfo({ title: '只有标题' });
  assert.ok(nfo.includes('<title>只有标题</title>'));
  assert.ok(!nfo.includes('<premiered>') && !nfo.includes('<year>') && !nfo.includes('<plot>'));
  assert.ok(!nfo.includes('<actor>') && !nfo.includes('<tag>') && !nfo.includes('<uniqueid'));
  assert.strictEqual(medialib.premieredOf('20250102'), '2025-01-02');
  assert.strictEqual(medialib.premieredOf('not-a-date'), null);
  assert.strictEqual(medialib.premieredOf(0), null);
  assert.strictEqual(medialib.premieredOf(null), null);
});

test('metaFromInfo：yt-dlp 字段映射+fallback 兜底', () => {
  const m = medialib.metaFromInfo({
    title: 'T', description: 'D', uploader: 'U', timestamp: 1735689600,
    tags: ['a'], categories: ['b'], webpage_url: 'https://x/v', id: 'BV1', extractor_key: 'BiliBili',
  }, { title: 'fallback', dateAdded: 123 });
  assert.strictEqual(m.title, 'T'); assert.strictEqual(m.uploader, 'U');
  assert.deepStrictEqual(m.tags, ['a', 'b']);
  assert.strictEqual(m.site, 'bilibili'); assert.strictEqual(m.sourceId, 'BV1');
  const m2 = medialib.metaFromInfo(null, { title: '任务标题', uploader: 'UP', sourceUrl: 'https://y' });
  assert.strictEqual(m2.title, '任务标题'); assert.strictEqual(m2.publishedAt, null);
  const m3 = medialib.metaFromInfo({ upload_date: '20241231', channel: '频道' }, {});
  assert.strictEqual(m3.publishedAt, '20241231'); assert.strictEqual(m3.uploader, '频道');
});

test('sidecar 命名：stem 含 [id]、poster/fanart 后缀、扩展名归一', () => {
  const p = medialib.sidecarPaths('/dl/bilibili/UP/标题 [BV1xx].mp4', '.jpg');
  assert.strictEqual(p.nfo, '/dl/bilibili/UP/标题 [BV1xx].nfo');
  assert.strictEqual(p.poster, '/dl/bilibili/UP/标题 [BV1xx]-poster.jpg');
  assert.strictEqual(p.fanart, '/dl/bilibili/UP/标题 [BV1xx]-fanart.jpg');
  assert.ok(medialib.sidecarPaths('/a/b.mkv', '.jpeg').poster.endsWith('-poster.jpg'));
  assert.ok(medialib.sidecarPaths('/a/b.mkv', '.webp').poster.endsWith('-poster.webp'));
  assert.ok(medialib.sidecarPaths('/a/b.mkv', '.exe!').poster.endsWith('-poster.jpg'));
});

test('writeSidecars 落盘+不覆盖存量+无封面只写 nfo', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-medialib-'));
  try {
    const video = path.join(dir, '视频 [BV1].mp4');
    fs.writeFileSync(video, 'fake');
    const cover = path.join(dir, 'cover.png');
    fs.writeFileSync(cover, 'pngbytes');
    const r1 = medialib.writeSidecars({ videoPath: video, meta: { title: '视频' }, coverPath: cover });
    assert.strictEqual(r1.written.length, 3);
    assert.ok(fs.existsSync(path.join(dir, '视频 [BV1].nfo')));
    assert.ok(fs.existsSync(path.join(dir, '视频 [BV1]-poster.png')));   // 非 jpg 保留真实扩展名
    assert.ok(fs.existsSync(path.join(dir, '视频 [BV1]-fanart.png')));
    // 用户手工改过的 nfo 不被覆盖
    fs.writeFileSync(path.join(dir, '视频 [BV1].nfo'), '手工策展');
    const r2 = medialib.writeSidecars({ videoPath: video, meta: { title: '新标题' }, coverPath: cover });
    assert.strictEqual(r2.written.length, 0);
    assert.strictEqual(fs.readFileSync(path.join(dir, '视频 [BV1].nfo'), 'utf-8'), '手工策展');
    // 无封面：只写 nfo
    const v2 = path.join(dir, '无封面.mp4'); fs.writeFileSync(v2, 'x');
    const r3 = medialib.writeSidecars({ videoPath: v2, meta: { title: '无封面' }, coverPath: null });
    assert.deepStrictEqual(r3.written.map(f => path.basename(f)), ['无封面.nfo']);
    // 非视频不写
    assert.strictEqual(medialib.writeSidecars({ videoPath: path.join(dir, 'a.mp3'), meta: {} }).written.length, 0);
    assert.deepStrictEqual(medialib.pickVideoFiles(['/a/b.mp4', '/a/c.srt', '/a/b.mp4', '/a/d.mp3']), ['/a/b.mp4']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('queue info-json 参数与路径守卫（不进产出记账）', () => {
  const args = queue.infoJsonArgs('/dl');
  assert.ok(args.includes('--write-info-json'));
  assert.ok(args.some(a => a.startsWith('infojson:') && a.includes('.keepsake') && a.includes('info')));
  assert.strictEqual(queue.isInfoFilePath('/dl/.keepsake/info/BiliBili-BV1.json'), true);
  assert.strictEqual(queue.isInfoFilePath('C:\\dl\\.keepsake\\info\\BiliBili-BV1.json'), true);
  assert.strictEqual(queue.isInfoFilePath('/dl/bilibili/UP/x.json'), false);
  assert.strictEqual(queue.matchInfoForFile('/dl/标题 [BV1].mp4', ['/dl/.keepsake/info/BiliBili-BV1.json']),
    '/dl/.keepsake/info/BiliBili-BV1.json');
  assert.strictEqual(queue.matchInfoForFile('/dl/标题 [BV2].mp4', ['/dl/.keepsake/info/BiliBili-BV1.json']), null);
});

test('buildArgs：媒体库模式开才拼 --write-info-json，关时零污染', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-queue-'));
  try {
    queue.configure({ outDir: dir, cookiePath: path.join(dir, 'cookies.txt') });
    const q = new queue.DownloadQueue(() => {});
    const it = { engine: 'yt-dlp', url: 'https://www.bilibili.com/video/BV1xx411c7mD' };
    queue.setMediaLibMode(false);
    assert.ok(!q.buildArgs(it).args.includes('--write-info-json'));
    queue.setMediaLibMode(true);
    assert.ok(q.buildArgs(it).args.includes('--write-info-json'));
    queue.setMediaLibMode(false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('settings mediaLibMode 默认关+归一化+publicGet 透传', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-settings-'));
  try {
    settings.configure({ file: path.join(dir, 'settings.json'), defaultOutDir: dir });
    assert.strictEqual(settings.get().mediaLibMode, false);
    assert.strictEqual(settings.publicGet().mediaLibMode, false);
    settings.set({ mediaLibMode: true });
    assert.strictEqual(settings.get().mediaLibMode, true);
    settings.set({ mediaLibMode: 'yes' });
    assert.strictEqual(settings.get().mediaLibMode, true);
    settings.set({ mediaLibMode: 0 });
    assert.strictEqual(settings.get().mediaLibMode, false);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

console.log(`----\nmedialib: ${passed} passed, ${fail} failed`);
if (fail) process.exit(1);
