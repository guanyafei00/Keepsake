#!/usr/bin/env node
// 2026-12-15 首启引擎下载提速 + 右下角统一状态卡回归 evals。
// 假 transport 按「每连接限速」模拟真实链路（单连接慢、多连接叠加），
// 断言并发行为与耗时关系，不联网、确定性。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const boot = require(path.join(ROOT, 'app/lib/engines_boot'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-speed-'));
let pass = 0, fail = 0;
async function T(name, fn) {
  try { await fn(); pass++; console.log('PASS | ' + name); }
  catch (e) { fail++; console.log('FAIL | ' + name + ' - ' + (e && e.message)); }
}
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
function payload(n, seed) { const b = Buffer.alloc(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + seed) % 251; return b; }
// 每连接限速的假 fetch：honor Range（206）或忽略（200），统计并发流
function makeFetch(data, rateBps, opts = {}) {
  const stats = { calls: 0, cur: 0, maxCur: 0, ranges: [] };
  const fn = async (url, init = {}) => {
    stats.calls++;
    const m = /bytes=(\d+)-(\d+)/.exec((init.headers && init.headers.Range) || '');
    let start = 0, end = data.length - 1, status = 200;
    if (m && !opts.ignoreRange) { start = +m[1]; end = Math.min(+m[2], data.length - 1); status = 206; stats.ranges.push([start, end]); }
    const slice = data.subarray(start, end + 1);
    const headers = { get: k => k.toLowerCase() === 'content-length' ? String(slice.length)
      : k.toLowerCase() === 'content-range' && status === 206 ? `bytes ${start}-${end}/${data.length}` : null };
    const signal = init.signal;
    async function* gen() {
      stats.cur++; stats.maxCur = Math.max(stats.maxCur, stats.cur);
      try {
        const chunk = 128 * 1024;
        for (let off = 0; off < slice.length; off += chunk) {
          if (signal && signal.aborted) throw new Error('abort');
          const c = slice.subarray(off, Math.min(slice.length, off + chunk));
          await new Promise(r => setTimeout(r, Math.max(1, c.length / rateBps * 1000)));
          if (signal && signal.aborted) throw new Error('abort');
          yield c;
        }
      } finally { stats.cur--; }
    }
    return { ok: true, status, headers, body: gen() };
  };
  fn.stats = stats;
  return fn;
}

