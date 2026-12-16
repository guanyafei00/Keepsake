// 验证 D:\Keepsake-Test-0.2.16 换包后能正常启动 + 设置模块卡片生效
const { _electron: electron } = require('playwright');
const os = require('os'), path = require('path');
(async () => {
  const e2eDir = path.join(os.tmpdir(), 'keepsake-e2e-installed-' + Date.now());
  const env = { ...process.env, KEEPSAKE_CAPTURE: '1', KEEPSAKE_E2E_DIR: e2eDir };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ executablePath: 'D:/Keepsake-Test-0.2.16/Keepsake.exe', env });
  const win = await app.firstWindow();
  const errs = [];
  win.on('pageerror', e => errs.push(e.message));
  await win.waitForLoadState('domcontentloaded');
  await win.evaluate(() => { try { localStorage.setItem('keepsake-onboarded', '1'); } catch (e) {} document.getElementById('onboardMask')?.remove(); });
  await win.evaluate(() => window.switchPage('settings'));
  await win.waitForTimeout(500);
  const m = await win.evaluate(() => {
    const panel = [...document.querySelectorAll('[data-set-panel]')].find(p => !p.hidden);
    const cards = panel ? [...panel.querySelectorAll(':scope > div > details.setCard, :scope > div > .setCard')] : [];
    const cs = c => getComputedStyle(c);
    const r = cards.map(c => ({ id: c.id, br: cs(c).borderRadius, bg: cs(c).backgroundColor }));
    const rects = cards.map(c => c.getBoundingClientRect());
    const gaps = []; for (let i = 1; i < rects.length; i++) gaps.push(Math.round(rects[i].top - rects[i - 1].bottom));
    return { cards: r, gaps, panelAnim: cs(panel).animationName, panelDur: cs(panel).animationDuration };
  });
  console.log(JSON.stringify(m));
  let fail = 0;
  m.cards.forEach((c, i) => { if (c.br !== '10px' || c.bg === 'rgba(0, 0, 0, 0)') { console.log('FAIL', i, c.id, c.br, c.bg); fail++; } });
  if (m.cards.length < 3) { console.log('FAIL cards<3'); fail++; }
  if (m.panelAnim !== 'pageIn') { console.log('FAIL panelAnim', m.panelAnim); fail++; }
  if (errs.length) { console.log('FAIL pageerror', errs); fail++; }
  console.log(fail === 0 ? 'ALL PASS (installed package boot + setcard fix + motion live)' : fail + ' FAIL');
  await app.close();
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
