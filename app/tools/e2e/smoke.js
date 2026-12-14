// 2.3 Playwright E2E 冒烟（_electron.launch 驱动真实 Keepsake 窗口，五工作区结构）
// 安装运行（一条可复制命令，仓库根执行）：
//   cd app && npm ci && cd tools/e2e && npm ci --ignore-scripts && cd ../.. && npm run test:e2e
// （PLAYWRIGHT_SKIP_BROWSER_DOWNLOAD=1 可省浏览器下载，驱动 app 自带 Electron）
//
// 覆盖最低闭环：启动、五工作区切换（巡检/订阅/任务/档案/系统）、设置重启保留、
// 隔离 userData、无未捕获渲染错误。
// 选择器：现用结构/文本选择器（.side-item[data-view]、#viewHeading、既有 id）；
// 2026-12-14 对齐 user-spec 新 UI：粘贴框顶栏全局（#tbUrl/#btnTbAdd，任务页不再有
// #urls/#btnAdd）、首启引导「开始使用」按钮（.btn-dl 已撤）、系统页分段子页
// （autoCbz 在「转写与 AI」段，checkbox 隐藏、点 .ks-switch 开关）。
// 稳定 data-testid 需渲染层配合添加，清单见 docs/TESTING.md「E2E data-testid 待办」。
// 数据隔离：main.js 内置 KEEPSAKE_E2E 钩子，userData 指向临时 profile，绝不读写真实数据。
const { _electron: electron } = require('playwright');
const path = require('path');
const fs = require('fs');
const os = require('os');

const APP_DIR = path.resolve(__dirname, '..', '..');
const VIEWS = [
  ['guard', '巡检'], ['subs', '订阅'], ['tasks', '任务'], ['library', '档案'], ['system', '系统'],
];

let pass = 0, fail = 0;
const results = [];
async function t(name, fn) {
  try { await fn(); pass++; results.push('PASS | ' + name); console.log('PASS | ' + name); }
  catch (e) { fail++; results.push('FAIL | ' + name + ' | ' + (e && e.message)); console.log('FAIL | ' + name + ' | ' + (e && e.message)); }
}

const E2E_PROFILE = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-e2e-run-'));
function launchEnv() {
  const env = { ...process.env };
  env.KEEPSAKE_E2E = '1';
  env.KEEPSAKE_E2E_DIR = E2E_PROFILE;
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) delete env[k];
  delete env.ELECTRON_RUN_AS_NODE;
  return env;
}

async function launchApp() {
  // P3 CI 不验打包产物：KEEPSAKE_E2E_EXE 指向打包后的 Keepsake.exe 时
  // 直接驱动打包产物（win-unpacked），验证 asar/资源/启动链真实可用；
  // 未设置时维持源码模式（electron + app 目录）。
  const packagedExe = process.env.KEEPSAKE_E2E_EXE || '';
  const app = await electron.launch(packagedExe
    ? { executablePath: packagedExe, args: [], headless: false, env: launchEnv(), timeout: 90 * 1000 }
    : { args: ['.'], cwd: APP_DIR, headless: false, env: launchEnv(), timeout: 90 * 1000 });
  const renderErrors = [];
  app.on('window', page => {
    page.on('pageerror', e => renderErrors.push(String(e && e.message || e)));
    page.on('console', m => { if (m.type() === 'error') renderErrors.push('console: ' + m.text()); });
  });
  const win = await app.firstWindow();
  await win.waitForSelector('.side-item[data-view="guard"]', { timeout: 60 * 1000 });
  await win.waitForSelector('#viewHeading', { timeout: 10 * 1000 });
  // 全新 profile 首启引导浮层 700ms 后弹出并拦截点击（CI 首跑实测）；等它出现后点「开始使用」关掉
  await win.waitForTimeout(1200);
  const mask = await win.$('#onboardMask');
  if (mask && await mask.isVisible()) {
    await win.click('#onboardMask button:has-text("开始使用")');
    await win.waitForSelector('#onboardMask', { state: 'hidden', timeout: 10 * 1000 });
  }
  return { app, win, renderErrors };
}

async function goView(win, view, title) {
  await win.click(`.side-item[data-view="${view}"]`);
  await win.waitForFunction(
    t => document.getElementById('viewHeading').textContent.trim() === t,
    title, { timeout: 10 * 1000 });
  const on = await win.$eval(`.side-item[data-view="${view}"]`, el => el.classList.contains('on'));
  if (!on) throw new Error(`工作区 ${view} 侧栏未高亮`);
}

