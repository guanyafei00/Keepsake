// 复审第一批阻断测试：直链 SSRF 每跳闸 / 受控窗点击劫持 / 保留密文清空与回滚 /
// BOM scrub / 推送 token 空串语义。确定性离线（fake DNS/get/safeStorage）。
'use strict';
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { EventEmitter } = require('events');
const ROOT = path.join(__dirname, '..');
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-reaudit1-'));
let pass = 0;
function ok(name, fn) { fn(); pass++; console.log('PASS', name); }
async function aok(name, fn) { await fn(); pass++; console.log('PASS', name); }

(async () => {
  // ---------- P1 直链下载每跳闸 ----------
  const ng = require('../app/lib/netguard');
  const pubLookup = async () => [{ address: '93.184.216.34', family: 4 }];
  await aok('P1 guardedMediaGet 内网字面量/userinfo/非 https 协议连接前拒', async () => {
    let calls = 0;
    const getImpl = () => { calls++; return new EventEmitter(); };
    for (const u of ['https://127.0.0.1/x.mp4', 'https://[::ffff:7f00:1]/x.mp4', 'https://user:pw@cdn.example.com/x.mp4', 'file:///etc/passwd', 'https://169.254.169.254/latest']) {
      await assert.rejects(ng.guardedMediaGet(u, { lookupImpl: pubLookup, getImpl }, () => {}), /安全校验/);
    }
    assert.strictEqual(calls, 0);
  });
  await aok('P1 guardedMediaGet DNS 解析内网连接前拒（重定向跳同款）', async () => {
    let calls = 0;
    await assert.rejects(
      ng.guardedMediaGet('https://rebind.example.com/x.mp4',
        { lookupImpl: async () => [{ address: '192.168.1.9', family: 4 }], getImpl: () => { calls++; } }, () => {}),
      /内网/);
    assert.strictEqual(calls, 0);
  });
  await aok('P1 guardedMediaGet 公网过闸：http 升 https + 钉已校验 IP', async () => {
    let seenUrl = null, seenOpts = null;
    const req = new EventEmitter();
    const getImpl = (url, opts, cb) => { seenUrl = url; seenOpts = opts; return req; };
    const r = await ng.guardedMediaGet('http://cdn.example.com/x.mp4', { lookupImpl: pubLookup, getImpl, headers: { Referer: 'https://www.xiaohongshu.com/' } }, () => {});
    assert.strictEqual(r, req);
    assert.strictEqual(seenUrl, 'https://cdn.example.com/x.mp4');
    assert.strictEqual(seenOpts.headers.Referer, 'https://www.xiaohongshu.com/');
    const pinned = await new Promise((res, rej) => seenOpts.lookup('cdn.example.com', {}, (e, a, f) => e ? rej(e) : res([a, f])));
    assert.deepStrictEqual(pinned, ['93.184.216.34', 4], '连接钉住已校验地址，二次解析窗口关闭');
  });
  ok('P1 queue 下载每跳走 guardedMediaGet、无裸 http/https.get', () => {
    const q = read('app/lib/queue.js');
    const seg = q.slice(q.indexOf('  _downloadDirectStream(url'), q.indexOf('  _downloadDirectImages(urls'));
    assert.ok(seg.includes('netguard.guardedMediaGet'), '下载入口过闸');
    assert.ok(!/mod\.get\(|https\.get\(|http\.get\(/.test(seg), '无裸 get 绕闸');
    assert.ok(/doReq\(new URL\(res\.headers\.location/.test(seg), '重定向递归回 doReq 每跳复检');
  });
  ok('P1 directprobe 截获 URL 过闸（视频拒整单/图组过滤）', () => {
    const dp = require('../app/lib/directprobe');
    assert.strictEqual(dp.okResult('douyin', 'video', { url: 'https://127.0.0.1/evil.mp4' }).ok, false);
    assert.strictEqual(dp.okResult('douyin', 'video', { url: 'http://cdn.example.com/v.mp4' }).url, 'https://cdn.example.com/v.mp4');
    const imgs = dp.okResult('xiaohongshu', 'images', { urls: ['https://10.0.0.5/a.jpg', 'http://sns-webpic.xhscdn.com/b.jpg'] });
    assert.deepStrictEqual(imgs.urls, ['https://sns-webpic.xhscdn.com/b.jpg']);
    assert.strictEqual(dp.okResult('xiaohongshu', 'images', { urls: ['https://192.168.0.1/a.jpg'] }).ok, false);
    const src = read('app/lib/directprobe.js');
    assert.ok(/normalizeMediaUrl\(details\.url\)/.test(src), 'webRequest 截获即过闸');
  });

  // ---------- P2 受控窗点击劫持 ----------
  const embed = require('../app/lib/embed_browser');
  ok('P2 IPC senderFrame：主 frame+白名单过，子 frame/站外/伪造 sender 拒', () => {
    const mainFrame = { routingId: 1, url: 'https://www.xiaohongshu.com/explore/abc' };
    const win = { isDestroyed: () => false, webContents: { id: 7, mainFrame } };
    assert.strictEqual(embed.isTrustedEmbedSender({ sender: { id: 7 }, senderFrame: mainFrame }, win, 'xhs'), true);
    assert.strictEqual(embed.isTrustedEmbedSender({ sender: { id: 7 }, senderFrame: { routingId: 1, url: mainFrame.url } }, win, 'xhs'), true, 'routingId 等价');
    assert.strictEqual(embed.isTrustedEmbedSender({ sender: { id: 7 }, senderFrame: { routingId: 2, url: mainFrame.url } }, win, 'xhs'), false, '子 frame 拒');
    assert.strictEqual(embed.isTrustedEmbedSender({ sender: { id: 7 }, senderFrame: { routingId: 1, url: 'https://evil.example/' } }, win, 'xhs'), false, '站外 URL 拒');
    assert.strictEqual(embed.isTrustedEmbedSender({ sender: { id: 9 }, senderFrame: mainFrame }, win, 'xhs'), false, '伪造 sender 拒');
    assert.strictEqual(embed.isTrustedEmbedSender({ sender: { id: 7 }, senderFrame: null }, win, 'xhs'), false, '无 frame 拒');
    assert.ok(read('app/lib/embed_browser.js').includes('isTrustedEmbedSender(e, win, rec.siteKey)'), 'IPC 接线');
  });
  ok('P2 浮条 closed shadow 隔离 + 几何防劫持 + 主世界零注入', () => {
    const pre = read('app/lib/embed_preload.js');
    const eb = read('app/lib/embed_browser.js');
    assert.ok(pre.includes("attachShadow({ mode: 'closed' })"), 'closed shadow');
    assert.ok(!pre.includes('exposeInMainWorld') && !pre.includes('contextBridge.'), '无主世界 bridge 可直调');
    assert.ok(pre.includes('isSaneBarGeometry') && pre.includes('MutationObserver') && pre.includes('elementFromPoint'), '几何+防篡改观察');
    assert.ok(!eb.includes('TOOLBAR_JS') && !eb.includes('keepsake-bar-btn'), '主进程不再注入主世界浮条 DOM');
    const sane = { btnRect: { width: 150, height: 32 }, hostRect: { width: 420, height: 52 }, btnOffsetWidth: 150, btnOffsetHeight: 32, opacities: ['1', '1'], innerWidth: 440 };
    assert.strictEqual(embed.isSaneBarGeometry(sane), true);
    assert.strictEqual(embed.isSaneBarGeometry({ ...sane, btnRect: { width: 440, height: 780 }, hostRect: { width: 440, height: 780 } }), false, '全屏拉伸拒');
    assert.strictEqual(embed.isSaneBarGeometry({ ...sane, btnRect: { width: 450, height: 96 } }), false, 'transform 放大拒');
    assert.strictEqual(embed.isSaneBarGeometry({ ...sane, opacities: ['1', '0'] }), false, '祖先透明拒');
  });

  // ---------- P2 保留密文清空/回滚 + BOM + token 语义 ----------
  const secure = require('../app/lib/secure');
  secure.configureProvider({
    isAvailable: () => true,
    encrypt: s => Buffer.from('ENC(' + Buffer.from(s).toString('base64') + ')'),
    decrypt: buf => { const s = buf.toString(); if (!s.startsWith('ENC(')) throw new Error('bad cipher'); return Buffer.from(s.slice(4, -1), 'base64').toString(); },
  });
  const settings = require('../app/lib/settings');
  const badCipher = 'enc:v1:' + Buffer.from('GARBAGE').toString('base64');
  const mkBad = name => {
    const f = path.join(tmp, name);
    fs.writeFileSync(f, JSON.stringify({ outDir: tmp, proxy: badCipher, notifyRemote: { enable: true, channel: 'webhook', token: badCipher, webhookUrl: badCipher, events: {} } }));
    settings.configure({ file: f, defaultOutDir: tmp });
    return f;
  };

  ok('P2 显式清空代理/token/webhook 真删保留密文、重启不复活', () => {
    const f = mkBad('clear.json');
    assert.ok(settings.secretErrors().length >= 3);
    settings.set({ proxy: '' });                                   // proxy 有回显，空串=显式清空
    settings.set({ notifyRemote: { token: null, webhookUrl: null } });  // null=显式清空
    const dj = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.strictEqual(dj.proxy, ''); assert.strictEqual(dj.notifyRemote.token, ''); assert.strictEqual(dj.notifyRemote.webhookUrl, '');
    assert.strictEqual(settings.secretErrors().length, 0, '清空后解密错误显形撤下');
    assert.strictEqual(settings.publicGet().notifyRemote.hasToken, false);
    settings.configure({ file: f, defaultOutDir: tmp });           // 重启
    assert.strictEqual(settings.get().proxy, '');
    assert.strictEqual(settings.secretErrors().length, 0, '旧密文不复活');
  });
  ok('P2 token/webhook 空串=未改动：保留现值与保留密文', () => {
    const f = mkBad('preserve.json');
    settings.set({ notifyRemote: { enable: false, token: '', webhookUrl: '' } });
    let dj = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.strictEqual(dj.notifyRemote.token, badCipher, '空串不清保留密文');
    assert.strictEqual(dj.notifyRemote.webhookUrl, badCipher);
    settings.set({ notifyRemote: { token: 'real-token', webhookUrl: 'https://hooks.example.com/x' } });
    settings.set({ notifyRemote: { enable: true, token: '', webhookUrl: '' } });   // 任意设置保存
    assert.strictEqual(settings.get().notifyRemote.token, 'real-token', '空串不覆盖已有 token');
    assert.strictEqual(settings.get().notifyRemote.webhookUrl, 'https://hooks.example.com/x');
    dj = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.ok(!JSON.stringify(dj).includes('real-token'), '落盘仍加密');
  });
  ok('P2 保存失败回滚完整状态（含保留密文与错误显形）', () => {
    const f = mkBad('rollback.json');
    fs.unlinkSync(f); fs.mkdirSync(f);                              // 目标成目录 → atomicWrite 必失败
    const r1 = settings.set({ proxy: 'http://127.0.0.1:7890' });    // 填新值本会删保留密文
    assert.strictEqual(r1._saveOk, false);
    assert.strictEqual(settings.get().proxy, '', '内存回滚');
    assert.ok(settings.secretErrors().some(e => e.field === 'proxy'), '错误显形回滚');
    const r2 = settings.set({ proxy: '', notifyRemote: { token: null } });  // 显式清空本会删保留密文
    assert.strictEqual(r2._saveOk, false);
    fs.rmdirSync(f);
    settings.set({ notifyDone: false });                            // 恢复可写后无关保存
    const dj = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.strictEqual(dj.proxy, badCipher, '回滚后保留密文仍在，未被失败的清空/替换砖掉');
    assert.strictEqual(dj.notifyRemote.token, badCipher);
  });
  ok('P2 BOM .bak 明文密钥可 scrub（settings + main 核查口径）', () => {
    const f = path.join(tmp, 'bom.json');
    fs.writeFileSync(f, JSON.stringify({ outDir: tmp }));
    fs.writeFileSync(f + '.bak', '\uFEFF' + JSON.stringify({ proxy: 'http://alice:bom-pw@127.0.0.1:7890', aiKey: 'bom-ai-key', notifyRemote: { token: 'bom-token', webhookUrl: 'https://hooks.example.com/bom-hook' } }));
    settings.configure({ file: f, defaultOutDir: tmp });
    const bak = fs.readFileSync(f + '.bak', 'utf8');
    for (const secret of ['bom-pw', 'bom-ai-key', 'bom-token', 'bom-hook']) assert.ok(!bak.includes(secret), '.bak 残留明文 ' + secret);
    assert.ok(read('app/main.js').includes('stripBom(fs.readFileSync(_bak'), 'main .bak 核查剥 BOM');
  });
  ok('P2 推送 token 三层语义：renderer 不传未改动、main 空串保留、清除按钮显式', () => {
    const idx = read('app/index.html') + read('app/ui.js') + read('app/ui.css');   // S5a：index 拆分拼接
    const main = read('app/main.js') + read('app/lib/ipc_settings.js');
    assert.ok(idx.includes('if (_tok) cfg.token = _tok'), 'renderer 未改动不传 token');
    assert.ok(idx.includes('clearToken:true') && idx.includes('nrTokenClearBtn'), '显式清除按钮');
    assert.ok(!/token:\s*\$\('nrTokenInput'\)/.test(idx), '不再无条件传空串 token');
    assert.ok(main.includes('cfg.clearToken ? null'), 'main 显式清空传 null');
    assert.ok(/cfg\.token\.trim\(\) \? cfg\.token\.trim\(\) : \(cur\.token/.test(main), 'main 空串保留现值');
  });

  console.log('reaudit-batch1: ' + pass + ' PASS');
})().catch(e => { console.error(e.stack || e); process.exit(1); });
