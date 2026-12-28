// 真机验证：V07-03 拔盘保护（subst 虚拟盘符模拟拔盘/插回）
// 验收（排期原文）：拔盘/改盘符不产生删帖误报、不清库；恢复后自动重扫。
// 方式：K: 盘 subst → 宿主目录；subst /D 模拟拔盘（本机探测：statfs/access 报 ENOENT，
// 与真实拔盘特征码一致）；还原 subst 模拟重新接入。
// 注意：本脚本只在测试宿主目录 D:\tmp-ks-diskpull 内创建文件，结束即清理。
const { spawn, execSync } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const APP = 'C:\\Users\\GG\\.dsh\\keepsake-audit\\v060\\Keepsake-main\\app';
const HOST = 'D:\\tmp-ks-diskpull';        // subst 宿主目录（拔盘模拟 = 移除映射）
const LIB = 'K:\\lib';                      // 应用视角的下载目录（subst 盘符）
const UD = 'C:\\Users\\GG\\AppData\\Local\\Temp\\ks-diskpull-ud';
const PORT = 9361;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = url => new Promise((res, rej) => { http.get(url, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej); });
function cdpEval(wsUrl, expr, timeoutMs = 30000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('eval timeout: ' + expr.slice(0, 80))); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close();
      if (m.result && m.result.exceptionDetails) { console.log('EVAL ERROR:', JSON.stringify(m.result.exceptionDetails).slice(0, 400)); rej(new Error('eval exception')); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result); };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}
