// V08-03a 截图/封面 OCR 真窗端到端（真实 Windows.Media.Ocr，经主进程 PowerShell 脚本）：
//   隔离 userData（不用真实 settings/媒体库）；DL 放两张真图（Windows 画字生成：png 含「银河独角兽」、jpg 含「字幕工作台」）
//   ① 默认 ocrOn=true + 设置页开关存在
//   ② libraryScan → 后台 OCR 识别两张图 → 缓存 userData/ocr/*.txt 落盘（内容含识别文字）
//   ③ textSearch('独角兽') / textSearch('字幕工作台') 命中图片条目，snippet 回显 OCR 原文
//   ④ 关闭 OCR（settingsSetOcr(false)）→ 重扫重索引 → 搜索不到（缓存保留不删）
//   ⑤ 再开启 → 缓存命中直接重建索引 → 搜索恢复命中
//   ⑥ 全程无 JS 异常
'use strict';
const { spawn, execFileSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const UD = path.join(os.tmpdir(), 'ks-ocr-rw-' + Date.now());
const DL = path.join(UD, 'dl');
const PORT = 9405;
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => { const req = http.get(u, { timeout: 3000 }, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }); req.on('timeout', () => { req.destroy(); rej(new Error('http timeout')); }); req.on('error', rej); });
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

// 用 Windows System.Drawing 生成两张测试图（脚本 UTF-8 BOM，中文才不乱码）
function genImages(dir) {
  const ps1 = path.join(UD, '_genimg.ps1');
  const script = [
    'Add-Type -AssemblyName System.Drawing',
    'function Make([string]$file, [string]$text, [string]$fmt) {',
    '  $bmp = New-Object System.Drawing.Bitmap 720, 200',
    '  $g = [System.Drawing.Graphics]::FromImage($bmp)',
    '  $g.Clear([System.Drawing.Color]::White)',
    '  $font = New-Object System.Drawing.Font("Microsoft YaHei", 36)',
    '  $g.DrawString($text, $font, [System.Drawing.Brushes]::Black, 24, 61)',
    '  $bmp.Save($file, [System.Drawing.Imaging.ImageFormat]::$fmt)',
    '}',
    `Make '${path.join(dir, 'shot1.png')}' '银河独角兽出现在星空封面' 'Png'`,
    `Make '${path.join(dir, 'shot2.jpg')}' '字幕工作台截图文字测试' 'Jpeg'`,
    'Write-Output DONE',
    '',
  ].join('\r\n');
  fs.writeFileSync(ps1, '\ufeff' + script, 'utf8');
  execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', ps1], { windowsHide: true, stdio: 'ignore' });
}

