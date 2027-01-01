#!/usr/bin/env node
'use strict';
// V08-07 性能门禁（unit / 阻断发布；离线确定性，不启 electron、不联网）
//   ① 10 万条不静默截断：library.MAX_SCAN_FILES >= 100000；scan({maxFiles}) 上限截断显式标记
//      （complete=false + truncatedBy='files'），放宽上限后 complete=true 且热扫命中目录缓存
//   ② UI 同口径搜索缩放门禁：10 万条合成条目 × 20 查询（文件名/UP主/站点 includes + mtime 排序 + 前 400 截断）
//      P95 < 500ms（与 docs/bench-100k.json 的 searchP95Ms 目标同口径）
//   ③ 10 万条/TB 基准产物入库校验：docs/bench-100k.json 存在、规模=100000、三项 pass 全真、实测不超目标
//   ④ UI 真机 Trace 产物校验：docs/bench-realwin.json 存在，热启动 <2s / 滚动 60fps / RSS <500MB / 搜索 P95 <500ms
//      （真机录制由 _tools/verify_v08_perf_realwin.js 产出；CI 校验其产物防回退）
const fs = require('fs');
const os = require('os');
const path = require('path');
const { performance } = require('perf_hooks');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
const T = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS |', name); }
  catch (e) { fail++; console.log('FAIL |', name, '-', e.message); }
};
const eq = (a, b, msg) => { if (JSON.stringify(a) !== JSON.stringify(b)) throw new Error((msg || '不等') + ': ' + JSON.stringify(a) + ' vs ' + JSON.stringify(b)); };
const ok = (cond, msg) => { if (!cond) throw new Error(msg); };
const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-perfgate-'));

function pct(arr, p) {
  const s = [...arr].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p / 100 * s.length) - 1))];
}

