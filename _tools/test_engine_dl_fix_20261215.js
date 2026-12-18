#!/usr/bin/env node
// 2026-12-15 引擎下载问题清单回归 evals（P0 302 全灭 / P1 代理凭据·
// fake-ip·更新通道 / P2 Range·竞速·通知栈·whisper staging / P3 随手）。
// 全部假 transport，离线确定性；真 Electron 回路见
// test_electron_session_fetch_20261215.js（integration，非阻断）。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');
const { EventEmitter } = require('events');
const ROOT = path.join(__dirname, '..');
const boot = require(path.join(ROOT, 'app/lib/engines_boot'));
const au = require(path.join(ROOT, 'app/lib/autoupdate'));
const netguard = require(path.join(ROOT, 'app/lib/netguard'));
const sessionFetch = require(path.join(ROOT, 'app/lib/session_fetch'));
const mp = require(path.join(ROOT, 'app/lib/manifest_pin'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-dlfix-'));
let pass = 0, fail = 0;
async function T(name, fn) {
  try { await fn(); pass++; console.log('PASS | ' + name); }
  catch (e) { fail++; console.log('FAIL | ' + name + ' - ' + (e && e.stack || e)); }
}
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
function payload(n, seed) { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) % 251; return b; }
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---- 假 Electron net：handler(req, opts) 在 end() 后决定事件 ----
function fakeNet(handler) {
  const calls = [];
  return {
    calls,
    request(opts) {
      calls.push(opts);
      const req = new EventEmitter();
      req.aborted = false;
      req.abort = () => { req.aborted = true; req.emit('abort'); };
      req.write = () => {};
      req.followRedirect = () => { req.followed = true; };
      req.end = () => setImmediate(() => handler(req, opts));
      return req;
    },
  };
}
function fakeRes(statusCode, headers, chunks) {
  const res = new EventEmitter();
  res.statusCode = statusCode;
  res.statusMessage = '';
  res.headers = headers || {};
  setImmediate(async () => {
    for (const c of chunks || []) { res.emit('data', Buffer.from(c)); await sleep(1); }
    res.emit('end');
  });
  return res;
}
// Range 假 fetch（可定制探针/分片行为）
function rangeFetch(data, opts = {}) {
  const stats = { calls: 0, ranges: [], plain: 0, cur: 0, maxCur: 0 };
  const fn = async (url, init = {}) => {
    stats.calls++;
    const m = /bytes=(\d+)-(\d+)/.exec((init.headers && init.headers.Range) || '');
    if (opts.onCall) { const r = await opts.onCall(stats.calls, m, url, init); if (r) return r; }
    let start = 0, end = data.length - 1, status = 200;
    if (m && !opts.ignoreRange) {
      start = +m[1]; end = Math.min(+m[2], data.length - 1); status = 206;
      if (opts.truncateTo && end - start + 1 > opts.truncateTo) end = start + opts.truncateTo - 1;
      stats.ranges.push([start, end]);
    } else stats.plain++;
    const slice = data.subarray(start, end + 1);
    const headers = { get: k => {
      k = k.toLowerCase();
      if (k === 'content-length') return String(slice.length);
      if (k === 'content-range' && status === 206)
        return `bytes ${start}-${end}/${opts.starTotal ? '*' : data.length}`;
      return null;
    } };
    const signal = init.signal;
    async function* gen() {
      stats.cur++; stats.maxCur = Math.max(stats.maxCur, stats.cur);
      try {
        const chunk = 256 * 1024;
        for (let off = 0; off < slice.length; off += chunk) {
          if (signal && signal.aborted) throw new Error('abort');
          if (opts.chunkDelayMs) await sleep(opts.chunkDelayMs);
          if (signal && signal.aborted) throw new Error('abort');
          yield slice.subarray(off, Math.min(slice.length, off + chunk));
        }
      } finally { stats.cur--; }
    }
    return { ok: status >= 200 && status < 300, status, headers, body: gen() };
  };
  fn.stats = stats;
  return fn;
}
const errRes = status => ({ ok: false, status, headers: { get: () => null },
  body: { cancel: async () => {}, [Symbol.asyncIterator]: async function* () {} } });

(async () => {
  await T('P1① parseProxyForSession：凭据剥离/socks5h 映射/非法显形', () => {
    const a = sessionFetch.parseProxyForSession('http://user:p%40ss@127.0.0.1:7890');
    assert.strictEqual(a.proxyRules, 'http://127.0.0.1:7890');
    assert.deepStrictEqual(a.credentials, [{ host: '127.0.0.1', port: 7890, username: 'user', password: 'p@ss' }]);
    assert.strictEqual(sessionFetch.parseProxyForSession('socks5h://u:p@host.example:1080').proxyRules, 'socks5://host.example:1080');
    assert.strictEqual(sessionFetch.parseProxyForSession('').proxyRules, null);
    assert.strictEqual(sessionFetch.parseProxyForSession('not a proxy').invalid, true);
    assert.strictEqual(sessionFetch.parseProxyForSession('ftp://host:21').invalid, true);
    assert.ok(!JSON.stringify(a.proxyRules).includes('p@ss'), 'proxyRules 不带凭据');
  });

  await T('P0 session_fetch manual：302 合成响应不抛 Redirect was cancelled', async () => {
    const net = fakeNet((req, opts) => {
      if (opts.url.endsWith('/redir'))
        req.emit('redirect', 302, 'GET', 'https://cdn.example.com/file', { location: ['https://cdn.example.com/file'] });
      else req.emit('response', fakeRes(200, { 'content-length': '2' }, ['ok']));
    });
    const fetchImpl = sessionFetch.createSessionFetch({ netImpl: net, session: {} });
    const res = await fetchImpl('https://example.com/redir', { redirect: 'manual' });
    assert.strictEqual(res.status, 302);
    assert.strictEqual(res.headers.get('location'), 'https://cdn.example.com/file');
    assert.strictEqual(net.calls[0].redirect, 'manual');
    await res.body.cancel();
  });

  await T('P0 session_fetch follow：逐跳 guard、Range 透传、跨域剥 Authorization', async () => {
    const hops = [];
    const net = fakeNet((req, opts) => {
      if (opts.url.includes('github.com'))
        req.emit('redirect', 302, 'GET', 'https://objects.example.com/f', { location: ['https://objects.example.com/f'] });
      else req.emit('response', fakeRes(206, { 'content-range': 'bytes 0-1/2' }, ['ok']));
    });
    const fetchImpl = sessionFetch.createSessionFetch({
      netImpl: net, session: {},
      guardHop: async u => { hops.push(u); return netguard.guardHttpsHop(u, { skipDns: true }); },
    });
    const res = await fetchImpl('https://github.com/x/y', { headers: { Range: 'bytes=0-1', Authorization: 'Bearer secret' } });
    assert.strictEqual(res.status, 206);
    assert.strictEqual(await res.text(), 'ok');
    assert.strictEqual(hops.length, 2, '每跳 guard');
    assert.strictEqual(net.calls[1].headers.Range, 'bytes=0-1');
    assert.ok(!('Authorization' in net.calls[1].headers), '跨域剥 Authorization');
    // 跳转到内网字面量被 guard 拒（不发请求）
    const net2 = fakeNet((req) => req.emit('redirect', 302, 'GET', 'https://169.254.169.254/', { location: ['https://169.254.169.254/'] }));
    const f2 = sessionFetch.createSessionFetch({ netImpl: net2, session: {},
      guardHop: u => netguard.guardHttpsHop(u, { skipDns: true }) });
    await assert.rejects(f2('https://example.com/x'), /内网/);
    assert.strictEqual(net2.calls.length, 1, '内网跳不发请求');
  });

  await T('P1① login 供代理凭据；407 触发 onProxyFailure 直连重试一次', async () => {
    const seen = [];
    let attempt = 0;
    const net = fakeNet((req, opts) => {
      attempt++;
      if (attempt === 1) {
        req.emit('login', { isProxy: true, host: '127.0.0.1', port: 7890, scheme: 'basic' },
          (u, p) => { seen.push([u, p]); req.emit('response', fakeRes(407, {}, ['auth required'])); });
      } else {
        req.emit('response', fakeRes(200, {}, ['direct-ok']));
      }
    });
    let proxyFailures = 0;
    const fetchImpl = sessionFetch.createSessionFetch({
      netImpl: net, session: {},
      credentials: [{ host: '127.0.0.1', port: 7890, username: 'user', password: 'pass' }],
      onProxyFailure: async () => { proxyFailures++; },
    });
    const res = await fetchImpl('https://example.com/f');
    assert.deepStrictEqual(seen, [['user', 'pass']], 'login 回调供凭据');
    assert.strictEqual(proxyFailures, 1, '407 触发回退');
    assert.strictEqual(await res.text(), 'direct-ok', '直连重试成功');
    // 源站 401 不漏代理凭据
    const net2 = fakeNet((req) => {
      req.emit('login', { isProxy: false, host: 'example.com', port: 443 },
        (u, p) => { seen.push([u, p]); req.emit('response', fakeRes(401, {}, [])); });
    });
    const f2 = sessionFetch.createSessionFetch({ netImpl: net2, session: {},
      credentials: [{ host: '127.0.0.1', port: 7890, username: 'user', password: 'pass' }] });
    const r2 = await f2('https://example.com/f');
    assert.strictEqual(r2.status, 401);
    assert.deepStrictEqual(seen[1], [undefined, undefined], '源站 login 空回调');
    await r2.body.cancel();
  });

  await T('P1② fake-ip：注入 fetch 时 skipDns 只留字面量闸', async () => {
    // 本地 DNS 判定会把 198.18/15 判内网（fake-ip TUN 应答形态）
    await assert.rejects(
      netguard.guardHttpsHop('https://example.com/x', { lookupImpl: async () => [{ address: '198.18.0.7', family: 4 }] }),
      /内网/);
    const g = await netguard.guardHttpsHop('https://example.com/x', { skipDns: true });
    assert.strictEqual(g.addrs, null);
    // 字面量内网仍拒
    await assert.rejects(netguard.guardHttpsHop('https://198.18.0.7/x', { skipDns: true }), /内网/);
    const bootSrc = fs.readFileSync(path.join(ROOT, 'app/lib/engines_boot.js'), 'utf8');
    assert.ok(bootSrc.includes('skipDns: viaInjectedFetch(opts)'));
    assert.ok(bootSrc.includes('skipDns: !!(fetchImpl || _fetchImpl)'));
  });

  await T('P2 Range 探针 403/416 回退普通 GET 单流', async () => {
    const data = payload(600 * 1024, 21);
    for (const status of [403, 416]) {
      const f = rangeFetch(data, { onCall: (n, m) => (n === 1 && m ? errRes(status) : null) });
      const dest = path.join(tmp, 'probe-' + status + '.bin');
      await boot._dlOnce('https://example.com/e', dest, null, { fetchImpl: f, expectSha: sha(data) });
      assert.strictEqual(sha(fs.readFileSync(dest)), sha(data), 'status ' + status);
      assert.ok(f.stats.plain >= 1, '回退普通 GET');
    }
  });

  await T('P2 Content-Range 总量 * 回退单流', async () => {
    const data = payload(600 * 1024, 22);
    const f = rangeFetch(data, { starTotal: true });
    const dest = path.join(tmp, 'star.bin');
    await boot._dlOnce('https://example.com/e', dest, null, { fetchImpl: f, expectSha: sha(data) });
    assert.strictEqual(sha(fs.readFileSync(dest)), sha(data));
  });

  await T('P2 截断 Range 按实际 Content-Range 续切', async () => {
    const data = payload(5 * 1024 * 1024, 23);
    const f = rangeFetch(data, { truncateTo: 512 * 1024 });
    const dest = path.join(tmp, 'trunc.bin');
    await boot._dlOnce('https://example.com/e', dest, null, { fetchImpl: f, expectSha: sha(data) });
    assert.strictEqual(sha(fs.readFileSync(dest)), sha(data), '截断续切后完整');
  });

  await T('P2 首分片失败重试（旧实现首分片一挂整源判死）', async () => {
    const data = payload(4 * 1024 * 1024, 24);
    let firstRangeCalls = 0;
    const f = rangeFetch(data, { onCall: (n, m) => {
      if (m && +m[1] === 0) { firstRangeCalls++; if (firstRangeCalls === 2) return errRes(500); }
      return null;
    } });
    // 首分片探针成功但正文中断：用 onCall 无法模拟，改探针后首分片重试路径——
    // 这里探针即首分片，500 发生在重试请求时说明首分片曾失败重发；直接构造：
    const dest = path.join(tmp, 'first-retry.bin');
    const f2 = rangeFetch(data, {});
    let calls = 0;
    const flaky = async (url, init) => {
      calls++;
      const res = await f2(url, init);
      if (calls === 1) {
        // 探针响应正文首块后中断
        const orig = res.body;
        res.body = (async function* () { yield Buffer.alloc(1024); throw new Error('connection reset'); })();
        void orig;
      }
      return res;
    };
    await boot._dlOnce('https://example.com/e', dest, null, { fetchImpl: flaky, expectSha: sha(data) });
    assert.strictEqual(sha(fs.readFileSync(dest)), sha(data), '首分片重试后完整');
    void f;
  });

  await T('P2 dl([]) 立即 reject；外部 signal 中止竞速', async () => {
    await assert.rejects(boot._dl([], path.join(tmp, 'empty.bin'), null, {}), /无可用下载源/);
    const data = payload(2 * 1024 * 1024, 25);
    const slow = rangeFetch(data, { chunkDelayMs: 200 });
    const ctrl = new AbortController();
    const p = boot._dl(['https://a.example.com/e', 'https://b.example.com/e'],
      path.join(tmp, 'abort.bin'), null, { fetchImpl: slow, hedgeMs: 50, signal: ctrl.signal });
    setTimeout(() => ctrl.abort(), 150);
    await assert.rejects(p, /abort/);
  });

  await T('P2 候选并发上限 2：对冲不连环启动第三源', async () => {
    const data = payload(3 * 1024 * 1024, 26);
    const started = new Set();
    const slow = rangeFetch(data, { chunkDelayMs: 150 });
    const fetchImpl = (url, init) => { started.add(new URL(url).hostname); return slow(url, init); };
    const ctrl = new AbortController();
    const p = boot._dl(['https://a.example.com/e', 'https://b.example.com/e', 'https://c.example.com/e'],
      path.join(tmp, 'cap.bin'), null,
      { fetchImpl, hedgeMs: 100, hedgeMinBytesPerSec: 10 * 1024 * 1024, signal: ctrl.signal });
    await sleep(700);
    assert.ok(started.size <= 2, '同时候选≤2，实启 ' + [...started].join(','));
    ctrl.abort();
    await assert.rejects(p, /abort/);
  });

  await T('P2 失败补位看快候选：已有快源不补位抢带宽', async () => {
    const data = payload(2 * 1024 * 1024, 27);
    const started = new Set();
    const fast = rangeFetch(data, { chunkDelayMs: 30 });
    const fetchImpl = async (url, init) => {
      const host = new URL(url).hostname;
      started.add(host);
      if (host.startsWith('slow')) { await sleep(350); throw new Error('slow source died'); }
      return fast(url, init);
    };
    const won = await boot._dl(
      ['https://slow.example.com/e', 'https://fast.example.com/e', 'https://third.example.com/e'],
      path.join(tmp, 'fastwin.bin'), null,
      { fetchImpl, expectSha: sha(data), hedgeMs: 100, hedgeMinBytesPerSec: 256 * 1024 });
    assert.ok(won.url.includes('fast'));
    assert.ok(!started.has('third.example.com'), '快源在跑时不补位第三源');
    assert.strictEqual(sha(fs.readFileSync(path.join(tmp, 'fastwin.bin'))), sha(data));
  });

  await T('P2 连接总数预算：分片并发被钳在预算内', async () => {
    const data = payload(6 * 1024 * 1024, 28);
    const f = rangeFetch(data, { chunkDelayMs: 20 });
    const prev = boot._setDlConnectionBudget(2);
    try {
      const dest = path.join(tmp, 'budget.bin');
      await boot._dlOnce('https://example.com/e', dest, null, { fetchImpl: f, segments: 4, expectSha: sha(data) });
      assert.ok(f.stats.maxCur <= 2, '在飞流≤2，实测 ' + f.stats.maxCur);
      assert.strictEqual(sha(fs.readFileSync(dest)), sha(data));
    } finally { boot._setDlConnectionBudget(prev); }
  });

  await T('P2 断点续传①：中途失败保留 .part+.meta 现场（不再整包清零）', async () => {
    const data = payload(6 * 1024 * 1024, 41);
    const dest = path.join(tmp, 'resume.bin');
    // 探针(chunk0)放行，起点 2MB 的分片恒 500 → 彻底失败
    const f = rangeFetch(data, { onCall: (n, m) => (m && +m[1] === 2 * 1024 * 1024 ? errRes(500) : null) });
    await assert.rejects(boot._dlOnce('https://example.com/e', dest, null, { fetchImpl: f, segments: 4, expectSha: sha(data) }),
      /500|分片/, '该分片 3 次重试耗尽应失败');
    const part = dest + '.part', metaPath = part + '.meta';
    assert.strictEqual(fs.statSync(part).size, data.length, '.part 预分配全尺寸保留');
    const meta = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    assert.strictEqual(meta.url, 'https://example.com/e');
    assert.strictEqual(meta.total, data.length);
    assert.ok(meta.done.includes(0), 'chunk0 已记账');
    assert.ok(!meta.done.includes(2 * 1024 * 1024), '失败分片不记账');
  });

  await T('P2 断点续传②：重入跳过已完成分片，只补缺口并落位完整', async () => {
    const data = payload(6 * 1024 * 1024, 41);
    const dest = path.join(tmp, 'resume.bin');
    const f = rangeFetch(data, {});
    await boot._dlOnce('https://example.com/e', dest, null, { fetchImpl: f, segments: 4, expectSha: sha(data) });
    assert.strictEqual(sha(fs.readFileSync(dest)), sha(data), '续传后文件完整');
    // 数据分片重取不得包含 chunk0（探针请求除外：探针恒发 0-2MB）
    const dataRefetch = f.stats.ranges.filter(([s]) => s === 0).length;
    assert.strictEqual(dataRefetch, 1, 'chunk0 只出现在探针，未被重取');
    assert.ok(!fs.existsSync(dest + '.part'), '落位后 .part 清理');
    assert.ok(!fs.existsSync(dest + '.part.meta'), '落位后 meta 清理');
  });

  await T('P2 断点续传③：换源/总量不符弃旧现场，全新下载', async () => {
    const data = payload(3 * 1024 * 1024, 42);
    const dest = path.join(tmp, 'resume2.bin');
    fs.writeFileSync(dest + '.part', payload(data.length, 99));   // 同尺寸异内容
    fs.writeFileSync(dest + '.part.meta', JSON.stringify({ url: 'https://other.example.com/x', total: data.length, done: [0, 1048576] }));
    const f = rangeFetch(data, {});
    await boot._dlOnce('https://example.com/e', dest, null, { fetchImpl: f, segments: 4, expectSha: sha(data) });
    assert.strictEqual(sha(fs.readFileSync(dest)), sha(data), '换源后全新下载完整');
    assert.ok(!fs.existsSync(dest + '.part.meta'), '成功后 meta 清理');
  });

  // bughunt 2026-12-18 三修复回归：截断分片不记假账 / chunk0 跨网格不漏洞 /
  // 分片现场遇单流源不误判整包已齐。三者旧实现都会产出缺块文件（sha 闸拦
  // 下 → 续传静默失效整包重来）。
  await T('P2 断点续传④：截断 Range 分片失败不记假账，重入按整片重下（缺块自愈）', async () => {
    const data = payload(6 * 1024 * 1024, 43);
    const dest = path.join(tmp, 'trunc-meta.bin');
    const base = rangeFetch(data, {});
    // 起点 3MB 的分片首次请求被源截断（Content-Range 与正文都只到 3.5MB-1）
    // → 剩余段 [3.5MB,4MB) 回队；剩余段恒 500 → 整轮失败。旧实现在截断响应
    // 落盘后立即 done.add(3MB)（假账）→ 两轮网格一致时重入跳过该分片 →
    // [3.5MB,4MB) 永久缺块（sha 闸拦下=续传静默失效）。
    const trunc206 = () => {
      const start = 3 * 1024 * 1024, end = 3.5 * 1024 * 1024 - 1;
      const slice = data.subarray(start, end + 1);
      return { ok: true, status: 206,
        headers: { get: k => { k = k.toLowerCase(); if (k === 'content-length') return String(slice.length); if (k === 'content-range') return 'bytes ' + start + '-' + end + '/' + data.length; return null; } },
        body: (async function* () { yield slice; })() };
    };
    const f = async (url, init = {}) => {
      const m = /bytes=(\d+)-(\d+)/.exec((init.headers && init.headers.Range) || '');
      if (m && +m[1] === 3 * 1024 * 1024 && !f._trunc3m) { f._trunc3m = true; return trunc206(); }
      if (m && +m[1] === 3.5 * 1024 * 1024) return errRes(500);
      return base(url, init);
    };
    await assert.rejects(boot._dlOnce('https://example.com/e', dest, null, { fetchImpl: f, segments: 4, expectSha: sha(data) }),
      /500|分片/, '剩余段 3 次重试耗尽应失败');
    const meta = JSON.parse(fs.readFileSync(dest + '.part.meta', 'utf8'));
    assert.ok(!meta.done.includes(3 * 1024 * 1024), '截断分片不得记账（旧实现记假账 → 重入跳过产出缺块）');
    // 重入（正常源，网格一致）：3MB 分片按整片重下，落位完整（修复前 sha 必拦）
    await boot._dlOnce('https://example.com/e', dest, null, { fetchImpl: base, segments: 4, expectSha: sha(data) });
    assert.strictEqual(sha(fs.readFileSync(dest)), sha(data), '重入自愈后完整');
  });

  await T('P2 断点续传⑤：probeEnd 漂移（源截断逐轮可变）chunk0 重下不漏洞', async () => {
    const data = payload(6 * 1024 * 1024, 44);
    const dest = path.join(tmp, 'probe-drift.bin');
    // 第一轮：探针被源截断到 1MB（probeEnd=1048575 < 常态 2MB-1），chunk0
    // 记账 done={0}；其余分片恒 500 → 失败现场仅 [0,1MB) 已写。
    const f = rangeFetch(data, { truncateTo: 1024 * 1024, onCall: (n, m) => (m && +m[1] > 0 ? errRes(500) : null) });
    await assert.rejects(boot._dlOnce('https://example.com/e', dest, null, { fetchImpl: f, segments: 4, expectSha: sha(data) }),
      /500|分片/);
    const meta = JSON.parse(fs.readFileSync(dest + '.part.meta', 'utf8'));
    assert.strictEqual(meta.probeEnd, 1024 * 1024 - 1, 'meta 记账本轮 chunk0 覆盖末尾');
    assert.deepStrictEqual(meta.done, [0]);
    // 第二轮：源正常（probeEnd=2MB-1 > 上轮 1MB-1）。旧实现 done.has(0)
    // 直接跳过 chunk0 → [1MB,2MB) 洞 → sha 必拦；修复后按 probeEnd 判定重下。
    const f2 = rangeFetch(data, {});
    await boot._dlOnce('https://example.com/e', dest, null, { fetchImpl: f2, segments: 4, expectSha: sha(data) });
    assert.strictEqual(sha(fs.readFileSync(dest)), sha(data), 'probeEnd 漂移后重入完整');
    assert.ok(f2.stats.ranges.some(([s, e]) => s === 0 && e >= 2 * 1024 * 1024 - 1), 'chunk0 被重下覆盖到本轮探针末尾');
  });

  await T('P2 断点续传⑥：分片现场遇整包探针源不误判整包已齐', async () => {
    const data = payload(6 * 1024 * 1024, 45);
    const dest = path.join(tmp, 'whole-probe.bin');
    // 第一轮：chunk0 记账后其余分片恒 500 → done={0} 的失败现场。
    const f = rangeFetch(data, { onCall: (n, m) => (m && +m[1] > 0 ? errRes(500) : null) });
    await assert.rejects(boot._dlOnce('https://example.com/e', dest, null, { fetchImpl: f, segments: 4, expectSha: sha(data) }),
      /500|分片/);
    // 第二轮：探针 Range 请求被源以 206 整包响应（无视请求末字节）→
    // probeEnd===total-1 走单流形态。旧实现 done.has(0) 即跳过正文落位 →
    // 缺 [2MB,…] 坏包被 sha 拦；修复后 probeEnd 不等于 total-1，全量重写。
    const f2 = async (url, init = {}) => {
      const m = /bytes=(\d+)-(\d+)/.exec((init.headers && init.headers.Range) || '');
      if (m && +m[1] === 0) {
        return { ok: true, status: 206,
          headers: { get: k => { k = k.toLowerCase(); if (k === 'content-length') return String(data.length); if (k === 'content-range') return 'bytes 0-' + (data.length - 1) + '/' + data.length; return null; } },
          body: (async function* () { for (let off = 0; off < data.length; off += 256 * 1024) yield data.subarray(off, Math.min(data.length, off + 256 * 1024)); })() };
      }
      return errRes(500);
    };
    await boot._dlOnce('https://example.com/e', dest, null, { fetchImpl: f2, segments: 4, expectSha: sha(data) });
    assert.strictEqual(sha(fs.readFileSync(dest)), sha(data), '整包探针全量重写完整');
  });

  await T('P3 runPool limit 设防（NaN/0/负数/小数）', async () => {
    for (const limit of [NaN, 0, -5, 2.7, Infinity, 'x']) {
      let cur = 0, maxCur = 0, done = 0;
      await boot._runPool([1, 2, 3, 4], limit, async () => {
        cur++; maxCur = Math.max(maxCur, cur);
        await sleep(20); cur--; done++;
      });
      assert.strictEqual(done, 4, 'limit=' + limit + ' 全部完成');
      assert.ok(maxCur >= 1 && maxCur <= 4);
      if (limit === 2.7) assert.strictEqual(maxCur, 2, '小数向下取整');
      if (Number.isNaN(limit) || limit === 0 || limit === -5) assert.strictEqual(maxCur, 1, '非法 limit 钳到 1');
    }
  });

  await T('P3 parseEngineSha/parseSums 精确文件名匹配', () => {
    const good = 'a'.repeat(64), bad = 'b'.repeat(64);
    const sums = `${bad}  old-yt-dlp.exe\n${bad}  yt-dlp.exe.sig\n${good} *yt-dlp.exe\n`;
    assert.strictEqual(au.parseEngineSha(sums, 'yt-dlp.exe'), good);
    assert.strictEqual(boot.parseSums(sums, 'yt-dlp.exe'), good);
    assert.strictEqual(au.parseEngineSha(sums, 'gallery-dl.exe'), null);
  });

  await T('P1③ SUMS 经 session 传输到官方（不走镜像）+ 下载复用 dl 注入', async () => {
    const seen = [];
    au.setFetchImpl(async (url, init) => {
      seen.push(url);
      assert.strictEqual(init.redirect, 'manual');
      const txt = 'c'.repeat(64) + '  yt-dlp.exe\n';
      return { ok: true, status: 200, headers: { get: () => null },
        body: (async function* () { yield Buffer.from(txt); })() };
    });
    try {
      const txt = await au._getTextDirect('https://github.com/yt-dlp/yt-dlp/releases/download/v1/SHA2-256SUMS');
      assert.ok(txt.includes('yt-dlp.exe'));
      assert.deepStrictEqual(seen, ['https://github.com/yt-dlp/yt-dlp/releases/download/v1/SHA2-256SUMS'],
        '只请求官方 URL，无镜像前缀');
    } finally { au.setFetchImpl(null); }
    let dlArgs = null;
    au.setDownloadImpl(async (url, dest, onProgress, opts) => { dlArgs = { url, dest, opts }; return { url }; });
    try {
      await au.downloadPublic('https://github.com/x/y', path.join(tmp, 'dl.bin'), null, { expectSha: 'd'.repeat(64) });
      assert.strictEqual(dlArgs.opts.expectSha, 'd'.repeat(64), 'expectSha 透传竞速');
    } finally { au.setDownloadImpl(null); }
  });

  await T('P1③ 暂存包复用在锚解析前：SUMS 瞬断凭暂存锚换装不重下', async () => {
    const dir = path.join(tmp, 'staged-bin'); fs.mkdirSync(dir, { recursive: true });
    au.configure({ binDir: dir, fallbackBinDir: null });
    const data = payload(1200 * 1024, 29);
    const url = 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.01.01/yt-dlp.exe';
    fs.writeFileSync(path.join(dir, 'yt-dlp.exe.new'), data);
    fs.writeFileSync(path.join(dir, 'yt-dlp.exe.new.json'),
      JSON.stringify({ url, expectSha: '', anchor: sha(data), targetVersion: '2026.01.01', at: Date.now() }));
    let downloads = 0;
    const r = await au.updateEngine('yt-dlp.exe', url, null, '', {
      targetVersion: '2026.01.01', localVersion: '2025.01.01',
      getTextImpl: async () => { throw new Error('SUMS unreachable'); },
      downloadImpl: async () => { downloads++; throw new Error('不应重下'); },
      probeImpl: async () => ({ version: '2026.01.01' }),
      sleepImpl: async () => {},
    });
    assert.strictEqual(downloads, 0, '暂存复用不重下');
    assert.strictEqual(r.newVersion, '2026.01.01');
    assert.strictEqual(sha(fs.readFileSync(path.join(dir, 'yt-dlp.exe'))), sha(data));
  });

  await T('P2 whisper staging：DLL 下载失败不污染现装整套', async () => {
    const contents = {};
    for (const f of boot.WIN_WHISPER_FILES)
      contents[f] = Buffer.alloc(f.endsWith('.exe') ? 300 * 1024 : 4096, f.length + 1);
    const manifest = { version: '2.0.0', asset: 'whisper-cli.exe', sha256: sha(contents['whisper-cli.exe']),
      files: boot.WIN_WHISPER_FILES.map(asset => ({ asset, sha256: sha(contents[asset]), size: contents[asset].length })) };
    const pins = { releaseTag: 'v0.5.1', manifests: { 'whisper-win.json': mp.manifestDigest('whisper-win.json', manifest) } };
    const dir = path.join(tmp, 'whisper-staging');
    const wdir = path.join(dir, 'whisper'); fs.mkdirSync(wdir, { recursive: true });
    for (const f of boot.WIN_WHISPER_FILES) fs.writeFileSync(path.join(wdir, f), 'OLD-' + f);
    const fetchImpl = async url => {
      const name = String(url).split('/').pop();
      if (name === 'whisper-win.json')
        return { ok: true, status: 200, headers: { get: () => null },
          body: (async function* () { yield Buffer.from(JSON.stringify(manifest)); })() };
      if (name === 'ggml.dll') return errRes(404);
      const buf = contents[name];
      if (!buf) return errRes(404);
      return { ok: true, status: 200, headers: { get: k => k.toLowerCase() === 'content-length' ? String(buf.length) : null },
        body: (async function* () { yield buf; })() };
    };
    await assert.rejects(boot._installWinReleaseEngine('whisper', dir, null, { fetchImpl, pins }));
    for (const f of boot.WIN_WHISPER_FILES)
      assert.strictEqual(fs.readFileSync(path.join(wdir, f), 'utf8'), 'OLD-' + f, f + ' 现装未被污染');
    assert.deepStrictEqual(fs.readdirSync(wdir).filter(x => x.includes('staging') || x.includes('.cand')), [],
      'staging 已清理');
  });

  await T('P2 .candN/.part 清理含 whisper 子目录（只清陈旧）', () => {
    const dir = path.join(tmp, 'prune'); const wdir = path.join(dir, 'whisper');
    fs.mkdirSync(wdir, { recursive: true });
    const old = new Date(Date.now() - 2 * 3600000);
    for (const f of ['a.exe.part', 'b.exe.cand0', 'b.exe.cand1.part'])
      { fs.writeFileSync(path.join(dir, f), 'x'); fs.utimesSync(path.join(dir, f), old, old); }
    for (const f of ['ggml.dll.part', 'whisper-cli.exe.cand2'])
      { fs.writeFileSync(path.join(wdir, f), 'x'); fs.utimesSync(path.join(wdir, f), old, old); }
    fs.writeFileSync(path.join(dir, 'fresh.exe.part'), 'x');
    fs.writeFileSync(path.join(dir, 'keep.exe'), 'x');
    const removed = boot._pruneStaleEngineTmp(dir);
    assert.strictEqual(removed, 5);
    assert.ok(fs.existsSync(path.join(dir, 'fresh.exe.part')), '新鲜 .part 不清');
    assert.ok(fs.existsSync(path.join(dir, 'keep.exe')));
    assert.deepStrictEqual(fs.readdirSync(wdir), []);
  });

  await T('P2 通知栈契约：overflow 滚动/增量渲染/_boot_clear 只清 boot/max-flex 已修', () => {
    const html = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8') + fs.readFileSync(path.join(ROOT, 'app/ui.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'app/ui.css'), 'utf8');   // S5a
    assert.ok(/#statusStack \{[^}]*overflow-y:auto/.test(html), '状态栈 overflow-y:auto');
    assert.ok(html.includes('_dlChipEls'), 'dlChip DOM 节点复用');
    assert.ok(!html.includes("wrap.innerHTML = keys.map"), '不再整栈 innerHTML 重建');
    assert.ok(!html.includes('id="dlChips" aria-live'), '进度容器不逐次播报');
    assert.ok(html.includes('window._dlChips[k].boot'), '_boot_clear 只清 boot 卡');
    assert.ok(!html.includes('max-flex'), '无效 CSS max-flex 已改 flex');
    const main = fs.readFileSync(path.join(ROOT, 'app/main.js'), 'utf8');
    assert.ok(main.includes('boot: true'), 'boot 进度带 boot 标记');
    assert.ok(/engineAutoUpdateOnce[\s\S]*?finally \{[\s\S]*?done: true/.test(main), '自动更新失败也发 done');
    assert.ok(main.includes('parseProxyForSession'), 'proxyRules 凭据剥离');
    assert.ok(main.includes("await ses.setProxy({ mode: 'direct' })"), '407 切直连');
    assert.ok(main.includes('autoupdate.setDownloadImpl'), '更新下载复用 dl');
  });

  console.log('----');
  console.log(`engine-dl-fix: ${pass} PASS / ${fail} FAIL`);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
