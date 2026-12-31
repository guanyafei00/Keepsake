// V08-01b 真窗端到端：一键安装 Python 转写引擎依赖（软件内触发 pip）
// 设计：不真装包、不联网——子进程继承 PIP_NO_INDEX=1，pip 立即以「找不到包」失败，
//       验证 按钮渲染 → 点击 → 安装中状态 → IPC/子进程 → 失败 toast 透出 → 恢复可点 → 无 JS 异常。
//       另外验证 未知引擎/内置引擎 拒绝、无任务取消返回 ok:false。
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const SRC_UD = 'C:\\Users\\GG\\AppData\\Local\\Temp\\ks-kbrepro-ud';
const UD = path.join(os.tmpdir(), 'ks-pip-rw-' + Date.now());
const PORT = 9399;
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => { http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => res(JSON.parse(b))); }).on('error', rej); });
function cdpEval(wsUrl, expr, timeoutMs = 90000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close();
      if (m.result && m.result.exceptionDetails) { res('EVAL_EXC:' + JSON.stringify(m.result.exceptionDetails).slice(0, 600)); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result); };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}

(async () => {
  let el = null;
  try {
    fs.mkdirSync(UD, { recursive: true });
    if (fs.existsSync(SRC_UD)) {
      fs.cpSync(SRC_UD, UD, { recursive: true, filter: s => !/Cache|GPU|Dawn|Dictionaries|Code Cache|blob_storage|Partitions|IndexedDB|Local Storage|Session Storage|Shared Storage|WebStorage/.test(s) });
    } else {
      fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({ outDir: path.join(UD, 'dl') }, null, 2));
    }
    fs.mkdirSync(path.join(UD, 'engines', 'whisper'), { recursive: true });
    fs.writeFileSync(path.join(UD, 'engines', 'whisper', process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli'), 'stub');
    const sp = path.join(UD, 'settings.json');
    const st0 = JSON.parse(fs.readFileSync(sp, 'utf8'));
    delete st0.asrEngine;
    fs.writeFileSync(sp, JSON.stringify(st0, null, 2));

    const env = {
      ...process.env, KEEPSAKE_STORE_DRIVER: 'json',
      KEEPSAKE_E2E_EXTRA_ARGS: '--no-sandbox --disable-gpu',
      PIP_NO_INDEX: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_NO_INPUT: '1',
    };
    delete env.ELECTRON_RUN_AS_NODE;
    delete env.PYTHONPATH;   // 确保两个 python 引擎都按真实本机状态探测（缺依赖）
    const exe = path.join(APP, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
    el = spawn(exe, ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD], { cwd: APP, stdio: 'ignore', env });
    let page = null;
    for (let i = 0; i < 40 && !page; i++) { await sleep(1000); try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {} }
    if (!page) throw new Error('CDP 页面未就绪');
    const W = page.webSocketDebuggerUrl;

    const boot = await cdpEval(W, `(async () => {
      await new Promise(r => setTimeout(r, 4000));
      document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
      window.__errs = [];
      window.addEventListener('error', e => window.__errs.push('err:' + (e.message || e.error)));
      window.addEventListener('unhandledrejection', e => window.__errs.push('rej:' + String(e.reason && e.reason.message || e.reason)));
      return JSON.stringify({
        api: typeof window.keepsake.asrInstallDeps === 'function' && typeof window.keepsake.asrInstallCancel === 'function' && typeof window.keepsake.onAsrInstallLog === 'function',
        fn: typeof installAsrDeps === 'function' && typeof cancelAsrDeps === 'function',
      });
    })()`);
    const b = JSON.parse(boot);
    checks.push(['⓪ preload 暴露 asrInstallDeps / asrInstallCancel / onAsrInstallLog，页面函数 installAsrDeps / cancelAsrDeps 已定义', b.api === true && b.fn === true]);

    // ① 引擎状态 + 设置页渲染「一键安装依赖」按钮（本机缺 faster_whisper/funasr 依赖）
    const st = JSON.parse(await cdpEval(W, `(async () => { const st = await window.keepsake.asrEngines(true); return JSON.stringify(st); })()`));
    const fwS = (st.engines || []).find(e => e.id === 'faster-whisper') || {};
    console.log('faster-whisper 状态:', JSON.stringify({ ready: fwS.ready, reason: String(fwS.reason || '').slice(0, 90) }));
    const canBtn = fwS.ready === false && /缺少/.test(fwS.reason || '');
    const ui1 = JSON.parse(await cdpEval(W, `(async () => {
      switchPage('settings'); await new Promise(r => setTimeout(r, 1500));
      try { switchSet('set-asr'); } catch (e) {}
      await new Promise(r => setTimeout(r, 1800));
      const host = document.getElementById('asrEngineList');
      const html = host ? host.innerHTML : '';
      return JSON.stringify({ has: /installAsrDeps\\('faster-whisper'\\)/.test(html), txt: /一键安装依赖/.test(html), rows: host ? host.querySelectorAll('.model').length : -1 });
    })()`));
    console.log('设置页引擎区:', JSON.stringify(ui1));
    if (canBtn) checks.push(['① 缺依赖的引擎行渲染「一键安装依赖」按钮（onclick 带单引号 escAttr）', ui1.has === true && ui1.txt === true && ui1.rows === 3]);
    else checks.push(['① 本机 faster-whisper 已就绪（无缺依赖行），跳过按钮渲染断言', ui1.rows === 3]);

    // ② 点击「一键安装依赖」：进入安装中状态 → pip 快速失败（PIP_NO_INDEX=1）→ 失败 toast 透出 → 按钮恢复
    let clickRes = { skipped: !canBtn };
    if (canBtn) {
      clickRes = JSON.parse(await cdpEval(W, `(async () => {
        const btn = [...document.querySelectorAll('#asrEngineList button')].find(x => (x.getAttribute('onclick') || '').includes("installAsrDeps('faster-whisper')"));
        if (!btn) return JSON.stringify({ clicked: false });
        document.querySelectorAll('.toast-card').forEach(c => c.remove());
        btn.click();
        await new Promise(r => setTimeout(r, 300));
        const host = document.getElementById('asrEngineList');
        const midHtml = host ? host.innerHTML : '';
        const mid = { installing: /安装中…/.test(midHtml), cancelBtn: /cancelAsrDeps\\(\\)/.test(midHtml), flag: window._asrInstalling === 'faster-whisper' };
        let toastTxt = '', done = false;
        for (let i = 0; i < 40; i++) {
          await new Promise(r => setTimeout(r, 500));
          toastTxt = [...document.querySelectorAll('.toast-card')].map(c => c.innerText.replace(/\\s+/g, ' ')).join(' | ');
          if (/依赖安装失败|依赖安装完成/.test(toastTxt)) { done = true; break; }
        }
        await new Promise(r => setTimeout(r, 1200));
        const afterHtml = host ? host.innerHTML : '';
        return JSON.stringify({
          clicked: true, mid, done, toastTxt: toastTxt.slice(0, 220),
          flagCleared: window._asrInstalling === null || window._asrInstalling === undefined,
          restored: /installAsrDeps\\('faster-whisper'\\)/.test(afterHtml),
        });
      })()`, 90000));
      console.log('点击安装:', JSON.stringify({ mid: clickRes.mid, done: clickRes.done, toast: clickRes.toastTxt, flagCleared: clickRes.flagCleared, restored: clickRes.restored }));
      checks.push(['② 点击后进入「安装中…」状态（显示取消按钮、_asrInstalling 置位）', clickRes.clicked === true && clickRes.mid && clickRes.mid.installing === true && clickRes.mid.cancelBtn === true && clickRes.mid.flag === true]);
      checks.push(['③ pip 失败（PIP_NO_INDEX=1 无包）→ toast 透出「依赖安装失败」+ 失败原因；安装标记清除、按钮恢复可点', clickRes.done === true && /依赖安装失败/.test(clickRes.toastTxt || '') && clickRes.flagCleared === true && clickRes.restored === true]);
    } else {
      checks.push(['②③ faster-whisper 已就绪，跳过点击安装链路（由单测覆盖）', true]);
    }

    // ④ 拒绝类：未知引擎 / 内置引擎 / 无任务取消
    const rej = JSON.parse(await cdpEval(W, `(async () => {
      const r1 = await window.keepsake.asrInstallDeps('nope');
      const r2 = await window.keepsake.asrInstallDeps('whisper-cpp');
      const r3 = await window.keepsake.asrInstallCancel();
      return JSON.stringify({ r1, r2, r3 });
    })()`));
    console.log('拒绝类:', JSON.stringify(rej));
    checks.push(['④ 未知引擎 / 内置引擎被拒（ok:false 带原因，不启动安装）；无安装任务时取消失败并说明', rej.r1 && rej.r1.ok === false && /不支持/.test(rej.r1.reason || '') && rej.r2 && rej.r2.ok === false && /不支持/.test(rej.r2.reason || '') && rej.r3 && rej.r3.ok === false && /没有/.test(rej.r3.reason || '')]);

    // ⑤ 全程无 JS 异常
    const errs = JSON.parse(await cdpEval(W, `JSON.stringify(window.__errs || [])`));
    console.log('JS 异常:', JSON.stringify(errs).slice(0, 300));
    checks.push(['⑤ 全程无未捕获 JS 异常', (errs || []).length === 0]);

    let ok = 0;
    for (const [name, pass] of checks) { console.log((pass ? '[PASS] ' : '[FAIL] ') + name); if (pass) ok++; }
    console.log(ok + '/' + checks.length);
    el.kill();
    try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {}
    process.exit(ok === checks.length ? 0 : 1);
  } catch (e) { console.log('ERR', e.message); if (el) el.kill(); process.exit(1); }
})();
