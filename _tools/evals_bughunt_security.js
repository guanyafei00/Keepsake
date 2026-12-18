#!/usr/bin/env node
// bug hunt 2026-12-14 主进程/安全域回归 evals（纯 Node 离线，零依赖）
// 覆盖：P2 安全4条（引擎/更新重定向 SSRF、文稿候选符号链接越界、ASR
// 下载上限+重定向、Win ffmpeg zip Zip Slip）+ P3 本域（远程规则签名覆
// 盖有效期、Bridge 限速绕过+token 过期、仅用户名代理凭据、makeCbz 根
// 目录、烧字幕 filter 转义、Notify/AI 重定向带 body、响应大小上限、
// autotest 日志脱敏、受控浏览器 userinfo、Electron fuses、stdout 上限）。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const http = require('http');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { Readable } = require('stream');

const ROOT = path.join(__dirname, '..');
const netguard = require('../app/lib/netguard');
const autoupdate = require('../app/lib/autoupdate');
const boot = require('../app/lib/engines_boot');
const asr = require('../app/lib/asr');
const textindex = require('../app/lib/textindex');
const strategy = require('../app/lib/strategy');
const bridge = require('../app/lib/bridge');
const cbz = require('../app/lib/cbz');
const subtitles = require('../app/lib/subtitles');
const notify = require('../app/lib/notify');
const ai = require('../app/lib/ai');
const embed = require('../app/lib/embed_browser');
const settings = require('../app/lib/settings');
const { settingsDto } = require('../app/lib/main_helpers');

