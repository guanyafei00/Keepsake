// 核心可靠性修复单测（简报 1.3-1.8 / 3.2 / 3.3 / 3.5 / 4.3 lib 部分）
// 确定性：无外网（direct 用本机 http server）、无真实账号、临时目录隔离。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');
const crypto = require('crypto');

// queue.js 经 article.js 依赖 electron：纯 Node 测试注入最小 stub（只为加载模块）
const Module = require('module');
const origLoad = Module._load;
Module._load = function (req, ...rest) {
  if (req === 'electron') return { BrowserWindow: class {}, session: { fromPartition: () => ({}) }, app: {} };
  return origLoad.call(this, req, ...rest);
};

let passed = 0, failed = 0;
let chain = Promise.resolve();
function test(name, fn) {
  chain = chain.then(async () => {
    try { await fn(); passed++; console.log('  PASS ' + name); }
    catch (e) { failed++; process.exitCode = 1; console.error('  FAIL ' + name + '\n    ' + (e && e.stack || e)); }
  });
}
const tmp = tag => fs.mkdtempSync(path.join(os.tmpdir(), 'ks-core-' + tag + '-'));
const H = 3600 * 1000;

// ---------- 1.3 partial 终态 + 3.5 direct/磁盘/产出 + 4.3 增量广播 ----------
const queueMod = require('../app/lib/queue.js');
function mkQueue() {
  const broadcasts = [];
  const q = new queueMod.DownloadQueue(s => broadcasts.push(s));
  q.broadcasts = broadcasts;
  return q;
}
function seedItem(q, id, status, extra = {}) {
  const it = { id, url: 'https://example.com/' + id, engine: 'direct', status, progress: 100, title: id, filePath: null, fileCount: 1, error: null, addedAt: 1, _files: [], ...extra };
  q.items.set(id, it); q.order.push(id);
  return it;
}
test('1.3 partial 可重试（retry/retryEx 结构化）', () => {
  const q = mkQueue(); q.stopNew = true; seedItem(q, 'p1', 'partial');
  assert.ok(queueMod.TERMINAL_STATUSES.includes('partial'));
  const r = q.retryEx('p1');
  assert.strictEqual(r.ok, true);
  assert.strictEqual(q.items.get('p1').status, 'queued');
  assert.strictEqual(q.retryEx('nope').ok, false);
  assert.ok(q.retryEx('nope').reason);
});
test('1.3 partial 可 clearFinished/prune/remove/ignore', () => {
  const q = mkQueue();
  seedItem(q, 'p1', 'partial'); seedItem(q, 'd1', 'done'); seedItem(q, 'q1', 'queued');
  assert.strictEqual(q.clearFinished(), 2);
  assert.ok(!q.items.has('p1') && q.items.has('q1'));
  const q2 = mkQueue(); seedItem(q2, 'p2', 'partial');
  assert.strictEqual(q2.ignore('p2'), true);
  assert.strictEqual(q2.items.get('p2').status, 'ignored');
  const q3 = mkQueue(); seedItem(q3, 'p3', 'partial');
  assert.strictEqual(q3.remove('p3'), true);
  const q4 = mkQueue();
  for (let i = 0; i < 205; i++) seedItem(q4, 'p' + i, 'partial', { _subId: 's1' }); // 订阅终态才淘汰，手动豁免
  q4.pruneFinished();
  assert.strictEqual(q4.items.size, 200, 'partial 参与 prune 淘汰');
});
test('3.5 队列产出进快照 outputFiles + collectOutputs 对账', () => {
  const d = tmp('out'); const f = path.join(d, 'a.jpg'); fs.writeFileSync(f, 'x');
  const q = mkQueue(); seedItem(q, 't1', 'interrupted', { _files: [f, path.join(d, 'gone.jpg')] });
  const snap = q.snapshot();
  assert.deepStrictEqual(snap[0].outputFiles, [f, path.join(d, 'gone.jpg')]);
  const out = queueMod.collectOutputs(snap);
  assert.strictEqual(out.length, 1);
  assert.deepStrictEqual(out[0].existing, [f]);
  assert.strictEqual(out[0].missing.length, 1);
});
test('4.3 队列增量广播接口（delta 只含变化/删除）', () => {
  const q = mkQueue(); const deltas = [];
  q.setDeltaBroadcast(d => deltas.push(d));
  seedItem(q, 'a', 'done'); q.push();
  seedItem(q, 'b', 'done'); q.push();
  assert.strictEqual(deltas.length, 2);
  assert.deepStrictEqual(deltas[1].changed.map(i => i.id), ['b']);
  q.remove('a');
  assert.deepStrictEqual(deltas[deltas.length - 1].removed, ['a']);
});
test('3.5 磁盘双卷接口 diskStatus', () => {
  const d = tmp('disk');
  queueMod.configure({ outDir: d, userDataDir: d, cookiePath: path.join(d, 'cookies.txt'), minFreeMB: 1 });
  const st = queueMod.diskStatus();
  assert.strictEqual(st.length, 2);
  assert.deepStrictEqual(st.map(s => s.label).sort(), ['outDir', 'userData']);
  assert.ok(st.every(s => typeof s.low === 'boolean'));
});
// 复审 P1：直链下载每跳过 SSRF 闸后，127.0.0.1 本机 server 会被正确拒绝——
// 本组只测重定向/.part 落位逻辑，注入假传输层绕过闸（闸本身由 test_reaudit_batch1 覆盖，
// 生产代码无此后门：patch 只存在于本测试进程）。
const netguard = require('../app/lib/netguard.js');
const _realGuardedGet = netguard.guardedMediaGet;
function withFakeTransport(fn) {
  netguard.guardedMediaGet = async (url, opts, cb) => http.get(url, { headers: (opts && opts.headers) || {} }, cb);
  return Promise.resolve().then(fn).finally(() => { netguard.guardedMediaGet = _realGuardedGet; });
}
test('3.5 direct 相对重定向 + .part 校验原子落位', async () => withFakeTransport(async () => {
  const srv = http.createServer((req, res) => {
    if (req.url === '/start') { res.writeHead(302, { location: '/file.bin' }); return res.end(); }
    res.writeHead(200, { 'content-length': 5 }); res.end('hello');
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const d = tmp('direct'); const dest = path.join(d, 'sub', 'file.bin');
    const q = mkQueue();
    const it = { id: 'x', url: 'https://example.com/x', status: 'downloading', _runSeq: 1, _files: [], progress: 0 };
    await new Promise((resolve, reject) => {
      q._downloadDirectStream(`http://127.0.0.1:${srv.address().port}/start`, dest, {}, it, 1, { onOk: resolve, onErr: reject });
    });
    assert.strictEqual(fs.readFileSync(dest, 'utf8'), 'hello');
    assert.ok(!fs.existsSync(dest + '.part'));
  } finally { srv.close(); }
}));
test('3.5 direct 长度不符隔离半截文件不落位', async () => withFakeTransport(async () => {
  const srv = http.createServer((req, res) => {
    res.writeHead(200, { 'content-length': 100 }); res.write('short'); setTimeout(() => res.socket.destroy(), 50);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const d = tmp('direct2'); const dest = path.join(d, 'file.bin');
    const q = mkQueue();
    const it = { id: 'x', url: 'https://example.com/x', status: 'downloading', _runSeq: 1, _files: [], progress: 0 };
    const err = await new Promise(resolve => {
      q._downloadDirectStream(`http://127.0.0.1:${srv.address().port}/f`, dest, {}, it, 1, { onOk: () => resolve(null), onErr: resolve });
    });
    assert.ok(err, '应报错');
    assert.ok(!fs.existsSync(dest), '半截不得占最终路径');
    assert.ok(fs.readdirSync(d).some(n => n.includes('.incomplete')), '半截隔离显形');
  } finally { srv.close(); }
}));

// ---------- 断点续传（2026-12-18） ----------
test('断点续传 direct：半截失败隔离残件，同链重试 Range 206 续全落位', async () => withFakeTransport(async () => {
  const FULL = 'A'.repeat(40) + 'B'.repeat(60);   // 100 字节
  const srv = http.createServer((req, res) => {
    const rg = req.headers.range || '';
    if (!rg) {   // 第一轮：送 5 字节就断流
      res.writeHead(200, { 'content-length': 100 }); res.write(FULL.slice(0, 5)); setTimeout(() => res.socket.destroy(), 30);
      return;
    }
    const m = /^bytes=(\d+)-$/.exec(rg);
    if (m && Number(m[1]) === 5) {
      res.writeHead(206, { 'content-range': 'bytes 5-99/100', 'content-length': 95 });
      res.end(FULL.slice(5));
    } else { res.writeHead(416, { 'content-range': 'bytes */100' }); res.end(); }
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const d = tmp('direct3'); const dest = path.join(d, 'file.bin');
    const q = mkQueue();
    const startUrl = `http://127.0.0.1:${srv.address().port}/file.bin`;
    const mkIt = seq => ({ id: 'x', url: 'https://example.com/x', status: 'downloading', _runSeq: seq, _files: [], progress: 0 });
    const err = await new Promise(resolve => {
      q._downloadDirectStream(startUrl, dest, {}, mkIt(1), 1, { onOk: () => resolve(null), onErr: resolve });
    });
    assert.ok(err, '第一轮应断流失败');
    const inc = fs.readdirSync(d).filter(n => n.includes('.incomplete-') && !n.endsWith('.meta'));
    assert.strictEqual(inc.length, 1, '残件隔离');
    assert.ok(fs.existsSync(path.join(d, inc[0] + '.meta')), '记账 sidecar 随行');
    const p = await new Promise((resolve, reject) => {
      q._downloadDirectStream(startUrl, dest, {}, mkIt(2), 2, { onOk: () => resolve(dest), onErr: reject });
    });
    assert.strictEqual(fs.readFileSync(p, 'utf8'), FULL, '续传拼回完整内容');
    assert.strictEqual(fs.readdirSync(d).filter(n => n.includes('.incomplete')).length, 0, '落位后残件与记账清空');
  } finally { srv.close(); }
}));
test('断点续传 direct：换链不续传（旧残件不误接），成功后清场', async () => withFakeTransport(async () => {
  const FULL = 'X'.repeat(50);
  const srv = http.createServer((req, res) => {
    if (req.headers.range) { res.writeHead(416); res.end(); return; }   // 换链不得发 Range
    res.writeHead(200, { 'content-length': 50 }); res.end(FULL);
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const d = tmp('direct4'); const dest = path.join(d, 'file.bin');
    fs.writeFileSync(dest + '.incomplete-123', 'AAAAA');   // 旧链残件
    fs.writeFileSync(dest + '.incomplete-123.meta', JSON.stringify({ url: 'https://old.example/f', total: 50 }));
    const q = mkQueue();
    const it = { id: 'x', url: 'https://example.com/x', status: 'downloading', _runSeq: 1, _files: [], progress: 0 };
    const p = await new Promise((resolve, reject) => {
      q._downloadDirectStream(`http://127.0.0.1:${srv.address().port}/f`, dest, {}, it, 1, { onOk: () => resolve(dest), onErr: reject });
    });
    assert.strictEqual(fs.readFileSync(p, 'utf8'), FULL, '全新下载完整');
    assert.strictEqual(fs.readdirSync(d).filter(n => n.includes('.incomplete')).length, 0, '旧残件与记账清场');
  } finally { srv.close(); }
}));
test('断点续传 direct：同链但源忽略 Range 回 200，残件作废全新下载', async () => withFakeTransport(async () => {
  const FULL = 'Y'.repeat(60);
  let sawRange = false;
  const srv = http.createServer((req, res) => {
    if (req.headers.range) sawRange = true;
    res.writeHead(200, { 'content-length': 60 }); res.end(FULL);   // 无视 Range
  });
  await new Promise(r => srv.listen(0, '127.0.0.1', r));
  try {
    const d = tmp('direct5'); const dest = path.join(d, 'file.bin');
    fs.writeFileSync(dest + '.incomplete-9', 'YYYYY');
    fs.writeFileSync(dest + '.incomplete-9.meta', JSON.stringify({ url: `http://127.0.0.1:${srv.address().port}/f`, total: 60 }));
    const q = mkQueue();
    const it = { id: 'x', url: 'https://example.com/x', status: 'downloading', _runSeq: 1, _files: [], progress: 0 };
    const p = await new Promise((resolve, reject) => {
      q._downloadDirectStream(`http://127.0.0.1:${srv.address().port}/f`, dest, {}, it, 1, { onOk: () => resolve(dest), onErr: reject });
    });
    assert.ok(sawRange, '带 Range 发起');
    assert.strictEqual(fs.readFileSync(p, 'utf8'), FULL, '残件作废后全新下载完整');
    assert.strictEqual(fs.readdirSync(d).filter(n => n.includes('.incomplete')).length, 0, '作废残件清空');
  } finally { srv.close(); }
}));

// ---------- 1.8 jsonfile/store 持久化 ----------
const jsonfile = require('../app/lib/jsonfile.js');
test('1.8 readJson ENOENT 不隔离、损坏从 .bak 恢复、权限错误不隔离', () => {
  const d = tmp('json'); const f = path.join(d, 'a.json');
  assert.deepStrictEqual(jsonfile.readJson(f, { x: 1 }), { x: 1 });
  jsonfile.atomicWrite(f, JSON.stringify({ v: 1 }));
  jsonfile.atomicWrite(f, JSON.stringify({ v: 2 }));
  assert.ok(fs.existsSync(f + '.bak'), '保留上一代备份');
  fs.writeFileSync(f, '{corrupt');
  const r = jsonfile.readJsonEx(f, { v: 0 });
  assert.strictEqual(r.value.v, 1, '从上一代恢复');
  assert.strictEqual(r.recovered, true);
  assert.ok(r.error);
  // 目录冒充文件 → EISDIR 类错误不隔离（不 rename）
  const dirAsFile = path.join(d, 'dir.json'); fs.mkdirSync(dirAsFile);
  const r2 = jsonfile.readJsonEx(dirAsFile, { v: 9 });
  assert.strictEqual(r2.value.v, 9);
  assert.ok(fs.statSync(dirAsFile).isDirectory(), '权限/IO 错误不得隔离原文件');
});
test('1.8 store.save/flushNow 返回结果显形', () => {
  const store = require('../app/lib/store.js');
  const d = tmp('store');
  store.configure({ userData: d });
  store.save([{ id: '1', url: 'https://example.com/x', status: 'done' }]);
  const r = store.flushNow();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(store.load().length, 1);
});

// ---------- 1.4/1.6/3.5 subs ----------
const subs = require('../app/lib/subs.js');
test('1.4 订阅 ID 同毫秒批量唯一', () => {
  const d = tmp('subs');
  subs.configure({ binDir: d, cookiePath: path.join(d, 'c.txt'), file: path.join(d, 'subs.json') });
  const ids = new Set();
  for (let i = 0; i < 100; i++) {
    const r = subs.add(`https://example.com/u${i}/feed`);
    assert.ok(r.ok, JSON.stringify(r));
    ids.add(r.sub.id);
  }
  assert.strictEqual(ids.size, 100);
});
test('1.4 restoreIncrement 合并而非覆盖（known/goneEvents 并集）', () => {
  const d = tmp('subs2');
  subs.configure({ binDir: d, cookiePath: path.join(d, 'c.txt'), file: path.join(d, 'subs.json') });
  const a = subs.add('https://example.com/a/feed').sub;
  subs.restoreIncrement(a.id, { known: ['k1', 'k2'], goneEvents: [{ id: 'g1', at: 100, rounds: 3 }], checked: 5 });
  const r = subs.restoreIncrement(a.id, { known: ['k2', 'k3'], goneEvents: [{ id: 'g2', at: 200, rounds: 3 }], checked: 3 });
  assert.strictEqual(r.ok, true);
  const s = subs.get(a.id);
  assert.deepStrictEqual([...s.known].sort(), ['k1', 'k2', 'k3']);
  assert.strictEqual(s.goneEvents.length, 2);
  assert.strictEqual(s.checked, 5, 'checked 取大不回退');
});
test('1.6 删帖确认需 ≥3 轮且跨度 ≥2h（手动连查不能快速确认）', () => {
  const NOW = 1700000000000;
  const mk = gs => ({ kind: 'bilibili', known: ['a', 'b', 'c'], lastSeen: ['a', 'b', 'c'], goneSeen: gs, intervalMin: 10 });
  let r = subs.judgeGone(mk({}), [{ id: 'b' }, { id: 'c' }], NOW);
  r = subs.judgeGone(mk(r.gs), [{ id: 'b' }, { id: 'c' }], NOW + 60 * 1000);
  r = subs.judgeGone(mk(r.gs), [{ id: 'b' }, { id: 'c' }], NOW + 120 * 1000);
  assert.strictEqual(r.gone.length, 0, '3 轮但跨度 2 分钟不得确认');
  assert.ok(r.suspected.a.firstMissingAt === NOW);
  r = subs.judgeGone(mk(r.gs), [{ id: 'b' }, { id: 'c' }], NOW + 2 * H);
  assert.deepStrictEqual(r.gone, ['a']);
});
test('1.6 60 分钟间隔观察不过期、能走到确认', () => {
  const NOW = 1700000000000;
  const mk = gs => ({ kind: 'bilibili', known: ['a', 'b', 'c'], lastSeen: ['a', 'b', 'c'], goneSeen: gs, intervalMin: 60 });
  let gs = {};
  let r;
  for (const t of [0, 60, 120]) { r = subs.judgeGone(mk(gs), [{ id: 'b' }, { id: 'c' }], NOW + t * 60 * 1000); gs = r.gs; }
  assert.deepStrictEqual(r.gone, ['a'], '0/60/120 分钟三轮跨度 2h 应确认');
});
test('1.6 复活产出 revived 供账本撤销事件', () => {
  const NOW = 1700000000000;
  const sub = { kind: 'bilibili', known: ['a', 'b'], lastSeen: ['a', 'b'], goneSeen: {}, goneEvents: [{ id: 'a', at: NOW - H, rounds: 3 }] };
  const r = subs.judgeGone(sub, [{ id: 'a' }, { id: 'b' }], NOW);
  assert.deepStrictEqual(r.revived, ['a']);
});
test('3.5 known 不 500 截断', async () => {
  const d = tmp('subs3');
  subs.configure({ binDir: d, cookiePath: path.join(d, 'c.txt'), file: path.join(d, 'subs.json') });
  const a = subs.addWeread({ mpId: 'mp1', url: 'https://mp.weixin.qq.com/s/x' }).sub;
  const s = subs.get(a.id);
  s.checked = 1; s.known = Array.from({ length: 600 }, (_, i) => 'k' + i);
  subs.setWereadFetcher(async () => [{ id: 'new1', type: 'feed' }]);
  const r = await subs.checkSub(s, () => true);
  assert.ok(r.ok, JSON.stringify(r));
  assert.strictEqual(s.known.length, 600, '入队不记 known');
  subs.markKnown(s.id, ['new1']);
  assert.strictEqual(s.known.length, 601, '下载成功回写 known 且不截断');
  subs.setWereadFetcher(null);
});
test('1.5 观察档后端：记录发现数/到期自动清/批准清零', () => {
  const d = tmp('subs4');
  subs.configure({ binDir: d, cookiePath: path.join(d, 'c.txt'), file: path.join(d, 'subs.json') });
  const a = subs.add('https://example.com/o/feed').sub;
  const NOW = Date.now();
  subs.setObserve(a.id, { until: NOW + 1000, now: NOW });
  subs.recordObserveFresh(a.id, 3, NOW);
  assert.strictEqual(subs.get(a.id).observeFreshCount, 3);
  const cleared = subs.expireObserve(NOW + 2000);
  assert.deepStrictEqual(cleared, [a.id]);
  assert.strictEqual(subs.get(a.id).observe, false);
  subs.setObserve(a.id, { until: NOW + H, now: NOW });
  assert.strictEqual(subs.approveObserve(a.id).ok, true);
  assert.strictEqual(subs.get(a.id).observe, false);
});

// ---------- 1.5/3.3 strategy ----------
const strategy = require('../app/lib/strategy.js');
function freshStrategy(tag, extra = {}) {
  const d = tmp(tag); const f = path.join(d, 'site-state.json');
  strategy.configure({ stateFile: f, ...extra });
  return { d, f };
}
function tripDayCool(url) { for (let i = 0; i < 9; i++) strategy.reportFailure(url, false); }
test('1.5 clearDayCool 接受 host key（UI 真实参数）+ remain 含 dayCool', () => {
  freshStrategy('st1');
  const url = 'https://www.bilibili.com/x';
  tripDayCool(url);
  assert.strictEqual(strategy.isDayCooled(url), true);
  assert.ok(strategy.breakerRemainMs(url) > 0);
  assert.strictEqual(strategy.clearDayCool('bilibili.com'), true, 'host key 直查');
  assert.strictEqual(strategy.isDayCooled(url), false);
});
test('1.5 全日冷却到期后可再次触发', () => {
  freshStrategy('st2');
  const url = 'https://www.bilibili.com/x';
  tripDayCool(url);
  strategy.snapshot().learned['bilibili.com'].dayCoolUntil = Date.now() - 1000; // 模拟次日到期
  for (let i = 0; i < 3; i++) strategy.reportFailure(url, false);
  assert.strictEqual(strategy.isDayCooled(url), true, '旧 dayCoolUntil 非零不得阻断再触发');
});
test('1.5 检查失败喂策略：429/403 喂、auth 豁免；approveRecovery 事务', () => {
  freshStrategy('st3');
  const url = 'https://www.bilibili.com/x';
  assert.strictEqual(strategy.reportCheckFailure(url, 'auth').fed, false);
  assert.strictEqual(strategy.reportCheckFailure(url, 'rateLimit').fed, true);
  tripDayCool(url);
  const noForce = strategy.approveRecovery('bilibili.com', {});
  assert.strictEqual(noForce.ok, false); assert.ok(noForce.remainMs > 0);
  const forced = strategy.approveRecovery('bilibili.com', { force: true });
  assert.strictEqual(forced.ok, true);
  assert.strictEqual(strategy.isDayCooled(url), false);
  assert.ok(strategy.getAudit(5).some(e => e.action === 'approveRecovery'));
});
test('3.3 rules 安全地板：backoff 0 / cooldown 0 拒绝', () => {
  freshStrategy('st4');
  assert.strictEqual(strategy.applyRemoteRules([{ host: 'bilibili.com', sleep: 3, backoffLevels: [0, 0] }], { persist: false }).applied, 0);
  assert.strictEqual(strategy.applyRemoteRules([{ host: 'bilibili.com', sleep: 3, breakerCooldownMs: 0 }], { persist: false }).applied, 0);
});
test('3.3 rules 签名缓存持久化/恢复/过期/版本单调', () => {
  const kp = crypto.generateKeyPairSync('ed25519');
  const pubDerHex = kp.publicKey.export({ format: 'der', type: 'spki' }).toString('hex');
  const sign = obj => crypto.sign(null, Buffer.from(JSON.stringify({ version: obj.version, rules: obj.rules, issuedAt: obj.issuedAt != null ? obj.issuedAt : null, expiresAt: obj.expiresAt != null ? obj.expiresAt : null })), kp.privateKey).toString('base64');   // v2 签名对象含有效期（bug hunt P3）
  const { f } = freshStrategy('st5', { rulesPubkeyDerHex: pubDerHex });
  const rules = [{ host: 'bilibili.com', sleep: 7 }];
  const meta = { version: '2026-12-10', issuedAt: Date.now(), expiresAt: Date.now() + H };
  meta.sig = sign({ version: meta.version, rules, issuedAt: meta.issuedAt, expiresAt: meta.expiresAt });
  assert.strictEqual(strategy.applyRemoteRules(rules, meta).applied, 1);
  const persisted = JSON.parse(fs.readFileSync(path.join(path.dirname(f), 'remote-rules.json'), 'utf8'));
  assert.strictEqual(persisted.sig, meta.sig, '原始签名对象落盘');
  strategy.applyRemoteRules([{ host: 'bilibili.com', sleep: 3 }], { persist: false });
  strategy.configure({ stateFile: f, rulesPubkeyDerHex: pubDerHex });
  assert.strictEqual(strategy.forUrl('https://bilibili.com').sleep, 7, '重启验签恢复');
  const old = { version: '2026-12-01', issuedAt: Date.now(), expiresAt: Date.now() + H };
  old.sig = sign({ version: old.version, rules: [{ host: 'bilibili.com', sleep: 9 }], issuedAt: old.issuedAt, expiresAt: old.expiresAt });
  assert.strictEqual(strategy.applyRemoteRules([{ host: 'bilibili.com', sleep: 9 }], old).applied, 0, '旧版本拒绝');
  // 过期缓存不恢复
  const exp = { version: '2026-12-11', rules: [{ host: 'bilibili.com', sleep: 11 }], issuedAt: Date.now() - 2 * H, expiresAt: Date.now() - H };
  exp.sig = sign(exp);
  fs.writeFileSync(path.join(path.dirname(f), 'remote-rules.json'), JSON.stringify(exp));
  strategy.applyRemoteRules([{ host: 'bilibili.com', sleep: 3 }], { persist: false });
  strategy.configure({ stateFile: f, rulesPubkeyDerHex: pubDerHex });
  assert.strictEqual(strategy.forUrl('https://bilibili.com').sleep, 3, '过期规则不应用');
});

// ---------- 1.7/1.4/4.3 source ----------
const source = require('../app/lib/source.js');
test('1.7 expected 未知不反推 + 目录展开 + 复核缺失/截断 + sha256 可选', () => {
  const d = tmp('src1');
  source.configure({ file: path.join(d, 'idx.json'), manifestFile: path.join(d, 'mf.json'), outDir: d });
  const dir = path.join(d, 'album'); fs.mkdirSync(path.join(dir, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(dir, '1.jpg'), 'aa'); fs.writeFileSync(path.join(dir, 'sub', '2.jpg'), 'bbb');
  const m = source.recordArchive([dir], { url: 'https://x.com/p/1?utm_source=a&token=secret' });
  assert.strictEqual(m.expectedKnown, false);
  assert.strictEqual(m.expectedFiles, null, '未知不得用产出数反推');
  assert.strictEqual(m.files.length, 2, '目录展开为文件清单');
  assert.ok(!m.archiveId.includes('utm_source') && !m.archiveId.includes('secret'), 'archiveId 剥跟踪/敏感参数');
  const v1 = source.verifyArchive(m.archiveId, { sha256: true });
  assert.strictEqual(v1.actualFiles, 2);
  assert.ok(v1.files.every(f => /^[0-9a-f]{64}$/.test(f.sha256)));
  fs.unlinkSync(path.join(dir, '1.jpg'));
  fs.writeFileSync(path.join(dir, 'sub', '2.jpg'), 'b');
  const v2 = source.verifyArchive(m.archiveId);
  assert.strictEqual(v2.actualFiles, 1);
  assert.strictEqual(v2.missingFiles, 1);
  assert.strictEqual(v2.files.find(f => f.rp.endsWith('2.jpg')).sizeChanged, true);
});
test('1.7 archiveId 显式 contentId 防 range 合并；同规范 URL 合流', () => {
  const d = tmp('src2');
  source.configure({ file: path.join(d, 'idx.json'), manifestFile: path.join(d, 'mf.json'), outDir: d });
  const f = path.join(d, 'a.jpg'); fs.writeFileSync(f, 'x');
  source.recordArchive([f], { url: 'https://x.com/user?range=1-3', contentId: 'x:111' });
  source.recordArchive([f], { url: 'https://x.com/user?range=1-3', contentId: 'x:222' });
  assert.strictEqual(source.archiveCount(), 2);
  assert.ok(source.archiveGet('https://x.com/p/9?utm_medium=z') === null);
  source.recordArchive([f], { url: 'https://x.com/p/9?utm_medium=z' });
  assert.ok(source.archiveGet('https://x.com/p/9'), '规范化后可查');
});
test('1.4 source 重映射 outDir + 淘汰显形 stats + 防抖 flush', () => {
  const d = tmp('src3'); const oldOut = path.join(d, 'old'), newOut = path.join(d, 'new');
  fs.mkdirSync(oldOut); fs.mkdirSync(newOut);
  source.configure({ file: path.join(d, 'idx.json'), manifestFile: path.join(d, 'mf.json'), outDir: oldOut });
  const f = path.join(oldOut, 'a.jpg'); fs.writeFileSync(f, 'x');
  source.record([f], { url: 'https://x.com/p/1', via: 'task' });
  source.recordArchive([f], { url: 'https://x.com/p/1', expectedFiles: 1 });
  const r = source.remapOutDir(oldOut, newOut);
  assert.ok(r.indexRemapped >= 1);
  assert.ok(source.get(path.join(newOut, 'a.jpg')), '换 outDir 后索引可查');
  assert.strictEqual(typeof source.stats().evictedArchives, 'number');
  const fr = source.flush();
  assert.strictEqual(fr.ok, true);
  assert.ok(fs.existsSync(path.join(d, 'idx.json')));
});
test('1.8 source save 返回结果', () => {
  const d = tmp('src4');
  source.configure({ file: path.join(d, 'idx.json'), manifestFile: path.join(d, 'mf.json'), outDir: d });
  assert.strictEqual(source.save().ok, true);
  assert.strictEqual(source.saveManifests().ok, true);
});

// ---------- 3.2 backup 硬化 ----------
const backup = require('../app/lib/backup.js');
test('3.2 导入硬化：sourceIndex 白名单/敏感 query 剥离/rp 穿越拒绝/aiUrl 校验', async () => {
  const bundle = {
    app: 'Keepsake', bundleVersion: 2,
    settings: { aiUrl: 'http://evil.example.com/v1', outDir: '/tmp/x' },
    subs: [{ url: 'https://example.com/f.xml', name: 'F', observe: true, latestN: 5, maxBackfill: 20, autoSubs: true }],
    sourceIndex: { '/old/a.jpg': { url: 'https://x.com/p/1?token=abc&utm_source=z', via: 'task', title: 'T', evil: 'x', snap: { text: 'hi', evil2: 1 } } },
    sourceManifest: {
      good: { url: 'https://x.com/p/1', via: 'task', files: [{ rp: 'a.jpg', size: 1, verifiedAt: 1 }, { rp: '../escape.jpg', size: 1 }, { rp: '/abs.jpg', size: 1 }] },
    },
  };
  let extraSeen = null;
  const out = await backup.apply(bundle, {
    settingsSetter: () => {}, subsUrls: [],
    subsAdd: (url, name, extra) => { extraSeen = extra; return { ok: true }; },
  });
  assert.ok(out.errors.some(e => e.includes('aiUrl')), 'http 非 localhost aiUrl 拒绝显形');
  assert.strictEqual(extraSeen.observe, true);
  assert.strictEqual(extraSeen.latestN, 5);
  assert.strictEqual(extraSeen.maxBackfill, 20);
  const rec = Object.values(out.sourceIndex)[0];
  assert.ok(!rec.url.includes('token') && !rec.url.includes('utm_'));
  assert.strictEqual(rec.evil, undefined);
  assert.deepStrictEqual(out.sourceManifest.good.files.map(f => f.rp), ['a.jpg']);
});
test('3.2 已有订阅导入合并回调 + parseBundle 大小上限 + collect 读失败显形', async () => {
  let merged = null;
  const out = await backup.apply(
    { app: 'Keepsake', bundleVersion: 2, settings: {}, subs: [{ url: 'https://example.com/f.xml', known: ['k1'] }] },
    { settingsSetter: () => {}, subsUrls: ['https://example.com/f.xml'], subsAdd: () => ({ ok: true }), subsMerge: (url, inc) => { merged = inc; return { ok: true }; } });
  assert.strictEqual(out.subsMerged, 1);
  assert.deepStrictEqual(merged.known, ['k1']);
  assert.strictEqual(backup.parseBundle('x'.repeat(1024), { maxBytes: 100 }).ok, false);
  assert.strictEqual(backup.parseBundle('{"app":"Keepsake"}').ok, true);
  const d = tmp('bk');
  fs.writeFileSync(path.join(d, 'settings.json'), '{}');
  fs.writeFileSync(path.join(d, 'subs.json'), '{corrupt');
  const c = backup.collect({ settingsFile: path.join(d, 'settings.json'), subsFile: path.join(d, 'subs.json') });
  assert.strictEqual(c.ok, false, 'subs 损坏不得静默导空');
});

(async () => {
  await chain;
  console.log(`\n=== core reliability: ${passed} PASS / ${failed} FAIL ===`);
})();