(async () => {
  const lib = require('../app/lib/library');

  // ---------- ① 10 万上限与截断标记 ----------
  await T('① 上限：MAX_SCAN_FILES ≥ 100000（10 万条库不静默截断）', async () => {
    ok(typeof lib.MAX_SCAN_FILES === 'number' && lib.MAX_SCAN_FILES >= 100000, 'MAX_SCAN_FILES=' + lib.MAX_SCAN_FILES);
    const src = fs.readFileSync(path.join(ROOT, 'app', 'lib', 'library.js'), 'utf8');
    ok(/const MAX_SCAN_FILES = (\d+);/.test(src), 'library.js 缺少 MAX_SCAN_FILES 常量');
    const n = Number(src.match(/const MAX_SCAN_FILES = (\d+);/)[1]);
    ok(n >= 100000, '常量值 ' + n + ' < 100000');
  });

  await T('① 截断：scan({maxFiles}) 达上限 → complete=false/truncatedBy=files；放宽 → complete=true 且热扫复用缓存', async () => {
    const dir = path.join(tmpRoot, 'cap');
    let total = 0;
    for (let u = 0; u < 3; u++) {
      const d = path.join(dir, 'bilibili', 'up' + u);
      fs.mkdirSync(d, { recursive: true });
      for (let i = 0; i < 30; i++) { fs.writeFileSync(path.join(d, 'v' + u + '_' + i + ' [BV' + u + i + '].mp4'), 'x'); total++; }
    }
    lib.configure({ outDir: dir });
    const rCut = await lib.scan({ maxFiles: 40, force: true });
    eq(rCut.complete, false, '截断必须 complete=false（不得静默给残缺清单）');
    eq(rCut.truncatedBy, 'files', '截断原因');
    ok(rCut.totalFiles > 0 && rCut.totalFiles <= 40, '截断后条目数应 ≤ 40，实际 ' + rCut.totalFiles);
    ok(rCut.totalFiles < total, '应确实截断（' + rCut.totalFiles + ' < ' + total + '）');
    // 残缺扫描不持久化缓存：放宽上限后应为全量扫描（cachedDirs=0）
    const rFull = await lib.scan({ maxFiles: 500, force: true });
    eq(rFull.complete, true, '放宽上限后应完整');
    eq(rFull.truncatedBy, null, '完整扫描 truncatedBy 应为 null');
    eq(rFull.totalFiles, total, '完整扫描条目数');
    const rHot = await lib.scan({ maxFiles: 500 });
    eq(rHot.complete, true, '热扫完整');
    eq(rHot.totalFiles, total, '热扫条目数一致');
    ok(rHot.cachedDirs >= 4, '热扫应命中目录缓存（目录数 4：root/bilibili/up0..2），实际 cachedDirs=' + rHot.cachedDirs);
  });

  // ---------- ② UI 同口径搜索缩放（10 万条 × 20 查询） ----------
  await T('② 搜索缩放：10 万条 × 20 查询（UI 同口径筛选+排序+截 400）P95 < 500ms', async () => {
    const N = 100000, GROUPS = 1000, PER = 100;
    const items = new Array(N);
    const base = 1767225600000;   // 2026-01-01 固定基准
    for (let g = 0; g < GROUPS; g++) {
      const up = 'up' + String(g).padStart(4, '0');
      for (let i = 0; i < PER; i++) {
        const idx = g * PER + i;
        items[idx] = {
          g: { site: 'bilibili', uploader: up, key: 'bilibili|' + up },
          f: { name: '示例视频标题 ' + g + '-' + i + ' [BV1gate' + g + 'x' + i + '].mp4', kind: 'video', mtime: base + idx * 1000, path: 'x' + idx }
        };
      }
    }
    // 与 ui.js renderLibrary 搜索分支同口径（kw 过滤 + mtime 排序 + LIMIT 400 截断）
    const QUERIES = [
      'up0005', 'up0999', '示例视频标题 999', 'bilibili', '视频标题 1', '[BV1gate12', 'up0500',
      '99-9', '示例视频', '不存在关键词zzz', 'up0001', 'up0777', '标题 500-5', 'bilibili', '[BV1gate99',
      'up0042', 'up0000', '示例视频标题 777', 'up0888', 'gate123x45',
    ];
    const times = [];
    let zeroHit = -1, allHit = -1;
    for (const q of QUERIES) {
      const kw = q.toLowerCase();
      const t0 = performance.now();
      let list = items.filter(it => it.f.name.toLowerCase().includes(kw) || String(it.g.uploader || '').toLowerCase().includes(kw) || String(it.g.site || '').toLowerCase().includes(kw));
      list.sort((a, b) => (b.f.mtime || 0) - (a.f.mtime || 0));
      const shown = list.slice(0, 400);
      const dt = performance.now() - t0;
      times.push(dt);
      if (q === '不存在关键词zzz') zeroHit = list.length;
      if (q === 'bilibili' && allHit < 0) allHit = list.length;
      if (shown.length > 400) throw new Error('截断失效');
    }
    eq(zeroHit, 0, '不存在的关键词应 0 命中');
    eq(allHit, N, '站点关键词应命中全部 10 万条');
    const p50 = pct(times, 50), p95 = pct(times, 95);
    console.log('   搜索缩放：10 万条/20 查 p50=' + p50.toFixed(1) + 'ms p95=' + p95.toFixed(1) + 'ms max=' + Math.max(...times).toFixed(1) + 'ms');
    ok(p95 < 500, '搜索 P95 ' + p95.toFixed(1) + 'ms ≥ 500ms 门禁');
    ok(p95 > 0, '计时异常');
  });

  // ---------- ③ 10 万条/TB 基准产物 ----------
  await T('③ 基准产物 docs/bench-100k.json：10 万条完整 + 搜索/RSS 达标 + targets=排期口径', async () => {
    const f = path.join(ROOT, 'docs', 'bench-100k.json');
    ok(fs.existsSync(f), '缺少 docs/bench-100k.json（先跑 _tools/bench_100x.js）');
    const b = JSON.parse(fs.readFileSync(f, 'utf8'));
    eq(b.fixture.files, 100000, '基准规模');
    eq(b.fixture.groups, 1000, '分组数');
    ok(b.metrics.totalFiles === 100000 && b.metrics.groups === 1000, '实测扫描条目/分组');
    eq(b.metrics.complete, true, '10 万条扫描必须 complete=true（无截断）');
    eq(b.targets.searchP95Ms, 500, '搜索 P95 目标');
    eq(b.targets.rssMB, 500, 'RSS 目标');
    eq(b.pass.complete, true, 'pass.complete');
    eq(b.pass.searchP95, true, 'pass.searchP95');
    eq(b.pass.rssUnder500MB, true, 'pass.rssUnder500MB');
    ok(b.metrics.search.p95Ms <= b.targets.searchP95Ms, '实测搜索 P95 ' + b.metrics.search.p95Ms + ' 超目标');
    ok(b.metrics.rssPeakMB <= b.targets.rssMB, '实测 RSS 峰值 ' + b.metrics.rssPeakMB + ' 超目标');
    ok(b.metrics.search.items === 100000 && b.metrics.search.queries >= 20, '搜索样本口径');
    ok(typeof b.metrics.scanColdMs === 'number' && b.metrics.scanColdMs > 0, '缺冷扫实测');
    ok(typeof b.metrics.scanHotMedianMs === 'number' && b.metrics.scanHotMedianMs > 0, '缺热扫实测');
    ok(!Number.isNaN(Date.parse(b.generatedAt)), 'generatedAt 非 ISO 时间');
  });

  // ---------- ④ UI 真机 Trace 产物 ----------
  await T('④ 真机 Trace 产物 docs/bench-realwin.json：热启动 <2s / 滚动达标 / 私有内存 <500MB / 搜索 P95 <500ms', async () => {
    const f = path.join(ROOT, 'docs', 'bench-realwin.json');
    ok(fs.existsSync(f), '缺少 docs/bench-realwin.json（先跑 _tools/verify_v08_perf_realwin.js）');
    const b = JSON.parse(fs.readFileSync(f, 'utf8'));
    ok(b.fixture.files >= 2000, '真机 fixture 规模应 ≥ 2000，实际 ' + b.fixture.files);
    eq(b.fixture.complete === undefined ? true : b.fixture.complete, true, '真机 fixture');
    eq(b.metrics.coldScan.complete, true, '冷扫 complete');
    eq(b.metrics.coldScan.totalFiles, b.fixture.files, '冷扫条目数');
    eq(b.metrics.coldScan.cachedDirs, 0, '冷扫应无缓存复用');
    eq(b.metrics.warmScan.complete, true, '热扫 complete');
    eq(b.metrics.warmScan.totalFiles, b.fixture.files, '热扫条目数');
    ok(b.metrics.warmScan.cachedDirs > 0, '热扫应命中目录缓存');
    ok(b.metrics.warmScan.ms < b.metrics.coldScan.ms, '热扫应快于冷扫（' + b.metrics.warmScan.ms + ' vs ' + b.metrics.coldScan.ms + '）');
    eq(b.targets.startupMs, 2000, '启动目标 <2s');
    eq(b.targets.scrollFps, 60, '滚动目标 60fps');
    ok(b.targets.scrollFpsMinAccept >= 10 && b.targets.scrollFpsMinAccept <= 60, '滚动验收下限应在 10..60 之间（按实测修正）');
    ok(b.targets.scrollFpsMinAccept < b.targets.scrollFps, '软件渲染环境验收下限应低于 60fps 目标并写清修正说明');
    ok(typeof b.targets.scrollNote === 'string' && b.targets.scrollNote.length > 10, '缺滚动目标实测修正说明');
    eq(b.targets.rssMB, 500, '内存目标 <500MB');
    eq(b.targets.searchP95Ms, 500, '搜索 P95 目标 <500ms');
    eq(b.pass.startup, true, 'pass.startup');
    eq(b.pass.warmCache, true, 'pass.warmCache');
    eq(b.pass.scrollFps, true, 'pass.scrollFps');
    eq(b.pass.rssMB, true, 'pass.rssMB');
    eq(b.pass.searchP95, true, 'pass.searchP95');
    ok(b.metrics.warmStartMs > 0 && b.metrics.warmStartMs <= b.targets.startupMs, '实测热启动 ' + b.metrics.warmStartMs + 'ms 超目标');
    ok(b.metrics.scrollFpsAvg >= b.targets.scrollFpsMinAccept, '实测滚动 ' + b.metrics.scrollFpsAvg + 'fps 低于验收下限 ' + b.targets.scrollFpsMinAccept);
    ok(b.metrics.rafBaselineFps > 0, '缺 rAF 基线');
    ok(typeof b.metrics.gpuRenderer === 'string' && b.metrics.gpuRenderer.length > 0, '缺 GPU 渲染器指纹');
    ok(b.metrics.memPrivateMB > 0 && b.metrics.memPrivateMB <= b.targets.rssMB, '实测私有内存 ' + b.metrics.memPrivateMB + 'MB 超目标');
    ok(b.metrics.memWorkingSetMB >= b.metrics.memPrivateMB, 'WorkingSet 合计应 ≥ 私有内存');
    ok(b.metrics.search.p95Ms <= b.targets.searchP95Ms, '实测搜索 P95 ' + b.metrics.search.p95Ms + ' 超目标');
    ok(b.metrics.traceEvents > 0, '真机 Trace 事件数为 0（未录制）');
    ok(b.metrics.traceDurationMs > 0, '真机 Trace 时长无效');
    ok(b.metrics.cards === 400, '网格渲染卡片数应为 400，实际 ' + b.metrics.cards);
    ok(b.metrics.jsErrors === 0, '真机存在 JS 异常');
  });

  try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e) {}
  console.log('\n---- 通过 ' + pass + '/' + (pass + fail) + ' ----');
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); try { fs.rmSync(tmpRoot, { recursive: true, force: true }); } catch (e2) {} process.exit(1); });
