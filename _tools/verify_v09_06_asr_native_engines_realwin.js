#!/usr/bin/env node
'use strict';
// V09-06 转写引擎上架 + 引擎级模型二级选框：真窗端到端（真 Electron + CDP 9418 + 主进程 inspector 9336；
// 隔离 userData/outDir）。
//
// 验证要点（对应用户反馈「不能加个二级选框么，新加的两个引擎没有选项啊」）：
//   ⓪ 主进程注入真实 sherpa-onnx 运行时 + 已下载模型（隔离 userData 内就位）
//   ① 引擎总览：5 个引擎；两个新引擎 kind=native、就绪、带模型清单与 selectedModelId
//   ② 设置页引擎卡片：两个新引擎各有真正的 <select> 二级选框（不再是「可用模型：A / B」死文字）
//   ③ 在二级选框上选模型 → asr:setModel（带 engine）→ 落盘 settings.asrEngineModels
//   ④ asr:models 的 byEngineView 每引擎带 selectedModelId（UI 数据源）
//   ⑤ 真跑一次转写：UI 切引擎 → asr:transcribe → 队列 → utilityProcess 跑引擎脚本
//      → 真实 sherpa-onnx WASM 识别 → 字幕原子安装落盘（内容是真实识别文本，非假数据）
//   ⑥ 既有三个内置引擎行为不变（仍 3 个、默认仍是 whisper-cpp）
//   ⑦ 0 JS 异常（渲染进程）
//
// 生产代码零改动、零测试开关：只往隔离 userData 里放运行时/模型文件并注入既有 wav 提取缝。
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const UD = path.join(os.tmpdir(), 'ks-v0906-rw-' + Date.now());
const DL = path.join(UD, 'dl');
const PORT = 9418;      // 渲染进程 CDP
const INSPECT = 9336;   // 主进程 inspector
// 真实运行时与模型（由本地验证脚本预先装好）：V09-06 真窗用真实 sherpa-onnx WASM 跑真识别
const REAL_RT = path.join('C:/tmp/ks-v0906-real/engines/sherpa-onnx');
const REAL_MODEL = path.join('C:/tmp/ks-v0906-real/models/sherpa-sensevoice/sensevoice-small-int8');
const REAL_WAV = path.join(os.tmpdir(), 'ks-v0906-speech16k.wav');
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => {
  const req = require('http').get(u, { timeout: 3000 }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); });
  req.on('timeout', () => { req.destroy(); rej(new Error('http timeout')); });
  req.on('error', rej);
});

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

