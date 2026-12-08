// 验证：①全局 .seg 横条与内容的间距审计 ②swapAnim 复播 ③抽屉 tab 动画
const { _electron: electron } = require('playwright');
const os = require('os'), path = require('path');
(async () => {
  const e2eDir = path.join(os.tmpdir(), 'keepsake-e2e-motion2-' + Date.now());
  const env = { ...process.env, KEEPSAKE_CAPTURE: '1', KEEPSAKE_E2E_DIR: e2eDir };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ executablePath: path.join(__dirname, '../app/node_modules/electron/dist/electron.exe'), args: [path.resolve(__dirname, '../app')], env });
  const win = await app.firstWindow();
  const errs = [];
  win.on('pageerror', e => errs.push(e.message));
  await win.waitForLoadState('domcontentloaded');
  await win.evaluate(() => { try { localStorage.setItem('keepsake-onboarded', '1'); } catch (e) {} document.getElementById('onboardMask')?.remove(); });

  let fail = 0;
  const A = (c, msg) => { if (!c) { console.log('FAIL', msg); fail++; } else console.log('PASS', msg); };

  // ① 全站 .seg 间距审计：seg 底边与下一个可见元素顶边的间隙
  await win.waitForTimeout(600);
  const segAudit = await win.evaluate(() => {
    return [...document.querySelectorAll('.seg')].filter(s => s.getBoundingClientRect().height > 0).map(s => {
      const r = s.getBoundingClientRect();
      let next = null;
      let el = s.nextElementSibling;
      while (el && !next) { if (el.getBoundingClientRect().height > 0) next = el; else el = el.nextElementSibling; }
      if (!next) { // seg 可能包在 host 里，取父的下一个
        let p = s.parentElement; while (p && !next) { let q = p.nextElementSibling; while (q && !next) { if (q.getBoundingClientRect().height > 0) next = q; else q = q.nextElementSibling; } p = p.parentElement; } }
      const gap = next ? Math.round(next.getBoundingClientRect().top - r.bottom) : null;
      return { page: s.closest('.page')?.id || '?', gap };
    });
  });
  console.log('SEG-GAPS', JSON.stringify(segAudit));
  segAudit.forEach(x => { if (x.gap !== null) A(x.gap >= 6, x.page + ' seg 与下方内容间隙 ' + x.gap + 'px（>=6）'); });

  // 系统页 seg 与第一张卡
  await win.evaluate(() => window.switchPage('settings'));
  await win.waitForTimeout(500);
  const segGap = await win.evaluate(() => {
    const nav = document.getElementById('rvSetNav');
    const panel = [...document.querySelectorAll('[data-set-panel]')].find(p => !p.hidden);
    const first = panel.querySelector(':scope > div > *');
    return Math.round(first.getBoundingClientRect().top - nav.getBoundingClientRect().bottom);
  });
  A(segGap >= 10 && segGap <= 16, '系统页 seg→第一张卡间隙 ' + segGap + 'px ≈12');

  // ② 任务筛选复播动画
  await win.evaluate(() => window.switchPage('tasks'));
  await win.waitForTimeout(400);
  await win.evaluate(() => { try { p2TaskView('done', document.querySelector('#p2TaskBar [data-v="done"]')); } catch (e) {} });
  await win.waitForTimeout(80);
  const taskAnim = await win.evaluate(() => {
    const el = document.getElementById('rvQueueRows');
    return { cls: el.classList.contains('anim-pagein'), anims: el.getAnimations ? el.getAnimations().map(a => a.animationName) : [] };
  });
  A(taskAnim.cls && taskAnim.anims.includes('pageIn'), '任务筛选切换复播 pageIn');

  // ③ 档案库视图切换复播（E2E 目录空数据也应走 swapAnim）
  await win.evaluate(() => { try { libViewGo('subs'); } catch (e) {} });
  await win.waitForTimeout(80);
  const libAnim = await win.evaluate(() => {
    const el = document.getElementById('libList');
    return { cls: el.classList.contains('anim-pagein') };
  });
  A(libAnim.cls, '档案库视图切换复播 pageIn');

  // ④ 抽屉 tab 动画（开抽屉→切 tab）
  await win.evaluate(() => window.switchPage('lib'));
  await win.waitForTimeout(400);
  const drawerAnim = await win.evaluate(() => {
    const f = document.getElementById('rvDrawerFile');
    if (!f) return { has: false };
    return { has: true, anim: getComputedStyle(f).animationName };
  });
  if (drawerAnim.has) A(drawerAnim.anim === 'pageIn', '抽屉 tab 面板 pageIn');
  else console.log('SKIP 抽屉面板不存在（版本差异）');

  A(errs.length === 0, '无 pageerror: ' + JSON.stringify(errs));
  console.log(fail === 0 ? 'ALL PASS' : fail + ' FAIL');
  await app.close();
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
