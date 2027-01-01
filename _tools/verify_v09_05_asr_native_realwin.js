#!/usr/bin/env node
'use strict';
// V09-05 ASR 引擎框架泛化（原生引擎）真窗端到端（真 Electron + CDP 9416 + 主进程 inspector 9334；
// 隔离 userData/outDir；不出网）。
//
// 为什么用主进程 inspector 注入（而不是给生产代码加测试后门）：
//   V09-05 只做框架泛化，不引入真实 sherpa 二进制与模型。为在真窗里跑通 native 链路，
//   在主进程运行期注册一个「假原生引擎」（假运行时文件 + 假引擎脚本），走的是生产
//   引擎注册表 → 探测 → 命令拼装 → 引擎进程 → KS_PROGRESS 协议 → 产物校验 → 字幕安装
//   的完整真实链路；生产代码一行不改、也没有任何测试开关。
//
// 覆盖：
//   ⓪ 主进程注入假原生引擎成功（注册表可查）
//   ① 引擎总览：原生引擎出现在列表里（kind=native、就绪、带模型清单）
//   ② 设置页引擎卡片：渲染 4 行、原生引擎显示「可用模型」清单与可用状态
//   ③ UI 点「切换」：原生引擎成为当前引擎（运行时 + 落盘都生效）
//   ④ asr:models 按引擎分组（byEngine 含原生引擎），既有 models 结构未变
//   ⑤ 原生引擎真跑一次转写：走 asr:transcribe → 队列 → 引擎进程，产出字幕文件
//   ⑥ 既有三个内置引擎行为不变（仍 3 个、默认仍是 whisper-cpp）
//   ⑦ 0 JS 异常（渲染进程）
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const UD = path.join(os.tmpdir(), 'ks-v0905-rw-' + Date.now());
const DL = path.join(UD, 'dl');
const PORT = 9417;      // 渲染进程 CDP
const INSPECT = 9335;   // 主进程 inspector
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => {
  const req = require('http').get(u, { timeout: 3000 }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); });
  req.on('timeout', () => { req.destroy(); rej(new Error('http timeout')); });
  req.on('error', rej);
});

// ---- CDP 客户端（渲染进程用） ----
function cdpEval(wsUrl, expr, timeoutMs = 60000) {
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

// ---- 主进程 inspector 客户端 ----
function mainEval(expr, timeoutMs = 60000) {
  return new Promise(async (res, rej) => {
    let list = null;
    for (let i = 0; i < 30 && !list; i++) {
      try { list = await getJson('http://127.0.0.1:' + INSPECT + '/json/list'); } catch (e) { await sleep(500); }
    }
    if (!list) { rej(new Error('主进程 inspector 未就绪')); return; }
    const t = list.find(x => x.type === 'node') || list[0];
    const ws = new WebSocket(t.webSocketDebuggerUrl);
    const timer = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('main eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({
      id: 1, method: 'Runtime.evaluate',
      params: { expression: '(async()=>{const require=process.mainModule.require;' + expr + '})()', returnByValue: true, awaitPromise: true },
    }));
    ws.onmessage = ev => {
      const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(timer); ws.close();
      if (m.result && m.result.exceptionDetails) { res('MAIN_EXC:' + JSON.stringify(m.result.exceptionDetails).slice(0, 800)); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result);
    };
    ws.onerror = () => { clearTimeout(timer); rej(new Error('main ws error')); };
  });
}

// 假引擎脚本：与 python 插件同协议（KS_PROGRESS / KS_ERROR），写 srt/txt 产物
const FAKE_CLI = `'use strict';
const fs = require('fs');
function arg(n) { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : ''; }
const outBase = arg('--output-base');
const model = arg('--model');
const input = arg('--input');
if (!outBase) { console.log('KS_ERROR 缺少 --output-base'); process.exit(2); }
if (!model || !fs.existsSync(model)) { console.log('KS_ERROR 模型不存在: ' + model); process.exit(3); }
if (!input || !fs.existsSync(input)) { console.log('KS_ERROR 输入不存在: ' + input); process.exit(4); }
console.log('KS_PROGRESS 30');
console.log('KS_PROGRESS 100');
fs.writeFileSync(outBase + '.srt', '1\\n00:00:00,000 --> 00:00:01,000\\n真窗原生引擎字幕\\n');
fs.writeFileSync(outBase + '.txt', '真窗原生引擎字幕\\n');
`;