function substOn() { try { execSync('subst K: ' + HOST, { stdio: 'pipe' }); fs.accessSync(LIB); return true; } catch (e) { return false; } }
function substOff() { try { execSync('subst K: /D', { stdio: 'pipe' }); } catch (e) {} try { fs.accessSync(LIB); return false; } catch (e) { return true; } }
(async () => {
  const checks = [];
  // 0. 清场 + 建测试库（site/uploader 结构 3 个 mp4）
  try { execSync('subst K: /D', { stdio: 'pipe' }); } catch (e) {}
  fs.rmSync(HOST, { recursive: true, force: true });
  fs.rmSync(UD, { recursive: true, force: true });
  const upDir = path.join(HOST, 'lib', 'demo-site', 'demo-up');
  fs.mkdirSync(upDir, { recursive: true });
  for (const n of ['a.mp4', 'b.mp4', 'c.mp4']) fs.writeFileSync(path.join(upDir, n), Buffer.alloc(1024, 7));
  fs.mkdirSync(UD, { recursive: true });
  fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({ outDir: LIB, autoUpdate: false }));
  if (!substOn()) throw new Error('subst K: 建立失败');
  // 1. 启动应用
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const el = spawn(path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe'),
    ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD],
    { cwd: APP, stdio: 'ignore', env });
  let page = null;
  for (let i = 0; i < 40; i++) {
    await sleep(1000);
    try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); if (page) break; } catch (e) {}
  }
  try {
    if (!page) throw new Error('NO PAGE');
    const W = page.webSocketDebuggerUrl;
    // 2. 关引导 → 档案页（默认订阅画廊视图，切到文件列表视图才有条目计数）
    await cdpEval(W, `(async () => {
      await new Promise(r => setTimeout(r, 3500));
      document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
      await new Promise(r => setTimeout(r, 800));
      libViewGo('manual');
      await new Promise(r => setTimeout(r, 2500));
      return 'ok';
    })()`, 40000);
    const cnt0 = await cdpEval(W, `document.querySelector('#rvLibResult') ? document.querySelector('#rvLibResult').textContent : ''`);
    checks.push(['① 初始库 3 条条目可见（不清库基线）', /3\s*\/\s*3/.test(String(cnt0))]);
    // 3. 拔盘（subst /D → statfs/access ENOENT，与真实拔盘特征一致）
    const gone = substOff();
    checks.push(['② subst /D 后 K:\\lib 确实不可达（ENOENT）', gone === true]);
    // 4. 主进程扫描 offline 判定（不改 UI）
    const scanRes = await cdpEval(W, `window.keepsake.libraryScan()`, 20000);
    checks.push(['③ 掉盘时 libraryScan 返回 offline=true', !!(scanRes && scanRes.offline === true)]);
    checks.push(['④ offline 理由文案含「不可达/拔出」', !!(scanRes && /不可达|拔出/.test(String(scanRes.offlineReason || '')))]);
    // 5. UI 层：强制重扫 → 横幅出现 + 旧结果保留（不误报清空）
    const uiOff = await cdpEval(W, `(async () => {
      await loadLibrary(true);
      await new Promise(r => setTimeout(r, 1000));
      const banner = document.querySelector('#libList .banner-strip.warn');
      const cnt = document.querySelector('#rvLibResult') ? document.querySelector('#rvLibResult').textContent : '';
      return JSON.stringify({ banner: banner ? banner.textContent : '', cnt });
    })()`, 30000);
    const uo = JSON.parse(uiOff);
    checks.push(['⑤ UI 横幅显示「下载目录不可达」', /下载目录不可达|不可达/.test(uo.banner)]);
    checks.push(['⑥ UI 横幅含「本地文件完整无损」（不误报删帖）', /本地文件完整无损/.test(uo.banner)]);
    checks.push(['⑦ 掉盘时 UI 条目数不变（不清库）', /3\s*\/\s*3/.test(String(uo.cnt))]);
    // ⑤b 订阅画廊视图（默认视图）横幅补显——V07-03 修复验证
    const subsBanner = await cdpEval(W, `(async () => {
      libViewGo('subs');
      await new Promise(r => setTimeout(r, 600));
      const b = document.querySelector('#libList .banner-strip.warn');
      const out = b ? b.textContent : '';
      libViewGo('manual');
      await new Promise(r => setTimeout(r, 400));
      return out;
    })()`, 20000);
    checks.push(['⑤b 订阅画廊视图（默认）也显示掉盘横幅', /不可达|本地文件完整无损/.test(String(subsBanner))]);
    // 6. 掉盘期间入队直链任务 → tick 调度前 held
    await cdpEval(W, `window.keepsake.addDirect({ directUrl: 'https://cdn.example.com/ks-pull-test.mp4', title: 'pull-test', uploader: 'demo-up', site: 'demo-site' })`, 20000);
    await sleep(4000);
    const snap1 = await cdpEval(W, `(async () => JSON.stringify(await window.keepsake.snapshot()))()`, 20000);
    const s1 = JSON.parse(snap1);
    const task = (Array.isArray(s1) ? s1 : (s1.items || s1.tasks || [])).find(t => /pull-test/.test(String(t.title || t.url || '')));
    checks.push(['⑧ 掉盘期间入队任务进入 held', !!(task && task.status === 'held')]);
    checks.push(['⑨ held 错误文案为掉盘提示（409 同语义不丢任务）', !!(task && /下载目录不可用|拔出/.test(String(task.error || '')))]);
    // 7. 模拟重新接入 → 等待 _heldTimer(30s) wakeHeld 边沿 + onOutDirRestore 自动重扫
    substOn();
    let restored = null, bannerGoneAt = 0, waitedMs = 0;
    for (let i = 0; i < 18; i++) {
      await sleep(5000); waitedMs += 5000;
      const st = JSON.parse(await cdpEval(W, `(async () => {
        const snap = await window.keepsake.snapshot();
        return JSON.stringify({ snap: JSON.stringify(snap), banner: (document.querySelector('#libList .banner-strip.warn')||{}).textContent || '', cnt: document.querySelector('#rvLibResult') ? document.querySelector('#rvLibResult').textContent : '' });
      })()`, 20000));
      const t2 = (Array.isArray(JSON.parse(st.snap)) ? JSON.parse(st.snap) : (JSON.parse(st.snap).items || JSON.parse(st.snap).tasks || [])).find(x => /pull-test/.test(String(x.title || x.url || '')));
      if (t2 && t2.status !== 'held') restored = t2;
      if (st.banner && !/不可达|拔出/.test(st.banner)) bannerGoneAt = waitedMs;
      else if (!st.banner) bannerGoneAt = waitedMs;   // 横幅消失 = 空串（自动重扫已清错误态）
      if (restored && bannerGoneAt) { restored._uiCnt = st.cnt; break; }
    }
    checks.push(['⑩ 恢复后 ≤90s 任务脱离掉盘 held（自动回队）', !!(restored && restored.status !== 'held')]);
    checks.push(['⑪ 恢复后掉盘横幅自动消失（自动重扫生效）', bannerGoneAt > 0]);
    // 8. 恢复后手动全量重扫 → 条数恢复 = 初始（不清库铁证）
    const uiBack = await cdpEval(W, `(async () => {
      await loadLibrary(true);
      await new Promise(r => setTimeout(r, 1200));
      return JSON.stringify({ cnt: document.querySelector('#rvLibResult') ? document.querySelector('#rvLibResult').textContent : '', offline: await window.keepsake.libraryScan().then(r => !!r.offline) });
    })()`, 30000);
    const ub = JSON.parse(uiBack);
    checks.push(['⑫ 恢复后扫描不再 offline', ub.offline === false]);
    checks.push(['⑬ 恢复后条数恢复 3/3（拔盘全程零误删）', /3\s*\/\s*3/.test(String(ub.cnt))]);
    let filesOk = true;
    for (const n of ['a.mp4', 'b.mp4', 'c.mp4']) { try { fs.statSync(path.join(upDir, n)); } catch (e) { filesOk = false; } }
    checks.push(['⑭ 磁盘上 3 个媒体文件原样存在', filesOk === true]);
  } catch (e) {
    console.log('HARNESS ERROR:', e.message);
    checks.push(['异常中断', false]);
  } finally {
    try { el.kill(); } catch (e) {}
    try { execSync('subst K: /D', { stdio: 'pipe' }); } catch (e) {}
    setTimeout(() => { try { fs.rmSync(HOST, { recursive: true, force: true }); fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {} }, 1500);
  }
  let pass = 0;
  console.log('\n===== V07-03 拔盘真机验证（subst 模拟）=====');
  for (const [name, ok] of checks) { console.log((ok ? 'PASS' : 'FAIL') + '  ' + name); if (ok) pass++; }
  console.log('===== ' + pass + '/' + checks.length + ' =====');
  process.exit(pass === checks.length ? 0 : 1);
})();
