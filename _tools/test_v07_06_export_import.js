// V07-06 导出/导入单测：全库 CSV/JSON 流式、条目 MD、阅读列表 HTML、订阅 OPML、
// 书签/OPML 导入解析与去重计划。先红后绿：实现前运行应红（模块不存在）。
// 验收对齐排期：1 万条导出不 OOM（流式写 + 堆增量阈值）；导入去重；字段完整；常见工具可读。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

let pass = 0, fail = 0;
function t(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass++; console.log('  ✓', name); })
    .catch(e => { fail++; console.log('  ✗', name, '—', e.message); });
}
let tmpDir;
function mkRow(i) {
  return { name: '视频 ' + i + '.mp4', path: 'C:\\库\\站点' + (i % 7) + '\\UP' + (i % 13) + '\\视频 ' + i + '.mp4', site: '站点' + (i % 7), uploader: 'UP' + (i % 13), size: 1000 + i, mtime: 1700000000000 + i * 1000, kind: 'video', hasText: i % 5 === 0, srcUrl: 'https://example.com/p/' + i };
}

(async () => {
  const X = require('../app/lib/exporter.js');   // 先红：不存在则整文件挂
  const I = require('../app/lib/importer.js');

  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-v0706-'));

  console.log('== 纯函数：转义与构造 ==');
  await t('csvEscape：逗号/引号/换行/中文', () => {
    assert.strictEqual(X.csvEscape('a,b'), '"a,b"');
    assert.strictEqual(X.csvEscape('含"引号'), '"含""引号"');
    assert.strictEqual(X.csvEscape('行1\n行2'), '"行1\n行2"');
    assert.strictEqual(X.csvEscape('普通中文'), '普通中文');
    assert.strictEqual(X.csvEscape(null), '');
  });
  await t('opmlBuild：合法 XML + outline 属性', () => {
    const xml = X.opmlBuild([{ name: '某UP主', url: 'https://space.bilibili.com/1', kind: 'bili' }, { name: 'weird & <name>', url: 'https://x.com/a?b=1&c=2', kind: 'web' }]);
    assert.ok(xml.startsWith('<?xml'), 'XML 声明');
    assert.ok(/<opml[^>]*version="2\.0"/.test(xml), 'opml 2.0');
    assert.ok(xml.includes('text="某UP主"') && xml.includes('xmlUrl="https://space.bilibili.com/1"'), 'outline 字段');
    assert.ok(xml.includes('text="weird &amp; &lt;name&gt;"'), 'XML 转义');
  });
  await t('readlistHtml：文章目录页可读（标题+链接+时间）', () => {
    const html = X.readlistHtml('我的阅读', [{ name: '文章 A', url: 'https://x.com/a', mtime: 1700000000000, site: '站点1' }]);
    assert.ok(/<html/i.test(html) && /charset/i.test(html), 'HTML 头+charset');
    assert.ok(html.includes('文章 A') && html.includes('https://x.com/a'), '标题与链接');
    assert.ok(/<a href="https:\/\/x\.com\/a"/.test(html), 'a 标签');
  });
  await t('groupMd：条目 Markdown（Obsidian 可读，含表格/链接）', () => {
    const md = X.groupMd({ site: '站点1', uploader: 'UP2', files: [mkRow(0)] });
    assert.ok(md.includes('# 站点1'), '标题');
    assert.ok(md.includes('UP2'), 'UP 主');
    assert.ok(md.includes('视频 0.mp4'), '文件名');
    assert.ok(md.includes('https://example.com/p/0'), '来源链接');
  });
  await t('escapeHtml：XSS 防线', () => {
    assert.strictEqual(X.escapeHtml('<script>&"\''), '&lt;script&gt;&amp;&quot;&#39;');
  });

  console.log('== 流式导出（真实文件） ==');
  await t('exportCsv 流式：1 万条行数正确、字段完整', async () => {
    const rows = []; for (let i = 0; i < 10000; i++) rows.push(mkRow(i));
    const out = path.join(tmpDir, 'full.csv');
    const r = await X.exportCsv(rows, out, ['site', 'uploader', 'name', 'path', 'size', 'mtime', 'kind', 'hasText', 'srcUrl']);
    const text = fs.readFileSync(out, 'utf8');
    const lines = text.split('\n').filter(Boolean);
    assert.strictEqual(lines.length, 10001, '头+1 万行: ' + lines.length);
    assert.ok(lines[0].includes('site') && lines[0].includes('srcUrl'), '表头');
    const first = lines[1].split(',');
    assert.ok(first.some(c => c.includes('站点0')), '数据列');
    assert.strictEqual(r.count, 10000, '返回计数');
  });
  await t('exportJson 流式：1 万条 JSON.parse 通过（合法 JSON）', async () => {
    const rows = []; for (let i = 0; i < 10000; i++) rows.push(mkRow(i));
    const out = path.join(tmpDir, 'full.json');
    await X.exportJson(rows, out, ['site', 'uploader', 'name', 'path', 'size', 'mtime', 'kind', 'hasText', 'srcUrl']);
    const arr = JSON.parse(fs.readFileSync(out, 'utf8'));
    assert.strictEqual(arr.length, 10000);
    assert.strictEqual(arr[9999].srcUrl, 'https://example.com/p/9999');
    assert.strictEqual(arr[5000].kind, 'video');
  });
  await t('1 万条流式导出堆增量有界（<40MB，不 build 全量大字符串）', async () => {
    const rows = []; for (let i = 0; i < 10000; i++) rows.push(mkRow(i));
    global.gc && global.gc();
    const h0 = process.memoryUsage().heapUsed;
    const out = path.join(tmpDir, 'mem.csv');
    await X.exportCsv(rows, out, ['site', 'uploader', 'name', 'path', 'size', 'mtime', 'kind', 'hasText', 'srcUrl']);
    const delta = process.memoryUsage().heapUsed - h0;
    assert.ok(delta < 40 * 1024 * 1024, '堆增量 ' + Math.round(delta / 1048576) + 'MB 应 <40MB');
  });
  await t('exportMd：多组条目 MD 落盘（组标题+文件清单）', async () => {
    const groups = [{ site: '站点1', uploader: 'UP2', files: [mkRow(0), mkRow(7)] }];
    const out = path.join(tmpDir, 'lib.md');
    const r = await X.exportMd(groups, out);
    const md = fs.readFileSync(out, 'utf8');
    assert.ok(md.includes('# 站点1 / UP2') && md.includes('视频 7.mp4'), '组+条目');
    assert.strictEqual(r.count, 2);
  });

  console.log('== 导入解析与去重 ==');
  await t('parseBookmarksHtml：浏览器书签 A HREF + 文件夹层级', () => {
    const html = '<!DOCTYPE NETSCAPE-Bookmark-file-1><DL><p><DT><H3>收藏夹</H3><DL><p>' +
      '<DT><A HREF="https://space.bilibili.com/123" ADD_DATE="1700000000">UP 甲</A>' +
      '<DT><A HREF="https://example.com/v/9">视频页</A>' +
      '</DL><p></DL><p>';
    const items = I.parseBookmarksHtml(html);
    assert.strictEqual(items.length, 2, '条目数');
    assert.strictEqual(items[0].url, 'https://space.bilibili.com/123');
    assert.strictEqual(items[0].folder, '收藏夹', '层级归组');
    assert.strictEqual(items[1].title, '视频页');
  });
  await t('parseOpml：outline text/xmlUrl 解析', () => {
    const xml = '<?xml version="1.0"?><opml version="2.0"><body><outline text="A" xmlUrl="https://a.com/feed"/>' +
      '<outline text="嵌套"><outline text="B" xmlUrl="https://b.com/feed"/></outline></body></opml>';
    const items = I.parseOpml(xml);
    assert.strictEqual(items.length, 2, '嵌套也收');
    assert.ok(items.some(x => x.url === 'https://b.com/feed' && x.name === 'B'));
  });
  await t('dedupePlan：按 URL 去重（existing 命中 → skipped）', () => {
    const plan = I.dedupePlan(
      [{ url: 'https://a.com/1', name: '新' }, { url: 'https://a.com/2', name: '旧' }, { url: 'https://a.com/1', name: '批内重复' }],
      new Set(['https://a.com/2'])
    );
    assert.strictEqual(plan.add.length, 1, '只加 1 条');
    assert.strictEqual(plan.add[0].url, 'https://a.com/1');
    assert.strictEqual(plan.skippedExisting.length, 1, '已存在跳过');
    assert.strictEqual(plan.skippedDup.length, 1, '批内重复跳过');
  });
  await t('dedupePlan：URL 规范化（尾斜杠/协议大小写）', () => {
    const plan = I.dedupePlan([{ url: 'HTTPS://A.com/1/' }, { url: 'https://a.com/1' }], new Set());
    assert.strictEqual(plan.add.length, 1, '规范化后批内去重');
  });

  console.log('== 1 万条导出端到端（验收：不 OOM、字段完整、常见工具可读） ==');
  await t('CSV 可被标准解析（首行表头=列名，末行列数一致）', async () => {
    const rows = []; for (let i = 0; i < 5000; i++) rows.push(mkRow(i));
    const out = path.join(tmpDir, 'check.csv');
    await X.exportCsv(rows, out, ['site', 'name', 'srcUrl']);
    const lines = fs.readFileSync(out, 'utf8').split('\n').filter(Boolean);
    assert.strictEqual(lines[0], 'site,name,srcUrl');
    const last = lines[lines.length - 1];
    assert.ok(/https:\/\/example\.com\/p\/\d+$/.test(last) || /"/.test(last), '末行含 srcUrl');
  });

  console.log('== 复审回归（2026-12-29）：normUrl query 大小写 / OPML 属性词边界 / 书签 HREF 位置 / 流写错误不崩进程 ==');
  await t('normUrl 只小写 authority，query/hash 大小写保留', () => {
    assert.strictEqual(I.normUrl('https://Example.com?Foo=Bar'), 'https://example.com?Foo=Bar');
    assert.strictEqual(I.normUrl('https://Example.com#FragMent'), 'https://example.com#FragMent');
    assert.strictEqual(I.normUrl('HTTPS://EXAMPLE.COM/Path?K=V#H'), 'https://example.com/Path?K=V#H');
  });
  await t('parseOpml 属性匹配有词边界（context 不误当 text）', () => {
    const items = I.parseOpml('<outline context="ctx" xmlUrl="https://a.com/rss" text="真名"/>');
    assert.strictEqual(items[0].name, '真名');
  });
  await t('parseBookmarksHtml HREF 非首属性/小写标签都能解析', () => {
    const a = I.parseBookmarksHtml('<DT><A ADD_DATE="123" HREF="https://x.com/v/1">标题</A>');
    assert.strictEqual(a.length, 1); assert.strictEqual(a[0].url, 'https://x.com/v/1');
    const b = I.parseBookmarksHtml('<a href="https://x.com/">t</a>');
    assert.strictEqual(b.length, 1);
  });
  await t('流写目标不可写 → {ok:false} 不崩进程（全平台：把已存在目录当文件写，EISDIR/EPERM）', async () => {
    // 原用 'Z:\\no-such-dir\\...' 在 ubuntu runner 上只是普通相对文件名 → 可写，CI 假红（v0.7.0 首跑实锤）；
    // 用已存在目录作写目标，win/linux/macOS 均必失败且无盘符/路径语义假设
    const r = await X.exportCsv([{ a: 1 }], tmpDir, ['a']);
    assert.strictEqual(r.ok, false);
    assert.ok(r.reason && r.reason.length > 0, '带原因');
  });

  console.log('\n===== V07-06 导出/导入 ' + pass + '/' + (pass + fail) + ' =====');
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS:', e.message); console.log('===== V07-06 导出/导入 0/1 (HARNESS FAIL) ====='); process.exit(1); });