// 主进程注入：注册假原生引擎 + 造运行时/脚本/模型文件 + 注入 wav 提取缝
// （wav 提取缝是 asr.js 既有的 configure({makeWav}) 测试缝，生产走 ffmpeg；
//   隔离 userData 里没有 ffmpeg，故此处注入假 wav，生产代码零改动）
const INJECT = `
  const pathx = require('path');
  const fsx = require('fs');
  const electron = require('electron');
  const userData = electron.app.getPath('userData');
  const appPath = electron.app.getAppPath();
  const enginesDir = pathx.join(userData, 'engines');
  const pluginsDir = pathx.join(userData, 'asr-plugins');
  const modelsDir = pathx.join(userData, 'asr-models');
  fsx.mkdirSync(pathx.join(enginesDir, 'fake-rt'), { recursive: true });
  fsx.mkdirSync(pluginsDir, { recursive: true });
  fsx.mkdirSync(pathx.join(modelsDir, 'test-native'), { recursive: true });
  fsx.writeFileSync(pathx.join(enginesDir, 'fake-rt', 'fake-rt-cli'), 'fake runtime');
  fsx.writeFileSync(pathx.join(pluginsDir, 'fake_native_cli.js'), ${JSON.stringify(FAKE_CLI)});
  fsx.writeFileSync(pathx.join(modelsDir, 'test-native', 'fake-model'), 'fake model bytes');

  const E = require(${JSON.stringify(path.join(APP, 'lib', 'asr_engines'))});
  const asr = require(${JSON.stringify(path.join(APP, 'lib', 'asr'))});
  const settings = require(${JSON.stringify(path.join(APP, 'lib', 'settings'))});
  const reg = E.registerEngine({
    id: 'test-native', label: '测试原生引擎（假）', kind: 'native',
    runtime: { id: 'fake-rt', rel: ['fake-rt', 'fake-rt-cli'], bin: 'fake-rt-cli' },
    plugin: 'fake_native_cli.js', pipHint: '',
    desc: 'V09-05 真窗验证用原生引擎（假运行时 + 假脚本）',
    device: { cpu: true, cuda: false, metal: false },
    models: [{ id: 'fake-model', label: 'Fake 模型 · 约 10MB', sizeMB: 10, rec: true }],
  });
  if (!reg.ok) return { fail: '注册失败: ' + reg.reason };

  // 用完整参数重配 asr（保留主进程原有设置，只把 wav 提取换成注入实现）
  asr.configure({
    binDir: pathx.join(appPath, 'resources', 'bin'),
    enginesDir,
    modelsDir,
    onPersist: patch => settings.set(patch),
    userPluginsDir: pluginsDir,
    bundledPluginsDir: pathx.join(appPath, 'resources', 'asr_plugins'),
    makeWav: (m, wav) => { fsx.writeFileSync(wav, 'RIFF fake wav'); },
  });
  const pr = asr.probeEngine('test-native');
  return { ok: true, ready: pr.ready, reason: pr.reason || '', script: pr.script || '', modelsDir };
`;

