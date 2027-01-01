#!/usr/bin/env node
'use strict';
// V09-04 通用订阅（JSON Feed / 播客 / OPML 增强）单测（unit / 阻断发布；纯离线，不启 electron、不联网）。
// 覆盖：
//   ① JSON Feed 解析（jsonfeed.org v1.1）：items[].id/title/url/content_html/date_published/attachments
//   ② JSON Feed 播客条目：attachments 里的 audio/mpeg → 识别为播客并给出音频直链
//   ③ RSS <enclosure type=audio/*> 识别；Atom <link rel="enclosure">
//   ④ 非播客 feed 条目保持原行为（不误判成播客）
//   ⑤ 保留 N 条：超出的旧期数进回收站（不 rm），N=0 不限制
//   ⑥ OPML 导出按分组嵌套；导入还原分组与 kind
//   ⑦ 解析失败给可行动中文错误（不抛英文栈）
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const root = path.join(__dirname, '..');
const podcast = require(path.join(root, 'app/lib/podcast'));
const podcastKeep = require(path.join(root, 'app/lib/podcastkeep'));
const exporter = require(path.join(root, 'app/lib/exporter'));
const importer = require(path.join(root, 'app/lib/importer'));

const results = [];
let nFail = 0;
async function t(name, fn) {
  try { await fn(); results.push('PASS | ' + name); }
  catch (e) { nFail++; results.push('FAIL | ' + name + ' :: ' + ((e && e.message) || e)); }
}

// ---------- 测试夹具 ----------
const JSON_FEED = {
  version: 'https://jsonfeed.org/version/1.1',
  title: '示例播客',
  home_page_url: 'https://example.com',
  items: [
    {
      id: 'https://example.com/ep/1',
      url: 'https://example.com/ep/1',
      title: '第一期',
      content_html: '<p>正文</p>',
      date_published: '2027-01-01T00:00:00Z',
      attachments: [{ url: 'https://cdn.example.com/ep1.mp3', mime_type: 'audio/mpeg', size_in_bytes: 12345 }],
    },
    {
      id: 'https://example.com/ep/2',
      url: 'https://example.com/ep/2',
      title: '第二期',
      content_text: '纯文本',
      date_published: '2027-01-02T00:00:00Z',
    },
  ],
};

const RSS_PODCAST = `<?xml version="1.0"?><rss version="2.0"><channel>
<title>播客频道</title>
<item><title>第 10 期</title><link>https://example.com/10</link><guid>g10</guid>
<enclosure url="https://cdn.example.com/10.mp3" type="audio/mpeg" length="100"/></item>
<item><title>第 11 期</title><link>https://example.com/11</link><guid>g11</guid>
<enclosure url="https://cdn.example.com/11.mp3" type="audio/mpeg" length="100"/></item>
</channel></rss>`;

const RSS_PLAIN = `<?xml version="1.0"?><rss version="2.0"><channel>
<title>博客</title>
<item><title>文章一</title><link>https://blog.example.com/a</link><guid>a1</guid></item>
</channel></rss>`;

const ATOM_PODCAST = `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom">
<title>Atom 播客</title>
<entry><title>E1</title><id>urn:e1</id><updated>2027-01-01T00:00:00Z</updated>
<link rel="alternate" href="https://example.com/e1"/>
<link rel="enclosure" type="audio/mpeg" href="https://cdn.example.com/e1.mp3"/>
</entry></feed>`;

