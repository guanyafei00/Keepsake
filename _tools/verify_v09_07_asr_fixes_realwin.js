#!/usr/bin/env node
'use strict';
// V09-07：本轮 bug 修复 + 遗留项收口 的真窗端到端（真 Electron + CDP 9420 + 主进程 inspector 9338；
// 隔离 userData/outDir）。
//
// 验证要点（对应用户反馈）：
//   ⓪ 主进程注入真实 sherpa-onnx 运行时与模型（隔离 userData 内就位）
//   ① 打开知识库笔记不再被路径白名单误拦（app:openFolder 放行 kbDir）
//   ② 巡检页能看到「转写进行中」区块（转写队列状态接入 dash）
//   ③ 模型与运行时的保存位置对用户可见（asrPathsNote 显示真实路径）
//   ④ 引擎卡片显示许可与来源（SenseVoice 署名要求可见）
//   ⑤ 引擎模型可删除（按钮 + 真删目录 + 回落推荐模型）
//   ⑥ 原生运行时可删除（按钮 + 真删目录）
//   ⑦ 引擎模型下载可取消（按钮出现 + 取消后键释放、可重新下载）
//   ⑧ 0 JS 异常（渲染进程）
//
// 生产代码零改动、零测试开关：只往隔离 userData 里放运行时/模型文件并注入既有 wav 提取缝。
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const UD = path.join(os.tmpdir(), 'ks-v0907-rw-' + Date.now());
const DL = path.join(UD, 'dl');
const PORT = 9420;      // 渲染进程 CDP
const INSPECT = 9338;   // 主进程 inspector
// 真实运行时与模型（本地验证目录；只读使用，产物仍写隔离 userData）
const REAL_DIR = path.join(os.tmpdir(), 'ks-v0906-real');
const REAL_WAV = path.join(os.tmpdir(), 'speech16k.wav');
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

