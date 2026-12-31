// V08-01 遗留收口：模型下载目录可配置 真窗端到端（真 Electron + CDP 9409，隔离 userData，不碰真实库/真实模型）
//   ① 启动清理修 bug：隔离 asr-models 里预置插件戳临时 wav（tmp-<ts>-<字母>.wav）/tmp-diar-* 启动后全被清掉；模型与普通文件不动
//   ② 设置页模型目录行：默认显示 asr-models 路径；UI pickModelsDir({dir,move:true})（跳过系统对话框）把旧模型（ggml-tiny.bin 稀疏 61MB + faster-whisper 子目录）搬到新目录：
//      文件真搬家、settings.json 落盘 asrModelsDir、#asrModelsDirInput 回填新目录、asrModels 返回新目录且模型仍可用、toast 提示
//   ③ 自定义模型目录放行「打开文件夹」：openFolder(新目录)=ok；越界目录仍被拒
//   ④ resetModelsDir({reset:true,move:true}) 搬回默认目录：设置洗回 ''、输入框回填默认目录、文件回到默认目录
//   ⑤ 再切到第二个自定义目录后重启应用：设置持久化生效（输入框/asrModels/modelsDir 都是新目录，模型已下载状态保持）
//   ⑥ 全程 0 JS 错
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const UD = path.join(os.tmpdir(), 'ks-modelsdir-rw-' + Date.now());
const DL = path.join(UD, 'dl');
const DEF_DIR = path.join(UD, 'asr-models');
const DIR_D = path.join(UD, 'models-D');
const DIR_E = path.join(UD, 'models-E');
const PORT = 9409;
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => {
  const req = http.get(u, { timeout: 3000 }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); });
  req.on('timeout', () => { req.destroy(); rej(new Error('http timeout')); });
  req.on('error', rej);
});
function cdpEval(wsUrl, expr, timeoutMs = 60000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close();
      if (m.result && m.result.exceptionDetails) { res('EVAL_EXC:' + JSON.stringify(m.result.exceptionDetails).slice(0, 800)); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result); };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}
