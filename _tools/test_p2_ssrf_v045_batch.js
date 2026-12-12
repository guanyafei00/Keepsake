// 第二批阻断测试（2026-12-12 v0.4.5 审查：SSRF 三条 + 安全 P2 第四条）：
// ① 文章引擎页面/图片每跳 netguard + 图片大小上限/超时
// ② RSS feed 每跳 SSRF 闸
// ③ 抖音 info-JSON 直链过闸 + hook 来源校验（nonce tag/域名锁/冻结账本）
// ④ 隐藏窗/登录窗导航白名单/下载拦截/权限全拒与受控窗一致（中央闸）
'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { EventEmitter } = require('events');
const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); console.log('  PASS', name); pass++; }
  catch (e) { console.log('  FAIL', name, '::', e.message); fail++; }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-ssrf-v045-'));

// ---- 假 DNS / 假 https.get（记录调用，断言内网跳根本没发出请求）----
const pubLookup = async host => [{ address: host.includes('v6') ? '2606:4700:4700::1111' : '93.184.216.34', family: host.includes('v6') ? 6 : 4 }];
const privLookup = async () => [{ address: '192.168.1.1', family: 4 }];
function fakeGet(routes, calls) {
  return (url, opts, cb) => {
    calls.push({ url, opts });
    const req = new EventEmitter();
    req.destroy = err => { if (err) req.emit('error', err); };
    req.setTimeout = () => {};
    const route = typeof routes === 'function' ? routes(url) : routes[url];
    if (!route) { process.nextTick(() => req.emit('error', new Error('no route ' + url))); return req; }
    if (route.hang) return req;
    process.nextTick(() => {
      const res = new EventEmitter();
      res.statusCode = route.status || 200;
      res.headers = route.headers || {};
      res.resume = () => {};
      cb(res);
      setTimeout(() => {   // 真实 https 流在挂 data 监听前暂停；nextTick 会抢在 Promise 续体前丢数据
        for (const c of route.chunks || []) res.emit('data', Buffer.isBuffer(c) ? c : Buffer.from(c));
        res.emit('end');
      });
    });
    return req;
  };
}

