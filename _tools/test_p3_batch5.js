#!/usr/bin/env node
// 审查第五批 P3 阻断测试（25 条中安全 3 条第二批、CI 3 条第三批已做，本文件覆盖剩余 19 条
// + 对已做 6 条做存在性核对断言）。确定性、离线、只写临时目录。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-p3b5-'));
let passed = 0;
async function t(name, fn) {
  try { await fn(); passed++; console.log('PASS ' + name); }
  catch (e) { console.error('FAIL ' + name + '\n  ' + (e && e.stack || e)); process.exitCode = 1; }
}
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

(async () => {
  // ---------- 渲染 4 ----------
  const idx = read('app/index.html')+ read('app/ui.js') + read('app/ui.css')   ; // S5a：index 拆分拼接
  const main = read('app/main.js');
  await t('渲染 page-adv 已删不再解引用', () => {
    assert.ok(!/getElementById\('page-adv'\)/.test(idx), '不得再解引用 page-adv');
    assert.ok(!/#page-adv::before/.test(idx), '死 CSS 应清');
  });
  await t('渲染 任务筛选高亮 .on 随切换移动', () => {
    const seg = idx.slice(idx.indexOf('function p2TaskView'), idx.indexOf('function p2TaskView') + 700);
    assert.ok(/classList\.toggle\('on', on\)/.test(seg), 'p2TaskView 必须切 .on 高亮');
    assert.ok(/aria-pressed/.test(seg));
  });
  await t('渲染 addUrls 只清空未改动的提交内容', () => {
    assert.ok(/cur\.value === submittedValue/.test(idx), 'accepted 须比对提交值（复审第三批：重查当前节点比对）');
    assert.ok(!/const accepted = \(\) => \{ if \(srcEl\) srcEl\.value = ''/.test(idx), '旧无条件清空不得残留');
  });
  await t('渲染 escAttr 转义换行（onclick 单引号字符串不被打断）', () => {
    const m = /function escAttr\(s\) \{[\s\S]*?\n\}/.exec(idx);
    assert.ok(m, 'escAttr 存在');
    const escAttr = eval('(' + m[0].replace('function escAttr', 'function') + ')');
    const out = escAttr("a\nb\r\nc'd\\e");
    assert.ok(!/[\n\r]/.test(out), '输出不得含字面换行: ' + JSON.stringify(out));
    assert.strictEqual(eval("'" + out + "'"), "a\nb\nc'd\\e", 'JS 字符串求值应还原原值');
    assert.ok(!/[\u2028\u2029]/.test(escAttr('x\u2028y\u2029z')));
  });

  // ---------- 引擎 6 ----------
  const urlnorm = require(path.join(APP, 'lib/urlnorm'));
  await t('引擎 urlnorm 裸域名不拼末字符', () => {
    assert.strictEqual(urlnorm.normalize('bilibili.com'), 'bilibili.com/');
    assert.strictEqual(urlnorm.normalize('https://www.bilibili.com'), 'bilibili.com/');
    assert.strictEqual(urlnorm.normalize('example.com?x=1'), urlnorm.normalize('https://example.com/?x=1'));
    assert.ok(urlnorm.samePage('bilibili.com', 'https://www.bilibili.com/'));
  });
  await t('引擎 urlnorm 只小写 host，path/query 大小写敏感不误判', () => {
    assert.notStrictEqual(urlnorm.normalize('https://www.bilibili.com/video/BV1AbC'),
      urlnorm.normalize('https://www.bilibili.com/video/BV1abc'));
    assert.strictEqual(urlnorm.normalize('HTTPS://Space.Bilibili.COM/123'),
      urlnorm.normalize('http://space.bilibili.com/123'));
    assert.ok(!urlnorm.samePage('https://v.douyin.com/AbC123/', 'https://v.douyin.com/abc123'));
  });
  await t('引擎 pushThrottled 尾随更新不丢失', async () => {
    const { DownloadQueue } = require(path.join(APP, 'lib/queue'));
    let pushes = 0;
    const q = new DownloadQueue(() => { pushes++; });
    q.pushThrottled();               // 立即推 1
    q.pushThrottled();               // 节流窗内，排尾随
    q.pushThrottled();
    assert.strictEqual(pushes, 1);
    await new Promise(r => setTimeout(r, 500));
    assert.strictEqual(pushes, 2, '尾随必须补推一次，实际 ' + pushes);
  });
  await t('引擎 source.record 重记不覆盖 snap', () => {
    const source = require(path.join(APP, 'lib/source'));
    const dir = path.join(tmp, 'src1'); fs.mkdirSync(dir, { recursive: true });
    source.configure({ file: path.join(dir, 'idx.json'), manifestFile: path.join(dir, 'mf.json'), outDir: dir, debounceMs: 0 });
    const f = path.join(dir, 'a.mp4');
    source.record([f], { url: 'https://x.com/1', via: 'task', title: 't' });
    source.updateSnap([f], { cover: 'c.jpg', text: '文案' });
    source.record([f], { url: 'https://x.com/1', via: 'task', title: 't2' });   // 重记（重试/补下）
    assert.deepStrictEqual(source.get(f).snap, { cover: 'c.jpg', text: '文案' });
    assert.strictEqual(source.get(f).title, 't2');
  });
  await t('引擎 strategy 失败打断成功连击', () => {
    const strategy = require(path.join(APP, 'lib/strategy'));
    strategy.configure({ stateFile: path.join(tmp, 'strategy.json') });
    const url = 'https://streak-test.example.com/x';
    strategy.reportFailure(url, true);            // level 1
    const lv = strategy.forUrl(url).level;
    assert.ok(lv >= 1);
    strategy.reportSuccess(url); strategy.reportSuccess(url);   // 连击 2
    strategy.reportFailure(url, false);           // 失败应清零连击（非限流不升档）
    strategy.reportSuccess(url);                  // 若不清零此处连击=3 降档
    assert.strictEqual(strategy.forUrl(url).level, lv, '失败后单次成功不得降档');
    strategy.reportSuccess(url); strategy.reportSuccess(url);   // 真连击 3
    assert.strictEqual(strategy.forUrl(url).level, lv - 1, '连续 3 次成功才降档');
  });
  await t('引擎 classify YouTube 单视频不当频道', () => {
    const subs = require(path.join(APP, 'lib/subs'));
    assert.strictEqual(subs.classify('https://www.youtube.com/watch?v=dQw4w9WgXcQ'), null);
    assert.strictEqual(subs.classify('https://www.youtube.com/shorts/abc123'), null);
    assert.strictEqual(subs.classify('https://youtu.be/dQw4w9WgXcQ'), null);
    assert.strictEqual(subs.classify('https://www.youtube.com/@somechannel').kind, 'youtube');
    assert.strictEqual(subs.classify('https://www.youtube.com/@somechannel/videos').kind, 'youtube');
    assert.strictEqual(subs.classify('https://www.youtube.com/channel/UC1234567890').kind, 'youtube');
    assert.strictEqual(subs.classify('https://www.youtube.com/c/SomeName').kind, 'youtube');
  });
  await t('引擎 observe 计数单口径（main 不逐条双计）', () => {
    assert.ok(!/observeFreshCount = \(real\.observeFreshCount \|\| 0\) \+ 1/.test(main),
      'main 回调不得逐条加 observeFreshCount');
    assert.ok(/recordObserveFresh\(sub\.id, observePendingIds\)/.test(read('app/lib/subs.js')),   // P3 第六批：只计待批准非文字条目、按 id 去重
      'subs.checkSub 唯一计数点保留');
  });

  // ---------- 持久化 9 ----------
  await t('持久化 扫描不完整标记 + textindex 不误摘', async () => {
    const library = require(path.join(APP, 'lib/library'));
    const textindex = require(path.join(APP, 'lib/textindex'));
    const dir = path.join(tmp, 'lib1'); fs.mkdirSync(path.join(dir, 'bilibili', 'UP主A'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'bilibili', 'UP主A', '视频1.mp4'), 'x');
    fs.writeFileSync(path.join(dir, 'bilibili', 'UP主A', '视频1.txt'), '量子计算文稿内容');
    library.configure({ outDir: dir });
    const r1 = await library.scan();
    assert.strictEqual(r1.complete, true);
    textindex.configure({ file: path.join(tmp, 'ti1.json') });
    const media = path.join(dir, 'bilibili', 'UP主A', '视频1.mp4');
    textindex.reindex([{ path: media, title: '视频1', up: 'UP主A' }]);
    assert.strictEqual(textindex.stats().docs, 1);
    // 扫描不完整（目录不可达）→ complete=false，prune=false 不摘
    library.configure({ outDir: path.join(tmp, '不存在的目录') });
    const r2 = await library.scan();
    assert.strictEqual(r2.complete, false);
    textindex.reindex([], { prune: r2.complete !== false });
    assert.strictEqual(textindex.stats().docs, 1, '不完整扫描不得误摘索引');
    // 完整扫描 + 空 entries → 正常摘除
    textindex.reindex([], { prune: true });
    assert.strictEqual(textindex.stats().docs, 0);
    assert.ok(/prune: r\.complete !== false/.test(main), 'main 须按 complete 传 prune');
  });
  await t('持久化 library 两段路径文件名不当 UP主', async () => {
    const library = require(path.join(APP, 'lib/library'));
    const dir = path.join(tmp, 'lib2'); fs.mkdirSync(path.join(dir, 'youtube'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'youtube', '某视频.mp4'), 'x');
    fs.writeFileSync(path.join(dir, '根文件.mp4'), 'x');
    library.configure({ outDir: dir });
    const r = await library.scan();
    const ups = r.groups.map(g => g.uploader);
    assert.ok(!ups.includes('某视频.mp4'), '文件名不得当 UP主: ' + ups.join(','));
    assert.ok(ups.includes('（站点根目录文件）'));
    assert.ok(ups.includes('（根目录文件）'));
  });
  await t('持久化 jsonfile BOM 不判损坏 + .bak 原子切换无残留', () => {
    const jf = require(path.join(APP, 'lib/jsonfile'));
    const f = path.join(tmp, 'bom.json');
    fs.writeFileSync(f, '\ufeff' + JSON.stringify({ a: 1 }), 'utf8');
    assert.deepStrictEqual(jf.readJson(f, {}), { a: 1 });
    assert.ok(fs.existsSync(f), 'BOM 文件不得被隔离');
    jf.atomicWrite(f, JSON.stringify({ a: 2 }));
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(f + '.bak', 'utf8').replace(/^\ufeff/, '')), { a: 1 },
      '.bak 应为上一代完整内容');
    assert.ok(!fs.existsSync(f + '.bak.tmp'), '.bak.tmp 不得残留');
    // Win fsync：r+ 打开（静态核对，Linux 无法复现 Win 句柄语义）
    assert.ok(/openSync\(file, 'r\+'\)/.test(read('app/lib/jsonfile.js')));
  });
  await t('持久化 backup collect null 条目不整包失败', () => {
    const backup = require(path.join(APP, 'lib/backup'));
    const dir = path.join(tmp, 'bk1'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'settings.json'), '\ufeff{"outDir":"/tmp/x"}');
    fs.writeFileSync(path.join(dir, 'subs.json'), JSON.stringify([null, { url: 'https://x.com/a', name: 'A' }, 'junk', 42]));
    const r = backup.collect({ settingsFile: path.join(dir, 'settings.json'), subsFile: path.join(dir, 'subs.json') });
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(r.bundle.subs.length, 1);
    assert.strictEqual(r.counts.subsSkippedInvalid, 3);
    assert.ok(/损坏记录/.test(r.warning || ''), '剔除须显形 warning');
  });
  await t('持久化 backup 绝对 rp 丢弃显形 errors', async () => {
    const backup = require(path.join(APP, 'lib/backup'));
    const bundle = {
      app: 'Keepsake', bundleVersion: 2, settings: {}, subs: [],
      sourceManifest: {
        id1: { url: 'https://x.com/1', files: [{ rp: 'bilibili/UP/a.mp4' }, { rp: 'C:\\Users\\x\\a.mp4' }, { rp: '/abs/a.mp4' }, { rp: '../escape.mp4' }] },
      },
    };
    const out = await backup.apply(bundle, { settingsSetter: () => ({ _saveOk: true }), subsAdd: () => ({ ok: true }), subsUrls: [] });
    assert.strictEqual(out.ok, true);
    assert.strictEqual(out.sourceManifest.id1.files.length, 1);
    assert.ok(out.errors.some(e => /3 个文件路径为绝对路径/.test(e)), 'errors 须显形丢弃数: ' + out.errors.join('|'));
  });
  await t('持久化 URL 清洗剥凭据 + 不前缀误删内容参数', () => {
    const backup = require(path.join(APP, 'lib/backup'));
    const cleaned = backup.cleanUrl('https://user:s3cret@x.com/p?author=me&keynote=1&signal=2&token=abc&utm_source=s&auth=zzz#frag');
    const u = new URL(cleaned);
    assert.strictEqual(u.username, ''); assert.strictEqual(u.password, '');
    assert.strictEqual(u.searchParams.get('author'), 'me');
    assert.strictEqual(u.searchParams.get('keynote'), '1');
    assert.strictEqual(u.searchParams.get('signal'), '2');
    assert.strictEqual(u.searchParams.get('token'), null);
    assert.strictEqual(u.searchParams.get('auth'), null);
    assert.strictEqual(u.searchParams.get('utm_source'), null);
    assert.strictEqual(u.hash, '');
    const source = require(path.join(APP, 'lib/source'));
    const n = new URL(source.normalizeArchiveUrl('https://user:pw@x.com/p?author=me&token=abc'));
    assert.strictEqual(n.username, ''); assert.strictEqual(n.searchParams.get('author'), 'me');
    assert.strictEqual(n.searchParams.get('token'), null);
  });
  await t('持久化 顶层下条目类型清洗不崩（source/textindex）', () => {
    const source = require(path.join(APP, 'lib/source'));
    const dir = path.join(tmp, 'src2'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'idx.json'), JSON.stringify({
      '/a.mp4': { url: 'https://x.com/1', via: 'task', snap: 'bad' },
      '/b.mp4': null, '/c.mp4': 'junk', '/d.mp4': [1, 2],
    }));
    fs.writeFileSync(path.join(dir, 'mf.json'), JSON.stringify({
      id1: { url: 'https://x.com/1', files: 'not-array', capturedAt: 'x' },
      id2: null, id3: { url: 'https://x.com/3', files: [null, { rp: 42 }, { rp: 'ok/a.mp4' }] },
    }));
    source.configure({ file: path.join(dir, 'idx.json'), manifestFile: path.join(dir, 'mf.json'), outDir: dir, debounceMs: 0 });
    assert.strictEqual(source.size(), 1);
    assert.strictEqual(source.get('/a.mp4').snap, undefined);
    assert.strictEqual(source.archiveCount(), 2);
    source.recordArchive(['/a.mp4'], { url: 'https://x.com/1' });   // files 坏类型合并不崩
    source.save(); source.saveManifests();
    const textindex = require(path.join(APP, 'lib/textindex'));
    const ti = path.join(tmp, 'ti2.json');
    fs.writeFileSync(ti, JSON.stringify({
      version: 1,
      docs: { '/a.mp4': { title: 'A', mtime: 1 }, '/b.mp4': null, '/c.mp4': 'junk' },
      index: { '量子': ['/a.mp4', 42, null], 'bad': 'not-array', 'num': 7 },
    }));
    textindex.configure({ file: ti });
    assert.strictEqual(textindex.stats().docs, 1);
    assert.strictEqual(textindex.search('量子').length, 1);
  });
  await t('持久化 collectOutputs 启动对账接线', () => {
    assert.ok(/collectOutputs\(persistedTasks\)/.test(main), 'main 启动须调用 collectOutputs');
    assert.ok(/missingRec/.test(main) && /source\.record\(missingRec/.test(main), '只补缺失索引');
    const { collectOutputs } = require(path.join(APP, 'lib/queue'));
    const f = path.join(tmp, 'done.mp4'); fs.writeFileSync(f, 'x');
    const out = collectOutputs([{ id: 't1', url: 'https://x.com/1', status: 'done', title: 'T', outputFiles: [f, path.join(tmp, 'gone.mp4')] }]);
    assert.deepStrictEqual(out[0].existing, [f]);
    assert.strictEqual(out[0].missing.length, 1);
  });

  // ---------- 已做 6 条核对（安全 3 第二批 / CI 3 第三批）----------
  await t('核对 安全3+CI3 已在前批落地', () => {
    assert.ok(fs.existsSync(path.join(APP, 'lib/netguard.js')), 'SSRF netguard');
    assert.ok(/realpathSync/.test(read('app/lib/main_helpers.js')), '符号链接 realpath 闸');
    assert.ok(fs.existsSync(path.join(APP, 'lib/proxyargs.js')), '代理凭据不进 argv');
    assert.ok(/gh api --paginate/.test(read('.github/workflows/release.yml')), 'publish 分页守卫');
    assert.ok(/meta\.url === url/.test(read('app/lib/autoupdate.js')), 'staged sidecar 版本一致');
    assert.ok(/P3 假绿修复/.test(read('_tools/check_test_registry.js')), '门禁假绿修复');
  });

  console.log(`\np3-batch5: ${passed} PASS${process.exitCode ? ' (有 FAIL)' : ''}`);
})().catch(e => { console.error(e); process.exitCode = 1; });
