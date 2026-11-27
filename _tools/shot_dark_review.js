// 深色模式逐页截图（UI v4 §8 验收项：深色模式逐组件核对）
// 复用 verify_fused_electron 的隔离方式（CAPTURE=1 绕单实例锁；9.5s 自动 quit 前完成全部截图）
// 产出：评审材料/ui-review/dark-*.png
const path = require('path');
const fs = require('fs');
const os = require('os');

(async () => {
  const { _electron: electron } = require('playwright');
  const e2eDir = path.join(os.tmpdir(), 'keepsake-dark-' + Date.now());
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
  await win.waitForTimeout(800);   // 等应用初始化完成（settingsGetUi 异步 applyUiAppearance 会覆盖手设的属性）
  await win.evaluate(() => { try { setUiTheme('dark'); } catch (e) { document.documentElement.dataset.theme = 'dark'; } });   // 应用内同款切换函数（更新 currentUi + 持久化）
  await win.waitForTimeout(800);
  const outDir = path.resolve(__dirname, '../评审材料/ui-review');
  fs.mkdirSync(outDir, { recursive: true });
  const pages = [
    ['dark-tasks', `switchPage('tasks')`],
    ['dark-subs', `switchPage('lib');libViewGo('subs');libGroup=null;renderLibrary()`],
    ['dark-manual', `switchPage('lib');libViewGo('manual')`],
    ['dark-settings', `switchPage('settings')`],
    ['dark-adv', `switchPage('adv')`],
    ['dark-strategy', `switchPage('strategy')`],
  ];
  for (const [name, js] of pages) {
    try {
      await win.evaluate(js);
      await win.waitForTimeout(450);
      await win.screenshot({ path: path.join(outDir, name + '.png') });
      console.log('shot', name);
    } catch (e) { console.log('FAIL', name, e.message); }
  }
  // 新增的删帖对比弹层（深色下语义色纪律重点核对对象）
  try {
    await win.evaluate(`switchPage('lib');libViewGo('subs')`);
    await win.waitForTimeout(600);
    await win.evaluate(() => { try { document.querySelector('#libList .subgcard .badge-del')?.click(); } catch (e) { window.__noBadge = true; } });
    await win.waitForTimeout(600);
    await win.evaluate(() => { document.querySelector('#libList .subgcard .gone-row')?.click(); });
    await win.waitForTimeout(600);
    await win.screenshot({ path: path.join(outDir, 'dark-gone-compare.png') });
    console.log('shot dark-gone-compare');
  } catch (e) { console.log('FAIL gone-compare', e.message); }
  console.log('pageerrors:', errors.length ? errors.join(' | ') : 'none');
  await app.close().catch(() => {});
  process.exit(0);
})();
