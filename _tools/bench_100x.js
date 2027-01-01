#!/usr/bin/env node
'use strict';
// V08-07 10 万条 / TB 容量基准（确定性、隔离临时目录；manual，不进 CI 阻断——CI 由 test_v08_perf_gate.js 跑缩放门禁）
// 口径：100,000 个媒体条目（1000 UP主目录 × 100 文件；逻辑容量按均值 10MB/条折算 ≈ 1TB）。
// 测：冷扫描 / 热扫描（3 轮中位数）/ 媒体库 UI 同口径搜索（20 查询 P95，含筛选+按 mtime 排序+前 400 截取）/ 内存 RSS。
// 输出：docs/bench-100k.json（含环境指纹与 targets 达成标记），stdout 摘要。
// 用法：node _tools/bench_100x.js [--dir <已有fixture目录>] [--keep]
const fs = require('fs');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');

const ROOT = path.join(__dirname, '..');
const FILES = 100000;
const GROUPS = 1000;
const PER_DIR = FILES / GROUPS;
const AVG_MB = 10;   // 逻辑容量均值（不落真实大文件；元数据路径与文件字节数无关）
const TARGETS = { searchP95Ms: 500, rssMB: 500 };

const argDir = (() => { const i = process.argv.indexOf('--dir'); return i > 0 ? process.argv[i + 1] : ''; })();
const KEEP = process.argv.includes('--keep');
const DIR = argDir || path.join(os.tmpdir(), 'ks-bench100k-' + Date.now());
const OUT = !argDir;

function rssMB() { return Math.round(process.memoryUsage().rss / 1048576 * 10) / 10; }
function pct(arr, p) { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p / 100 * s.length) - 1))]; }
const med = arr => pct(arr, 50);

function buildFixture(dir) {
  if (fs.existsSync(path.join(dir, '.complete'))) return 0;
  // 若目录已有半成品先清掉重来（避免残留计数错误）
  if (fs.existsSync(dir)) fs.rmSync(dir, { recursive: true, force: true });
  const t0 = performance.now();
  for (let g = 0; g < GROUPS; g++) {
    const d = path.join(dir, 'bilibili', 'up' + String(g).padStart(4, '0'));
    fs.mkdirSync(d, { recursive: true });
    for (let i = 0; i < PER_DIR; i++) {
      const name = '示例视频标题 ' + g + '-' + i + ' [BV1bench' + g + 'x' + i + '].mp4';
      fs.writeFileSync(path.join(d, name), 'x');
    }
    if (g % 100 === 0) process.stdout.write('  fixture ' + (g * PER_DIR) + '/' + FILES + '\r');
  }
  fs.writeFileSync(path.join(dir, '.complete'), String(Date.now()));
  return performance.now() - t0;
}

const QUERIES = [
  '示例', '视频', 'up0001', 'bilibili', 'BV1bench999', '999x99', '标题 5', 'up0500',
  '不存在关键词zzz', '示例视频标题 12-3', 'up0999', 'UP07', 'BV1bench123x45', 'x9',
  '示例视频', 'bench', 'up0042', '标题 77', 'zxqv', '示例视频标题 999-99',
];

