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
//
// 2026-12-14 Windows CI 稳健化（run 49281463761 红、本地 Linux Xvfb 绿、无 CI 日志文本，
// 按代码证据排序的假设逐项收口；每步失败都往 stdout 打 DIAG 行，下次 CI 日志可直接定位）：
//  H1 就绪判断太弱：.side-item/#viewHeading 是静态 HTML，DOM 出现 ≠ 内联脚本已执行。
//     慢机器（Defender 首扫/冷启动）上脚本未跑完时点侧栏 → onclick go 未定义抛
//     pageerror、标题永不切换；填 #tbUrl → oninput omniHint 未定义、probe 监听未绑，
//     探测条永不出现。收口：等 JS 就绪标记（go 函数 + tbUrl probeBound + 设置段
//     .setNavItem 已生成，initSettingsPages 在脚本尾部）才算启动完成。
//  H2 首启引导竞态：旧实现固定等 1200ms 后看一次 mask；引导是脚本尾部 setTimeout
//     700ms 弹出，主线程忙时可晚于检查点出现，随后拦截一切点击（click 默认 30s
//     超时才报）。收口：按 localStorage onboarded 标记确定性等待 mask 出现并点击，
//     已引导则不等；点击可重试。
//  H3 关闭/重启竞态：旧实现 app.close() 后固定睡 1500ms 就重启。Windows 上进程
//     退出慢（托盘/子进程/文件锁）时旧实例未退干净：单实例锁未释放 → 新实例
//     requestSingleInstanceLock 失败静默退出、无窗口；userData 文件被锁 → 设置
//     读不到。收口：close 后等进程真退出（超时强杀进程树并打日志）才允许下一次
//     launch；设置开关点完先轮询磁盘 settings.json 落盘再重启（固定睡 1200ms
//     在慢机器上不够，IPC 未处理完就被关掉会丢设置）。
//  H4 waitForFunction 默认 rAF 轮询：窗口被遮挡/未前台时 rAF 节流，条件已成立
//     也等不到回调。收口：全部改 interval 轮询（polling:200）+ 启动后 bringToFront。
//  H5 渲染错误收集竞态：旧实现 launch 后才挂 app.on('window')，首窗可能已创建，
//     早期 pageerror/console 漏收（假绿）；且无 location 无法区分噪音与真错误。
//     收口：已存在窗口 + 后续窗口都挂（WeakSet 去重），记录 location；噪音过滤
//     仅两条有据规则（见 NOISE_RULES），资源加载/CSP/pageerror 一律算真错误。
//  H6 级联掩盖：旧实现 ① 失败 ctx=null 时 ②③ 抛 TypeError、close 处再抛，
//     ④⑤ 被跳过，日志只剩假错误。收口：每条用例独立守卫 + 失败打页面状态诊断
//     （标题/可见浮层/渲染错误/主进程 stdout+stderr 尾巴），主进程启动失败
//     （dialog.showErrorBox 挡住、无窗口）也能从 stderr 尾巴看到 [boot] 报错。
//  H7 诊断拿不到：CI 日志文本不可读时 stdout 里的 DIAG 等于没打（PR#23 三连挂
//     无法定位即此）。收口：失败诊断同时以 GitHub workflow command
//     ::error title=...::... 注解输出，check-runs annotations API 可直接读；
//     launch 本身失败（ctx 未建，如打包 fuse 吞 --inspect 致 launch 超时）时
//     把 Playwright 错误全文（含 browser logs）一并注解，不再只剩「无上下文」。
//  H8 打包 fuse 与 Playwright 冲突（2026-12-14 本地打包 A/B 实测）：fuses 只在
//     electron-builder 打包时翻转出货二进制，源码模式 electron 二进制是默认
//     wire（inspect 开），故源码冒烟不受影响；打包版 enableNodeCliInspectArguments
//     =false 时 --inspect 被吞、Playwright 等不到 "Debugger listening" 必超时，
//     CI 打包冒烟先用 _tools/flip_inspect_fuse.js 只翻测试副本这一位再跑。
//     同批实测 grantFileProtocolExtraPrivileges=false 致打包 loadFile
//     ERR_FILE_NOT_FOUND（窗口空白），已在 package.json 回退为 true。
const { _electron: electron } = require('playwright');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { execFile } = require('child_process');

