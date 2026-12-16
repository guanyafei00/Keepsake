// 修复验证套件（2026-12-16）：queue-bugs 报告交叉核验后落地的 7 项修复
// 🔴#1 _dying 活进程重臂 / 🔴#10 partial 多嫌疑死局 / 🔴#5 fileCount 三重失真
// 🟠#4 看门狗文件增长判活 / 🟠#6 hostOf 空串同源 / 🟠#7 pruneCovers 按作品聚合 / 🟡#12 snapshot 运行态剥离
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DownloadQueue, configure, pruneCovers } = require('../app/lib/queue');
const subs = require('../app/lib/subs');
const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'lib', 'queue.js'), 'utf-8');

let pass = 0, fail = 0;
// 异步感知：fn 返回值/Promise 都等真值落地才算 PASS，断言异常如实报 FAIL（不许假绿）
const T = async (name, v) => {
  try {
    const ok = await (typeof v === 'function' ? v() : v);
    if (ok) { pass++; console.log('PASS |', name); }
    else { fail++; console.log('FAIL |', name); }
  } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); }
};
const sleep = ms => new Promise(r => setTimeout(r, ms));

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-qfix-'));
  // 步长 40ms / 硬上限 200ms（真实值 60s/10min，测试注入短步长）
  configure({
    cookiePath: path.join(tmp, 'cookies.txt'),
    outDir: path.join(tmp, 'out'),
    maxConcurrent: 1, minFreeMB: 0,
    dyingStepMs: 40, dyingMaxMs: 200,
  });

  const mkChild = () => { const h = {}; return { once: (ev, fn) => { h[ev] = fn; }, exitCode: null, _h: h }; };

  // ---------- 🔴#1 _trackDying：活进程重臂，真退出/硬上限才释放 ----------
  await T('#1 活进程占位保持（进程未退出占位不释放）', async () => {
    const q = new DownloadQueue(() => {});
    const key = 'https://fix.example.com/dying-hold';
    const child = mkChild();
    q._trackDying({ url: key, engine: 'gallery-dl', _child: child });
    assert.ok(q._hasDying(key), '占位建立');
    await sleep(120);   // 步长 40ms × 3 = 120ms < 200ms 上限
    assert.ok(q._hasDying(key), '进程未退出占位不释放');
    return true;
  });
  await T('#1 硬上限到期强制释放（防句柄泄漏永久卡死同 URL）', async () => {
    const q = new DownloadQueue(() => {});
    const key = 'https://fix.example.com/dying-cap';
    const child = mkChild();
    q._trackDying({ url: key, engine: 'gallery-dl', _child: child });
    await sleep(260);
    assert.ok(!q._hasDying(key), '超过 dyingMaxMs 释放');
    return true;
  });
  await T('#1 进程退出（exitCode 置位）下一步长即释放', async () => {
    const q = new DownloadQueue(() => {});
    const key = 'https://fix.example.com/dying-exit';
    const child = mkChild();
    q._trackDying({ url: key, engine: 'gallery-dl', _child: child });
    setTimeout(() => { child.exitCode = 0; }, 60);
    await sleep(160);
    assert.ok(!q._hasDying(key), '真退出即释放');
    return true;
  });
  await T('#1 close/exit 事件路径仍即时释放', () => {
    const q = new DownloadQueue(() => {});
    const key = 'https://fix.example.com/dying-close';
    const child = mkChild();
    q._trackDying({ url: key, engine: 'gallery-dl', _child: child });
    assert.ok(q._hasDying(key), '占位建立');
    child._h['close']();
    assert.ok(!q._hasDying(key), 'close 事件清除');
    return true;
  });

  // ---------- 🔴#5 parseOutput：跳过行不计 fileCount + knownIds 真实分母 ----------
  await T('#5 已存在跳过行不计 fileCount、仍入 _files 对账（P1-5 口径不变）', () => {
    const q = new DownloadQueue(() => {});
    const it = { engine: 'gallery-dl', fileCount: 0, progress: 0, _files: [], _producedIds: [], _knownIds: ['k1', 'k2', 'k3', 'k4', 'k5'], title: 't' };
    q.parseOutput(it, '# D:\\out\\已存在.jpg\n', 'out');
    assert.strictEqual(it.fileCount, 0, 'fileCount 不计跳过行');
    assert.ok(it._files.some(f => /已存在\.jpg$/.test(f)), '跳过项仍入 _files');
    return true;
  });
  await T('#5 新下载行计 fileCount=1、进度用 knownIds 真实分母（1/5=20%）', () => {
    const q = new DownloadQueue(() => {});
    const it = { engine: 'gallery-dl', fileCount: 0, progress: 0, _files: [], _producedIds: [], _knownIds: ['k1', 'k2', 'k3', 'k4', 'k5'], title: 't' };
    q.parseOutput(it, 'D:\\out\\新文件.jpg\n', 'out');
    assert.strictEqual(it.fileCount, 1);
    assert.strictEqual(it.progress, 20);
    return true;
  });
  await T('#5 无 knownIds 回退 fileCount*10（2 个=20%）', () => {
    const q = new DownloadQueue(() => {});
    const it2 = { engine: 'gallery-dl', fileCount: 0, progress: 0, _files: [], _producedIds: [], title: 't' };
    q.parseOutput(it2, 'D:\\out\\a.jpg\nD:\\out\\b.jpg\n', 'out');
    assert.strictEqual(it2.fileCount, 2);
    assert.strictEqual(it2.progress, 20);
    return true;
  });

  // ---------- 🔴#10 subs.notePartialStale：连续 3 轮同集合才放行 ----------
  {
    subs.configure({ binDir: tmp, cookiePath: path.join(tmp, 'cookies.txt'), file: path.join(tmp, 'subs.json') });
    const r = subs.add('https://fix.example.com/feed');
    assert.ok(r.ok, 'sub 创建');
    const id = r.sub.id;
    await T('#10 前两轮不记账', () => subs.notePartialStale(id, ['i1', 'i2']) === null && subs.notePartialStale(id, ['i2', 'i1']) === null);
    await T('#10 第三轮同集合按多嫌疑放行', () => { const third = subs.notePartialStale(id, ['i1', 'i2']); return Array.isArray(third) && third.length === 2; });
    await T('#10 放行后观察清零重来', () => subs.notePartialStale(id, ['i1', 'i2']) === null);
    await T('#10 集合变化重置计数', () => subs.notePartialStale(id, ['i9']) === null && subs.notePartialStale(id, ['i9']) === null && subs.notePartialStale(id, ['i8']) === null);
    await T('#10 空集不炸', () => subs.notePartialStale(id, []) === null);
  }

  // ---------- 🟠#4 看门狗文件增长判活 ----------
  await T('#4 首测建基线 / 增长判活 / 不增长不误判 / 缺文件不动基准', () => {
    const q = new DownloadQueue(() => {});
    const f = path.join(tmp, 'grow.bin');
    fs.writeFileSync(f, Buffer.alloc(10));
    const it = {};
    const grew1 = q._touchOutputIfGrew(it, f);
    fs.appendFileSync(f, Buffer.alloc(10));
    const grew2 = q._touchOutputIfGrew(it, f);
    const grew3 = q._touchOutputIfGrew(it, f);
    const miss = q._touchOutputIfGrew(it, path.join(tmp, 'nope.bin'));
    return grew1 === false && grew2 === true && grew3 === false && miss === false && typeof it._lastOutput === 'number';
  });

  // ---------- 🟠#6 hostOf 解析失败返回 null（源码契约断言） ----------
  await T('#6 hostOf 返回 null 且同源判定要求双方解析成功', () =>
    /hostname \|\| null/.test(src) &&
    /meta\._pageUrl && hostOf\(taskIdentity\(it\)\) && hostOf\(taskIdentity\(it\)\) === hostOf\(meta\._pageUrl\)/.test(src));

  // ---------- 🟠#7 pruneCovers 按作品聚合 ----------
  await T('#7 分P 系列聚合为一件作品（BV1 三张全保留，删最旧两件）', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-covers-fix-'));
    const covers = path.join(dir, '.keepsake', 'covers');
    fs.mkdirSync(covers, { recursive: true });
    for (let i = 1; i <= 3; i++) fs.writeFileSync(path.join(covers, `BiliVideo-BV1abc_p${i}.webp`), 'x');
    for (let i = 1; i <= 5; i++) { const f = path.join(covers, `Youtube-S${i}.jpg`); fs.writeFileSync(f, 'x'); const t = new Date(Date.now() - i * 10000); fs.utimesSync(f, t, t); }
    const removed = pruneCovers(dir, 4);
    return removed === 2 && fs.readdirSync(covers).filter(n => /BV1abc/.test(n)).length === 3;
  });
  await T('#7 普通封面按作品数修剪与旧口径一致', () => {
    const dir2 = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-covers-fix2-'));
    const c2 = path.join(dir2, '.keepsake', 'covers'); fs.mkdirSync(c2, { recursive: true });
    for (let i = 0; i < 5; i++) { const f = path.join(c2, 'Y-' + i + '.jpg'); fs.writeFileSync(f, 'x'); const t = new Date(Date.now() - (5 - i) * 1000); fs.utimesSync(f, t, t); }
    return pruneCovers(dir2, 3) === 2 && fs.readdirSync(c2).length === 3;
  });

  // ---------- 🟡#12 snapshot 运行态字段剥离 ----------
  await T('#12 运行态字段不入快照、持久化必需字段保留', () => {
    const q = new DownloadQueue(() => {});
    q.items.set('x1', { id: 'x1', status: 'queued', url: 'https://fix.example.com/snap', title: 't', fileCount: 0, addedAt: 1, _probing: true, _rateBytes: 5, _ratePaused: true, _directFinalPath: '/x', _watchdogRetries: 2, _watchdogRetry: true, _lastOutput: 1, _startedAt: 1, _lastOutSize: 3, _knownIds: ['k1'], _pageUrl: 'https://fix.example.com/page' });
    q.order.push('x1');
    const s = q.snapshot()[0];
    const leaked = ['_probing', '_rateBytes', '_ratePaused', '_directFinalPath', '_watchdogRetries', '_watchdogRetry', '_lastOutput', '_startedAt', '_lastOutSize'].filter(k => k in s);
    if (leaked.length) throw new Error('泄漏字段: ' + leaked.join(','));
    return s._knownIds && s._knownIds.length === 1 && s._pageUrl === 'https://fix.example.com/page' && s.url && s.status === 'queued';
  });

  console.log('----');
  console.log(`queue_fixes: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('SUITE ERROR', e); process.exit(1); });