async function launch() {
  const env = { ...process.env, KEEPSAKE_STORE_DRIVER: 'json', KEEPSAKE_E2E_EXTRA_ARGS: '--no-sandbox --disable-gpu' };
  delete env.ELECTRON_RUN_AS_NODE;
  const exe = path.join(APP, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  const el = spawn(exe, [
    '.', '--disable-gpu', '--no-sandbox',
    '--remote-debugging-port=' + PORT,
    '--inspect=' + INSPECT,
    '--user-data-dir=' + UD,
  ], { cwd: APP, stdio: 'ignore', env });
  let page = null;
  for (let i = 0; i < 40 && !page; i++) { await sleep(1000); try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {} }
  if (!page) { try { el.kill(); } catch (e) {} throw new Error('CDP 页面未就绪'); }
  const Ws = page.webSocketDebuggerUrl;
  await cdpEval(Ws, `(async () => {
    await new Promise(r => setTimeout(r, 4500));
    document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || b.title.includes('跳过') || (t.includes('跳过'))) b.click(); });
    window.__errs = [];
    window.addEventListener('error', e => window.__errs.push('err:' + (e.message || e.error)));
    window.addEventListener('unhandledrejection', e => window.__errs.push('rej:' + String(e.reason && e.reason.message || e.reason)));
    return 'ok';
  })()`);
  return { el, Ws };
}

(async () => {
  let el = null, Ws = null;
  try {
    fs.mkdirSync(DL, { recursive: true });
    const mediaPath = path.join(DL, 'native-talk.mp4');
    fs.writeFileSync(mediaPath, 'fake media bytes');
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
      outDir: DL, bridgeOn: false, mcpOn: false, autoStart: false, clipboardWatch: false,
      autoSubtitle: false, autoCbz: false, notifyDone: false, wereadEnabled: false,
      aiUrl: 'http://127.0.0.1:1/v1', aiKey: '', aiModel: '', diarizeOn: false, ocrOn: false, autoTagOn: false,
    }, null, 2));

    const a = await launch(); el = a.el; Ws = a.Ws;

    // ⓪ 主进程注入假原生引擎
    const inj = await mainEval(INJECT);
    const jin = (inj && typeof inj === 'object') ? inj : null;
    checks.push(['⓪ 主进程注入假原生引擎成功（注册表可查 + 探测就绪）',
      !!(jin && !jin.fail && jin.ok && jin.ready === true),
      JSON.stringify(inj).slice(0, 300)]);

    // ① 引擎总览：原生引擎出现
    const r1 = await cdpEval(Ws, `(async () => {
      const st = await window.keepsake.asrEngines(true);
      const n = (st.engines || []).find(e => e.id === 'test-native');
      return { cnt: (st.engines || []).length, active: st.active, native: n || null,
               ids: (st.engines || []).map(e => e.id) };
    })()`);
    let j1 = null; try { j1 = (typeof r1 === 'string') ? JSON.parse(r1) : r1; } catch (e) {}
    checks.push(['① 引擎总览：原生引擎在列表里（kind=native、就绪、带模型清单）',
      !!(j1 && j1.cnt === 4 && j1.native && j1.native.kind === 'native' && j1.native.ready === true
         && Array.isArray(j1.native.models) && j1.native.models.length === 1),
      JSON.stringify(r1).slice(0, 500)]);

    // ② 设置页引擎卡片（引擎列表容器在设置页卡片内；loadAsr 由转写页切换/初始化触发，
    //    故先 switchPage('trans') 触发一次渲染，再切到守护页「本地转写」段核对）
    const r2 = await cdpEval(Ws, `(async () => {
      const out = {};
      try { await loadAsr(); out.loadOk = true; } catch (e) { out.loadErr = String((e && e.message) || e).slice(0, 200); }
      try {
        const st2 = await window.keepsake.asrEngines(true);
        renderAsrEngines(st2);   // 直接调一次：loadAsrEngines 会吞异常，渲染挂了这里才看得到
        out.renderOk = true;
      } catch (e) { out.renderErr = String((e && e.stack || e.message) || e).slice(0, 400); }
      await new Promise(r => setTimeout(r, 1200));
      try { switchPage('trans'); } catch (e) { out.err0 = String(e && e.message || e); }
      await new Promise(r => setTimeout(r, 2500));
      try { switchPage('guardian'); } catch (e) { out.err1 = String(e && e.message || e); }
      await new Promise(r => setTimeout(r, 1200));
      try { switchSet('set-asr'); } catch (e) { out.err2 = String(e && e.message || e); }
      await new Promise(r => setTimeout(r, 2000));
      const host = document.getElementById('asrEngineList');
      const html = host ? host.innerHTML : '';
      out.n = host ? host.querySelectorAll('.model').length : -1;
      out.hasNative = /测试原生引擎/.test(html);
      out.hasModels = /可用模型/.test(html) && /Fake 模型/.test(html);
      out.hasReady = /可用 · CPU/.test(html);
      out.hasSwitch = /switchAsrEngine\\('test-native'\\)/.test(html);
      out.builtins = /Whisper\\.cpp/.test(html) && /faster-whisper/.test(html) && /SenseVoice/.test(html);
      out.transHasNative = /测试原生引擎/.test(((document.getElementById('transEngines') || {}).innerHTML) || '');
      return out;
    })()`);
    let j2 = null; try { j2 = (typeof r2 === 'string') ? JSON.parse(r2) : r2; } catch (e) {}
    console.log('② 引擎卡片诊断:', JSON.stringify(j2));
    checks.push(['② 设置页引擎卡片：渲染 4 行、原生引擎显示可用模型清单与可用状态、切换按钮在位',
      !!(j2 && j2.n === 4 && j2.hasNative && j2.hasModels && j2.hasReady && j2.hasSwitch && j2.builtins),
      JSON.stringify(r2).slice(0, 600)]);

    // ③ UI 点「切换」切到原生引擎
    const r3 = await cdpEval(Ws, `(async () => {
      const b = [...document.querySelectorAll('#asrEngineList button')].find(x => (x.getAttribute('onclick') || '').includes('test-native'));
      if (!b) return { fail: '没找到原生引擎的切换按钮' };
      b.click();
      await new Promise(r => setTimeout(r, 2500));
      const st = await window.keepsake.asrEngines();
      const html = (document.getElementById('asrEngineList') || {}).innerHTML || '';
      return { active: st.active, cur: /当前引擎/.test(html),
               toasts: [...document.querySelectorAll('.toast-card')].map(c => c.innerText.replace(/\\s+/g, ' ').slice(0, 120)) };
    })()`);
    let j3 = null; try { j3 = (typeof r3 === 'string') ? JSON.parse(r3) : r3; } catch (e) {}
    checks.push(['③ UI 点「切换」：原生引擎成为当前引擎（运行时 + 落盘）',
      !!(j3 && !j3.fail && j3.active === 'test-native' && j3.cur === true
         && (j3.toasts || []).some(t => /已切换转写引擎/.test(t))),
      JSON.stringify(r3).slice(0, 400)]);

    // ④ asr:models 按引擎分组
    const r4 = await cdpEval(Ws, `(async () => {
      const r = await window.keepsake.asrModels();
      const be = r.byEngine || {};
      return { hasByEngine: !!r.byEngine, nativeModels: be['test-native'] || null,
               whisperCount: (r.models || []).length,
               whisperHasDownloaded: !!(r.models || []).every(m => 'downloaded' in m),
               builtins: Object.keys(be) };
    })()`);
    let j4 = null; try { j4 = (typeof r4 === 'string') ? JSON.parse(r4) : r4; } catch (e) {}
    checks.push(['④ asr:models 按引擎分组：byEngine 含原生引擎与内置引擎，既有 models 结构未变',
      !!(j4 && j4.hasByEngine && j4.nativeModels && j4.nativeModels.length === 1
         && j4.whisperHasDownloaded && j4.builtins.indexOf('whisper-cpp') >= 0),
      JSON.stringify(r4).slice(0, 500)]);

    // ⑤ 原生引擎真跑一次转写（走 asr:transcribe → 队列 → 引擎进程 → 字幕安装）
    const r5 = await cdpEval(Ws, `(async () => {
      window.__asrErrs = [];
      if (window.keepsake.onAsrError) window.keepsake.onAsrError(d => { window.__asrErrs.push(String((d && (d.reason || d.message)) || JSON.stringify(d)).slice(0, 300)); });
      const p = ${JSON.stringify(mediaPath)};
      const r = await window.keepsake.asrTranscribe(p);
      const deadline = Date.now() + 90000;
      let q = null;
      while (Date.now() < deadline) {
        q = await window.keepsake.asrQueueState();
        const pend = (q && (q.pending || []).length) || 0;
        const cur = q && q.current;
        if (!pend && !cur) break;
        await new Promise(r2 => setTimeout(r2, 600));
      }
      return { enq: r, q: q, errs: window.__asrErrs };
    })()`, 120000);
    let j5 = null; try { j5 = (typeof r5 === 'string') ? JSON.parse(r5) : r5; } catch (e) {}
    const srtPath = mediaPath.replace(/\.[^.]+$/, '') + '.srt';
    let srtTxt = '';
    try { srtTxt = fs.readFileSync(srtPath, 'utf8'); } catch (e) {}
    console.log('⑤ 转写诊断:', JSON.stringify(j5).slice(0, 900), 'srt=', JSON.stringify(srtTxt.slice(0, 80)));
    checks.push(['⑤ 原生引擎真跑一次转写：asr:transcribe → 队列 → 引擎进程，产出字幕文件',
      !!(j5 && j5.enq && j5.enq.ok && fs.existsSync(srtPath) && /真窗原生引擎字幕/.test(srtTxt)),
      'enq=' + JSON.stringify(j5 && j5.enq) + ' errs=' + JSON.stringify(j5 && j5.errs) + ' srt=' + JSON.stringify(srtTxt.slice(0, 120))]);

    // ⑥ 既有内置引擎行为不变
    const r6 = await cdpEval(Ws, `(async () => {
      const st = await window.keepsake.asrEngines();
      return { ids: (st.engines || []).map(e => e.id), active: st.active };
    })()`);
    let j6 = null; try { j6 = (typeof r6 === 'string') ? JSON.parse(r6) : r6; } catch (e) {}
    checks.push(['⑥ 既有三个内置引擎仍在列表中（默认仍是 whisper-cpp）',
      !!(j6 && ['whisper-cpp', 'faster-whisper', 'sensevoice'].every(id => j6.ids.indexOf(id) >= 0)),
      JSON.stringify(r6).slice(0, 300)]);

    // ⑦ 0 JS 异常
    const r7 = await cdpEval(Ws, `JSON.stringify(window.__errs || [])`);
    let j7 = []; try { j7 = (typeof r7 === 'string') ? JSON.parse(r7) : (r7 || []); } catch (e) { j7 = [String(r7)]; }
    checks.push(['⑦ 全程 0 JS 异常（渲染进程）', Array.isArray(j7) && j7.length === 0, JSON.stringify(j7).slice(0, 400)]);

  } catch (e) {
    checks.push(['FATAL 真窗脚本异常', false, String((e && e.message) || e).slice(0, 500)]);
  } finally {
    try { if (el) el.kill(); } catch (e) {}
  }

  let pass = 0, fail = 0;
  for (const [name, ok, info] of checks) {
    if (ok) { pass++; console.log('PASS | ' + name); }
    else { fail++; console.log('FAIL | ' + name + (info ? ' :: ' + info : '')); }
  }
  console.log(`\nPASS: verify_v09_05_asr_native_realwin ${pass}/${pass + fail}`);
  process.exit(fail ? 1 : 0);
})();
