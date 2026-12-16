#!/usr/bin/env node
// evals: 2026-12-14 全修清单回归（P1×1/spec半兑现×2/P2×7/P3×多）
// 每条对应清单条目；纯 Node 离线，静态断言 + 纯函数实测。
'use strict';
const fs = require('fs');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');
const ROOT = path.join(__dirname, '..');
const idx = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8') + fs.readFileSync(path.join(ROOT, 'app/ui.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'app/ui.css'), 'utf8');   // S5a
const main = fs.readFileSync(path.join(ROOT, 'app/main.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'app/lib/ipc_settings.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'app/lib/ipc_mcp.js'), 'utf8');
let pass = 0, fail = 0;
const ok = (name, cond) => { if (cond) pass++; else { fail++; console.log('FAIL', name); } };
const has = (name, s, src = idx) => ok(name, src.includes(s));
const hasnt = (name, s, src = idx) => ok(name, !src.includes(s));

// ---- P1 MCP argKeys 转义 + 同类数值强制 ----
has('P1 argKeys esc', 'c.argKeys.map(k => esc(ARG_CN[k] || String(k)))');
hasnt('P1 argKeys 裸拼', 'ARG_CN[k] || k)');
has('P1 c.ms 数值强制', 'Number.isFinite(Number(c.ms))');
has('P1 dlChip pct 数值强制', 'Math.round(Number(c.pct))');

// ---- spec① 发帖时间数据源 ----
const queue = require(path.join(ROOT, 'app/lib/queue.js'));
const meta = queue.parseMetaLine('KEEPSAKE_META\tBV1xx\t20260102\t1767225600\t123.45');
ok('spec1 META 解析', meta && meta.uploadDate === '20260102' && meta.timestamp === 1767225600 && meta.dur === 123.5);
ok('spec1 META 假日期丢弃', queue.parseMetaLine('KEEPSAKE_META\tBV1\t20251340\tNA\tNA') === null);
ok('spec1 META 非META行 null', queue.parseMetaLine('[download] 50%') === null);
ok('spec1 metaForFile 分P剥尾缀', (queue.metaForFile('/x/标题 [BV1xx_p2].mp4', { BV1xx: meta }) || {}).uploadDate === '20260102');
ok('spec1 metaPrintArgs 含 upload_date', queue.metaPrintArgs().join(' ').includes('%(upload_date)s'));
has('spec1 buildSnap 写 uploadDate', 'snap.uploadDate = meta.uploadDate', main);
has('spec1 info-json 兜底', 'matchInfoForFile(f, it._infoFiles', main);
has('spec1 抽屉 YYYYMMDD 归一', "raw.trim().slice(0, 4) + '-' + raw.trim().slice(4, 6)");
// postTimeTxt 实测（vm 抽函数）
{
  const i = idx.indexOf('function postTimeTxt(');
  let d = 0, j = idx.indexOf('{', i), end = -1;
  for (let k = j; k < idx.length; k++) { if (idx[k] === '{') d++; else if (idx[k] === '}' && --d === 0) { end = k; break; } }
  const ctx = {}; vm.createContext(ctx);
  vm.runInContext(idx.slice(i, end + 1), ctx);
  ok('spec1 postTimeTxt uploadDate 显示', ctx.postTimeTxt({ src: { snap: { uploadDate: '20260102' } } }).startsWith('2026-01-02'));
  ok('spec1 postTimeTxt 无源显未记录', ctx.postTimeTxt({ src: { snap: {} } }).includes('未记录'));
}

// ---- spec② 每文件各自封面/时长 ----
has('spec2 逐文件 updateSnap', 'source.updateSnap([f], snap)', main);
hasnt('spec2 全文件共用 snap', 'source.updateSnap(files, snap)', main);
has('spec2 图集每张自封面', 'snap.cover = f', main);
has('spec2 任务级封面仅单视频', 'vids.length === 1 && it.coverPath', main);
has('spec2 逐文件抽帧', 'extractThumb(f)', main);
has('spec2 逐文件时长探测', 'probeDuration(f)', main);

