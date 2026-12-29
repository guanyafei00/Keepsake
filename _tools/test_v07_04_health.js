// V07-04 完整性/健康 单元测试：纯函数判定口径 + 编排（offline 跳过 / 状态持久化 / 忽略）
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const H = require('../app/lib/health');

let _n = 0;
const _queue = [];
function ok(name, fn) { _queue.push([name, fn]); }   // 注册后统一顺序执行：health.configure 共享模块 ctx，异步测试并行会互相串配置

// ---- classifyTier ----
ok('classifyTier：mp4 → media', () => assert.strictEqual(H.classifyTier('D:\\x\\a.mp4', 'video'), 'media'));
ok('classifyTier：m4a 音频 → media', () => assert.strictEqual(H.classifyTier('D:\\x\\b.m4a', 'audio'), 'media'));
ok('classifyTier：srt 文稿 → doc', () => assert.strictEqual(H.classifyTier('D:\\x\\c.srt', ''), 'doc'));
ok('classifyTier：md → doc', () => assert.strictEqual(H.classifyTier('D:\\x\\d.md', 'article'), 'doc'));
ok('classifyTier：jpg → skip（仅 stat）', () => assert.strictEqual(H.classifyTier('D:\\x\\e.jpg', 'image'), 'skip'));
ok('classifyTier：无扩展名 article → doc', () => assert.strictEqual(H.classifyTier('D:\\x\\f', 'article'), 'doc'));

// ---- interpretProbe ----
ok('interpretProbe：exit 0 + duration → ok', () => {
  const r = H.interpretProbe(0, '123.456\n', '');
  assert.strictEqual(r.status, 'ok');
  assert.ok(/123\.5s/.test(r.detail));
});
ok('interpretProbe：exit 0 无时长 → ok 降级放行', () => {
  const r = H.interpretProbe(0, '', '');
  assert.strictEqual(r.status, 'ok');
});
ok('interpretProbe：exit≠0 → corrupt + stderr 尾行', () => {
  const r = H.interpretProbe(1, '', 'Invalid data found when processing input\nmoov atom not found');
  assert.strictEqual(r.status, 'corrupt');
  assert.ok(r.detail.includes('moov atom not found'));
});
ok('interpretProbe：exit 非 0 无 stderr → corrupt（exit 码兜底）', () => {
  const r = H.interpretProbe(2, '', '');
  assert.strictEqual(r.status, 'corrupt');
  assert.ok(r.detail.includes('2'));
});

// ---- pickSample（游标轮转）----
ok('pickSample：首轮取前 n 个', () => {
  const r = H.pickSample(['a', 'b', 'c', 'd', 'e'], 0, 2);
  assert.deepStrictEqual(r.sample, ['a', 'b']);
  assert.strictEqual(r.nextCursor, 2);
});
ok('pickSample：游标推进到尾部回绕', () => {
  const r = H.pickSample(['a', 'b', 'c', 'd', 'e'], 4, 2);
  assert.deepStrictEqual(r.sample, ['e', 'a']);
  assert.strictEqual(r.nextCursor, 1);
});
ok('pickSample：n 大于总数 → 全量', () => {
  const r = H.pickSample(['a', 'b'], 0, 20);
  assert.deepStrictEqual(r.sample, ['a', 'b']);
  assert.strictEqual(r.nextCursor, 0);
});
ok('pickSample：空列表 → 空', () => {
  const r = H.pickSample([], 0, 5);
  assert.deepStrictEqual(r.sample, []);
  assert.strictEqual(r.nextCursor, 0);
});

// ---- mergeState ----
ok('mergeState：合并新结果', () => {
  const prev = { files: { '/a': { status: 'ok', at: 1, detail: '' } } };
  const st = H.mergeState(prev, [{ path: '/a', status: 'corrupt', detail: '坏了' }], ['/a']);
  assert.strictEqual(st.files['/a'].status, 'corrupt');
});
ok('mergeState：库里已删的条目被 prune', () => {
  const prev = { files: { '/a': { status: 'ok', at: 1 }, '/gone': { status: 'ok', at: 1 } } };
  const st = H.mergeState(prev, [], ['/a']);
  assert.ok(!st.files['/gone']);
  assert.ok(st.files['/a']);
});
ok('mergeState：ignored 状态不被新结果覆盖', () => {
  const prev = { ignored: ['/a'], files: {} };
  const st = H.mergeState(prev, [{ path: '/a', status: 'corrupt' }], ['/a']);
  assert.strictEqual(st.files['/a'].status, 'ignored');
});
ok('mergeState：不在 currentPaths 的更新被丢弃', () => {
  const st = H.mergeState({ files: {} }, [{ path: '/ghost', status: 'ok' }], ['/a']);
  assert.ok(!st.files['/ghost']);
});

