// 验证 seg 子页切换动画 + chip 过渡 + reduced-motion 兜底
const { _electron: electron } = require('playwright');
const os = require('os'), path = require('path');
(async () => {
  const e2eDir = path.join(os.tmpdir(), 'keepsake-e2e-motion-' + Date.now());
  const env = { ...process.env, KEEPSAKE_CAPTURE: '1', KEEPSAKE_E2E_DIR: e2eDir };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ executablePath: path.join(__dirname, '../app/node_modules/electron/dist/electron.exe'), args: [path.resolve(__dirname, '../app')], env });
  const win = await app.firstWindow();
  const errs = [];
  win.on('pageerror', e => errs.push(e.message));
  await win.waitForLoadState('domcontentloaded');
  await win.evaluate(() => { try { localStorage.setItem('keepsake-onboarded', '1'); } catch (e) {} document.getElementById('onboardMask')?.remove(); });
  await win.evaluate(() => window.switchPage('settings'));
  await win.waitForTimeout(600);

  const m = await win.evaluate(() => {
    const cs = el => getComputedStyle(el);
    // 当前可见 panel 的动画
    const panel = [...document.querySelectorAll('[data-set-panel]')].find(p => !p.hidden);
    const st = cs(panel);
    // chip 过渡
    const chip = document.querySelector('#rvSetNav .setNavItem');
    const chipSt = cs(chip);
    // 视图级切换动画
    const pageSt = cs(document.querySelector('.page.on'));
    return {
      panelAnim: st.animationName, panelDur: st.animationDuration,
      chipTransition: chipSt.transitionProperty, chipDur: chipSt.transitionDuration,
      pageAnim: pageSt.animationName
    };
  });
  // 切一段再测（确认重播）
  await win.evaluate(() => window.switchSet('rvgroup:下载与引擎', 'page-settings', false));
  await win.waitForTimeout(60);
  const m2 = await win.evaluate(() => {
    const panel = [...document.querySelectorAll('[data-set-panel]')].find(p => !p.hidden);
    const st = getComputedStyle(panel);
    // 动画进行中应非 none/finished
    const anims = panel.getAnimations ? panel.getAnimations().map(a => a.animationName + '@' + a.currentTime) : [];
    return { name: st.animationName, anims };
  });
  // reduced-motion 兜底
  await win.evaluate(() => { document.documentElement.dataset.motion = 'reduce'; });
  await win.waitForTimeout(100);
  const m3 = await win.evaluate(() => {
    const panel = [...document.querySelectorAll('[data-set-panel]')].find(p => !p.hidden);
    return { dur: getComputedStyle(panel).animationDuration };
  });
  console.log(JSON.stringify({ m, m2, m3, errs }));
  let fail = 0;
  const A = (c, msg) => { if (!c) { console.log('FAIL', msg); fail++; } else console.log('PASS', msg); };
  A(m.panelAnim === 'pageIn' && m.panelDur === '0.22s', 'seg 子页进场动画 pageIn 220ms（' + m.panelAnim + ' ' + m.panelDur + '）');
  A(m.chipTransition.includes('background-color'), 'chip 激活态过渡（' + m.chipTransition + ' ' + m.chipDur + '）');
  A(m.pageAnim === 'pageIn', '视图级切换动画 pageIn 既有确认');
  A(m2.name === 'pageIn' && m2.anims.length > 0, '切段后动画重播');
  A(parseFloat(m3.dur) <= 1e-4, 'reduced-motion 兜底生效（' + m3.dur + ' ≈ 0.01ms）');
  A(errs.length === 0, '无 pageerror');
  console.log(fail === 0 ? 'ALL PASS' : fail + ' FAIL');
  await app.close();
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
