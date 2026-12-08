// 探针2：菜单 hit 真相 + 残留搜索 rows=3 真相 + manual 展开后行数
const { chromium } = require('playwright');
const path = require('path');
const url = 'file://' + path.resolve(__dirname, '../app/index.html').replace(/\\/g, '/');
const SUBS = [{ id: 's1', name: 'UP主甲', knownCount: 50, paused: false, url: 'https://space.bilibili.com/1' }, { id: 's2', name: 'UP主乙', knownCount: 30, paused: true, url: 'https://youtube.com/@b' }];
const LIB = { groups: [
  { key: 'g1', uploader: 'UP主甲', site: 'bilibili', fileCount: 3, videoCount: 2, imageCount: 1, sizeText: '8.4 MB', lastMtime: Date.now() - 60000,
    files: [{ name: 'a.mp4', kind: 'video', path: 'D:\\a\\a.mp4', sizeText: '5 MB', mtime: Date.now() - 60000, hasText: true }, { name: 'b.jpg', kind: 'image', path: 'D:\\a\\b.jpg', sizeText: '2 MB', mtime: Date.now() - 90000 }] },
  { key: 'g2', uploader: 'UP主乙', site: 'youtube', fileCount: 2, videoCount: 1, imageCount: 0, sizeText: '4.1 MB', lastMtime: Date.now() - 120000,
    files: [{ name: 'c.mp4', kind: 'video', path: 'D:\\b\\c.mp4', sizeText: '4.1 MB', mtime: Date.now() - 120000 }, { name: 'c.srt', kind: 'other', path: 'D:\\b\\c.srt', sizeText: '12 KB', mtime: Date.now() - 110000 }] }
], totalFiles: 5, totalSize: 13107200 };
const MOCK = `
window.__subs = ${JSON.stringify(SUBS)};
window.__lib = ${JSON.stringify(LIB)};
const arr = () => Promise.resolve([]);
window.keepsake = {
  snapshot: () => Promise.resolve([]), tasks: arr, queue: arr, done: arr,
  subs: () => Promise.resolve(window.__subs), subsCheck: () => Promise.resolve([]),
  subsResume: () => Promise.resolve({ ok: true }), subsAdd: () => Promise.resolve({ ok: true }),
  libraryScan: () => Promise.resolve(window.__lib), openFileLocal: () => Promise.resolve({ ok: true }),
  settingsAll: () => Promise.resolve({}), engineState: () => Promise.resolve({ ready: true, missing: [] }),
  ignoredList: () => Promise.resolve([]), getUi: () => Promise.resolve({}),
  onQueue: () => {}, onSubs: () => {}, onLibJob: () => {}, onLibraryRefresh: () => {}, onToast: () => {}, onTask: () => {}, onDone: () => {}, onLog: () => {}, onEngine: () => {}, onXhs: () => {}, onRule: () => {}, onInterrupted: () => {}, onAsrProgress: () => {}
};
window.keepsake = new Proxy(window.keepsake, { get(t, k) { return k in t ? t[k] : () => Promise.resolve({}); } });
document.addEventListener('DOMContentLoaded', () => { document.getElementById('onboardMask')?.remove(); try { localStorage.setItem('keepsake-onboarded', '1'); } catch (e) {} });
`;
(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript(MOCK);
  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1000);
  await page.evaluate(() => libViewGo('subs')); await page.waitForTimeout(600);
  console.log('A subs rows:', await page.evaluate(() => document.querySelectorAll('#libList .inset-group > .ks-row').length),
    '| allRows:', await page.evaluate(() => [...document.querySelectorAll('#libList .ks-row')].map(r => (r.className || '').slice(0, 30))));
  // 菜单 hit
  await page.evaluate(() => { const b = document.querySelector('#libList .ks-row .sgc-more'); if (b) b.click(); }); await page.waitForTimeout(150);
  console.log('B menu:', JSON.stringify(await page.evaluate(() => {
    const menu = document.querySelector('#libList .sg-menu'); if (!menu) return { open: false };
    const r = menu.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, Math.min(r.top + r.height / 2, window.innerHeight - 4));
    return { open: true, top: Math.round(r.top), h: Math.round(r.height), hit: hit ? hit.tagName + '.' + String(hit.className).slice(0, 60) : 'null', inMenu: hit ? menu.contains(hit) : false };
  })));
  await page.evaluate(() => closeSubMenus());
  // manual 展开后
  await page.evaluate(() => libViewGo('manual')); await page.waitForTimeout(400);
  const unfolded = await page.evaluate(() => [...document.querySelectorAll('#libList .lib-group-head')].map(h => ({ name: (h.querySelector('.row-title') || {}).textContent, exp: h.getAttribute('aria-expanded') })));
  console.log('C manual groups:', JSON.stringify(unfolded));
  await page.evaluate(() => [...document.querySelectorAll('#libList .lib-group-head')].forEach(h => { const n = (h.querySelector('.row-title') || {}).textContent; if (h.getAttribute('aria-expanded') !== 'true' && typeof toggleLibFold === 'function') toggleLibFold(n); }));
  await page.waitForTimeout(300);
  console.log('D manual file-rows after unfold:', await page.evaluate(() => document.querySelectorAll('#libList .ks-row.file-row').length));
  // 残留搜索
  await page.evaluate(() => { window.__subs = window.__subs.slice(0, 2); loadSubs(); }); await page.waitForTimeout(400);
  const rk = await page.evaluate(() => { setLibKw('UP主甲'); libViewGo('subs'); return { kw: document.getElementById('libKw').value }; }); await page.waitForTimeout(400);
  console.log('E residual:', JSON.stringify(rk), 'rows:', await page.evaluate(() => [...document.querySelectorAll('#libList .inset-group > .ks-row')].map(r => (r.className + '|' + (r.textContent || '').slice(0, 25)).slice(0, 70))));
  await browser.close();
})();
