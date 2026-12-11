// 融合版骨架无头验证：⌘K 面板 + 详情抽屉 + 毛玻璃审计 + 主题三档/强调色三选 + 响应式 + 坑位
// 用法：NODE_PATH=<playwright node_modules> node _tools/verify_fused.js
const { chromium } = require('playwright');
const path = require('path');
const fs = require('fs');

const HTML = path.resolve(__dirname, '../app/index.html');
const url = 'file://' + HTML.replace(/\\/g, '/');
let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); console.log('  PASS', name); pass++; }
  catch (e) { console.log('  FAIL', name, '::', e.message); fail++; }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const SNAP = [
  { id: 't1', status: 'downloading', progress: 45, title: '视频A', engine: 'yt-dlp' },
  { id: 't3', status: 'done', title: '图文C', engine: 'gallery-dl', filePath: 'D:\\a\\c.png' }
];
const SUBS = [
  { id: 's1', name: 'UP主甲', knownCount: 50, paused: false },
  { id: 's2', name: 'UP主乙', knownCount: 30, paused: true }
];
const LIB = {
  groups: [
    { key: 'g1', uploader: 'UP主甲', site: 'bilibili', fileCount: 3, videoCount: 2, imageCount: 1, sizeText: '8.4 MB', lastMtime: Date.now() - 60000,
      files: [{ name: 'a.mp4', kind: 'video', path: 'D:\\a\\a.mp4', sizeText: '5 MB', mtime: Date.now() - 60000, hasText: true }, { name: 'b.jpg', kind: 'image', path: 'D:\\a\\b.jpg', sizeText: '2 MB', mtime: Date.now() - 90000, src: { via: 'single', url: 'https://e.com/b' } }] },
    { key: 'g2', uploader: 'UP主乙', site: 'youtube', fileCount: 2, videoCount: 1, imageCount: 0, sizeText: '4.1 MB', lastMtime: Date.now() - 120000,
      files: [{ name: 'c.mp4', kind: 'video', path: 'D:\\b\\c.mp4', sizeText: '4.1 MB', mtime: Date.now() - 120000 }, { name: 'c.srt', kind: 'other', path: 'D:\\b\\c.srt', sizeText: '12 KB', mtime: Date.now() - 110000 }] }
  ], totalFiles: 5, totalSize: 13107200
};

const MOCK = `
window.__snap = ${JSON.stringify(SNAP)};
window.__subs = ${JSON.stringify(SUBS)};
window.__lib = ${JSON.stringify(LIB)};
const arr = () => Promise.resolve([]);
const obj = () => Promise.resolve({});
window.keepsake = {
  snapshot: () => Promise.resolve(window.__snap), tasks: arr, queue: arr, done: arr,
  subsList: () => Promise.resolve(window.__subs), subs: arr,
  subsCheck: id => { window.__checkCalls = [...(window.__checkCalls || []), id]; return Promise.resolve([]); },
  subsResume: id => { const s = window.__subs.find(x => x.id === id); if (s) { s.userPaused = false; s.paused = false; } return Promise.resolve({ ok: true }); },
  subsAdd: u => { const s = { id: 's-' + Date.now(), kind: 'rss', name: '新订阅', knownCount: 0 }; window.__subs = [...window.__subs, s]; return Promise.resolve({ ok: true, sub: s }); },
  subsUpdate: (id, patch) => { const s = window.__subs.find(x => x.id === id); if (s) Object.assign(s, patch); return Promise.resolve({ ok: true }); },
  openFileLocal: p => { window.__openFileCalls = [...(window.__openFileCalls || []), p]; return Promise.resolve({ ok: true }); },
  libraryScan: () => Promise.resolve(window.__lib), libraryList: arr,
  wereadState: obj, cookieInfo: () => Promise.resolve({}), pixivState: obj, asr: obj, engines: arr,
  strategySnapshot: () => Promise.resolve({ defaults: [], learned: {} }), strategyVersion: () => Promise.resolve('test'),
  asrModels: () => Promise.resolve({ models: [], current: '' }), asrDeleteModel: obj, asrSetModel: obj,
  asrDownload: obj, asrCancelDownload: obj, asrSetMirror: obj,
  loginState: () => Promise.resolve({}),
  settingsGet: () => Promise.resolve({ ui: { theme: 'light', accent: 'brand', layout: 'grid' }, autoCbz: false, autoSubtitle: false }),
  settingsSetUi: p => Promise.resolve({ ui: { theme: p.theme, accent: p.accent, layout: 'grid' } }),
  settingsSetCbz: obj, settingsSetAutoSubtitle: obj,
  checkUpdate: obj, doUpdate: obj, refreshRules: obj,
  on: () => {}, once: () => {}, removeListener: () => {},
  openXhsWin: () => {}, openLogin: () => {}, openChannelsWin: () => {},
  textSearch: arr, reindex: obj, summarize: obj, transcribe: obj,
  onAsrProgress: () => {}, onAsrPhase: () => {}, onAsrDone: () => {}, onAsrError: () => {},
  onAsrDownloadProgress: () => {}, onEngineProgress: () => {}, onToast: () => {},
  onClipboardUrl: () => {}, onSubs: () => {}, onLibJob: () => {}, onLibraryRefresh: () => {},
  onQueue: () => {}, onInterrupted: () => {},
  onTask: () => {}, onDone: () => {}, onRule: () => {}, onLog: () => {}, onEngine: () => {}, onXhs: () => {}
};
window.keepsake = new Proxy(window.keepsake, { get(t, k) { return k in t ? t[k] : () => Promise.resolve({}); } });
document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('onboardMask')?.remove();
  try { localStorage.setItem('keepsake-onboarded', '1'); } catch (e) {}
});
`;