(async () => {
  let el = null;
  try {
    fs.mkdirSync(DL, { recursive: true });
    genImages(DL);
    if (!fs.existsSync(path.join(DL, 'shot1.png')) || !fs.existsSync(path.join(DL, 'shot2.jpg'))) throw new Error('测试图生成失败');
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({
      outDir: DL, ocrOn: true, bridgeOn: false, mcpOn: false, autoStart: false, clipboardWatch: false,
      autoSubtitle: false, autoCbz: false, notifyDone: false, wereadEnabled: false, aiKey: '', aiUrl: '', aiModel: '',
    }, null, 2));

    const env = { ...process.env, KEEPSAKE_STORE_DRIVER: 'json', KEEPSAKE_E2E_EXTRA_ARGS: '--no-sandbox --disable-gpu' };
    delete env.ELECTRON_RUN_AS_NODE;
    const exe = path.join(APP, 'node_modules', 'electron', 'dist', process.platform === 'win32' ? 'electron.exe' : 'electron');
    el = spawn(exe, ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD], { cwd: APP, stdio: 'ignore', env });
    let page = null;
    for (let i = 0; i < 40 && !page; i++) { await sleep(1000); try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {} }
    if (!page) throw new Error('CDP 页面未就绪');
    const W = page.webSocketDebuggerUrl;

    const boot = JSON.parse(await cdpEval(W, `(async () => {
      await new Promise(r => setTimeout(r, 4500));
      document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
      window.__errs = [];
      window.addEventListener('error', e => window.__errs.push('err:' + (e.message || e.error)));
      window.addEventListener('unhandledrejection', e => window.__errs.push('rej:' + String(e.reason && e.reason.message || e.reason)));
      const s = await window.keepsake.settingsGet();
      document.querySelector('[data-page="settings"]') && document.querySelector('[data-page="settings"]').click();
      await new Promise(r => setTimeout(r, 600));
      const chk = document.getElementById('ocrChk');
      return JSON.stringify({ ocrOn: s.ocrOn, hasChk: !!chk, chkChecked: chk ? !!chk.checked : null, hasFn: typeof window.keepsake.settingsSetOcr === 'function' && typeof window.keepsake.libraryScan === 'function' && typeof window.keepsake.textSearch === 'function' });
    })()`));
    console.log('启动:', JSON.stringify(boot));
    checks.push(['① 默认 ocrOn=true，设置页有 #ocrChk 开关且已勾选，preload settingsSetOcr/libraryScan/textSearch 就绪',
      boot.ocrOn === true && boot.hasChk === true && boot.chkChecked === true && boot.hasFn === true]);

    // ② 扫描 → 后台 OCR → 缓存落盘 → 搜索命中（在页面里轮询）
    const scan = JSON.parse(await cdpEval(W, `(async () => {
      await window.keepsake.libraryScan();
      const t0 = Date.now(); let hit1 = null, hit2 = null;
      while (Date.now() - t0 < 120000) {
        const r1 = await window.keepsake.textSearch('独角兽', 10);
        const r2 = await window.keepsake.textSearch('截图文字', 10);
        hit1 = (r1 && r1.results || []).find(x => /shot1\\.png$/i.test(x.path)) || null;
        hit2 = (r2 && r2.results || []).find(x => /shot2\\.jpg$/i.test(x.path)) || null;
        if (hit1 && hit2) break;
        await new Promise(r => setTimeout(r, 1500));
      }
      const r3 = await window.keepsake.textSearch('字幕工作台', 10);
      return JSON.stringify({ ms: Date.now() - t0, hit1, hit2, hit3: (r3.results || []).map(x => ({ path: x.path, snippet: x.snippet })) });
    })()`, 150000));
    console.log('扫描+OCR+搜索:', JSON.stringify(scan));
    const ocrDir = path.join(UD, 'ocr');
    const ocrFiles = fs.existsSync(ocrDir) ? fs.readdirSync(ocrDir).filter(f => f.endsWith('.txt')) : [];
    const allTxt = ocrFiles.map(f => fs.readFileSync(path.join(ocrDir, f), 'utf8')).join(' | ');
    console.log('ocr 缓存:', ocrFiles, '内容:', allTxt.slice(0, 120));
    checks.push(['② 两张真图 OCR 缓存落盘 userData/ocr/*.txt（含「银河独角兽」与「截图文字测试」）',
      ocrFiles.length === 2 && allTxt.includes('银河独角兽') && allTxt.includes('截图文字测试')]);
    checks.push(['③ textSearch 命中 shot1.png（snippet 回显「银河独角兽」）与 shot2.jpg（snippet 回显「截图文字测试」）',
      !!scan.hit1 && /银河独角兽/.test(scan.hit1.snippet || '') && !!scan.hit2 && /截图文字测试/.test(scan.hit2.snippet || '')]);

    // ④ 关闭 OCR → 重扫重索引 → 搜不到
    const off = JSON.parse(await cdpEval(W, `(async () => {
      const r = await window.keepsake.settingsSetOcr(false);
      const t0 = Date.now(); let empty = false;
      while (Date.now() - t0 < 60000) {
        const q = await window.keepsake.textSearch('独角兽', 10);
        if (!(q.results || []).some(x => /shot1\\.png$/i.test(x.path))) { empty = true; break; }
        await new Promise(r => setTimeout(r, 1200));
      }
      const s = await window.keepsake.settingsGet();
      return JSON.stringify({ ok: r && r.ok, ocrOn: s.ocrOn, empty, ms: Date.now() - t0 });
    })()`, 90000));
    console.log('关闭 OCR:', JSON.stringify(off));
    const cacheStill = fs.existsSync(ocrDir) && fs.readdirSync(ocrDir).filter(f => f.endsWith('.txt')).length === 2;
    checks.push(['④ 关闭 OCR：设置落盘 false、重扫后「独角兽」不再可搜（缓存文本保留不删）',
      off.ok === true && off.ocrOn === false && off.empty === true && cacheStill === true]);

    // ⑤ 再开启 → 缓存命中直接重建索引 → 搜索恢复
    const on = JSON.parse(await cdpEval(W, `(async () => {
      const r = await window.keepsake.settingsSetOcr(true);
      const t0 = Date.now(); let back = false;
      while (Date.now() - t0 < 60000) {
        const q = await window.keepsake.textSearch('独角兽', 10);
        if ((q.results || []).some(x => /shot1\\.png$/i.test(x.path))) { back = true; break; }
        await new Promise(r => setTimeout(r, 1200));
      }
      const s = await window.keepsake.settingsGet();
      const errs = window.__errs || [];
      return JSON.stringify({ ok: r && r.ok, ocrOn: s.ocrOn, back, ms: Date.now() - t0, errs });
    })()`, 90000));
    console.log('再开启 OCR:', JSON.stringify(on));
    checks.push(['⑤ 再开启：ocrOn=true，缓存命中重新入索引，「独角兽」恢复可搜；全程无 JS 异常',
      on.ok === true && on.ocrOn === true && on.back === true && (on.errs || []).length === 0]);

    let ok = 0;
    for (const [name, pass] of checks) { console.log((pass ? '[PASS] ' : '[FAIL] ') + name); if (pass) ok++; }
    console.log(ok + '/' + checks.length);
    try { el.kill(); } catch (e) {}
    await sleep(800);
    try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {}
    process.exit(ok === checks.length ? 0 : 1);
  } catch (e) {
    console.error('FATAL', e);
    try { if (el) el.kill(); } catch (e2) {}
    try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e3) {}
    process.exit(1);
  }
})();