const APP_DIR = path.resolve(__dirname, '..', '..');
const VIEWS = [
  ['guard', '巡检'], ['subs', '订阅'], ['tasks', '任务'], ['library', '档案'], ['system', '系统'],
];
const sleep = ms => new Promise(r => setTimeout(r, ms));

// console 噪音过滤（有据、窄口径，绝不掩盖真错误）：
//  1) Autofill.* —— Playwright 以 CDP 附着 Chromium 时 DevTools 协议的
//     Autofill 域未实现回包，属测试驱动伪影；渲染层源码 console.error 为 0 处，
//     应用不可能打出这条。pageerror 不走此过滤。
//  2) favicon.ico ERR_FILE_NOT_FOUND —— index.html 未声明 <link rel=icon>，
//     Chromium 默认请求 /favicon.ico 必然落空；仅当 location 明确指向
//     favicon.ico 时过滤，真资源（字体/封面/脚本）缺失 location 是其自身路径，
//     不受影响、照常判红。
const NOISE_RULES = [
  { re: /Autofill\.(enable|setAddresses)/, why: 'CDP Autofill 域伪影' },
  { re: /ERR_FILE_NOT_FOUND/, locRe: /\/favicon\.ico($|\?)/, why: '未声明 icon 的默认 favicon 请求' },
];
function isNoise(text, locationUrl) {
  return NOISE_RULES.some(r => r.re.test(text) && (!r.locRe || r.locRe.test(locationUrl || '')));
}

let pass = 0, fail = 0;
const results = [];
let current = null;   // 当前 launch 上下文，失败诊断用
let launchSeq = 0;
let lastLaunchError = null;   // launch 本身失败时 ctx 未建，错误全文留此供诊断/注解

// GitHub 注解输出（H7）：::error::/::notice:: workflow command 会被 runner
// 收进 check run 的 annotations，API 可读——CI 日志文本拿不到时这是唯一
// 能拿到 DIAG 的通道。仅在 GitHub Actions（或本地显式 KEEPSAKE_E2E_ANNOTATE=1
// 验证格式）时输出，避免污染本地日志。转义按 GH 规范：消息体 %→%25、
// \r→%0D、\n→%0A；title 属性另加 :→%3A、,→%2C。注解有长度上限，超长
// 保头（错误+页面快照）保尾（主进程日志尾巴）截中段并明示截断。
const E2E_MODE = process.env.KEEPSAKE_E2E_EXE ? 'packaged' : 'source';
const ANNOTATE = process.env.GITHUB_ACTIONS === 'true' || process.env.KEEPSAKE_E2E_ANNOTATE === '1';
function annotate(level, title, message) {
  if (!ANNOTATE) return;
  let msg = String(message == null ? '' : message);
  const CAP = 6000;
  if (msg.length > CAP) msg = msg.slice(0, 3500) + '\n...[注解截断 ' + (msg.length - CAP) + ' 字符，完整 DIAG 见 stdout]...\n' + msg.slice(-2000);
  const escMsg = msg.replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A');
  const escTitle = String(title).replace(/%/g, '%25').replace(/\r/g, '%0D').replace(/\n/g, '%0A')
    .replace(/:/g, '%3A').replace(/,/g, '%2C');
  console.log('::' + level + ' title=' + escTitle + '::' + escMsg);
}