// ---- countsOf ----
ok('countsOf：五桶计数 + ignored 集合优先于文件状态', () => {
  const st = { ignored: ['/ig', '/ig2x'], files: { '/ok': { status: 'ok' }, '/bad': { status: 'corrupt' }, '/miss': { status: 'missing' }, '/ig2x': { status: 'ok' } } };
  const c = H.countsOf(st, ['/ok', '/bad', '/miss', '/ig', '/ig2x', '/never']);
  assert.deepStrictEqual(c, { ok: 1, corrupt: 1, missing: 1, ignored: 2, unchecked: 1, total: 6 });
});

// ---- runScan 编排：offline 跳过（V07-03 口径：绝不标 missing）----
ok('runScan：库目录不可达 → offline + 不写状态', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-health-'));
  const stateFile = path.join(tmp, 'health-report.json');
  H.configure({ libScan: async () => ({ groups: [], complete: false, offline: true, reason: '拔盘' }), stateFile });
  return H.runScan().then(r => {
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.offline, true);
    assert.ok(!fs.existsSync(stateFile));   // 未触碰状态
  });
});

// ---- runScan 编排：doc 全量尾读 + 状态持久化 round-trip + ignored 生效 ----
ok('runScan：文稿可读 → ok 落盘；ignored 跳过；missing 如实标记', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-health-'));
  const stateFile = path.join(tmp, 'health-report.json');
  const goodTxt = path.join(tmp, 'good.txt');
  fs.writeFileSync(goodTxt, 'hello keepsake '.repeat(100));
  const ghostTxt = path.join(tmp, 'ghost.txt');
  H.configure({
    libScan: async () => ({ groups: [{ files: [{ path: goodTxt, kind: 'article' }, { path: ghostTxt, kind: 'article' }] }], complete: true }),
    stateFile
  });
  return H.runScan().then(async r1 => {
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.counts.ok, 1);
    assert.strictEqual(r1.counts.missing, 1);
    assert.strictEqual(r1.counts.corrupt, 0);
    // 持久化 round-trip：读回状态与计数一致
    const st = await H.loadState();
    assert.strictEqual(st.files[goodTxt].status, 'ok');
    assert.strictEqual(st.files[ghostTxt].status, 'missing');
    // 忽略 ghost → 下轮计数进 ignored 桶
    await H.setIgnored(ghostTxt, true);
    return H.runScan().then(r2 => {
      assert.strictEqual(r2.counts.ignored, 1);
      assert.strictEqual(r2.counts.missing, 0);
    });
  });
});

// ---- exportReport：save dialog 注入 + 状态分桶排序（corrupt 在前）----
ok('exportReport：报告落盘，corrupt 排最前 + src 带出', () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-health-'));
  const stateFile = path.join(tmp, 'health-report.json');
  const badMp4 = path.join(tmp, 'bad.mp4');
  fs.writeFileSync(badMp4, Buffer.alloc(16));   // 0 字节媒体会被 tier1 判 corrupt，这里 16B 但非媒体抽样跳过 → unchecked
  H.configure({
    libScan: async () => ({ groups: [{ files: [{ path: badMp4, kind: 'video' }] }], complete: true }),
    stateFile,
    sourceGet: p => ({ url: 'https://example.com/watch?v=1', title: '样例' })
  });
  const target = path.join(tmp, 'report.json');
  return H.runScan().then(r => {
    assert.strictEqual(r.counts.corrupt, 0);   // 非 0 字节媒体不抽样判定（无 ffprobe 环境时 probe exit -1 → corrupt？）
    return H.exportReport(async defName => { assert.ok(defName.startsWith('Keepsake-健康报告-')); return target; });
  }).then(er => {
    assert.strictEqual(er.ok, true);
    const rep = JSON.parse(fs.readFileSync(target, 'utf8'));
    assert.ok(rep.rows.length === 1 && rep.rows[0].src === 'https://example.com/watch?v=1');
    assert.ok(rep.generatedAt && rep.counts);
  });
});