async function launch() {
  const env = { ...process.env, KEEPSAKE_STORE_DRIVER: 'json', KEEPSAKE_E2E_EXTRA_ARGS: '--no-sandbox --disable-gpu' };
  delete env.ELECTRON_RUN_AS_NODE;
  const exe = path.join(APP, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
  const el = spawn(exe, ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD], { cwd: APP, stdio: 'ignore', env });
  let page = null;
  for (let i = 0; i < 40 && !page; i++) { await sleep(1000); try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {} }
  if (!page) { try { el.kill(); } catch (e) {} throw new Error('CDP 页面未就绪'); }
  const Ws = page.webSocketDebuggerUrl;
  await cdpEval(Ws, `(async () => {
    await new Promise(r => setTimeout(r, 4500));
    document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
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
    fs.mkdirSync(path.join(DEF_DIR, 'faster-whisper', 'small'), { recursive: true });
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
      outDir: DL, bridgeOn: false, mcpOn: false, autoStart: false, clipboardWatch: false,
      autoSubtitle: false, autoCbz: false, notifyDone: false, wereadEnabled: false, aiKey: '', aiUrl: '', aiModel: '',
      diarizeOn: false, ocrOn: false,
    }, null, 2));
    // 预置模型 + 崩溃残留临时件（真实命名：插件戳含字母 / diarize 临时件）
    const tinyF = path.join(DEF_DIR, 'ggml-tiny.bin');
    fs.writeFileSync(tinyF, Buffer.alloc(1024));
    fs.truncateSync(tinyF, 61 * 1024 * 1024);   // 稀疏 61MB，过 tiny 60MB 阈值（downloaded=true）
    fs.writeFileSync(path.join(DEF_DIR, 'faster-whisper', 'small', 'model.bin'), Buffer.alloc(2048));
    const leftovers = ['tmp-1798728079988-ab12cd.wav', 'tmp-diar-1798728079988-xy12.wav', 'tmp-diar-1798728079988-87ab.speakers.json'];
    for (const n of leftovers) fs.writeFileSync(path.join(DEF_DIR, n), Buffer.alloc(64));
    fs.writeFileSync(path.join(DEF_DIR, 'keep-me.txt'), 'keep');

    const a = await launch(); el = a.el; Ws = a.Ws;

    // ① 启动清理
    const cleanedTmp = leftovers.every(n => !fs.existsSync(path.join(DEF_DIR, n)));
    const keptModels = fs.existsSync(tinyF) && fs.existsSync(path.join(DEF_DIR, 'faster-whisper', 'small', 'model.bin')) && fs.existsSync(path.join(DEF_DIR, 'keep-me.txt'));
    checks.push(['① 启动清理修 bug：插件带字母戳 tmp-<ts>-<rand>.wav 与 tmp-diar-*.wav/.speakers.json 启动即清；模型与普通文件保留',
      cleanedTmp && keptModels]);

    // ② UI 改模型目录（搬迁切换）：先打开设置页确认默认展示
    const moveRaw = await cdpEval(Ws, `(async () => {
      window.__toasts = [];
      const _orig = window.toast;
      window.toast = function () { try { window.__toasts.push(String(arguments[0] || '')); } catch (e) {} return _orig.apply(this, arguments); };
      switchPage('settings');
      await new Promise(r => setTimeout(r, 600));
      const inp = document.getElementById('asrModelsDirInput');
      await loadAsr();
      await new Promise(r => setTimeout(r, 300));
      const before = inp ? inp.value : '';
      const r = await pickModelsDir({ dir: ${JSON.stringify(DIR_D)}, move: true });
      await new Promise(r => setTimeout(r, 400));
      const after = inp ? inp.value : '';
      const asr = await window.keepsake.asrModels();
      const tiny = (asr.models || []).find(m => m.id === 'tiny') || {};
      const outNew = await window.keepsake.openFolder(${JSON.stringify(DIR_D)});
      const outBad = await window.keepsake.openFolder(${JSON.stringify(UD)});
      return JSON.stringify({ before, r, after, asrDir: asr.modelsDir, tinyDl: tiny.downloaded, tinyPath: tiny.path, outNew, outBad, toasts: window.__toasts, errs: window.__errs || [] });
    })()`, 90000);
    console.log('搬迁:', moveRaw.slice(0, 1800));
    const mv = JSON.parse(moveRaw);
    const sDisk = JSON.parse(fs.readFileSync(path.join(UD, 'settings.json'), 'utf8'));
    const movedFilesOk = fs.existsSync(path.join(DIR_D, 'ggml-tiny.bin')) && !fs.existsSync(tinyF)
      && fs.existsSync(path.join(DIR_D, 'faster-whisper', 'small', 'model.bin'))
      && fs.existsSync(path.join(DEF_DIR, 'keep-me.txt'));
    checks.push(['② 设置页改模型目录（搬迁并切换）：默认目录回填正确；返回 ok 且 moved 含 ggml-tiny.bin+faster-whisper；文件真搬到新目录；settings.json 落盘 asrModelsDir；输入框回填新目录；asrModels 目录/模型路径/已下载状态跟随；toast 提示',
      mv.before === DEF_DIR && mv.r && mv.r.ok === true && mv.r.dir === DIR_D && Array.isArray(mv.r.moved) && mv.r.moved.includes('ggml-tiny.bin') && mv.r.moved.includes('faster-whisper')
      && movedFilesOk && sDisk.asrModelsDir === DIR_D && mv.after === DIR_D
      && mv.asrDir === DIR_D && mv.tinyDl === true && String(mv.tinyPath || '').startsWith(DIR_D)
      && Array.isArray(mv.toasts) && mv.toasts.some(t => /模型目录已切换到/.test(t) && /已搬迁 2 个模型条目/.test(t))
      && Array.isArray(mv.errs) && mv.errs.length === 0]);
    checks.push(['③ 自定义模型目录放行「打开文件夹」（openFolder 新目录 ok）；越界目录（userData 根）仍被拒',
      mv.outNew && mv.outNew.ok === true && mv.outBad && mv.outBad.ok === false]);

    // ④ 恢复默认（搬回）：直接带 move:true 调 preload（UI resetModelsDir 的弹框由主进程原生对话框处理，真窗不点原生框）
    const resetRaw = await cdpEval(Ws, `(async () => {
      const r = await window.keepsake.pickModelsDir({ reset: true, move: true });
      await loadAsr();
      await new Promise(r2 => setTimeout(r2, 500));
      const inp = document.getElementById('asrModelsDirInput');
      const asr = await window.keepsake.asrModels();
      return JSON.stringify({ r, after: inp ? inp.value : '', asrDir: asr.modelsDir, tinyDl: (asr.models || []).find(m => m.id === 'tiny').downloaded, errs: window.__errs || [] });
    })()`, 90000);
    console.log('恢复默认:', resetRaw.slice(0, 1200));
    const rs = JSON.parse(resetRaw);
    const sDisk2 = JSON.parse(fs.readFileSync(path.join(UD, 'settings.json'), 'utf8'));
    checks.push(['④ 恢复默认目录（搬迁并切换）：返回 ok/isDefault；设置洗回空串；输入框回填默认目录；模型文件搬回默认目录且仍为已下载',
      rs.r && rs.r.ok === true && rs.r.isDefault === true && Array.isArray(rs.r.moved) && rs.r.moved.includes('ggml-tiny.bin')
      && sDisk2.asrModelsDir === '' && rs.after === DEF_DIR && rs.asrDir === DEF_DIR && rs.tinyDl === true
      && fs.existsSync(tinyF) && !fs.existsSync(path.join(DIR_D, 'ggml-tiny.bin'))
      && Array.isArray(rs.errs) && rs.errs.length === 0]);

    // ⑤ 再切到 DIR_E（仅切换不搬也可，但用搬迁验证持久化），然后重启
    const toERaw = await cdpEval(Ws, `(async () => {
      const r = await window.keepsake.pickModelsDir({ dir: ${JSON.stringify(DIR_E)}, move: true });
      return JSON.stringify({ r });
    })()`, 90000);
    const toE = JSON.parse(toERaw);
    const errsBeforeKill = JSON.parse(await cdpEval(Ws, `JSON.stringify(window.__errs || [])`));
    try { el.kill(); } catch (e) {}
    el = null;
    await sleep(2500);
    // 重启（同一隔离 UD）：设置持久化
    const b = await launch(); el = b.el; Ws = b.Ws;
    const bootRaw = await cdpEval(Ws, `(async () => {
      switchPage('settings');
      await new Promise(r => setTimeout(r, 700));
      await loadAsr();
      await new Promise(r => setTimeout(r, 400));
      const inp = document.getElementById('asrModelsDirInput');
      const asr = await window.keepsake.asrModels();
      const tiny = (asr.models || []).find(m => m.id === 'tiny') || {};
      return JSON.stringify({ inp: inp ? inp.value : '', asrDir: asr.modelsDir, tinyDl: tiny.downloaded, tinyPath: tiny.path, errs: window.__errs || [] });
    })()`, 60000);
    console.log('重启后:', bootRaw);
    const bo = JSON.parse(bootRaw);
    checks.push(['⑤ 重启持久化：再次启动后输入框/asrModels.modelsDir 仍为第二个自定义目录，模型已下载状态与路径保持；切换前 0 JS 错',
      toE.r && toE.r.ok === true && toE.r.dir === DIR_E
      && bo.inp === DIR_E && bo.asrDir === DIR_E && bo.tinyDl === true && String(bo.tinyPath || '').startsWith(DIR_E)
      && Array.isArray(bo.errs) && bo.errs.length === 0
      && Array.isArray(errsBeforeKill) && errsBeforeKill.length === 0]);
    checks.push(['⑥ 全程 0 JS 异常', Array.isArray(bo.errs) && bo.errs.length === 0]);
  } catch (e) {
    console.log('异常: ' + (e && e.stack || e));
    checks.push(['异常中断: ' + String(e && e.message || e), false]);
  } finally {
    try { if (el) el.kill(); } catch (e) {}
    let pass = 0;
    for (const [name, ok] of checks) { console.log((ok ? 'PASS ' : 'FAIL ') + name); if (ok) pass++; }
    console.log('\n' + pass + '/' + checks.length + ' 通过');
    setTimeout(() => { try { fs.rmSync(UD, { recursive: true, force: true, maxRetries: 8, retryDelay: 400 }); } catch (e) {} process.exit(pass === checks.length ? 0 : 1); }, 2000);
  }
})();
