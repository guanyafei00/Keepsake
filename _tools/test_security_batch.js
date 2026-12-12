// 安全批确定性测试（1.1/1.2/3.1/3.3/3.4）：无外网，本地回环 + fake provider/fetch。
'use strict';
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const http = require('http'); const crypto = require('crypto');
const ROOT = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-sec-'));
let pass = 0;
async function ok(name, fn) { try { await fn(); pass++; console.log('PASS', name); } catch (e) { console.error('FAIL', name, '-', e.stack || e); process.exitCode = 1; throw e; } }
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const mode = p => fs.statSync(p).mode & 0o777;

(async () => {
  // ---------- 1.1 / 3.4 credfile ----------
  const cred = require('../app/lib/credfile');
  cred.configureProvider({
    isAvailable: () => true,
    encrypt: s => Buffer.from('ENC(' + Buffer.from(s).toString('base64') + ')'),
    decrypt: buf => { const s = buf.toString(); if (!s.startsWith('ENC(')) throw new Error('bad cipher'); return Buffer.from(s.slice(4, -1), 'base64').toString(); },
  });
  const ud = path.join(tmp, 'ud'); fs.mkdirSync(ud, { recursive: true });
  const other = '.youtube.com\tTRUE\t/\tTRUE\t2147483647\tSID\tkeepme';
  const biliOld = '.bilibili.com\tTRUE\t/\tTRUE\t2147483647\tSESSDATA\told';
  fs.writeFileSync(path.join(ud, 'cookies.txt'), '# Netscape\n' + other + '\n' + biliOld + '\n');
  cred.migrateAndEnsure(ud);
  await ok('1.1 已有密文时根目录明文合并收编（新 B 站覆盖、他站不丢）且删根明文', () => {
    const biliNew = '.bilibili.com\tTRUE\t/\tTRUE\t2147483647\tSESSDATA\tnew';
    fs.writeFileSync(path.join(ud, 'cookies.txt'), '# Netscape\n' + biliNew + '\n');
    const r = cred.migrateAndEnsure(ud);
    assert.ok(!fs.existsSync(path.join(ud, 'cookies.txt')));
    const t = fs.readFileSync(cred.tempCookies(ud), 'utf8');
    assert.ok(t.includes('keepme') && t.includes('SESSDATA\tnew') && !t.includes('SESSDATA\told'), t);
    assert.ok(r.migrated.includes('cookies.txt'));
  });
  await ok('3.4 凭据临时区 0700/文件 0600、密文原子写无 tmp 残留', () => {
    if (process.platform !== 'win32') {
      assert.strictEqual(mode(cred.tempDir(ud)), 0o700);
      assert.strictEqual(mode(cred.tempCookies(ud)), 0o600);
      assert.strictEqual(mode(path.join(ud, 'cookies.enc')), 0o600);
    }
    assert.ok(!fs.readdirSync(ud).some(f => f.includes('.tmp')));
    assert.ok(!fs.readdirSync(cred.tempDir(ud)).some(f => f.includes('.tmp')));
  });
  await ok('3.4 解密失败保留密文并报错，collect 不删不覆盖', () => {
    fs.writeFileSync(path.join(ud, 'pixiv-auth.enc'), 'GARBAGE');
    const r = cred.migrateAndEnsure(ud);
    assert.ok(fs.existsSync(path.join(ud, 'pixiv-auth.enc')));
    assert.ok((r.errors || []).some(e => /pixiv-auth/.test(e.file || e)), JSON.stringify(r));
    cred.collect(ud);
    assert.strictEqual(fs.readFileSync(path.join(ud, 'pixiv-auth.enc'), 'utf8'), 'GARBAGE');
    cred.deleteCredential(ud, 'pixiv-auth.json'); // 仅用户主动删除才删
    assert.ok(!fs.existsSync(path.join(ud, 'pixiv-auth.enc')));
  });
  const login = require('../app/lib/login');
  await ok('1.1 loginState/logout 查临时区，登出清 B 站条目+密文同步、他站保留、重启不复活', async () => {
    assert.deepStrictEqual(login.loginState(ud).loggedIn, true);
    assert.strictEqual(login.cookieFile(ud), cred.tempCookies(ud));
    await login.logout(ud);
    assert.strictEqual(login.loginState(ud).loggedIn, false);
    const t = fs.readFileSync(cred.tempCookies(ud), 'utf8');
    assert.ok(t.includes('keepme') && !/bilibili/.test(t), t);
    cred.migrateAndEnsure(ud);
    assert.strictEqual(login.loginState(ud).loggedIn, false);
    assert.ok(fs.readFileSync(cred.tempCookies(ud), 'utf8').includes('keepme'));
  });
  await ok('1.1 mergeNetscape/stripDomain 纯函数', () => {
    const m = cred.mergeNetscape('# h\n' + other + '\n', '.bilibili.com\tTRUE\t/\tTRUE\t1\tSESSDATA\tx\n');
    assert.ok(m.includes('keepme') && m.includes('SESSDATA\tx'));
    assert.ok(!/bilibili/.test(cred.stripDomain(m, 'bilibili.com')));
  });

  // ---------- 1.2 engines_boot / update_sign ----------
  const boot = require('../app/lib/engines_boot');
  const sign = require('../app/lib/update_sign');
  await ok('1.2 .part 校验失败不覆盖现有引擎、无残留；成功原子 rename', async () => {
    const dir = path.join(tmp, 'bin'); fs.mkdirSync(dir, { recursive: true });
    const dest = path.join(dir, 'yt-dlp'); fs.writeFileSync(dest, 'OLD-ENGINE');
    const payload = Buffer.alloc(300 * 1024, 7);
    const fakeFetch = async () => ({ ok: true, status: 200, headers: { get: () => String(payload.length) }, body: (async function* () { yield payload; })() });
    await assert.rejects(() => boot._dl(['https://github.com/yt-dlp/yt-dlp/releases/download/v1/yt-dlp_macos'], dest, null, { expectSha: '0'.repeat(64), fetchImpl: fakeFetch }), /sha256|校验/);
    assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'OLD-ENGINE');
    assert.ok(!fs.existsSync(dest + '.part'));
    await boot._dl(['https://github.com/yt-dlp/yt-dlp/releases/download/v1/yt-dlp_macos'], dest, null, { expectSha: sha(payload), fetchImpl: fakeFetch });
    assert.strictEqual(sha(fs.readFileSync(dest)), sha(payload));
    assert.ok(!fs.existsSync(dest + '.part'));
  });
  await ok('1.2 官方 SUMS 解析 + stable 条目 allowlist/asset 枚举（任意 HTTPS+对应哈希也拒）', () => {
    const h = 'a'.repeat(64);
    assert.strictEqual(boot.parseSums(h + '  yt-dlp_macos\n' + 'b'.repeat(64) + '  yt-dlp.exe\n', 'yt-dlp_macos'), h);
    assert.throws(() => boot.validateStableEntry('gallery-dl-macos-arm64', { version: '1', url: 'https://evil.example/gallery-dl-macos-arm64', sha256: h }), /allowlist|不允许|拒绝/);
    assert.throws(() => boot.validateStableEntry('gallery-dl-macos-arm64', { version: '1', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v1/evil.exe', sha256: h }), /asset|allowlist|不允许|拒绝/);
    const good = boot.validateStableEntry('gallery-dl-macos-arm64', { version: '1', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v1/gallery-dl-macos-arm64', sha256: h });
    assert.strictEqual(good.sha256, h);
    const pin = boot.FFMPEG_WIN_PIN;
    assert.ok(pin === null || (pin.version && /^[0-9a-f]{64}$/.test(pin.sha256) && /^[0-9a-f]{64}$/.test(pin.exeSha256)
      && require('../app/lib/autoupdate').validateEngineUrl('ffmpeg.exe', pin.url, 'stable')), 'ffmpeg pin 必须版本+zip/exe 哈希齐备且 URL 在 allowlist，或 fail-closed null');
  });
  await ok('1.2/3.3 签名清单：现有公钥验签接口、过期/降级/requireSig 拒绝', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pub = publicKey.export({ type: 'spki', format: 'pem' });
    const m = { kind: 'keepsake-engine-manifest', version: '2026.12.10', issuedAt: 1000, expiresAt: 1000 + 365 * 24 * 3600 * 1000,   // P3 夜审计引擎①：有效期 ≤366 天
      entries: { 'ffmpeg-macos-arm64': { version: '6.1.1', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v1/ffmpeg-macos-arm64', sha256: 'c'.repeat(64), asset: 'ffmpeg-macos-arm64' } } };
    m.sig = crypto.sign(null, Buffer.from(sign.engineManifestCanonical(m)), privateKey).toString('base64');
    assert.strictEqual(sign.verifyEngineManifest(m, { publicKey: pub, now: 2000 }).ok, true);
    const tampered = JSON.parse(JSON.stringify(m)); tampered.entries['ffmpeg-macos-arm64'].sha256 = 'd'.repeat(64);
    assert.strictEqual(sign.verifyEngineManifest(tampered, { publicKey: pub, now: 2000 }).ok, false);
    assert.strictEqual(sign.verifyEngineManifest({ ...m, sig: undefined }, { publicKey: pub, requireSig: true }).ok, false);
    assert.strictEqual(sign.verifyEngineManifest(m, { publicKey: pub, now: m.expiresAt + 1 }).ok, false);
    // 应用更新防降级
    assert.strictEqual(sign.checkAntiRollback({ version: '0.3.14' }, { currentVersion: '0.3.15', highestSeen: '0.3.16' }).ok, false);
    assert.strictEqual(sign.checkAntiRollback({ version: '0.3.17' }, { currentVersion: '0.3.15', highestSeen: '0.3.16' }).ok, true);
  });

  // ---------- 3.1 bridge ----------
  const bridge = require('../app/lib/bridge');
  const store = { bridgeOn: true, bridgePort: 17357 };
  const bud = path.join(tmp, 'bridge-ud'); fs.mkdirSync(bud, { recursive: true });
  bridge.configure({ getSettings: () => store, setSettings: p => Object.assign(store, p), userData: bud,
    secretCodec: { encrypt: s => 'enc:v1:' + Buffer.from(s).toString('base64'), decrypt: s => Buffer.from(String(s).slice(7), 'base64').toString() },
    onAdd: async () => ({ ok: true, taskId: 't1' }), statusFn: async () => ({ active: 0, doneToday: 0, port: bridge.state().port }), onFocus: async () => ({ ok: true }) });
  const req = (method, p, { body, token, origin } = {}) => new Promise((resolve, reject) => {
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({ host: '127.0.0.1', port: store.bridgePort, path: p, method,
      headers: Object.assign(data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
        token ? { Authorization: 'Bearer ' + token } : {}, origin ? { Origin: origin } : {}) },
      res => { let b = ''; res.on('data', c => b += c); res.on('end', () => { try { resolve({ code: res.statusCode, json: JSON.parse(b), headers: res.headers }); } catch (e) { resolve({ code: res.statusCode, raw: b, headers: res.headers }); } }); });
    r.on('error', reject); if (data) r.write(data); r.end();
  });
  await bridge.start();
  const O1 = 'chrome-extension://aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', O2 = 'chrome-extension://bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb';
  let key1, key2;
  await ok('3.1 bridge 配对 token 只存哈希、deviceKey 加密存储、多设备并存', async () => {
    const t1 = bridge.newPairToken();
    assert.ok(!JSON.stringify(store).includes(t1.token), 'pair token 明文落盘');
    const r1 = await req('POST', '/pair', { body: { token: t1.token }, origin: O1 });
    assert.strictEqual(r1.code, 200, JSON.stringify(r1)); key1 = r1.json.deviceKey;
    assert.ok(key1 && !JSON.stringify(store).includes(key1), 'deviceKey 明文落盘');
    const t2 = bridge.newPairToken();
    const r2 = await req('POST', '/pair', { body: { token: t2.token }, origin: O2 });
    assert.strictEqual(r2.code, 200); key2 = r2.json.deviceKey;
    assert.strictEqual(bridge.state().devices.length, 2);
    assert.strictEqual((await req('GET', '/status', { token: key1, origin: O1 })).code, 200);
    assert.strictEqual((await req('GET', '/status', { token: key2, origin: O2 })).code, 200);
    assert.strictEqual((await req('GET', '/status', { token: key1, origin: O2 })).code, 403, 'key 与 origin 须绑定');
  });
  await ok('3.1 bridge 身份挑战：不带 key 拿 HMAC 证明，扩展可本地验', async () => {
    const nonce = crypto.randomBytes(16).toString('hex');
    const r = await req('POST', '/identity', { body: { nonce }, origin: O1 });
    assert.strictEqual(r.code, 200, JSON.stringify(r));
    const expect = crypto.createHmac('sha256', key1).update('keepsake-bridge-v2:' + r.json.port + ':' + O1 + ':' + nonce).digest('hex');
    assert.ok((r.json.proofs || []).some(p => p.proof === expect), 'proof 不匹配');
    assert.ok(!JSON.stringify(r.json).includes(key1));
  });
  await ok('3.1 bridge 配对失败限速 + CORS 不反射任意 origin', async () => {
    bridge.newPairToken();
    let last;
    for (let i = 0; i < 6; i++) last = await req('POST', '/pair', { body: { token: 'wrong' + i }, origin: 'chrome-extension://cccccccccccccccccccccccccccccccc' });
    assert.strictEqual(last.code, 429, JSON.stringify(last));
    const pre = await req('OPTIONS', '/add', { origin: 'https://evil.example' });
    assert.notStrictEqual(pre.headers['access-control-allow-origin'], 'https://evil.example');
  });
  await bridge.stop();

  // ---------- 3.1 embed / settings / ai / notify ----------
  const embed = require('../app/lib/embed_browser');
  await ok('3.1 受控浏览器每站域名锁（含快手/知乎/登录域，拒 http/userinfo 伪造）', () => {
    assert.ok(embed.isAllowedUrl('kuaishou', 'https://www.kuaishou.com/profile/1'));
    assert.ok(embed.isAllowedUrl('zhihu', 'https://www.zhihu.com/people/x'));
    assert.ok(embed.isAllowedUrl('xhs', 'https://www.xiaohongshu.com/explore/1'));
    assert.ok(!embed.isAllowedUrl('xhs', 'http://www.xiaohongshu.com/explore/1'));
    assert.ok(!embed.isAllowedUrl('xhs', 'https://www.xiaohongshu.com@evil.example/'));
    assert.ok(!embed.isAllowedUrl('kuaishou', 'https://www.zhihu.com/'));
    assert.ok(!embed.isAllowedUrl('zhihu', 'https://zhihu.com.evil.example/'));
  });
  const settings = require('../app/lib/settings');
  await ok('3.1 settings 公开 DTO 不含密钥、剪贴板默认关', () => {
    const f = path.join(tmp, 'settings.json');
    fs.writeFileSync(f, JSON.stringify({ bridgeDeviceKey: 'K1', bridgePairToken: { value: 'T' }, aiKey: 'enc:v1:xx', notifyRemote: { token: 'enc:v1:yy', webhookUrl: 'http://evil.example/hook' } }));
    settings.configure({ file: f, defaultOutDir: tmp });
    const pub = settings.publicGet();
    const s = JSON.stringify(pub);
    assert.ok(!s.includes('K1') && !s.includes('enc:v1'), s);
    assert.strictEqual(pub.hasAiKey, true);
    assert.strictEqual(settings.get().clipboardWatch, false);
    assert.strictEqual(settings.get().notifyRemote.webhookUrl, '', '非 https webhook 应被清');
  });
  const ai = require('../app/lib/ai'); const notify = require('../app/lib/notify');
  await ok('3.4 AI/webhook https 限制（http 仅 localhost）', () => {
    assert.strictEqual(ai.validateAiUrl('https://api.example.com/v1').ok, true);
    assert.strictEqual(ai.validateAiUrl('http://api.example.com/v1').ok, false);
    assert.strictEqual(ai.validateAiUrl('http://127.0.0.1:11434/v1').ok, true);
    assert.throws(() => notify.buildRequest('webhook', '', 'http://evil.example/hook', 't', 'b'), /https/);
    assert.ok(notify.buildRequest('webhook', '', 'http://localhost:9999/hook', 't', 'b').url);
  });

  // ---------- 3.3 mcp / autoupdate ----------
  const mcp = require('../app/lib/mcp');
  await ok('3.3 MCP trigger 复核：开关/工具/subId/过期/nonce 重放/最小间隔', () => {
    const mud = path.join(tmp, 'mcp-ud'); fs.mkdirSync(mud, { recursive: true });
    fs.writeFileSync(path.join(mud, 'settings.json'), JSON.stringify({ mcpOn: true }));
    fs.writeFileSync(path.join(mud, 'subs.json'), JSON.stringify([{ id: 's1' }]));
    const state = mcp.newTriggerState();
    const write = (o) => fs.writeFileSync(path.join(mud, 'mcp-trigger.json'), JSON.stringify(o));
    const now = Date.now();
    write({ subId: 's1', at: now, nonce: 'a1'.padEnd(16, '0') });
    assert.strictEqual(mcp.consumeTrigger(mud, { now, state }).ok, true);
    write({ subId: 's1', at: now, nonce: 'a1'.padEnd(16, '0') });
    assert.strictEqual(mcp.consumeTrigger(mud, { now: now + 61000, state }).ok, false, 'nonce 重放');
    write({ subId: 'nope', at: now, nonce: 'a2'.padEnd(16, '0') });
    assert.strictEqual(mcp.consumeTrigger(mud, { now: now + 122000, state }).ok, false, 'subId 不存在');
    write({ subId: 's1', at: now - 3 * 60000, nonce: 'a3'.padEnd(16, '0') });
    assert.strictEqual(mcp.consumeTrigger(mud, { now, state }).ok, false, '过期');
    fs.writeFileSync(path.join(mud, 'settings.json'), JSON.stringify({ mcpOn: true, mcpTools: { trigger_check: false } }));
    write({ subId: 's1', at: now, nonce: 'a4'.padEnd(16, '0') });
    assert.strictEqual(mcp.consumeTrigger(mud, { now: now + 183000, state }).ok, false, '逐工具关');
    assert.ok(!fs.existsSync(path.join(mud, 'mcp-trigger.json')), '消费后文件取走');
  });
  await ok('3.3 MCP stdio 行解码：StringDecoder 分片中文 + 超长行丢弃', () => {
    const dec = mcp.createLineDecoder(64);
    const line = JSON.stringify({ id: 1, method: 'ping', note: '中文' }) + '\n';
    const buf = Buffer.from(line);
    let out = [];
    out = out.concat(dec.push(buf.subarray(0, buf.length - 3)));
    out = out.concat(dec.push(buf.subarray(buf.length - 3)));
    assert.strictEqual(out.length, 1); assert.ok(out[0].includes('中文'));
    const out2 = dec.push(Buffer.from('x'.repeat(200) + '\n{"id":2}\n'));
    assert.deepStrictEqual(out2, ['{"id":2}']);
  });
  const au = require('../app/lib/autoupdate');
  await ok('3.3 引擎 stable-only 校验 + getJson 重定向/上限', async () => {
    assert.strictEqual(au.validateEngineUrl('yt-dlp.exe', 'https://github.com/yt-dlp/yt-dlp/releases/download/v1/yt-dlp.exe', 'stable'), true);
    assert.strictEqual(au.validateEngineUrl('yt-dlp.exe', 'https://github.com/yt-dlp/yt-dlp-master-builds/releases/download/v1/yt-dlp.exe', 'stable'), false);
    assert.strictEqual(au.validateEngineUrl('gallery-dl.exe', 'https://evil.example/gallery-dl.exe', 'stable'), false);
    // fake transport: 相对重定向链超限
    let calls = 0;
    const transport = (url, opts, cb) => { calls++; const { EventEmitter } = require('events'); const res = new EventEmitter(); res.statusCode = 302; res.headers = { location: '/next' }; res.resume = () => {}; const rq = new EventEmitter(); rq.setTimeout = () => {}; process.nextTick(() => cb(res)); return rq; };
    await assert.rejects(() => au.getJsonPublic('https://example.com/a.json', { transport, maxRedirects: 2 }), /redirect/);
    assert.ok(calls <= 4);
  });

  // ---------- 3.4 log ----------
  const log = require('../app/lib/log');
  await ok('3.4 日志脱敏（URL query/token/路径）+ 按大小轮转', () => {
    const r = log.redact('GET https://sctapi.ftqq.com/SECRETKEY.send?token=abc123&x=1 Authorization: Bearer abcdefghijklmnop path=/Users/ge/secret/标题.mp4 SESSDATA=xyz');
    assert.ok(!/SECRETKEY|abc123|abcdefghijklmnop|SESSDATA=xyz|标题/.test(r), r);
    assert.ok(r.includes('sctapi.ftqq.com'));
    const ld = path.join(tmp, 'logs'); log.init(ld, { maxBytes: 300, maxFiles: 3 });
    for (let i = 0; i < 30; i++) log.info('t', 'line ' + i + ' ' + 'x'.repeat(40));
    const files = fs.readdirSync(ld);
    assert.ok(files.some(f => /\.log\.\d+$/.test(f)), files.join(','));
    assert.ok(files.length <= 5, files.join(','));
  });

  // ---------- 隐藏窗隔离（源码级契约，Electron 不在场） ----------
  await ok('3.1 隐藏窗 sandbox/隔离/域名锁契约', () => {
    const article = require('../app/lib/article');
    const o = article.hiddenWindowOptions();
    assert.strictEqual(o.webPreferences.sandbox, true);
    assert.strictEqual(o.webPreferences.contextIsolation, true);
    assert.strictEqual(o.webPreferences.nodeIntegration, false);
    assert.ok(o.webPreferences.partition && !o.webPreferences.partition.startsWith('persist:'));
    const xhs = require('../app/lib/xhs');
    assert.ok(xhs.isAllowedUrl('https://www.xiaohongshu.com/explore/1'));
    assert.ok(!xhs.isAllowedUrl('https://evil.example/'));
    const dy = require('../app/lib/douyincapture');
    assert.ok(dy.isAllowedUrl('https://www.douyin.com/video/1'));
    assert.ok(!dy.isAllowedUrl('https://douyin.com.evil.example/'));
    const src = fs.readFileSync(path.join(ROOT, 'extension/background.js'), 'utf8');
    assert.ok(src.includes('/identity') && !/rediscoverPort[\s\S]{0,900}Authorization/.test(src), '扩展自愈不得先发 deviceKey');
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('security batch PASS x' + pass);
})().catch(() => { console.error('security batch FAILED'); process.exit(1); });