(async () => {
  const buildMs = buildFixture(DIR);
  const lib = require('../app/lib/library');
  lib.configure({ outDir: DIR, sourceGet: null });
  console.log('== 10万条基准 == fixture:', DIR, '| build', Math.round(buildMs) + 'ms');

  // 1) 冷扫描（进程首次 scan，无目录缓存复用）
  let t0 = performance.now();
  const rCold = await lib.scan();
  const scanColdMs = performance.now() - t0;
  if (!rCold.complete) throw new Error('冷扫描不完整：' + JSON.stringify({ complete: rCold.complete, totalFiles: rCold.totalFiles, truncatedBy: rCold.truncatedBy }));
  if (rCold.totalFiles !== FILES) throw new Error('冷扫描条目数不符：' + rCold.totalFiles + ' != ' + FILES);

  // 2) 热扫描 ×3（目录签名缓存复用）
  const hotRuns = [];
  let rHot = null;
  for (let i = 0; i < 3; i++) {
    t0 = performance.now();
    rHot = await lib.scan();
    hotRuns.push(performance.now() - t0);
    if (!rHot.complete || rHot.totalFiles !== FILES) throw new Error('热扫描不完整：' + rHot.totalFiles);
  }
  const scanHotMedianMs = med(hotRuns);
  const rssAfterScan = rssMB();

  // 3) 媒体库 UI 同口径搜索：筛选（文件名/作者/站点）+ 按 mtime 排序 + 前 400 截取
  const items = [];
  for (const g of rHot.groups) {
    const up = String(g.uploader || '').toLowerCase(), site = String(g.site || '').toLowerCase();
    for (const f of g.files) items.push({ f, up, site });
  }
  if (items.length !== FILES) throw new Error('展平条目数不符：' + items.length);
  const searchTimes = [];
  const hitCounts = [];
  for (const raw of QUERIES) {
    const k = raw.toLowerCase();
    t0 = performance.now();
    const hits = items.filter(it => it.f.name.toLowerCase().includes(k) || it.up.includes(k) || it.site.includes(k));
    hits.sort((a, b) => (b.f.mtime || 0) - (a.f.mtime || 0));
    const shown = hits.slice(0, 400);
    const ms = performance.now() - t0;
    if (shown.length > 400) throw new Error('截取失败');
    searchTimes.push(ms);
    hitCounts.push(hits.length);
    if (k === '不存在关键词zzz' && hits.length !== 0) throw new Error('不存在关键词应 0 命中');
  }
  const rssPeak = rssMB();
  const out = {
    generatedAt: new Date().toISOString(),
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    cpu: (os.cpus()[0] && os.cpus()[0].model) || '',
    cores: os.cpus().length,
    memTotalGB: Math.round(os.totalmem() / 1073741824 * 10) / 10,
    fixture: {
      files: FILES, groups: GROUPS, filesPerDir: PER_DIR,
      avgLogicalMB: AVG_MB,
      logicalCapacityTB: Math.round(FILES * AVG_MB / 1048576 * 100) / 100,
      note: '文件为 1 字节占位（元数据/扫描/搜索路径与文件字节数无关）；逻辑容量=条目数×10MB 均值≈1TB',
      buildMs: Math.round(buildMs),
      reused: buildMs === 0,
    },
    metrics: {
      scanColdMs: Math.round(scanColdMs * 10) / 10,
      scanHotMedianMs: Math.round(scanHotMedianMs * 10) / 10,
      scanHotRunsMs: hotRuns.map(x => Math.round(x * 10) / 10),
      totalFiles: rHot.totalFiles,
      groups: rHot.groups.length,
      complete: rHot.complete === true,
      search: {
        queries: QUERIES.length,
        p50Ms: Math.round(pct(searchTimes, 50) * 100) / 100,
        p95Ms: Math.round(pct(searchTimes, 95) * 100) / 100,
        maxMs: Math.round(Math.max(...searchTimes) * 100) / 100,
        hits: hitCounts,
        items: items.length,
      },
      rssAfterScanMB: rssAfterScan,
      rssPeakMB: rssPeak,
    },
    targets: { searchP95Ms: TARGETS.searchP95Ms, rssMB: TARGETS.rssMB },
  };
  out.pass = {
    complete: out.metrics.complete && out.metrics.totalFiles === FILES,
    searchP95: out.metrics.search.p95Ms < TARGETS.searchP95Ms,
    rssUnder500MB: out.metrics.rssPeakMB < TARGETS.rssMB,
  };
  const dst = path.join(ROOT, 'docs', 'bench-100k.json');
  fs.writeFileSync(dst, JSON.stringify(out, null, 2));
  console.log(JSON.stringify(out.metrics, null, 2));
  console.log('targets:', JSON.stringify(out.targets), 'pass:', JSON.stringify(out.pass));
  console.log('→', dst);
  if (OUT && !KEEP) { try { fs.rmSync(DIR, { recursive: true, force: true, maxRetries: 3, retryDelay: 200 }); } catch (e) {} }
  process.exit(out.pass.complete && out.pass.searchP95 && out.pass.rssUnder500MB ? 0 : 1);
})().catch(e => { console.error('BENCH FAIL:', e && e.stack || e); process.exit(1); });
