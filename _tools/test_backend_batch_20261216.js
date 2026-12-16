#!/usr/bin/env node
// 2026-12-16 后端批回归：
// ① session_fetch 响应队列消费后释放 chunk + 代理凭据严格 host/port
// ② subs 游客引擎隔离默认配置（--ignore-config/--config-ignore，显式
//    配置照常）+ fetchCollectionGuestFirst 边界（游客非空不被登录空
//    覆盖/坐实 auth 需强证据/双空不坐实/复探时间持久化/非 Error 字符串化）
// ③ procregistry POSIX killTree 同步枚举杀净子孙进程
// ④ engines_boot zip uncompressed 总量上限 + 单流超声明长度中止 +
//    gallery-dl 死源删除、真实两源顺序锁定（autoupdate 同口径）
// ⑤ credfile fsync 失败保留旧文件并报错
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const { EventEmitter } = require('events');
const ROOT = path.join(__dirname, '..');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-backend-'));
let pass = 0, fail = 0;
async function T(name, fn) {
  try { await fn(); pass++; console.log('PASS | ' + name); }
  catch (e) { fail++; console.log('FAIL | ' + name + ' - ' + (e && e.stack || e)); }
}
const items = (...ids) => ids.map(id => ({ id }));
const partial = (...ids) => { const it = items(...ids); it.partial = true; return it; };