(async () => {
  await T('① Range 分片多连接：并发≥3、哈希对、进度单调且终值=总量、明显快于单连接', async () => {
    const data = payload(6 * 1024 * 1024, 7);
    const dest1 = path.join(tmp, 'single.bin');
    let t0 = Date.now();
    await boot._dlOnce('https://example.com/e', dest1, null,
      { fetchImpl: makeFetch(data, 3 * 1024 * 1024), segments: 1, expectSha: sha(data) });
    const singleMs = Date.now() - t0;
    const f4 = makeFetch(data, 3 * 1024 * 1024);
    const dest4 = path.join(tmp, 'seg.bin');
    let prev = 0, mono = true, last = null;
    t0 = Date.now();
    await boot._dlOnce('https://example.com/e', dest4, (rc, tt) => { if (rc < prev) mono = false; prev = rc; last = [rc, tt]; },
      { fetchImpl: f4, segments: 4, expectSha: sha(data) });
    const segMs = Date.now() - t0;
    assert.ok(f4.stats.maxCur >= 3, '分片并发流=' + f4.stats.maxCur);
    assert.ok(f4.stats.ranges.length >= 4, 'Range 请求数=' + f4.stats.ranges.length);
    assert.strictEqual(sha(fs.readFileSync(dest4)), sha(data));
    assert.ok(mono && last[0] === data.length && last[1] === data.length, '进度单调+终值');
    assert.ok(segMs < singleMs * 0.65, `分片 ${segMs}ms vs 单连接 ${singleMs}ms`);
    assert.ok(!fs.existsSync(dest4 + '.part'));
  });
  await T('② 源忽略 Range（回 200）自动回退单流，内容完整', async () => {
    const data = payload(1024 * 1024, 3);
    const dest = path.join(tmp, 'norange.bin');
    await boot._dlOnce('https://example.com/e', dest, null,
      { fetchImpl: makeFetch(data, 64 * 1024 * 1024, { ignoreRange: true }), expectSha: sha(data) });
    assert.strictEqual(sha(fs.readFileSync(dest)), sha(data));
  });
  await T('③ 小文件探针即全集，不多发请求', async () => {
    const data = payload(300 * 1024, 5);
    const f = makeFetch(data, 64 * 1024 * 1024);
    const dest = path.join(tmp, 'small.bin');
    await boot._dlOnce('https://example.com/e', dest, null, { fetchImpl: f, expectSha: sha(data) });
    assert.strictEqual(f.stats.calls, 1);
    assert.strictEqual(sha(fs.readFileSync(dest)), sha(data));
  });
  await T('④ 镜像对冲竞速：慢源不堵死，快源胜出且临时文件清理', async () => {
    const data = payload(2 * 1024 * 1024, 9);
    const slow = makeFetch(data, 128 * 1024), fast = makeFetch(data, 16 * 1024 * 1024);
    const fetchImpl = (url, init) => String(url).includes('slow') ? slow(url, init) : fast(url, init);
    const dest = path.join(tmp, 'hedge.bin');
    const t0 = Date.now();
    const won = await boot._dl(['https://slow.example.com/e', 'https://fast.example.com/e'], dest, null,
      { fetchImpl, expectSha: sha(data), hedgeMs: 200, hedgeMinBytesPerSec: 256 * 1024 });
    assert.ok(Date.now() - t0 < 3000, '不等慢源下完（慢源需 ~16s）');
    assert.ok(won.url.includes('fast'), '胜出源=' + won.url);
    assert.strictEqual(sha(fs.readFileSync(dest)), sha(data));
    await new Promise(r => setTimeout(r, 1200));   // 落选候选中止 settle 后清理
    assert.deepStrictEqual(fs.readdirSync(tmp).filter(x => x.includes('.cand')), []);
  });
  await T('⑤ 首源够快不对冲：不产生重复流量', async () => {
    const data = payload(1024 * 1024, 11);
    const fast = makeFetch(data, 16 * 1024 * 1024), other = makeFetch(data, 16 * 1024 * 1024);
    const fetchImpl = (url, init) => String(url).includes('first') ? fast(url, init) : other(url, init);
    const dest = path.join(tmp, 'nohedge.bin');
    await boot._dl(['https://first.example.com/e', 'https://second.example.com/e'], dest, null,
      { fetchImpl, expectSha: sha(data), hedgeMs: 200, hedgeMinBytesPerSec: 256 * 1024 });
    assert.strictEqual(other.stats.calls, 0, '第二源未被启动');
  });
  await T('⑥ 哈希不符候选算失败：补位下一源，投毒字节不落盘', async () => {
    const data = payload(512 * 1024, 13), poison = payload(512 * 1024, 99);
    const bad = makeFetch(poison, 64 * 1024 * 1024), good = makeFetch(data, 64 * 1024 * 1024);
    const fetchImpl = (url, init) => String(url).includes('bad') ? bad(url, init) : good(url, init);
    const dest = path.join(tmp, 'poison.bin');
    const won = await boot._dl(['https://bad.example.com/e', 'https://good.example.com/e'], dest, null,
      { fetchImpl, expectSha: sha(data), hedgeMs: 0 });
    assert.ok(won.url.includes('good'));
    assert.strictEqual(sha(fs.readFileSync(dest)), sha(data));
  });
  await T('⑦ runPool 有界并行：并发不超上限且总时长≈串行/并发', async () => {
    let cur = 0, maxCur = 0;
    const t0 = Date.now();
    await boot._runPool([1, 2, 3, 4, 5, 6], 3, async () => {
      cur++; maxCur = Math.max(maxCur, cur);
      await new Promise(r => setTimeout(r, 120));
      cur--;
    });
    assert.strictEqual(maxCur, 3);
    assert.ok(Date.now() - t0 < 500, '6×120ms/3 并发应 ~240ms，实测 ' + (Date.now() - t0));
  });
  await T('⑧ 统一状态卡契约：单宿主堆叠/四状态/reduce-motion/无障碍/阻断卡不降级', () => {
    const html = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8') + fs.readFileSync(path.join(ROOT, 'app/ui.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'app/ui.css'), 'utf8');   // S5a
    assert.ok(html.includes('id="statusStack"'), '右下角单一状态栈宿主');
    assert.ok(!/#toast \{ position:fixed/.test(html) && !/#dlChips \{ position:fixed/.test(html),
      'toast 与下载卡不再各自 fixed 互相遮盖');
    for (const k of ['.status-card.ok', '.status-card.err', '.status-card.warn', '.status-card.run'])
      assert.ok(html.includes(k), '状态样式 ' + k);
    assert.ok(html.includes("card.className = 'status-card toast-card ' + kind"), 'toast 走统一状态卡');
    assert.ok(html.includes("card.setAttribute('role', 'alert')"), '错误卡 role=alert 不吞');
    assert.ok(html.includes('role="progressbar"') && html.includes('aria-valuenow'), '进度卡 progressbar 无障碍');
    assert.ok(html.includes('dlChipHide') && html.includes('下载继续'), '进度卡可隐藏且明示下载继续');
    assert.ok(html.includes('@media (prefers-reduced-motion:reduce)') && html.includes('html[data-motion="reduce"] .status-card'),
      'reduce-motion 双通道');
    // 阻断/决策类不降级成小通知
    assert.ok(html.includes('blocking-card') && html.includes('saveFailCard') && html.includes('id="modal"'),
      '阻断卡/保存失败卡/确认模态保留');
    assert.ok(html.includes("dlChipSet('转写模型下载'"), '模型下载进度并入状态卡');
  });
  await T('⑨ 代理接线契约：net.request+session 吃用户/系统代理，模块级注入', () => {
    const main = fs.readFileSync(path.join(ROOT, 'app/main.js'), 'utf8');
    const bootSrc = fs.readFileSync(path.join(ROOT, 'app/lib/engines_boot.js'), 'utf8');
    assert.ok(main.includes('applyEngineDownloadProxy(settings.get().proxy)'), 'boot 接代理');
    assert.ok(main.includes("session.fromPartition('engine-download')"), '专用 session');
    assert.ok(main.includes("{ mode: 'system' }"), '无设置跟系统代理');
    assert.ok(!main.includes('ses.fetch('), 'session.fetch manual 遇 302 必抛，已弃用');
    assert.ok(main.includes('createSessionFetch'), 'net.request fetch 形态封装');
    assert.ok(main.includes('await ses.setProxy('), 'setProxy await 落地');
    assert.ok(bootSrc.includes('function setFetchImpl'), 'engines_boot 注入点');
    // 走 session/代理时本地 DNS 判定误杀 fake-ip，只留字面量闸（P1②）
    assert.ok(bootSrc.includes('skipDns: viaInjectedFetch(opts)'), '注入 fetch 时跳本地 DNS 判定');
    assert.ok(bootSrc.includes('runPool(need, opts.concurrency || 3'), '五引擎 3 并发池');
  });
  console.log('----');
  console.log(`engine-speed-notify: ${pass} PASS / ${fail} FAIL`);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
