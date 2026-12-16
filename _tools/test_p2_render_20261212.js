// P2 渲染误操作组阻断测试（2026-12-12 v0.4.4 审查第三批）：
// ① 多选取消勾选失效 ② loadSubs 不重绘订阅主页 ③ 守护台删帖按站点误报
// ④ 模型下载 ok:false 谎报完成 ⑤ 文稿搜索残留+50 截断静默
// ⑥ 扫描 symlink/损坏文章目录当扫全误摘索引
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
const T = (name, fn) => { try { fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const aT = async (name, fn) => { try { await fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };

const html = require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'index.html')) + require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'ui.js')) + require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'ui.css'))   ; // S5a
const extractFn = (name, endMarker) => {
  const start = html.indexOf('function ' + name + '(');
  assert.ok(start >= 0, '找不到 ' + name);
  const end = html.indexOf(endMarker, start);
  assert.ok(end > start, name + ' 结束标记缺失');
  return html.slice(start, end);
};

(async () => {
  // ---------- ① 多选取消 ----------
  T('多选：onchange 传 this.checked 而非 this', () => {
    assert.ok(html.includes("toggleLibSel('${escAttr(f.path)}',this.checked,this)"), '应传 this.checked');
    assert.ok(!html.includes("toggleLibSel('${escAttr(f.path)}',this,this)"), '不得传 this 元素');
  });
  T('多选：toggleLibSel 勾选加入、取消移除、非布尔真值不加入', () => {
    const libSelSet = new Set();
    const syncLibBulk = () => {};
    const toggleLibSel = eval(extractFn('toggleLibSel', '\n}\n// P1④ 组头') + '\n}\ntoggleLibSel;');
    toggleLibSel('/a.mp4', true, null);
    toggleLibSel('/b.mp4', true, null);
    toggleLibSel('/a.mp4', false, null);   // 取消勾选
    assert.deepStrictEqual([...libSelSet], ['/b.mp4'], '已取消文件不得留在批量删除集');
    toggleLibSel('/c.mp4', {}, null);      // 旧 bug 形态：元素对象恒真
    assert.ok(!libSelSet.has('/c.mp4'), '非布尔 true 不得加入');
  });

  // ---------- ② loadSubs 重绘订阅主页 ----------
  T('loadSubs：renderSubs 补订阅主页重绘（仅主页视图、不打断组内）', () => {
    const seg = extractFn('renderSubs', '\n}\n\n// #70②');
    assert.ok(/libView === 'subs'/.test(seg) && /renderLibrary\(\)/.test(seg), '主页视图应重绘');
    assert.ok(/libGroup/.test(seg), '组内浏览不打断');
    const load = extractFn('loadSubs', '\n}\n// 侧栏角标');
    assert.ok(/renderSubs\(\)/.test(load), 'loadSubs 走 renderSubs');
  });

  // ---------- ③ 守护台删帖精确匹配 ----------
  T('守护台：不再按站点整片打删帖标', () => {
    assert.ok(!html.includes('goneKeys'), 'goneKeys 站点集应移除');
    assert.ok(!html.includes('dashSiteKey'), 'dashSiteKey 应移除');
    assert.ok(html.includes('dashFileGone(it, goneSubs, gonePaths)'));
  });
  T('守护台：dashFileGone 精确判定（同站未删不误报）', () => {
    const dashFileGone = eval(extractFn('dashFileGone', '\n}\nfunction transDuration') + '\n}\ndashFileGone;');
    const goneSubs = [{ id: 's1', sourceDeleted: 1, gone: ['BV1gone1234'] }];
    const paths = new Set(['/lib/bilibili/upA/标题 [BV1gone1234].mp4']);
    // gone id 命中本地文件
    assert.strictEqual(dashFileGone({ f: { path: '/lib/bilibili/upA/标题 [BV1gone1234].mp4', name: '标题 [BV1gone1234].mp4' } }, goneSubs, paths), true);
    // 同站点、其他作者、未删：旧实现误报，新实现不标
    assert.strictEqual(dashFileGone({ g: { site: 'bilibili' }, f: { path: '/lib/bilibili/upB/x.mp4', name: 'x.mp4', src: { subId: 's2', url: 'https://www.bilibili.com/video/BV1alive999' } } }, goneSubs, paths), false);
    // 同订阅但未删条目不标
    assert.strictEqual(dashFileGone({ f: { path: '/lib/bilibili/upA/y.mp4', name: 'y.mp4', src: { subId: 's1', url: 'https://www.bilibili.com/video/BV1alive999' } } }, goneSubs, paths), false);
    // 来源 URL 命中 gone id
    assert.strictEqual(dashFileGone({ f: { path: '/z.mp4', name: 'z.mp4', src: { subId: 's1', url: 'https://www.bilibili.com/video/BV1gone1234' } } }, goneSubs, paths), true);
    // 文章 status=deleted 精确标
    assert.strictEqual(dashFileGone({ f: { path: '/a', name: 'a', article: { status: 'deleted' } } }, [], new Set()), true);
    assert.strictEqual(dashFileGone({ f: { path: '/a', name: 'a', article: { status: 'ok' } } }, goneSubs, paths), false);
    // 过短 id 不子串误报
    assert.strictEqual(dashFileGone({ f: { path: '/123.mp4', name: '123.mp4', src: { subId: 's1', url: 'https://x/123' } } },
      [{ id: 's1', sourceDeleted: 1, gone: ['123'] }], new Set()), false);
  });

  // ---------- ④ 模型下载 ok:false ----------
  T('模型下载：dlModel 与一键下载都检查 ok:false，不谎报完成', () => {
    const dl = extractFn('dlModel', '\n}\nasync function cancelDlModel');
    assert.ok(/r\.ok === false/.test(dl) && dl.indexOf('r.ok === false') < dl.indexOf('模型下载完成'), 'ok:false 须在完成 toast 前拦截');
    const rec = extractFn('downloadRecommendedModel', '\n}\nasync function saveSubOpts');
    assert.ok(/r\.ok === false/.test(rec) && rec.indexOf('r.ok === false') < rec.indexOf('已下载 ✓'), '一键下载同口径');
  });

  // ---------- ⑤ 文稿搜索残留+截断 ----------
  T('文稿搜索：新查询先清旧命中、51 探针判截断、横幅显形、错误清残留', () => {
    const seg = extractFn('setLibKw', '\n}\n\n// 本地图片');
    const clearAt = seg.indexOf('_txtHits = {}; _txtTrunc = false;');
    assert.ok(clearAt >= 0 && clearAt < seg.indexOf('renderLibrary();'), '渲染前清残留');
    assert.ok(seg.includes('textSearch(q, 51)'), '多探 1 条');
    assert.ok(seg.includes('_txtTrunc = all.length > 50'), '截断判定');
    assert.ok(seg.includes('all.slice(0, 50)'), '只展示 50');
    assert.ok(/catch \(e\) \{ if \(libKw === q\) \{ _txtHits = \{\}/.test(seg), '失败清残留');
    assert.ok(html.includes('文稿命中过多') && html.includes('只展示前 50 条'), '截断横幅文案');
    assert.ok((html.match(/_scanWarn\+_txtWarn/g) || []).length >= 5, '各列表分支都带截断横幅');
    assert.ok(!html.includes('_txtWarn+_txtWarn'), '横幅不重复');
  });

  // ---------- ⑥ 扫描完整性 ----------
  const library = require('../app/lib/library');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-p2render-'));
  const mkLib = name => {
    const root = path.join(tmp, name);
    fs.mkdirSync(path.join(root, 'bilibili', 'upA'), { recursive: true });
    fs.writeFileSync(path.join(root, 'bilibili', 'upA', 'v1.mp4'), 'x');
    return root;
  };
  const scanOf = async root => { library.configure({ outDir: root, sourceGet: null }); return library.scan(); };

  await aT('扫描：正常库 complete=true', async () => {
    const r = await scanOf(mkLib('normal'));
    assert.strictEqual(r.complete, true);
    assert.strictEqual(r.totalFiles, 1);
  });

  await aT('扫描：symlink 目录/媒体/断链标不完整，非媒体文件链接不误标', async () => {
    const outside = path.join(tmp, 'outside');
    fs.mkdirSync(outside, { recursive: true });
    fs.writeFileSync(path.join(outside, 'hidden.mp4'), 'x');
    fs.writeFileSync(path.join(outside, 'note.txt'), 'x');
    const tryLink = (target, link, type) => { try { fs.symlinkSync(target, link, type); return true; } catch (e) { return false; } };

    let root = mkLib('linkdir');
    if (tryLink(outside, path.join(root, 'bilibili', 'linked'), 'junction')) {
      const r = await scanOf(root);
      assert.strictEqual(r.complete, false, 'symlink 目录不得当扫全');
      assert.strictEqual(r.truncatedBy, 'symlink');
    } else console.log('SKIP | symlink 目录（平台无权限）');

    root = mkLib('linkmedia');
    if (tryLink(path.join(outside, 'hidden.mp4'), path.join(root, 'bilibili', 'upA', 'linked.mp4'), 'file')) {
      const r = await scanOf(root);
      assert.strictEqual(r.complete, false, 'symlink 媒体不得当扫全');
    } else console.log('SKIP | symlink 文件（平台无权限）');

    root = mkLib('linkbroken');
    if (tryLink(path.join(outside, 'gone.mp4'), path.join(root, 'bilibili', 'upA', 'broken.mp4'), 'file')) {
      const r = await scanOf(root);
      assert.strictEqual(r.complete, false, '断链不得当扫全（原索引可能在链接路径下）');
    } else console.log('SKIP | 断链（平台无权限）');

    root = mkLib('linktxt');
    if (tryLink(path.join(outside, 'note.txt'), path.join(root, 'bilibili', 'upA', 'note.txt'), 'file')) {
      const r = await scanOf(root);
      assert.strictEqual(r.complete, true, '非媒体文件链接不误标不完整');
    } else console.log('SKIP | txt 链接（平台无权限）');
  });

  await aT('扫描：损坏文章目录标不完整，好文章/非文章 html 目录不误标', async () => {
    let root = mkLib('brokenart');
    const art = path.join(root, 'weixin', '公众号A', '文章1');
    fs.mkdirSync(path.join(art, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(art, 'index.html'), '<html>');
    fs.writeFileSync(path.join(art, 'meta.json'), '{损坏');
    fs.writeFileSync(path.join(art, 'assets', 'img1.jpg'), 'x');
    let r = await scanOf(root);
    assert.strictEqual(r.complete, false, 'meta 双坏不得当扫全摘索引');
    assert.strictEqual(r.truncatedBy, 'article');

    root = mkLib('goodart');
    const art2 = path.join(root, 'weixin', '公众号A', '文章1');
    fs.mkdirSync(path.join(art2, 'assets'), { recursive: true });
    fs.writeFileSync(path.join(art2, 'index.html'), '<html>');
    fs.writeFileSync(path.join(art2, 'meta.json'), JSON.stringify({ kind: 'keepsake-article', title: '文章1' }));
    fs.writeFileSync(path.join(art2, 'assets', 'img1.jpg'), 'x');
    r = await scanOf(root);
    assert.strictEqual(r.complete, true, '好文章不误标');
    assert.strictEqual(r.groups.reduce((a, g) => a + g.articleCount, 0), 1, '文章条目在');

    root = mkLib('notart');
    const web = path.join(root, 'misc', 'site', 'page');
    fs.mkdirSync(web, { recursive: true });
    fs.writeFileSync(path.join(web, 'index.html'), '<html>');
    fs.writeFileSync(path.join(web, 'meta.json'), JSON.stringify({ kind: 'other' }));
    fs.writeFileSync(path.join(web, 'pic.jpg'), 'x');
    r = await scanOf(root);
    assert.strictEqual(r.complete, true, '非文章 html 目录正常深入、不误标');
  });

  T('扫描：不完整时上层不摘索引（main prune 口径未被冲掉）', () => {
    const main = require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'main.js'));
    assert.ok(main.includes('prune: r.complete !== false'), 'complete=false 必须跳过全量摘除');
  });

  console.log(`----\np2-render: ${pass}/${pass + fail} 通过`);
  process.exit(fail ? 1 : 0);
})();