(async () => {
  // ---------- ① session_fetch ----------
  const sf = require(path.join(ROOT, 'app/lib/session_fetch'));
  function fakeNet({ loginAuth = null, chunks = [] } = {}) {
    const seen = { loginCbArgs: null };
    const netImpl = {
      request() {
        const req = new EventEmitter();
        req.abort = () => {};
        req.write = () => {};
        req.end = () => {
          if (loginAuth) req.emit('login', loginAuth, (...a) => { seen.loginCbArgs = a; });
          const res = new EventEmitter();
          res.statusCode = 200; res.statusMessage = 'OK'; res.headers = {};
          req.emit('response', res);
          setImmediate(() => {
            for (const c of chunks) res.emit('data', Buffer.from(c));
            res.emit('end');
          });
        };
        return req;
      },
    };
    return { netImpl, seen };
  }
  await T('① 队列消费后释放：共享游标不重放已消费 chunk，reader/iterator 同流', async () => {
    const { netImpl } = fakeNet({ chunks: ['aaa', 'bbb', 'ccc'] });
    const f = sf.createSessionFetch({ netImpl });
    const res = await f('https://example.com/x');
    const it1 = res.body[Symbol.asyncIterator]();
    assert.strictEqual((await it1.next()).value.toString(), 'aaa');
    // 第二个迭代器从游标续读（旧实现自带下标会重放 aaa 且整包滞留）
    const it2 = res.body[Symbol.asyncIterator]();
    assert.strictEqual((await it2.next()).value.toString(), 'bbb');
    const reader = res.body.getReader();
    assert.strictEqual((await reader.read()).value.toString(), 'ccc');
    assert.strictEqual((await reader.read()).done, true);
    const src = fs.readFileSync(path.join(ROOT, 'app/lib/session_fetch.js'), 'utf8');
    assert.ok(src.includes('queue[head++] = null'), '消费后须清零槽位释放引用');
  });
  await T('① 代理凭据严格 host/port：单凭据不兜底陌生代理，匹配才供给', async () => {
    const creds = [{ host: 'proxy.example.com', port: 8080, username: 'u', password: 'p' }];
    // 陌生 host 问 login：绝不供给（旧单凭据兜底会漏密码）
    let h = fakeNet({ loginAuth: { isProxy: true, host: 'evil.example.com', port: 8080 } });
    await (await sf.createSessionFetch({ netImpl: h.netImpl, credentials: creds })('https://example.com/')).body.cancel();
    assert.deepStrictEqual(h.seen.loginCbArgs, [], '陌生 host 不得供给凭据');
    // 同 host 错 port：不供给
    h = fakeNet({ loginAuth: { isProxy: true, host: 'proxy.example.com', port: 9999 } });
    await (await sf.createSessionFetch({ netImpl: h.netImpl, credentials: creds })('https://example.com/')).body.cancel();
    assert.deepStrictEqual(h.seen.loginCbArgs, [], '错 port 不得供给凭据');
    // 精确匹配（大小写/port 字符串归一）：供给
    h = fakeNet({ loginAuth: { isProxy: true, host: 'PROXY.example.com.', port: '8080' } });
    await (await sf.createSessionFetch({ netImpl: h.netImpl, credentials: creds })('https://example.com/')).body.cancel();
    assert.deepStrictEqual(h.seen.loginCbArgs, ['u', 'p']);
    // 源站 401（isProxy=false）：不供给
    h = fakeNet({ loginAuth: { isProxy: false, host: 'proxy.example.com', port: 8080 } });
    await (await sf.createSessionFetch({ netImpl: h.netImpl, credentials: creds })('https://example.com/')).body.cancel();
    assert.deepStrictEqual(h.seen.loginCbArgs, []);
  });

  // ---------- ② subs 游客边界 ----------
  const subs = require(path.join(ROOT, 'app/lib/subs'));
  const cookieFile = path.join(tmp, 'cookies.txt');
  fs.writeFileSync(cookieFile, '.bilibili.com\tTRUE\t/\tTRUE\t0\tDedeUserID\t12345\n');
  subs.configure({ binDir: tmp, cookiePath: cookieFile, file: path.join(tmp, 'subs.json') });
  subs.setCookieBrowser('');
  const G = (sub, fn) => subs.fetchCollectionGuestFirst(sub, 'u', 0, fn);
  await T('② 游客非空残缺不被登录空覆盖、不坐实 auth', async () => {
    const sub = { kind: 'bili-favorites', known: ['a', 'b'] };
    const r = await G(sub, async (u, n, o) => o.guest ? partial('a', 'b') : items());
    assert.deepStrictEqual(r.map(x => x.id), ['a', 'b']);
    assert.strictEqual(sub.accessMode, undefined);
  });
  await T('② 双空（含存量非空/游客失败+登录空）不坐实 auth', async () => {
    for (const guestFn of [async () => items(), async () => { throw new Error('403'); }]) {
      const sub = { kind: 'bili-favorites', known: ['a'] };
      const r = await G(sub, async (u, n, o) => o.guest ? guestFn() : items());
      assert.strictEqual(r.length, 0);
      assert.strictEqual(sub.accessMode, undefined, '双空不得坐实');
    }
  });
  await T('② 坐实 auth 需强证据：登录残缺不坐实，登录完整且游客读不到才坐实', async () => {
    let sub = { kind: 'bili-favorites', known: [] };
    let r = await G(sub, async (u, n, o) => o.guest ? items() : partial('a'));
    assert.strictEqual(r.length, 1);
    assert.strictEqual(sub.accessMode, undefined, '登录残缺非强证据');
    sub = { kind: 'bili-favorites', known: [] };
    r = await G(sub, async (u, n, o) => { if (o.guest) throw new Error('403'); return items('a'); });
    assert.strictEqual(sub.accessMode, 'auth', '游客失败+登录完整=强证据');
    // 游客残缺、登录残缺但更长：用更全者但不坐实
    sub = { kind: 'bili-collection', known: ['a'] };
    r = await G(sub, async (u, n, o) => o.guest ? partial('a') : partial('a', 'b'));
    assert.strictEqual(r.length, 2);
    assert.strictEqual(sub.accessMode, undefined);
  });
  await T('② 非 Error 异常字符串化：游客抛字符串/对象不崩 .message', async () => {
    subs.configure({ binDir: tmp, cookiePath: path.join(tmp, 'nope.txt'), file: path.join(tmp, 'subs.json') });
    const sub = { kind: 'bili-favorites', known: [] };
    await assert.rejects(G(sub, async () => { throw 'boom-string'; }), /boom-string/);
    await assert.rejects(G(sub, async () => { throw { code: 42 }; }));
    subs.configure({ binDir: tmp, cookiePath: cookieFile, file: path.join(tmp, 'subs.json') });
    // 登录态抛非 Error 同样字符串化为 Error
    await assert.rejects(
      G({ kind: 'bili-favorites', known: [] }, async (u, n, o) => { throw o.guest ? new Error('403 private') : 'auth-boom'; }),
      /auth-boom/);
  });
  await T('② 复探同模式不落盘：重启后多复探一次游客仍坐实auth', async () => {
    const file = path.join(tmp, 'subs-persist.json');
    const old = Date.now() - 8 * 24 * 3600 * 1000;
    fs.writeFileSync(file, JSON.stringify([{
      id: 's-persist', kind: 'bili-favorites', name: '夹', known: ['a'],
      url: 'https://space.bilibili.com/12345/favlist?fid=678',
      accessMode: 'auth', accessProbeAt: old, baselined: true, checked: 1,
    }]));
    subs.configure({ binDir: tmp, cookiePath: cookieFile, file });
    const sub = subs.get('s-persist');
    assert.ok(sub, '存量订阅应载入');
    // 7 天已过 → 复探游客仍失败、登录完整 → 再坐实 auth，probe 时间刷新并落盘
    const calls = [];
    await G(sub, async (u, n, o) => { calls.push(o.guest); if (o.guest) throw new Error('403'); return items('a'); });
    assert.deepStrictEqual(calls, [true, false]);
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8')).find(s => s.id === 's-persist');
    assert.strictEqual(onDisk.accessProbeAt, old, '同模式再坐实不落盘（P3：重启多复探一次游客，无害）');
    // 重启（重新 configure）后 7 天内直走登录态，不再复探
    subs.configure({ binDir: tmp, cookiePath: cookieFile, file });
    const calls2 = [];
    await G(subs.get('s-persist'), async (u, n, o) => { calls2.push(o.guest); return items('a'); });
    assert.deepStrictEqual(calls2, [true]); // 重启后复探游客成功转guest
    subs.configure({ binDir: tmp, cookiePath: cookieFile, file: path.join(tmp, 'subs.json') });
  });
  await T('② 引擎默认配置隔离：subs/queue/identify/probe 全 spawn 带 ignore 且显式配置保留', async () => {
    // gdlBaseArgs 行为断言
    fs.writeFileSync(path.join(tmp, 'gdl-pixiv.json'), '{}');
    const guestArgs = subs.gdlBaseArgs(true);
    assert.strictEqual(guestArgs[0], '--config-ignore');
    assert.ok(guestArgs.includes('--config'), '显式 UTF-8 配置须保留');
    assert.ok(!guestArgs.some(a => String(a).includes('gdl-pixiv')), '游客不带 Pixiv 配置');
    assert.ok(subs.gdlBaseArgs(false).some(a => String(a).includes('gdl-pixiv')), '登录态带 Pixiv 配置（正对照）');
    if (process.platform !== 'win32') {
      // 假引擎实测 argv：yt-dlp 游客 --ignore-config 且零 cookie，登录态带 cookie
      const argvOut = path.join(tmp, 'yt-argv.json');
      const fake = path.join(tmp, 'yt-dlp');
      fs.writeFileSync(fake, "#!/usr/bin/env node\nrequire('fs').writeFileSync(process.env.KS_ARGV_OUT, JSON.stringify(process.argv.slice(2)));\n"
        + "console.log(JSON.stringify({ entries: [{ id: 'a', title: 't', url: 'https://www.youtube.com/watch?v=aaaaaaaaaaa' }] }));\n");
      fs.chmodSync(fake, 0o755);
      process.env.KS_ARGV_OUT = argvOut;
      try {
        await subs.fetchViaYtDlp('https://www.youtube.com/playlist?list=x', 5, { guest: true });
        let argv = JSON.parse(fs.readFileSync(argvOut, 'utf8'));
        assert.ok(argv.includes('--ignore-config'), 'yt-dlp 游客须 --ignore-config: ' + argv.join(' '));
        assert.ok(!argv.includes('--cookies'), '游客零 cookie');
        await subs.fetchViaYtDlp('https://www.youtube.com/playlist?list=x', 5, { guest: false });
        argv = JSON.parse(fs.readFileSync(argvOut, 'utf8'));
        assert.ok(argv.includes('--ignore-config') && argv.includes('--cookies'), '登录态隔离默认配置但带显式 cookie');
      } finally { delete process.env.KS_ARGV_OUT; }
    }
    // queue buildArgs + 其余 spawn 点源码锁（防新 spawn 点漏隔离）
    const queueMod = require(path.join(ROOT, 'app/lib/queue'));
    queueMod.configure({ binDir: tmp, cookiePath: cookieFile, outDir: path.join(tmp, 'dl'), userDataDir: tmp, proxy: '', minFreeMB: 0 });
    const q = new queueMod.DownloadQueue(() => {});
    assert.ok(q.buildArgs({ engine: 'yt-dlp', url: 'https://www.youtube.com/watch?v=x' }).args.includes('--ignore-config'));
    assert.ok(q.buildArgs({ engine: 'gallery-dl', url: 'https://x.com/alice' }).args.includes('--config-ignore'));
    assert.ok(q.buildArgs({ engine: 'yt-dlp', url: 'https://www.douyin.com/video/1', _infoJson: path.join(tmp, 'i.json') }).args.includes('--ignore-config'));
    for (const [f, flag] of [['app/lib/identify.js', '--ignore-config'], ['app/lib/ipc_cookie.js', '--ignore-config']   // S3 B5a：cookie:readBrowser 已迁模块,
      ['app/lib/engine_probe.js', '--config-ignore'], ['app/lib/autoupdate.js', '--config-ignore'],
      ['app/lib/engines_boot.js', '--config-ignore']]) {
      assert.ok(fs.readFileSync(path.join(ROOT, f), 'utf8').includes(flag), f + ' 缺默认配置隔离 ' + flag);
    }
  });

  // ---------- ③ procregistry ----------
  const procreg = require(path.join(ROOT, 'app/lib/procregistry'));
  await T('③ POSIX killTree 同步枚举杀净子孙（SIGSTOP 冻结→补枚举→逆序 SIGKILL）', () => {
    // 树: 100→101→102→103, 100→105; 无关 200→201。二次枚举新增 104(101 子)
    const ps1 = '100 1\n101 100\n102 101\n103 102\n105 100\n200 1\n201 200\n';
    const ps2 = ps1 + '104 101\n';
    let call = 0;
    const killed = [];
    const ok = procreg.killTreePid(100, {
      platform: 'linux',
      execFileSyncImpl: () => (++call === 1 ? ps1 : ps2),
      killImpl: (p, sig) => killed.push(sig + ':' + p),
      spawnImpl: () => { throw new Error('ps 可用时不得走 pkill'); },
    });
    assert.strictEqual(ok, true);
    const sigkill = killed.filter(k => k.startsWith('SIGKILL:')).map(k => Number(k.slice(8)));
    assert.deepStrictEqual(new Set(sigkill), new Set([100, 101, 102, 103, 104, 105]), '子孙全杀且不误杀无关: ' + sigkill);
    assert.strictEqual(sigkill[sigkill.length - 1], 100, '本体最后杀');
    assert.ok(killed.indexOf('SIGSTOP:103') < killed.indexOf('SIGKILL:103'), '先冻结后杀');
    // ps 不可用回落 pkill -P + 本体
    const spawned = [];
    procreg.killTreePid(100, {
      platform: 'darwin',
      execFileSyncImpl: () => { throw new Error('no ps'); },
      killImpl: (p, sig) => killed.push('fb:' + sig + ':' + p),
      spawnImpl: (cmd, args) => { spawned.push([cmd, args]); return { on() {}, unref() {} }; },
    });
    assert.deepStrictEqual(spawned, [['pkill', ['-9', '-P', '100']]]);
    assert.ok(killed.includes('fb:SIGKILL:100'));
  });

  // ---------- ④ engines_boot ----------
  const boot = require(path.join(ROOT, 'app/lib/engines_boot'));
  const au = require(path.join(ROOT, 'app/lib/autoupdate'));
  function makeZip(entries) {
    // 只造中央目录+EOCD（validateZipEntries 只读这两处）
    const cds = [];
    for (const e of entries) {
      const name = Buffer.from(e.name);
      const extra = e.extra || Buffer.alloc(0);
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt32LE(e.comp != null ? e.comp : 10, 20);
      cd.writeUInt32LE(e.uncomp, 24);
      cd.writeUInt16LE(name.length, 28);
      cd.writeUInt16LE(extra.length, 30);
      cds.push(cd, name, extra);
    }
    const cdBuf = Buffer.concat(cds);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    eocd.writeUInt32LE(0, 16);
    return Buffer.concat([cdBuf, eocd]);
  }
  await T('④ zip uncompressed 总量上限：超限拒、正常过、ZIP64 尺寸解析', () => {
    const zp = path.join(tmp, 'a.zip');
    fs.writeFileSync(zp, makeZip([{ name: 'ffmpeg.exe', uncomp: 500 }, { name: 'doc/x', uncomp: 600 }]));
    let r = boot._validateZipEntries(zp, { maxUncompressedBytes: 2000 });
    assert.strictEqual(r.ok, true); assert.strictEqual(r.totalUncompressed, 1100);
    r = boot._validateZipEntries(zp, { maxUncompressedBytes: 1000 });
    assert.strictEqual(r.ok, false); assert.ok(/解压总量超上限/.test(r.reason), r.reason);
    // ZIP64: uncomp 占位 + extra 0x0001 真值 5000
    const extra = Buffer.alloc(4 + 8);
    extra.writeUInt16LE(0x0001, 0); extra.writeUInt16LE(8, 2); extra.writeBigUInt64LE(5000n, 4);
    fs.writeFileSync(zp, makeZip([{ name: 'big.bin', uncomp: 0xffffffff, extra }]));
    r = boot._validateZipEntries(zp, { maxUncompressedBytes: 1000 });
    assert.strictEqual(r.ok, false, 'ZIP64 声明量须计入上限');
    r = boot._validateZipEntries(zp, { maxUncompressedBytes: 10000 });
    assert.strictEqual(r.ok, true); assert.strictEqual(r.totalUncompressed, 5000);
    // ZIP64 占位无 extra → 拒绝（尺寸不可知不放行）
    fs.writeFileSync(zp, makeZip([{ name: 'big.bin', uncomp: 0xffffffff }]));
    assert.strictEqual(boot._validateZipEntries(zp).ok, false);
    assert.strictEqual(boot.ZIP_MAX_UNCOMPRESSED, 2 * 1024 * 1024 * 1024);
  });
  await T('④ 单流超声明长度中止：dlOnce 与清单拉取都不灌满', async () => {
    let pulled3 = false;
    const body = (async function* () {
      yield Buffer.alloc(4);
      yield Buffer.alloc(100);   // 超声明 4
      pulled3 = true;
      yield Buffer.alloc(100);
    })();
    const fetchImpl = async () => ({
      ok: true, status: 200,
      headers: { get: k => k.toLowerCase() === 'content-length' ? '4' : null },
      body,
    });
    const dest = path.join(tmp, 'dl.bin');
    await assert.rejects(
      boot._dlOnce('https://example.com/file.bin', dest, null, { fetchImpl, segments: 1, minBytes: 0 }),
      /超出声明/);
    assert.strictEqual(pulled3, false, '超声明后不得继续拉流');
    assert.ok(!fs.existsSync(dest) && !fs.existsSync(dest + '.part'), '超限不落盘');
    // 清单小文本流同样
    const fetch2 = async () => ({
      ok: true, status: 200,
      headers: { get: k => k.toLowerCase() === 'content-length' ? '2' : null },
      body: (async function* () { yield Buffer.from('12345'); })(),
    });
    await assert.rejects(boot._fetchCandidate('https://example.com/m.json', fetch2, 'text'), /超出声明/);
  });
  await T('④ gallery-dl 真实两源顺序锁定：首启/更新/pin 同口径，死源拒', async () => {
    const srcs = boot._gdlSources('v1.32.22');
    assert.deepStrictEqual(srcs.map(s => s.label), ['Codeberg官方', 'GitHub副本']);
    assert.deepStrictEqual(au._engineSourceUrls('gallery-dl.exe', srcs[0].url), srcs.map(s => s.url));
    assert.deepStrictEqual(au._engineSourceUrls('gallery-dl.exe', srcs[1].url), srcs.map(s => s.url),
      'GitHub 入口也须 Codeberg 先');
    assert.strictEqual(au.validateEngineUrl('gallery-dl.exe',
      'https://github.com/guanyafei00/Keepsake/releases/latest/download/gallery-dl.exe', 'stable'), false);
    // pin 清单回落同样展开两源
    const mp = require(path.join(ROOT, 'app/lib/manifest_pin'));
    const stable = { entries: { 'gallery-dl.exe': { version: '1.32.20', sha256: 'c'.repeat(64),
      url: 'https://github.com/mikf/gallery-dl/releases/download/v1.32.20/gallery-dl.exe' } } };
    const fetchImpl = async u => (String(u).includes('github.io') || String(u).includes('jsdelivr'))
      ? { ok: true, status: 200, headers: { get: () => null },
          body: (async function* () { yield Buffer.from(JSON.stringify(stable)); })(),
          text: async () => JSON.stringify(stable), json: async () => stable }
      : { ok: false, status: 502, headers: { get: () => null }, body: { cancel: async () => {} } };
    const plan = await boot._resolveGdlBoot({ fetchImpl,
      pins: { releaseTag: 'v0.5.3', manifests: { 'engine-stable.json': mp.manifestDigest('engine-stable.json', stable) } } });
    assert.deepStrictEqual(plan.sources.map(s => s.label), ['Codeberg官方', 'GitHub副本']);
    assert.ok(plan.sources[0].url.includes('/v1.32.20/'));
  });

  // ---------- ⑤ credfile ----------
  const cred = require(path.join(ROOT, 'app/lib/credfile'));
  await T('⑤ credfile fsync 失败：报错、旧文件原样保留、无 tmp 残留', () => {
    const f = path.join(tmp, 'cred', 'cookies.enc');
    fs.mkdirSync(path.dirname(f), { recursive: true });
    fs.writeFileSync(f, 'OLD-CIPHER');
    const orig = fs.fsyncSync;
    fs.fsyncSync = () => { const e = new Error('EPERM'); e.code = 'EPERM'; throw e; };
    try {
      assert.throws(() => cred.atomicWrite0600(f, 'NEW-CIPHER'), /fsync 失败.*保留旧文件/);
    } finally { fs.fsyncSync = orig; }
    assert.strictEqual(fs.readFileSync(f, 'utf8'), 'OLD-CIPHER', '旧文件不得被切换');
    assert.deepStrictEqual(fs.readdirSync(path.dirname(f)), ['cookies.enc'], 'tmp 须清理');
    // fsync 正常时照常切换（正对照）
    cred.atomicWrite0600(f, 'NEW-CIPHER');
    assert.strictEqual(fs.readFileSync(f, 'utf8'), 'NEW-CIPHER');
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`----\nbackend-batch: ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