(async () => {
  let ctx = null;
  await t('① 启动 → 五工作区导航齐全且默认巡检', async () => {
    ctx = await launchApp();
    const { win } = ctx;
    const navs = await win.$$eval('.side-item[data-view]',
      els => els.map(e => [e.dataset.view, e.textContent.trim()]));
    for (const [view, title] of VIEWS) {
      const hit = navs.find(([v]) => v === view);
      if (!hit || !hit[1].includes(title)) throw new Error(`侧栏缺工作区 ${view}/${title}，实际: ${JSON.stringify(navs)}`);
    }
    const heading = (await win.textContent('#viewHeading')).trim();
    if (heading !== '巡检') throw new Error('默认工作区应为巡检，实际: ' + heading);
  });

  await t('② 五工作区逐个切换（标题+高亮）', async () => {
    const { win } = ctx;
    for (const [view, title] of VIEWS) await goView(win, view, title);
    // 任务工作区关键控件（粘贴框已上移顶栏全局：#tbUrl + 「归档」#btnTbAdd）
    await goView(win, 'tasks', '任务');
    await win.waitForSelector('#tbUrl', { timeout: 10 * 1000 });
    if (!(await win.isVisible('#btnTbAdd'))) throw new Error('顶栏「归档」按钮不可见');
  });

  await t('③ 无未捕获渲染错误', async () => {
    if (ctx.renderErrors.length) throw new Error('pageerror: ' + ctx.renderErrors.join(' | '));
  });
  try { await ctx.app.close(); } catch (e) { console.error('close failed', e); }
  await new Promise(r => setTimeout(r, 1500));

  await t('④ 系统工作区设置开关 → 重启后保留（隔离 userData）', async () => {
    // 系统页分段子页：autoCbz 在「转写与 AI」段（默认段是站点通行证，须先切段）；
    // checkbox 本体被 .chk-hidden 隐藏、状态源保留，可见开关是 .ks-switch 按钮。
    const openAutoCbz = async (w) => {
      await goView(w, 'system', '系统');
      await w.click('.setNavItem[data-set="rvgroup:转写与 AI"]');
      await w.waitForSelector('.ks-switch[data-for-chk="autoCbzChk"]', { timeout: 10 * 1000 });
    };
    let { app, win } = await launchApp();
    await openAutoCbz(win);
    if (await win.isChecked('#autoCbzChk')) throw new Error('autoCbz 默认应为关，用例前提不成立');
    await win.click('.ks-switch[data-for-chk="autoCbzChk"]');
    await win.waitForTimeout(1200);
    await app.close();
    await new Promise(r => setTimeout(r, 1500));
    const ctx2 = await launchApp();
    win = ctx2.win; app = ctx2.app;
    await openAutoCbz(win);
    // 设置异步回填（refreshSettingsCards→loadSettings），等状态落到 checkbox 再断言
    const after = await win.waitForFunction(
      () => document.getElementById('autoCbzChk').checked, null, { timeout: 10 * 1000 })
      .then(() => true).catch(() => false);
    await app.close();
    if (!after) throw new Error('重启后 autoCbz 未保持开启（settings.json 持久化断裂）');
  });
  await new Promise(r => setTimeout(r, 1500));

  await t('⑤ 粘贴 invalid URL → 探测条「无法识别」（离线断言）', async () => {
    const { app, win } = await launchApp();
    await goView(win, 'tasks', '任务');
    await win.waitForSelector('#tbUrl', { timeout: 10 * 1000 });
    await win.fill('#tbUrl', 'https://channels.weixin.qq.com/profile/not-a-real-one');
    await win.waitForSelector('#probeStrip', { state: 'visible', timeout: 15 * 1000 });
    const strip = await win.textContent('#probeStrip');
    await app.close();
    if (!/无法识别/.test(strip || '')) throw new Error('探测条未走 invalid 态: ' + strip);
  });

  console.log('----');
  console.log(pass + ' passed, ' + fail + ' failed');
  try { fs.rmSync(E2E_PROFILE, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => {
  console.error('E2E launcher error:', e && e.message);
  console.log(results.join('\n'));
  process.exit(2);
});