async function dumpDiag(label) {
  const lines = [];
  const out = line => { lines.push(line); console.log(line); };
  const ctx = current;
  out('DIAG | ' + label + ' | mode=' + E2E_MODE + ' platform=' + process.platform + ' profile=' + E2E_PROFILE);
  if (!ctx) { out('DIAG | 无当前上下文（launch 未成功）'); if (lastLaunchError) out('DIAG | lastLaunchError=' + lastLaunchError); return lines.join('\n'); }
  out('DIAG | renderErrors=' + JSON.stringify(ctx.renderErrors));
  out('DIAG | consoleNoise(已过滤)=' + JSON.stringify(ctx.noise));
  out('DIAG | windows=' + JSON.stringify(ctx.app.windows().map(w => { try { return w.url(); } catch (e) { return '?'; } })));
  const proc = ctx.app.process();
  out('DIAG | mainProcess pid=' + proc.pid + ' exitCode=' + proc.exitCode + ' signal=' + proc.signalCode);
  if (ctx.win && !ctx.win.isClosed()) {
    try {
      const snap = await Promise.race([
        ctx.win.evaluate(() => {
          const vis = id => { const e = document.getElementById(id); if (!e) return 'absent'; const s = getComputedStyle(e); return s.display !== 'none' && s.visibility !== 'hidden' && e.getClientRects().length ? 'visible' : 'hidden'; };
          let onboarded = null; try { onboarded = localStorage.getItem('keepsake-onboarded') || localStorage.getItem('dgo-onboarded'); } catch (e) { onboarded = 'ERR:' + e.message; }
          const strip = document.getElementById('probeStrip');
          const chk = document.getElementById('autoCbzChk');
          return {
            title: document.title, url: location.href, readyState: document.readyState,
            heading: (document.getElementById('viewHeading') || {}).textContent,
            activeView: (document.querySelector('.side-item.on') || {}).dataset?.view || null,
            sideItems: [...document.querySelectorAll('.side-item[data-view]')].map(e => e.dataset.view),
            onboardMask: vis('onboardMask'), modal: vis('modal'), onboarded,
            goType: typeof window.go, probeBound: (document.getElementById('tbUrl') || {}).dataset?.probeBound || null,
            tbUrlValue: (document.getElementById('tbUrl') || {}).value ?? null,
            setNavItems: document.querySelectorAll('.setNavItem').length,
            probeStrip: strip ? { display: strip.style.display, text: strip.textContent } : 'absent',
            autoCbzChecked: chk ? chk.checked : 'absent',
            bodyClass: document.body.className, inner: [innerWidth, innerHeight],
          };
        }),
        sleep(5000).then(() => 'evaluate 超时 5s（渲染主线程可能卡死）'),
      ]);
      out('DIAG | page=' + JSON.stringify(snap));
    } catch (e) { out('DIAG | page evaluate 失败: ' + (e && e.message)); }
  } else out('DIAG | 主窗口已关闭/不存在');
  // 折叠连续重复行（Chromium ERROR 刷屏会把 [boot] 关键行挤出尾巴）
  const collapsed = [];
  for (const line of ctx.mainLog) {
    const last = collapsed[collapsed.length - 1];
    if (last && last.line === line) last.n++;
    else collapsed.push({ line, n: 1 });
  }
  const tail = collapsed.slice(-40).map(x => x.n > 1 ? x.line + '  (×' + x.n + ')' : x.line).join('\n');
  out('DIAG | main stdout/stderr tail:\n' + (tail || '(空)'));
  return lines.join('\n');
}