(async () => {
  // ① JSON Feed 解析
  await t('① JSON Feed：解析 items 为统一条目结构', () => {
    const items = podcast.parseJsonFeed(JSON.stringify(JSON_FEED));
    assert.strictEqual(items.length, 2, '应有 2 条，实际=' + items.length);
    const it = items[0];
    assert.strictEqual(it.id, 'https://example.com/ep/1');
    assert.strictEqual(it.type, 'feed');
    assert.strictEqual(it.text, '第一期');
    assert.strictEqual(it.url, 'https://example.com/ep/1');
    assert.strictEqual(items.feedTitle, '示例播客', 'feedTitle 应用于订阅命名，实际=' + items.feedTitle);
  });

  await t('①b JSON Feed：识别为 JSON Feed 形态', () => {
    assert.strictEqual(podcast.looksLikeJsonFeed(JSON.stringify(JSON_FEED)), true);
    assert.strictEqual(podcast.looksLikeJsonFeed(RSS_PODCAST), false);
    assert.strictEqual(podcast.looksLikeJsonFeed('<html></html>'), false);
  });

  await t('①c JSON Feed：缺 items 给可行动中文错误', () => {
    let msg = '';
    try { podcast.parseJsonFeed(JSON.stringify({ version: 'https://jsonfeed.org/version/1.1', title: 'x' })); }
    catch (e) { msg = String((e && e.message) || e); }
    assert.ok(/JSON\s*Feed/i.test(msg), '错误应点明 JSON Feed，实际=' + msg);
    assert.ok(/条目|items/i.test(msg), '错误应说明缺条目，实际=' + msg);
  });

  await t('①d JSON Feed：非法 JSON 给可行动中文错误', () => {
    let msg = '';
    try { podcast.parseJsonFeed('{ 这不是 JSON'); } catch (e) { msg = String((e && e.message) || e); }
    assert.ok(/JSON/.test(msg), '应说明 JSON 解析失败，实际=' + msg);
    assert.ok(!/Unexpected token/i.test(msg), '不该抛原始英文栈错误，实际=' + msg);
  });

  // ② JSON Feed 播客附件
  await t('② JSON Feed：audio 附件识别为播客并给出音频直链', () => {
    const items = podcast.parseJsonFeed(JSON.stringify(JSON_FEED));
    const ep1 = items[0];
    assert.strictEqual(ep1.podcast, true, '带 audio/mpeg 附件的条目应识别为播客');
    assert.strictEqual(ep1.audioUrl, 'https://cdn.example.com/ep1.mp3', '音频直链应带出，实际=' + ep1.audioUrl);
    assert.strictEqual(ep1.audioMime, 'audio/mpeg');
    const ep2 = items[1];
    assert.strictEqual(ep2.podcast, false, '无附件条目不应判为播客');
  });

  await t('②b JSON Feed：非 audio 附件不判为播客', () => {
    const feed = JSON.parse(JSON.stringify(JSON_FEED));
    feed.items[0].attachments = [{ url: 'https://cdn.example.com/a.pdf', mime_type: 'application/pdf' }];
    const items = podcast.parseJsonFeed(JSON.stringify(feed));
    assert.strictEqual(items[0].podcast, false, 'pdf 附件不该判播客');
  });

  // ③ RSS / Atom enclosure
  await t('③ RSS enclosure：audio/mpeg 识别为播客', () => {
    const items = podcast.parseFeedEnclosure(RSS_PODCAST);
    assert.strictEqual(items.length, 2);
    assert.strictEqual(items[0].podcast, true, 'RSS enclosure 应识别为播客');
    assert.strictEqual(items[0].audioUrl, 'https://cdn.example.com/10.mp3');
    assert.strictEqual(items[0].audioMime, 'audio/mpeg');
    assert.strictEqual(items[1].podcast, true);
  });

  await t('③b Atom link rel=enclosure：识别为播客', () => {
    const items = podcast.parseFeedEnclosure(ATOM_PODCAST);
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].podcast, true, 'Atom enclosure 应识别为播客');
    assert.strictEqual(items[0].audioUrl, 'https://cdn.example.com/e1.mp3');
  });

  await t('③c 普通 RSS feed 不误判为播客（非播客条目为 null 占位）', () => {
    const items = podcast.parseFeedEnclosure(RSS_PLAIN);
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0], null, '非播客条目应占位为 null（保持下标对齐）');
  });

  await t('③d enclosure 类型只认 audio/*（video/mp4 不算播客）', () => {
    const xml = `<rss><channel><item><title>t</title><link>https://e.com/1</link><guid>g1</guid>
      <enclosure url="https://cdn.e.com/1.mp4" type="video/mp4"/></item></channel></rss>`;
    const items = podcast.parseFeedEnclosure(xml);
    assert.strictEqual(items[0], null, 'video/mp4 不该判播客');
  });

  await t('③e mergeEnclosure：按下标把播客标记合并回条目', () => {
    const items = [{ id: 'a', type: 'feed', text: 'A', url: 'https://e.com/a' },
                   { id: 'b', type: 'feed', text: 'B', url: 'https://e.com/b' }];
    const enc = podcast.parseFeedEnclosure(RSS_PODCAST);   // 两个都是播客
    const merged = podcast.mergeEnclosure(items, enc);
    assert.strictEqual(merged[0].podcast, true);
    assert.strictEqual(merged[1].podcast, true);
    assert.strictEqual(merged[0].url, 'https://e.com/a', '合并不应改动原条目字段');
    // 非播客占位不覆盖已有标记
    const m2 = podcast.mergeEnclosure(items, [null, { podcast: true, audioUrl: 'x.mp3', audioMime: 'audio/mpeg' }]);
    assert.strictEqual(m2[0].podcast, undefined, 'null 占位不应写入 podcast 标记');
    assert.strictEqual(m2[1].podcast, true);
  });

  // ④ 保留 N 条
  await t('④ 保留 N 条：超出的旧期数进回收站（不直接删文件）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-pod-'));
    const files = [];
    for (let i = 1; i <= 5; i++) {
      const f = path.join(dir, 'ep' + i + '.mp3');
      fs.writeFileSync(f, 'x');
      files.push(f);
    }
    const moved = [];
    const r = podcast.pruneKeepLatest({
      files,                       // 按时间从新到旧排序的候选文件
      keepLatestN: 2,
      trash: (p) => { moved.push(p); return { ok: true }; },
    });
    assert.strictEqual(r.removed, 3, '应清理 3 个旧文件，实际=' + r.removed);
    assert.strictEqual(moved.length, 3, '应全部走回收站（trash）而非 rm');
    assert.strictEqual(r.kept, 2, '应保留 2 个');
    // 保留的应是最新两个
    assert.ok(!moved.includes(files[0]) && !moved.includes(files[1]), '最新 2 个不应被清理');
  });

  await t('④b 保留 N 条：N=0 不限制（一个都不清）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-pod0-'));
    const files = [];
    for (let i = 1; i <= 3; i++) { const f = path.join(dir, 'e' + i + '.mp3'); fs.writeFileSync(f, 'x'); files.push(f); }
    const moved = [];
    const r = podcast.pruneKeepLatest({ files, keepLatestN: 0, trash: (p) => { moved.push(p); return { ok: true }; } });
    assert.strictEqual(r.removed, 0, 'N=0 不应清理');
    assert.strictEqual(moved.length, 0);
  });

  await t('④c 保留 N 条：文件数不足 N 时不清任何', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-pod2-'));
    const files = [];
    for (let i = 1; i <= 2; i++) { const f = path.join(dir, 'e' + i + '.mp3'); fs.writeFileSync(f, 'x'); files.push(f); }
    const moved = [];
    const r = podcast.pruneKeepLatest({ files, keepLatestN: 5, trash: (p) => { moved.push(p); return { ok: true }; } });
    assert.strictEqual(r.removed, 0);
    assert.strictEqual(moved.length, 0);
  });

  await t('④d 保留 N 条：非法 N（负数/非数字）按不限制处理', () => {
    const moved = [];
    const r = podcast.pruneKeepLatest({ files: ['a', 'b'], keepLatestN: -3, trash: (p) => { moved.push(p); return { ok: true }; } });
    assert.strictEqual(r.removed, 0, '非法 N 不应清理');
    assert.strictEqual(r.keepLatestN, 0);
  });

  // ⑥ OPML 导出/导入
  await t('⑥ OPML 导出：按分组嵌套，保留 kind 与 xmlUrl', () => {
    const subs = [
      { name: '科技周报', url: 'https://a.com/feed.xml', kind: 'rss', group: '技术' },
      { name: '播客 A', url: 'https://b.com/feed.xml', kind: 'rss', group: '技术' },
      { name: '杂项', url: 'https://c.com/feed.xml', kind: 'rss', group: '' },
    ];
    const xml = exporter.opmlBuild(subs);
    assert.ok(xml.includes('<outline text="技术"'), '应输出分组 outline，实际=' + xml);
    assert.ok(/<outline[^>]*text="科技周报"[^>]*xmlUrl="https:\/\/a\.com\/feed\.xml"/.test(xml), '订阅项应带 xmlUrl，实际=' + xml);
    assert.ok(xml.includes('kind="rss"'), '应保留 kind');
    // 校验是合法 XML（能解析出层级）
    const parsed = importer.parseOpml(xml);
    assert.strictEqual(parsed.length, 3, '导出再导入应还原 3 条，实际=' + parsed.length);
  });

  await t('⑥b OPML 导入：还原分组（嵌套 outline）', () => {
    const xml = `<?xml version="1.0"?><opml version="2.0"><head><title>t</title></head><body>
      <outline text="技术分组">
        <outline text="周报" type="rss" xmlUrl="https://a.com/feed.xml" kind="rss"/>
        <outline text="播客" type="rss" xmlUrl="https://b.com/feed.xml" kind="rss"/>
      </outline>
      <outline text="独立" type="rss" xmlUrl="https://c.com/feed.xml" kind="rss"/>
    </body></opml>`;
    const items = importer.parseOpml(xml);
    assert.strictEqual(items.length, 3, '应解析 3 条，实际=' + items.length);
    const a = items.find(i => i.url === 'https://a.com/feed.xml');
    assert.ok(a, '应含 a.com 条目');
    assert.strictEqual(a.group, '技术分组', '嵌套分组应还原，实际=' + a.group);
    assert.strictEqual(a.kind, 'rss', 'kind 应还原');
    const c = items.find(i => i.url === 'https://c.com/feed.xml');
    assert.strictEqual(c.group, '', '顶层条目无分组，实际=' + JSON.stringify(c.group));
  });

  await t('⑥c OPML 导入：无 xmlUrl 的 outline 不产出条目', () => {
    const xml = `<opml><body><outline text="只是分类"><outline text="x" type="rss" xmlUrl="https://a.com/f.xml"/></outline></body></opml>`;
    const items = importer.parseOpml(xml);
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].url, 'https://a.com/f.xml');
  });

  // ⑧ 保留 N 期：按「期」分组（音频 + 同名附属文件一起清）
  await t('⑧ 按期分组：同 stem 的音频/字幕/元数据归为一期', () => {
    const files = [
      { path: '/out/podcast/播客/ep1.mp3', mtime: 100 },
      { path: '/out/podcast/播客/ep1.srt', mtime: 100 },
      { path: '/out/podcast/播客/ep1.nfo', mtime: 100 },
      { path: '/out/podcast/播客/ep2.mp3', mtime: 200 },
      { path: '/out/podcast/播客/ep2.srt', mtime: 200 },
    ];
    const eps = podcast.groupEpisodes(files);
    assert.strictEqual(eps.length, 2, '应分 2 期，实际=' + eps.length);
    assert.strictEqual(eps[0].stem, 'ep2', '应按 mtime 新→旧排序，实际=' + eps[0].stem);
    assert.strictEqual(eps[0].files.length, 2, 'ep2 含音频+字幕共 2 件');
    assert.strictEqual(eps[1].files.length, 3, 'ep1 含音频+字幕+nfo 共 3 件');
  });

  await t('⑧b 按期分组：无音频的孤儿字幕不算一期', () => {
    const files = [
      { path: '/out/podcast/播客/ep1.mp3', mtime: 100 },
      { path: '/out/podcast/播客/only.srt', mtime: 300 },
    ];
    const eps = podcast.groupEpisodes(files);
    assert.strictEqual(eps.length, 1, '只有 1 期有音频，实际=' + eps.length);
  });

  await t('⑧c 选期：N=1 时只留最新一期，其余整期待清', () => {
    const files = [
      { path: '/out/podcast/p/ep1.mp3', mtime: 100 }, { path: '/out/podcast/p/ep1.srt', mtime: 100 },
      { path: '/out/podcast/p/ep2.mp3', mtime: 200 }, { path: '/out/podcast/p/ep2.srt', mtime: 200 },
      { path: '/out/podcast/p/ep3.mp3', mtime: 300 },
    ];
    const sel = podcast.selectKeepLatestEpisodes({ episodes: podcast.groupEpisodes(files), keepLatestN: 1 });
    assert.strictEqual(sel.skipped, false);
    assert.strictEqual(sel.keep.length, 1);
    assert.strictEqual(sel.remove.length, 2, '应清 2 期，实际=' + sel.remove.length);
    const removedPaths = sel.remove.flatMap(g => g.files.map(f => f.path)).sort();
    assert.deepStrictEqual(removedPaths, ['/out/podcast/p/ep1.mp3', '/out/podcast/p/ep1.srt', '/out/podcast/p/ep2.mp3', '/out/podcast/p/ep2.srt'],
      '整期文件（含字幕）都应待清，实际=' + JSON.stringify(removedPaths));
  });

  await t('⑧d 选期：N=0 / 非法 N → 不限制；期数不足 N → 不清', () => {
    const eps = podcast.groupEpisodes([{ path: '/o/a.mp3', mtime: 1 }]);
    assert.strictEqual(podcast.selectKeepLatestEpisodes({ episodes: eps, keepLatestN: 0 }).remove.length, 0);
    assert.strictEqual(podcast.selectKeepLatestEpisodes({ episodes: eps, keepLatestN: -2 }).remove.length, 0);
    assert.strictEqual(podcast.selectKeepLatestEpisodes({ episodes: eps, keepLatestN: 5 }).remove.length, 0);
  });

  // ⑨ 生产链路编排（podcastkeep）
  await t('⑨ 清理编排：只清该订阅在 podcast/ 段下的音频，不碰其他目录', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-pk-'));
    const podDir = path.join(dir, 'podcast', '播客A');
    const otherDir = path.join(dir, 'bilibili', '某UP');
    fs.mkdirSync(podDir, { recursive: true });
    fs.mkdirSync(otherDir, { recursive: true });
    const mk = (p, t) => { fs.writeFileSync(p, 'x'); fs.utimesSync(p, t, t); return p; };
    const ep1 = mk(path.join(podDir, 'ep1.mp3'), new Date(1000));
    const ep2 = mk(path.join(podDir, 'ep2.mp3'), new Date(2000));
    const ep3 = mk(path.join(podDir, 'ep3.mp3'), new Date(3000));
    const other = mk(path.join(otherDir, 'video.mp4'), new Date(4000));
    const rows = [{ path: ep1 }, { path: ep2 }, { path: ep3 }, { path: other }];
    const files = podcastKeep.listSubPodcastFiles(() => rows, 'sub1', { outDir: dir });
    assert.strictEqual(files.length, 3, '只应收 podcast/ 段下的 3 个音频，实际=' + files.length);
    assert.ok(!files.some(f => f.path === other), '其他站点的文件不得进入候选');
    const sel = podcastKeep.planKeepLatest({ files, keepLatestN: 1 });
    assert.strictEqual(sel.remove.length, 2, '应保留 1 期、清 2 期');
  });

  await t('⑨b 清理编排：移入回收站（moveToRecycle），不 rm', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-pk2-'));
    const podDir = path.join(dir, 'podcast', 'A');
    fs.mkdirSync(podDir, { recursive: true });
    const mk = (p, t) => { fs.writeFileSync(p, 'x'); fs.utimesSync(p, t, t); return p; };
    const ep1 = mk(path.join(podDir, 'e1.mp3'), new Date(1000));
    const ep2 = mk(path.join(podDir, 'e2.mp3'), new Date(2000));
    const files = podcastKeep.listSubPodcastFiles(() => [{ path: ep1 }, { path: ep2 }], 's', { outDir: dir });
    const trashed = [];
    const r = podcastKeep.pruneKeepLatest({
      files, keepLatestN: 1,
      moveToRecycle: (cands) => { trashed.push(...cands); return { ok: true, moved: cands, failed: [] }; },
    });
    assert.strictEqual(r.removed, 1, '应移入回收站 1 个');
    assert.strictEqual(trashed.length, 1);
    assert.strictEqual(trashed[0].path, ep1, '旧的应被清、最新保留');
    assert.ok(fs.existsSync(ep1), 'moveToRecycle 是回调，文件应仍由回收站逻辑处理（本测试不真删）');
  });

  await t('⑨c 清理编排：keepLatestN=0 时完全不动', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-pk3-'));
    const podDir = path.join(dir, 'podcast', 'A');
    fs.mkdirSync(podDir, { recursive: true });
    const f = path.join(podDir, 'e.mp3'); fs.writeFileSync(f, 'x');
    const files = podcastKeep.listSubPodcastFiles(() => [{ path: f }], 's', { outDir: dir });
    let called = 0;
    const r = podcastKeep.pruneKeepLatest({ files, keepLatestN: 0, moveToRecycle: () => { called++; return { ok: true }; } });
    assert.strictEqual(called, 0, 'N=0 不得触发清理');
    assert.strictEqual(r.skipped, true);
  });

  await t('⑨d 清理编排：越界路径（下载目录外）不进候选', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-pk4-'));
    const outside = path.join(os.tmpdir(), 'ks-outside-' + Date.now() + '.mp3');
    fs.writeFileSync(outside, 'x');
    const files = podcastKeep.listSubPodcastFiles(() => [{ path: outside }], 's', { outDir: dir });
    assert.strictEqual(files.length, 0, '下载目录外的文件不得进候选，实际=' + files.length);
    try { fs.unlinkSync(outside); } catch (e) {}
  });

  // ⑩ OPML 详细解析：非订阅条目给可行动原因
  await t('⑩ OPML 详细解析：只有 htmlUrl 的条目单列 skipped 并给原因', () => {
    const xml = `<opml><body>
      <outline text="网页订阅" type="html" htmlUrl="https://example.com/page"/>
      <outline text="真订阅" type="rss" xmlUrl="https://example.com/feed.xml"/>
    </body></opml>`;
    const r = importer.parseOpmlDetailed(xml);
    assert.strictEqual(r.items.length, 1, '只应产出 1 个订阅项');
    assert.strictEqual(r.items[0].url, 'https://example.com/feed.xml');
    assert.strictEqual(r.skipped.length, 1, '网页条目应进 skipped，实际=' + r.skipped.length);
    assert.strictEqual(r.skipped[0].url, 'https://example.com/page');
    assert.ok(/htmlUrl/.test(r.skipped[0].reason), '原因应点明 htmlUrl，实际=' + r.skipped[0].reason);
  });

  await t('⑩b OPML 详细解析：parseOpml 兼容入口只返回 items', () => {
    const xml = `<opml><body><outline text="x" type="html" htmlUrl="https://e.com/p"/><outline text="y" type="rss" xmlUrl="https://e.com/f.xml"/></body></opml>`;
    const items = importer.parseOpml(xml);
    assert.ok(Array.isArray(items));
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items[0].url, 'https://e.com/f.xml');
  });

  // ⑪ 订阅配置项 keepLatestN 归一化（白名单 + 越界归 0）
  await t('⑪ subs.update 接受 keepLatestN 且越界归 0', () => {
    const subsMod = require(path.join(root, 'app/lib/subs'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-subs-'));
    const file = path.join(tmp, 'subs.json');
    subsMod.configure({ file });
    const added = subsMod.add('https://example.com/feed.xml', '测试播客');
    assert.ok(added.ok, '加订阅应成功：' + JSON.stringify(added));
    const id = added.sub.id;
    let r = subsMod.update(id, { keepLatestN: 3 });
    assert.ok(r.ok, '更新应成功');
    assert.strictEqual(subsMod.get(id).keepLatestN, 3);
    r = subsMod.update(id, { keepLatestN: 999 });
    assert.ok(r.ok);
    assert.strictEqual(subsMod.get(id).keepLatestN, 0, '越界值应归 0（=不限制）');
    r = subsMod.update(id, { keepLatestN: -5 });
    assert.strictEqual(subsMod.get(id).keepLatestN, 0, '负数应归 0');
    r = subsMod.update(id, { keepLatestN: 100 });
    assert.strictEqual(subsMod.get(id).keepLatestN, 100, '上限 100 应有效');
    try { fs.unlinkSync(file); } catch (e) {}
    try { fs.rmdirSync(tmp); } catch (e) {}
  });

  // ⑫ V09-04 自查修复：JSON Feed URL 进不了订阅入口（解析器支持但 classify 不认）
  await t('⑫ JSON Feed URL（/feed.json）能被识别为 feed 订阅', () => {
    const identify = require(path.join(root, 'app/lib/identify'));
    assert.strictEqual(identify.isFeedUrl('https://example.com/feed.json'), true, '/feed.json 应识别为 feed');
    assert.strictEqual(identify.isFeedUrl('https://example.com/rss.json'), true, '/rss.json 应识别为 feed');
    assert.strictEqual(identify.isFeedUrl('https://example.com/feed/index.json'), true, '/feed/index.json 应识别为 feed');
    assert.strictEqual(identify.isFeedUrl('https://example.com/jsonfeed'), true, '/jsonfeed 应识别为 feed');
    // 反例：普通站的 .json 数据接口不该被当 feed（误伤代价大）
    assert.strictEqual(identify.isFeedUrl('https://example.com/index.json'), false, '/index.json 不该当 feed');
    assert.strictEqual(identify.isFeedUrl('https://example.com/api/data.json'), false, '/api/data.json 不该当 feed');
  });

  await t('⑫b subs.add 能接受 JSON Feed 链接（kind=rss）', () => {
    const subsMod = require(path.join(root, 'app/lib/subs'));
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-subs2-'));
    const file = path.join(tmp, 'subs.json');
    subsMod.configure({ file });
    const r = subsMod.add('https://example.com/feed.json', 'JSON 播客');
    assert.ok(r.ok, 'JSON Feed 链接应能加订阅：' + JSON.stringify(r));
    assert.strictEqual(r.sub.kind, 'rss', '应识别为 rss 订阅，实际=' + r.sub.kind);
    try { fs.unlinkSync(file); } catch (e) {}
    try { fs.rmdirSync(tmp); } catch (e) {}
  });

  // ⑬ V09-04 自查修复：enclosure 整份解析再按下标合并 → 下标错位
  await t('⑬ enclosure 与条目 1:1 对齐（无 link 的条目不造成错位）', () => {
    const subsMod = require(path.join(root, 'app/lib/subs'));
    // 第 1 条没有 <link>（会被 parseFeed 跳过），第 2 条是普通文章，第 3 条是播客
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>混排</title>
      <item><title>无链接条目</title><guid>g0</guid></item>
      <item><title>普通文章</title><link>https://e.com/a</link><guid>a1</guid></item>
      <item><title>播客一期</title><link>https://e.com/p1</link><guid>p1</guid>
        <enclosure url="https://cdn.e.com/p1.mp3" type="audio/mpeg"/></item>
    </channel></rss>`;
    const items = subsMod.parseFeed(xml);
    const art = items.find(i => i.id === 'a1');
    const pod = items.find(i => i.id === 'p1');
    assert.ok(art, '普通文章条目应在');
    assert.ok(pod, '播客条目应在');
    assert.strictEqual(art.podcast, undefined, '普通文章不得被误标播客（错位回归），实际=' + JSON.stringify(art));
    assert.strictEqual(pod.podcast, true, '播客条目应识别为播客');
    assert.strictEqual(pod.audioUrl, 'https://cdn.e.com/p1.mp3', '音频直链应正确，实际=' + pod.audioUrl);
  });

  // ⑭ V09-04 自查修复：只有 enclosure、没有 <link> 的播客条目此前整条被跳过
  await t('⑭ 只有音频没有链接的播客条目不再被跳过', () => {
    const subsMod = require(path.join(root, 'app/lib/subs'));
    const xml = `<?xml version="1.0"?><rss version="2.0"><channel><title>仅音频</title>
      <item><title>裸音频一期</title><guid>bare1</guid>
        <enclosure url="https://cdn.e.com/bare1.mp3" type="audio/mpeg"/></item>
    </channel></rss>`;
    const items = subsMod.parseFeed(xml);
    assert.strictEqual(items.length, 1, '该条目不应被跳过，实际=' + items.length);
    assert.strictEqual(items[0].podcast, true);
    assert.strictEqual(items[0].audioUrl, 'https://cdn.e.com/bare1.mp3');
    assert.strictEqual(items[0].id, 'bare1', 'id 应取 guid，实际=' + items[0].id);
  });

  // ⑮ V09-04 自查修复：播客条目在「媒体类型过滤」下不应被按文章链接误分类
  await t('⑮ 播客条目媒体类型归类：显式过滤时不匹配任一档', () => {
    const subsMod = require(path.join(root, 'app/lib/subs'));
    const pod = { id: 'p', type: 'feed', text: 't', url: 'https://e.com/p', podcast: true, audioUrl: 'https://cdn.e.com/p.mp3' };
    const art = { id: 'a', type: 'feed', text: 't', url: 'https://e.com/a' };
    assert.strictEqual(subsMod.itemMediaCat(pod, 'article'), null, '播客条目不应归入 video/image/text');
    assert.strictEqual(subsMod.itemMediaCat(art, 'article'), 'text', '普通 feed 条目归类不变');
    assert.strictEqual(subsMod.mediaAllowed({ mediaTypes: [] }, pod, 'article'), true, '未设过滤 → 播客照收');
    assert.strictEqual(subsMod.mediaAllowed({ mediaTypes: ['text'] }, pod, 'article'), false, '只收文本 → 不收播客音频');
    assert.strictEqual(subsMod.mediaAllowed({ mediaTypes: ['text'] }, art, 'article'), true, '普通文章不受影响');
  });

  console.log(results.join('\n'));
  console.log('\nPASS: test_v09_04_feed ' + (results.length - nFail) + '/' + results.length);
  process.exit(nFail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