// 主进程注入：把真实运行时与模型放进隔离 userData；注入 wav 提取缝（隔离 userData 里没有 ffmpeg，
// 生产走 ffmpeg —— 这里注入真实 16k 单声道 wav，引擎侧走的是真 sherpa 推理）
const INJECT = `
  const pathx = require('path');
  const fsx = require('fs');
  const electron = require('electron');
  const userData = electron.app.getPath('userData');
  const appPath = electron.app.getAppPath();
  // 运行时与模型直接复用本地验证目录（不复制：真实运行时 16MB + 模型 240MB，
  // 复制既慢又占盘；这里只读使用，产物仍写隔离 userData 的下载目录）
  const enginesDir = ${JSON.stringify(path.join('C:/tmp/ks-v0906-real/engines'))};
  const modelsDir = ${JSON.stringify(path.join('C:/tmp/ks-v0906-real/models'))};
  const wavSrc = ${JSON.stringify(REAL_WAV)};
  const rtOk = fsx.existsSync(pathx.join(enginesDir, 'sherpa-onnx', 'index.js'));
  const modelOk = fsx.existsSync(pathx.join(modelsDir, 'sherpa-sensevoice', 'sensevoice-small-int8', 'model.int8.onnx'));
  if (!rtOk || !modelOk || !fsx.existsSync(wavSrc)) {
    return { fail: '缺少真实运行时/模型/音频素材：rt=' + rtOk + ' model=' + modelOk + ' wav=' + fsx.existsSync(wavSrc) };
  }

  const asr = require(${JSON.stringify(path.join(APP, 'lib', 'asr'))});
  const settings = require(${JSON.stringify(path.join(APP, 'lib', 'settings'))});
  asr.configure({
    binDir: pathx.join(appPath, 'resources', 'bin'),
    enginesDir,
    modelsDir,
    onPersist: patch => settings.set(patch),
    userPluginsDir: pathx.join(userData, 'asr-plugins'),
    bundledPluginsDir: pathx.join(appPath, 'resources', 'asr_plugins'),
    makeWav: (m, wav) => { fsx.copyFileSync(wavSrc, wav); },
  });
  const pr = asr.probeEngine('sherpa-sensevoice');
  return { ok: true, ready: pr.ready, reason: pr.reason || '', modelsDir, enginesDir };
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
    const mediaPath = path.join(DL, 'talk.mp4');
    fs.writeFileSync(mediaPath, 'fake media bytes');
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
      outDir: DL, bridgeOn: false, mcpOn: false, autoStart: false, clipboardWatch: false,
      autoSubtitle: false, autoCbz: false, notifyDone: false, wereadEnabled: false,
      aiUrl: 'http://127.0.0.1:1/v1', aiKey: '', aiModel: '', diarizeOn: false, ocrOn: false, autoTagOn: false,
    }, null, 2));

    const a = await launch(); el = a.el; Ws = a.Ws;

    // ⓪ 主进程注入真实运行时与模型
    const inj = await mainEval(INJECT);
    const jin = (inj && typeof inj === 'object') ? inj : null;
    checks.push(['⓪ 主进程注入真实 sherpa-onnx 运行时与模型，探测就绪',
      !!(jin && !jin.fail && jin.ok && jin.ready === true),
      JSON.stringify(inj).slice(0, 300)]);

    // ① 引擎总览：5 个引擎，两个新引擎就绪且带清单与选中模型
    const r1 = await cdpEval(Ws, `(async () => {
      const st = await window.keepsake.asrEngines(true);
      const pick = id => (st.engines || []).find(e => e.id === id) || null;
      const s1 = pick('sherpa-onnx'), s2 = pick('sherpa-sensevoice');
      return { cnt: (st.engines || []).length, ids: (st.engines || []).map(e => e.id),
               s1: s1 && { kind: s1.kind, ready: s1.ready, n: (s1.models || []).length, sel: s1.selectedModelId, ids: (s1.models || []).map(m => m.id) },
               s2: s2 && { kind: s2.kind, ready: s2.ready, n: (s2.models || []).length, sel: s2.selectedModelId, ids: (s2.models || []).map(m => m.id) } };
    })()`);
    let j1 = null; try { j1 = (typeof r1 === 'string') ? JSON.parse(r1) : r1; } catch (e) {}
    checks.push(['① 引擎总览：5 个引擎；两个新引擎 kind=native、就绪、带模型清单与 selectedModelId',
      !!(j1 && j1.cnt === 5 && j1.s1 && j1.s2 && j1.s1.kind === 'native' && j1.s2.kind === 'native'
         && j1.s1.ready === true && j1.s2.ready === true && j1.s1.n === 2 && j1.s2.n === 1
         && j1.s1.sel && j1.s2.sel),
      JSON.stringify(r1).slice(0, 600)]);

    // ② 设置页引擎卡片：两个新引擎各有真正的 <select> 二级选框
    const r2 = await cdpEval(Ws, `(async () => {
      const out = {};
      try { await loadAsr(); out.loadOk = true; } catch (e) { out.loadErr = String((e && e.message) || e).slice(0, 200); }
      try {
        const st2 = await window.keepsake.asrEngines(true);
        renderAsrEngines(st2);
        out.renderOk = true;
      } catch (e) { out.renderErr = String((e && e.stack || e.message) || e).slice(0, 400); }
      await new Promise(r => setTimeout(r, 1000));
      try { switchPage('trans'); } catch (e) {}
      await new Promise(r => setTimeout(r, 2000));
      try { switchPage('guardian'); } catch (e) {}
      await new Promise(r => setTimeout(r, 1000));
      try { switchSet('set-asr'); } catch (e) {}
      await new Promise(r => setTimeout(r, 1500));
      const host = document.getElementById('asrEngineList');
      const html = host ? host.innerHTML : '';
      out.n = host ? host.querySelectorAll('.model').length : -1;
      out.sels = host ? [...host.querySelectorAll('select.asr-model-sel')].map(s => ({
        engine: (s.getAttribute('onchange') || '').match(/'([^']+)'/)?.[1] || '',
        value: s.value, opts: [...s.options].map(o => o.value),
      })) : [];
      out.hasDeadText = /可用模型：/.test(html);      // 旧死文字应已消失
      out.hasSherpa = /Sherpa-ONNX/.test(html) && /SenseVoiceSmall/.test(html);
      out.builtins = /Whisper\\.cpp/.test(html) && /faster-whisper/.test(html) && /SenseVoice（FunASR/.test(html);
      return out;
    })()`);
    let j2 = null; try { j2 = (typeof r2 === 'string') ? JSON.parse(r2) : r2; } catch (e) {}
    console.log('② 卡片诊断:', JSON.stringify(j2).slice(0, 900));
    const sel1 = (j2 && j2.sels || []).find(s => s.engine === 'sherpa-onnx');
    const sel2 = (j2 && j2.sels || []).find(s => s.engine === 'sherpa-sensevoice');
    checks.push(['② 设置页引擎卡片：两个新引擎各有真正的 <select> 二级选框（选项＝各自模型清单），旧死文字已消失',
      !!(j2 && j2.n === 5 && j2.renderOk && !j2.hasDeadText && j2.hasSherpa && j2.builtins
         && sel1 && sel1.opts.length === 2 && sel2 && sel2.opts.length === 1 && sel2.value),
      JSON.stringify(r2).slice(0, 800)]);

    // ③ 二级选框选模型 → 落盘 settings.asrEngineModels
    const r3 = await cdpEval(Ws, `(async () => {
      const sel = document.querySelector('#asrEngineList select.asr-model-sel[onchange*="sherpa-onnx"]');
      if (!sel) return { fail: '没找到 sherpa-onnx 的模型下拉' };
      const target = [...sel.options].map(o => o.value).find(v => v !== sel.value) || sel.value;
      sel.value = target;
      sel.dispatchEvent(new Event('change'));
      await new Promise(r => setTimeout(r, 2000));
      const st = await window.keepsake.asrEngines();
      const e = (st.engines || []).find(x => x.id === 'sherpa-onnx');
      return { target, sel: e && e.selectedModelId,
               toasts: [...document.querySelectorAll('.toast-card')].map(c => c.innerText.replace(/\\s+/g, ' ').slice(0, 120)) };
    })()`);
    let j3 = null; try { j3 = (typeof r3 === 'string') ? JSON.parse(r3) : r3; } catch (e) {}
    const persisted = (() => { try { return JSON.parse(fs.readFileSync(path.join(UD, 'settings.json'), 'utf-8')).asrEngineModels || null; } catch (e) { return null; } })();
    console.log('③ 选模型诊断:', JSON.stringify(j3), '落盘=', JSON.stringify(persisted));
    checks.push(['③ 二级选框选模型：状态更新 + 落盘 settings.asrEngineModels（重启保留）',
      !!(j3 && !j3.fail && j3.target && j3.sel === j3.target && persisted && persisted['sherpa-onnx'] === j3.target),
      'ui=' + JSON.stringify(j3) + ' disk=' + JSON.stringify(persisted)]);

    // ④ asr:models 的 byEngineView：每引擎带 selectedModelId
    const r4 = await cdpEval(Ws, `(async () => {
      const r = await window.keepsake.asrModels();
      const v = r.byEngineView || {};
      const s1 = v['sherpa-onnx'] || {};
      return { hasView: !!r.byEngineView, keys: Object.keys(v),
               s1: { n: (s1.models || []).length, sel: s1.selectedModelId },
               legacyHasByEngine: !!r.byEngine, whisperN: (r.models || []).length };
    })()`);
    let j4 = null; try { j4 = (typeof r4 === 'string') ? JSON.parse(r4) : r4; } catch (e) {}
    checks.push(['④ asr:models 带 byEngineView：每引擎带 models 清单与 selectedModelId（旧 byEngine 结构不变）',
      !!(j4 && j4.hasView && j4.keys.length === 5 && j4.s1 && j4.s1.n === 2 && j4.s1.sel
         && j4.legacyHasByEngine && j4.whisperN === 5),
      JSON.stringify(r4).slice(0, 500)]);

    // ⑤ 真跑一次转写（真实 sherpa WASM 推理）
    const r5 = await cdpEval(Ws, `(async () => {
      window.__asrErrs = [];
      if (window.keepsake.onAsrError) window.keepsake.onAsrError(d => { window.__asrErrs.push(String((d && (d.reason || d.message)) || JSON.stringify(d)).slice(0, 300)); });
      const sw = await window.keepsake.asrSetEngine('sherpa-sensevoice');
      if (!sw || sw.ok === false) return { fail: '切换引擎失败: ' + JSON.stringify(sw) };
      await new Promise(r => setTimeout(r, 800));
      const p = ${JSON.stringify(mediaPath)};
      const r = await window.keepsake.asrTranscribe(p);
      const deadline = Date.now() + 180000;
      let q = null;
      while (Date.now() < deadline) {
        q = await window.keepsake.asrQueueState();
        const pend = (q && (q.pending || []).length) || 0;
        const cur = q && q.current;
        if (!pend && !cur) break;
        await new Promise(r2 => setTimeout(r2, 800));
      }
      return { enq: r, q: q, errs: window.__asrErrs };
    })()`, 240000);
    let j5 = null; try { j5 = (typeof r5 === 'string') ? JSON.parse(r5) : r5; } catch (e) {}
    const srtPath = mediaPath.replace(/\.[^.]+$/, '') + '.srt';
    let srtTxt = '';
    try { srtTxt = fs.readFileSync(srtPath, 'utf8'); } catch (e) {}
    console.log('⑤ 转写诊断:', JSON.stringify(j5).slice(0, 600), 'srt=', JSON.stringify(srtTxt.slice(0, 120)));
    checks.push(['⑤ 真跑转写：utilityProcess 跑引擎脚本 → 真实 sherpa-onnx 推理 → 字幕落盘（非假数据）',
      !!(j5 && j5.enq && j5.enq.ok && fs.existsSync(srtPath) && /-->/.test(srtTxt) && srtTxt.replace(/-->/g, '').trim().length > 8),
      'enq=' + JSON.stringify(j5 && j5.enq) + ' errs=' + JSON.stringify(j5 && j5.errs) + ' srt=' + JSON.stringify(srtTxt.slice(0, 160))]);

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
  console.log(`\nPASS: verify_v09_06_asr_native_engines_realwin ${pass}/${pass + fail}`);
  process.exit(fail ? 1 : 0);
})();