async function t(name, fn) {
  const t0 = Date.now();
  try { await fn(); pass++; results.push('PASS | ' + name); console.log('PASS | ' + name + ' (' + (Date.now() - t0) + 'ms)'); }
  catch (e) {
    fail++; results.push('FAIL | ' + name + ' | ' + (e && e.message));
    console.log('FAIL | ' + name + ' | ' + (e && e.message) + ' (' + (Date.now() - t0) + 'ms)');
    let diag = '';
    try { diag = await dumpDiag('失败诊断: ' + name); } catch (e2) { diag = 'DIAG | 诊断本身失败: ' + (e2 && e2.message); console.log(diag); }
    // H7：注解带错误全文（launch 超时时含 Playwright browser logs）+ DIAG
    annotate('error', 'e2e smoke FAIL [' + E2E_MODE + '] ' + name,
      'FAIL | ' + name + ' (' + (Date.now() - t0) + 'ms)\n' + String((e && e.stack) || e) + '\n' + diag);
  }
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

// 等主窗口：轮询 windows() 认 index.html（隐藏窗/受控窗先建时 firstWindow 会认错窗）；
// 60s 内无主窗 → 抛错并带主进程日志尾巴（启动失败弹 showErrorBox 时窗口永不出现）。
async function waitMainWindow(app, mainLog) {
  const deadline = Date.now() + 60 * 1000;
  while (Date.now() < deadline) {
    const wins = app.windows();
    const main = wins.find(w => /index\.html($|[?#])/.test(w.url()));
    if (main) return main;
    const proc = app.process();
    if (proc.exitCode !== null) throw new Error('主进程已退出 exitCode=' + proc.exitCode + '，无主窗口；main tail: ' + mainLog.slice(-10).join(' / '));
    await sleep(250);
  }
  throw new Error('60s 内无 index.html 主窗口，现有窗口: ' + JSON.stringify(app.windows().map(w => w.url())) + '；main tail: ' + mainLog.slice(-10).join(' / '));
}

// 首启引导确定性关闭（H2）：未引导 → 等 mask 真出现（脚本尾 700ms 定时器，慢机器
// 主线程忙可大幅延迟，给 20s）后点「开始使用」，可重试；已引导 → 只确认不挡路。
async function dismissOnboard(win) {
  const deadline = Date.now() + 20 * 1000;
  let clicked = false;
  while (Date.now() < deadline) {
    const st = await win.evaluate(() => {
      const m = document.getElementById('onboardMask');
      const visible = !!m && getComputedStyle(m).display !== 'none' && m.getClientRects().length > 0;
      let onboarded = null; try { onboarded = localStorage.getItem('keepsake-onboarded') || localStorage.getItem('dgo-onboarded'); } catch (e) {}
      return { visible, onboarded };
    }).catch(() => ({ visible: false, onboarded: null }));
    if (st.visible) {
      await win.click('#onboardMask button:has-text("开始使用")', { timeout: 10 * 1000 });
      clicked = true;
      await win.waitForSelector('#onboardMask', { state: 'hidden', timeout: 10 * 1000 }).catch(() => {});
      continue;   // 回环确认真关了（动画/重弹都再处理）
    }
    if (st.onboarded || clicked) return clicked ? 'clicked' : 'already-onboarded';
    await sleep(250);
  }
  throw new Error('20s 内首启引导未出现且无 onboarded 标记（引导定时器/脚本尾部执行异常？）');
}

async function launchApp() {
  const seq = ++launchSeq;
  const t0 = Date.now();
  const lap = phase => console.log('[e2e] launch#' + seq + ' ' + phase + ' +' + (Date.now() - t0) + 'ms');
  // P3 CI 不验打包产物：KEEPSAKE_E2E_EXE 指向打包后的 Keepsake.exe 时
  // 直接驱动打包产物（win-unpacked），验证 asar/资源/启动链真实可用；
  // 未设置时维持源码模式（electron + app 目录）。
  const packagedExe = process.env.KEEPSAKE_E2E_EXE || '';
  // 环境逃生舱：无 GPU/受限沙箱（CI 容器、AI 沙箱会话）下 Chromium 初始化会因
  // GPU 进程 Fatal 中断——DevTools listening 不输出 → launch 永久超时。
  // 用 KEEPSAKE_E2E_EXTRA_ARGS 注入 electron 启动参数（空格分隔），如
  // "--no-sandbox --disable-gpu"。CI/宿主正常环境无需设置，行为不变。
  const extraArgs = (process.env.KEEPSAKE_E2E_EXTRA_ARGS || '').split(/\s+/).filter(Boolean);
  let app;
  try {
    app = await electron.launch(packagedExe
      ? { executablePath: packagedExe, args: extraArgs, headless: false, env: launchEnv(), timeout: 90 * 1000 }
      : { args: ['.', ...extraArgs], cwd: APP_DIR, headless: false, env: launchEnv(), timeout: 90 * 1000 });
  } catch (e) {
    // launch 失败时进程 stdout 钩子还没挂上，Playwright 错误（含 browser logs）
    // 是唯一证据，留全文供 DIAG/注解（H7；打包 inspect fuse 吞 --inspect 即此路径）
    lastLaunchError = String((e && e.stack) || e);
    throw e;
  }
  lap('electron.launch 返回');
  const renderErrors = [], noise = [], mainLog = [];
  const proc = app.process();
  const pushLog = buf => { for (const line of String(buf).split(/\r?\n/)) if (line.trim()) { mainLog.push(line); if (mainLog.length > 300) mainLog.shift(); } };
  if (proc.stdout) proc.stdout.on('data', pushLog);
  if (proc.stderr) proc.stderr.on('data', pushLog);
  const hooked = new WeakSet();
  const hook = page => {
    if (hooked.has(page)) return; hooked.add(page);
    page.on('pageerror', e => renderErrors.push('pageerror@' + page.url() + ': ' + String(e && e.message || e)));
    page.on('console', m => {
      if (m.type() !== 'error') return;
      const loc = (m.location() && m.location().url) || '';
      const text = m.text();
      if (isNoise(text, loc)) noise.push(text + ' @' + loc);
      else renderErrors.push('console@' + page.url() + ': ' + text + (loc ? ' (' + loc + ')' : ''));
    });
  };
  app.windows().forEach(hook);   // H5：launch 返回时首窗可能已建，补挂已存在窗口
  app.on('window', hook);
  const ctx = { app, win: null, renderErrors, noise, mainLog, seq };
  current = ctx;
  const win = await waitMainWindow(app, mainLog);
  ctx.win = win;
  lap('主窗口出现 url=' + win.url());
  await win.bringToFront().catch(() => {});   // H4：防窗口被遮挡时 rAF/合成节流拖慢 actionability
  await win.waitForSelector('.side-item[data-view="guard"]', { timeout: 60 * 1000 });
  // H1 JS 就绪闸：静态 DOM 不算数。go=侧栏 onclick 目标函数已定义；
  // probeBound=探测监听已绑（脚本中段）；.setNavItem=initSettingsPages 已跑（脚本尾段）。
  await win.waitForFunction(
    () => typeof window.go === 'function'
      && document.getElementById('tbUrl')?.dataset.probeBound === '1'
      && document.querySelectorAll('.setNavItem').length > 0,
    null, { timeout: 60 * 1000, polling: 200 });
  lap('JS 就绪（go/probeBound/setNav）');
  const ob = await dismissOnboard(win);
  lap('首启引导处理: ' + ob);
  return ctx;
}

// 关闭并等进程真退出（H3）：Playwright app.close() 内部走 app.quit()（before-quit
// 置 quitting，托盘关窗对话框不触发——已核 playwright-core 1.64 源码）；但它不保证
// 进程已退干净就返回。单实例锁/userData 锁未释放时下一次 launch 必挂，故等 exit，
// 超时强杀进程树（Windows 子进程多，taskkill /T；其余平台 SIGKILL）。
async function closeApp(ctx) {
  if (!ctx || !ctx.app) return;
  const proc = ctx.app.process();
  const exited = new Promise(r => { if (proc.exitCode !== null || proc.signalCode) r(true); else proc.once('exit', () => r(true)); });
  try { await Promise.race([ctx.app.close(), sleep(20 * 1000)]); } catch (e) { console.log('[e2e] app.close 异常（继续等退出）: ' + (e && e.message)); }
  const ok = await Promise.race([exited, sleep(15 * 1000).then(() => false)]);
  if (!ok) {
    console.log('[e2e] 主进程 15s 未退出，强杀进程树 pid=' + proc.pid);
    if (process.platform === 'win32') await new Promise(r => execFile('taskkill', ['/pid', String(proc.pid), '/T', '/F'], () => r()));
    else try { proc.kill('SIGKILL'); } catch (e) {}
    await Promise.race([exited, sleep(10 * 1000)]);
  }
  console.log('[e2e] launch#' + ctx.seq + ' 已关闭 exitCode=' + proc.exitCode + ' signal=' + proc.signalCode);
  if (current === ctx) current = null;
  await sleep(500);   // 文件锁/单实例锁释放的余量（进程已退，短等即可）
}

async function goView(win, view, title) {
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      await win.click(`.side-item[data-view="${view}"]`, { timeout: 15 * 1000 });
      await win.waitForFunction(
        t => document.getElementById('viewHeading').textContent.trim() === t,
        title, { timeout: 15 * 1000, polling: 200 });
      break;
    } catch (e) {
      if (attempt === 2) throw e;
      // 一次重试的正当性：迟到的引导浮层/失焦遮挡属时序问题；重试前先处置浮层并拉前台，
      // 真故障（标题永不切换）第二次仍会红，不掩盖。
      console.log('[e2e] goView ' + view + ' 首试失败，重试: ' + (e && e.message));
      await win.bringToFront().catch(() => {});
      await dismissOnboard(win).catch(() => {});
    }
  }
  const on = await win.$eval(`.side-item[data-view="${view}"]`, el => el.classList.contains('on'));
  if (!on) throw new Error(`工作区 ${view} 侧栏未高亮`);
}

function assertNoRenderErrors(ctx, where) {
  if (ctx.renderErrors.length) throw new Error(where + ' 渲染错误: ' + ctx.renderErrors.join(' | '));
}

// 轮询磁盘 settings.json（H3：落盘证据，不靠固定睡眠猜 IPC 是否处理完）
async function waitSettingsOnDisk(key, value, timeoutMs) {
  const file = path.join(E2E_PROFILE, 'settings.json');
  const deadline = Date.now() + timeoutMs;
  let last = '(文件不存在)';
  while (Date.now() < deadline) {
    try { const j = JSON.parse(fs.readFileSync(file, 'utf8')); last = JSON.stringify(j[key]); if (j[key] === value) return; }
    catch (e) { last = e.message; }
    await sleep(250);
  }
  throw new Error('settings.json 中 ' + key + ' 未在 ' + timeoutMs + 'ms 内落盘为 ' + value + '，实际: ' + last);
}

// 全局看门狗：任一步真挂死时 10 分钟内自杀并打诊断，不吃满 CI job 的 60 分钟
const watchdog = setTimeout(async () => {
  console.log('FAIL | 全局看门狗 10min 触发（某步挂死）');
  let diag = '';
  try { diag = await dumpDiag('看门狗'); } catch (e) {}
  console.log(results.join('\n'));
  annotate('error', 'e2e smoke FAIL [' + E2E_MODE + '] 全局看门狗 10min',
    'FAIL | 全局看门狗 10min 触发（某步挂死）\n' + results.join('\n') + '\n' + diag);
  process.exit(3);
}, 10 * 60 * 1000);

(async () => {
  annotate('notice', 'e2e smoke start [' + E2E_MODE + ']',
    'platform=' + process.platform + ' mode=' + E2E_MODE +
    (process.env.KEEPSAKE_E2E_EXE ? ' exe=' + process.env.KEEPSAKE_E2E_EXE : ' appDir=' + APP_DIR));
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
    if (!ctx) throw new Error('① 未成功启动，无上下文（见 ① 诊断）');
    const { win } = ctx;
    for (const [view, title] of VIEWS) await goView(win, view, title);
    // 任务工作区关键控件（粘贴框已上移顶栏全局：#tbUrl + 「归档」#btnTbAdd）
    await goView(win, 'tasks', '任务');
    await win.waitForSelector('#tbUrl', { state: 'visible', timeout: 10 * 1000 });
    if (!(await win.isVisible('#btnTbAdd'))) throw new Error('顶栏「归档」按钮不可见');
  });

  await t('③ 无未捕获渲染错误', async () => {
    if (!ctx) throw new Error('① 未成功启动，无上下文（见 ① 诊断）');
    await sleep(1000);   // 给异步 IPC 拒绝/资源加载错误留出浮现时间再断言
    assertNoRenderErrors(ctx, '①② 期间');
    if (ctx.noise.length) console.log('[e2e] 已过滤 console 噪音 ' + ctx.noise.length + ' 条: ' + ctx.noise.join(' | '));
  });
  await closeApp(ctx); ctx = null;

  await t('④ 系统工作区设置开关 → 重启后保留（隔离 userData）', async () => {
    // 守护页分段（2026-12-27 晚三页重分：字幕自动化卡随 Whisper 移入守护「引擎与限流」段）；
    // checkbox 本体被 .chk-hidden 隐藏、状态源保留，可见开关是 .ks-switch 按钮。
    const openAutoCbz = async (w) => {
      await goView(w, 'guardian', '守护');
      await w.click('.setNavItem[data-set="rvgroup:引擎与限流"]', { timeout: 15 * 1000 });
      await w.waitForSelector('.ks-switch[data-for-chk="autoCbzChk"]', { state: 'visible', timeout: 15 * 1000 });
    };
    let c = await launchApp();
    try {
      await openAutoCbz(c.win);
      // 设置异步回填（loadSettings）可能晚于开关出现：等回填稳定再判前提，
      // 全新 profile 默认关——若回填后为开才是前提不成立。
      await sleep(1000);
      if (await c.win.isChecked('#autoCbzChk')) throw new Error('autoCbz 默认应为关，用例前提不成立');
      await c.win.click('.ks-switch[data-for-chk="autoCbzChk"]', { timeout: 15 * 1000 });
      await c.win.waitForFunction(() => document.getElementById('autoCbzChk').checked,
        null, { timeout: 10 * 1000, polling: 200 });
      await waitSettingsOnDisk('autoCbz', true, 15 * 1000);   // 落盘证据后再重启
      assertNoRenderErrors(c, '④ 重启前');
    } finally { await closeApp(c); }
    c = await launchApp();
    try {
      await openAutoCbz(c.win);
      // 设置异步回填（refreshSettingsCards→loadSettings），等状态落到 checkbox 再断言
      const after = await c.win.waitForFunction(
        () => document.getElementById('autoCbzChk').checked, null, { timeout: 15 * 1000, polling: 200 })
        .then(() => true).catch(() => false);
      assertNoRenderErrors(c, '④ 重启后');
      if (!after) throw new Error('重启后 autoCbz 未保持开启（settings.json 持久化断裂）');
    } finally { await closeApp(c); }
  });

  await t('⑤ 粘贴 invalid URL → 探测条「无法识别」（离线断言）', async () => {
    const c = await launchApp();
    try {
      await goView(c.win, 'tasks', '任务');
      await c.win.waitForSelector('#tbUrl', { state: 'visible', timeout: 10 * 1000 });
      const url = 'https://channels.weixin.qq.com/profile/not-a-real-one';
      let strip = null;
      for (let attempt = 1; attempt <= 2 && !strip; attempt++) {
        await c.win.fill('#tbUrl', url);
        // 探测链：input → 600ms 防抖 → IPC identify（channels 域名本地 classify
        // 判 invalid，无网络）→ 探测条显示。20s 足够慢机器；首试超时重填一次
        // （输入事件若被节点重建吞掉，重填可恢复；真故障二次仍红）。
        strip = await c.win.waitForSelector('#probeStrip', { state: 'visible', timeout: 20 * 1000 })
          .then(() => c.win.textContent('#probeStrip')).catch(() => null);
        if (!strip) console.log('[e2e] 探测条首试未出现，重填重试');
      }
      assertNoRenderErrors(c, '⑤ 期间');
      if (!/无法识别/.test(strip || '')) throw new Error('探测条未走 invalid 态: ' + strip);
    } finally { await closeApp(c); }
  });

  clearTimeout(watchdog);
  console.log('----');
  console.log(pass + ' passed, ' + fail + ' failed');
  if (fail) annotate('error', 'e2e smoke summary [' + E2E_MODE + '] ' + pass + ' passed, ' + fail + ' failed',
    results.join('\n'));
  // Windows 上 profile 文件可能被刚退出的子进程短暂占用：重试删，删不掉不判红（CI 临时目录）
  for (let i = 0; i < 5; i++) {
    try { fs.rmSync(E2E_PROFILE, { recursive: true, force: true }); break; }
    catch (e) { if (i === 4) console.log('[e2e] profile 清理失败（忽略）: ' + e.message); else await sleep(1000); }
  }
  process.exit(fail ? 1 : 0);
})().catch(async e => {
  clearTimeout(watchdog);
  console.error('E2E launcher error:', e && e.message);
  let diag = '';
  try { diag = await dumpDiag('launcher 异常'); } catch (e2) {}
  console.log(results.join('\n'));
  annotate('error', 'e2e smoke launcher error [' + E2E_MODE + ']',
    String((e && e.stack) || e) + '\n' + results.join('\n') + '\n' + diag);
  process.exit(2);
});