// ---- P2 nfo URL 清洗 fragment + auth_key ----
const medialib = require(path.join(ROOT, 'app/lib/medialib.js'));
ok('P2 nfo fragment 剥', medialib.cleanSourceUrl('https://example.com/v?id=1#access_token=abc') === 'https://example.com/v?id=1');
ok('P2 nfo auth_key 剥', !medialib.cleanSourceUrl('https://example.com/v?auth_key=abc&id=1').includes('auth_key'));
ok('P2 nfo access_key 剥', !medialib.cleanSourceUrl('https://example.com/v?access_key=abc').includes('access_key'));
ok('P2 nfo xsec_token 剥', !medialib.cleanSourceUrl('https://example.com/v?xsec_token=abc').includes('xsec'));
ok('P2 nfo 正常参数保留', medialib.cleanSourceUrl('https://www.bilibili.com/video/BV1?p=2').includes('p=2'));

// ---- P2 封面拉取总超时（慢重定向链不重置时钟）----
(async () => {
  const ng = require(path.join(ROOT, 'app/lib/netguard.js'));
  let hops = 0;
  const slowGet = (url, opts, cb) => {
    hops++;
    const req = new EventEmitter(); req.destroy = () => {}; req.setTimeout = () => {};
    setTimeout(() => {
      const res = new EventEmitter();
      res.statusCode = 302; res.headers = { location: 'https://cdn.example.com/next' + hops + '.jpg' }; res.resume = () => {};
      cb(res);
    }, 120);
    return req;
  };
  const t0 = Date.now();
  let err = null;
  try {
    await ng.fetchPublicImageDataUrl('https://cdn.example.com/cover.jpg',
      { timeoutMs: 300, lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }], getImpl: slowGet });
  } catch (e) { err = e; }
  ok('P2 封面总超时跨跳生效', !!err && /总超时/.test(err.message) && Date.now() - t0 < 900);

  // ---- P2 evals 登记门禁 ----
  const reg = fs.readFileSync(path.join(ROOT, '_tools/check_test_registry.js'), 'utf8');
  ok('P2 门禁认 evals_*', reg.includes('evals_.*'));
  const testing = fs.readFileSync(path.join(ROOT, 'docs/TESTING.md'), 'utf8');
  for (const n of ['security', 'frontend', 'backend', 'cross'])
    ok('P2 evals_bughunt_' + n + ' 已登记', testing.includes('_tools/evals_bughunt_' + n + '.js'));
  ok('P2 本 evals 已登记', testing.includes('_tools/evals_fullfix_20261214.js'));
  const unit = fs.readFileSync(path.join(ROOT, '_tools/test_unit.js'), 'utf8');
  ok('P2 test_unit 无硬编码绕过', !unit.includes("rows.push({ path: '_tools/evals"));

  // ---- P2 pycache 入库删除 + gitignore ----
  const gi = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8');
  ok('P2 gitignore __pycache__', gi.includes('__pycache__/') && gi.includes('*.pyc'));
  ok('P2 pyc 不在 git 索引', !require('child_process').execSync('git ls-files', { cwd: ROOT, encoding: 'utf8' }).includes('.pyc'));   // 本地再生字节码被 gitignore 挡住即可，不要求磁盘无文件

  // ---- P2 CSS 硬编码 #007aff 改令牌（定义处除外）----
  const cssUses = idx.split('\n').filter(l => l.includes('#007aff') && !/--(acc|info):/.test(l));
  ok('P2 #007aff 仅令牌定义', cssUses.length === 0);
  has('P2 switch 令牌', '.ks-switch.on { background:var(--acc-solid); }');

  // ---- P2 设置 IPC 落盘失败不热生效 ----
  for (const fn of ['setCookieBrowser(r.cookieBrowser)', 'setBiliLine(r.biliLine)', 'setAutoCbz(r.autoCbz)',
                    'setMediaLibMode(r.mediaLibMode)', 'setDanmaku(r.biliDanmaku)', 'applyClipboardWatch(r.clipboardWatch)']) {
    const at = main.indexOf(fn);
    const before = main.slice(Math.max(0, at - 220), at);
    ok('P2 热生效前查落盘 ' + fn.split('(')[0], at > 0 && before.includes('_saveOk === false'));
  }

  // ---- P2 两处失败静默显形 ----
  const qsrc = fs.readFileSync(path.join(ROOT, 'app/lib/queue.js'), 'utf8');
  has('P2 medialib errors 显形', '_mediaLibErrors', qsrc);
  has('P2 danmaku 写盘隔离显形', '_danmakuErrors', qsrc);
  has('P2 mcp recent 仅 ENOENT 空', "e.code === 'ENOENT'", main);

  // ---- P3 测试写回仓库 ----
  const tl = fs.readFileSync(path.join(ROOT, '_tools/test_timeline.js'), 'utf8');
  ok('P3 timeline 写临时目录', tl.includes('mkdtempSync') && !tl.includes("writeFileSync(path.join(__dirname, '_tl_sandbox.js')"));
  ok('P3 _tl_sandbox 不在仓库', !fs.existsSync(path.join(ROOT, '_tools/_tl_sandbox.js')));

  // ---- P3 抽帧残图重抽 ----
  has('P3 抽帧校验 JPEG 魔数', 'thumbOk', main);
  has('P3 坏残图删除', 'fs.unlinkSync(out)', main);
  has('P3 backfill 残图不算封面', 'fs.statSync(rec.snap.cover).size > 512', main);

  // ---- P3 premieredOf 年份绕过 ----
  ok('P3 premiered 1800 拒', medialib.premieredOf('18000101') === null);
  ok('P3 premiered 9999 拒', medialib.premieredOf('99990101') === null);
  ok('P3 premiered 正常过', medialib.premieredOf('20260102') === '2026-01-02');

  // ---- P3 gallery-dl 形态误认 ----
  const identify = require(path.join(ROOT, 'app/lib/identify.js'));
  ok('P3 evilpixiv 不误认', identify.classify('https://evilpixiv.net/users/1').engine !== 'gallery-dl');
  ok('P3 pixiv.net.evil.com 不误认', identify.classify('https://pixiv.net.evil.com/users/1').engine !== 'gallery-dl');
  ok('P3 路径含域名不误认', identify.classify('https://example.com/pixiv.net/x').engine !== 'gallery-dl');
  ok('P3 真 pixiv 仍认', identify.classify('https://www.pixiv.net/artworks/1').engine === 'gallery-dl');
  const subs = require(path.join(ROOT, 'app/lib/subs.js'));
  ok('P3 danbooru 登录页非订阅', subs.classify('https://danbooru.donmai.us/login') === null);
  ok('P3 danbooru 单帖非订阅', subs.classify('https://danbooru.donmai.us/posts/123') === null);
  ok('P3 danbooru 搜索是订阅', !!(subs.classify('https://danbooru.donmai.us/posts?tags=cat') || {}).kind);
  ok('P3 gelbooru 单帖非订阅', subs.classify('https://gelbooru.com/index.php?page=post&s=view&id=1') === null);
  ok('P3 gelbooru 列表是订阅', !!(subs.classify('https://gelbooru.com/index.php?page=post&s=list&tags=cat') || {}).kind);
  ok('P3 yande 登录非订阅', subs.classify('https://yande.re/user/login') === null);
  ok('P3 tumblr 单帖非订阅', subs.classify('https://www.tumblr.com/blog/foo/123456') === null);

  // ---- P3 规范轴/空态/双列/02/11 ----
  has('P3 01 空态上手入口', '还没有订阅，也没有归档');
  has('P3 06 空态显形（详情区已取消，空态在队列）', '队列空空如也');
  has('P3 10/13 双列行向序', "columns:[['set-asr','set-ai','set-mcplog'],['set-automation','set-mcp','set-bridge']]");
  has('P3 02 空订阅显本地归档', '本地已有 ${localN} 件归档');
  has('P3 11 小红书口径冲突标注', '口径冲突·标注保留');

  console.log(`\nfullfix evals: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
