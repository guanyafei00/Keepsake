// 证据层（openGoneItem）深色截图：直接调用，跳过账本层点击时序问题
const path = require('path');
const fs = require('fs');
const os = require('os');

(async () => {
  const { _electron: electron } = require('playwright');
  const e2eDir = path.join(os.tmpdir(), 'keepsake-dark2-' + Date.now());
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
  await win.waitForTimeout(1200);
  await win.evaluate(() => { try { setUiTheme('dark'); } catch (e) { document.documentElement.dataset.theme = 'dark'; } });
  await win.evaluate(() => { switchPage('lib'); libViewGo('subs'); libGroup = null; renderLibrary(); });
  await win.waitForTimeout(800);
  const outDir = path.resolve(__dirname, '../评审材料/ui-review');
  // 浅色对照也来一张（先浅色截证据层）
  await win.evaluate(() => { try { setUiTheme('light'); } catch (e) {} });
  await win.waitForTimeout(400);
  await win.evaluate(() => {
    const s = subsItems.find(x => (x.gone || []).length);
    if (s) openGoneItem(s.id, s.gone[0]);
  });
  await win.waitForTimeout(700);
  await win.screenshot({ path: path.join(outDir, 'light-gone-item.png') });
  console.log('shot light-gone-item');
  await win.evaluate(() => { try { setUiTheme('dark'); } catch (e) {} });
  await win.waitForTimeout(500);
  await win.screenshot({ path: path.join(outDir, 'dark-gone-item.png') });
  console.log('shot dark-gone-item');
  console.log('pageerrors:', errors.length ? errors.join(' | ') : 'none');
  await app.close().catch(() => {});
  process.exit(0);
})();
