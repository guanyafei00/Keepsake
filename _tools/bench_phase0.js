#!/usr/bin/env node
'use strict';
// Phase 0b 性能基准（审计 5.1：动工前立基准，改前/改后同机同 fixture 5 次中位数）。
// 四路径（audit §5 提示词 A-D）：
//   A. 1000 任务批量入队 + tick 调度（stopNew 隔离 spawn，纯调度开销）
//   B. 10k 文件媒体库稳态刷新（library.scan 热缓存）
//   C. 1000 篇文稿增量索引 + 搜索（textindex）
//   D. 500 订阅一轮检查（mock 拉取）主进程耗时 + 落盘次数 + event-loop p99
// 输出 docs/bench-baseline.json（含环境指纹）。确定性：同机同 fixture 复跑可对比。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { monitorEventLoopDelay, performance } = require('perf_hooks');

const ROOT = path.join(__dirname, '..');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-bench0-'));
const ROUNDS = 5;
const med = a => { const s = [...a].sort((x, y) => x - y); return s[Math.floor(s.length / 2)]; };

// event-loop 延迟采样（主进程阻塞口径的代理指标）
const eld = monitorEventLoopDelay({ resolution: 10 });
eld.enable();
const eldSnapshot = () => { const r = { p99ms: Number(eld.percentile(99) / 1e6.toFixed ? (eld.percentile(99) / 1e6) : (eld.percentile(99) / 1e6)) }; eld.reset(); return r; };

async function benchA() {   // 队列：批量入队 + tick
  const q = require('../app/lib/queue');
  const tmp = path.join(TMP, 'A');
  q.configure({ cookiePath: path.join(tmp, 'c.txt'), outDir: path.join(tmp, 'out'), maxConcurrent: 1, minFreeMB: 0, enginesDir: tmp, binDir: tmp });
  const enqueue = [], tick = [], eld = [];
  for (let r = 0; r < ROUNDS; r++) {
    const queue = new q.DownloadQueue(() => {});
    queue.stopNew = true;   // 隔离真 spawn：纯调度
    const urls = Array.from({ length: 1000 }, (_, i) => 'https://bench.example.com/round' + r + '/v' + i);
    let t0 = performance.now();
    for (const u of urls) queue.add(u, { engine: 'gallery-dl', title: 'v' });
    enqueue.push(performance.now() - t0);
    t0 = performance.now();
    queue.tick();
    tick.push(performance.now() - t0);
    eld.push(eldSnapshot().p99ms);
  }
  return { name: 'A_enqueue1000_ms', median: med(enqueue), name2: 'A_tick_ms', median2: med(tick), eldP99ms: med(eld), runs: { enqueue, tick } };
}

async function benchB() {   // 媒体库：10k 文件稳态刷新
  const lib = require('../app/lib/library');
  const root = path.join(TMP, 'B-lib');
  console.log('  [B] 构建 10k 文件 fixture（一次性）…');
  for (let up = 0; up < 100; up++) {
    const dir = path.join(root, 'bilibili', 'up' + up);
    fs.mkdirSync(dir, { recursive: true });
    for (let v = 0; v < 100; v++) fs.writeFileSync(path.join(dir, '视频标题示例 ' + v + ' [BV1bench' + up + 'x' + v + '].mp4'), 'x');
  }
  lib.configure({ outDir: root, sourceGet: null });
  const hot = [], eld = [];
  await lib.scan();   // 冷启动（建索引）
  for (let r = 0; r < ROUNDS; r++) {
    const t0 = performance.now();
    const res = await lib.scan();
    hot.push(performance.now() - t0);
    eld.push(eldSnapshot().p99ms);
    if (!res.complete) throw new Error('B fixture 扫描不完整: ' + JSON.stringify(res));
    if (res.totalFiles !== 10000) throw new Error('B fixture 应 10k 文件，得 ' + res.totalFiles);
  }
  return { name: 'B_scan10k_hot_ms', median: med(hot), eldP99ms: med(eld), runs: { hot } };
}

