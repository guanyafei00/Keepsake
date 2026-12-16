'use strict';
// 2026-12-16 后端清单回归：gzip 声明闸 / 游客回落分类器（subs+queue
// 共用）/ B站本体不游客 / duplicate downloading 强制登录重试 /
// rename 占用重试 / procregistry 防御与共享快照 / zip staging 体积
// 轮询 / guest 空夹降频+markAccessMode 未变不落盘 / pruneFinished
// 豁免手动任务。镜像分账在 download_source.test.js。
const fs = require('fs');
const path = require('path');
const os = require('os');
const zlib = require('zlib');
const assert = require('assert');
const { EventEmitter } = require('events');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-backend2-'));
let passed = 0;
async function test(name, fn) {
  try { await fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { console.error('  FAIL ' + name + ' :: ' + (e && e.stack || e)); process.exitCode = 1; }
}
const items = (...ids) => ids.map(id => ({ id }));

(async () => {
  const boot = require('../lib/engines_boot');
  const subs = require('../lib/subs');
  const queueMod = require('../lib/queue');
  const procreg = require('../lib/procregistry');
  const gf = require('../lib/guest_fallback');

  // ---------- 1 gzip/br 声明长度闸 ----------
  await test('gzip 清单：声明=压缩长度、正文已解压，不误杀；maxBytes 仍 enforce', async () => {
    const plain = JSON.stringify({ v: 'x'.repeat(5000) });
    const gz = zlib.gzipSync(plain);
    assert.ok(gz.length < plain.length);
    const mkFetch = () => async () => ({
      ok: true, status: 200,
      headers: { get: k => ({ 'content-length': String(gz.length), 'content-encoding': 'gzip' })[k.toLowerCase()] || null },
      body: (async function* () { yield Buffer.from(plain); })(),
    });
    assert.strictEqual(await boot._fetchCandidate('https://example.com/m.json', mkFetch(), 'text'), plain);
    // br 同口径 + 超 maxBytes 仍中止（只靠 maxBytes）
    await assert.rejects(
      boot._fetchCandidate('https://example.com/m.json', mkFetch(), 'text', 12000, 1024), /响应过大/);
    // identity 超声明仍中止（正对照，闸没被拆掉）
    const idFetch = async () => ({
      ok: true, status: 200,
      headers: { get: k => k.toLowerCase() === 'content-length' ? '2' : null },
      body: (async function* () { yield Buffer.from('12345'); })(),
    });
    await assert.rejects(boot._fetchCandidate('https://example.com/m.json', idFetch, 'text'), /超出声明/);
  });
  await test('gzip dlOnce 单流：解压正文超压缩声明照常落盘', async () => {
    const plain = Buffer.alloc(300 * 1024, 7);
    const gz = zlib.gzipSync(plain);
    const fetchImpl = async () => ({
      ok: true, status: 200,
      headers: { get: k => ({ 'content-length': String(gz.length), 'content-encoding': 'br' })[k.toLowerCase()] || null },
      body: (async function* () { yield plain.subarray(0, 100000); yield plain.subarray(100000); })(),
    });
    const dest = path.join(tmp, 'gz.bin');
    await boot._dlOnce('https://example.com/f.bin', dest, null, { fetchImpl, segments: 1, minBytes: 0 });
    assert.strictEqual(fs.statSync(dest).size, plain.length);
  });

  // ---------- 2 游客回落分类器 ----------
  await test('分类器矩阵：只私密/年龄/会员/需登录/403墙回落', () => {
    for (const m of ['This video is private', '私密收藏夹', 'Sign in to confirm your age',
      'members-only content', '大会员专享', 'login required', '请登录后观看', 'HTTP Error 403: Forbidden'])
      assert.strictEqual(gf.classifyGuestFailure(m), 'auth', m);
    for (const m of ['HTTP Error 429', 'HTTP Error 412: Precondition Failed', 'code -352 请求过于频繁',
      'captcha required', 'Sign in to confirm you\'re not a bot', 'blocked by server', '风控拦截'])
      assert.strictEqual(gf.classifyGuestFailure(m), 'hard-no', m);
    for (const m of ['HTTP Error 404: Not Found', 'ECONNRESET network timeout', 'spawn yt-dlp ENOENT',
      '下载引擎尚未就绪', 'some unknown boom', ''])
      assert.strictEqual(gf.classifyGuestFailure(m), 'no', m);
    // 强制标志放宽未知类、不放宽风控类
    assert.ok(gf.guestFallbackAllowed('unknown boom', { forceAuth: true }));
    assert.ok(!gf.guestFallbackAllowed('HTTP 429', { forceAuth: true }));
  });

  const biliCookie = path.join(tmp, 'cookies-bili.txt');
  fs.writeFileSync(biliCookie, '.bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\tx\n');
  subs.configure({ binDir: tmp, cookiePath: biliCookie, file: path.join(tmp, 'subs.json') });
  subs.setCookieBrowser('');
  const BILI_URL = 'https://space.bilibili.com/123/favlist?fid=1';
  await test('subs 清单：限流/captcha/404/网络/引擎缺失不回落不坐实', async () => {
    for (const msg of ['HTTP 429', '412 Precondition Failed', '-352', 'captcha', 'blocked',
      '404 not found', 'network timeout', 'spawn gallery-dl ENOENT']) {
      const sub = { kind: 'bili-favorites', known: [], url: BILI_URL };
      const calls = [];
      await assert.rejects(subs.fetchCollectionGuestFirst(sub, BILI_URL, 0, async (u, n, o) => {
        calls.push(o.guest);
        if (o.guest) throw new Error(msg);
        return items('a');
      }), new RegExp(msg.split(' ')[0].replace('-', '\\-')));
      assert.deepStrictEqual(calls, [true], msg + ' 不得回落登录态');
      assert.strictEqual(sub.accessMode, undefined, msg + ' 不得坐实 auth');
    }
  });
  await test('subs 清单：私密/403 登录墙回落并坐实 auth', async () => {
    for (const msg of ['private collection', 'HTTP 403']) {
      const sub = { kind: 'bili-favorites', known: [], url: BILI_URL };
      const calls = [];
      const r = await subs.fetchCollectionGuestFirst(sub, BILI_URL, 0, async (u, n, o) => {
        calls.push(o.guest);
        if (o.guest) throw new Error(msg);
        return items('a');
      });
      assert.deepStrictEqual(calls, [true, false], msg);
      assert.strictEqual(r.length, 1);
      assert.strictEqual(sub.accessMode, 'auth', msg);
    }
  });
  await test('hasAuth 按站点判：只有 B站 cookie 时 YouTube 夹不回落', async () => {
    const sub = { kind: 'youtube-playlist', subtype: 'playlist', known: [] };
    const ytUrl = 'https://www.youtube.com/playlist?list=PLx';
    const calls = [];
    await assert.rejects(subs.fetchCollectionGuestFirst(sub, ytUrl, 0, async (u, n, o) => {
      calls.push(o.guest);
      if (o.guest) throw new Error('private playlist');
      return items('a');
    }), /私密收藏夹/);
    assert.deepStrictEqual(calls, [true], '无该站登录态不得空转回落');
    // 换上有 youtube cookie 后可回落
    const ytCookie = path.join(tmp, 'cookies-yt.txt');
    fs.writeFileSync(ytCookie, '.youtube.com\tTRUE\t/\tTRUE\t0\tSID\tx\n');
    subs.configure({ binDir: tmp, cookiePath: ytCookie, file: path.join(tmp, 'subs.json') });
    const sub2 = { kind: 'youtube-playlist', subtype: 'playlist', known: [] };
    const r = await subs.fetchCollectionGuestFirst(sub2, ytUrl, 0,
      async (u, n, o) => { if (o.guest) throw new Error('private'); return items('a'); });
    assert.strictEqual(r.length, 1);
    subs.configure({ binDir: tmp, cookiePath: biliCookie, file: path.join(tmp, 'subs.json') });
  });

  // ---------- 3 B站本体不游客 ----------
  await test('shouldGuestDownload：B站收藏/合集本体不游客，清单仍游客优先', () => {
    assert.strictEqual(subs.shouldGuestDownload({ kind: 'bili-favorites' }), false);
    assert.strictEqual(subs.shouldGuestDownload({ kind: 'bili-collection' }), false);
    assert.strictEqual(subs.collectionAccessPlan({ kind: 'bili-favorites' }), 'guest-first', '清单仍游客');
    assert.strictEqual(subs.collectionAccessPlan({ kind: 'bili-collection' }), 'guest-first');
    assert.strictEqual(subs.shouldGuestDownload({ kind: 'youtube-playlist', subtype: 'playlist' }), true);
    assert.strictEqual(subs.shouldGuestDownload({ kind: 'gdl', gdlForm: 'pinterest-board' }), true);
    assert.strictEqual(subs.shouldGuestDownload({ kind: 'youtube-playlist', subtype: 'playlist', accessMode: 'auth' }), false);
  });

  // ---------- 9 guest 空夹降频 + markAccessMode 未变不落盘 ----------
  await test('双空连续后降频登录核实（24h），到期再核实', async () => {
    const sub = { kind: 'bili-favorites', known: [], url: BILI_URL };
    let authCalls = 0;
    const fn = async (u, n, o) => { if (!o.guest) authCalls++; return items(); };
    await subs.fetchCollectionGuestFirst(sub, BILI_URL, 0, fn);
    await subs.fetchCollectionGuestFirst(sub, BILI_URL, 0, fn);
    assert.strictEqual(authCalls, 2, '前两轮双空照常核实');
    assert.strictEqual(sub.accessEmptyStreak, 2);
    await subs.fetchCollectionGuestFirst(sub, BILI_URL, 0, fn);
    assert.strictEqual(authCalls, 2, '双空连续后降频，不再登录核实');
    sub.accessEmptyAt = Date.now() - 25 * 3600 * 1000;
    await subs.fetchCollectionGuestFirst(sub, BILI_URL, 0, fn);
    assert.strictEqual(authCalls, 3, '24h 后恢复核实');
    assert.strictEqual(sub.accessMode, undefined, '双空不坐实');
  });
  await test('markAccessMode 未变不落盘，变化才落盘', () => {
    const file = path.join(tmp, 'subs-mark.json');
    fs.writeFileSync(file, JSON.stringify([{
      id: 's-mark', kind: 'bili-favorites', name: '夹', known: [],
      url: BILI_URL, accessMode: 'guest', baselined: true, checked: 1,
    }]));
    subs.configure({ binDir: tmp, cookiePath: biliCookie, file });
    const sub = subs.get('s-mark');
    const before = fs.readFileSync(file, 'utf8');
    assert.strictEqual(subs._markAccessMode(sub, 'guest'), false);
    assert.strictEqual(fs.readFileSync(file, 'utf8'), before, '同模式不得落盘');
    assert.strictEqual(subs._markAccessMode(sub, 'auth'), true);
    assert.ok(fs.readFileSync(file, 'utf8').includes('"accessMode": "auth"'), '模式变化落盘');
    subs.configure({ binDir: tmp, cookiePath: biliCookie, file: path.join(tmp, 'subs.json') });
  });

  // ---------- 4 duplicate downloading 强制登录重试 + 10 prune ----------
  const qdir = path.join(tmp, 'queue'); fs.mkdirSync(qdir, { recursive: true });
  const qCookie = path.join(qdir, 'cookies.txt');
  fs.writeFileSync(qCookie, '.bilibili.com\tTRUE\t/\tTRUE\t0\tSESSDATA\tx\n');
  queueMod.configure({ binDir: qdir, cookiePath: qCookie, outDir: qdir, userDataDir: qdir, proxy: '', minFreeMB: 0 });
  queueMod.setCookieBrowser('');
  await test('duplicate downloading 态：不摘游客标记，置强制登录重试', () => {
    const q = new queueMod.DownloadQueue(() => {});
    q.stopNew = true;
    const a = q.add('https://www.youtube.com/watch?v=abcdefghijk',
      { engine: 'yt-dlp', _subId: 'pub', _knownIds: ['v1'], _guestDownload: true });
    a.status = 'downloading';
    const dup = q.add('https://www.youtube.com/watch?v=abcdefghijk',
      { engine: 'yt-dlp', _subId: 'priv', _knownIds: ['v1'], _guestDownload: false });
    assert.strictEqual(dup.duplicate, true);
    assert.strictEqual(a._guestDownload, true, 'downloading 不摘标记（摘了取消回落）');
    assert.strictEqual(a._forceAuthRetry, true, '置强制登录重试标志');
    // 失败后登录态重跑资格：未知错误也回落，风控类仍不回落
    assert.ok(queueMod.guestFallbackEligible(a, 'unknown boom', true));
    assert.ok(!queueMod.guestFallbackEligible(a, 'HTTP Error 429', true));
    assert.ok(!queueMod.guestFallbackEligible(a, 'captcha', true));
    // 排队态 duplicate 仍直接升级登录态
    const b = q.add('https://www.youtube.com/watch?v=lmnopqrstuv',
      { engine: 'yt-dlp', _subId: 'pub', _knownIds: ['v2'], _guestDownload: true });
    q.add('https://www.youtube.com/watch?v=lmnopqrstuv',
      { engine: 'yt-dlp', _subId: 'priv', _knownIds: ['v2'], _guestDownload: false });
    assert.strictEqual(b._guestDownload, false, 'queued 直接升级');
    assert.ok(!b._forceAuthRetry);
  });
  await test('queue 回落分类+hasAuth 按站：404/网络不回落，cookie 按域名', () => {
    const e = queueMod.guestFallbackEligible;
    assert.ok(e({ _guestDownload: true }, 'Sign in to confirm your age', true));
    assert.ok(!e({ _guestDownload: true }, 'HTTP Error 404', true));
    assert.ok(!e({ _guestDownload: true }, 'network timeout', true));
    assert.ok(!e({ _guestDownload: true }, 'unknown', true));
    assert.strictEqual(queueMod.hasAuthAvailable('https://www.bilibili.com/video/BV1'), true);
    assert.strictEqual(queueMod.hasAuthAvailable('https://www.youtube.com/watch?v=x'), false, '只有 B站 cookie');
    assert.strictEqual(queueMod.hasAuthAvailable('https://www.pixiv.net/artworks/1'), false, '无 Pixiv token');
  });
  await test('pruneFinished 豁免手动任务（无 _subId）', () => {
    const q = new queueMod.DownloadQueue(() => {});
    q.stopNew = true;
    const mk = (id, subId) => {
      q.items.set(id, { id, status: 'done', _subId: subId, url: 'https://example.com/' + id, title: id });
      q.order.push(id);
    };
    for (let i = 0; i < 5; i++) mk('manual' + i, null);   // 手动最旧，旧实现先被淘汰
    for (let i = 0; i < 205; i++) mk('sub' + i, 's1');
    q.pruneFinished();
    for (let i = 0; i < 5; i++) assert.ok(q.items.has('manual' + i), '手动任务豁免');
    assert.strictEqual([...q.items.values()].filter(x => x._subId).length, 200, '订阅终态钳 200');
    assert.ok(!q.items.has('sub0') && q.items.has('sub204'), '淘汰最旧订阅任务');
  });

  // ---------- 6 rename 占用重试 ----------
  await test('renameWithRetry：EPERM/EBUSY 等待重试，其余立即抛', async () => {
    let n = 0, sleeps = 0;
    const renameImpl = () => {
      n++;
      if (n < 3) { const e = new Error('busy'); e.code = n === 1 ? 'EPERM' : 'EBUSY'; throw e; }
    };
    await boot._renameWithRetry('a', 'b', { renameImpl, sleepImpl: async () => { sleeps++; }, renameDelayMs: 1 });
    assert.strictEqual(n, 3); assert.strictEqual(sleeps, 2);
    await assert.rejects(boot._renameWithRetry('a', 'b', {
      renameImpl: () => { const e = new Error('no'); e.code = 'ENOENT'; throw e; },
      sleepImpl: async () => { throw new Error('不应等待'); },
    }), /no/);
    let m = 0;
    await assert.rejects(boot._renameWithRetry('a', 'b', {
      renameAttempts: 3, renameDelayMs: 0, sleepImpl: async () => {},
      renameImpl: () => { m++; const e = new Error('busy'); e.code = 'EPERM'; throw e; },
    }), /busy/);
    assert.strictEqual(m, 3, '重试次数耗尽才抛');
  });
  await test('清单换装+回滚 rename 占用重试（updateManifestEngine）', async () => {
    const crypto = require('crypto');
    const binDir = path.join(tmp, 'manifest-bin'); fs.mkdirSync(binDir, { recursive: true });
    fs.writeFileSync(path.join(binDir, 'bili-probe.exe'), 'OLD-VERSION');
    const content = Buffer.alloc(210 * 1024, 9);
    const sha = crypto.createHash('sha256').update(content).digest('hex');
    const fetchImpl = async () => ({
      ok: true, status: 200,
      headers: { get: k => k.toLowerCase() === 'content-length' ? String(content.length) : null },
      body: (async function* () { yield content; })(),
    });
    let renameCalls = 0;
    const renameImpl = (src, dest) => {
      renameCalls++;
      if (renameCalls <= 2) { const e = new Error('occupied'); e.code = 'EPERM'; throw e; }
      fs.renameSync(src, dest);
    };
    const r = await boot.updateManifestEngine('bili-probe', {
      version: '9.9.9', sha256: sha,
      url: 'https://github.com/guanyafei00/Keepsake/releases/download/v9/bili-probe.exe',
    }, binDir, null, {
      platform: 'win32', fetchImpl, renameImpl, renameDelayMs: 0, sleepImpl: async () => {},
      probeImpl: async () => false,   // 探测失败触发回滚
    });
    assert.strictEqual(r.rolledBack, true, JSON.stringify(r));
    assert.strictEqual(fs.readFileSync(path.join(binDir, 'bili-probe.exe'), 'utf8'), 'OLD-VERSION',
      '换装与回滚 rename 各吃一次 EPERM 重试后旧版恢复');
    assert.ok(renameCalls >= 4, 'rename 调用数 ' + renameCalls);
  });

  // ---------- 8 zip staging 体积轮询 ----------
  function makeZip(entries) {
    const cds = [];
    for (const e of entries) {
      const name = Buffer.from(e.name);
      const cd = Buffer.alloc(46);
      cd.writeUInt32LE(0x02014b50, 0);
      cd.writeUInt32LE(10, 20);
      cd.writeUInt32LE(e.uncomp, 24);
      cd.writeUInt16LE(name.length, 28);
      cds.push(cd, name);
    }
    const cdBuf = Buffer.concat(cds);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cdBuf.length, 12);
    return Buffer.concat([cdBuf, eocd]);
  }
  function fakeChild(onKill) {
    const child = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => { if (onKill) onKill(); setImmediate(() => child.emit('close', null)); return true; };
    return child;
  }
  await test('winExpand staging 超限：杀进程+清理+拒绝', async () => {
    const dir = path.join(tmp, 'expand-over'); fs.mkdirSync(dir, { recursive: true });
    const zip = path.join(dir, 'ffmpeg.zip');
    fs.writeFileSync(zip, makeZip([{ name: 'ffmpeg.exe', uncomp: 100 }]));
    let killed = false;
    const spawnImpl = () => {
      const staging = path.join(dir, '.ffmpeg-staging-' + process.pid);
      fs.writeFileSync(path.join(staging, 'bomb.bin'), Buffer.alloc(100 * 1024));   // 声明谎报
      return fakeChild(() => { killed = true; });
    };
    await assert.rejects(boot.winExpand(zip, dir, { spawnImpl, maxStagingBytes: 1024, pollMs: 10 }),
      /解压体积超上限/);
    assert.ok(killed, '超限须杀解压进程');
    assert.ok(!fs.existsSync(path.join(dir, '.ffmpeg-staging-' + process.pid)), 'staging 清理');
    assert.ok(!fs.existsSync(path.join(dir, 'ffmpeg.exe')), '不落盘');
  });
  await test('winExpand 正常解压 + rename EPERM 重试落盘', async () => {
    const dir = path.join(tmp, 'expand-ok'); fs.mkdirSync(dir, { recursive: true });
    const zip = path.join(dir, 'ffmpeg.zip');
    fs.writeFileSync(zip, makeZip([{ name: 'ffmpeg.exe', uncomp: 100 }]));
    const spawnImpl = () => {
      const child = fakeChild();
      fs.writeFileSync(path.join(dir, 'ffmpeg.exe.part'), 'NEW-FFMPEG');
      setImmediate(() => { child.stdout.emit('data', 'OK'); child.emit('close', 0); });
      return child;
    };
    let n = 0;
    const renameImpl = (src, dest) => {
      n++;
      if (n === 1) { const e = new Error('occupied'); e.code = 'EBUSY'; throw e; }
      fs.renameSync(src, dest);
    };
    await boot.winExpand(zip, dir, { spawnImpl, renameImpl, renameDelayMs: 0, sleepImpl: async () => {} });
    assert.strictEqual(fs.readFileSync(path.join(dir, 'ffmpeg.exe'), 'utf8'), 'NEW-FFMPEG');
  });

  // ---------- 7 procregistry ----------
  await test('procregistry pid 防御 + ps 超时 500ms', () => {
    procreg._resetForTest();
    for (const pid of [0, 1, -5, -100, 1.5, NaN, process.pid]) {
      const child = new EventEmitter(); child.pid = pid; child.exitCode = null;
      procreg.register(child);
      assert.strictEqual(procreg.killTreePid(pid, { platform: 'linux', killImpl: () => { throw new Error('不得杀'); } }), false, 'pid=' + pid);
    }
    assert.deepStrictEqual(procreg.livePids(), []);
    let seenTimeout = null;
    procreg.killTreePid(4242, {
      platform: 'linux', killImpl: () => {},
      execFileSyncImpl: (cmd, args, opts) => { seenTimeout = opts.timeout; return '4242 1\n'; },
    });
    assert.strictEqual(seenTimeout, 500, 'ps 超时降 500ms');
  });
  await test('killAll 共享一次枚举快照、先停 root 再枚举', () => {
    procreg._resetForTest();
    const events = [];
    for (const pid of [100, 200]) {
      const child = new EventEmitter(); child.pid = pid; child.exitCode = null;
      procreg.register(child);
    }
    let psCalls = 0;
    const pids = procreg.killAllRegistered({
      platform: 'linux',
      execFileSyncImpl: () => { psCalls++; events.push('ps'); return '100 1\n101 100\n200 1\n201 200\n'; },
      killImpl: (p, sig) => events.push(sig + ':' + p),
      spawnImpl: () => { throw new Error('ps 可用时不得 pkill'); },
    });
    assert.deepStrictEqual(pids.sort(), [100, 200]);
    assert.strictEqual(psCalls, 1, '全部树共享一次枚举');
    assert.ok(events.indexOf('SIGSTOP:100') < events.indexOf('ps'), '先停 root 再枚举');
    assert.ok(events.indexOf('SIGSTOP:200') < events.indexOf('ps'));
    for (const p of [100, 101, 200, 201])
      assert.ok(events.includes('SIGKILL:' + p), 'SIGKILL ' + p);
    procreg._resetForTest();
  });

  console.log('backend_guest_engine: ' + passed + ' PASS');
})();
