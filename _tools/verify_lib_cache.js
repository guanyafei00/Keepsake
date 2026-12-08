// 验证：①首次进档案库出骨架屏→扫描→填充 ②再切换缓存命中（无骨架屏=不重扫）③置脏后切换恢复重扫
// 判别依据：window.keepsake 是 contextBridge 冻结代理不可打点；loadLibrary(true) 同步先渲染骨架屏，
// loadLibrary(false) 缓存命中直接渲染内容 —— 用切换瞬间 libList 是否为骨架屏判别走没走扫描路径。
const { _electron: electron } = require('playwright');
const os = require('os'), path = require('path');
const SKEL = "(document.getElementById('libList').innerHTML||'').includes('skel')";
(async () => {
  const e2eDir = path.join(os.tmpdir(), 'keepsake-e2e-libcache-' + Date.now());
  const env = { ...process.env, KEEPSAKE_CAPTURE: '1', KEEPSAKE_E2E_DIR: e2eDir };
  delete env.ELECTRON_RUN_AS_NODE;
  const app = await electron.launch({ executablePath: path.join(__dirname, '../app/node_modules/electron/dist/electron.exe'), args: [path.resolve(__dirname, '../app')], env });
  const win = await app.firstWindow();
  const errs = [];
  win.on('pageerror', e => errs.push(e.message));
  await win.waitForLoadState('domcontentloaded');
  const skelAfter = (stmt) => win.evaluate(`(() => { ${stmt}; return ${SKEL}; })()`);
  await win.evaluate(() => { try { localStorage.setItem('keepsake-onboarded', '1'); } catch (e) {} document.getElementById('onboardMask')?.remove(); });

  let fail = 0;
  const A = (c, msg) => { if (!c) { console.log('FAIL', msg); fail++; } else console.log('PASS', msg); };
  const filled = () => win.evaluate(`!${SKEL}`);
  const waitFilled = async () => { for (let i = 0; i < 40; i++) { if (await filled()) return true; await win.waitForTimeout(100); } return false; };

  // ① 首次进入：boot 期主进程已推送 library:changed 预扫（GAP-08 单飞），缓存应已就绪 → 直接内容
  const t0 = Date.now();
  A(await skelAfter(`libViewGo('subs')`) === false, '进入订阅即有内容（无骨架屏/不卡）');
  A(await filled(), '内容已填充');
  console.log('进入耗时', Date.now() - t0, 'ms');

  // ② 切走再切回：瞬间无骨架屏 = 缓存命中 = 不重扫
  await win.evaluate(() => window.switchPage('tasks'));
  await win.waitForTimeout(200);
  A(await skelAfter(`libViewGo('manual')`) === false, '再次切换瞬间即有内容（缓存命中，无骨架屏）');
  await win.evaluate(() => window.switchPage('tasks'));
  await win.waitForTimeout(150);
  A(await skelAfter(`libViewGo('subs')`) === false, '订阅视图同样缓存命中');
  const tSwitch0 = Date.now();
  await win.evaluate(() => window.switchPage('tasks'));
  await win.evaluate(() => window.libViewGo('manual'));
  console.log('带缓存切换往返耗时', Date.now() - tSwitch0, 'ms');

  // ③ 置脏后切换：恢复骨架屏（重扫）并填充
  await win.evaluate(() => { libDirty = true; window.switchPage('tasks'); });
  await win.waitForTimeout(150);
  A(await skelAfter(`libViewGo('manual')`) === true, '置脏后切换恢复扫描路径（骨架屏）');
  A(await waitFilled(), '重扫完成填充');

  A(errs.length === 0, '无 pageerror: ' + JSON.stringify(errs));
  console.log(fail === 0 ? 'ALL PASS' : fail + ' FAIL');
  await app.close();
  process.exit(fail === 0 ? 0 : 1);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
