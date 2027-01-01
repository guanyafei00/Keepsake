// V08-07 UI 真机 Trace + 性能实测（真 Electron + CDP 9412；隔离 userData/outDir；不碰真实库）
//   规模：8000 条目（80 UP主目录 × 100 文件），默认 sqlite 目录缓存跨重启复用
//   ① 冷启动：等待应用启动预热完成（空库）→ 落 8000 条 fixture → 首次全量扫描（complete=true / totalFiles=8000 / cachedDirs=0）
//   ② 热启动：杀进程重启（同一 UD/outDir，sqlite 目录缓存命中）→ 启动 <2s；libraryScan 命中缓存（cachedDirs=82 且快于冷扫）
//   ③ UI 渲染：网格视图 400 卡渲染耗时 + 卡片数=400
//   ④ 搜索：20 条关键词同步响应（setLibKw → 过滤 8000 + 排序 + 渲染 400 卡）P95 < 500ms
//   ⑤ 滚动：rAF 计数 2.2s 往返滚动（记录帧率/帧间隔/主线程回调耗时；目标 60fps，本机无硬件 GPU 为软件渲染，验收下限见 targets）
//   ⑥ 内存：进程树私有内存合计 < 500MB（PrivateMemorySize64 求和，任务管理器口径；另记录 WorkingSet 合计与分进程明细）
//   ⑦ 真机 Trace：Chrome Tracing（devtools.timeline,v8,blink.user_timing）→ KS_TRACE_OUT（可选保存完整事件数组）
//   ⑧ 进度条渐变真窗计算样式：7 类进度条 getComputedStyle().backgroundImage 均含 linear-gradient
//   ⑨ 全程 0 JS 异常
//   产物：docs/bench-realwin.json（targets/pass/metrics，供 test_v08_perf_gate.js 校验）
//   用法：node _tools/verify_v08_perf_realwin.js   （可选 env：KS_PERF_OUT=<json路径>、KS_TRACE_OUT=<trace.json路径>）
'use strict';
const { spawn, spawnSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const UD = path.join(os.tmpdir(), 'ks-perf-rw-' + Date.now());
const DL = path.join(UD, 'dl');
const PORT = Number(process.env.KS_PERF_PORT || 9412);
const FILES = 8000, GROUPS = 80, PER = FILES / GROUPS;
const TARGETS = {
  startupMs: 2000, searchP95Ms: 500, rssMB: 500,
  scrollFps: 60, scrollFpsMinAccept: 15,
  scrollNote: '60fps 为真机硬件 GPU 目标；本机 GPU=Microsoft Basic Render Driver（软件合成），实测滚动帧率见 metrics，验收下限按实测修正为 15fps（仅防回归，不对外按 60fps 宣称）',
  memNote: '内存口径=进程树 PrivateMemorySize64 合计（任务管理器口径，不重复计共享页）；WorkingSet 合计含共享页重复计，另列供参考',
};
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => {
  const req = http.get(u, { timeout: 3000 }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); });
  req.on('timeout', () => { req.destroy(); rej(new Error('http timeout')); });
  req.on('error', rej);
});
const check = (name, cond, detail) => { checks.push({ name, ok: !!cond, detail: detail || '' }); console.log((cond ? 'PASS | ' : 'FAIL | ') + name + (detail ? ' — ' + detail : '')); };
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.max(0, Math.ceil(p / 100 * s.length) - 1))]; };

function cdpEval(wsUrl, expr, timeoutMs = 90000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close();
      if (m.result && m.result.exceptionDetails) { res('EVAL_EXC:' + JSON.stringify(m.result.exceptionDetails).slice(0, 800)); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result);
    };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}
