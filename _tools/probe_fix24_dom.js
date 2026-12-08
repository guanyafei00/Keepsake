// 探针：看 subs/manual 视图真实 DOM + 菜单 hit 真相（addInitScript + Proxy 同 verify_fused）
const { chromium } = require('playwright');
const path = require('path');
const url = 'file://' + path.resolve(__dirname, '../app/index.html').replace(/\\/g, '/');
const SUBS = [{ id: 's1', name: 'UP主甲', knownCount: 50, paused: false }, { id: 's2', name: 'UP主乙', knownCount: 30, paused: true }];
const LIB = { groups: [
  { key: 'g1', uploader: 'UP主甲', site: 'bilibili', fileCount: 3, videoCount: 2, imageCount: 1, sizeText: '8.4 MB', lastMtime: Date.now() - 60000,
    files: [{ name: 'a.mp4', kind: 'video', path: 'D:\\a\\a.mp4', sizeText: '5 MB', mtime: Date.now() - 60000, hasText: true }, { name: 'b.jpg', kind: 'image', path: 'D:\\a\\b.jpg', sizeText: '2 MB', mtime: Date.now() - 90000, src: { via: 'single', url: 'https://e.com/b' } }] },
  { key: 'g2', uploader: 'UP主乙', site: 'youtube', fileCount: 2, videoCount: 1, imageCount: 0, sizeText: '4.1 MB', lastMtime: Date.now() - 120000,
    files: [{ name: 'c.mp4', kind: 'video', path: 'D:\\b\\c.mp4', sizeText: '4.1 MB', mtime: Date.now() - 120000 }, { name: 'c.srt', kind: 'other', path: 'D:\\b\\c.srt', sizeText: '12 KB', mtime: Date.now() - 110000 }] }
], totalFiles: 5, totalSize: 13107200 };
const MOCK = `
window.__subs = ${JSON.stringify(SUBS)};
window.__lib = ${JSON.stringify(LIB)};
const arr = () => Promise.resolve([]);
const obj = () => Promise.resolve({});
window.keepsake = {
  snapshot: () => Promise.resolve([]), tasks: arr, queue: arr, done: arr,
  subs: () => Promise.resolve(window.__subs), subsCheck: () => Promise.resolve([]),
  subsResume: () => Promise.resolve({ ok: true }), subsPause: () => Promise.resolve({ ok: true }),
  subsRemove: () => Promise.resolve({ ok: true }), subsAdd: () => Promise.resolve({ ok: true }),
  libraryScan: () => Promise.resolve(window.__lib), openFileLocal: () => Promise.resolve({ ok: true }),
  settingsAll: () => Promise.resolve({}), settingsSet: () => Promise.resolve({ ok: true }),
  engineState: () => Promise.resolve({ ready: true, missing: [] }),
  ignoredList: () => Promise.resolve([]), gracefulState: () => Promise.resolve(false),
  getUi: () => Promise.resolve({}), xhsState: () => Promise.resolve(null),
  openXhsWin: () => {}, openLogin: () => {}, openChannelsWin: () => {},
  onAsrProgress: () => {}, onQueue: () => {}, onSubs: () => {}, onLibJob: () => {}, onLibraryRefresh: () => {}, onToast: () => {}, onTask: () => {}, onDone: () => {}, onLog: () => {}, onEngine: () => {}, onXhs: () => {}, onRule: () => {}, onInterrupted: () => {}
};
window.keepsake = new Proxy(window.keepsake, { get(t, k) { return k in t ? t[k] : () => Promise.resolve({}); } });
document.addEventListener('DOMContentLoaded', () => {
  document.getElementById('onboardMask')?.remove();
  try { localStorage.setItem('keepsake-onboarded', '1'); } catch (e) {}
});
`;

(async () => {
  const browser = await chromium.launch();
  const ctx = await browser.newContext({ viewport: { width: 1440, height: 900 } });
  await ctx.addInitScript(MOCK);
  const page = await ctx.newPage();
  await page.goto(url, { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(900);
  await page.evaluate(() => libViewGo('subs')); await page.waitForTimeout(250);
  console.log('== subs title:', await page.evaluate(() => (document.getElementById('libTitle') || {}).textContent));
  console.log('== subs rows:', await page.evaluate(() => document.querySelectorAll('#libList .inset-group > .ks-row').length));
  console.log('== subs html:', (await page.evaluate(() => document.getElementById('libList').innerHTML)).slice(0, 500).replace(/\s+/g, ' '));
  await page.evaluate(() => { const b = document.querySelector('#libList .ks-row .sgc-more'); if (b) b.click(); });
  await page.waitForTimeout(130);
  const menuInfo = await page.evaluate(() => {
    const menu = document.querySelector('#libList .sg-menu'); if (!menu) return { open: false };
    const r = menu.getBoundingClientRect();
    const hit = document.elementFromPoint(r.left + r.width / 2, Math.min(r.top + r.height / 2, window.innerHeight - 4));
    let sp = menu.parentElement, out = [];
    while (sp) { const o = getComputedStyle(sp).overflow; if (o !== 'visible') out.push(sp.tagName + '.' + String(sp.className).slice(0, 40) + ' ov=' + o); sp = sp.parentElement; }
    return { open: true, top: Math.round(r.top), h: Math.round(r.height), hit: hit ? (hit.tagName + '.' + String(hit.className).slice(0, 50)) : 'null', inMenu: hit ? menu.contains(hit) : false, clipParents: out };
  });
  console.log('== menu:', JSON.stringify(menuInfo));
  await page.evaluate(() => closeSubMenus());
  await page.evaluate(() => libViewGo('manual')); await page.waitForTimeout(300);
  console.log('== manual title:', await page.evaluate(() => (document.getElementById('libTitle') || {}).textContent));
  console.log('== manual file-rows:', await page.evaluate(() => document.querySelectorAll('#libList .ks-row.file-row').length));
  console.log('== manual all-ks-rows:', await page.evaluate(() => document.querySelectorAll('#libList .ks-row').length));
  console.log('== manual facet:', await page.evaluate(() => !!document.querySelector('#libList .rv-facet')));
  console.log('== manual html:', (await page.evaluate(() => document.getElementById('libList').innerHTML)).slice(0, 700).replace(/\s+/g, ' '));
  console.log('== manual kw:', await page.evaluate(() => (document.getElementById('libKw') || {}).value), 'manualOnly:', await page.evaluate(() => typeof libManualOnly !== 'undefined' ? libManualOnly : '?'), 'libView:', await page.evaluate(() => libView));
  await browser.close();
})();
