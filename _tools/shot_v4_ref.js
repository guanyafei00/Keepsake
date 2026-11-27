// UI v4 Win 端 1:1 对照截图：真实数据副本 profile（%APPDATA%/Keepsake 去凭据副本）
// 用法：node _tools/shot_v4_ref.js [--dark]
// 产出：评审材料/ui-review/v4ref-*.png
const path = require('path');
const fs = require('fs');
const os = require('os');

const DARK = process.argv.includes('--dark');

(async () => {
  const { _electron: electron } = require('playwright');
  const profDir = path.join(os.tmpdir(), 'keepsake-v4-profile');
  const env = {
    ...process.env,
    KEEPSAKE_CAPTURE: '1',
    KEEPSAKE_E2E_DIR: profDir,
  };
  delete env.ELECTRON_RUN_AS_NODE;
  const electronExe = path.join(__dirname, '../app/node_modules/electron/dist/electron.exe');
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
  await win.waitForTimeout(2500);   // 等订阅/媒体库/任务异步加载完
  if (DARK) {
    await win.evaluate(() => setUiTheme('dark'));
    await win.waitForTimeout(600);
  }
  const outDir = path.resolve(__dirname, '../评审材料/ui-review');
  fs.mkdirSync(outDir, { recursive: true });
  const tag = DARK ? 'dk' : 'lt';
  const shot = async (name, js, wait = 500) => {
    try {
      if (js) await win.evaluate(js);
      await win.waitForTimeout(wait);
      await win.screenshot({ path: path.join(outDir, `v4ref-${tag}-${name}.png`) });
      console.log('shot', name);
    } catch (e) { console.log('FAIL', name, e.message); }
  };

  await shot('subs-home', `switchPage('lib'); libViewGo('subs'); libGroup = null; renderLibrary();`, 900);
  // ···菜单打开态（层级穿透验证：菜单须浮在下一张卡之上）
  await shot('sub-menu', `document.querySelector('#libList .subgcard .sgc-more').click();`, 400);
  await shot('tasks', `switchPage('tasks')`);
  await shot('manual', `switchPage('lib'); libViewGo('manual')`, 700);
  await shot('only', `switchPage('lib'); libViewGo('only')`, 700);
  await shot('strategy', `switchPage('strategy')`);
  await shot('settings', `switchPage('settings')`);
  await shot('adv', `switchPage('adv')`);
  // 删帖账本+证据层（有 goneAt 数据的订阅卡上点红徽章）
  await shot('gone-compare', `switchPage('lib'); libViewGo('subs'); libGroup = null; renderLibrary();`, 800);
  try {
    await win.evaluate(() => {
      const badge = document.querySelector('#libList .subgcard .badge-del');
      if (badge) badge.click(); else window.__noGone = 'no-badge';
    });
    await win.waitForTimeout(700);
    await win.screenshot({ path: path.join(outDir, `v4ref-${tag}-gone-drawer.png`) });
    console.log('shot gone-drawer');
  } catch (e) { console.log('FAIL gone-drawer', e.message, JSON.stringify(await win.evaluate(() => window.__noGone || null))); }

  // 证据层（对比弹层）：点账本行进 openGoneItem
  try {
    await win.evaluate(() => { const r = document.querySelector('.gone-list .gone-row'); if (r) r.click(); });
    await win.waitForTimeout(700);
    await win.screenshot({ path: path.join(outDir, `v4ref-${tag}-gone-item.png`) });
    console.log('shot gone-item');
  } catch (e) { console.log('FAIL gone-item', e.message); }

  console.log('pageerrors:', errors.length ? errors.join(' | ') : 'none');
  await app.close().catch(() => {});
  process.exit(0);
})().catch(e => { console.error('FATAL', e.message); process.exit(1); });