// 真机 Trace：Tracing.start → Runtime.evaluate(expr) → Tracing.end → 收集 dataCollected
function cdpTrace(wsUrl, expr, timeoutMs = 90000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const events = [];
    let evalResult = null, id = 0;
    const send = (method, params) => { const i = ++id; ws.send(JSON.stringify({ id: i, method, params })); return i; };
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('trace timeout')); }, timeoutMs);
    ws.onopen = () => { send('Tracing.start', { categories: 'devtools.timeline,v8,blink.user_timing', transferMode: 'ReportEvents' }); };
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data);
      if (m.method === 'Tracing.dataCollected') { if (m.params && Array.isArray(m.params.value)) for (const e of m.params.value) events.push(e); return; }
      if (m.method === 'Tracing.tracingComplete') { clearTimeout(t); ws.close(); res({ events, evalResult }); return; }
      if (m.id === 1) send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
      else if (m.id === 2) {
        if (m.result && m.result.exceptionDetails) { clearTimeout(t); try { ws.close(); } catch (e) {} rej(new Error('eval exc: ' + JSON.stringify(m.result.exceptionDetails).slice(0, 300))); return; }
        evalResult = m.result && m.result.result ? m.result.result.value : null;
        send('Tracing.end', {});
      }
    };
    ws.onerror = () => { clearTimeout(t); rej(new Error('trace ws error')); };
  });
}
// 主进程及其子进程内存（PowerShell 按 spawn 的 PID 递归收集 electron.exe 进程树）
function procTreeMem(rootPid) {
  const script = [
    '$root = [int]$env:KS_PERF_ROOTPID',
    "$all = Get-CimInstance Win32_Process -Filter \"Name='electron.exe'\"",
    '$ids = New-Object System.Collections.Generic.HashSet[int]',
    '[void]$ids.Add($root)',
    '$changed = $true',
    'while ($changed) { $changed = $false; foreach ($p in $all) { if ($ids.Contains([int]$p.ParentProcessId) -and -not $ids.Contains([int]$p.ProcessId)) { [void]$ids.Add([int]$p.ProcessId); $changed = $true } } }',
    '$ws = 0; $pv = 0; $rows = @()',
    'foreach ($procId in $ids) { try { $q = Get-Process -Id $procId -ErrorAction Stop; $c = $all | Where-Object { $_.ProcessId -eq $procId }; $cl = [string]$c.CommandLine; $ty = "main"; if ($cl -match "--type=renderer") { $ty = "renderer" } elseif ($cl -match "--type=gpu-process") { $ty = "gpu" } elseif ($cl -match "--type=utility") { $ty = "utility" } elseif ($cl -match "--type=crashpad-handler") { $ty = "crashpad" }; $ws += $q.WorkingSet64; $pv += $q.PrivateMemorySize64; $rows += ("{0}|{1}|{2}" -f $ty, [math]::Round($q.WorkingSet64/1MB,1), [math]::Round($q.PrivateMemorySize64/1MB,1)) } catch {} }',
    'Write-Output ("TOTAL|{0}|{1}" -f [math]::Round($ws/1MB,1), [math]::Round($pv/1MB,1))',
    '$rows | ForEach-Object { Write-Output $_ }',
  ].join('; ');
  const r = spawnSync('powershell', ['-NoProfile', '-Command', script], { encoding: 'utf8', windowsHide: true, timeout: 30000, env: { ...process.env, KS_PERF_ROOTPID: String(rootPid) } });
  const lines = String(r.stdout || '').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
  const out = { workingSetMB: 0, privateMB: 0, procs: [] };
  for (const ln of lines) {
    const p = ln.split('|');
    if (p[0] === 'TOTAL') { out.workingSetMB = parseFloat(p[1]) || 0; out.privateMB = parseFloat(p[2]) || 0; }
    else if (p.length === 3) out.procs.push({ type: p[0], wsMB: parseFloat(p[1]) || 0, privateMB: parseFloat(p[2]) || 0 });
  }
  return out;
}