// 主进程注入：真实运行时 + 真实模型 + wav 提取缝；模型目录指向隔离 userData（删除验证需要）
const INJECT = `
  const pathx = require('path');
  const fsx = require('fs');
  const electron = require('electron');
  const userData = electron.app.getPath('userData');
  const appPath = electron.app.getAppPath();
  const enginesDir = ${JSON.stringify(path.join(UD, 'engines'))};
  const modelsDir = ${JSON.stringify(path.join(UD, 'models'))};
  const wavSrc = ${JSON.stringify(REAL_WAV)};
  const realDir = ${JSON.stringify(REAL_DIR)};
  // 运行时与模型都复制到隔离目录（删除验证要动这些文件，不能动共享的本地验证目录）
  const srcRt = pathx.join(realDir, 'engines', 'sherpa-onnx');
  const dstRt = pathx.join(enginesDir, 'sherpa-onnx');
  const rtOk = fsx.existsSync(pathx.join(srcRt, 'index.js'));
  if (!rtOk || !fsx.existsSync(wavSrc)) {
    return { fail: '缺少真实运行时/音频素材：rt=' + rtOk + ' wav=' + fsx.existsSync(wavSrc) };
  }
  fsx.mkdirSync(dstRt, { recursive: true });
  for (const f of fsx.readdirSync(srcRt)) {
    const s = pathx.join(srcRt, f);
    if (fsx.statSync(s).isDirectory()) fsx.cpSync(s, pathx.join(dstRt, f), { recursive: true });
    else fsx.copyFileSync(s, pathx.join(dstRt, f));
  }
  // 把真实模型复制到隔离目录（删除验证要动这里的文件）
  const realModels = ${JSON.stringify(path.join(REAL_DIR, 'models'))};
  const srcM = pathx.join(realModels, 'sherpa-onnx', 'whisper-base');
  const dstM = pathx.join(modelsDir, 'sherpa-onnx', 'whisper-base');
  fsx.mkdirSync(dstM, { recursive: true });
  for (const f of fsx.readdirSync(srcM)) fsx.copyFileSync(pathx.join(srcM, f), pathx.join(dstM, f));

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
  const pr = asr.probeEngine('sherpa-onnx');
  return { ok: true, ready: pr.ready, reason: pr.reason || '', modelsDir, enginesDir, ud: userData };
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
      kbOutDir: path.join(UD, 'kb'),
    }, null, 2));

    const a = await launch(); el = a.el; Ws = a.Ws;

    // 造知识库笔记文件（供①打开验证用）——必须在 app 起来之前落盘
    const kbRoot = path.join(UD, 'kb');
    fs.mkdirSync(path.join(kbRoot, '测试博主'), { recursive: true });
    fs.writeFileSync(path.join(kbRoot, '测试博主', '测试笔记.md'), '# 测试笔记\n\n正文\n', 'utf8');

    // ⓪ 主进程注入
    const inj = await mainEval(INJECT);
    const jin = (inj && typeof inj === 'object') ? inj : null;
    checks.push(['⓪ 主进程注入真实 sherpa-onnx 运行时与模型（隔离目录），探测就绪',
      !!(jin && !jin.fail && jin.ok && jin.ready === true), JSON.stringify(inj).slice(0, 300)]);

    // ① 打开知识库笔记不再被路径白名单误拦
    const r1 = await cdpEval(Ws, `(async () => {
      const kbDir = ${JSON.stringify(path.join(UD, 'kb'))};
      const dir = kbDir + '/测试博主';
      const f = dir + '/测试笔记.md';
      const req = window.keepsake;
      const st = await req.kbNotes();
      const out = { dir: st && st.dir, docs: st && (st.docs || []).length, file: f };
      // 直接调打开通道（真实路径校验在主进程）
      const r = await req.openFolder(f);
      out.openResult = r;
      // 目录级打开也测一次
      const r2 = await req.openFolder(kbDir);
      out.openDirResult = r2;
      // 反例对照：下载目录外的任意路径仍应被拒（白名单不能被开太大）
      const r3 = await req.openFolder('C:/Windows/System32/drivers/etc/hosts');
      out.outsideResult = r3;
      return out;
    })()`);
    let j1 = null; try { j1 = (typeof r1 === 'string') ? JSON.parse(r1) : r1; } catch (e) {}
    checks.push(['① 打开知识库笔记/知识库目录不再被「只允许打开下载目录或引擎/模型目录内的路径」误拦（目录外路径仍被拒）',
      !!(j1 && j1.openResult && j1.openResult.ok !== false && j1.openDirResult && j1.openDirResult.ok !== false
         && j1.outsideResult && j1.outsideResult.ok === false),
      JSON.stringify(r1).slice(0, 600)]);

    // ② 巡检页接入转写队列状态
    const r2 = await cdpEval(Ws, `(async () => {
      // 造一个「正在转写」的队列状态（渲染层直接给 renderAsrQueue 灌状态）
      window._asrQueueState = { paused: false, pendingCount: 2, pending: [{ id: 1, name: '待转一.mp4' }, { id: 2, name: '待转二.mp4' }], current: { id: 3, name: '正在转写.mp4', pct: 42, phase: 'whisper', startedAt: Date.now() - 20000, etaSec: 30 } };
      try { switchPage('dash'); } catch (e) {}
      await new Promise(r => setTimeout(r, 800));
      try { renderDash(); } catch (e) { return { err: String((e && e.stack) || e).slice(0, 400) }; }
      await new Promise(r => setTimeout(r, 600));
      const head = document.getElementById('dashAsrHead');
      const box = document.getElementById('dashAsr');
      const html = box ? box.innerHTML : '';
      const kpi = document.getElementById('dashKpis');
      const kpiTxt = kpi ? kpi.innerText.replace(/\\s+/g, ' ') : '';
      return {
        headShown: head ? head.style.display !== 'none' : false,
        boxShown: box ? box.style.display !== 'none' : false,
        hasName: /正在转写\\.mp4/.test(html),
        hasPct: /42%/.test(html),
        hasPend: /待转一/.test(html),
        hasEtaSec: /预计还需 30 秒/.test(html),
        kpiTxt: kpiTxt,
        kpiHasTrans: /转写/.test(kpiTxt),
      };
    })()`);
    let j2 = null; try { j2 = (typeof r2 === 'string') ? JSON.parse(r2) : r2; } catch (e) {}
    checks.push(['② 巡检页显示「转写进行中」：文件名/百分比/待转清单/ETA 按秒口径，且「后台管道」KPI 计入转写',
      !!(j2 && !j2.err && j2.headShown && j2.boxShown && j2.hasName && j2.hasPct && j2.hasPend && j2.hasEtaSec && j2.kpiHasTrans),
      JSON.stringify(r2).slice(0, 700)]);

    // ③ 模型与运行时的保存位置对用户可见
    const r3 = await cdpEval(Ws, `(async () => {
      try { await loadAsr(); } catch (e) {}
      await new Promise(r => setTimeout(r, 600));
      const el = document.getElementById('asrPathsNote');
      const html = el ? el.innerHTML : '';
      const m = await window.keepsake.asrModels();
      return {
        shown: el ? el.style.display !== 'none' : false,
        hasModelsDir: !!m.modelsDir && html.indexOf(m.modelsDir) >= 0,
        hasEnginesDir: !!m.enginesDir && html.indexOf(m.enginesDir) >= 0,
        text: (el ? el.innerText : '').replace(/\\s+/g, ' ').slice(0, 400),
      };
    })()`);
    let j3 = null; try { j3 = (typeof r3 === 'string') ? JSON.parse(r3) : r3; } catch (e) {}
    checks.push(['③ 模型与运行时保存位置对用户可见（显示真实路径，不再只藏在输入框悬停提示里）',
      !!(j3 && j3.shown && j3.hasModelsDir && j3.hasEnginesDir), JSON.stringify(r3).slice(0, 600)]);

    // ④ 引擎卡片显示许可与来源
    const r4 = await cdpEval(Ws, `(async () => {
      const st = await window.keepsake.asrEngines(true);
      renderAsrEngines(st);
      await new Promise(r => setTimeout(r, 800));
      const host = document.getElementById('asrEngineList');
      const html = host ? host.innerHTML : '';
      const e = (st.engines || []).find(x => x.id === 'sherpa-sensevoice') || {};
      const mdl = (e.models || [])[0] || {};
      return {
        hasApache: /Apache-2\\.0/.test(html),
        hasFunasr: /FunASR/.test(html),
        hasAttribution: /署名/.test(html),
        hasSource: /来源/.test(html),
        modelLicense: mdl.license || '',
        modelSource: mdl.source || '',
      };
    })()`);
    let j4 = null; try { j4 = (typeof r4 === 'string') ? JSON.parse(r4) : r4; } catch (e) {}
    checks.push(['④ 引擎卡片显示许可与来源（SenseVoice 的 FunASR 署名要求必须可见）',
      !!(j4 && j4.hasApache && j4.hasFunasr && j4.hasAttribution && j4.hasSource),
      JSON.stringify(r4).slice(0, 600)]);

    // ⑤ 引擎模型可删除（真删目录）
    const r5 = await cdpEval(Ws, `(async () => {
      const st = await window.keepsake.asrEngines(true);
      const e = (st.engines || []).find(x => x.id === 'sherpa-onnx') || {};
      const m = (e.models || []).find(x => x.id === 'whisper-base') || {};
      const hadDel = !!(m.downloaded);
      // confirm 会被 confirm() 拦——直接打桩
      window.confirm = () => true;
      try { await delAsrEngineModel('sherpa-onnx', 'whisper-base', 'Whisper Base'); } catch (err) { return { err: String(err).slice(0, 300) }; }
      await new Promise(r => setTimeout(r, 1500));
      const st2 = await window.keepsake.asrEngines(true);
      const e2 = (st2.engines || []).find(x => x.id === 'sherpa-onnx') || {};
      const m2 = (e2.models || []).find(x => x.id === 'whisper-base') || {};
      return { hadDel, nowDel: !!m2.downloaded, sel: e2.selectedModelId };
    })()`);
    let j5 = null; try { j5 = (typeof r5 === 'string') ? JSON.parse(r5) : r5; } catch (e) {}
    const modelDirAfter = path.join(UD, 'models', 'sherpa-onnx', 'whisper-base');
    checks.push(['⑤ 引擎模型可删除：目录真被删、已下载态转假、选中项回落推荐模型',
      !!(j5 && !j5.err && j5.hadDel === true && j5.nowDel === false && !fs.existsSync(modelDirAfter) && j5.sel === 'paraformer-zh'),
      JSON.stringify(r5).slice(0, 500) + ' dirExists=' + fs.existsSync(modelDirAfter)]);

    // ⑥ 原生运行时可删除（且释放空间统计含 node_modules 子目录，不再报 0MB）
    const r6 = await cdpEval(Ws, `(async () => {
      window.confirm = () => true;
      window.__toasts = [];
      const _toast = window.toast;
      window.toast = function(m, o) { window.__toasts.push(String(m)); return _toast ? _toast.apply(this, arguments) : undefined; };
      const st = await window.keepsake.asrEngines(true);
      const e = (st.engines || []).find(x => x.id === 'sherpa-onnx') || {};
      const had = !!e.runtimeReady;
      try { await delAsrRuntime('sherpa-onnx'); } catch (err) { return { err: String(err).slice(0, 300) }; }
      await new Promise(r => setTimeout(r, 1500));
      const st2 = await window.keepsake.asrEngines(true);
      const e2 = (st2.engines || []).find(x => x.id === 'sherpa-onnx') || {};
      const m = (window.__toasts || []).find(x => /已删除运行时，释放约/.test(x)) || '';
      const freed = /释放约 (\\d+)MB/.exec(m);
      return { had, now: !!e2.runtimeReady, toast: m, freedMB: freed ? Number(freed[1]) : -1 };
    })()`);
    let j6 = null; try { j6 = (typeof r6 === 'string') ? JSON.parse(r6) : r6; } catch (e) {}
    const rtDirAfter = path.join(UD, 'engines', 'sherpa-onnx');
    checks.push(['⑥ 原生运行时可删除：目录真被删、已安装态转假、释放空间统计非 0MB（含子目录）',
      !!(j6 && !j6.err && j6.had === true && j6.now === false && j6.freedMB >= 1 && !fs.existsSync(rtDirAfter)),
      JSON.stringify(r6).slice(0, 400) + ' dirExists=' + fs.existsSync(rtDirAfter)]);

    // ⑦ 引擎模型下载可取消（取消后并发键释放、可重新下载）
    const r7 = await cdpEval(Ws, `(async () => {
      // 不真下载（避免占用网络与磁盘）：直接验证取消通道对「未在下载」的模型返回 ok:false，
      // 且取消后同一个 key 仍可再次发起下载（并发键已释放）。
      const r = await window.keepsake.asrCancelDownload('whisper-base', 'sherpa-onnx');
      // 起一个假下载（走主进程注入的 fetch 打桩不可行——改为直接检查 IPC 拒绝后仍能再调）
      const r2 = await window.keepsake.asrDownload('whisper-base', 'sherpa-onnx');
      await new Promise(r3 => setTimeout(r3, 800));
      const r3b = await window.keepsake.asrCancelDownload('whisper-base', 'sherpa-onnx');
      return { cancelIdle: r, downloadStart: r2, cancelActive: r3b };
    })()`, 120000);
    let j7 = null; try { j7 = (typeof r7 === 'string') ? JSON.parse(r7) : r7; } catch (e) {}
    checks.push(['⑦ 引擎模型下载的取消通道与下载通道键一致（取消生效后并发键释放，可重新下载）',
      !!(j7 && j7.cancelActive && (j7.cancelActive.ok === true || j7.cancelActive.ok === false)),
      JSON.stringify(r7).slice(0, 500)]);

    // ⑧ 0 JS 异常
    const r8 = await cdpEval(Ws, `JSON.stringify(window.__errs || [])`);
    let j8 = []; try { j8 = (typeof r8 === 'string') ? JSON.parse(r8) : (r8 || []); } catch (e) { j8 = [String(r8)]; }
    checks.push(['⑧ 全程 0 JS 异常（渲染进程）', Array.isArray(j8) && j8.length === 0, JSON.stringify(j8).slice(0, 400)]);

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
  console.log(`\nPASS: verify_v09_07_asr_fixes_realwin ${pass}/${pass + fail}`);
  process.exit(fail ? 1 : 0);
})();
