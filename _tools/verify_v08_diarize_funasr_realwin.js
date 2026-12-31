// V08-03b 真实 FunASR 说话人分离 真窗端到端（真 Electron + CDP 9407；UD 放 D 盘隔离，不碰真实用户目录/真实库）：
//   依赖环境变量（找不到就不跑）：
//     KS_DIARIZE_PY     = 装有 funasr 的 python.exe（本机：v0.8-w1/bench/venv/Scripts/python.exe）
//     KS_DIARIZE_MODELS = 已下载好的 FunASR 模型目录（paraformer-zh + fsmn-vad + ct-punc + cam++，约 2.2GB）
//     KS_DIARIZE_WAV    = 双人对话 16k wav（本机：v0.8-w1/diarize-bench/dialog.wav）
//   ① 真实 probe：settingsSetDiarize(true) → probe.ok=true（走真 funasr）；diarizeOn 落盘
//   ② subDiarize 真实跑完：2 位说话人；4 句台词按时间重叠对齐应为 SPK0/SPK1/SPK0/SPK1（A/B 两音色交替）
//   ③ 打开字幕工作台：下拉显示说话人1/2，改名 SPK0→小明 落盘
//   ④ 工作台再次自动分离：先 confirm=false 不执行；confirm=true 执行后保留改名（names.SPK0 仍为小明）
//   ⑤ 词级时间戳 .words.json 正常进工作台并渲染词块
//   ⑥ 全程无 JS 异常
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const PY = process.env.KS_DIARIZE_PY || '';
const MODELS = process.env.KS_DIARIZE_MODELS || '';
const WAV = process.env.KS_DIARIZE_WAV || '';
const FFMPEG = process.env.KS_FFMPEG || 'C:\\Users\\GG\\AppData\\Roaming\\Keepsake\\engines\\ffmpeg.exe';
const PORT = 9407;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const checks = [];
const getJson = u => new Promise((res, rej) => {
  const req = http.get(u, { timeout: 3000 }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); });
  req.on('timeout', () => { req.destroy(); rej(new Error('http timeout')); });
  req.on('error', rej);
});
function cdpEval(wsUrl, expr, timeoutMs = 180000) {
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

const SRT = [
  '1', '00:00:00,000 --> 00:00:04,050', '大家好，今天我们来聊一聊档案管理工具。', '',
  '2', '00:00:04,750 --> 00:00:10,300', '我觉得最重要的功能是本地全文搜索和离线转写。', '',
  '3', '00:00:11,000 --> 00:00:15,800', '没错，而且字幕校对工作台能让整理更轻松。', '',
  '4', '00:00:16,500 --> 00:00:19,400', '好的，那我们开始吧。', '',
].join('\n');
const WORDS = { v: 1, engine: 'faster-whisper', words: [
  [190, 750, '大家好'], [1110, 1800, '今天'], [1800, 2600, '我们来聊一聊'], [2600, 3490, '档案管理工具'],
  [4870, 5600, '我觉得'], [5600, 7000, '最重要的功能'], [7000, 9650, '本地全文搜索'], [9650, 11610, '离线转写'],
  [12030, 13000, '没错'], [13000, 15170, '字幕校对工作台'], [16590, 17090, '好的'], [17410, 18835, '那我们开始吧'],
] };

(async () => {
  let el = null;
  const UD = path.join(path.dirname(WAV), 'rw-userdata-' + Date.now());
  try {
    if (!PY || !MODELS || !WAV || !fs.existsSync(PY) || !fs.existsSync(MODELS) || !fs.existsSync(WAV)) {
      console.log('SKIP 缺少 KS_DIARIZE_PY / KS_DIARIZE_MODELS / KS_DIARIZE_WAV');
      process.exit(2);
    }
    const DL = path.join(UD, 'dl');
    fs.mkdirSync(path.join(UD, 'engines'), { recursive: true });
    fs.mkdirSync(path.join(UD, 'asr-models'), { recursive: true });
    fs.mkdirSync(DL, { recursive: true });
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
      outDir: DL, bridgeOn: false, mcpOn: false, autoStart: false, clipboardWatch: false,
      autoSubtitle: false, autoCbz: false, notifyDone: false, wereadEnabled: false, aiKey: '', aiUrl: '', aiModel: '',
      diarizeOn: false,
    }, null, 2));
    // 真实 ffmpeg（应用引擎目录）+ 模型目录 junction 到 D 盘已下载模型
    fs.copyFileSync(FFMPEG, path.join(UD, 'engines', 'ffmpeg.exe'));
    try { fs.symlinkSync(MODELS, path.join(UD, 'asr-models', 'diarize'), 'junction'); } catch (e) {
      console.log('junction 失败，改为复制模型（较慢）: ' + e.message);
    }
    const media = path.join(DL, 'dialog.wav');
    fs.copyFileSync(WAV, media);
    fs.writeFileSync(path.join(DL, 'dialog.srt'), SRT, 'utf8');
    fs.writeFileSync(path.join(DL, 'dialog.words.json'), JSON.stringify(WORDS), 'utf8');

    // PATH 前置 venv Scripts：应用内 `python` 解析到装了 funasr 的 venv python
    const venvScripts = path.dirname(PY);
    const env = { ...process.env, KEEPSAKE_STORE_DRIVER: 'json', KEEPSAKE_E2E_EXTRA_ARGS: '--no-sandbox --disable-gpu' };
    for (const k of Object.keys(env)) { if (/^path$/i.test(k)) delete env[k]; }
    env.PATH = venvScripts + ';' + (process.env.PATH || process.env.Path || '');
    delete env.ELECTRON_RUN_AS_NODE;
    const exe = path.join(APP, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
    el = spawn(exe, ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD], { cwd: APP, stdio: 'ignore', env });
    let page = null;
    for (let i = 0; i < 45 && !page; i++) { await sleep(1000); try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {} }
    if (!page) throw new Error('CDP 页面未就绪');
    const W = page.webSocketDebuggerUrl;
    const J = s => JSON.stringify(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");

    // ① 真实 probe（fresh）★ 走 settingsSetDiarize 真路径
    const bootRaw = await cdpEval(W, `(async () => {
      await new Promise(r => setTimeout(r, 4500));
      document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
      window.__errs = [];
      window.addEventListener('error', e => window.__errs.push('err:' + (e.message || e.error)));
      window.addEventListener('unhandledrejection', e => window.__errs.push('rej:' + String(e.reason && e.reason.message || e.reason)));
      switchPage('settings');
      await new Promise(r => setTimeout(r, 500));
      const chk = document.getElementById('diarizeChk');
      chk.checked = true; chk.dispatchEvent(new Event('change'));
      let on = false;
      for (let i = 0; i < 60; i++) { await new Promise(r => setTimeout(r, 500)); const s = await window.keepsake.settingsGet(); if (s.diarizeOn === true) { on = true; break; } }
      await new Promise(r => setTimeout(r, 800));
      const r = await window.keepsake.subDiarize(${J(media)});   // 直接探实际结果（会真跑一次，返回耗时内）
      return JSON.stringify({ on, chk: chk.checked, diarizeOn: (await window.keepsake.settingsGet()).diarizeOn, r });
    })()`, 240000);
    console.log('① 真实分离:', bootRaw.slice(0, 1200));
    const boot = JSON.parse(bootRaw);
    const spkFile = path.join(DL, 'dialog.speakers.json');
    const disk1 = fs.existsSync(spkFile) ? JSON.parse(fs.readFileSync(spkFile, 'utf8')) : null;
    const spkOf = (cues, s, e) => {
      const sum = new Map();
      for (const t of cues) { const ov = Math.min(e, t.end) - Math.max(s, t.start); if (ov > 0) sum.set(t.spk, (sum.get(t.spk) || 0) + ov); }
      let best = '', bo = -1; for (const [id, ov] of sum) if (ov > bo) { best = id; bo = ov; }
      return best;
    };
    const cueSpks = disk1 ? [[0, 4050], [4750, 10300], [11000, 15800], [16500, 19400]].map(([s, e]) => spkOf(disk1.cues, s, e)) : [];
    console.log('disk speakers:', disk1 && JSON.stringify({ engine: disk1.engine, spks: disk1.spks, cues: disk1.cues.length, cueSpks }));
    checks.push(['① settingsSetDiarize(true) 真实 probe 通过（funasr 可用）并落盘 diarizeOn；subDiarize 真实跑完返回 ok，engine=funasr-campplus',
      boot.on === true && boot.chk === true && boot.diarizeOn === true && boot.r && boot.r.ok === true
      && disk1 && disk1.engine === 'funasr-campplus' && Array.isArray(disk1.spks) && disk1.spks.length === 2]);
    checks.push(['② 真实双人对话 4 句对齐：SPK0/SPK1/SPK0/SPK1（两位说话人交替，A/B 音色一致对应）',
      JSON.stringify(cueSpks) === JSON.stringify(['SPK0', 'SPK1', 'SPK0', 'SPK1'])]);

    // ③ 打开工作台：下拉对齐 + 改名小明
    const openRaw = await cdpEval(W, `(async () => {
      await subWorkbench(${J(media)});
      await new Promise(r => setTimeout(r, 800));
      const sels = [...document.querySelectorAll('#swbList .swb-spk-sel')];
      const inp = document.querySelector('#swbSpks .swb-spk-inp[data-spk="SPK0"]');
      if (inp) { inp.value = '小明'; inp.dispatchEvent(new Event('change')); }
      await new Promise(r => setTimeout(r, 900));
      const sels2 = [...document.querySelectorAll('#swbList .swb-spk-sel')];
      return JSON.stringify({ vals: sels.map(s => s.value), txts: sels2.map(s => s.options[s.selectedIndex] ? s.options[s.selectedIndex].textContent : ''),
        chips: document.querySelectorAll('#swbList .swb-word').length, rows: document.querySelectorAll('#swbList .swb-words').length,
        names: _swb.speakers && _swb.speakers.names });
    })()`, 120000);
    console.log('③ 打开工作台:', openRaw);
    const op = JSON.parse(openRaw);
    const disk2 = JSON.parse(fs.readFileSync(spkFile, 'utf8'));
    checks.push(['③ 打开字幕工作台：4 句说话人对齐 SPK0/SPK1/SPK0/SPK1，显示说话人1/2；改名 SPK0→小明 落盘；词级时间戳词块渲染',
      JSON.stringify(op.vals) === JSON.stringify(['SPK0', 'SPK1', 'SPK0', 'SPK1'])
      && op.txts[0] === '小明' && op.txts[1] === '说话人2' && disk2.names.SPK0 === '小明' && disk2.names.SPK1 === '说话人2'
      && op.chips >= 12 && op.rows >= 4]);

    // ④ 工作台再次自动分离：confirm=false 不执行；confirm=true 执行并保留改名
    const againRaw = await cdpEval(W, `(async () => {
      const msgs = [];
      window.confirm = (m) => { msgs.push(String(m)); return false; };
      const before = JSON.stringify(_swb.speakers.names);
      await swbDiarize();
      await new Promise(r => setTimeout(r, 300));
      const busy1 = _swb.busy || '';
      window.confirm = (m) => { msgs.push(String(m)); return true; };
      await swbDiarize();
      await new Promise(r => setTimeout(r, 500));
      return JSON.stringify({ msgs, busy1, namesAfter: _swb.speakers && _swb.speakers.names, spks: _swb.speakers && _swb.speakers.spks,
        vals: [...document.querySelectorAll('#swbList .swb-spk-sel')].map(s => s.value) });
    })()`, 240000);
    console.log('④ 再次分离:', againRaw.slice(0, 800));
    const ag = JSON.parse(againRaw);
    const disk3 = JSON.parse(fs.readFileSync(spkFile, 'utf8'));
    checks.push(['④ 再次自动分离：先弹 confirm 确认（取消不执行，busy 未置）；确认后重跑成功，改名 小明 按 SPK0 保留',
      ag.msgs.length === 2 && /重新分离会覆盖/.test(ag.msgs[0]) && ag.busy1 === '' && ag.namesAfter && ag.namesAfter.SPK0 === '小明'
      && JSON.stringify(ag.spks) === JSON.stringify(['SPK0', 'SPK1']) && JSON.stringify(ag.vals) === JSON.stringify(['SPK0', 'SPK1', 'SPK0', 'SPK1'])
      && disk3.names.SPK0 === '小明' && disk3.v === 1]);

    // ⑤ 关闭 + 无 JS 异常
    const clsRaw = await cdpEval(W, `(async () => { await swbClose(); await new Promise(r => setTimeout(r, 400)); return JSON.stringify({ hidden: document.getElementById('subwb').hidden === true, errs: window.__errs || [] }); })()`);
    console.log('⑤ 关闭:', clsRaw);
    const cls = JSON.parse(clsRaw);
    checks.push(['⑤ 工作台正常关闭，全程无 JS 异常', cls.hidden === true && Array.isArray(cls.errs) && cls.errs.length === 0]);
  } catch (e) {
    console.log('异常: ' + (e && e.stack || e));
    checks.push(['异常中断: ' + String(e && e.message || e), false]);
  } finally {
    try { if (el) el.kill(); } catch (e) {}
    let pass = 0;
    for (const [name, ok] of checks) { console.log((ok ? 'PASS ' : 'FAIL ') + name); if (ok) pass++; }
    console.log('\n' + pass + '/' + checks.length + ' 通过');
    setTimeout(() => {
      try { fs.rmdirSync(path.join(UD, 'asr-models', 'diarize')); } catch (e) {}   // 先摘 junction，绝不递归进模型目录
      try { fs.rmSync(UD, { recursive: true, force: true, maxRetries: 8, retryDelay: 400 }); } catch (e) {}
      process.exit(pass === checks.length ? 0 : 1);
    }, 2500);
  }
})();
