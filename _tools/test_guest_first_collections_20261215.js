#!/usr/bin/env node
// 2026-12-15 保号定版回归：收藏夹订阅能公开读的走游客态（不带登录
// Cookie/token），登录态只留私密内容。游客失败/读空/残缺才回落登录态
// 核实并记住 accessMode；私密清单（稍后再看/WL/LL/书签/已保存/Pixiv
// 收藏）直走登录态，不做无谓游客试探。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const subs = require(path.join(ROOT, 'app/lib/subs'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-guest-'));
const cookieFile = path.join(tmp, 'cookies.txt');
fs.writeFileSync(cookieFile, '.bilibili.com\tTRUE\t/\tTRUE\t0\tDedeUserID\t12345\n');
subs.configure({ binDir: tmp, cookiePath: cookieFile, file: path.join(tmp, 'subs.json') });
let pass = 0, fail = 0;
async function T(name, fn) {
  try { await fn(); pass++; console.log('PASS | ' + name); }
  catch (e) { fail++; console.log('FAIL | ' + name + ' - ' + (e && e.stack || e)); }
}
const items = (...ids) => ids.map(id => ({ id }));
(async () => {
  await T('访问计划矩阵：公开夹游客优先，私密清单登录态直达', () => {
    const P = subs.collectionAccessPlan;
    assert.strictEqual(P({ kind: 'bili-favorites' }), 'guest-first');
    assert.strictEqual(P({ kind: 'bili-collection' }), 'guest-first');
    assert.strictEqual(P({ kind: 'youtube-playlist', subtype: 'playlist' }), 'guest-first');
    assert.strictEqual(P({ kind: 'youtube-playlist', subtype: 'watchlater' }), 'auth-only');
    assert.strictEqual(P({ kind: 'youtube-playlist', subtype: 'liked' }), 'auth-only');
    assert.strictEqual(P({ kind: 'bili-watchlater' }), 'auth-only');
    assert.strictEqual(P({ kind: 'gdl', gdlForm: 'pinterest-board' }), 'guest-first');
    assert.strictEqual(P({ kind: 'gdl', gdlForm: 'deviantart-favourites' }), 'guest-first');
    assert.strictEqual(P({ kind: 'gdl', gdlForm: 'flickr-favorites' }), 'guest-first');
    assert.strictEqual(P({ kind: 'gdl', gdlForm: 'pixiv-bookmarks' }), 'auth-only');
    assert.strictEqual(P({ kind: 'gdl', gdlForm: 'instagram-saved', manualOnly: true }), 'auth-only');
    assert.strictEqual(P({ kind: 'x', gdlForm: 'x-bookmarks', manualOnly: true }), 'auth-only');
    assert.strictEqual(P({ kind: 'gdl' }), 'auth-only');   // 作者订阅不在本批范围，行为不变
  });

  await T('公开收藏夹：只发游客请求，坐实 guest 模式', async () => {
    const calls = [];
    const sub = { kind: 'bili-favorites', known: [] };
    const r = await subs.fetchCollectionGuestFirst(sub, 'u', 0,
      async (url, n, o) => { calls.push(o.guest); return items('a', 'b'); });
    assert.deepStrictEqual(calls, [true]);
    assert.strictEqual(r.length, 2);
    assert.strictEqual(sub.accessMode, 'guest');
  });

  await T('私密收藏夹：游客失败回落登录态，坐实 auth 且后续直走登录态', async () => {
    const calls = [];
    const sub = { kind: 'bili-favorites', known: [] };
    const fetchFn = async (url, n, o) => {
      calls.push(o.guest);
      if (o.guest) throw new Error('HTTP 403');
      return items('a');
    };
    const r = await subs.fetchCollectionGuestFirst(sub, 'u', 0, fetchFn);
    assert.deepStrictEqual(calls, [true, false]);
    assert.strictEqual(r.length, 1);
    assert.strictEqual(sub.accessMode, 'auth');
    calls.length = 0;
    await subs.fetchCollectionGuestFirst(sub, 'u', 0, fetchFn);
    assert.deepStrictEqual(calls, [false]);   // 7 天内不重复游客试探
  });

  await T('auth 模式 7 天后复探游客：夹子转公开自动切回保号', async () => {
    const calls = [];
    const sub = { kind: 'bili-favorites', known: ['a'], accessMode: 'auth',
      accessProbeAt: Date.now() - 8 * 24 * 3600 * 1000 };
    const r = await subs.fetchCollectionGuestFirst(sub, 'u', 0,
      async (url, n, o) => { calls.push(o.guest); return items('a', 'b'); });
    assert.deepStrictEqual(calls, [true]);
    assert.strictEqual(r.length, 2);
    assert.strictEqual(sub.accessMode, 'guest');
  });

  await T('游客读空但存量非空：登录态核实读到内容，坐实私密', async () => {
    const calls = [];
    const sub = { kind: 'youtube-playlist', subtype: 'playlist', known: ['a', 'b'] };
    const r = await subs.fetchCollectionGuestFirst(sub, 'u', 0,
      async (url, n, o) => { calls.push(o.guest); return o.guest ? items() : items('a', 'b'); });
    assert.deepStrictEqual(calls, [true, false]);
    assert.strictEqual(r.length, 2);
    assert.strictEqual(sub.accessMode, 'auth');
  });

  await T('双空无存量：不坐实任一模式（公开空夹/私密空夹不可区分）', async () => {
    const sub = { kind: 'bili-favorites', known: [] };
    const r = await subs.fetchCollectionGuestFirst(sub, 'u', 0, async () => items());
    assert.strictEqual(r.length, 0);
    assert.strictEqual(sub.accessMode, undefined);
  });

  await T('游客残缺、登录态读全：用登录态结果并坐实 auth', async () => {
    const sub = { kind: 'bili-collection', known: ['a'] };
    const r = await subs.fetchCollectionGuestFirst(sub, 'u', 0, async (url, n, o) => {
      if (o.guest) { const it = items('a'); it.partial = true; return it; }
      return items('a', 'b', 'c');
    });
    assert.strictEqual(r.length, 3);
    assert.strictEqual(sub.accessMode, 'auth');
  });

  await T('游客残缺、登录态更残：保留游客结果，不切登录态', async () => {
    const sub = { kind: 'bili-collection', known: ['a'] };
    const r = await subs.fetchCollectionGuestFirst(sub, 'u', 0, async (url, n, o) => {
      const it = o.guest ? items('a', 'b') : items('a');
      it.partial = true;
      return it;
    });
    assert.strictEqual(r.length, 2);
    assert.strictEqual(sub.accessMode, undefined);
  });

  await T('私密清单零游客试探：稍后再看/WL 只发登录态请求', async () => {
    for (const sub of [{ kind: 'bili-watchlater', known: [] },
                       { kind: 'youtube-playlist', subtype: 'watchlater', known: [] }]) {
      const calls = [];
      await subs.fetchCollectionGuestFirst(sub, 'u', 0,
        async (url, n, o) => { calls.push(o.guest); return items('a'); });
      assert.deepStrictEqual(calls, [false]);
    }
  });

  await T('无登录态可回落：游客失败抛错并提示私密夹需登录', async () => {
    subs.configure({ binDir: tmp, cookiePath: path.join(tmp, 'nope.txt'),
      file: path.join(tmp, 'subs2.json') });
    const sub = { kind: 'bili-favorites', known: [] };
    await assert.rejects(
      subs.fetchCollectionGuestFirst(sub, 'u', 0, async () => { throw new Error('HTTP 403'); }),
      /私密收藏夹/);
    // 游客读空无登录态：原样返回空清单交下游冻结，不编造不抛错
    const r = await subs.fetchCollectionGuestFirst(sub, 'u', 0, async () => items());
    assert.strictEqual(r.length, 0);
  });

  await T('引擎参数游客闸行为：假 gallery-dl 实测 argv 游客零凭据、登录态带齐', async () => {
    // 旧断言只查源码字符串（改名/死代码都假绿）。现真 spawn 假引擎记录 argv：
    // 游客态不得出现 --cookies/cookies.txt 路径/Pixiv token 配置，登录态须带齐
    // （正对照，防假引擎没跑通时游客断言空过）。yt-dlp 路径未导出，仍留字符串兜底。
    subs.configure({ binDir: tmp, cookiePath: cookieFile, file: path.join(tmp, 'subs.json') });
    subs.setCookieBrowser('');
    const pixivCfg = path.join(tmp, 'gdl-pixiv.json');
    fs.writeFileSync(pixivCfg, JSON.stringify({ extractor: { pixiv: { 'refresh-token': 'x' } } }));
    assert.ok(!subs.gdlBaseArgs(true).some(a => String(a).includes('gdl-pixiv')), '游客 gdlBaseArgs 带 Pixiv token 配置');
    assert.ok(subs.gdlBaseArgs(false).some(a => String(a).includes('gdl-pixiv')), '登录态 gdlBaseArgs 应带 Pixiv 配置（正对照）');
    if (process.platform !== 'win32') {
      const argvOut = path.join(tmp, 'gdl-argv.json');
      const fake = path.join(tmp, 'gallery-dl');
      fs.writeFileSync(fake, "#!/usr/bin/env node\nrequire('fs').writeFileSync(process.env.KS_ARGV_OUT, JSON.stringify(process.argv.slice(2)));\nconsole.log('# item1');\n");
      fs.chmodSync(fake, 0o755);
      process.env.KS_ARGV_OUT = argvOut;
      try {
        const guestItems = await subs.fetchViaGdl('https://example.com/board', 5, { guest: true });
        assert.strictEqual(guestItems.length, 1, '假引擎游客调用应跑通');
        const guestArgv = JSON.parse(fs.readFileSync(argvOut, 'utf-8'));
        assert.ok(!guestArgv.includes('--cookies') && !guestArgv.includes('--cookies-from-browser'),
          '游客 argv 带 cookie 参数: ' + guestArgv.join(' '));
        assert.ok(!guestArgv.some(a => String(a).includes(cookieFile) || String(a).includes('gdl-pixiv')),
          '游客 argv 带凭据文件路径: ' + guestArgv.join(' '));
        await subs.fetchViaGdl('https://example.com/board', 5, { guest: false });
        const authArgv = JSON.parse(fs.readFileSync(argvOut, 'utf-8'));
        assert.ok(authArgv.includes('--cookies') && authArgv.includes(cookieFile),
          '登录态 argv 应带 --cookies <file>（正对照）: ' + authArgv.join(' '));
        assert.ok(authArgv.some(a => String(a).includes('gdl-pixiv')), '登录态 argv 应带 Pixiv 配置（正对照）');
      } finally { delete process.env.KS_ARGV_OUT; }
    }
    const src = fs.readFileSync(path.join(ROOT, 'app/lib/subs.js'), 'utf-8');
    assert.ok(src.includes('if (!opts.guest) {   // 游客态保号：不带登录 Cookie'), 'yt-dlp 游客闸（未导出，字符串兜底）');
  });

  console.log(`----\nguest-first: ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