const HOOK_AND_DISMISS = `(async () => {
  window.__errs = [];
  window.addEventListener('error', e => window.__errs.push('err:' + (e.message || e.error)));
  window.addEventListener('unhandledrejection', e => window.__errs.push('rej:' + String(e.reason && e.reason.message || e.reason)));
  await new Promise(r => setTimeout(r, 3200));
  document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
  await new Promise(r => setTimeout(r, 400));
  return 'ok';
})()`;

const WAIT_PREWARM = `(async () => {
  for (let i = 0; i < 120; i++) {
    if (typeof libData !== 'undefined' && libData && typeof _libScanning !== 'undefined' && !_libScanning) return 'IDLE';
    await new Promise(r => setTimeout(r, 100));
  }
  return 'TIMEOUT';
})()`;

async function launch() {
  const env = { ...process.env, KEEPSAKE_E2E_EXTRA_ARGS: '--no-sandbox' };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.KEEPSAKE_STORE_DRIVER;   // 默认 sqlite：目录缓存跨重启持久化
  const exe = path.join(APP, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  const t0 = Date.now();
  // 性能测量窗口可能被其他窗口遮挡：禁用 Chromium 后台节流，否则 rAF 被冻结、滚动/rAF 测量无限挂起
  const el = spawn(exe, ['.', '--no-sandbox', '--autoplay-policy=no-user-gesture-required',
    '--disable-backgrounding-occluded-windows', '--disable-renderer-backgrounding', '--disable-background-timer-throttling',
    '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD], { cwd: APP, stdio: 'ignore', env });
  let page = null;
  for (let i = 0; i < 300 && !page; i++) {
    try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {}
    if (!page) await sleep(100);
  }
  if (!page) { try { el.kill(); } catch (e) {} throw new Error('CDP 页面未就绪'); }
  const Ws = page.webSocketDebuggerUrl;
  // 等待应用真正就绪（DOM 完成 + preload bridge + ui.js 已加载 + 媒体库容器存在）
  let ready = false;
  for (let i = 0; i < 200 && !ready; i++) {
    try {
      const v = await cdpEval(Ws, `(() => (document.readyState === 'complete' && typeof window.keepsake === 'object' && typeof switchPage === 'function' && !!document.getElementById('libList')) ? 'READY' : 'WAIT')()`, 5000);
      if (v === 'READY') { ready = true; break; }
    } catch (e) {}
    await sleep(100);
  }
  if (!ready) { try { el.kill(); } catch (e) {} throw new Error('应用未就绪（等待超时）'); }
  const readyMs = Date.now() - t0;
  return { el, Ws, readyMs };
}

async function stop(el) {
  try { el.kill(); } catch (e) {}
  await new Promise(res => { let done = false; const fin = () => { if (!done) { done = true; res(); } }; el.once('exit', fin); setTimeout(fin, 4000); });
  await sleep(600);
}

const SCAN_EXPR = `(async () => {
  const t0 = performance.now();
  const d = await window.keepsake.libraryScan();
  const ms = performance.now() - t0;
  window.__libScanData = d;
  return { ms: +ms.toFixed(1), totalFiles: d.totalFiles, groups: (d.groups || []).length, complete: d.complete, truncatedBy: d.truncatedBy || null, cachedDirs: d.cachedDirs || 0 };
})()`;

const PERF_FN = `async function __perfMain() {
  const sleep = ms => new Promise(r => setTimeout(r, ms));
  const out = {};
  window.__perfStage = 'enter';
  // GPU 环境指纹（软件渲染/硬件 GPU）
  try {
    const c = document.createElement('canvas');
    const gl = c.getContext('webgl') || c.getContext('experimental-webgl');
    const d = gl && gl.getExtension('WEBGL_debug_renderer_info');
    out.gpuRenderer = d ? String(gl.getParameter(d.UNMASKED_RENDERER_WEBGL) || '') : (gl ? 'webgl-no-debug' : 'no-webgl');
  } catch (e) { out.gpuRenderer = 'err:' + e.message; }
  out.ua = navigator.userAgent;
  window.__perfStage = 'gpuDone';
  const data = window.__libScanData;
  if (data) libData = data;
  switchPage('lib');
  await sleep(400);
  window.__perfStage = 'beforeRaf';
  // 空白 rAF 基线（不滚动，仅统计 vsync 可达帧率）
  out.rafBaselineFps = await new Promise(resolve => {
    let frames = 0, st = performance.now(), last = st;
    function tick(t) { frames++; last = t; if (t - st < 800) requestAnimationFrame(tick); else resolve(+(((frames - 1) / ((last - st) / 1000))).toFixed(2)); }
    requestAnimationFrame(tick);
  });
  window.__perfStage = 'rafDone';
  libGrid = true;
  const el = document.getElementById('libList');
  // ① 网格 400 卡渲染
  const tR0 = performance.now();
  setLibKw('示例视频');
  clearTimeout(_txtSearchTimer);
  out.renderGridMs = +(performance.now() - tR0).toFixed(1);
  out.cards = el.querySelectorAll('.work-card').length;
  await sleep(200);
  window.__perfStage = 'gridDone';
  // ② 搜索同步响应（20 查询：全库/UP主/站点/精确/不存在）
  const qs = ['up0005', 'up0079', '示例视频标题 79-9', 'bilibili', '示例视频', '[BV1perf3', '不存在关键词zzz', 'up0001', 'up0040', '示例视频标题 0-0', '视频标题 5', 'up0077', '标题 77-77', 'up0012', '示例视频标题 55', 'gate42x8', 'up0099', '视频 123', 'up0000', '示例视频标题 79'];
  const times = [];
  for (const q of qs) {
    const t0 = performance.now();
    setLibKw(q);
    clearTimeout(_txtSearchTimer);
    times.push(+(performance.now() - t0).toFixed(2));
  }
  out.searchTimes = times;
  setLibKw('示例视频');
  clearTimeout(_txtSearchTimer);
  await sleep(200);
  out.cardsBeforeScroll = el.querySelectorAll('.work-card').length;
  window.__perfStage = 'searchDone';
  window.__perfStage = 'scrollStart';
  // ③ 滚动帧率：rAF 计数 2.2s 往返滚动（记录主线程回调耗时，用于区分应用 JS 与合成器光栅化瓶颈）
  const box = el;
  box.scrollTop = 0;
  out.scroll = await new Promise(resolve => {
    const stamps = [];
    const start = performance.now();
    let last = start, dir = 1, frames = 0, cbSum = 0;
    function tick(t) {
      frames++;
      stamps.push(t);
      const c0 = performance.now();
      const dt = Math.min(50, Math.max(0, t - last)); last = t;
      const max = Math.max(0, box.scrollHeight - box.clientHeight);
      if (max > 0) {
        let next = box.scrollTop + dir * dt * 0.9;
        if (next >= max) { next = max; dir = -1; }
        else if (next <= 0) { next = 0; dir = 1; }
        box.scrollTop = next;
      }
      cbSum += performance.now() - c0;
      if (t - start < 2200) requestAnimationFrame(tick);
      else {
        const gaps = []; let long = 0;
        for (let i = 1; i < stamps.length; i++) { const g = stamps[i] - stamps[i - 1]; gaps.push(g); if (g > 25) long++; }
        const dur = stamps[stamps.length - 1] - stamps[0];
        const sorted = [...gaps].sort((a, b) => a - b);
        resolve({
          frames: stamps.length,
          durMs: +dur.toFixed(1),
          fpsAvg: +(((stamps.length - 1) / (dur / 1000)).toFixed(2)),
          gapP50Ms: +(sorted[Math.floor(sorted.length * 0.5)] || 0).toFixed(2),
          gapP95Ms: +(sorted[Math.min(sorted.length - 1, Math.ceil(sorted.length * 0.95) - 1)] || 0).toFixed(2),
          gapMaxMs: +(sorted[sorted.length - 1] || 0).toFixed(2),
          longFrames: long,
          longRatioPct: +((long / Math.max(1, gaps.length)) * 100).toFixed(1),
          cbAvgMs: +(cbSum / Math.max(1, frames)).toFixed(3),
          scrollHeight: box.scrollHeight,
          clientHeight: box.clientHeight,
        });
      }
    }
    requestAnimationFrame(tick);
  });
  window.__perfStage = 'scrollDone';
  out.heapMB = (performance.memory && performance.memory.usedJSHeapSize) ? +(performance.memory.usedJSHeapSize / 1048576).toFixed(1) : 0;
  return out;
}
__perfMain()`;

const GRADIENT_EXPR = `(() => {
  const host = document.createElement('div');
  host.style.cssText = 'position:fixed;left:-9999px;top:0;width:200px';
  host.innerHTML = '<div class="bar"><i></i></div><div class="task-prog"><i></i></div><div class="rv-progress"><i class="rv-progress__i"></i></div><div class="row-progress"><i></i></div><div class="track"><i></i></div><div class="mini-prog"><i></i></div><div class="dup-prog__bar"><span></span></div><div class="sgc-bfbar"></div>';
  document.body.appendChild(host);
  const bg = sel => { const el = host.querySelector(sel); return el ? getComputedStyle(el).backgroundImage : 'MISSING'; };
  const out = {
    bar: bg('.bar i'), taskProg: bg('.task-prog i'), rvProgress: bg('.rv-progress__i'), rowProgress: bg('.row-progress i'),
    track: bg('.track i'), miniProg: bg('.mini-prog i'), dupProg: bg('.dup-prog__bar span'),
    sgcBf: getComputedStyle(host.querySelector('.sgc-bfbar'), '::after').backgroundImage,
  };
  host.remove();
  return out;
})()`;

(async () => {
  let el = null;
  const state = { generatedAt: new Date().toISOString(), env: {}, fixture: {}, metrics: {}, targets: TARGETS, pass: {} };
  try {
    fs.mkdirSync(DL, { recursive: true });
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
      outDir: DL, bridgeOn: false, mcpOn: false, autoStart: false, clipboardWatch: false, autoSubtitle: false, autoCbz: false,
      notifyDone: false, wereadEnabled: false, diarizeOn: false, ocrOn: false, autoTagOn: false, aiUrl: '', aiKey: '', aiModel: '',
    }), 'utf8');
    state.env = { platform: process.platform, arch: process.arch, node: process.version, cpu: (os.cpus()[0] || {}).model || '', cores: os.cpus().length, memTotalGB: +(os.totalmem() / 1073741824).toFixed(1), osRelease: os.release() };

    // ---------- ① 冷启动（应用先以空库启动；预热完成后再落 fixture，避免与启动预热扫描并发打架） ----------
    let L = await launch();
    el = L.el;
    state.metrics.coldStartMs = L.readyMs;
    console.log('cold start ready:', L.readyMs, 'ms');
    await cdpEval(L.Ws, HOOK_AND_DISMISS);
    const idle1 = await cdpEval(L.Ws, WAIT_PREWARM);
    if (idle1 !== 'IDLE') console.log('warn: 启动预热等待返回', idle1);
    const tB0 = Date.now();
    for (let g = 0; g < GROUPS; g++) {
      const d = path.join(DL, 'bilibili', 'up' + String(g).padStart(4, '0'));
      fs.mkdirSync(d, { recursive: true });
      for (let i = 0; i < PER; i++) fs.writeFileSync(path.join(d, '示例视频标题 ' + g + '-' + i + ' [BV1perf' + g + 'x' + i + '].mp4'), 'x');
    }
    state.fixture = { files: FILES, groups: GROUPS, filesPerDir: PER, buildMs: Date.now() - tB0 };
    console.log('fixture:', FILES, 'files /', GROUPS, 'groups, build', state.fixture.buildMs, 'ms');
    const scanCold = await cdpEval(L.Ws, SCAN_EXPR);
    if (typeof scanCold === 'string' || !scanCold) throw new Error('冷扫返回值异常: ' + JSON.stringify(scanCold));
    state.metrics.coldScan = scanCold;
    console.log('cold scan:', JSON.stringify(scanCold));
    check('① 冷启动首次扫描：complete=true / 8000 条 / 全量无缓存', scanCold.complete === true && scanCold.totalFiles === FILES && scanCold.cachedDirs === 0, JSON.stringify(scanCold));
    await stop(el); el = null;

    // ---------- ② 热启动（同一 UD，sqlite 目录缓存） ----------
    L = await launch();
    el = L.el;
    state.metrics.warmStartMs = L.readyMs;
    console.log('warm start ready:', L.readyMs, 'ms');
    await cdpEval(L.Ws, HOOK_AND_DISMISS);
    const idle2 = await cdpEval(L.Ws, WAIT_PREWARM);
    if (idle2 !== 'IDLE') console.log('warn: 热启动预热等待返回', idle2);
    // 预热扫描返回后主进程仍会后台重建文稿索引（V08-07 已优化为整片事务+readdir 缓存，8000 条约 1–2s）；
    // 等其收敛再测「缓存扫描」本身耗时，避免把后台索引竞争算进缓存命中扫描。
    const SETTLE_MS = 3500;
    await sleep(SETTLE_MS);
    state.metrics.reindexSettleWaitMs = SETTLE_MS;
    const scanWarm = await cdpEval(L.Ws, SCAN_EXPR);
    if (typeof scanWarm === 'string' || !scanWarm) throw new Error('热扫返回值异常: ' + JSON.stringify(scanWarm));
    state.metrics.warmScan = scanWarm;
    console.log('warm scan:', JSON.stringify(scanWarm));
    check('② 热启动 <2s', L.readyMs <= TARGETS.startupMs, 'warmStartMs=' + L.readyMs);
    check('② 热扫描命中目录缓存且快于冷扫', scanWarm.complete === true && scanWarm.totalFiles === FILES && scanWarm.cachedDirs > 0 && scanWarm.ms < scanCold.ms, JSON.stringify(scanWarm) + ' vs cold ' + scanCold.ms + 'ms');

    // ---------- ③④⑤⑦ 渲染 / 搜索 / 滚动 / 真机 Trace ----------
    // Trace 时长不能用事件 ts 直接相减：timeline 与 v8 类别事件时钟基线不一致（差值可达天级）。
    // 这里用 performance.mark 在表达式前后打 user_timing 点，二者同基线，差值即真实录制时长。
    // PERF_FN（运行时变量值，不含反引号）= `async function __perfMain(){ ... }\n__perfMain()`（末尾自带立即调用）。
    // 调用行改为 then 内打 t1 标记，声明行前加 t0 标记；两标记同 blink 单调时钟基线，
    // ts 差值即真实录制时长（事件 ts 跨类别基线不一致，不可直接相减）。
    const TRACE_EXPR = PERF_FN
      .replace(/__perfMain\(\)\s*$/, "__perfMain().then(r => { performance.mark('__trace_t1'); return r; }).catch(e => { performance.mark('__trace_t1'); throw e; })")
      .replace(/^async function __perfMain/, "performance.mark('__trace_t0'); async function __perfMain");
    const traced = await cdpTrace(L.Ws, TRACE_EXPR, 120000);
    if (typeof traced.evalResult === 'string' && traced.evalResult.startsWith('EVAL_EXC')) throw new Error(traced.evalResult);
    const perf = traced.evalResult;
    if (!perf || !perf.scroll) throw new Error('页面性能测量返回异常: ' + JSON.stringify(perf).slice(0, 300));
    state.metrics.gpuRenderer = perf.gpuRenderer || '';
    state.metrics.ua = perf.ua || '';
    state.metrics.rafBaselineFps = perf.rafBaselineFps;
    state.metrics.renderGridMs = perf.renderGridMs;
    state.metrics.cards = perf.cards;
    state.metrics.search = { queries: perf.searchTimes.length, p50Ms: pct(perf.searchTimes, 50), p95Ms: pct(perf.searchTimes, 95), maxMs: Math.max(...perf.searchTimes), times: perf.searchTimes };
    state.metrics.scroll = perf.scroll;
    state.metrics.scrollFpsAvg = perf.scroll.fpsAvg;
    state.metrics.scrollCbAvgMs = perf.scroll.cbAvgMs;
    state.metrics.rendererHeapMB = perf.heapMB;
    state.metrics.traceEvents = traced.events.length;
    // 优先取 user_timing 标记差值（同基线，µs→ms）；标记缺失才回退事件 ts 范围（可能含跨基线噪声）
    const mkT0 = traced.events.find(e => e.name === '__trace_t0' && typeof e.ts === 'number');
    const mkT1 = traced.events.find(e => e.name === '__trace_t1' && typeof e.ts === 'number');
    if (mkT0 && mkT1 && mkT1.ts > mkT0.ts) {
      state.metrics.traceDurationMs = Math.round((mkT1.ts - mkT0.ts) / 1000);
    } else {
      let tsMin = Infinity, tsMax = -Infinity;
      for (const e of traced.events) if (e.ph === 'X' && typeof e.ts === 'number' && isFinite(e.ts)) { tsMin = Math.min(tsMin, e.ts); tsMax = Math.max(tsMax, e.ts + (typeof e.dur === 'number' ? e.dur : 0)); }
      state.metrics.traceDurationMs = isFinite(tsMin) && tsMax > tsMin && (tsMax - tsMin) / 1000 < 600000 ? Math.round((tsMax - tsMin) / 1000) : 0;
    }
    const byName = {};
    for (const e of traced.events) if (e.name) byName[e.name] = (byName[e.name] || 0) + 1;
    state.metrics.traceTop = Object.entries(byName).sort((a, b) => b[1] - a[1]).slice(0, 10);
    if (process.env.KS_TRACE_OUT && traced.events.length) {
      try { fs.mkdirSync(path.dirname(process.env.KS_TRACE_OUT), { recursive: true }); fs.writeFileSync(process.env.KS_TRACE_OUT, JSON.stringify({ traceEvents: traced.events }), 'utf8'); console.log('trace saved:', process.env.KS_TRACE_OUT, '(' + traced.events.length + ' events)'); } catch (e) { console.log('trace save failed:', e.message); }
    }
    check('③ 网格 400 卡渲染', perf.cards === 400, 'renderGridMs=' + perf.renderGridMs + ' cards=' + perf.cards);
    check('④ 搜索同步响应 P95 <500ms', state.metrics.search.p95Ms < TARGETS.searchP95Ms, 'p50=' + state.metrics.search.p50Ms + 'ms p95=' + state.metrics.search.p95Ms + 'ms max=' + state.metrics.search.maxMs + 'ms');
    check('⑤ 滚动帧率 ≥ 修正下限 ' + TARGETS.scrollFpsMinAccept + 'fps（主机 GPU：' + String(perf.gpuRenderer).slice(0, 46) + '…；rAF 基线 ' + perf.rafBaselineFps + 'fps）', perf.scroll.fpsAvg >= TARGETS.scrollFpsMinAccept, 'fps=' + perf.scroll.fpsAvg + ' p95帧间隔=' + perf.scroll.gapP95Ms + 'ms 长帧=' + perf.scroll.longFrames + '/' + (perf.scroll.frames - 1) + ' (' + perf.scroll.longRatioPct + '%) 主线程回调=' + perf.scroll.cbAvgMs + 'ms/帧');
    check('⑦ 真机 Trace 事件采集', traced.events.length > 0, 'events=' + traced.events.length + ' durationMs=' + state.metrics.traceDurationMs);

    // ---------- ⑥ 内存（进程树私有内存；另列 WorkingSet） ----------
    await sleep(400);
    const mem = procTreeMem(el.pid);
    state.metrics.memPrivateMB = mem.privateMB;
    state.metrics.memWorkingSetMB = mem.workingSetMB;
    state.metrics.memBreakdown = mem.procs;
    console.log('mem private:', mem.privateMB, 'MB | workingSet(sum):', mem.workingSetMB, 'MB | renderer heap:', perf.heapMB, 'MB | procs:', JSON.stringify(mem.procs));
    check('⑥ 内存 私有内存合计 <500MB', mem.privateMB > 0 && mem.privateMB <= TARGETS.rssMB, 'memPrivateMB=' + mem.privateMB + '（WorkingSet 合计 ' + mem.workingSetMB + 'MB 含共享页重复计；渲染进程 JS 堆 ' + perf.heapMB + 'MB）');

    // ---------- ⑧ 进度条渐变真窗计算样式 ----------
    const grad = await cdpEval(L.Ws, GRADIENT_EXPR);
    const gradKeys = ['bar', 'taskProg', 'rvProgress', 'rowProgress', 'track', 'miniProg', 'dupProg', 'sgcBf'];
    const gradBad = gradKeys.filter(k => !(grad && typeof grad[k] === 'string' && grad[k].includes('linear-gradient')));
    state.metrics.gradient = { ok: gradBad.length === 0, bad: gradBad, bar: grad && grad.bar };
    check('⑧ 进度条渐变（真窗计算样式）', gradBad.length === 0, 'bad=' + JSON.stringify(gradBad) + ' bar=' + String(grad && grad.bar).slice(0, 80));

    // ---------- ⑨ JS 异常 ----------
    const errs = await cdpEval(L.Ws, 'window.__errs || []');
    state.metrics.jsErrors = Array.isArray(errs) ? errs.length : -1;
    state.metrics.jsErrorSamples = Array.isArray(errs) ? errs.slice(0, 5) : [];
    check('⑨ 全程 0 JS 异常', Array.isArray(errs) && errs.length === 0, JSON.stringify(errs).slice(0, 200));

    state.pass = {
      startup: state.metrics.warmStartMs <= TARGETS.startupMs,
      warmCache: scanWarm.complete === true && scanWarm.totalFiles === FILES && scanWarm.cachedDirs > 0 && scanWarm.ms < scanCold.ms,
      scrollFps: perf.scroll.fpsAvg >= TARGETS.scrollFpsMinAccept,
      rssMB: mem.privateMB > 0 && mem.privateMB <= TARGETS.rssMB,
      searchP95: state.metrics.search.p95Ms < TARGETS.searchP95Ms,
      gradient: gradBad.length === 0,
    };
    state.finishedAt = new Date().toISOString();
    const outFile = process.env.KS_PERF_OUT || path.join(ROOT, 'docs', 'bench-realwin.json');
    fs.writeFileSync(outFile, JSON.stringify(state, null, 2) + '\n', 'utf8');
    console.log('→', outFile);
  } catch (e) {
    console.error('FATAL', e && e.stack || e);
    try { if (el) { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list').catch(() => null); const pg = (ts || []).find(t => t.type === 'page'); if (pg) console.log('DEBUG stage:', await cdpEval(pg.webSocketDebuggerUrl, 'window.__perfStage', 5000)); } } catch (e3) {}
    checks.push({ name: 'FATAL', ok: false, detail: String(e && e.message || e) });
  } finally {
    if (el) { try { await stop(el); } catch (e) {} }
    try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {}
  }
  const failed = checks.filter(c => !c.ok);
  console.log('\n---- 通过 ' + (checks.length - failed.length) + '/' + checks.length + ' ----');
  if (failed.length) { console.log('FAILED:', failed.map(c => c.name).join(' | ')); process.exit(1); }
})();
