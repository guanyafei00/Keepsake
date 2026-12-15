// 2026-12-09 统一下载进度条 + 乐观更新试点 DOM 级验证：
// A.(真机 Electron) 全局下载 chip 渲染/清除逻辑
// B.(chromium mock) engine:progress / app:update-progress 事件驱动 chip + 行内条、
//    应用更新内联进度条、乐观 pauseSub 成功/回滚双路径
// 用法：NODE_PATH=<playwright node_modules> node _tools/verify_dlprogress.js
const path = require('path');
const fs = require('fs');
const os = require('os');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); console.log('  PASS', name); pass++; }
  catch (e) { console.log('  FAIL', name, '::', e.message); fail++; }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

(async () => {
  // ===== 静态断言：链路各环都在 =====
  const appHtml = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf8');
  ok('静态：engines_boot dlOnce 流式 onProgress（流式分块计数）', () => {
    const src = fs.readFileSync(path.join(__dirname, '../app/lib/engines_boot.js'), 'utf8');
    assert(/for await \(const c of res\.body\)/.test(src), 'dlOnce 未流式读取');
    assert(/function dl\(urlOrList, dest, onProgress\)/.test(src), 'dl 无 onProgress 参数');
    assert(/ensureEngines\(binDir, onProgress\)/.test(src), 'ensureEngines 无 onProgress');
    assert((src.match(/onProgress && onProgress\(n, rc, tt\)/g) || []).length >= 6, 'dl 调用点未全部穿线');
  });
  ok('静态：main.js 应用更新/boot/自动更新三处进度事件', () => {
    const src = fs.readFileSync(path.join(__dirname, '../app/main.js'), 'utf8');
    assert(/send\('app:update-progress'/.test(src), 'app:update-progress 缺');
    assert(/send\('engine:progress', \{ engine, received, total/.test(src), 'boot 进度缺');
    assert(/_boot_clear/.test(src), 'boot 清理事件缺');
  });
  ok('静态：preload 暴露 onAppUpdateProgress', () => {
    const src = fs.readFileSync(path.join(__dirname, '../app/preload.js'), 'utf8');
    assert(/onAppUpdateProgress/.test(src), 'preload 缺 onAppUpdateProgress');
  });

  // ===== A. 真机 Electron：chip 渲染/清除 =====
  const { _electron: electron } = require('playwright');
  const e2eDir = path.join(os.tmpdir(), 'keepsake-e2e-dlprog-' + Date.now());
  const electronExe = path.join(__dirname, '../app/node_modules/electron/dist/electron.exe');
  const env = { ...process.env, KEEPSAKE_CAPTURE: '1', KEEPSAKE_E2E_DIR: e2eDir };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: fs.existsSync(electronExe) ? electronExe : undefined,
    args: [path.resolve(__dirname, '../app')],
    env,
  });
  const win = await app.firstWindow();
  const errors = [];
  win.on('pageerror', e => errors.push(e.message));
  await win.waitForLoadState('domcontentloaded');
  await win.evaluate(() => {
    try { localStorage.setItem('keepsake-onboarded', '1'); } catch (e) {}
    document.getElementById('onboardMask')?.remove();
  });

  console.log('\n=== A. 全局下载 chip（真机）===');
  const chip1 = await win.evaluate(() => {
    dlChipSet('ffmpeg', 42);
    const wrap = document.getElementById('dlChips');
    const chip = wrap.querySelector('.dl-chip');
    return {
      visible: getComputedStyle(wrap).display !== 'none' && wrap.children.length > 0,
      label: chip && chip.querySelector('b').textContent,
      pct: chip && chip.querySelector('.dl-pct') && chip.querySelector('.dl-pct').textContent,
      barW: chip && chip.querySelector('.bar i').style.width,
    };
  });
  ok('chip 出现且带标签/百分比/进度条', () => assert(chip1.visible && chip1.label === 'ffmpeg' && chip1.pct === '42%' && chip1.barW === '42%', JSON.stringify(chip1)));
  const chip2 = await win.evaluate(() => { dlChipSet('gallery-dl', null); const chip = [...document.querySelectorAll('#dlChips .dl-chip')].find(c => c.querySelector('b').textContent === 'gallery-dl'); return { indet: !!chip && !!chip.querySelector('.bar.indet') }; });
  ok('无 content-length 时出 indeterminate 条', () => assert(chip2.indet, JSON.stringify(chip2)));
  const chip3 = await win.evaluate(() => {
    dlChipSet('新版安装包', 88);
    const before = document.querySelectorAll('#dlChips .dl-chip').length;
    dlChipClear('ffmpeg');
    const after = document.querySelectorAll('#dlChips .dl-chip').length;
    return { before, after, stillHas: [...document.querySelectorAll('#dlChips .dl-chip b')].map(b => b.textContent) };
  });
  ok('清除单个 chip 其余保留', () => assert(chip3.before === 3 && chip3.after === 2 && chip3.stillHas.includes('gallery-dl') && chip3.stillHas.includes('新版安装包'), JSON.stringify(chip3)));
  const chip4 = await win.evaluate(() => {
    window._boot_clear && null; dlChipSet('yt-dlp', 10);
    document.dispatchEvent(new CustomEvent('x')); // noop
    // _boot_clear 清理走 engine:progress handler（真机侧由主进程发）——直接验证全清函数路径
    Object.keys(window._dlChips).forEach(dlChipClear);
    return { empty: Object.keys(window._dlChips).length === 0, hidden: getComputedStyle(document.getElementById('dlChips')).display === 'none' };
  });
  ok('全清后容器隐藏', () => assert(chip4.empty && chip4.hidden, JSON.stringify(chip4)));

  // ===== B. chromium mock：事件驱动 + 乐观更新 =====
  console.log('\n=== B. 进度事件驱动 + 乐观更新（mock）===');
  const { chromium } = require('playwright');
  const HTML = 'file://' + path.resolve(__dirname, '../app/index.html').replace(/\\/g, '/');
  const MOCK = `
  window.__ev = {};
  const arr = () => Promise.resolve([]);
  const obj = () => Promise.resolve({});
  let subsFake = [{ id: 't1', name: '测试UP主', url: 'https://space.bilibili.com/1', kind: 'bilibili', knownCount: 0, userPaused: false }];
  window.__subsFake = subsFake;
  window.__subsUpdateResult = { ok: true };
  window.keepsake = {
    snapshot: () => Promise.resolve([]), tasks: arr, queue: arr, done: arr,
    subsList: () => Promise.resolve(subsFake.map(x => ({ ...x }))),
    subsUpdate: (id, patch) => { if (window.__subsUpdateResult.ok) subsFake.forEach(x => Object.assign(x, patch)); return Promise.resolve(window.__subsUpdateResult); },
    subsResume: () => { subsFake.forEach(x => Object.assign(x, { userPaused: false })); return Promise.resolve(window.__subsResumeResult || { ok: true }); },
    libraryScan: () => Promise.resolve({ groups: [], totalFiles: 0, totalSize: 0 }), libraryList: arr,
    checkUpdate: () => Promise.resolve([
      { engine: 'yt-dlp', local: '1', remote: '1', url: '', needUpdate: false, stable: { version: '1', url: '', sha256: '', notes: '', page: '' }, dev: null },
      { engine: 'ffmpeg', local: null, remote: '6.1.1', url: '', needUpdate: true, stable: { version: '6.1.1', url: '', sha256: '', notes: '', page: '' }, dev: null },
    ]),
    onEngineProgress: cb => { window.__ev.eng = cb; },
    onAppUpdateProgress: cb => { window.__ev.app = cb; },
    onToast: cb => { window.__ev.toast = cb; },
    appApplyUpdate: () => new Promise(() => {}),   // 挂起：内联进度条可观测
    applyUpdate: () => new Promise(() => {}),      // 挂起：引擎更新进度块持续可见
    settingsGet: () => Promise.resolve({ ui: { theme: 'light', accent: 'brand' } }),
  };
  window.keepsake = new Proxy(window.keepsake, { get(t, k) { return k in t ? t[k] : () => Promise.resolve({}); } });
  document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('onboardMask')?.remove();
    try { localStorage.setItem('keepsake-onboarded', '1'); } catch (e) {}
  });
  `;
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PW_CHROME_PATH || undefined });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript(MOCK);
  const page = await ctx.newPage();
  const mockErrors = [];
  page.on('pageerror', e => mockErrors.push(e.stack || e.message));
  await page.goto(HTML, { waitUntil: 'domcontentloaded' });
  await page.evaluate(() => { switchPage('lib'); libView = 'subs'; renderSubsGallery(); });
  await page.waitForTimeout(150);

  // B1. engine:progress：订阅页（无引擎卡）→ chip
  await page.evaluate(() => window.__ev.eng({ engine: 'ffmpeg', received: 5242880, total: 10485760, pct: 50 }));
  await page.waitForTimeout(50);
  const b1 = await page.evaluate(() => {
    const chip = [...document.querySelectorAll('#dlChips .dl-chip b')].map(b => b.textContent);
    return { chips: chip, visible: getComputedStyle(document.getElementById('dlChips')).display !== 'none' };
  });
  ok('engine:progress 事件 → 无卡场景 chip「ffmpeg 50%」', () => assert(b1.visible && b1.chips.includes('ffmpeg'), JSON.stringify(b1)));

  // B2. 引擎卡行内条：applyEngineUpdate 展示进度块（真实路径）→ 事件驱动行内条更新 + chip 让位
  // 坑1：page.evaluate 的回调若把挂起 IPC 的 Promise return 出去，evaluate 永不返回（mock applyUpdate 挂起）→ 一律 fire-and-forget
  // 坑2：引擎卡在设置页 rv-set 子区段里，默认段不显示（offsetParent null）→ 必须先 switchSet('set-engines') 打开所在段，
  //      否则行内条判定「卡不在视野」走 chip——与真机行为一致（生产行为正确，是测试没导航）
  await page.evaluate(() => { switchPage('settings'); switchSet('set-engines'); loadEngines(); });
  await page.waitForTimeout(300);
  await page.evaluate(() => { applyEngineUpdate('ffmpeg', 'stable'); });
  await page.waitForTimeout(60);
  await page.evaluate(() => window.__ev.eng({ engine: 'ffmpeg', received: 7864320, total: 10485760, pct: 75 }));
  await page.waitForTimeout(50);
  const b2 = await page.evaluate(() => {
    const bar = document.getElementById('engProgBar-ffmpeg');
    const chips = [...document.querySelectorAll('#dlChips .dl-chip b')].map(b => b.textContent);
    return { barW: bar ? bar.style.width : null, chips, progVisible: (() => { const p = document.getElementById('engProg-ffmpeg'); return p ? p.style.display !== 'none' : false; })() };
  });
  ok('引擎卡行内条随事件更新到 75%', () => assert(b2.barW === '75%' && b2.progVisible, JSON.stringify(b2)));
  ok('行内条可见时 chip 让位（不重复提示）', () => assert(!b2.chips.includes('ffmpeg'), JSON.stringify(b2)));

  // B3. done 事件清 chip
  await page.evaluate(() => { window.__ev.eng({ engine: 'ffmpeg', done: true }); window.__ev.eng({ engine: '_boot_clear', done: true }); });
  await page.waitForTimeout(40);
  const b3 = await page.evaluate(() => ({ chips: document.querySelectorAll('#dlChips .dl-chip').length, hidden: getComputedStyle(document.getElementById('dlChips')).display === 'none' }));
  ok('done/_boot_clear 后 chip 全清、容器隐藏', () => assert(b3.chips === 0 && b3.hidden, JSON.stringify(b3)));

  // B4. 应用更新：内联进度条（applyAppUpdate 确认后挂起 IPC）
  await page.evaluate(() => {
    window.confirm = () => true;
    window._pendingAppUpdate = { url: 'https://example.com/setup.exe', sha256: 'a'.repeat(64) };
    applyAppUpdate();
  });
  await page.waitForTimeout(80);
  await page.evaluate(() => window.__ev.app({ received: 52428800, total: 104857600, pct: 50 }));
  await page.waitForTimeout(40);
  const b4 = await page.evaluate(() => {
    const bar = document.getElementById('appUpProgBar');
    const txt = document.getElementById('appUpProgTxt');
    return {
      inline: !!document.getElementById('appUpProg'),
      barW: bar ? bar.style.width : null,
      txt: txt ? txt.textContent : '',
      chip: [...document.querySelectorAll('#dlChips .dl-chip b')].map(b => b.textContent),
    };
  });
  ok('应用更新内联进度条 50% + 文案 MB 计数', () => assert(b4.inline && b4.barW === '50%' && /50\.0 \/ 100\.0 MB/.test(b4.txt), JSON.stringify(b4)));
  ok('应用更新同时出全局 chip「新版安装包」（任何页面可见）', () => assert(b4.chip.includes('新版安装包'), JSON.stringify(b4)));
  await page.evaluate(() => window.__ev.app({ done: true }));
  await page.waitForTimeout(30);
  const b5 = await page.evaluate(() => [...document.querySelectorAll('#dlChips .dl-chip b')].map(b => b.textContent));
  ok('应用更新 done 后 chip 清除', () => assert(!b5.includes('新版安装包'), JSON.stringify(b5)));

  // B5. 乐观更新：pauseSub 成功路径（本地先行 + IPC 落盘）与回滚路径
  await page.evaluate(() => { switchPage('lib'); libView = 'subs'; libData = { groups: [], totalSize: 0, files: [] }; renderSubsGallery(); });
  await page.waitForTimeout(120);
  const b6 = await page.evaluate(async () => {
    const it0 = window.__subsFake[0].userPaused;
    await pauseSub('t1');   // __subsUpdateResult.ok=true → 成功路径
    return { it0, after: window.__subsFake[0].userPaused, ui: (subsItems.find(x => x.id === 't1') || {}).userPaused };
  });
  ok('pauseSub 成功：本地态立即翻 true + IPC 落盘', () => assert(b6.it0 === false && b6.after === true && b6.ui === true, JSON.stringify(b6)));
  const b7 = await page.evaluate(async () => {
    // 先回到未暂停基线，再注入失败：乐观翻 true → IPC 失败 → 回滚回 false
    await resumeSub('t1');
    window.__subsUpdateResult = { ok: false, reason: '测试注入失败' };
    await pauseSub('t1');
    return { ui: (subsItems.find(x => x.id === 't1') || {}).userPaused };
  });
  ok('pauseSub 失败：回滚到 false（回滚绝不静默）', () => assert(b7.ui === false, JSON.stringify(b7)));
  const b8 = await page.evaluate(async () => {
    window.__subsUpdateResult = { ok: true };
    await resumeSub('t1');
    return { ui: (subsItems.find(x => x.id === 't1') || {}).userPaused, backend: window.__subsFake[0].userPaused };
  });
  ok('resumeSub 乐观成功：userPaused 回 false', () => assert(b8.ui === false && b8.backend === false, JSON.stringify(b8)));

  ok('mock 通道全程无 pageerror', () => assert(mockErrors.length === 0, mockErrors.join(' | ').slice(0, 300)));
  ok('真机全程无 pageerror', () => assert(errors.length === 0, errors.join(' | ').slice(0, 300)));

  await browser.close();
  console.log(`\n=== 结果：${pass} PASS / ${fail} FAIL ===`);
  await app.close();
  try { fs.rmSync(e2eDir, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('脚本异常:', e); process.exit(2); });