(async () => {
  const ng = require('../app/lib/netguard');

  // ---------- netguard 通用受闸拉取 ----------
  await ok('①② guardedFetchBuffer 内网字面量/userinfo/file 协议连接前拒、零请求', async () => {
    const calls = [];
    for (const u of ['https://127.0.0.1/x', 'https://[::ffff:127.0.0.1]/x', 'https://user:pass@example.com/x',
      'file:///etc/passwd', 'https://169.254.169.254/latest/meta-data/', 'http://10.0.0.1/feed']) {
      await assert.rejects(ng.guardedFetchBuffer(u, { lookupImpl: pubLookup, getImpl: fakeGet({}, calls) }), /安全校验|内网/);
    }
    assert.strictEqual(calls.length, 0);
  });
  await ok('①② guardedFetchBuffer DNS 解析内网拒、重定向到内网第二跳拒', async () => {
    const calls = [];
    await assert.rejects(
      ng.guardedFetchBuffer('https://rebind.example.com/x', { lookupImpl: privLookup, getImpl: fakeGet({}, calls) }), /内网/);
    const getImpl = fakeGet({
      'https://example.com/a': { status: 302, headers: { location: 'https://192.168.0.1/admin' } },
    }, calls);
    await assert.rejects(ng.guardedFetchBuffer('https://example.com/a', { lookupImpl: pubLookup, getImpl }), /安全校验|内网/);
    assert.strictEqual(calls.length, 1, '内网跳不得发出请求');
    assert.ok(!calls.some(c => c.url.includes('192.168')));
  });
  await ok('①② guardedFetchBuffer http 公网升 https + 钉已校验 IP + 重定向跟随', async () => {
    const calls = [];
    const getImpl = fakeGet({
      'https://example.com/a': { status: 301, headers: { location: '/b' } },
      'https://example.com/b': { headers: { 'content-type': 'text/xml' }, chunks: ['<rss/>'] },
    }, calls);
    const r = await ng.guardedFetchBuffer('http://example.com/a', { lookupImpl: pubLookup, getImpl });
    assert.strictEqual(r.buffer.toString(), '<rss/>');
    assert.strictEqual(r.finalUrl, 'https://example.com/b');
    assert.strictEqual(calls[0].url, 'https://example.com/a');
    // 钉 IP：lookup 回调返回已校验地址而非二次解析
    const pinned = await new Promise((res, rej) => calls[0].opts.lookup('example.com', {}, (e, a, f) => e ? rej(e) : res([a, f])));
    assert.deepStrictEqual(pinned, ['93.184.216.34', 4]);
  });
  await ok('①② guardedFetchBuffer 大小上限流式掐断 + 总超时 + 重定向超限', async () => {
    const calls = [];
    await assert.rejects(ng.guardedFetchBuffer('https://example.com/big', {
      lookupImpl: pubLookup, maxBytes: 10,
      getImpl: fakeGet({ 'https://example.com/big': { chunks: ['12345678901'] } }, calls),
    }), e => e.code === 'TOO_LARGE');
    await assert.rejects(ng.guardedFetchBuffer('https://example.com/hang', {
      lookupImpl: pubLookup, timeoutMs: 30,
      getImpl: fakeGet({ 'https://example.com/hang': { hang: true } }, calls),
    }), e => e.code === 'TIMEOUT');
    await assert.rejects(ng.guardedFetchBuffer('https://example.com/loop', {
      lookupImpl: pubLookup, maxRedirects: 2,
      getImpl: fakeGet(() => ({ status: 302, headers: { location: 'https://example.com/loop' } }), calls),
    }), e => e.code === 'REDIRECTS');
  });

  // ---------- ① 文章引擎 ----------
  const article = require('../app/lib/article');
  const H = article._netHelpers;
  await ok('① 文章页加载前校验：内网/DNS 内网拒、http 公网升 https', async () => {
    await assert.rejects(H.validateArticleUrl('https://192.168.1.1/post', pubLookup), /安全校验|内网/);
    await assert.rejects(H.validateArticleUrl('https://rebind.example.com/post', privLookup), /内网/);
    assert.strictEqual(await H.validateArticleUrl('http://example.com/post', pubLookup), 'https://example.com/post');
    assert.strictEqual(H.isAllowedArticleUrl('https://example.com/post'), true);
    assert.strictEqual(H.isAllowedArticleUrl('http://example.com/post'), false, '导航降级 http 拒');
    assert.strictEqual(H.isAllowedArticleUrl('https://127.0.0.1/post'), false);
  });
  await ok('① 文章图片：内网/超限/非图片不落盘，公网图正常落盘', async () => {
    const dir = path.join(tmp, 'art'); fs.mkdirSync(path.join(dir, 'assets'), { recursive: true });
    const calls = [];
    assert.strictEqual(await H.downloadImage('https://10.0.0.1/x.jpg', dir, 0,
      { lookupImpl: pubLookup, getImpl: fakeGet({}, calls) }), null);
    assert.strictEqual(calls.length, 0);
    assert.strictEqual(await H.downloadImage('https://img.example.com/big.jpg', dir, 1, {
      lookupImpl: pubLookup,
      getImpl: fakeGet({ 'https://img.example.com/big.jpg': { headers: { 'content-type': 'image/jpeg', 'content-length': String(H.IMG_MAX_BYTES + 1) } } }, calls),
    }), null, '超 20MB 拒');
    assert.strictEqual(await H.downloadImage('https://img.example.com/err.jpg', dir, 2, {
      lookupImpl: pubLookup,
      getImpl: fakeGet({ 'https://img.example.com/err.jpg': { headers: { 'content-type': 'text/html' }, chunks: ['<html>err'] } }, calls),
    }), null, '错误页不冒充图片');
    const ref = await H.downloadImage('http://img.example.com/ok.png', dir, 3, {
      lookupImpl: pubLookup,
      getImpl: fakeGet({ 'https://img.example.com/ok.png': { headers: { 'content-type': 'image/png' }, chunks: [Buffer.from([0x89, 0x50])] } }, calls),
    });
    assert.strictEqual(ref, 'assets/img-004.png');
    assert.ok(fs.existsSync(path.join(dir, 'assets', 'img-004.png')));
    assert.deepStrictEqual(fs.readdirSync(path.join(dir, 'assets')), ['img-004.png']);
  });
  await ok('① 文章请求闸：http/内网/DNS 内网/file 取消，https/wss 公网放行', async () => {
    let handler = null;
    const ses = { webRequest: { onBeforeRequest: (filter, fn) => { handler = fn; } } };
    const lookupImpl = async host => host.includes('rebind') ? privLookup() : pubLookup(host);
    assert.strictEqual(H.installArticleRequestGate(ses, { lookupImpl }), true);
    const verdict = url => new Promise(res => handler({ url }, r => res(!!(r && r.cancel))));
    assert.strictEqual(await verdict('http://example.com/a.js'), true);
    assert.strictEqual(await verdict('https://127.0.0.1/admin'), true);
    assert.strictEqual(await verdict('https://rebind.example.com/x'), true);
    assert.strictEqual(await verdict('file:///etc/passwd'), true);
    assert.strictEqual(await verdict('https://example.com/a.js'), false);
    assert.strictEqual(await verdict('wss://example.com/socket'), false);
    assert.strictEqual(await verdict('data:image/png;base64,xx'), false);
  });

  // ---------- ② RSS feed ----------
  const subs = require('../app/lib/subs');
  await ok('② RSS feed 每跳闸：内网首跳/302 到内网/DNS 内网全拒，正常 feed 可拉', async () => {
    const calls = [];
    await assert.rejects(subs.fetchFeed('https://192.168.1.1/feed.xml',
      { lookupImpl: pubLookup, getImpl: fakeGet({}, calls) }), /feed 拉取失败/);
    await assert.rejects(subs.fetchFeed('https://rebind.example.com/feed.xml',
      { lookupImpl: privLookup, getImpl: fakeGet({}, calls) }), /feed 拉取失败/);
    assert.strictEqual(calls.length, 0);
    const getImpl = fakeGet({
      'https://example.com/feed': { status: 302, headers: { location: 'http://127.0.0.1:8080/admin' } },
      'https://example.com/ok.xml': { headers: { 'content-type': 'application/rss+xml' }, chunks: ['<rss><channel/></rss>'] },
      'https://example.com/404': { status: 404 },
    }, calls);
    await assert.rejects(subs.fetchFeed('https://example.com/feed', { lookupImpl: pubLookup, getImpl }), /feed 拉取失败/);
    assert.ok(!calls.some(c => c.url.includes('127.0.0.1')));
    assert.strictEqual(await subs.fetchFeed('http://example.com/ok.xml', { lookupImpl: pubLookup, getImpl }),
      '<rss><channel/></rss>', 'http 公网 feed 升 https 拉取');
    await assert.rejects(subs.fetchFeed('https://example.com/404', { lookupImpl: pubLookup, getImpl }), /HTTP 404/);
  });

  // ---------- ③ 抖音直链 + hook ----------
  const dc = require('../app/lib/douyincapture');
  await ok('③ detailToInfo 直链过闸：内网档剔除/http 升 https/全内网返回 null', async () => {
    const detail = {
      aweme_id: '123', desc: 't', duration: 1000,
      author: { nickname: 'a' },
      video: {
        cover: { url_list: ['https://127.0.0.1/cover.jpg'] },
        origin_cover: { url_list: ['https://192.168.1.1/cover.jpg', 'https://p3.douyinpic.com/ok.jpg'] },
        bit_rate: [
          { gear_name: 'evil', bit_rate: 9000000, play_addr: { url_list: ['https://169.254.169.254/latest'], vcodec: 'h264' } },
          { gear_name: 'good', bit_rate: 1000000, play_addr: { url_list: ['http://v.douyinvod.com/v.mp4'], vcodec: 'h264' } },
        ],
      },
    };
    const info = dc.detailToInfo(detail, 'https://www.douyin.com/video/123');
    assert.strictEqual(info.formats.length, 1);
    assert.strictEqual(info.formats[0].url, 'https://v.douyinvod.com/v.mp4');
    assert.strictEqual(info.thumbnail, 'https://p3.douyinpic.com/ok.jpg');
    const evilOnly = JSON.parse(JSON.stringify(detail));
    evilOnly.video.bit_rate = [evilOnly.video.bit_rate[0]];
    delete evilOnly.video.play_addr;
    assert.strictEqual(dc.detailToInfo(evilOnly, 'https://www.douyin.com/video/123'), null);
    const imgs = dc.detailToInfo({
      aweme_id: '9', desc: '图集', author: {},
      images: [{ url_list: ['https://10.0.0.1/1.jpg'] }, { url_list: ['https://p3.douyinpic.com/2.jpg'] }],
      video: {},
    }, 'https://www.douyin.com/note/9');
    assert.deepStrictEqual(imgs.entries.map(e => e.url), ['https://p3.douyinpic.com/2.jpg']);
  });
  await ok('③ hook 记录验真：真 tag 过、伪造/篡改/无 tag 全拒', async () => {
    const nonce = 'test-nonce-0123456789';
    const body = '{"aweme_detail":{"aweme_id":"123"}}';
    const url = 'https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=123';
    const tag = crypto.createHash('sha256').update(nonce + '\n' + url + '\n' + body, 'utf8').digest('hex');
    assert.strictEqual(dc.verifyHookItem({ url, body, tag }, nonce), true);
    assert.strictEqual(dc.verifyHookItem({ url, body: body + 'x', tag }, nonce), false);
    assert.strictEqual(dc.verifyHookItem({ url, body, tag: 'f'.repeat(64) }, nonce), false);
    assert.strictEqual(dc.verifyHookItem({ url, body }, nonce), false);
    assert.strictEqual(dc.verifyHookItem({ url, body, tag }, 'other-nonce'), false);
  });
  await ok('③ dyhook：外站同名路径不记、抖音 detail 记且 tag 可验、页面 push/覆写无效', async () => {
    const nonce = 'vm-nonce-abcdef';
    const src = fs.readFileSync(path.join(ROOT, 'app/lib/dyhook.js'), 'utf8');
    const window = { location: { href: 'https://www.douyin.com/video/123' } };
    window.fetch = async url => ({
      url: String(url),
      clone: () => ({ text: async () => '{"aweme_detail":{"aweme_id":"123"}}' }),
    });
    class FakeXHR { open() {} send() {} addEventListener() {} }
    const ctx = vm.createContext({
      window, XMLHttpRequest: FakeXHR, URL, console, TextEncoder,   // 沙箱 preload 环境：无 require
      process: { argv: ['electron', '--ks-dy-nonce=' + nonce] },
    });
    vm.runInContext(src, ctx);
    await window.fetch('https://evil.example.com/aweme/v1/web/aweme/detail/?aweme_id=123');
    await window.fetch('https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=123');
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(window.__ksDyHook.items.length, 1, '只记抖音域 detail');
    assert.strictEqual(dc.verifyHookItem(window.__ksDyHook.items[0], nonce), true);
    // 页面伪造：push 进 getter 副本 / 覆写 __ksDyHook 都改不到真账本
    window.__ksDyHook.items.push({ url: 'x', body: 'fake', tag: 'f'.repeat(64) });
    try { window.__ksDyHook = { items: [{ url: 'x', body: 'fake' }] }; } catch (e) {}
    assert.strictEqual(window.__ksDyHook.items.length, 1);
    assert.strictEqual(dc.verifyHookItem(window.__ksDyHook.items[0], nonce), true);
  });
  await ok('③ 抖音短链跟跳：DNS 内网拒、跳外站拒、跳抖音域放行', async () => {
    const calls = [];
    assert.strictEqual(await dc.followShortUrl('https://v.douyin.com/abc/',
      { lookupImpl: privLookup, getImpl: fakeGet({}, calls) }), null);
    assert.strictEqual(calls.length, 0);
    const getImpl = fakeGet({
      'https://v.douyin.com/abc/': { status: 302, headers: { location: 'https://evil.example.com/video/1' } },
      'https://v.douyin.com/ok/': { status: 302, headers: { location: 'https://www.douyin.com/video/123' } },
    }, calls);
    assert.strictEqual(await dc.followShortUrl('https://v.douyin.com/abc/', { lookupImpl: pubLookup, getImpl }), null);
    assert.strictEqual(await dc.followShortUrl('https://v.douyin.com/ok/', { lookupImpl: pubLookup, getImpl }),
      'https://www.douyin.com/video/123');
  });

  // ---------- ④ 中央窗闸 ----------
  const sg = require('../app/lib/session_guard');
  function fakeWin() {
    const handlers = {};
    const ses = new EventEmitter();
    ses.setPermissionRequestHandler = fn => { ses._permReq = fn; };
    ses.setPermissionCheckHandler = fn => { ses._permCheck = fn; };
    ses.setDevicePermissionHandler = fn => { ses._devPerm = fn; };
    ses.setDisplayMediaRequestHandler = fn => { ses._disp = fn; };
    const wc = {
      session: ses,
      on: (ev, fn) => { (handlers[ev] = handlers[ev] || []).push(fn); },
      setWindowOpenHandler: fn => { handlers.windowOpen = fn; },
    };
    return { win: { webContents: wc }, handlers, ses };
  }
  const navVerdict = (handlers, ev, url, extra) => {
    let prevented = false;
    for (const fn of handlers[ev] || []) fn({ preventDefault: () => { prevented = true; }, url, ...extra }, url);
    return prevented;
  };
  await ok('④ guardRemoteWindow：主框架白名单/子框架 https-only/弹窗 deny/下载拒/权限拒', async () => {
    const { win, handlers, ses } = fakeWin();
    assert.strictEqual(sg.guardRemoteWindow(win, sg.hostAllowlist(['kuaishou.com', 'gifshow.com'])), true);
    assert.strictEqual(navVerdict(handlers, 'will-navigate', 'https://www.kuaishou.com/profile/1'), false);
    assert.strictEqual(navVerdict(handlers, 'will-navigate', 'https://evil.example.com/'), true);
    assert.strictEqual(navVerdict(handlers, 'will-redirect', 'https://kuaishou.com.evil.example.com/'), true);
    assert.strictEqual(navVerdict(handlers, 'will-navigate', 'https://user@www.kuaishou.com/'), true, 'userinfo 伪造拒');
    assert.strictEqual(navVerdict(handlers, 'will-frame-navigate', 'https://captcha.example.com/', { isMainFrame: false }), false, '子框架 https 放行（验证码刚需）');
    assert.strictEqual(navVerdict(handlers, 'will-frame-navigate', 'file:///etc/passwd', { isMainFrame: false }), true);
    assert.strictEqual(navVerdict(handlers, 'will-frame-navigate', 'javascript:alert(1)', { isMainFrame: false }), true);
    assert.strictEqual(navVerdict(handlers, 'will-frame-navigate', 'https://evil.example.com/', { isMainFrame: true }), true);
    assert.deepStrictEqual(handlers.windowOpen({ url: 'https://www.kuaishou.com/' }), { action: 'deny' });
    let dlPrevented = false;
    ses.emit('will-download', { preventDefault: () => { dlPrevented = true; } });
    assert.strictEqual(dlPrevented, true, '下载全拒');
    // 权限：摄像头拒、剪贴板写仅受控站点 https 放行、剪贴板读拒
    const perm = (p, url) => new Promise(res => ses._permReq(null, p, res, { requestingUrl: url }));
    assert.strictEqual(await perm('media', 'https://www.kuaishou.com/'), false);
    assert.strictEqual(await perm('clipboard-read', 'https://www.kuaishou.com/'), false);
    assert.strictEqual(await perm('clipboard-sanitized-write', 'https://www.kuaishou.com/'), true);
    assert.strictEqual(await perm('clipboard-sanitized-write', 'https://evil.example.com/'), false);
    assert.strictEqual(ses._devPerm(), false);
  });
  await ok('④ 下载闸 session 级只装一次（共享 persist 分区不叠监听）', async () => {
    const { win, ses } = fakeWin();
    sg.guardRemoteWindow(win, () => true);
    sg.guardRemoteWindow(win, () => true);
    sg.denySessionPermissions(ses);
    assert.strictEqual(ses.listenerCount('will-download'), 1);
  });
  await ok('④ 各隐藏/登录窗谓词：快手/知乎/公众号/读书/探测域名锁', async () => {
    const ks = require('../app/lib/kuaishou');
    assert.strictEqual(ks.isAllowedUrl('https://www.kuaishou.com/profile/1'), true);
    assert.strictEqual(ks.isAllowedUrl('https://evil.example.com/'), false);
    const zh = require('../app/lib/zhihu');
    assert.strictEqual(zh.isAllowedUrl('https://www.zhihu.com/people/x'), true);
    assert.strictEqual(zh.isAllowedUrl('http://www.zhihu.com/people/x'), false);
    const mp = require('../app/lib/mpadmin');
    assert.strictEqual(mp.isAllowedMpUrl('https://mp.weixin.qq.com/'), true);
    assert.strictEqual(mp.isAllowedMpUrl('https://mp.weixin.qq.com.evil.example.com/'), false);
    const wr = require('../app/lib/weread');
    assert.strictEqual(wr.isAllowedWereadUrl('https://weread.qq.com/#login'), true);
    assert.strictEqual(wr.isAllowedWereadUrl('https://weread.qq.com.evil.example.com/'), false);
    const dp = require('../app/lib/directprobe');
    assert.strictEqual(dp.isAllowedProbeUrl('douyin', 'https://v.douyin.com/abc/'), true);
    assert.strictEqual(dp.isAllowedProbeUrl('douyin', 'https://evil.example.com/'), false);
    assert.strictEqual(dp.isAllowedProbeUrl('direct', 'https://example.com/v'), true);
    assert.strictEqual(dp.isAllowedProbeUrl('direct', 'https://127.0.0.1/v'), false);
    assert.strictEqual(dp.isAllowedProbeUrl('direct', 'http://example.com/v'), false);
  });
  await ok('④ 静态契约：全部远程窗创建点走中央闸、无裸下载通道残留', async () => {
    const files = ['article', 'douyincapture', 'embed_browser', 'kuaishou', 'zhihu', 'xhs',
      'directprobe', 'login', 'pixivauth', 'mpadmin', 'weread'];
    for (const f of files) {
      const src = fs.readFileSync(path.join(ROOT, 'app/lib', f + '.js'), 'utf8');
      assert.ok(/guardRemoteWindow\(/.test(src), f + ' 未走中央闸');
    }
    const art = fs.readFileSync(path.join(ROOT, 'app/lib/article.js'), 'utf8');
    assert.ok(!/net\.fetch/.test(art), 'article 仍有裸 net.fetch 图片下载');
    assert.ok(/guardedFetchBuffer/.test(art) && /installArticleRequestGate/.test(art));
    const subsSrc = fs.readFileSync(path.join(ROOT, 'app/lib/subs.js'), 'utf8');
    assert.ok(/guardedFetchBuffer/.test(subsSrc), 'RSS 未走受闸拉取');
    const dySrc = fs.readFileSync(path.join(ROOT, 'app/lib/douyincapture.js'), 'utf8');
    assert.ok(/verifyHookItem\(it, win\.__ksHookNonce\)/.test(dySrc), 'hook 轮询未验 tag');
    assert.ok(/additionalArguments/.test(dySrc), 'nonce 未下发 preload');
  });

  console.log(`----\nssrf-v045: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