(async () => {
  const browser = await chromium.launch({ headless: true, executablePath: process.env.PW_CHROME_PATH || undefined });
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript(MOCK);
  const page = await ctx.newPage();
  const errors = [];
  page.on('pageerror', e => errors.push(e.stack || e.message));
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(900);

  console.log('\n=== A. 融合版骨架结构 ===');
  const base = await page.evaluate(() => ({
    toolbar: !!document.querySelector('.toolbar'),
    brand: !!document.querySelector('.sidebar .logo .logo-name') && !document.querySelector('.tb-brand'),
    xhsSide: !!document.querySelector('.side-foot #xhsWinBtn'),
    xhsToolbar: !!document.querySelector('.toolbar #xhsWinBtn'),
    sideOrder: (() => { const ids = [...document.querySelectorAll('.side-item[data-view]')].map(n => n.dataset.view); return ids.join(','); })(),
    search: !!document.querySelector('.toolbar .search input#libKw'),
    tbUrl: !!document.getElementById('tbUrl'),
    tbBtn: (document.getElementById('btnTbAdd') || {}).textContent,
    tbStatus: !!document.getElementById('tbStatus'),
    omniCard: !!document.getElementById('omniCard'),
    viewHeading: !!document.getElementById('viewHeading'),
    sidebar: !!document.querySelector('.app > aside.sidebar'),
    navs: [...document.querySelectorAll('.side-item[data-view]')].map(n => n.dataset.view).filter(Boolean),
    grp: 0,
    foot: !!document.querySelector('.side-foot #loginBadge'),
    cmdk: !!document.getElementById('cmdkOverlay') && !!document.getElementById('cmdkInput'),
    drawer: !!document.getElementById('libDrawer'),
    pages: [...document.querySelectorAll('.main .page')].map(p => p.id),
    app: !!document.getElementById('app')
  }));
  ok('工具栏 preview 终态：Omnibar 粘贴框（Enter 归档/订阅，非链接走检索）+ Ctrl+K + 状态簇 + 视图标题', () => assert(base.toolbar && base.tbUrl && base.tbStatus && base.search && base.omniCard && base.viewHeading && !base.xhsToolbar, JSON.stringify(base)));
  ok('侧栏五工作区（preview 终态 2026-12-07）：巡检→订阅→任务→档案→系统，小红书入口在侧栏脚部', () => assert(base.xhsSide && base.sideOrder === 'guard,subs,tasks,library,system', JSON.stringify(base.sideOrder)));
  ok('preview 五工作区侧栏：side-item×5 顺序正确、无 rss/strategy/adv 独立入口', () => assert(base.sidebar && base.navs.length === 5 && base.grp === 0 && base.navs[0] === 'guard' && !base.navs.includes('rss') && !base.navs.includes('strategy') && !base.navs.includes('adv'), JSON.stringify({ navs: base.navs, grp: base.grp })));
  ok('侧栏底部状态区（登录/规则/引擎更新入口）', () => assert(base.foot, 'no side-foot'));
  ok('⌘K 面板容器在位', () => assert(base.cmdk, 'no cmdk'));
  ok('详情抽屉在位', () => assert(base.drawer, 'no drawer'));
  ok('六页 id 齐全（六视图改版：strategy/adv 并入设置单页，守护台/转写文稿新增）', () => assert(['page-dash', 'page-tasks', 'page-lib', 'page-trans', 'page-settings'].every(x => base.pages.includes(x)) && !base.pages.includes('page-strategy') && !base.pages.includes('page-adv') && !base.pages.includes('page-rss'), JSON.stringify(base.pages)));
  const onPageLib = await page.evaluate(() => (document.querySelector('.page.on') || {}).id === 'page-dash');
  ok('六视图改版：默认页 = 守护台（启动第一眼）', () => assert(onPageLib));
  const sideShell = await page.evaluate(() => !!document.querySelector('.side-item[data-view="library"]') && !!document.querySelector('.side-item[data-view="subs"]') && !!document.getElementById('sideSubCnt') && !document.getElementById('sideSubList'));
  const smartGroup = await page.evaluate(() => [...document.querySelectorAll('.side-item')].some(n => n.textContent.includes('档案')) && [...document.querySelectorAll('.side-item')].some(n => n.textContent.includes('巡检')) && !!document.getElementById('l-fileAll') && !!document.getElementById('l-fileOnly') && !!document.getElementById('l-fileManual'));
  ok('preview 五工作区：档案/订阅入口在侧栏 + 计数 id 在位（fileAll/fileOnly 隐藏挂点）', () => assert(smartGroup && sideShell));
  const manageLink = await page.evaluate(() => !document.querySelector('.side-manage') && !document.getElementById('subsMgmtBtn'));
  ok('侧栏与订阅主页页头均无「管理」入口（2026-11-25 二次拍板撤页头⚙管理）；管理页走 ⌘K「订阅管理」', () => assert(manageLink));

  console.log('\n=== B. backdrop-filter 只在 4 个固定面 ===');
  const bf = await page.evaluate(() => {
    const faces = [];
    for (const el of document.querySelectorAll('*')) {
      const cs = getComputedStyle(el);
      const v = cs.backdropFilter || cs.webkitBackdropFilter || 'none';
      if (v && v !== 'none') faces.push(el.id ? '#' + el.id : el.tagName.toLowerCase() + '.' + (el.className || '').toString().split(' ')[0]);
    }
    return faces;
  });
  ok('毛玻璃 = 仅缩略图角标/图片浮层（原型契约：面板零毛玻璃，toolbar/sidebar/cmdk/drawer 全实底）', () => {
    const ALLOWED = ['lpill'];   // 2026-12-06 原型对齐：白面板全部实底，仅媒体卡图上角标保留 blur 保证可读性
    const norm = faces => faces.map(f => {
      const s = f.replace(/^#/, '');
      if (s === 'libDrawer') return 'drawer';
      return s.split('.').pop();
    });
    const got = [...new Set(norm(bf))];
    assert(got.every(c => ALLOWED.includes(c)), 'unexpected=' + JSON.stringify(bf));
  });

  console.log('\n=== C. 六页切换 + 渲染 ===');
  for (const p of ['dash', 'tasks', 'lib', 'trans', 'settings']) {
    await page.evaluate(pg => window.switchPage(pg), p);
    await page.waitForTimeout(200);
    const on = await page.evaluate(pg => document.getElementById('page-' + pg).classList.contains('on'), p);
    ok(`切换到 ${p} 页`, () => assert(on, 'not on'));
  }
  // 六视图改版：strategy/adv 重定向到设置页（不炸、不留悬空页）
  await page.evaluate(() => window.switchPage('strategy'));
  await page.waitForTimeout(200);
  const redirStrategy = await page.evaluate(() => document.getElementById('page-settings').classList.contains('on') && !document.getElementById('page-strategy'));
  ok('限流策略重定向到设置页（page-strategy 已撤）', () => assert(redirStrategy));
  await page.evaluate(() => window.switchPage('adv'));
  await page.waitForTimeout(200);
  const redirAdv = await page.evaluate(() => document.getElementById('page-settings').classList.contains('on') && !document.getElementById('page-adv'));
  ok('高级重定向到设置页（page-adv 已撤）', () => assert(redirAdv));
  /* 2026-12-08 重写：旧断言（.subgcard 卡墙/.rv-src 全宽列表/.rv-tbl--queue 九列表/.rv-media 卡）
     已随 ks-row 行语言 + 队列策略条改版失效，按当前 DOM（ks-row/策略条/队列三件套）重写。历史见 git。 */
  console.log('\n=== C2. 七视图组件与 IPC（2026-12-08 重写）===');
  await page.evaluate(() => switchPage('tasks')); await page.waitForTimeout(250);
  const taskRv = await page.evaluate(() => ({
    rows: document.querySelectorAll('#rvQueueRows .ks-row').length,
    strategy: !!document.querySelector('#kpiHost .banner-strip'),
    engBadge: (((document.querySelector('#kpiHost .banner-strip') || {}).textContent) || '').includes('引擎'),
    paste: !!document.querySelector('#kpiHost .kpi-paste #urls'),
    addBtn: (((document.querySelector('#kpiHost #btnAdd') || {}).textContent) || '').includes('加入队列'),
    seg3: document.querySelectorAll('#p2TaskBar .seg button').length,
    trio: ['完成后暂停','重试全部失败','全部取消','已忽略','清除已完成'].every(t => [...document.querySelectorAll('#p2TaskBar button')].some(b => b.textContent.includes(t))),
    pauseFake: [...document.querySelectorAll('#page-tasks button')].some(b => b.textContent.includes('暂停队列')),
    ignoreBtn: [...document.querySelectorAll('#rvQueueRows button')].some(b => (b.textContent || '').trim() === '忽略')
  }));
  ok('任务页：策略条+引擎徽章+粘贴框+三态分段+队列三件套按钮，无暂停假按钮', () => assert(taskRv.rows >= 2 && taskRv.strategy && taskRv.engBadge && taskRv.paste && taskRv.addBtn && taskRv.seg3 === 3 && taskRv.trio && !taskRv.pauseFake && taskRv.ignoreBtn, JSON.stringify(taskRv)));

  await page.evaluate(() => libViewGo('subs')); await page.waitForTimeout(250);
  const subRv = await page.evaluate(() => ({
    title: (document.getElementById('libTitle') || {}).textContent,
    rows: document.querySelectorAll('#libList .inset-group > .ks-row').length,
    chips: document.querySelectorAll('#rvSubFilters [data-sub-filter]').length,
    add: !!document.getElementById('rvSubUrl'),
    names: [...document.querySelectorAll('#libList .row-title')].map(x => (x.textContent || '').trim().split(/\s+/)[0]),
    pri: [...document.querySelectorAll('#libList .ks-row .ks-btn.pri')].map(b => (b.textContent || '').trim())
  }));
  ok('订阅行列表：标题「订阅源」+2行+4状态chips+页内添加栏+智能按钮（同步/恢复追更）', () => assert(subRv.title === '订阅源' && subRv.rows === 2 && subRv.chips === 4 && subRv.add && subRv.names.includes('UP主甲') && subRv.pri.includes('同步') && subRv.pri.includes('恢复追更'), JSON.stringify(subRv)));

  await page.evaluate(() => { const b = document.querySelector('#libList .ks-row .sgc-more'); if (b) b.click(); }); await page.waitForTimeout(130);
  const moreMenu = await page.evaluate(() => {
    // 2026-12-09 起菜单 portal 到 body（fixed 定位，z=300）——.inset-group overflow:clip 裁剪修复。
    // 菜单选择器必须查 body 直挂，不能再查 #libList 内部
    const menu = document.querySelector('body > .sg-menu');
    if (!menu) return { open: false };
    const r = menu.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, Math.min(r.top + r.height / 2, window.innerHeight - 4));
    return { open: true, z: getComputedStyle(menu).zIndex, portal: menu.parentElement === document.body, hit: menu.contains(hit), hitEl: hit ? hit.tagName + '.' + String(hit.className).slice(0, 50) : 'null', items: [...menu.querySelectorAll('button')].map(b => (b.textContent || '').trim()) };
  });
  ok('···菜单：portal 到 body 置顶 z=300 + 菜单动作（查看归档/暂停订阅/取消订阅）可命中', () => assert(moreMenu.open && moreMenu.portal && moreMenu.z === '300' && ['查看归档','暂停订阅','取消订阅'].every(t => moreMenu.items.some(x => x.includes(t))), JSON.stringify(moreMenu)));
  await page.evaluate(() => closeSubMenus());

  await page.evaluate(() => { window.__checkCalls = []; const b = document.querySelector('#libList .ks-row .ks-btn.pri'); if (b) b.click(); }); await page.waitForTimeout(400);
  const subIpc = await page.evaluate(() => ({ calls: window.__checkCalls || [], busy: !!document.querySelector('#libList .ks-btn.busy') }));
  ok('订阅「同步」只调用一次 subsCheck 且退出 busy', () => assert((subIpc.calls || []).filter(x => x === 's1').length === 1 && !subIpc.busy, JSON.stringify(subIpc)));

  await page.evaluate(() => { window.__checkCalls = []; const bs = [...document.querySelectorAll('#libList .ks-row .ks-btn.pri')]; if (bs[1]) bs[1].click(); }); await page.waitForTimeout(400);
  const resumed2 = await page.evaluate(() => ({ calls: window.__checkCalls || [], paused: window.__subs[1].userPaused === true }));
  ok('「恢复追更」调用 subsResume 并立即检查一次（s2）', () => assert((resumed2.calls || []).includes('s2') && !resumed2.paused, JSON.stringify(resumed2)));

  await page.evaluate(() => { const r = document.querySelector('#libList .inset-group > .ks-row'); if (r) r.click(); }); await page.waitForTimeout(250);
  const groupRv = await page.evaluate(() => ({
    title: (document.getElementById('libTitle') || {}).textContent,
    rows: document.querySelectorAll('#libList .ks-row.file-row').length,
    back: !!(document.getElementById('libBackBtn') || {}).style && document.getElementById('libBackBtn').style.display !== 'none',
    kw: (document.getElementById('libKw') || {}).value
  }));
  ok('订阅行下钻：页头组名 + 2 条文件行 + 返回钮 + 不落关键词', () => assert(groupRv.title === 'UP主甲' && groupRv.rows === 2 && groupRv.back && groupRv.kw === '', JSON.stringify(groupRv)));

  await page.evaluate(() => { window.__openFileCalls = []; const r = document.querySelector('#libList .ks-row.file-row'); if (r) r.click(); }); await page.waitForTimeout(150);
  const cardOpen = await page.evaluate(() => ({ drawer: isLibDrawerOpen(), opened: window.__openFileCalls.length, width: document.getElementById('libDrawer') ? document.getElementById('libDrawer').getBoundingClientRect().width : 0, tabs: document.querySelectorAll('[data-drawer-tab]').length }));
  ok('点文件行只开430px文件/文稿抽屉，不直接启动外部程序', () => assert(cardOpen.drawer && cardOpen.opened === 0 && Math.abs(cardOpen.width - 430) < 1 && cardOpen.tabs === 2, JSON.stringify(cardOpen)));
  await page.evaluate(() => { const b = document.querySelector('#libDrawerBody .rv-drawer__actions .rv-btn--primary'); if (b) b.click(); }); await page.waitForTimeout(150);
  const drawerOpenFile = await page.evaluate(() => ({ calls: window.__openFileCalls || [], drawer: isLibDrawerOpen() }));
  ok('抽屉主操作才调用openFileLocal且抽屉保持', () => assert(drawerOpenFile.calls.length === 1 && (drawerOpenFile.calls[0] || '').includes('a.mp4') && drawerOpenFile.drawer, JSON.stringify(drawerOpenFile)));

  await page.evaluate(() => { closeLibDrawer(); libViewGo('manual'); }); await page.waitForTimeout(250);
  await page.evaluate(() => [...document.querySelectorAll('#libList .lib-group-head')].forEach(h => { if (h.getAttribute('aria-expanded') !== 'true') h.click(); })); await page.waitForTimeout(200);
  const manualRv = await page.evaluate(() => ({ title: (document.getElementById('libTitle') || {}).textContent, rows: document.querySelectorAll('#libList .ks-row.file-row').length, facet: !!document.querySelector('#libList .rv-facet'), manualChip: !!document.getElementById('rvManualChip'), nav: ((document.querySelector('.side-item.on') || {}).dataset || {}).view || '' }));
  ok('档案库侧栏默认全量 4 条（按人分组展开后），仅看手动chip在位', () => assert(manualRv.title === '档案库' && manualRv.rows === 4 && manualRv.manualChip && manualRv.nav === 'library', JSON.stringify(manualRv)));
  await page.evaluate(() => toggleManualOnly()); await page.waitForTimeout(150);
  const manualFiltered = await page.evaluate(() => ({ rows: document.querySelectorAll('#libList .ks-row.file-row').length, pressed: document.getElementById('rvManualChip').getAttribute('aria-pressed') }));
  ok('仅看手动chip实际过滤到b.jpg一条', () => assert(manualFiltered.rows === 1 && manualFiltered.pressed === 'true', JSON.stringify(manualFiltered)));
  await page.evaluate(() => { libManualOnly = false; const mc = document.getElementById('rvManualChip'); if (mc) mc.setAttribute('aria-pressed','false'); libViewGo('only'); }); await page.waitForTimeout(250);
  const onlyRv = await page.evaluate(() => ({ rows: document.querySelectorAll('#libList .ks-row.file-row').length, media: document.querySelectorAll('#libList .rv-media').length, title: (document.getElementById('libTitle') || {}).textContent }));
  ok('仅文件名：ks-row 行形态、无假封面卡、标题正确', () => assert(onlyRv.rows === 1 && onlyRv.media === 0 && onlyRv.title === '仅文件名', JSON.stringify(onlyRv)));
  await page.evaluate(() => { const r = document.querySelector('#libList .ks-row.file-row'); if (r) r.click(); }); await page.waitForTimeout(150);
  const onlyDrawer = await page.evaluate(() => ({ open: isLibDrawerOpen(), title: (document.querySelector('#libDrawerBody .d-title') || {}).textContent }));
  ok('仅文件名复用430px抽屉且标题=文件名', () => assert(onlyDrawer.open && onlyDrawer.title === 'c.srt', JSON.stringify(onlyDrawer)));
  await page.evaluate(() => { closeLibDrawer(); libViewGo('subs'); }); await page.waitForTimeout(250);
  const backSubs = await page.evaluate(() => ({ title: (document.getElementById('libTitle') || {}).textContent, rows: document.querySelectorAll('#libList .inset-group > .ks-row').length }));
  ok('回订阅主页：标题「订阅源」+ 2 行恢复', () => assert(backSubs.title === '订阅源' && backSubs.rows === 2, JSON.stringify(backSubs)));
  await page.evaluate(() => { document.getElementById('tbUrl').value='https://space.bilibili.com/999';window.__subsAddCalls=0;const orig=window.keepsake.subsAdd;window.keepsake.subsAdd=(...a)=>{window.__subsAddCalls++;return orig(...a);};addUrls('tb'); }); await page.waitForTimeout(700);
  const topAdd = await page.evaluate(() => ({calls:window.__subsAddCalls,cleared:document.getElementById('tbUrl').value==='',count:document.getElementById('sideSubCnt').textContent}));
  ok('顶栏主页地址仍走subsAdd一次并清空输入+计数更新', () => assert(topAdd.calls===1 && topAdd.cleared && topAdd.count==='3', JSON.stringify(topAdd)));
  await page.evaluate(() => { window.__subs=window.__subs.slice(0,2);loadSubs(); });
  await page.waitForFunction(() => document.querySelectorAll('#libList .row-title').length >= 2, null, { timeout: 4000 }).catch(() => {});
  await page.evaluate(() => { setLibKw('UP主甲'); libViewGo('subs'); });
  await page.waitForTimeout(400);
  const residualKw = await page.evaluate(() => ({kw:document.getElementById('libKw').value,rows:document.querySelectorAll('#libList .inset-group > .ks-row').length,rowInfo:[...document.querySelectorAll('#libList .inset-group > .ks-row')].map(r=>(String(r.className)+'|'+(r.textContent||'').slice(0,20)).slice(0,60))}));
  ok('残留搜索词切订阅主页会清空且恢复全量列表', () => assert(residualKw.kw==='' && residualKw.rows===2, JSON.stringify(residualKw)));
  await page.evaluate(() => switchPage('trans')); await page.waitForTimeout(300);
  const transRv = await page.evaluate(() => ({cols:document.querySelectorAll('#transList thead th').length,rows:document.querySelectorAll('#transList tbody tr').length,fake:[...document.querySelectorAll('#page-trans button')].some(b=>/插队|取消转写/.test(b.textContent))}));
  ok('转写文稿六列表且无取消/插队假按钮', () => assert(transRv.cols===6 && transRv.rows>=1 && !transRv.fake, JSON.stringify(transRv)));

  console.log('\n=== D. ⌘K 面板 ===');
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(120);
  let st = await page.evaluate(() => ({ open: isCmdkOpen(), focused: document.activeElement === document.getElementById('cmdkInput'), items: document.querySelectorAll('#cmdkList .ck-item').length }));
  ok('Ctrl+K 打开面板并聚焦输入框（快速操作列表）', () => assert(st.open && st.focused && st.items >= 4, JSON.stringify(st)));
  // > 指令模式
  await page.keyboard.insertText('>粘贴链接');
  await page.waitForTimeout(120);
  st = await page.evaluate(() => {
    const rows = [...document.querySelectorAll('#cmdkList .ck-item .ck-title')].map(x => x.textContent);
    return { rows, sel: document.querySelector('#cmdkList .ck-item.sel .ck-title')?.textContent };
  });
  ok('> 出动作列表且「粘贴链接下载」命中', () => assert(st.rows.some(r => r.includes('粘贴链接下载')), JSON.stringify(st.rows)));
  // Enter 触发（源码含 isComposing 防中文输入法误触发）
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  st = await page.evaluate(() => ({ open: isCmdkOpen(), page: (document.querySelector('.page.on') || {}).id, focus: document.activeElement === document.getElementById('urls') }));
  ok('Enter 执行：跳任务队列页并聚焦粘贴框且面板关闭', () => assert(!st.open && st.page === 'page-tasks' && st.focus, JSON.stringify(st)));
  const src = fs.readFileSync(HTML, 'utf-8');
  ok('Enter 带 !e.isComposing 检查（中文输入法防误触）', () => assert(src.includes("e.key === 'Enter' && !e.isComposing"), 'no isComposing guard'));
  // >切深色
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(100);
  await page.keyboard.insertText('>切深色');
  await page.waitForTimeout(100);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  st = await page.evaluate(() => ({ theme: document.documentElement.dataset.theme, cur: currentUi.theme, sel: document.getElementById('uiThemeSel').value }));
  ok('>切深色：data-theme=dark 且持久化走 settingsSetUi', () => assert(st.theme === 'dark' && st.cur === 'dark' && st.sel === 'dark', JSON.stringify(st)));
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(100);
  await page.keyboard.insertText('>切浅色');
  await page.waitForTimeout(100);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(200);
  st = await page.evaluate(() => document.documentElement.dataset.theme);
  ok('>切浅色回 light', () => assert(st === 'light', st));
  // >任务 直接切页
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(100);
  await page.keyboard.insertText('>任务');
  await page.waitForTimeout(100);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(150);
  st = await page.evaluate(() => (document.querySelector('.page.on') || {}).id);
  ok('>任务 直接切到任务页', () => assert(st === 'page-tasks', st));
  // 关键词搜索映射媒体库搜索函数
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(100);
  await page.keyboard.insertText('UP主甲');
  await page.waitForTimeout(120);
  st = await page.evaluate(() => ({ items: document.querySelectorAll('#cmdkList .ck-item').length, first: document.querySelector('#cmdkList .ck-item .ck-title')?.textContent }));
  ok('关键词命中媒体库分组 + 搜索直达项', () => assert(st.items >= 2 && st.first.includes('UP主甲'), JSON.stringify(st)));
  await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
  st = await page.evaluate(() => ({ page: (document.querySelector('.page.on') || {}).id, drawer: isLibDrawerOpen() }));
  ok('Enter 打开媒体库分组详情抽屉', () => assert(st.page === 'page-lib' && st.drawer, JSON.stringify(st)));
  // 选「在媒体库搜索…」直达项（映射到现有 setLibKw）
  await page.keyboard.press('Control+k');
  await page.waitForTimeout(100);
  await page.keyboard.insertText('UP主乙');
  await page.waitForTimeout(120);
  await page.evaluate(() => { cmdkMove(cmdkResults.length - 1); });
  await page.keyboard.press('Enter');
  await page.waitForTimeout(300);
  st = await page.evaluate(() => ({ kw: document.getElementById('libKw').value, cards: document.querySelectorAll('#libList .lcard').length }));
  ok('搜索直达项把关键词填入媒体库搜索框（setLibKw）', () => assert(st.kw === 'UP主乙', JSON.stringify(st)));
  // Esc 分层关闭（⌘K > 通用模态 > 抽屉；订阅/下载模态层已撤，入口收敛到各自页面）
  // 经典三层
  await page.evaluate(() => { openCmdk(); });
  await page.waitForTimeout(80);
  await page.evaluate(() => { openModal('测试模态', 'x'); openLibDrawer('g1'); });
  await page.waitForTimeout(150);
  st = await page.evaluate(() => ({ cmdk: isCmdkOpen(), modal: document.getElementById('modal').style.display, drawer: isLibDrawerOpen() }));
  ok('三层同时打开（⌘K > 模态 > 抽屉）', () => assert(st.cmdk && st.modal === 'flex' && st.drawer, JSON.stringify(st)));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(80);
  st = await page.evaluate(() => ({ cmdk: isCmdkOpen(), modal: document.getElementById('modal').style.display, drawer: isLibDrawerOpen() }));
  ok('Esc 第 1 层：只关 ⌘K', () => assert(!st.cmdk && st.modal === 'flex' && st.drawer, JSON.stringify(st)));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(80);
  st = await page.evaluate(() => ({ modal: document.getElementById('modal').style.display, drawer: isLibDrawerOpen() }));
  ok('Esc 第 2 层：关模态，抽屉仍在', () => assert(st.modal === 'none' && st.drawer, JSON.stringify(st)));
  await page.keyboard.press('Escape');
  await page.waitForTimeout(80);
  st = await page.evaluate(() => isLibDrawerOpen());
  ok('Esc 第 3 层：关抽屉', () => assert(!st, 'drawer still open'));

  console.log('\n=== E. 媒体库抽屉 / CBZ / AI 挂点 ===');
  await page.evaluate(() => { document.getElementById('libKw').value = ''; setLibKw(''); libViewGo('manual'); });
  await page.waitForTimeout(300);
  await page.evaluate(() => [...document.querySelectorAll('#libList .lib-group-head')].forEach(h => { if (h.getAttribute('aria-expanded') !== 'true') h.click(); }));
  await page.waitForTimeout(200);
  await page.evaluate(() => { const r = document.querySelector('#libList .ks-row.file-row'); if (r) r.click(); });
  await page.waitForTimeout(200);
  st = await page.evaluate(() => ({
    open: isLibDrawerOpen(),
    title: document.querySelector('#libDrawerBody .d-title')?.textContent,
    rows: document.querySelectorAll('#libDrawerBody .d-row').length,
    files: document.querySelectorAll('#libDrawerBody .d-file').length,
    tabs: document.querySelectorAll('[data-drawer-tab]').length,
    width: libDrawer.getBoundingClientRect().width
  }));
  ok('点档案卡打开430px单文件抽屉：完整文件名+五行真实信息（含A2归档清单行）+文件/文稿tabs', () => assert(st.open && st.title === 'a.mp4' && st.rows === 5 && st.files === 0 && st.tabs === 2 && Math.abs(st.width-430)<1, JSON.stringify(st)));
  const dOps = await page.evaluate(() => document.querySelectorAll('#libDrawerBody #rvDrawerFile .d-actions .x').length);
  ok('单文件抽屉保留真实操作挂点（a.mp4：AI/转写/双语/烧字幕/来源/文件夹/删除等8项）', () => assert(dOps === 8, 'ops=' + dOps));
  const dCtx = await page.evaluate(() => ({
    rows: [...document.querySelectorAll('#libDrawerBody .d-row')].map(x => x.textContent).join('|'),
    svgIco: document.querySelectorAll('#libDrawerBody svg.ico').length,
    primary: document.querySelector('#libDrawerBody .rv-drawer__actions .rv-btn--primary')?.textContent.trim()
  }));
  ok('单文件抽屉：类型行+真实字段+SVG图标+打开文件主操作', () => assert(dCtx.rows.includes('类型') && dCtx.rows.includes('视频') && dCtx.svgIco > 0 && dCtx.primary.includes('打开文件'), JSON.stringify(dCtx)));
  const noFakeRecheck = await page.evaluate(() => ![...document.querySelectorAll('#libDrawerBody button')].some(b=>b.textContent.includes('检查原文')));
  ok('视频文件不显示无对应IPC的检查原文假按钮', () => assert(noFakeRecheck));
  await page.evaluate(() => { [...document.querySelectorAll('#libDrawerBody .rv-drawer__actions .rv-btn')].find(b => b.textContent.includes('定位订阅源')).click(); });
  await page.waitForTimeout(200);
  const grpDrawer = await page.evaluate(() => ({
    title: document.querySelector('#libDrawerBody .d-head56 .nm')?.textContent,
    files: document.querySelectorAll('#libDrawerBody .d-file').length
  }));
  const dOpsGrp = await page.evaluate(() => document.querySelectorAll('#libDrawerBody .d-file .df-ops .x').length);
  ok('整组档案抽屉可达：标题=UP主甲+2文件行+行内真实操作挂点≥10', () => assert(grpDrawer.title === 'UP主甲' && grpDrawer.files === 2 && dOpsGrp >= 10, JSON.stringify({ ...grpDrawer, ops: dOpsGrp })));
  const subMgmt = await page.evaluate(() => [...document.querySelectorAll('#libDrawerBody .d-actions .btn-mini')].map(b=>b.textContent.trim()).join('|'));
  ok('整组抽屉保留订阅设置/关键词/回溯/原链接/取消订阅管理区', () => assert(['订阅设置','关键词过滤','全部加入下载队列','原链接','取消订阅'].every(x=>subMgmt.includes(x)), subMgmt));
  await page.evaluate(() => closeLibDrawer());
  await page.evaluate(() => switchPage('settings'));
  await page.waitForTimeout(250);
  const setCount = await page.evaluate(() => ({cards:document.querySelectorAll('#page-settings .setCard[data-set-id]').length,version:document.getElementById('appVer')?.textContent||''}));
  ok('设置17个旧id全部唯一迁移且版本号挂点未丢失', () => assert(setCount.cards===17 && setCount.version.startsWith('当前 '), JSON.stringify(setCount)));
  const setSubsCard = await page.evaluate(() => {const c=document.getElementById('set-subs');return{exists:!!c,gone:[...c.querySelectorAll('button')].some(b=>b.textContent.includes('导出 CSV')),capacity:!!document.getElementById('subsCapacity')};});
  ok('订阅追更设置卡保留删帖导出与目录容量', () => assert(setSubsCard.exists && setSubsCard.gone && setSubsCard.capacity, JSON.stringify(setSubsCard)));
  const setTab = await page.evaluate(() => {
    const grpHeads = [...document.querySelectorAll('#page-settings .setNavGroup.grp-click')];
    const pills = [...document.querySelectorAll('#rvSetNav .setNavItem')].map(b => b.textContent);
    const details = [...document.querySelectorAll('#page-settings details.setCard')];
    const syncPill = document.querySelector('#rvSetNav .setNavItem[data-set="rvgroup:存储与同步"]');
    if (syncPill) syncPill.click();
    const opened = ['set-subs', 'set-strategy', 'set-data'].map(id => { const c = document.getElementById(id); return c ? c.open : null; });
    const firstPill = document.querySelector('#rvSetNav .setNavItem[data-set="rvgroup:站点通行证"]');
    if (firstPill) firstPill.click();
    const allOpen = details.every(c => c.open);
    return { grpHeads: grpHeads.length, pills, detailsN: details.length, opened, allOpen };
  });
  ok('设置=4段seg导航；17卡片details全开，分组pill切换可达（2026-12-08 现状）', () => assert(setTab.grpHeads === 0 && setTab.pills.length === 4 && setTab.detailsN === 17 && setTab.opened.every(x => x !== false) && setTab.allOpen, JSON.stringify(setTab)));
  const setAll = await page.evaluate(() => {
    const ids=['set-strategy','set-engines','set-proxy','set-cookies','set-asr','set-ai','set-data','set-native','set-weread','set-bridge'];
    return { found:ids.filter(id=>{const c=document.getElementById(id);return c&&c.closest('#page-settings');}).length,
      unique:[...document.querySelectorAll('[id^="set-"]')].every(c=>document.querySelectorAll('[id="'+c.id+'"]').length===1) };
  });
  ok('策略卡+原高级10卡全部在设置页内且id唯一', () => assert(setAll.found === 10 && setAll.unique, JSON.stringify(setAll)));
  const obGoAdv = await page.evaluate(() => { switchPage('tasks'); obGo('set-cookies'); const on = (document.querySelector('.page.on') || {}).id; const open = document.getElementById('set-cookies').open; switchPage('tasks'); return { on, open }; });
  ok('obGo(set-cookies)：直达设置页并展开Cookie卡，不再隐藏其它卡', () => assert(obGoAdv.on === 'page-settings' && obGoAdv.open, JSON.stringify(obGoAdv)));
  const setSearch = await page.evaluate(() => ({ searchGone: !document.getElementById('rvSetSearch') && !document.querySelector('#page-settings input.setSearch'), nav: document.querySelectorAll('#rvSetNav .setNavItem').length }));
  ok('设置页页内搜索已撤（2026-12-07 拍板），seg 四段切换在位', () => assert(setSearch.searchGone && setSearch.nav === 4, JSON.stringify(setSearch)));
  const xhsTruth = await page.evaluate(() => document.getElementById('xhsStateCard').textContent);
  ok('小红书状态不把hasCaptured冒充登录，API缺字段时显示未知', () => assert(xhsTruth.includes('登录状态未知') && !xhsTruth.includes('已登录'), xhsTruth));
  ok('源码保留 makeCbz / aiPanel / 仅文件名 / 公众号挂点', () => {
    assert(src.includes('makeCbz') && src.includes('aiPanel') && src.includes('仅文件名') && src.includes('setCardWeread'), 'hook gone');
  });

  console.log('\n=== F. 主题三档 + 强调色三选 ===');
  st = await page.evaluate(() => ({
    opts: [...document.querySelectorAll('#uiThemeSel option')].map(o => o.value),
    accents: [...document.querySelectorAll('#uiAccentSel option')].map(o => o.value),
    autoListener: typeof _sysThemeDark !== 'undefined' && typeof resolvedTheme === 'function'
  }));
  ok('主题三档（浅/深/跟随系统）+ 强调色三选', () => assert(st.opts.join() === 'light,dark,auto' && st.accents.join() === 'brand,purple,green', JSON.stringify(st)));
  ok('跟随系统 matchMedia 机制在位', () => assert(st.autoListener, 'no matchMedia'));
  for (const a of ['purple', 'green', 'brand']) {
    const acc = await page.evaluate(x => { document.documentElement.dataset.accent = x; return getComputedStyle(document.documentElement).getPropertyValue('--acc').trim(); }, a);
    ok(`强调色 ${a} 变量生效`, () => assert(acc.length > 0, acc));
  }
  // UI v4：顶栏主题钮已撤（定稿顶栏只有粘贴框+归档+Ctrl+K+状态簇），主题循环改走 setUiTheme 正规通道
  await page.evaluate(() => { currentUi.theme = 'light'; setUiTheme('dark'); });
  await page.waitForTimeout(150);
  const t1 = await page.evaluate(() => document.documentElement.dataset.theme);
  await page.evaluate(() => setUiTheme('auto'));
  await page.waitForTimeout(150);
  const t2 = await page.evaluate(() => currentUi.theme);
  ok('setUiTheme 循环切换（light→dark→auto）', () => assert(t1 === 'dark' && t2 === 'auto', t1 + '/' + t2));

  console.log('\n=== F2. 入口去重 + 档案库过滤 ===');
  await page.evaluate(() => { document.getElementById('libKw').value = ''; setLibKw(''); libViewGo('subs'); enterLibGroup('g1'); });
  await page.waitForTimeout(300);
  await page.evaluate(() => { const r = document.querySelector('#libList .ks-row.file-row'); if (r) r.click(); });
  await page.waitForTimeout(200);
  st = await page.evaluate(() => ({
    drawer: isLibDrawerOpen(),
    title: document.querySelector('#libDrawerBody .d-title')?.textContent,
    coverImg: !!document.querySelector('#libList .rv-media__thumb img[src^="file://"]'),
    kindPill: document.querySelectorAll('#libList .rv-media__kind').length
  }));
  ok('订阅下钻：点文件行开单文件抽屉（ks-row 行形态）', () => assert(st.drawer && st.title === 'a.mp4', JSON.stringify(st)));
  await page.evaluate(() => document.querySelector('#libDrawerScrim').click());
  st = await page.evaluate(() => ({
    dlBtn: !!document.getElementById('openDlModalBtn'),
    subBtn: !!document.getElementById('openSubModalBtn'),
    layers: document.querySelectorAll('.modal-layer').length
  }));
  ok('工具栏无重复入口（无添加订阅/粘贴下载按钮，无模态层）', () => assert(!st.dlBtn && !st.subBtn && st.layers === 0, JSON.stringify(st)));
  await page.evaluate(() => openCmdk());
  await page.waitForTimeout(100);
  await page.keyboard.insertText('>添加订阅');
  await page.waitForTimeout(120);
  await page.keyboard.press('Enter');
  await page.waitForTimeout(400);
  st = await page.evaluate(() => ({ page: (document.querySelector('.page.on') || {}).id, title: libTitle.textContent, focus: document.activeElement === document.getElementById('rvSubUrl') }));
  ok('⌘K「添加订阅」→ 直达订阅源并聚焦页内添加栏', () => assert(st.page === 'page-lib' && st.title === '订阅源' && st.focus, JSON.stringify(st)));
  await page.evaluate(() => { document.getElementById('libKw').value = ''; setLibKw(''); libViewGo('manual'); });
  await page.waitForTimeout(250);
  await page.evaluate(() => [...document.querySelectorAll('#libList .lib-group-head')].forEach(h => { if (h.getAttribute('aria-expanded') !== 'true') h.click(); }));
  await page.waitForTimeout(200);
  st = await page.evaluate(() => ({ rows: document.querySelectorAll('#libList .ks-row.file-row').length, title: libTitle.textContent }));
  ok('档案库入口默认全量4条（按人分组展开后）；手动保存仅作为chip', () => assert(st.rows === 4 && st.title === '档案库', JSON.stringify(st)));
  await page.evaluate(() => toggleManualOnly());
  await page.waitForTimeout(200);
  st = await page.evaluate(() => ({ rows: document.querySelectorAll('#libList .ks-row.file-row').length, pressed: document.getElementById('rvManualChip').getAttribute('aria-pressed'), title: libTitle.textContent }));
  ok('仅看手动chip：b.jpg一条且页头仍为档案库', () => assert(st.rows === 1 && st.pressed === 'true' && st.title === '档案库', JSON.stringify(st)));
  await page.evaluate(() => toggleManualOnly());
  await page.evaluate(() => document.querySelector('#libKindSeg .libseg-item[data-kind="video"]').click());
  await page.waitForTimeout(250);
  st = await page.evaluate(() => document.querySelectorAll('#libList .ks-row.file-row').length);
  ok('档案库×视频分段：2条视频行（a.mp4/c.mp4）', () => assert(st === 2, 'rows=' + st));
  await page.evaluate(() => libViewGo('subs'));
  await page.waitForTimeout(250);
  st = await page.evaluate(() => ({ rows: document.querySelectorAll('#libList .inset-group > .ks-row').length, media: document.querySelectorAll('#libList .rv-media').length, title: libTitle.textContent }));
  ok('回订阅源：订阅行2行且不被残留类型分段穿透', () => assert(st.rows === 2 && st.media === 0 && st.title === '订阅源', JSON.stringify(st)));

  console.log('\n=== G. 触控目标 ===');
  await page.setViewportSize({ width: 1440, height: 900 });
  await page.evaluate(() => { window.switchPage('tasks'); });
  await page.waitForTimeout(250);
  const touch = await page.evaluate(() => {
    const h = sel => { const el = document.querySelector(sel); return el ? el.getBoundingClientRect().height : 0; };
    const strip = document.querySelector('#kpiHost .banner-strip');
    return { pasteBtn: h('#kpiHost .kpi-paste .btn-dl'), qbar: strip ? strip.getBoundingClientRect().height : 0, metrics: strip && strip.textContent.includes('引擎') ? 1 : 0 };
  });
  ok('主操作按钮28~40px；队列策略条（含引擎徽章）高度合规', () => assert(touch.pasteBtn >= 28 && touch.pasteBtn <= 40 && touch.qbar >= 36 && touch.qbar <= 64 && touch.metrics >= 1, JSON.stringify(touch)));

  console.log('\n=== H. 响应式无横向溢出（1440/1024/390）===');
  for (const w of [1440, 1024, 390]) {
    await page.setViewportSize({ width: w, height: 900 });
    await page.waitForTimeout(300);
    const over = await page.evaluate(() => ({
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      body: document.body.scrollWidth - document.body.clientWidth
    }));
    ok(`${w}px 无横向溢出（侧栏窄屏自动折叠）`, () => assert(over.doc <= 1 && over.body <= 1, JSON.stringify(over) + ' sidebarCollapsed=' + w));
  }

  console.log('\n=== I. 坑位静态计数 ===');
  // 七视图改版基线：旧管理页/侧栏重复入口已撤，受控浏览状态与公众号设置保留；本次新增两处真实状态文案。
  const occ = (src.match(/公众号|视频号|weread|weixin|Channels/g) || []).length;
  ok('公众号/视频号坑位出现次数 = 77（2026-12-08 实测基线，功能挂点不丢失）', () => assert(occ === 77, 'occ=' + occ));

  // 来源索引 via 判定（2026-11-26 修复：_subs 是字幕选项，误用导致订阅内容混进手动添加视图）
  const mainSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'main.js'), 'utf8');
  ok('source.record via 按 _subId 判定（非 _subs 字幕标志）', () => {
    assert(/via:\s*it\._subId \? 'sub' : 'task'/.test(mainSrc), 'via 判定未按 _subId');
    assert(!/via:\s*it\._subs \?/.test(mainSrc), 'via 仍误用 _subs');
  });
  // UI v4 二轮 1:1 补齐（2026-11-27）：§7 快照管道 + §5.1 回溯态 + §5.3 证据层
  const srcSrc2 = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'lib', 'source.js'), 'utf8');
  ok('v4 §7 快照管道：onDone 补存 buildSnap + source.updateSnap + subs.js goneAt 删除检测时间', () => {
    assert(/buildSnap\(it, files\)\.catch/.test(mainSrc), 'onDone 未挂快照补存');
    assert(/function updateSnap/.test(srcSrc2), 'source.js 缺 updateSnap');
    // A1（2026-12-10）：goneAt 改由 append-only 账本 goneEvents 派生；疑似消失/确认阈值同块断言
    const subsSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'lib', 'subs.js'), 'utf8');
    assert(/sub\.goneEvents = ev\.slice\(-200\)/.test(subsSrc), 'subs.js 缺 append-only 删帖账本');
    assert(/for \(const e of sub\.goneEvents \|\| \[\]\) sub\.goneAt\[e\.id\] = e\.at/.test(subsSrc), 'subs.js 缺 goneAt 账本派生');
    assert(/GONE_CONFIRM_ROUNDS = 3/.test(subsSrc), '确认阈值应为 3 轮');
    assert(/sub\.goneSuspected = judgment\.suspected/.test(subsSrc), '疑似消失态未透出');
  });
  // 站点检查错峰闸（2026-11-27 X 封号实证，A+C 方案）：敏感站 60s/默认 15s，手动单查也吃闸
  const subsSrcGap = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'lib', 'subs.js'), 'utf8');
  ok('站点错峰闸：subs.checkGapMs 纯函数（敏感站 60s/默认 15s）+ main.js 检查链接入 + 手动单查 toast 提醒', () => {
    assert(/function checkGapMs/.test(subsSrcGap), 'subs.js 缺 checkGapMs');
    assert(/CHECK_GAP_SENSITIVE = 60 \* 1000/.test(subsSrcGap), '敏感站间隔非 60s');
    assert(/x\\.com\|twitter\\.com/.test(subsSrcGap), '敏感名单缺 X');
    // R1 风控调度（2026-12-10）：错峰时刻改走 strategy 持久化（siteCheckAt/setSiteCheckAt），同块断言熔断贯通+每轮配额
    assert(/strategy\.siteCheckAt\(_host\)/.test(mainSrc), 'main.js 检查链未接持久化错峰闸');
    assert(/strategy\.setSiteCheckAt\(_host, Date\.now\(\)\)/.test(mainSrc), '检查完成未回写错峰时刻');
    assert(/!onlyId && strategy\.isBreakered\(real\.url\)/.test(mainSrc), '巡检未接入熔断贯通（手动单查豁免）');
    assert(/CHECK_ROUND_HOST_QUOTA/.test(mainSrc), '缺每 host 每轮检查配额');
    assert(/站点检查错峰中/.test(mainSrc), '缺手动单查错峰 toast');
  });
  ok('v4 §5.1 回溯态：subBackfillState 从队列推算 + pauseBackfill 复用现有 cancel（零后端改动）', () => {    assert(/function subBackfillState/.test(src), '缺 subBackfillState');
    assert(/function pauseBackfill/.test(src), '缺 pauseBackfill');
    assert(/keepsake\.cancel\(tid\)/.test(src), '暂停回溯未复用现有 cancel');
  });
  ok('v4 §5.3 证据层：对比弹层用 snap 封面/文案/时长 + goneAt 归档早于删除天数 + 降级标注', () => {
    assert(/源封面快照未保存/.test(src) && /原文案快照未保存/.test(src), '缺降级标注');
    assert(/归档早于删除/.test(src), '缺归档早于删除天数');
    assert(/与源头时长一致|张数一致/.test(src), '缺绿字结论');
  });
  const srcSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'lib', 'source.js'), 'utf8');
  ok('source.js configure 含 via 自愈迁移（按 subId 纠正存量）', () => {
    assert(/自愈迁移/.test(srcSrc) && /r\.subId \? 'sub' : 'task'/.test(srcSrc), '迁移缺失');
  });
  // 功能⑦（2026-11-29 P2）：抖音捕获引擎——隐形窗 hook detail API → info JSON → yt-dlp 重入
  const qSrcDy = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'lib', 'queue.js'), 'utf8');
  ok('抖音捕获链：douyincapture 捕获/转换纯函数 + queue 接入（hook 优先、失败回落截流）+ dyhook 注入脚本', () => {
    const capSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'lib', 'douyincapture.js'), 'utf8');
    assert(/function probe\(/.test(capSrc), 'douyincapture 缺 probe');
    assert(/function detailToInfo\(/.test(capSrc), 'douyincapture 缺 detailToInfo');
    assert(/ATTEMPTS = 3/.test(capSrc), '捕获缺整页重试上限');
    assert(/BLOCKED_ENOUGH = 2/.test(capSrc), '捕获缺被拦止损线');
    assert(/captureToInfoFile/.test(qSrcDy), 'queue 未接捕获入口');
    assert(/--load-info-json/.test(qSrcDy), 'buildArgs 缺 info JSON 模式');
    assert(/fallbackProbe\(\)/.test(qSrcDy), '捕获失败缺回落');
    assert(/_directPayload\)/.test(qSrcDy), '免嗅探直落未跳过捕获');
    const hookSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'lib', 'dyhook.js'), 'utf8');
    assert(/__ksDyHook/.test(hookSrc), 'dyhook 缺注入标记');
    assert(/aweme\/v1\/web\/aweme\/detail/.test(hookSrc), 'dyhook 缺 detail API 匹配');
  });

  console.log('\n=== J. 运行时无 JS 报错 ===');
  // B 级（2026-11-29）：错误码映射 + held 句式升级 + 登录信任工具条 + 探测阶段文案
  const idxSrcB = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'index.html'), 'utf8');
  const ebSrcB = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'lib', 'embed_browser.js'), 'utf8');
  ok('B 级错误码：主进程 errCodeOf 分类 + fail 携带 errCode + 前端 ERR_UI 表/errrow 状态行', () => {
    assert(/function errCodeOf\(msg\)/.test(qSrcDy), 'queue 缺 errCodeOf');
    assert(/errCode: errCodeOf\(msg\)/.test(qSrcDy), 'fail 未携带 errCode');
    assert(/DY_LOGIN[\s\S]*DY_CAPTCHA[\s\S]*GONE[\s\S]*NET/.test(idxSrcB), 'index 缺 ERR_UI 码表');
    assert(/function errLineHtml\(t\)/.test(idxSrcB), 'index 缺 errLineHtml');
    assert(/\.errrow \{/.test(idxSrcB), 'index 缺 errrow 样式');
    assert(/errLineHtml\(t\) \|\| esc\(translateError/.test(idxSrcB), 'doneCard 未接 errLineHtml 回落');
  });
  ok('B 级 held 句式（冷却倒计时+现在重试）+ 探测阶段文案（正在读取视频信息）', () => {
    assert(/分钟后自动再试/.test(idxSrcB) && /现在重试/.test(idxSrcB), 'held 句式未升级');
    assert(/正在读取视频信息/.test(idxSrcB), '缺探测阶段文案');
    assert(/_probing = true/.test(qSrcDy) && /it\._probing = false/.test(qSrcDy), 'queue 缺探测阶段标记');
    assert(/t\._probing/.test(idxSrcB), '前端未消费 _probing');
  });
  ok('B 级登录信任工具条：douyin 受控窗顶部实底条（锁 + douyin.com + 说明 + 取消/完成）', () => {
    const preloadSrcB = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'lib', 'embed_preload.js'), 'utf8');
    assert(/keepsake-trust-host/.test(preloadSrcB) && /douyin\.com/.test(preloadSrcB) && /取消/.test(preloadSrcB) && /完成/.test(preloadSrcB), '信任条文案不全');
    assert(/attachShadow\(\{ mode: 'closed' \}\)/.test(preloadSrcB) && !/TRUST_BAR_JS/.test(ebSrcB), '信任条须 preload closed shadow、主世界零注入');
  });
  ok('D1 浏览器插件桥：bridge.js 四闸齐 + main 接线 + preload 暴露 + 设置卡配对码入口', () => {
    const brSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'lib', 'bridge.js'), 'utf8');
    assert(/127\.0\.0\.1/.test(brSrc) && /bridge-calls\.jsonl/.test(brSrc), '回环绑定/审计缺');
    assert(/timingSafeEqual/.test(brSrc), 'deviceKey 校验非常量时间');
    assert(/OPTIONS/.test(brSrc) && /Access-Control-Allow-Headers/.test(brSrc), 'CORS 预检缺');
    assert(/EADDRINUSE/.test(brSrc), '端口冲突递增缺');
    const mSrcB = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'main.js'), 'utf8');
    assert(/bridge\.configure\(/.test(mSrcB) && /bridge:pairToken/.test(mSrcB) && /bridge:setOn/.test(mSrcB), 'main 接线缺');
    const preSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'preload.js'), 'utf8');
    assert(/bridgeState/.test(preSrc) && /bridgeSetOn/.test(preSrc), 'preload 缺 bridge API');
    assert(/bridgeOnChk/.test(idxSrcB) && /生成配对码/.test(idxSrcB) && /set-bridge/.test(idxSrcB), '设置卡/分组缺');
  });
  ok('D2 扩展骨架：manifest 固定 key + 右键菜单 + background 推送/端口自愈 + 配对页 /pair 流程', () => {
    const extDir = require('path').join(__dirname, '..', 'extension');
    const rd = require('fs').readdirSync;
    assert(rd(extDir).includes('manifest.json') && rd(extDir).includes('background.js') && rd(extDir).includes('options.html'), '扩展文件不全');
    const mf = JSON.parse(require('fs').readFileSync(require('path').join(extDir, 'manifest.json'), 'utf8'));
    assert(mf.manifest_version === 3 && mf.key && mf.key.length > 200, 'manifest 非 MV3 或缺固定 key');
    assert(/contextMenus/.test(mf.permissions.join(',')) && /storage/.test(mf.permissions.join(',')), 'manifest 权限缺');
    assert(mf.host_permissions.some(h => /^http:\/\/127\.0\.0\.1\/\*/.test(h)), 'host_permissions 缺回环');
    const bgSrc = require('fs').readFileSync(require('path').join(extDir, 'background.js'), 'utf8');
    assert(/contextMenus\.create/.test(bgSrc) && /保存到 Keepsake/.test(bgSrc), '右键菜单缺');
    assert(/apiFetch\('\/add'/.test(bgSrc) || /\/add/.test(bgSrc), 'background 缺 /add 推送');
    assert(/rediscoverPort/.test(bgSrc), 'background 缺端口自愈');
    const opSrc = require('fs').readFileSync(require('path').join(extDir, 'options.js'), 'utf8');
    assert(/\/pair/.test(opSrc) && /deviceKey/.test(opSrc), '配对页缺 /pair 流程');
    const mSrcD2 = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'main.js'), 'utf8');
    assert(/port: bridge\.state\(\)\.port/.test(mSrcD2), 'statusFn 缺 port（扩展 baseUrl 自愈依赖）');
    assert(/127\.0\.0\.1:' \+ s\.port/.test(idxSrcB), '设置卡缺端口显示');
  });
  ok('D3 popup：default_popup 挂接 + 三态文案（未配对橙/离线红/正常绿）+ 历史渲染 + /focus 唤起 + bridge onFocus', () => {
    const extDir = require('path').join(__dirname, '..', 'extension');
    const mf = JSON.parse(require('fs').readFileSync(require('path').join(extDir, 'manifest.json'), 'utf8'));
    assert(mf.action && mf.action.default_popup === 'popup.html', 'manifest 缺 default_popup');
    const popSrc = require('fs').readFileSync(require('path').join(extDir, 'popup.js'), 'utf8');
    assert(/未配对/.test(popSrc) && /未连接/.test(popSrc) && /已连接/.test(popSrc), 'popup 三态文案缺');
    assert(/ksHistory/.test(popSrc) && /最近保存/.test(require('fs').readFileSync(require('path').join(extDir, 'popup.html'), 'utf8')), '历史区缺');
    assert(/\/focus/.test(popSrc), 'popup 缺 /focus');
    const bgSrc = require('fs').readFileSync(require('path').join(extDir, 'background.js'), 'utf8');
    assert(/pushHistory/.test(bgSrc) && /slice\(0, 20\)/.test(bgSrc), 'background 缺历史记录');
    assert(!/action\.onClicked/.test(bgSrc), 'background 残留 onClicked（default_popup 后不触发）');
    const brSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'lib', 'bridge.js'), 'utf8');
    assert(/'\/focus'/.test(brSrc) && /onFocus/.test(brSrc), 'bridge 缺 /focus');
    const mSrcD3 = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'main.js'), 'utf8');
    assert(/onFocus: \(\) =>/.test(mSrcD3) && /win\.isMinimized\(\)\) win\.restore\(\)/.test(mSrcD3), 'main 缺 onFocus');
  });
  ok('D4 边界打磨：订阅主页去重（urlnorm.samePage）+ engine 回传 + 文案如实 + 插件历史类型标注', () => {
    const unSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'lib', 'urlnorm.js'), 'utf8');
    assert(/function normalize/.test(unSrc) && /function samePage/.test(unSrc), 'urlnorm 缺');
    const mSrcD4 = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'main.js'), 'utf8');
    assert(/urlnorm\.samePage\(url, s\.url\)/.test(mSrcD4), 'onAdd 缺订阅主页去重');
    assert(/已在你的订阅里/.test(mSrcD4), '订阅去重指路文案缺');
    assert(/已在队列里了，未重复添加/.test(mSrcD4) && !/已在队列或库里/.test(mSrcD4), '查重文案未如实修正');
    assert(/engine: meta\.engine/.test(mSrcD4), 'onAdd 响应缺 engine');
    const bgSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'extension', 'background.js'), 'utf8');
    assert(/eng: json\.engine/.test(bgSrc), 'background 历史缺 engine');
    const popSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'extension', 'popup.js'), 'utf8');
    assert(/ENG_LABEL/.test(popSrc) && /视频/.test(popSrc) && /图集/.test(popSrc) && /文章/.test(popSrc), 'popup 缺类型标签');
  });

  // C 级 UI 专项（2026-12-01）：C2 上手清单 / C3 空状态入口 / C4 剪贴板三闸 / C5 窄窗断点
  ok('C3 空状态：示例卡片一键试订 + 空任务页双入口', () => {
    assert(/EMPTY_SUB_TRY/.test(idxSrcB) && /addSubFromUrl\('https:\/\/sspai\.com\/feed'/, '订阅空态缺示例卡');
    assert(/EMPTY_QUEUE_CTA/.test(idxSrcB) && /libViewGo\('subs'\)/.test(idxSrcB) && /focusPasteBox/.test(idxSrcB), '任务空态缺双入口');
  });
  ok('C4 剪贴板三闸：getText 层不聚焦不读（哨兵 null）+ 门控双保险 + 设置卡文案', () => {
    const mSrcC4 = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'main.js'), 'utf8');
    const cwSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'lib', 'clipwatch.js'), 'utf8');
    assert(/!win\.isFocused\(\)\) return null/.test(mSrcC4), 'getText 缺不聚焦不读');
    assert(!/isFocused\(\) \|\| win\.isMinimized\(\)/.test(mSrcC4), '旧后台监听口径残留');
    assert(/C4/.test(cwSrc), 'clipwatch 注释未同步');
    assert(/后台\/最小化完全不读/.test(idxSrcB), '设置卡文案未更新');
  });
  ok('C2 上手清单：四步卡（引擎缓存/登录/订阅/回溯 lastCheck）+ 可关闭不纠缠', () => {
    assert(/OBC_STEPS/.test(idxSrcB) && /renderOnboard/.test(idxSrcB) && /dismissOnboard/.test(idxSrcB), 'C2 JS 缺');
    assert(/obCard/.test(idxSrcB) && /obcItems/.test(idxSrcB), 'C2 DOM 缺');
    assert(/keepsake-obc-off/.test(idxSrcB) && /lastCheck > 0/.test(idxSrcB), '关闭标记/回溯判定缺');
    assert(/ks-obc-engine-ok/.test(idxSrcB), '引擎 probe 缓存缺');
  });
  ok('C5 窄窗断点 <900px：侧栏浮层 + scrim + 汉堡 + 桌面 collapse 不受影响', () => {
    assert(/@media \(max-width:900px\)/.test(idxSrcB) && /translateX\(-104%\)/.test(idxSrcB), '缺浮层媒体查询');
    assert(/side-scrim/.test(idxSrcB) && /var\(--scrim\)/.test(idxSrcB), '缺遮罩');
    assert(/sidebar-open/.test(idxSrcB) && /toggleSideSheet/.test(idxSrcB), '缺浮层开关 JS');
    assert(/\.15s var\(--ease-out-quart\)/.test(idxSrcB) && /\.2s var\(--ease-out-quint\)/.test(idxSrcB), '滑入收起曲线未用 A 级令牌');
    assert(/sidebar-collapsed'\)/.test(idxSrcB), '桌面 collapse 分支丢失');
  });
  ok('快手订阅 2026-12-02：主页清单抓取模块 + subs 三分支 + main 接线 + 受控窗', () => {
    const APP = require('path').join(__dirname, '..', 'app');
    const rd = f => require('fs').readFileSync(require('path').join(APP, f), 'utf8');
    const ksSrc = rd('lib/kuaishou.js');
    const subsSrc = rd('lib/subs.js');
    const mainSrcK = rd('main.js');
    const preSrc = rd('preload.js');
    const idxK = rd('index.html');
    const embSrc = rd('lib/embed_browser.js');
    assert(ksSrc.includes('visionProfilePhotoList') && ksSrc.includes('fetchProfile') && ksSrc.includes('__APOLLO_STATE__'), 'kuaishou.js 缺核心机制（GraphQL hook + SSR 兜底）');
    assert(ksSrc.includes('ksExpired') && ksSrc.includes('persist:kuaishou'), 'kuaishou.js 缺登录失效语义/分区');
    assert(subsSrc.includes("'kuaishou-user'") && subsSrc.includes('setKsFetcher') && subsSrc.includes('_ksFetch'), 'subs.js 缺 kind 分支/fetcher');
    assert(/kuaishou-user' \|\| c\.kind === 'zhihu-user'\) \? 30/.test(subsSrc), 'subs.js 缺 intervalMin 30 强制');   // 2026-12-03 图文源扩展：知乎并入同款强制
    assert(mainSrcK.includes('setKsFetcher') && mainSrcK.includes('e.ksExpired') && mainSrcK.includes("'ks:open'"), 'main.js 缺接线/短路/IPC');
    assert(preSrc.includes('openKuaishou'), 'preload 缺 openKuaishou');
    assert(idxK.includes('kuaishou-user') && idxK.includes('openKuaishouWin'), '前端缺 kind 标签/受控窗入口');
    assert(embSrc.includes("kuaishou: {") && embSrc.includes('persist:kuaishou'), 'embed_browser 缺快手受控窗配置');
  });
  ok('图文源扩展 2026-12-03：知乎用户 + B站专栏订阅（classify/checkSub/回溯/article 引擎分流/受控窗）', () => {
    const APP = require('path').join(__dirname, '..', 'app');
    const rd = f => require('fs').readFileSync(require('path').join(APP, f), 'utf8');
    const zhSrc = rd('lib/zhihu.js');
    const subsSrcZ = rd('lib/subs.js');
    const mainSrcZ = rd('main.js');
    const idxZ = rd('index.html');
    assert(zhSrc.includes('parseZhihuAnchors') && zhSrc.includes('fetchProfile') && zhSrc.includes('persist:zhihu'), 'zhihu.js 缺核心机制（DOM 链接收集 + 纯函数归一）');
    assert(zhSrc.includes('zhihuExpired') && zhSrc.includes('unhuman|'), 'zhihu.js 缺登录/风控失效语义');
    assert(subsSrcZ.includes("'zhihu-user'") && subsSrcZ.includes('setZhihuFetcher') && subsSrcZ.includes('fetchBiliArticles'), 'subs.js 缺知乎/B站专栏 kind 分支');
    assert(subsSrcZ.includes('x/space/article?mid=') && subsSrcZ.includes("read/cv' + id"), 'subs.js 缺 B站专栏 API 抓取');
    assert(subsSrcZ.includes("people\\/(["), 'subs.js 缺知乎 people 识别');
    assert(mainSrcZ.includes("require('./lib/zhihu')") && mainSrcZ.includes('e.zhihuExpired') && mainSrcZ.includes("'zhihu:open'"), 'main.js 缺知乎接线/短路/IPC');
    assert(mainSrcZ.includes("it.type === 'article' ? 'article'"), 'main.js 增量/回溯缺 article 引擎分流');
    assert(idxZ.includes("'zhihu-user': '知乎'") && idxZ.includes("'bili-articles': 'B站专栏'"), '前端缺 kind 标签');
    const embZ = rd('lib/embed_browser.js');
    assert(embZ.includes("zhihu: {") && embZ.includes('persist:zhihu'), 'embed_browser 缺知乎受控窗配置');
  });
  ok('Mac 端适配 2026-12-03：平台分支替换 + electron-builder mac 配置', () => {
    const APP = require('path').join(__dirname, '..', 'app');
    const rd = f => require('fs').readFileSync(require('path').join(APP, f), 'utf8');
    const pkg = JSON.parse(rd('package.json'));
    assert(Array.isArray(pkg.build.mac.target) && JSON.stringify(pkg.build.mac.target[0].arch) === '["x64","arm64"]', 'mac target 须分架构 [x64,arm64]（非 universal）');
    assert(pkg.build.mac.identity === null, 'mac identity 必须显式 null（ad-hoc）');
    const cbzSrc = rd('lib/cbz.js');
    assert(cbzSrc.includes("'/usr/bin/tar'") && cbzSrc.includes("process.platform === 'win32'"), 'cbz.js 缺 mac tar 分支');
    const encSrc = rd('lib/enc.js');
    assert(encSrc.includes("process.platform !== 'win32'") && encSrc.includes("ENC = 'utf-8'"), 'enc.js 缺非 win UTF-8 早退');
    const bcSrc = rd('lib/browsercookies.js');
    assert(bcSrc.includes("'Library', 'Application Support'") && bcSrc.includes('pgrep -x'), 'browsercookies 缺 mac 路径/进程检测');
    assert(bcSrc.includes('if (IS_MAC) return null;'), 'cookieBrowserWarning 缺 mac 免锁早退');
    const mainSrcM = rd('main.js');
    // 2026-12-04 mac 更新器：限位文案已移除，换成真安装分支
    assert(!mainSrcM.includes('Mac 版暂不支持应用内自动更新'), 'main.js 仍残留 mac 更新限位文案（应已替换为真更新器）');
    assert(mainSrcM.includes("hdiutil") && mainSrcM.includes("ditto") && mainSrcM.includes("-mountpoint"), 'main.js 缺 mac 挂载/ditto 安装分支');
    assert(mainSrcM.includes("!== 'koly'"), 'main.js 缺 dmg koly 尾块魔数校验');
    assert(mainSrcM.includes('update-mac.json'), 'main.js 缺 mac 双清单 URL 替换');
    assert(mainSrcM.includes('.old-') && mainSrcM.includes("renameSync(bak, bundle)"), 'main.js 缺旧 bundle 让位与回滚');
    const idxSrcM = rd('index.html');
    assert(idxSrcM.includes('r.restarting') && idxSrcM.includes('Mac 会自动重启'), 'index.html 缺 mac 重启文案适配');
    const signTool = require('fs').readFileSync(require('path').join(__dirname, 'sign_mac_manifest.js'), 'utf8');
    assert(signTool.includes('update-signing/private.pem') && signTool.includes("crypto.sign(null"), 'sign_mac_manifest.js 缺私钥签名逻辑');
    const ci = require('fs').readFileSync(require('path').join(__dirname, '..', '.github', 'workflows', 'release.yml'), 'utf8');
    assert(ci.includes('build-mac:') && ci.includes('macos-latest') && ci.includes('--mac'), 'release.yml 缺 mac job');
  });
  ok('通知渠道增强 2026-12-04：Server酱/PushPlus/Webhook 远程推送 + 四事件接线', () => {
    const APP = require('path').join(__dirname, '..', 'app');
    const rd = f => require('fs').readFileSync(require('path').join(APP, f), 'utf8');
    const nfSrc = rd('lib/notify.js');
    assert(nfSrc.includes('sctapi.ftqq.com') && nfSrc.includes('pushplus.plus/send'), 'notify.js 缺微信推送两渠道 URL');
    assert(nfSrc.includes("channel === 'webhook'") && nfSrc.includes('JSON.stringify'), 'notify.js 缺 webhook JSON 体');
    assert(nfSrc.includes('THROTTLE_MS') && nfSrc.includes('resetThrottle'), 'notify.js 缺 60s 节流');
    assert(nfSrc.includes('decryptSecret'), 'notify.js 缺 token DPAPI 解密');
    const mainN = rd('main.js');
    for (const ev of ["'gone'", "'subNew'", "'queueDone'", "'subPaused'"])
      assert(mainN.includes(`pushEvent(${ev}`), `main.js 缺 ${ev} 事件推送`);
    assert(mainN.includes('secure.encryptSecret(cfg.token.trim())'), 'main.js setNotifyRemote 缺 token 加密落盘');
    assert(mainN.includes('notify.testPush('), 'main.js 缺测试推送 IPC');
    const stN = rd('lib/settings.js');
    assert(stN.includes('notifyRemote') && stN.includes("nr.channel = 'serverchan'"), 'settings.js 缺 notifyRemote 归一化');
    const preN = rd('preload.js');
    assert(preN.includes('settings:setNotifyRemote') && preN.includes('notify:testPush'), 'preload 缺推送 API');
    const idxN = rd('index.html');
    assert(idxN.includes('nrEnableChk') && idxN.includes('testNotifyPush'), 'index.html 缺手机推送设置 UI');
    assert(idxN.includes('nrEvGone') && idxN.includes('nrEvSubPaused'), 'index.html 缺四事件开关');
  });
  ok('平台扩展 2026-12-02：Reddit/Pinterest/Tumblr/Lofter 进 gallery-dl + 站点策略 + X 裸域修复', () => {
    const idSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'lib', 'identify.js'), 'utf8');
    const stSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'lib', 'strategy.js'), 'utf8');
    assert(idSrc.includes('reddit\\.com') && idSrc.includes('redd\\.it'), 'identify 缺 Reddit 模式');
    assert(idSrc.includes('pinterest') && idSrc.includes('pin\\.it'), 'identify 缺 Pinterest/pin.it 模式');
    assert(idSrc.includes('tumblr\\.com'), 'identify 缺 Tumblr 模式');
    assert(idSrc.includes('lofter\\.com'), 'identify 缺 Lofter 模式');
    assert(idSrc.includes('|\\/\\/)x\\.com'), 'X 裸域边界未修（缺 // 先例）');
    assert(/host: 'reddit\.com', sleep: 2/.test(stSrc), 'strategy 缺 Reddit 档');
    assert(/host: 'lofter\.com', sleep: 1/.test(stSrc), 'strategy 缺 Lofter 档');
  });
  ok('R1.5 收紧 2026-12-02：无 sig 一律拒绝（签名版已在线上 rules.json 生效，验签 PASS）', () => {
    const stSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'lib', 'strategy.js'), 'utf8');
    assert(stSrc.includes('无 sig 一律拒绝'), 'strategy 缺收紧注释');
    assert(!stSrc.includes('unsigned: true'), 'verifyRulesSig 仍放行无 sig');
    assert(!stSrc.includes('当前容忍'), '容忍警告未删');
  });
  ok('自动 AI 总结 2026-12-02：默认关 + 设置开关 + 下载/转写双触发点 + aiChain 串行', () => {
    const mSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'main.js'), 'utf8');
    const iSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'index.html'), 'utf8');
    const pSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'preload.js'), 'utf8');
    assert(mSrc.includes('settings:setAutoSummary') && mSrc.includes('autoSummary: !!on'), 'settings IPC 缺');
    assert(mSrc.includes('function enqueueSummary') && mSrc.includes('let aiChain'), '摘要串行链缺');
    assert(mSrc.includes("ai.run('summary', text)"), 'summary prompt 调用缺');
    assert(mSrc.includes('.ai.md'), '落盘 .ai.md 缺');
    assert(mSrc.includes('settings.get().autoSummary') && (mSrc.match(/autoSummary/g) || []).length >= 3, '触发点不足（下载完成+转写尾）');
    assert(iSrc.includes('autoSummaryChk') && iSrc.includes('saveAutoSummary'), '设置开关 UI 缺');
    assert(pSrc.includes('settingsSetAutoSummary'), 'preload 通道缺');
    // 调试探针防回归（a346ec5 遗留的 ks-mcp-main-probe 已删，别再回来）
    assert(!mSrc.includes('ks-mcp-main-probe'), 'MCP 调试探针又混进来了');
  });
  ok('C6 页化 2026-12-02：mcp:page 全量按天归组 + 清空/导出 + 5MB 掐头', () => {
    const mSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'main.js'), 'utf8');
    const iSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'index.html'), 'utf8');
    const pSrc = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'preload.js'), 'utf8');
    const mjs = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'lib', 'mcp.js'), 'utf8');
    const { readLogSlice, groupByDay } = require(require('path').join(__dirname, '..', 'app', 'lib', 'mcp.js'));
    assert(mSrc.includes("ipcMain.handle('mcp:page'") && mSrc.includes("ipcMain.handle('mcp:clear'") && mSrc.includes("ipcMain.handle('mcp:export'"), '三 IPC 缺');
    assert(mSrc.includes('mcp.readLogSlice') && mSrc.includes('mcp.groupByDay'), 'main 未走 lib/mcp 纯函数');
    assert(mjs.includes('function readLogSlice') && mjs.includes('function groupByDay'), 'mcp.js 纯函数缺');
    // 行为级抽查：空文件不炸 + 归组正确
    assert(Array.isArray(groupByDay([])) && groupByDay([]).length === 0, 'groupByDay 空输入炸');
    const g1 = groupByDay([{ at: new Date(2026, 0, 5).getTime(), tool: 'x' }]);
    assert(g1.length === 1 && g1[0].day === '2026-01-05', 'groupByDay 日期错');
    assert(iSrc.includes('mcpExportLog') && iSrc.includes('mcpClearLog') && iSrc.includes('AI 调用记录'), '前端页化 UI 缺');
    assert(pSrc.includes('mcpPage') && pSrc.includes('mcpClear') && pSrc.includes('mcpExport'), 'preload 三通道缺');
  });
  ok('C1 时间线 v2：五步全推断（识别/探测/下载/落盘/后处理）+ skip 态 + done 兜底', () => {
    assert(/TL_STEPS/.test(idxSrcB) && /function taskTimeline/.test(idxSrcB), '时间线函数缺');
    assert(/taskTimeline\(t\)/g.test(idxSrcB) && (idxSrcB.match(/taskTimeline\(t\)/g) || []).length >= 2, 'activeCard/doneCard 挂点不全');
    assert(/t\.status === 'queued'\) st\[0\] = 'now'/.test(idxSrcB), '识别步 queued 态缺');
    assert(/st\[0\] = 'fail'/.test(idxSrcB) && /st\[0\] = 'done'/.test(idxSrcB), '识别步 done/fail 态缺');
    assert(/st\[0\] = st\[1\] = st\[2\] = st\[3\] = 'done'/.test(idxSrcB), 'done 兜底全亮缺');
    assert(/t\._probing && prog <= 0\) st\[1\] = 'now'/.test(idxSrcB) && /prog > 0 \|\| t\._probing === false\) st\[1\] = 'done'/.test(idxSrcB), '探测步 now/done 推断缺');
    assert(/prog >= 100\) st\[2\] = 'done'/.test(idxSrcB) && /st\[2\] = 'fail'/.test(idxSrcB), '下载步 done/fail 推断缺');
    assert(/st\[2\] === 'done' && t\.filePath\) st\[3\] = 'done'/.test(idxSrcB), '落盘步 filePath 推断缺');
    assert(/asrStates\[t\.filePath\]/.test(idxSrcB) && /asr\.state === 'done' \? 'done' : \(asr\.state === 'error' \? 'fail'/.test(idxSrcB), '后处理步 asrStates 推断缺');
    assert(/st\[4\] = 'skip'/.test(idxSrcB), '无转写 skip 态缺');
    assert(/\.tl-s\.skip/.test(idxSrcB), 'skip 态 CSS 缺');
    assert(/tl-l \$\{/.test(idxSrcB), '连接线亮灭缺');
  });
  ok('C6 降级版：mcp:recent 尾读（64KB 掐半行）+ 设置卡「AI 最近做了什么」', () => {
    const mSrcC6 = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'main.js'), 'utf8');
    const plSrcC6 = require('fs').readFileSync(require('path').join(__dirname, '..', 'app', 'preload.js'), 'utf8');
    assert(/'mcp:recent'/.test(mSrcC6) && /64 \* 1024/.test(mSrcC6) && /indexOf\('\\n'\) \+ 1/.test(mSrcC6), 'IPC 尾读逻辑缺');
    assert(/mcpRecent/.test(plSrcC6), 'preload 未暴露');
    assert(/mcpRecent/.test(idxSrcB) && /AI 调用记录/.test(idxSrcB) && /mcpPage/.test(idxSrcB), '设置卡渲染缺');
  });
  ok('pageerror 为空', () => assert(errors.length === 0, errors.slice(0, 3).join(' | ')));

  await browser.close();
  console.log(`\n=== 结果：${pass} PASS / ${fail} FAIL ===`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('脚本异常:', e); process.exit(2); });