let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); pass++; console.log('  PASS', name); }
  catch (e) { fail++; console.log('  FAIL', name, '--', (e && e.message) || e); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-bughunt-'));
function fakeRes(statusCode, headers = {}) {
  const res = new EventEmitter();
  res.statusCode = statusCode; res.headers = headers; res.resume = () => {};
  return res;
}
function fakeReq() {
  const req = new EventEmitter();
  req.setTimeout = () => {}; req.destroy = () => {};
  return req;
}

(async () => {
  console.log('== bug hunt 安全域 evals ==');

  // ---------- P2① 引擎/更新重定向 SSRF ----------
  await ok('guardHttpsHop 拒 http/userinfo/内网字面量/localhost', async () => {
    for (const u of ['http://example.com/x', 'https://user:pass@example.com/x',
      'https://127.0.0.1/x', 'https://169.254.169.254/latest/meta-data',
      'https://10.0.0.5/x', 'https://[::1]/x', 'https://localhost/x',
      'https://192.168.1.1/x', 'https://[::ffff:127.0.0.1]/x']) {
      await assert.rejects(netguard.guardHttpsHop(u, { skipDns: true }), /拒绝|只许/, u);
    }
    const g = await netguard.guardHttpsHop('https://example.com/x', { skipDns: true });
    assert.strictEqual(g.url, 'https://example.com/x');
  });
  await ok('guardHttpsHop DNS 解析到内网被拒、公网放行并给钉 IP 地址', async () => {
    await assert.rejects(
      netguard.guardHttpsHop('https://evil.example.com/x',
        { lookupImpl: async () => [{ address: '127.0.0.1', family: 4 }] }), /内网/);
    const g = await netguard.guardHttpsHop('https://cdn.example.com/x',
      { lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }] });
    assert.strictEqual(g.addrs[0].address, '93.184.216.34');
  });
  await ok('autoupdate getJson 重定向到内网被拒且不发第二跳', async () => {
    let calls = 0;
    const transport = (url, opts, cb) => {
      calls++;
      const res = fakeRes(302, { location: 'https://169.254.169.254/latest/meta-data' });
      process.nextTick(() => cb(res));
      return fakeReq();
    };
    await assert.rejects(autoupdate.getJsonPublic('https://example.com/a.json', { transport }), /内网|拒绝/);
    assert.strictEqual(calls, 1);
  });
  await ok('autoupdate getText 重定向降级 http 被拒', async () => {
    const transport = (url, opts, cb) => {
      const res = fakeRes(302, { location: 'http://example.com/a.txt' });
      process.nextTick(() => cb(res));
      return fakeReq();
    };
    await assert.rejects(autoupdate.getTextPublic('https://example.com/a.txt', 0, { transport }), /只许 https|拒绝/);
  });
  await ok('autoupdate download 重定向到内网被拒', async () => {
    let calls = 0;
    const transport = (url, opts, cb) => {
      calls++;
      const res = fakeRes(302, { location: 'https://127.0.0.1:7357/status' });
      process.nextTick(() => cb(res));
      return fakeReq();
    };
    await assert.rejects(
      autoupdate.downloadPublic('https://example.com/engine.bin', path.join(tmp, 'e.bin'), null, { transport }),
      /内网|拒绝/);
    assert.strictEqual(calls, 1);
  });
  await ok('engines dlOnce 重定向到内网被拒；公网重定向正常下载', async () => {
    let calls = 0;
    const badFetch = async () => {
      calls++;
      return { ok: false, status: 302, headers: { get: () => 'https://127.0.0.1/x' }, body: null };
    };
    await assert.rejects(boot._dlOnce('https://example.com/x', path.join(tmp, 'dl1'), null,
      { fetchImpl: badFetch, minBytes: 0 }), /内网|拒绝/);
    assert.strictEqual(calls, 1);
    const goodFetch = async url => String(url).includes('cdn.example.com')
      ? { ok: true, status: 200, headers: { get: () => '5' }, body: [Buffer.from('hello')] }
      : { ok: false, status: 302, headers: { get: () => 'https://cdn.example.com/f' }, body: null };
    const dest = path.join(tmp, 'dl2');
    await boot._dlOnce('https://example.com/x', dest, null, { fetchImpl: goodFetch, minBytes: 0 });
    assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'hello');
  });
  await ok('engines fetchCandidate 重定向到内网被拒', async () => {
    const fetchImpl = async () => ({ ok: false, status: 302, headers: { get: () => 'https://10.1.2.3/m.json' }, body: null });
    await assert.rejects(boot._fetchCandidate('https://mirror.example.com/m.json', fetchImpl, 'json'), /内网|拒绝/);
  });

  // ---------- P2② 文稿候选符号链接越界 ----------
  await ok('textindex 符号链接文稿指向界外不索引、正常文稿照常索引', async () => {
    const out = path.join(tmp, 'out'); const up = path.join(out, 'site', 'up1');
    fs.mkdirSync(up, { recursive: true });
    const secret = path.join(tmp, 'secret.txt');
    fs.writeFileSync(secret, '绝密口令 zqxsecretword 在这里');
    fs.writeFileSync(path.join(up, 'v1.mp4'), 'x');
    try { fs.symlinkSync(secret, path.join(up, 'note.md')); } catch (e) { /* 无权限环境跳过链接 */ }
    fs.writeFileSync(path.join(up, 'v2.mp4'), 'x');
    fs.writeFileSync(path.join(up, 'v2.txt'), '正常文稿 normalword 内容');
    textindex.configure({ file: path.join(tmp, 'text-index.json') });
    textindex.reindex([
      { path: path.join(up, 'v1.mp4'), src: path.join(up, 'note.md'), key: path.join(up, 'v1.mp4'), title: 'v1', up: 'up1' },
      { path: path.join(up, 'v2.mp4'), title: 'v2', up: 'up1' },
    ]);
    if (fs.lstatSync(path.join(up, 'note.md')).isSymbolicLink()) {
      assert.strictEqual(textindex.search('zqxsecretword').length, 0, '界外文稿被索引');
    }
    assert.ok(textindex.search('normalword').length >= 1, '正常文稿未索引');
    assert.strictEqual(textindex._srcAllowed(secret, path.join(up, 'v1.mp4')), false);
    assert.strictEqual(textindex._srcAllowed(path.join(up, 'v2.txt'), path.join(up, 'v2.mp4')), true);
  });

  // ---------- P2③ ASR 下载上限+重定向 ----------
  await ok('ASR 模型下载重定向到内网被拒', async () => {
    const modelsDir = path.join(tmp, 'asr-models'); fs.mkdirSync(modelsDir, { recursive: true });
    asr.configure({ binDir: tmp, modelsDir, enginesDir: tmp });
    let calls = 0;
    const transport = (url, opts, cb) => {
      calls++;
      const res = fakeRes(302, { location: 'https://127.0.0.1/model.bin' });
      process.nextTick(() => cb(res));
      return fakeReq();
    };
    await assert.rejects(asr.downloadModel('tiny', null, { transport }), /内网|拒绝/);
    assert.strictEqual(calls, 1);
  });
  await ok('ASR 模型下载超大小上限掐断、残件保留但不得超量落盘', async () => {
    const transport = (url, opts, cb) => {
      const res = Readable.from([Buffer.alloc(4096, 1), Buffer.alloc(4096, 2)]);
      res.statusCode = 200; res.headers = {};
      process.nextTick(() => cb(res));
      return fakeReq();
    };
    await assert.rejects(asr.downloadModel('tiny', null, { transport, maxBytes: 1024 }), /大小上限/);
    await new Promise(r => setTimeout(r, 50));
    // 断点续传（2026-12-18）：残件不再清（供下次 Range 续传），但安全属性
    // 保留——超上限必须掐断，落盘字节数不得超量（1024 上限 + 单 chunk 余量）
    const pp = path.join(tmp, 'asr-models', 'ggml-tiny.bin.part');
    assert.ok(fs.existsSync(pp), '残件保留（续传现场）');
    assert.ok(fs.statSync(pp).size <= 1024 + 8192, '超上限残件必须被掐断，不得超量落盘');
    const m = asr.MODELS.find(x => x.id === 'tiny');
    assert.ok(asr._modelMaxBytes(m) > m.sizeMB * 1024 * 1024, '上限应高于声明体积');
  });

  // ---------- P2④ Zip Slip ----------
  function makeZip(entries) {
    // entries: [{name, extAttr}] store 方式、crc 置 0（校验器不验 crc）
    const locals = [], centrals = [];
    let offset = 0;
    for (const e of entries) {
      const name = Buffer.from(e.name, 'utf8');
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4);
      lh.writeUInt16LE(name.length, 26);
      locals.push(lh, name);
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(20, 4); cd.writeUInt16LE(20, 6);
      cd.writeUInt16LE(name.length, 28);
      cd.writeUInt32LE(e.extAttr || 0, 38);
      cd.writeUInt32LE(offset, 42);
      centrals.push(cd, name);
      offset += 30 + name.length;
    }
    const cdBuf = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12); eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cdBuf, eocd]);
  }
  await ok('zip 条目校验拒 ../绝对路径/盘符/符号链接、放行正常包', async () => {
    const cases = [
      ['../evil.exe', 0, false], ['a/../../evil.exe', 0, false],
      ['/abs/evil.exe', 0, false], ['C:\\evil.exe', 0, false],
      ['..\\evil.exe', 0, false],
      ['link', (0o120777 << 16) >>> 0, false],
      ['ffmpeg-9.1/bin/ffmpeg.exe', (0o100755 << 16) >>> 0, true],
    ];
    for (const [name, extAttr, want] of cases) {
      const zp = path.join(tmp, 't.zip');
      fs.writeFileSync(zp, makeZip([{ name, extAttr }]));
      assert.strictEqual(boot._validateZipEntries(zp).ok, want, name);
    }
  });
  await ok('winExpand 对 Zip Slip 包在解压前拒绝', async () => {
    const zp = path.join(tmp, 'slip.zip');
    fs.writeFileSync(zp, makeZip([{ name: '../ffmpeg.exe' }]));
    await assert.rejects(boot.winExpand(zp, tmp, {}), /Zip Slip|越界/);
  });

  // ---------- P3 远程规则签名覆盖有效期 ----------
  await ok('远程规则 v2 签名覆盖有效期：篡改 expiresAt 被拒、存量无日期旧签仍认', async () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const pubHex = publicKey.export({ format: 'der', type: 'spki' }).toString('hex');
    const now = Date.now();
    const base = { version: '2026-12-14', rules: [{ host: 'bilibili.com', sleep: 5 }],
      issuedAt: now, expiresAt: now + 30 * 86400000 };
    const sign = j => crypto.sign(null, strategy.rulesSigPayload(j), privateKey).toString('base64');
    const signed = { ...base, sig: sign(base) };
    assert.strictEqual(strategy.verifyRulesSig(signed, pubHex).ok, true);
    const tampered = { ...signed, expiresAt: now + 3650 * 86400000 };
    assert.strictEqual(strategy.verifyRulesSig(tampered, pubHex).ok, false, '延长有效期未被拒');
    // 旧签名对象 + 事后添加日期 → 拒
    const legacyBase = { version: base.version, rules: base.rules };
    const legacySig = crypto.sign(null,
      Buffer.from(JSON.stringify(legacyBase), 'utf8'), privateKey).toString('base64');
    assert.strictEqual(strategy.verifyRulesSig({ ...legacyBase, sig: legacySig }, pubHex).ok, true, '存量无日期旧签应兼容');
    assert.strictEqual(strategy.verifyRulesSig(
      { ...legacyBase, issuedAt: now, expiresAt: now + 86400000, sig: legacySig }, pubHex).ok, false,
      '旧签+未入签日期应拒绝');
    // 跨度超封顶（即使签名有效）
    const longBase = { ...base, expiresAt: now + 400 * 86400000 };
    assert.strictEqual(strategy.verifyRulesSig({ ...longBase, sig: sign(longBase) }, pubHex).ok, false);
  });

  // ---------- P3 Bridge 限速+过期 ----------
  await ok('Bridge 配对限速轮换 Origin 不能绕过；过期 deviceKey 被拒', async () => {
    const store = { bridgeOn: true, bridgePort: 18000 + Math.floor(Math.random() * 2000) };
    bridge.configure({
      getSettings: () => store,
      setSettings: p => Object.assign(store, p),
      userData: tmp,
      onAdd: async () => ({ ok: true }),
      statusFn: async () => ({ active: 0 }),
      secretCodec: { encrypt: v => v, decrypt: v => v },
    });
    const started = await bridge.start();
    assert.ok(started.ok, 'bridge 启动失败');
    const port = started.port;
    const req = (method, p, { body, token, origin } = {}) => new Promise((resolve, reject) => {
      const data = body ? JSON.stringify(body) : null;
      const r = http.request({ host: '127.0.0.1', port, path: p, method, headers: Object.assign(
        data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
        token ? { Authorization: 'Bearer ' + token } : {},
        origin ? { Origin: origin } : {}) }, res => {
        let buf = ''; res.on('data', c => buf += c);
        res.on('end', () => { try { resolve({ code: res.statusCode, json: JSON.parse(buf) }); } catch (e) { resolve({ code: res.statusCode }); } });
      });
      r.on('error', reject);
      if (data) r.write(data);
      r.end();
    });
    try {
      for (let i = 0; i < 5; i++) {
        const r = await req('POST', '/pair', { body: { token: 'wrong' }, origin: 'chrome-extension://fake' + i });
        assert.strictEqual(r.code, 403, '第 ' + i + ' 次应 403');
      }
      const sixth = await req('POST', '/pair', { body: { token: 'wrong' }, origin: 'chrome-extension://brandnew' });
      assert.strictEqual(sixth.code, 429, '轮换 Origin 绕过了限速');
      // 过期设备
      const ORIGIN = 'chrome-extension://abcdefghijklmno';
      store.bridgeDevices = [{ id: 'd1', origin: ORIGIN, keyEnc: 'oldkey',
        createdAt: Date.now() - bridge.DEVICE_KEY_TTL - 1000, lastSeenAt: 0 }];
      store.bridgeOrigins = [ORIGIN];
      const expired = await req('GET', '/status', { token: 'oldkey', origin: ORIGIN });
      assert.strictEqual(expired.code, 401);
      assert.ok(/过期/.test(expired.json.error || ''), '过期未显形: ' + JSON.stringify(expired.json));
      // 未过期设备正常
      store.bridgeDevices = [{ id: 'd2', origin: ORIGIN, keyEnc: 'newkey',
        createdAt: Date.now(), expiresAt: Date.now() + bridge.DEVICE_KEY_TTL, lastSeenAt: 0 }];
      const fresh = await req('GET', '/status', { token: 'newkey', origin: ORIGIN });
      assert.strictEqual(fresh.code, 200, JSON.stringify(fresh.json));
      assert.strictEqual(bridge._deviceExpired({ createdAt: 0 }), true, '无日期畸形设备应视为过期');
    } finally { await bridge.stop(); }
  });

  // ---------- P3 仅用户名代理凭据 ----------
  await ok('仅用户名代理凭据不回渲染层（publicGet + settingsDto）', async () => {
    const file = path.join(tmp, 'settings.json');
    fs.writeFileSync(file, JSON.stringify({ proxy: 'http://tokenonly@127.0.0.1:7890', outDir: tmp }));
    settings.configure({ file, defaultOutDir: tmp });
    const pub = settings.publicGet();
    assert.ok(!String(pub.proxy).includes('tokenonly'), 'publicGet 泄漏仅用户名凭据: ' + pub.proxy);
    assert.strictEqual(pub.hasProxyAuth, true);
    const dto = settingsDto({ proxy: 'socks5://tokenonly@127.0.0.1:1080' });
    assert.ok(!String(dto.proxy).includes('tokenonly'), 'settingsDto 泄漏');
    assert.strictEqual(dto.hasProxyAuth, true);
  });

  // ---------- P3 makeCbz 根目录 ----------
  await ok('makeCbz 拒文件系统根与应用根目录', async () => {
    assert.strictEqual(cbz.isForbiddenCbzDir(path.parse(tmp).root), true);
    assert.strictEqual(cbz.isForbiddenCbzDir(tmp, [tmp]), true);
    assert.strictEqual(cbz.isForbiddenCbzDir(path.join(tmp, 'work')), false);
    const r = await cbz.makeCbzFromDir(path.parse(tmp).root, {}, {});
    assert.strictEqual(r.ok, false);
  });

  // ---------- P3 烧字幕 filter 转义 ----------
  await ok('烧字幕 staging 固定安全名（特殊字符路径不进 filter）', async () => {
    const dir = path.join(tmp, "burn [x];,=y'z");
    fs.mkdirSync(dir, { recursive: true });
    // hermetic：win32 文件名冒号是 NTFS ADS 流（写入"成功"、copyfile EINVAL），POSIX 合法
    const srt = path.join(dir, (process.platform === 'win32' ? 'ab.zh.srt' : 'a:b.zh.srt'));
    fs.writeFileSync(srt, '1\n00:00:00,000 --> 00:00:01,000\nhello\n');
    const staged = subtitles.stageBurnSubtitle(srt, tmp);
    try {
      assert.strictEqual(staged.filter, "subtitles='sub.srt'");
      assert.ok(fs.existsSync(path.join(staged.dir, 'sub.srt')));
    } finally { staged.cleanup(); }
    assert.ok(!fs.existsSync(staged.dir), 'staging 未清理');
  });

  // ---------- P3 Notify/AI 重定向带 body + 响应上限 ----------
  await ok('Notify 跨域重定向不跟随（body/token 不外发）、同源可跟', async () => {
    const calls = [];
    const orig = global.fetch;
    global.fetch = async (url, opts) => {
      calls.push({ url, body: opts && opts.body });
      return { ok: false, status: 307, headers: { get: () => 'https://evil.example.com/hook' },
        text: async () => '' };
    };
    try {
      notify.resetThrottle();
      const r = await notify.pushEvent('gone', 't', 'b', {
        settings: { get: () => ({ notifyRemote: { enable: true, channel: 'webhook',
          webhookUrl: 'https://hooks.example.com/x', events: {} } }) },
        secure: null, log: null,
      });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(calls.length, 1, '跨域重定向被跟随，body 已外发');
    } finally { global.fetch = orig; }
  });
  await ok('AI 跨域重定向不带 Authorization/body 跟随', async () => {
    ai.configure({ url: 'https://api.example.com/v1', key: 'sk-test', model: 'm' });
    let calls = 0;
    const fetchImpl = async () => {
      calls++;
      return { ok: false, status: 307, headers: { get: () => 'https://evil.example.com/v1/chat/completions' },
        text: async () => 'redirect' };
    };
    await assert.rejects(ai.run('summary', '文稿', { fetchImpl }), /307/);
    assert.strictEqual(calls, 1);
  });
  await ok('readBodyCapped 流式超限截断并标记', async () => {
    const body = new ReadableStream({
      start(c) { c.enqueue(new TextEncoder().encode('x'.repeat(5000))); c.close(); },
    });
    const r = await netguard.readBodyCapped({ body }, 1024);
    assert.strictEqual(r.truncated, true);
    assert.strictEqual(Buffer.byteLength(r.text), 1024);
    const small = await netguard.readBodyCapped({ text: async () => '{"a":1}' }, 1024);
    assert.deepStrictEqual(JSON.parse(small.text), { a: 1 });
  });

  // ---------- P3 autotest 日志 / userinfo / fuses / stdout（源码+配置断言） ----------
  await ok('autotest 不打印完整 settings', async () => {
    const main = require('./hermetic').readSrc('app/main.js');
    assert.ok(!main.includes("JSON.stringify(settings.get())"), '仍打印完整 settings');
    assert.ok(main.includes("'[autotest] settings:', JSON.stringify(settingsDto())"));
  });
  await ok('受控浏览器拒 userinfo URL', async () => {
    assert.strictEqual(embed.isAllowedUrl('xhs', 'https://user:pass@www.xiaohongshu.com/explore'), false);
    assert.strictEqual(embed.isAllowedUrl('xhs', 'https://www.xiaohongshu.com/explore'), true);
  });
  await ok('Electron fuses 已配置为安全值', async () => {
    const pkg = JSON.parse(fs.readFileSync(path.join(ROOT, 'app/package.json'), 'utf8'));
    const f = pkg.build.electronFuses;
    assert.ok(f, 'electronFuses 未配置');
    assert.strictEqual(f.runAsNode, false);
    assert.strictEqual(f.enableNodeOptionsEnvironmentVariable, false);
    assert.strictEqual(f.enableNodeCliInspectArguments, false);
    assert.strictEqual(f.enableEmbeddedAsarIntegrityValidation, true);
    assert.strictEqual(f.onlyLoadAppFromAsar, true);
    // grantFileProtocolExtraPrivileges 必须为 true（2026-12-14 打包实测 A/B）：
    // false 时打包版 win.loadFile('index.html') 直接 ERR_FILE_NOT_FOUND（asar 内
    // file:// 加载被拒，窗口空白=出货即砖），且渲染层封面走 file:// 直链。
    // 要再关此 fuse，前提是 UI+本地媒体先迁自定义特权协议（app://），在此之前
    // 谁改回 false 谁先跑打包冒烟证明窗口能打开。
    assert.strictEqual(f.grantFileProtocolExtraPrivileges, true);
    assert.strictEqual(f.enableCookieEncryption, true);
  });
  await ok('stdout/stderr 积累点均有上限（源码断言）', async () => {
    const checks = [
      ['app/main.js', /err = \(err \+ d\)\.slice\(-65536\)/],
      ['app/lib/asr.js', /out = \(out \+ d\)\.slice\(-65536\)/],
      ['app/lib/cbz.js', /err = \(err \+ d\)\.slice\(-65536\)/],
      ['app/lib/engine_probe.js', /out\.length < 65536/],
      ['app/lib/identify.js', /32 \* 1024 \* 1024/],
      ['app/lib/enc.js', /o\.length < 4096/],
    ];
    for (const [f, re] of checks) {
      assert.ok(re.test(fs.readFileSync(path.join(ROOT, f), 'utf8')), f + ' 缺 stdout 上限');
    }
  });
  await ok('签名工具与验签 payload 一致（含有效期入签）', async () => {
    const tool = fs.readFileSync(path.join(ROOT, '_tools/sign_rules.js'), 'utf8');
    assert.ok(tool.includes('issuedAt: j.issuedAt, expiresAt: j.expiresAt'), 'sign_rules 未同步 v2 payload');
  });

  console.log(`== 安全域 evals：${pass} PASS / ${fail} FAIL ==`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FAIL:', e); process.exit(1); });
