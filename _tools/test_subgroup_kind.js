// 专项回归：订阅组内类型分段修复（2026-11-29 反馈「进组点视频/图文显示全站内容且回不去」）
// 用法：NODE_PATH=<playwright node_modules> node _tools/test_subgroup_kind.js
const { chromium } = require('playwright');
const path = require('path');

const HTML = path.resolve(__dirname, '../app/index.html');
const url = 'file://' + HTML.replace(/\\/g, '/');
let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); console.log('  PASS', name); pass++; }
  catch (e) { console.log('  FAIL', name, '::', e.message); fail++; }
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

const LIB = {
  groups: [
    { key: 'g1', uploader: 'UP主甲', site: 'bilibili', fileCount: 3, videoCount: 2, imageCount: 1, sizeText: '8.4 MB', lastMtime: Date.now() - 60000,
      files: [
        { name: 'a1.mp4', kind: 'video', path: 'D:\\a\\a1.mp4', sizeText: '5 MB', mtime: Date.now() - 60000 },
        { name: 'a2.mp4', kind: 'video', path: 'D:\\a\\a2.mp4', sizeText: '3 MB', mtime: Date.now() - 70000 },
        { name: 'b.jpg', kind: 'image', path: 'D:\\a\\b.jpg', sizeText: '2 MB', mtime: Date.now() - 90000 },
      ] },
    { key: 'g2', uploader: 'UP主乙', site: 'youtube', fileCount: 2, videoCount: 1, imageCount: 0, sizeText: '4.1 MB', lastMtime: Date.now() - 120000,
      files: [
        { name: 'c.mp4', kind: 'video', path: 'D:\\b\\c.mp4', sizeText: '4.1 MB', mtime: Date.now() - 120000 },
        { name: 'c.srt', kind: 'other', path: 'D:\\b\\c.srt', sizeText: '12 KB', mtime: Date.now() - 110000 },
      ] },
  ], totalFiles: 5, totalSize: 13107200
};
const MOCK = `
window.__lib = ${JSON.stringify(LIB)};
const arr = () => Promise.resolve([]);
const obj = () => Promise.resolve({});
window.keepsake = {
  snapshot: () => Promise.resolve([]), tasks: arr, queue: arr, done: arr,
  subsList: () => Promise.resolve([{ id: 's1', name: 'UP主甲', knownCount: 3 }, { id: 's2', name: 'UP主乙', knownCount: 2 }]), subs: [{ id: 's1', name: 'UP主甲', knownCount: 3 }, { id: 's2', name: 'UP主乙', knownCount: 2 }],
  libraryScan: () => Promise.resolve(window.__lib), libraryList: arr,
  wereadState: obj, cookieInfo: () => Promise.resolve({}), pixivState: obj, asr: obj, engines: arr,
  strategySnapshot: () => Promise.resolve({ defaults: [], learned: {} }), strategyVersion: () => Promise.resolve('test'),
  asrModels: () => Promise.resolve({ models: [], current: '' }), asrDeleteModel: obj, asrSetModel: obj, asrDownload: obj, asrCancelDownload: obj, asrSetMirror: obj,
  loginState: () => Promise.resolve({}),
  settingsGet: () => Promise.resolve({ ui: { theme: 'light', accent: 'brand', layout: 'grid' } }),
  settingsSetUi: p => Promise.resolve({ ui: { theme: p.theme, accent: p.accent, layout: 'grid' } }),
  settingsSetCbz: obj, settingsSetAutoSubtitle: obj, checkUpdate: obj, doUpdate: obj, refreshRules: obj,
  on: () => {}, once: () => {}, removeListener: () => {},
  openXhsWin: () => {}, openLogin: () => {}, openChannelsWin: () => {},
  textSearch: arr, reindex: obj, summarize: obj, transcribe: obj,
  onAsrProgress: () => {}, onAsrPhase: () => {}, onAsrDone: () => {}, onAsrError: () => {},
  onAsrDownloadProgress: () => {}, onEngineProgress: () => {}, onToast: () => {},
  onClipboardUrl: () => {}, onSubs: () => {}, onLibJob: () => {}, onLibraryRefresh: () => {},
  onQueue: () => {}, onInterrupted: () => {}, onTask: () => {}, onDone: () => {}, onRule: () => {}, onLog: () => {}, onEngine: () => {}, onXhs: () => {}
};
window.keepsake = new Proxy(window.keepsake, { get(t, k) { return k in t ? t[k] : () => Promise.resolve({}); } });
document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('onboardMask')?.remove();
  try { localStorage.setItem('keepsake-onboarded', '1'); } catch (e) {}
});
`;

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1440, height: 900 } });
  await page.addInitScript(MOCK);
  page.on('pageerror', e => console.log('PAGEERROR:', String(e).slice(0, 200)));
  await page.goto(url);
  await page.waitForTimeout(700);
  await page.evaluate(() => switchPage('lib'));
  await page.waitForTimeout(350);

  // 1. 顶层订阅卡网格 → 进组 1
  const top = await page.evaluate(() => ({ cards: document.querySelectorAll('#libList .subgcard').length, title: document.getElementById('libTitle').textContent }));
  ok('顶层订阅卡网格（2 张卡）', () => assert(top.cards === 2 && top.title === '订阅', JSON.stringify(top)));
  await page.evaluate(() => enterSubGroup('s1'));
  await page.waitForTimeout(250);
  let st = await page.evaluate(() => ({
    lc: document.querySelectorAll('#libList .lcard').length,
    back: document.getElementById('libBackBtn').style.display !== 'none',
    title: document.getElementById('libTitle').textContent,
  }));
  ok('组内视图：3 条内容 + 返回钮 + 组名标题', () => assert(st.lc === 3 && st.back && st.title === 'UP主甲', JSON.stringify(st)));

  // 2. 组内切「视频」：只显示本组 2 条视频（旧 bug：全站 3 条视频 + 返回钮消失）
  await page.evaluate(() => { libKind = 'video'; syncKindSeg(); renderLibrary(); syncLibHead(); });
  await page.waitForTimeout(250);
  st = await page.evaluate(() => ({
    lc: document.querySelectorAll('#libList .lcard').length,
    names: [...document.querySelectorAll('#libList .lcard-title')].map(x => x.textContent),
    back: document.getElementById('libBackBtn').style.display !== 'none',
    title: document.getElementById('libTitle').textContent,
  }));
  ok('组内视频：只有本组 2 条（a1/a2，无 g2 的 c.mp4）', () =>
    assert(st.lc === 2 && st.names.includes('a1') && st.names.includes('a2') && !st.names.includes('c'), JSON.stringify(st)));
  ok('组内视频：返回钮仍在', () => assert(st.back, 'back hidden'));
  ok('组内视频：标题带类型后缀', () => assert(st.title === 'UP主甲 · 视频', JSON.stringify(st)));

  // 3. 组内切「图文」：只 1 条 b.jpg
  await page.evaluate(() => { libKind = 'image'; renderLibrary(); syncLibHead(); });
  await page.waitForTimeout(250);
  st = await page.evaluate(() => ({ lc: document.querySelectorAll('#libList .lcard').length, title: document.getElementById('libTitle').textContent }));
  ok('组内图文：只有 b.jpg（1 条）', () => assert(st.lc === 1 && st.title === 'UP主甲 · 图文', JSON.stringify(st)));

  // 4. 返回 → 订阅顶层（回到卡网格）
  await page.evaluate(() => backLibGroup());
  await page.waitForTimeout(250);
  st = await page.evaluate(() => ({ cards: document.querySelectorAll('#libList .subgcard').length, title: document.getElementById('libTitle').textContent, kind: libKind }));
  ok('返回钮回订阅卡顶层', () => assert(st.cards === 2 && st.title === '订阅', JSON.stringify(st)));

  // 5. 顶层切「视频」（组外行为不变）：全库 3 条视频
  await page.evaluate(() => { libKind = 'video'; syncKindSeg(); renderLibrary(); syncLibHead(); });
  await page.waitForTimeout(250);
  st = await page.evaluate(() => ({ lc: document.querySelectorAll('#libList .lcard').length, back: document.getElementById('libBackBtn').style.display === 'none' }));
  ok('组外全局视频：3 条（g1×2 + g2×1）且无返回钮', () => assert(st.lc === 3 && st.back, JSON.stringify(st)));

  await browser.close();
  console.log(fail ? `\n${fail} FAILED` : `\n全部 ${pass} 项 PASS`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('ERR', e && e.stack || e); process.exit(1); });
