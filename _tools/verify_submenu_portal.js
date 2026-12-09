// 2026-12-09 四修 DOM 级实测（真实 Electron + 真实渲染层，E2E_DIR 隔离用户目录）：
// ①订阅「···」菜单 portal 到 body——修 .inset-group overflow:clip 把菜单裁得只剩一项（用户截图实锤）
// ②菜单五项齐（含「取消订阅」）+ viewport 内完整可见 + 再点收起
// ③仪表盘「待处置」引擎缺失错因分流标题（不再误标「登录态可能失效」）
// ④引擎设置卡片：mock checkUpdate 返回 ffmpeg 条目时出卡（mac 场景渲染路径）
// 用法：NODE_PATH=<playwright node_modules> node _tools/verify_submenu_portal.js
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
  const { _electron: electron } = require('playwright');
  const e2eDir = path.join(os.tmpdir(), 'keepsake-e2e-submenu-' + Date.now());
  const electronExe = path.join(__dirname, '../app/node_modules/electron/dist/electron.exe');
  const env = { ...process.env, KEEPSAKE_CAPTURE: '1', KEEPSAKE_E2E_DIR: e2eDir };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({
    executablePath: fs.existsSync(electronExe) ? electronExe : undefined,
    args: [path.resolve(__dirname, '../app')],
    env
  });
  const win = await app.firstWindow();
  const errors = [];
  win.on('pageerror', e => errors.push(e.message));
  await win.waitForLoadState('domcontentloaded');
  await win.evaluate(() => {
    try { localStorage.setItem('keepsake-onboarded', '1'); } catch (e) {}
    document.getElementById('onboardMask')?.remove();
  });

  console.log('\n=== A. 订阅行「···」菜单 portal（overflow:clip 裁剪修复）===');
  await win.evaluate(() => {
    subsItems = [{
      id: 't1', name: '测试UP主', url: 'https://space.bilibili.com/1', kind: 'bilibili',
      knownCount: 0, lastCheck: 0, lastError: '', userPaused: false,
    }];
    libData = { groups: [], totalSize: 0, files: [] };
    subStatusFilter = 'all';
    libKw = '';
    libView = 'subs';
    switchPage('lib');   // 订阅主页 = page-lib + libView='subs'（无独立 page-subs，切错页 rect 恒 0）
    renderSubsGallery();
  });
  await win.waitForTimeout(120);
  const rowCount = await win.evaluate(() => document.querySelectorAll('#libList .ks-row').length);
  ok('订阅行渲染出（fabricated 数据）', () => assert(rowCount >= 1, 'rows=' + rowCount));
  await win.click('.sgc-more');   // 真实鼠标点击（JS click 在隐藏页上会拿 0 rect）
  await win.waitForTimeout(250);
  const m1 = await win.evaluate(() => {
    const m = document.querySelector('body > .sg-menu');
    if (!m) return null;
    const r = m.getBoundingClientRect();
    const items = [...m.querySelectorAll('button')].map(b => b.textContent.trim());
    const last = m.querySelector('button.danger');
    const lr = last ? last.getBoundingClientRect() : null;
    return {
      parentIsBody: m.parentElement === document.body,
      position: getComputedStyle(m).position,
      n: items.length, items,
      inViewport: r.top >= 0 && r.left >= 0 && r.bottom <= innerHeight && r.right <= innerWidth,
      lastVisible: !!lr && lr.bottom <= innerHeight && lr.height > 0,
      lastText: last ? last.textContent.trim() : '',
    };
  });
  ok('菜单挂到 body（portal，不在 .row-actions 内）', () => assert(m1 && m1.parentIsBody, JSON.stringify(m1)));
  ok('菜单 fixed 定位', () => assert(m1 && m1.position === 'fixed', 'position=' + (m1 && m1.position)));
  ok('菜单五项齐：查看/打开（无归档则省略）+复制源地址+暂停+取消订阅', () => {
    assert(m1 && m1.n >= 3, 'items=' + (m1 && m1.items.join('|')));
    assert(m1.items.some(t => t.includes('复制源地址')), '缺复制源地址');
    assert(m1.items.some(t => t.includes('暂停订阅')), '缺暂停订阅');
    assert(m1.items.some(t => t.includes('取消订阅')), '缺取消订阅');
  });
  ok('菜单整体在 viewport 内（不被容器裁剪）', () => assert(m1 && m1.inViewport, JSON.stringify(m1)));
  ok('「取消订阅」按钮完整可见（此前被裁掉的正是它）', () => assert(m1 && m1.lastVisible && m1.lastText.includes('取消订阅'), JSON.stringify(m1)));
  // 滚动跟随：滚动后菜单不误关（粗暴 close 版被程序滚动误关，调试栈实锤），且跟随锚点重定位
  const top0 = await win.evaluate(() => parseFloat(document.querySelector('body > .sg-menu').style.top));
  // 滚动跟随：滚动后菜单不误关（粗暴 close 版被程序滚动误关，调试栈实锤）；
  // 锚点视口位置变化时菜单 top 必须跟着变（跟随重定位），没滚动到则只断言存活
  const scrollInfo = await win.evaluate(() => {
    const anchor0 = document.querySelector('.sgc-more').getBoundingClientRect().top;
    window.scrollBy(0, 120);
    const sc = document.scrollingElement;
    if (sc) sc.scrollTop = Math.max(0, sc.scrollTop + 120);
    const anchor1 = document.querySelector('.sgc-more').getBoundingClientRect().top;
    window.dispatchEvent(new Event('scroll'));
    return { anchor0, anchor1, moved: Math.abs(anchor1 - anchor0) > 5 };
  });
  await win.waitForTimeout(120);
  const m2 = await win.evaluate(() => {
    const m = document.querySelector('body > .sg-menu');
    return m ? { top: parseFloat(m.style.top) } : null;
  });
  ok('滚动后菜单不误关（存活）', () => assert(m2, '菜单被滚动误关'));
  ok('滚动跟随重定位（锚点动了菜单 top 必须动）', () => {
    if (!scrollInfo.moved) return;   // 页面本身滚不动 → 只看存活
    assert(m2 && m2.top !== top0, 'top0=' + top0 + ' after=' + JSON.stringify(m2) + ' scroll=' + JSON.stringify(scrollInfo));
  });
  await win.evaluate(() => document.querySelector('body > .sg-menu .danger').click());
  await win.waitForTimeout(60);
  const closed = await win.evaluate(() => !document.querySelector('.sg-menu'));
  ok('点取消订阅项（confirm 取消）后菜单收起', () => assert(closed, '菜单未收起'));

  console.log('\n=== B. dashTodo 引擎缺失错因分流 ===');
  await win.evaluate(() => {
    subsItems = [{
      id: 't1', name: 'Misamisaaa_a', url: 'https://space.bilibili.com/2', kind: 'bilibili',
      knownCount: 0, lastCheck: 0, lastFailAt: Date.now(),
      lastError: 'Error: spawn D:\\engines\\bili-probe ENOENT',
    }];
    libData = { groups: [], totalSize: 0, files: [] };
    window._files = [];
    try { renderDash(); } catch (e) { console && console.warn('renderDash warn:', e.message); }
  });
  await win.waitForTimeout(80);
  const todoTxt = await win.evaluate(() => {
    const el = document.getElementById('dashTodo');
    return el ? el.textContent : '';
  });
  ok('引擎缺失行标题=「下载引擎缺失，检查无法进行」（不再误标登录态失效）', () => {
    assert(/下载引擎缺失，检查无法进行/.test(todoTxt), 'dashTodo=' + todoTxt.slice(0, 200));
    assert(!/登录态可能失效/.test(todoTxt), '引擎缺失场景不得出现登录态文案');
  });
  await win.evaluate(() => {
    subsItems[0].lastError = 'gallery-dl 退出码 1：[bilibili] HTTP Error 403: Forbidden';
    try { renderDash(); } catch (e) {}
  });
  await win.waitForTimeout(60);
  const todoTxt2 = await win.evaluate(() => (document.getElementById('dashTodo') || {}).textContent || '');
  ok('登录态类错因仍标「检查失败，登录态可能失效」（分流不误伤）', () => {
    assert(/检查失败，登录态可能失效/.test(todoTxt2), 'dashTodo=' + todoTxt2.slice(0, 200));
  });

  console.log('\n=== C. 引擎页 ffmpeg 卡渲染（mock 无头：contextBridge 代理冻结不可打桩，走 verify_fused 同款 mock 通道）===');
  const { chromium } = require('playwright');
  const HTML = 'file://' + path.resolve(__dirname, '../app/index.html').replace(/\\/g, '/');
  const MOCK = `
  window.__engList = [
    { engine: 'yt-dlp', local: '2026.12.08.083811', remote: '2026.12.08.083811', url: 'https://github.com/yt-dlp/yt-dlp/releases/download/2026.12.08/yt-dlp_macos', needUpdate: false, stable: { version: '2026.12.08.083811', url: '', sha256: '', notes: '', page: '' }, dev: null },
    { engine: 'gallery-dl', local: '1.32.22', remote: '1.32.22', url: 'https://github.com/guanyafei00/Keepsake/releases/latest/download/gallery-dl-macos-x64', needUpdate: false, stable: { version: '1.32.22', url: '', sha256: 'a'.repeat(64), notes: '', page: '' }, dev: null },
    { engine: 'ffmpeg', local: null, remote: '6.1.1', url: 'https://github.com/guanyafei00/Keepsake/releases/latest/download/ffmpeg-macos-x64', needUpdate: true, stable: { version: '6.1.1', url: '', sha256: 'b'.repeat(64), notes: '', page: '' }, dev: null },
  ];
  const arr = () => Promise.resolve([]);
  const obj = () => Promise.resolve({});
  window.keepsake = {
    snapshot: () => Promise.resolve([]), tasks: arr, queue: arr, done: arr,
    subsList: () => Promise.resolve([]), subs: arr,
    libraryScan: () => Promise.resolve({ groups: [], totalFiles: 0, totalSize: 0 }), libraryList: arr,
    wereadState: obj, cookieInfo: () => Promise.resolve({}), pixivState: obj, asr: obj, engines: arr,
    strategySnapshot: () => Promise.resolve({ defaults: [], learned: {} }), strategyVersion: () => Promise.resolve('test'),
    loginState: () => Promise.resolve({}), xhsState: obj,
    checkUpdate: () => Promise.resolve(window.__engList),
    settingsGet: () => Promise.resolve({ ui: { theme: 'light', accent: 'brand', layout: 'grid' } }),
    settingsSetUi: obj, settingsSetCbz: obj, settingsSetAutoSubtitle: obj,
    checkAppUpdate: obj,
    on: () => {}, once: () => {}, removeListener: () => {},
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
  await page.evaluate(() => { switchPage('settings'); });
  await page.waitForTimeout(300);
  const eng = await page.evaluate(() => {
    const cards = [...document.querySelectorAll('#engineList .model')];
    return {
      n: cards.length,
      names: cards.map(c => (c.querySelector('.mt b') || {}).textContent || ''),
      ffCard: (() => {
        const c = cards.find(x => (x.querySelector('.mt b') || {}).textContent === 'ffmpeg');
        if (!c) return null;
        return { desc: c.querySelector('.d').textContent, hasUpdate: !!c.querySelector('[onclick*="applyEngineUpdateSel"]') };
      })(),
    };
  });
  ok('引擎页三卡：yt-dlp + gallery-dl + ffmpeg', () => assert(eng.n === 3 && eng.names.includes('ffmpeg'), JSON.stringify(eng)));
  ok('ffmpeg 卡：本地未安装 + 有「更新」按钮（手动装机入口）', () => {
    assert(eng.ffCard && /未安装/.test(eng.ffCard.desc) && eng.ffCard.hasUpdate, JSON.stringify(eng.ffCard));
  });
  ok('mock 通道全程无 pageerror', () => assert(mockErrors.length === 0, mockErrors.join(' | ').slice(0, 300)));
  await browser.close();

  ok('全程无 pageerror', () => assert(errors.length === 0, errors.join(' | ').slice(0, 300)));

  console.log(`\n=== 结果：${pass} PASS / ${fail} FAIL ===`);
  await app.close();
  try { fs.rmSync(e2eDir, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('脚本异常:', e); process.exit(2); });