async function benchC() {   // 文稿：1000 篇增量索引 + 搜索
  const ti = require('../app/lib/textindex');
  const dir = path.join(TMP, 'C-ti');
  fs.mkdirSync(dir, { recursive: true });
  const docs = [];
  for (let i = 0; i < 1000; i++) {
    const f = path.join(dir, 'doc' + i + '.txt');
    fs.writeFileSync(f, '第' + i + '篇文稿。' + '正文内容示例词条 alpha beta gamma 检索测试 '.repeat(20) + '独特词' + i + '。');
    docs.push({ path: f, title: '文稿' + i });
  }
  ti.configure({ file: path.join(dir, 'text-index.json') });
  const idx = [], search = [], eld = [];
  ti.reindex([]);   // 清基态
  for (let r = 0; r < ROUNDS; r++) {
    for (const d of docs) {   // 增量索引口径：每轮内容变更（mtime 推移）模拟新/改文稿
      const t = new Date(Date.now() + (r + 1) * 60000);
      fs.utimesSync(d.path, t, t);
    }
    let t0 = performance.now();
    const res = ti.reindex(docs);
    idx.push(performance.now() - t0);
    if (res.indexed !== 1000) throw new Error('C 应索引 1000，得 ' + res.indexed);
    t0 = performance.now();
    const hits = ti.search('检索测试');
    search.push(performance.now() - t0);
    if (!hits.length) throw new Error('C 搜索零命中');
    eld.push(eldSnapshot().p99ms);
  }
  return { name: 'C_reindex1000_ms', median: med(idx), name2: 'C_search_ms', median2: med(search), eldP99ms: med(eld), runs: { idx, search } };
}

async function benchD() {   // 订阅：500 订阅一轮检查（mock 拉取）
  const subs = require('../app/lib/subs');
  const jsonfile = require('../app/lib/jsonfile');
  const d = path.join(TMP, 'D-subs');
  fs.mkdirSync(d, { recursive: true });
  const file = path.join(d, 'subs.json');
  subs.configure({ binDir: d, cookiePath: path.join(d, 'c.txt'), file, enginesDir: d });
  const ids = [];
  subs.beginBatch();
  for (let i = 0; i < 500; i++) {
    const r = subs.addWeread({ mpId: 'bench' + i, name: '号' + i });   // weread 型：mock 拉取，零网络
    if (!r.ok) throw new Error('D addWeread 失败: ' + r.reason);
    ids.push(r.sub.id);
  }
  subs.endBatch();
  subs.setWereadFetcher(async () => []);   // mock：零网络，量纯调度+落盘开销
  // 落盘计数：jsonfile 共享实例，包一层
  let saves = 0;
  const origWrite = jsonfile.atomicWrite;
  jsonfile.atomicWrite = (...a) => { saves++; return origWrite(...a); };
  try {
    const wall = [], eld = [], saveCounts = [];
    for (let r = 0; r < ROUNDS; r++) {
      saves = 0;
      const t0 = performance.now();
      subs.beginBatch();
      for (const id of ids) {
        const sub = subs.get(id);
        sub.checked = 0;   // 保证 due
        try { await subs.checkSub(sub, () => true); } catch (e) { throw new Error('D checkSub 失败: ' + e.message); }
      }
      subs.endBatch();
      wall.push(performance.now() - t0);
      saveCounts.push(saves);
      eld.push(eldSnapshot().p99ms);
    }
    return { name: 'D_subs500round_ms', median: med(wall), savesPerRound: saveCounts[0], eldP99ms: med(eld), runs: { wall, saves: saveCounts } };
  } finally { jsonfile.atomicWrite = origWrite; }
}

(async () => {
  const t0 = performance.now();
  const out = { generatedAt: new Date().toISOString(), node: process.version, platform: process.platform, rounds: ROUNDS, note: 'Phase 0b 基线（audit §5 A-D）；median=5 次中位数；A 隔离 spawn（stopNew）；D mock 拉取（纯调度+落盘）' };
  for (const [k, fn] of [['A', benchA], ['B', benchB], ['C', benchC], ['D', benchD]]) {
    process.stdout.write('== ' + k + ' ==\n');
    out[k] = await fn();
    console.log('  ', JSON.stringify(out[k].name ? { [out[k].name]: out[k].median, ...(out[k].name2 ? { [out[k].name2]: out[k].median2 } : {}), eldP99ms: out[k].eldP99ms } : {}));
  }
  out.totalMs = Math.round(performance.now() - t0);
  const dst = path.join(ROOT, 'docs', 'bench-baseline.json');
  fs.writeFileSync(dst, JSON.stringify(out, null, 2));
  console.log('----\nbaseline →', dst, '| total', Math.round(out.totalMs / 1000) + 's');
  eld.disable();
})().catch(e => { console.error('BENCH FAIL:', e.message); eld.disable(); process.exit(1); });