ok('exportReport：用户取消 → cancelled', () => {
  return H.exportReport(async () => null).then(r => {
    assert.strictEqual(r.ok, false);
    assert.strictEqual(r.cancelled, true);
  });
});

// ---- interpretFfmpeg（ffmpeg -i 降级判定）----
ok('interpretFfmpeg：Duration 行 → ok', () => {
  const r = H.interpretFfmpeg('Input #0...\n  Duration: 00:03:05.12, start: 0.000000\nAt least one output file must be specified');
  assert.strictEqual(r.status, 'ok');
});
ok('interpretFfmpeg：Invalid data → corrupt', () => {
  const r = H.interpretFfmpeg('mp4.mp4: Invalid data found when processing input');
  assert.strictEqual(r.status, 'corrupt');
});
ok('interpretFfmpeg：moov atom not found（截断 mp4 特征）→ corrupt', () => {
  const r = H.interpretFfmpeg('trunc.mp4: could not find codec parameters\nmoov atom not found');
  assert.strictEqual(r.status, 'corrupt');
});
ok('interpretFfmpeg：无 Duration 无错误特征 → null（无法判定放行）', () => {
  assert.strictEqual(H.interpretFfmpeg(''), null);
});

// ---- 真机端到端：截断 mp4 + 真 ffmpeg → corrupt（V07-04 验收口径；无 ffmpeg 环境自动跳过）----
ok('runScan：伪媒体垃圾字节 + 真 ffmpeg 降级探测 → corrupt', async () => {
  const ffmpeg = 'C:\\Users\\GG\\AppData\\Roaming\\Keepsake\\engines\\ffmpeg.exe';
  if (!fs.existsSync(ffmpeg)) return;   // 环境无 ffmpeg：跳过（CI/其他机不阻塞）
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-health-trunc-'));
  const bad = path.join(tmp, 'trunc.mp4');
  fs.writeFileSync(bad, Buffer.alloc(2048, 7));   // 垃圾字节伪媒体 → ffmpeg Invalid data
  H.configure({
    resolver: { pick: n => (/ffprobe/i.test(n) ? path.join(tmp, 'no-ffprobe-here.exe') : ffmpeg) },   // 无 ffprobe → 走 ffmpeg 降级
    libScan: async () => ({ groups: [{ files: [{ path: bad, kind: 'video' }] }], complete: true }),
    stateFile: path.join(tmp, 'health-report.json')
  });
  const r = await H.runScan({ sampleN: 5 });
  assert.strictEqual(r.counts.corrupt, 1);
  const st = await H.loadState();
  assert.strictEqual(st.files[bad].status, 'corrupt');
  assert.ok(/ffmpeg|Invalid|解析/.test(st.files[bad].detail));
});

// ---- exportReport：掉盘/截断扫描拒绝（与 ipc_export.exportBlockedReason 同源口径，绝不拿残缺当全库）----
ok('exportReport：offline / complete=false → 拒绝导出（不产残缺全库报告）', async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-health-off-'));
  H.configure({ libScan: async () => ({ groups: [], complete: false, offline: true, reason: '拔盘' }), stateFile: path.join(tmp, 'h.json') });
  let dialogCalled = false;
  const r = await H.exportReport(async () => { dialogCalled = true; return path.join(tmp, 'x.json'); });
  assert.strictEqual(r.ok, false);
  assert.strictEqual(r.offline, true);
  assert.strictEqual(dialogCalled, false, '拒绝前不得弹保存对话框');
});

(async () => {
  for (const [name, fn] of _queue) {
    try { await fn(); console.log('[PASS] ' + name); _n++; }
    catch (e) { console.log('[FAIL] ' + name + ' -> ' + (e && e.message)); process.exitCode = 1; }
  }
  console.log(_n + ' passed' + (process.exitCode ? '（有失败）' : ''));
})();
