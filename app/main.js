// ===== MCP 服务器入口分流（2026-11-29 功能②，必须在任何 app 逻辑之前）=====
// AI 客户端（Claude Desktop/Cursor）以 stdio spawn：env KEEPSAKE_MCP=1 走 mcp-entry 独立进程逻辑
// （不建窗口、不请求单实例锁），结束时 process.exit，不会落回下方主逻辑。
// 不用命令行参数：Electron 运行时会报 bad option 或把首个参数当 app 路径（实测）
const _mcpMode = process.env.KEEPSAKE_MCP === '1' || process.argv.includes('--mcp');
if (_mcpMode) require('./mcp-entry.js');
if (_mcpMode) {
  // mcp-entry 在 app.exit(0) 前不会返回到这里；保险兜底防止异步竞态走到 GUI 初始化
} else {

const { app, BrowserWindow, ipcMain, shell, Tray, Menu, Notification, dialog, clipboard, protocol } = require('electron');

// ★ Pixiv 授权深链接管（必须在 app ready 前、且全局只能调一次）：把 pixiv 注册为内部标准协议，
// 页面 location 跳 pixiv:// 才会路由进 protocol.handle（pixivauth.installPixivProtocol），
// 否则 Chromium 交给 OS「外部协议启动」→ 没装 Pixiv App 弹「获取打开此链接的应用」，
// 授权 code 直接丢失（实测）
protocol.registerSchemesAsPrivileged([{ scheme: 'pixiv', privileges: { standard: true, secure: true } }]);
// README 截图模式需在 app ready 前禁硬件加速（无 GPU/沙箱环境下 GPU 进程会崩）
if (process.env.KEEPSAKE_CAPTURE) app.disableHardwareAcceleration();
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawn } = require('child_process');   // app:applyUpdate 静默安装用，之前漏 import 导致自更新必炸

// GPU 崩溃保护：核显/驱动异常机器上降级为软件渲染（实测 0xC0000005 GPU 进程崩溃）
app.disableHardwareAcceleration();
// 禁 QUIC：Electron33 网络栈与 weixin.qq.com QUIC/HTTP3 协商必现 segfault（2026-11-19 探针实测，
// 禁后短链 301 → finder-preview 公开页加载正常）；全局回退 HTTP/2，下载走 Node http 不受影响
app.commandLine.appendSwitch('disable-quic');

// autotest 数据隔离：测试绝不读写用户真实数据（曾把测试任务/订阅写进用户 %APPDATA%）
if (process.env.FETCHIE_AUTOTEST) {
  app.setPath('userData', path.join(os.tmpdir(), 'keepsake-autotest-' + Date.now()));
}
// E2E 数据隔离：Playwright 驱动真实窗口跑 UI 流程，同样不得触碰用户数据。
// KEEPSAKE_E2E_DIR 可指定固定 profile 目录（跨重启持久化用例需要同一目录；不传则每次全新临时目录）
if (process.env.KEEPSAKE_E2E) {
  app.setPath('userData', process.env.KEEPSAKE_E2E_DIR || path.join(os.tmpdir(), 'keepsake-e2e-' + Date.now()));
}
// README 截图数据隔离：用仓库内演示数据（screenshots/demo-userdata），公开截图不暴露真实订阅
// V4 评审：KEEPSAKE_CAPTURE + KEEPSAKE_E2E_DIR 组合时改用指定 profile 副本（本地对照截图，不公开）
if (process.env.KEEPSAKE_CAPTURE) {
  app.setPath('userData', process.env.KEEPSAKE_E2E_DIR || path.join(__dirname, '..', 'screenshots', 'demo-userdata'));   // app/ 上一层就是工作区根
}

const identify = require('./lib/identify');
const { ClipWatcher, classifyNotifiable, withinDedupe, DEDUPE_WINDOW_MS } = require('./lib/clipwatch');
const { DownloadQueue, configure, setBiliLine, engineState: queueEngine, knownIdsToMark, failedIdsToRecord, unproducedIds, collectOutputs, matchCoverForFile, metaForFile, matchInfoForFile } = require('./lib/queue');
const { EmbedBrowserManager } = require('./lib/embed_browser');   // #32 视频号/小红书受控内嵌浏览器
const strategy = require('./lib/strategy');
const observability = require('./lib/observability');
const { exportGone } = require('./lib/csv');
const autoupdate = require('./lib/autoupdate');
const store = require('./lib/store');
const subs = require('./lib/subs');
const weread = require('./lib/weread');   // M-A5 公众号追更（微信读书接口路线，内部封装不对外宣传）
const mpadmin = require('./lib/mpadmin'); // 公众号历史回溯（公众平台后台路线，用户自有公众号扫码登录）
const xhs = require('./lib/xhs');   // B 落地小红书主页订阅：受控会话隐藏窗口抓清单/解析笔记媒体
const mcp = require('./lib/mcp');   // 功能② MCP 工具治理 + C6 页化审计读取纯函数
const notify = require('./lib/notify');   // 2026-12-04 通知渠道增强：远程推送出口（Server酱/PushPlus/Webhook）
const kuaishou = require('./lib/kuaishou');   // 2026-12-02 平台扩展：快手主页订阅（受控会话隐藏窗抓 visionProfilePhotoList 清单）
const zhihu = require('./lib/zhihu');         // 2026-12-03 图文源扩展：知乎用户订阅（persist:zhihu 隐藏窗真实渲染抓文章/回答清单）
const { browserState, cookieBrowserWarning } = require('./lib/browsercookies');   // 浏览器登录态预警（Windows 文件锁根因见该文件头注释）
const library = require('./lib/library');
const login = require('./lib/login');
const pixivauth = require('./lib/pixivauth');
const settings = require('./lib/settings');
const secure = require('./lib/secure');
const asr = require('./lib/asr');
const { runEngine } = require('./lib/engine_probe');
const ai = require('./lib/ai');
const enginesBoot = require('./lib/engines_boot');
// 首启/更新引擎下载走 net.request+专用 session（2026-12-15 P0/P1 修复）：
// - session.fetch manual 遇 302 抛 "Redirect was cancelled"，GitHub 资产
//   恒 302，首启全灭 → lib/session_fetch 手动重定向合成 3xx，上层逐跳 guard。
// - 带凭据代理原样进 proxyRules 会静默直连 → proxyRules 只放
//   scheme://host:port，凭据走 ClientRequest login 事件；407 触发
//   切直连+日志显形（不再无声失败/直连冒充代理）。
// - setProxy 必须 await 完成才注入 fetch 并放行 boot 下载（旧实现
//   fire-and-forget，首启可能赶在代理生效前直连）。
// - 同一 fetch 注入 engines_boot 与 autoupdate（SUMS/清单经代理到
//   官方、下载复用 dl 分片竞速）；代理连接失败（非 407、响应前）
//   回退 Node 直连再试，sha256/allowlist 闸不变。
const sessionFetch = require('./lib/session_fetch');
let _engineDlProxyWarned = false;
let _engineFetchImpl = null;   // 镜像探活复用同一 session fetch（吃代理/系统代理）
let _engineProxyReady = Promise.resolve();
let _engineProxyChain = Promise.resolve();
function applyEngineDownloadProxy(proxy) {
  const run = async () => {
    const { session, net } = require('electron');
    const ses = session.fromPartition('engine-download');
    const p = String(proxy || '').trim();
    const parsed = sessionFetch.parseProxyForSession(p);
    if (p && parsed.invalid)
      log.warn('boot', '代理格式无法用于引擎下载（示例 http://127.0.0.1:7890），引擎下载回退系统代理');
    await ses.setProxy(parsed.proxyRules
      ? { proxyRules: parsed.proxyRules, proxyBypassRules: '<local>' }
      : { mode: 'system' });
    if (ses.closeAllConnections) await ses.closeAllConnections().catch(() => {});
    if (ses.clearAuthCache) await ses.clearAuthCache().catch(() => {});   // 代理凭据变更后不吃旧缓存
    _engineDlProxyWarned = false;
    let proxyAuthFailed = false;
    const rawFetch = sessionFetch.createSessionFetch({
      netImpl: net,
      session: ses,
      credentials: parsed.credentials,
      guardHop: (u) => netguard.guardHttpsHop(u, { skipDns: true }),
      onProxyFailure: async () => {
        if (!proxyAuthFailed) {
          proxyAuthFailed = true;
          log.warn('boot', '引擎下载代理认证失败（407），已回退直连——请检查设置里的代理账号/密码');
        }
        await ses.setProxy({ mode: 'direct' });
        if (ses.closeAllConnections) await ses.closeAllConnections().catch(() => {});
      },
    });
    const fetchImpl = async (url, init) => {
      try { return await rawFetch(url, init); }
      catch (e) {
        if (!p || proxyAuthFailed || (init && init.signal && init.signal.aborted) || /abort/i.test(String(e && e.message))) throw e;
        if (!_engineDlProxyWarned) { _engineDlProxyWarned = true; log.warn('boot', '引擎下载经代理失败，回退直连重试: ' + String(e && e.message).slice(0, 120)); }
        return fetch(url, init);
      }
    };
    _engineFetchImpl = fetchImpl;
    enginesBoot.setFetchImpl(fetchImpl);
    autoupdate.setFetchImpl(fetchImpl);
    asr.setFetchImpl(fetchImpl);   // 转写模型下载同吃用户/系统代理（2026-12-15 补齐：此前 https.get 直连不吃代理、fake-ip 误杀）
    autoupdate.setDownloadImpl((url, dest, onProgress, opts) => enginesBoot._dl(url, dest, onProgress, opts || {}));
  };
  // 串行化多次 apply（启动+设置变更并发时 setProxy 不互踩）；失败不
  // 阻断启动（保持 Node fetch 旧路），但日志显形不吞。
  _engineProxyChain = _engineProxyChain.then(run, run).catch(e => {
    try { log.warn('boot', '引擎下载代理设置失败，保持直连: ' + String(e && e.message).slice(0, 120)); } catch (e2) {}
  });
  _engineProxyReady = _engineProxyChain;
  return _engineProxyReady;
}
const macUpdate = require('./lib/mac_update');   // 夜审计⑨ Mac bundle staging 替换+真回滚
const { runSpawn } = require('./lib/spawn_timeout');   // 夜审计⑧ spawn 超时+排空
const { createCheckCoalescer } = require('./lib/check_coalesce');   // 夜审计⑤ 检查轮次合并
const { createResolver: createEngineResolver } = require('./lib/engine_paths');   // P1-10 统一 pick 优先级
const updateSign = require('./lib/update_sign');
const log = require('./lib/log');
const source = require('./lib/source');
const urlnorm = require('./lib/urlnorm');   // 功能① D4：订阅主页去重的 URL 归一化
const bridge = require('./lib/bridge');   // 功能① D1：浏览器插件回环 HTTP 桥（默认关）
const srtLib = require('./lib/srt');
const backup = require('./lib/backup');
const { isAppIndexUrl, settingsDto: _settingsDto, cmpVer: _cmpVer, insideDir, isOpenableMediaFile, stripFileExt } = require('./lib/main_helpers');
const { guardAllRemoteSessions } = require('./lib/session_guard');   // P1-1 远程 partition 权限全拒
const netguard = require('./lib/netguard');   // P1-2/P3 媒体直链与封面 SSRF 闸
const procreg = require('./lib/procregistry');   // P2 退出只杀登记 PID
const textindex = require('./lib/textindex');
// 元数据语料回填 S1：这些站点的媒体文件名常含真实标题（B站/YouTube/小红书），无正文时退用文件名建索引。
// twitter/X 不在列——文件名是纯数字推文 ID，无语料价值（其正文走 S2 的 note.md）。
const NAME_CORPUS_SITES = new Set(['bilibili', 'youtube', 'xiaohongshu']);
// 文件名清洗：去扩展名 → 剥平台 ID 尾巴（[BVxxx]/[avid]/(编号)）→ 去末尾分P序号 → 压缩空白。
// 纯数字/ID/过短者返回 ''（表示无语料价值，不建索引）。
function cleanNameCorpus(name) {
  let s = String(name || '').replace(/\.[^.\\/]+$/, '');   // 去扩展名
  s = s.replace(/\s*[\[(【][^\])】]*?(BV[0-9A-Za-z]+|av\d+|[0-9]{6,})[^\])】]*[\])】]\s*$/i, ''); // 尾部 ID 括号
  s = s.replace(/\s*[_=\-–]\s*\d{1,4}$/, '');   // 末尾 _1 / -2 分P
  s = s.replace(/^\s*\d{6,}[_\-]?\d*\s*$/, ''); // 纯数字 ID 文件名（twitter 风格）
  s = s.replace(/\s+/g, ' ').trim();
  if (s.length < 4 || /^\d+$/.test(s)) return '';
  return s;
}
const cbzLib = require('./lib/cbz');   // #37 CBZ 漫画册打包（媒体库一键成册 library:makeCbz 用）
const { TolerantDecoder } = require('./lib/dec');   // #46⑤ 引擎输出 UTF-8 优先、GBK 回退容错解码
const articleLib = require('./lib/article');   // 文章引擎（M-A2/A3）：公众号/知乎/B站专栏等网页文章归档 + 删帖复查
const { atomicWrite, stripBom, degradedFiles, recoverDegraded, recoveryEvents } = require('./lib/jsonfile');   // 迁移包导出防半截文件；stripBom 供 .bak 明文核查（复审 P2）

const CHECK_INTERVAL_MS = 10 * 60 * 1000;   // 每站 10 分钟增量检查
const RULES_INTERVAL_MS = 6 * 3600 * 1000;  // 远程风控规则 6 小时拉一轮
// 默认规则服务端（静态 JSON，随规则变更直接更新线上文件）；FETCHIE_RULES_URL 环境变量可覆盖
const RULES_URL = process.env.FETCHIE_RULES_URL || 'https://guanyafei00.github.io/fetchie-rules/rules.json';
let _rulesVersion = null;   // 最近一次成功应用的远程规则版本（UI 展示用）
// 出厂预置更新源（A4 决策 2026-10-10：维护约定：每次发版同步更新线上 update.json）
// 用户在设置页自己填的 updateUrl 优先于预置值；每次发版流程：签 update.json → 部署到该地址
const UPDATE_URL_PRESET = 'https://guanyafei00.github.io/fetchie-rules/update.json';

// 品牌读音映射（#45 改名 Keepsake）：app 当前未接入 TTS 引擎，但为将来「朗读 / 语音播报」预留正确读法，
// 避免 TTS 把 Keepsake 读成别扭音节（老品牌 DGO 会被逐字母读成「迪-吉-欧」，Keepsake 则自然两音节）。
// 英文自然读音 /ˈkiːpseɪk/ = keep + sake；中文 TTS 直读英文近似「基普塞克」，人耳自然、不逐字母。
// 个别引擎切分异常时可用下方 SSML 显式停顿兜底（实测 edge-tts 对 Keepsake 可直接自然读出，无需强拆）。
const BRAND_TTS = {
  name: 'Keepsake',
  ipa: 'ˈkiːpseɪk',
  syllables: ['keep', 'seɪk'],                    // 自然音节拆分：keep-sake
  zhReadAloud: '基普塞克',                          // 中文 TTS 直读英文的近似音
  edgeTtsSsml: '<speak>keep<break time="120ms"/>sake</speak>',  // edge-tts 兜底：显式停顿防连读
};

async function refreshRemoteRules() {
  try {
    const j = await strategy.fetchRemoteRules(RULES_URL);
    const r = strategy.applyRemoteRules(j.rules || [], { version: j.version, sig: j.sig, issuedAt: j.issuedAt, expiresAt: j.expiresAt, raw: j });
    _rulesVersion = j.version || null;
    console.log('[rules] remote rules applied:', r.applied, '/', r.total, 'version:', j.version || '-');
    return { ok: true, applied: r.applied, total: r.total, version: _rulesVersion };
  } catch (e) {
    console.log('[rules] remote fetch fail (沿用上次/内置策略):', e.message);
    return { ok: false, reason: e.message, version: _rulesVersion };
  }
}

function exe(n) { return process.platform === 'win32' ? n + '.exe' : n; }   // 平台化引擎文件名

// P1-10 引擎目录双轨（win/mac 一致）：
// - binDir() = 随包目录（安装目录 resources/bin，可能只读如 Program Files），只作回退
// - enginesDirPath() = userData/engines（可写）：首启下载/自更新/手动导入全落这里，升级不丢
// 解析统一走 enginePick（engines 优先、随包回退，见 lib/engine_paths），禁止再直拼 binDir spawn
function binDir() {
  const dev = path.join(__dirname, 'resources', 'bin');
  if (fs.existsSync(dev)) return dev;
  return path.join(process.resourcesPath, 'bin');
}
function enginesDirPath() { return path.join(app.getPath('userData'), 'engines'); }
const _engineResolver = createEngineResolver();
function enginePick(name) { return _engineResolver.pick(exe(name)); }

let win = null;
// 3.1 IPC sender 纵深防御：只接受主窗口主 frame
const _ipcHandle = ipcMain.handle.bind(ipcMain);
ipcMain.handle = (channel, fn) => _ipcHandle(channel, (e, ...args) => {
  if (!win || win.isDestroyed() || e.sender !== win.webContents || (e.senderFrame && e.senderFrame !== win.webContents.mainFrame) || (e.senderFrame && e.senderFrame.url && !isAppIndexUrl(e.senderFrame.url, require('path').join(__dirname, 'index.html')))) return { ok: false, reason: 'IPC sender rejected' };
  return fn(e, ...args);
});
function settingsDto() { return settings.publicGet ? settings.publicGet() : _settingsDto(settings.get()); }
let queue = null;
let booted = false;   // #39：whenReady 初始化完成后置 true——before-quit 只在真实运行过的实例写干净退出标记（重复启动实例拿不到锁提前退出，booted=false 不写，防误报异常退出）
let embed = null;   // #32 受控内嵌浏览器管理器（whenReady 里创建，before-quit 关窗）
let credClean = null;   // R1.4b 凭据收编+清理（whenReady 注入，before-quit 调：密文为唯一持久态，临时明文退出即删）
let tray = null;
let _updateReady = null;   // {version,current} 已发现新版待用户确认安装（不预下载：安装须队列空闲+用户确认，见 app:applyUpdate 闸）
let _refreshTray = null;   // createTray 注入：队列/更新状态变化时重建菜单+tooltip
let quitting = false;   // 托盘模式：关窗≠退出，仅托盘菜单「退出」置位
let minimizeNotices = 0;   // 关窗到托盘的提示只弹前 2 次

function trayIcon() {
  const dev = path.join(__dirname, 'resources', 'tray.png');
  return fs.existsSync(dev) ? dev : path.join(process.resourcesPath, 'tray.png');
}

function appIconPath() {
  const dev = path.join(__dirname, 'resources', 'app.ico');
  return fs.existsSync(dev) ? dev : path.join(process.resourcesPath, 'app.ico');
}

function createTray() {
  if (tray) return;
  try {
    tray = new Tray(trayIcon());
    const trayStatus = () => {
      let run = 0, wait = 0, fail = 0;
      try { for (const t of (queue ? queue.snapshot() : [])) { if (t.status === 'downloading') run++; else if (t.status === 'queued' || t.status === 'held') wait++; else if (t.status === 'error') fail++; } } catch (e) {}
      const base = run ? `正在下载 ${run} 个${wait ? ' · 排队 ' + wait + ' 个' : ''}` : wait ? `排队 ${wait} 个任务` : '管道空闲';
      return base + (fail ? ` · 失败 ${fail} 个` : '') + (queue && queue.stopNew ? ' · 已暂停接新' : '');
    };
    const buildTrayMenu = () => Menu.buildFromTemplate([
      { label: 'Keepsake · ' + trayStatus(), enabled: false },
      ...(_updateReady ? [{ label: `新版本 ${_updateReady.version} 已就绪，点此安装`, click: () => { if (win && !win.isDestroyed()) { win.show(); win.focus(); win.webContents.send('tray:gotoUpdate'); } } }] : []),
      { type: 'separator' },
      { label: '全部同步', click: () => { if (win && !win.isDestroyed()) { win.show(); win.focus(); win.webContents.send('tray:checkAll'); } } },
      { label: (queue && queue.stopNew) ? '继续接新任务' : '暂停接新任务', sublabel: '已开始的跑完', click: () => { if (queue) queue.setGracefulStop(!queue.stopNew); _refreshTray(); } },
      { type: 'separator' },
      { label: '打开主界面', click: () => { if (win) { win.show(); win.focus(); } } },
      { label: '退出 Keepsake', sublabel: '停止后台追更', click: () => { quitting = true; app.quit(); } }
    ]);
    _refreshTray = () => { if (!tray) return; try { tray.setToolTip('Keepsake · ' + trayStatus() + (_updateReady ? ` · 新版本 ${_updateReady.version} 已就绪` : '') + ' · 只存这台电脑'); tray.setContextMenu(buildTrayMenu()); } catch (e) {} };
    _refreshTray();
    tray.on('double-click', () => { if (win) { win.show(); win.focus(); } });
  } catch (e) {
    console.error('[tray] create fail (主窗口不受影响):', e.message);
    tray = null;
  }
}

// #24 轻量托盘通知（不打断式）：仅当窗口隐藏/最小化（后台运行）时弹系统通知；前台时静默（UI 已实时展示），避免重复打扰
function notifyTray(title, body) {
  if (!win || win.isDestroyed()) return;
  if (win.isVisible() && !win.isMinimized()) return;   // 前台使用中：UI 已展示，不重复弹
  if (!Notification.isSupported()) return;
  const n = new Notification({ title, body, silent: false });
  n.on('click', () => { if (win && !win.isDestroyed()) { win.show(); win.focus(); } });
  n.show();
}
// 远程推送统一入口：本地通知（notifyTray/Notification）照旧，额外按 settings.notifyRemote 分发到手机渠道
// （Server酱/PushPlus=微信服务号、webhook=POST JSON 通用；事件级开关+60s 节流在 lib/notify.js）
const pushEvent = (event, title, body) => notify.pushEvent(event, title, body, { settings, secure, log });

function createWindow() {
  const capture = !!process.env.KEEPSAKE_CAPTURE && !process.env.KEEPSAKE_E2E_DIR;   // 带 E2E_DIR 的评审截图不跑 README 自动流程
  win = new BrowserWindow({
    width: 1180, height: 800,
    minWidth: 940, minHeight: 640,   // 防止缩到极小破版
    icon: appIconPath(),
    // UI v4（2026-11-27 交接包规格 §2.1）：Win 自绘标题栏（隐藏原生栏，渲染层拖拽区+三钮）
    ...(process.platform === 'win32' ? { titleBarStyle: 'hidden' } : {}),
    // 安全加固（#17）：禁用 Node 集成 + 开启上下文隔离 + 启用渲染进程沙箱。
    // sandbox 下 preload 仅能经 require('electron') 拿 contextBridge/ipcRenderer——本 preload 正是此模式，不破坏渲染。
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      nodeIntegration: false,
      contextIsolation: true,
      sandbox: true
    }
  });
  win.loadFile('index.html');
  // UI v4：Win11 优先 Mica（侧栏/标题栏半透明色自动透出材质）；取不到时回退现有毛玻璃色，不报错
  if (process.platform === 'win32') {
    try {
      const rel = require('os').release().split('.').map(Number);
      if ((rel[0] > 10 || (rel[0] === 10 && (rel[2] || 0) >= 22000)) && typeof win.setBackgroundMaterial === 'function') {
        win.setBackgroundMaterial('mica');
      }
    } catch (e) { /* Mica 不可用：回退现有毛玻璃色 */ }
  }
  // README 截图模式：KEEPSAKE_CAPTURE=1 用演示数据自动切页截 3 张图后退出（数据隔离见文件头部）
  // capturePage 在 in-process-gpu 下会挂死 → 兜底走 desktopCapturer 屏幕捕获（OS 层，不依赖 Chromium 合成器）
  if (capture) {
    const { desktopCapturer, screen } = require('electron');
    const withTimeout = (p, ms, tag) => Promise.race([
      p,
      new Promise((_res, rej) => setTimeout(() => rej(new Error(tag + ' 超时' + ms + 'ms')), ms))
    ]);
    // 屏幕捕获 + 裁出窗口客户区（乘 scaleFactor 适配 DPI）
    async function captureShot() {
      win.show(); win.focus();
      const d = screen.getDisplayMatching(win.getBounds());
      const sf = d.scaleFactor || 1;
      const sources = await withTimeout(desktopCapturer.getSources({
        types: ['screen'],
        thumbnailSize: { width: Math.round(d.size.width * sf), height: Math.round(d.size.height * sf) }
      }), 10000, 'getSources');
      if (!sources.length) throw new Error('desktopCapturer 无屏幕源');
      const b = win.getContentBounds();
      const img = sources[0].thumbnail.crop({
        x: Math.round((b.x - d.bounds.x) * sf),
        y: Math.round((b.y - d.bounds.y) * sf),
        width: Math.round(b.width * sf),
        height: Math.round(b.height * sf)
      });
      if (img.isEmpty()) throw new Error('截到空帧');
      return img;
    }
    win.webContents.on('render-process-gone', (_e, d) => console.error('[capture] render-gone', JSON.stringify(d)));
    win.webContents.on('did-fail-load', (_e, code, desc) => console.error('[capture] did-fail-load', code, desc));
    win.webContents.once('did-finish-load', () => {
      console.log('[capture] did-finish-load 进入截图流程');
      const fsx = require('fs');
      // 截图输出：开发模式写仓库 screenshots/；打包后 __dirname 在安装目录里（应只读），
      // 改写 userData，不再污染安装目录（v0.2.15 前的安装目录 screenshots 残留即此来源）
      const outDir = app.isPackaged
        ? path.join(app.getPath('userData'), 'capture-screenshots')
        : path.join(__dirname, '..', 'screenshots');
      fsx.mkdirSync(outDir, { recursive: true });
      const withTimeout = (p, ms, tag) => Promise.race([
        p,
        new Promise((_res, rej) => setTimeout(() => rej(new Error(tag + ' 超时' + ms + 'ms')), ms))
      ]);
      // 2026-12-08：v0.3.10 五工作区改版后 README 截图跟版——巡检 / 订阅 / 任务 / 档案 各一张
      // 每条表达式末尾等「侧栏高亮 + 目标页 on」就绪再双 rAF（确保合成器真的重绘了新视图，防 capturePage 拿到旧帧）
      // 档案图：手动添加视图开网格，下钻文件数最多的归档组（图片组有真实封面；视频组老数据无抽帧快照降级图标卡）
      const shots = [
        ['keepsake-guard.png', `go('guard');new Promise(r=>{let n=0;const t=setInterval(()=>{n++;const ok=document.querySelector('.side-item[data-view="guard"]')?.classList.contains('on')&&document.getElementById('page-dash')?.classList.contains('on');if(ok||n>30){clearInterval(t);setTimeout(r,150)}},100)})`],
        ['keepsake-subs.png', `go('subs');new Promise(r=>{let n=0;const t=setInterval(()=>{n++;const ok=document.querySelector('.side-item[data-view="subs"]')?.classList.contains('on')&&document.getElementById('page-lib')?.classList.contains('on');if(ok||n>30){clearInterval(t);setTimeout(r,150)}},100)})`],
        ['keepsake-tasks.png', `switchPage('tasks');new Promise(r=>{let n=0;const t=setInterval(()=>{n++;const ok=document.getElementById('page-tasks')?.classList.contains('on');if(ok||n>30){clearInterval(t);setTimeout(r,150)}},100)})`],
        // libData 是顶层 let（不挂 window）：用 typeof 探测；轮询等待归档组就绪再下钻
        ['keepsake-library.png', `switchPage('lib');libViewGo('manual');try{if(!libGrid)toggleLibGrid()}catch(e){};new Promise(r=>{let n=0;const t=setInterval(()=>{n++;let gs=[];try{gs=(typeof libData!=='undefined'&&libData.groups)||[]}catch(e){}if(gs.length||n>20){clearInterval(t);const g=gs.slice().sort((a,b)=>(b.fileCount||0)-(a.fileCount||0))[0];if(g){try{enterLibGroup(g.key)}catch(e){}}setTimeout(r,150)}},200)})`],
      ];
      (async () => {
        try {
          await new Promise(r2 => setTimeout(r2, 2500));   // 等首屏数据渲染
          for (const [file, jsExpr] of shots) {
            win.show(); win.focus();   // 后台/被遮挡窗口 rAF 与合成会节流，拍摄前拉到前台防旧帧
            console.log('[capture] 切页 →', jsExpr);
            await withTimeout(win.webContents.executeJavaScript(jsExpr), 10000, 'capture 切页');
            await new Promise(r2 => setTimeout(r2, 1800));   // 等该页数据加载
            try {
              const st = await win.webContents.executeJavaScript("(document.querySelector('.page.on')||{}).id+' / '+(document.querySelector('.side-item.on span')||{}).textContent");
              console.log('[capture] 页面状态 →', st);
            } catch (e2) {}
            let img = null;
            try {
              try { win.webContents.invalidate(); } catch (e3) {}
              img = await withTimeout(win.webContents.capturePage(), 6000, 'capturePage');
            } catch (ce) {
              console.warn('[capture] capturePage 失败（预期内），改走屏幕捕获:', ce.message);
              img = await captureShot();
            }
            if (!img || img.isEmpty()) throw new Error(page + ' 无可用帧');
            fsx.writeFileSync(path.join(outDir, file), img.toPNG());
            console.log('[capture] OK', file, fsx.statSync(path.join(outDir, file)).size, 'bytes');
          }
          console.log('[capture] ALL-DONE');
        } catch (e) { console.error('[capture] FAIL:', e.message); }
        app.quit();
      })();
    });
    // 看门狗：90 秒无论如何退出，绝不挂死
    setTimeout(() => { console.error('[capture] watchdog 90s 强制退出'); app.exit(1); }, 90000);
  }
  // 导航锁（渲染层失守也不许导航去外站——preload 不在外部页面重新注入，IPC 暴露面收住
  const _appIndex = require('path').join(__dirname, 'index.html');
  win.webContents.on('will-navigate', (e, url) => { if (!isAppIndexUrl(url, _appIndex)) e.preventDefault(); });
  try { win.webContents.on('will-frame-navigate', (e) => { if (!isAppIndexUrl(e.url, _appIndex)) e.preventDefault(); }); } catch(e) {}
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // 复审第三批 P3：全拒误伤复制（navigator.clipboard.writeText 的
  // clipboard-sanitized-write 被拒，复制源链接/MCP 配置静默失败）——
  // 只放行剪贴板写，读与其余权限维持全拒（同 session_guard 口径）。
  // P3：主窗剪贴板写只许 app 自身 file:// origin（渲染层被导航/注入时外部 origin 不得覆写剪贴板）
  const _clipWriteOk = (perm, url) => perm === 'clipboard-sanitized-write' && /^file:\/\//i.test(String(url || ''));
  try { win.webContents.session.setPermissionRequestHandler((_wc,perm,cb,details)=>cb(_clipWriteOk(perm, details && details.requestingUrl))); } catch(e) {}
  try { win.webContents.session.setPermissionCheckHandler((_wc,perm,origin,details)=>_clipWriteOk(perm, (details && details.requestingUrl) || origin)); } catch(e) {}
  win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));
  // 右键菜单（Electron 默认无）：输入框/可编辑区提供 剪切/复制/粘贴/全选（用户反馈：粘贴栏不支持右键粘贴）
  win.webContents.on('context-menu', (e, params) => {
    if (!params.isEditable) return;
    e.preventDefault();
    Menu.buildFromTemplate([
      { role: 'undo', label: '撤销' },
      { role: 'redo', label: '重做' },
      { type: 'separator' },
      { role: 'cut', label: '剪切' },
      { role: 'copy', label: '复制' },
      { role: 'paste', label: '粘贴' },
      { type: 'separator' },
      { role: 'selectAll', label: '全选' }
    ]).popup({ window: win });
  });
  // 托盘常驻：点关闭 = 弹窗问「最小化到托盘」还是「直接退出」（勾选记住后不再问）
  win.on('close', async e => {
    if (quitting) return;
    if (!tray) { quitting = true; app.quit(); return; }   // 托盘创建失败降级：关窗即退出，防「不可见又退不出」
    const act = settings.get().closeAction;   // 'minimize' | 'exit' | 未设置
    if (act === 'exit') { quitting = true; return; }   // 已记住「直接退出」也必须置位 quitting，否则关窗后 window-all-closed 不触发 app.quit，应用变成无窗口僵尸
    e.preventDefault();
    if (act === 'minimize') { win.hide(); return; }   // 已记住「最小化」：直接隐藏
    const { response, checkboxChecked } = await dialog.showMessageBox(win, {
      type: 'question',
      title: '关闭 Keepsake',
      message: '要最小化到托盘还是直接退出？',
      detail: '最小化到托盘：订阅检查与下载继续在后台运行；直接退出：结束所有任务。',
      buttons: ['最小化到托盘', '直接退出'],
      defaultId: 0, cancelId: 0,
      checkboxLabel: '记住我的选择，不再询问',
      checkboxChecked: false,
      noLink: true
    });
    if (response === 0) {
      win.hide();
      if (checkboxChecked) { settings.set({ closeAction: 'minimize' }); }
      if (Notification.isSupported() && minimizeNotices++ < 2) {
        const n = new Notification({ title: 'Keepsake 已最小化到托盘', body: '订阅检查与下载仍在后台运行，右键托盘图标可退出', silent: true });
        n.show();
      }
    } else {
      if (checkboxChecked) settings.set({ closeAction: 'exit' });
      quitting = true;
      app.quit();
    }
  });
  return win;
}

// 单实例锁：托盘常驻后双击图标容易重复启动
// CAPTURE 截图模式跳过：截图实例用的是隔离 userData，与用户常驻实例本不互斥；
// 而 ProcessSingleton 的锁在 JS setPath 之前就按默认 userData 建（实测），常驻实例活着时
// 截图实例会被误判重复启动 → requestSingleInstanceLock() 返回 false → 静默退出，截图必失败
const gotLock = process.env.KEEPSAKE_CAPTURE || app.requestSingleInstanceLock();
if (!gotLock) { app.quit(); } else {
app.on('second-instance', () => { if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); win.webContents.send('toast:event', { msg: 'Keepsake 已在运行，已为你唤出主窗口（不会重复启动）' }); } });   // 窗口可能已销毁，isDestroyed 守卫防 TypeError

app.whenReady().then(() => {
  const userData = app.getPath('userData');
  // 启动卡顿修复（2026-12-15）：非首屏必需的后台活（镜像探活/远程规则/
  // 引擎引导探活与下载/存量补封面）统一延后到主窗口 did-finish-load 之后
  // 再按各自延迟启动——旧实现与窗口创建/首屏渲染同抢 CPU 与网络（引擎
  // 引导在 createWindow 之前就 spawn 五引擎探活），新打开卡顿十多秒。
  // 首屏必需（配置加载/IPC 注册/队列恢复）仍同步就绪，不延后。
  const _bootDeferred = [];
  const deferBoot = (fn, delayMs) => { _bootDeferred.push([fn, delayMs || 0]); };
  const flushBootDeferred = () => {
    for (const [fn, delayMs] of _bootDeferred.splice(0)) {
      setTimeout(() => { try { fn(); } catch (e) { log.warn('boot', '延后启动任务失败: ' + String(e && e.message).slice(0, 100)); } }, delayMs);
    }
  };
  // P1-1：全部远程 partition（受控窗/登录窗/隐藏抓取窗）先上权限拒绝闸，再建任何窗口；
  // 各窗口创建点另有 denySessionPermissions 双保险（新 partition 漏登记时仍有闸）
  try { guardAllRemoteSessions(require('electron').session); } catch (e) {}
  pixivauth.installPixivProtocol();   // pixiv:// 内部协议 handler（注册privileged见文件顶部注释）

  // 改名迁移 v2：DGO → Keepsake（2026-10-20 品牌改名）。除配置文件外连 asr-models/engines
  // （同盘 rename 瞬间完成，引擎免重新下载）与 Local Storage（下载选项偏好）一并迁移
  try {
    migrateLegacyDir('DGO', path.join(userData, '.keepsake-migrate-done'),
      ['settings.json', 'cookies.txt', 'tasks.json', 'subs.json', 'site-state.json', 'remote-rules.json', 'pixiv-auth.json'],
      ['asr-models', 'engines', 'Local Storage']);
  } catch (e) { console.log('[migrate] 迁移失败(不影响启动):', e.message); }

  // 改名迁移：Fetchie → Keepsake（2026-10-20 品牌改名前的历史数据一次性搬入）
  // 逐文件断点续迁 + 全成功后写标记 + 旧目录改名封存（内含明文 cookies.txt，凭证不散落）
  try {
    migrateLegacyDir('Fetchie', path.join(userData, '.fetchie-migrate-done'),
      ['settings.json', 'cookies.txt', 'tasks.json', 'subs.json', 'site-state.json', 'remote-rules.json'], ['asr-models']);
  } catch (e) { console.log('[migrate] 迁移失败(不影响启动):', e.message); }

  // 默认下载目录：系统「视频」文件夹下的 Keepsake（藏 AppData 用户找不到文件）。
  // 已有 settings.json 的老用户不受影响（其 outDir 优先）。
  let videosDir = null;
  try { videosDir = app.getPath('videos'); } catch (e) {}
  settings.configure({ file: path.join(userData, 'settings.json'), defaultOutDir: path.join(videosDir || userData, 'Keepsake') });
  log.init(path.join(userData, 'logs'));   // 关键事件落盘 userData/logs/，保留 7 天
  // R1.4 启动迁移：历史明文 aiKey 一次性加密回写（safeStorage=Windows DPAPI，机器+用户绑定）
  secure.migrateSecret(
    () => settings.get().aiKey,
    (enc) => settings.set({ aiKey: enc })
  );
  try {   // .bak 只在确认含明文密钥时删，不每启动无条件删（保留正常备份恢复价值）
    const _bak = path.join(userData, 'settings.json.bak');
    const _bj = JSON.parse(stripBom(fs.readFileSync(_bak, 'utf-8')));   // 复审 P2：BOM .bak 也要能查出明文密钥
    const _plainKey = _bj.aiKey && !String(_bj.aiKey).startsWith('enc:v1:');
    const _plainProxy = _bj.proxy && !String(_bj.proxy).startsWith('enc:v1:') && /:\/\/[^/@]+:[^/@]+@/.test(String(_bj.proxy));
    const _nr = _bj.notifyRemote || {};
    const _plainNotify = [_nr.token, _nr.webhookUrl].some(v => v && !String(v).startsWith('enc:v1:'));
    if (_plainKey || _plainProxy || _plainNotify) fs.unlinkSync(_bak);
  } catch (e) {}
  for (const e of settings.secretErrors()) log.warn('boot', e.field + ': ' + e.reason);
  const sc = settings.get();
  let _aiKey = ''; try { _aiKey = secure.decryptSecret(sc.aiKey); } catch (e) { console.warn('[boot] aiKey 解密失败，按空 Key 启动:', e.message); }
  ai.configure({ url: sc.aiUrl, key: _aiKey, model: sc.aiModel });   // BYOK：OpenAI 兼容接口
  const outDir = settings.get().outDir;   // 下载目录：settings.json 可覆盖默认 userData/downloads
  fs.mkdirSync(outDir, { recursive: true });

  // cookie 文件（R1.4b 凭据加密）：明文不再落 userData 根——密文为唯一持久态（cookies.enc，DPAPI），
  // 引擎读的 cookies.txt 在运行时临时区 work/auth/，退出即删；明文老数据启动时一次性加密迁移。
  // configure 传临时区固定路径——登录成功后文件出现，下游引擎自动带上（existsSync 动态判断）。
  const cred = require('./lib/credfile');
  const _credReport = cred.migrateAndEnsure(userData);
  if (_credReport.migrated.length) log.info('subs', `凭据加密迁移完成：${_credReport.migrated.join(', ')}`);
  if (_credReport.degraded) log.warn('subs', 'safeStorage 不可用，凭据仅明文保留（检查系统 keyring）');
  if (_credReport.errors && _credReport.errors.length) log.warn('subs', '凭据收编错误：' + _credReport.errors.join('; '));
  try { cred.scrubMigratedBak(path.dirname(userData)); } catch(e) {}
  credClean = () => cred.collectAndClean(userData);
  const cookiePath = cred.tempCookies(userData);
  const legacyCookie = path.join(__dirname, 'resources', 'cookies.txt');
  if (!fs.existsSync(cred.tempCookies(userData)) && !fs.existsSync(path.join(userData, 'cookies.enc')) && fs.existsSync(legacyCookie)) {
    try { const _lt=fs.readFileSync(legacyCookie,'utf-8'); const _cur=fs.existsSync(cred.tempCookies(userData))?fs.readFileSync(cred.tempCookies(userData),'utf-8'):''; fs.writeFileSync(cred.tempCookies(userData), cred.mergeNetscape ? cred.mergeNetscape(_cur,_lt) : _lt); cred.collect(userData); } catch (e) {}
  }

  const enginesDir = enginesDirPath();   // 可写引擎目录：首启下载/自更新/手动导入落这里，spawn 优先取新版
  _engineResolver.configure({ enginesDir, bundledDir: binDir() });
  // P1-10 升级迁移：旧版 win 引擎存量在安装目录（首启下载+旧随包），五件套搬进 engines 防升级清掉/免重下
  try {
    const moved = enginesBoot.migrateBundledEngines({ fromDir: binDir(), toDir: enginesDir });
    if (moved.length) log.info('boot', '引擎迁移到 userData/engines: ' + moved.join(', '));
  } catch (e) {}
  configure({ binDir: binDir(), enginesDir, cookiePath, outDir, userDataDir: userData, proxy: settings.get().proxy, minFreeMB: settings.get().minFreeMB, maxConcurrent: settings.get().maxConcurrent, rateLimitMB: settings.get().rateLimitMB });
  identify.setBinDir(binDir(), enginesDir);
  identify.setCookiePath(cookiePath);   // 登录后识别探针也带 cookie（原先断链，登录对识别无效）
  identify.setProxy(settings.get().proxy);
  _engineProxyReady = applyEngineDownloadProxy(settings.get().proxy);   // 首启引擎下载吃代理/系统代理（boot 下载前 await）
  // 镜像可用性自动检测（2026-12-15 三通道统一）：启动后后台并行探
  // 直连+全部国内镜像，结果进统一健康注册表，下载候选自动按可用性/
  // 延迟排序、死源降序；不阻塞首启下载（竞速本身也会自动切换）。
  const _probeMirrorsBg = () => {
    _engineProxyReady.catch(() => {}).then(() =>
      require('./lib/download_source').probeMirrors(_engineFetchImpl))
      .then(st => log.info('boot', '下载源检测: ' + st.sources.map(x => x.name + (x.dead ? ' 不可用' : (x.latencyMs != null ? ' ' + x.latencyMs + 'ms' : ''))).join(' / ')))
      .catch(e => log.warn('boot', '下载源检测失败（不影响下载，竞速自动切换）: ' + String(e && e.message).slice(0, 80)));
  };
  deferBoot(_probeMirrorsBg, 0);   // 首屏加载后探活（下载竞速不依赖探活结果，见上注）
  setInterval(_probeMirrorsBg, 6 * 3600 * 1000);
  strategy.configure({ stateFile: path.join(userData, 'site-state.json') });
  deferBoot(() => refreshRemoteRules(), 1000);   // 远程规则延后 1s：首屏先用内置/上次策略
  setInterval(refreshRemoteRules, RULES_INTERVAL_MS);
  autoupdate.configure({ binDir: enginesDir, fallbackBinDir: binDir() });   // 更新写 userData/engines（可写），本地版本探测回退随包目录
  // S1 第二增量：存储驱动统一开关——默认 SQLite（WAL 行级写），node:sqlite 不可用/打开失败各模块
  // 自动回落 JSON；env KEEPSAKE_STORE_DRIVER=json 可强制 JSON（回滚/对比用）。JSON 文件保留为回滚快照。
  const STORE_DRIVER = process.env.KEEPSAKE_STORE_DRIVER === 'json' ? 'json' : 'sqlite';
  store.configure({ userData, driver: STORE_DRIVER });
  subs.configure({ binDir: binDir(), enginesDir, cookiePath, file: path.join(userData, 'subs.json'), driver: STORE_DRIVER });
  subs.setXhsFetcher(sub => xhs.fetchPosted(sub.uid));   // B 落地：小红书主页订阅清单抓取（受控会话隐藏窗口）
  subs.setKsFetcher(sub => kuaishou.fetchProfile(sub.uid));   // 快手主页订阅清单抓取（persist:kuaishou 隐藏窗，与受控浏览器共享登录态）
  subs.setZhihuFetcher(sub => zhihu.fetchProfile(sub.uid));   // 知乎用户订阅清单抓取（persist:zhihu 隐藏窗真实渲染，与受控浏览器共享登录态）
  // 浏览器登录态与 CBZ 开关：settings.json 单一来源，引擎参数层即时生效
  const { setCookieBrowser, setAutoCbz, setMediaLibMode, setDanmaku } = require('./lib/queue');
  setCookieBrowser(settings.get().cookieBrowser);
  setAutoCbz(settings.get().autoCbz);
  setMediaLibMode(settings.get().mediaLibMode);
  setDanmaku(settings.get().biliDanmaku);
  subs.setCookieBrowser(settings.get().cookieBrowser);
  setBiliLine(settings.get().biliLine);
  subs.setBiliLine(settings.get().biliLine);
  weread.configure({ userData });   // M-A5：weread-state.json（昵称/续期时间/失效标记）落在 userData
  mpadmin.configure({ userData });  // mpadmin-state.json（昵称/失效/频控/日配额计数）落在 userData，token 只驻内存
  subs.setWereadFetcher(weread.fetchForSub);   // 注入式依赖：subs 不硬依赖 weread（保持离线可测）
  // ★★#5+#40 剪贴板监听：复制到链接时自动填入任务输入框。安全边界（机制借鉴 RipMe，clean-room）：
  // 只读文本 + 只填输入框，绝不自动入队——入队必须用户点「加入队列」确认。
  // #40 升级：① 引擎白名单过滤（direct/yt-dlp/gallery-dl/article 才提示，feed/invalid/unknown 不打扰）；
  // ② 同一链接 24h 只提示一次（内存 Map 去重 + 超量清理）；③ app 自己写入剪贴板的 URL 不提示；
  // ④ 活跃门控：仅当窗口获得焦点或最小化/隐藏到托盘时检测（非活跃期只更新基线）；轮询 1s
  let clipWatcher = null;
  const _clipSeen = new Map();    // url(小写归一) → 最近提示时间（24h 去重窗口；小写归一防同链接大小写变体绕过去重）
  const _selfCopied = new Set();  // app 自己复制进剪贴板的 URL（小写归一，60s TTL 内不提示，防自我回响）
  function markSelfCopiedUrl(url) {
    if (!url) return;
    const k = String(url).toLowerCase();
    _selfCopied.add(k);
    setTimeout(() => _selfCopied.delete(k), 60 * 1000);
  }
  function applyClipboardWatch(on) {
    if (on && !clipWatcher) {
      clipWatcher = new ClipWatcher(
        () => {   // C4 第一闸（2026-12-01）：不聚焦就不读——真正的「不读」必须在这一层，
          // 门控回调在读之后拦不住隐私。后台/最小化/托盘期间返回 null（哨兵），
          // 剪贴板内容（含密码等敏感文本）完全不进进程内存；回前台后下一轮才读，
          // 内容若为新则提示一次（24h 去重兑底）。
          try {
            if (!win || win.isDestroyed() || !win.isFocused()) return null;
            return clipboard.readText();
          } catch (e) { return ''; }   // 剪贴板被占等异常静默跳过
        },
        url => {
          try {
            const key = String(url).toLowerCase();
            if (_selfCopied.has(key)) return;                       // app 自己复制的不提示
            const now = Date.now();
            if (withinDedupe(_clipSeen.get(key), now)) return;      // 24h 内提示过的不重复
            const c = identify.classify(url);
            if (!classifyNotifiable(c.engine)) return;              // 非内容链接（feed/invalid/unknown）不提示
            _clipSeen.set(key, now);
            for (const [k, t] of _clipSeen) {                       // 防无限膨胀：每次插入顺带清窗口外旧记录
              if (now - t >= DEDUPE_WINDOW_MS) _clipSeen.delete(k);
            }
            log.info('clipboard', '剪贴板检测到链接: ' + (log.redactUrl ? log.redactUrl(url) : '[url]') + '（engine: ' + c.engine + '）');
            if (win && !win.isDestroyed()) win.webContents.send('clipboard:url', { url, engine: c.engine });
          } catch (e) {}
        },
        () => {   // C4 第二闸（与上闸同口径，双保险）：仅聚焦才检测。watcher 在读后调本回调，
          // 防御 getText 注入方（如测试）不受焦点的实现差异影响
          try {
            if (!win || win.isDestroyed()) return false;
            return win.isFocused();
          } catch (e) { return false; }
        }
      );
      clipWatcher.start(1000);
    } else if (!on && clipWatcher) { clipWatcher.stop(); clipWatcher = null; }
  }
  applyClipboardWatch(!!settings.get().clipboardWatch);
  library.configure({ outDir, sourceGet: p => source.get(p), cacheFile: path.join(userData, 'library-cache.db'), driver: STORE_DRIVER });   // S2 增量扫描：目录签名缓存持久化
  textindex.configure({ file: path.join(userData, 'text-index.json'), driver: STORE_DRIVER });   // #70③：文稿全文检索索引（S1 第一增量已双驱动，此处切默认）
  source.configure({ file: path.join(userData, 'source-index.json'), manifestFile: path.join(userData, 'archive-manifest.json'), outDir, driver: STORE_DRIVER });
  try { weread.onSaveError(e => log.warn('weread', '状态保存失败: ' + e.message)); mpadmin.onSaveError(e => log.warn('mpadmin', '状态保存失败: ' + e.message)); textindex.onSaveError(e => log.warn('textindex', '索引保存失败: ' + e.message)); } catch(e) {}
  try { source.onSaveError(r => log.warn('source', '保存失败: ' + (r.reason || ''))); subs.onSaveError(r => { log.warn('subs', '保存失败: ' + (r.reason || '')); toastMsg('订阅保存失败：' + (r.reason || '')); }); strategy.onSaveError(r => log.warn('strategy', '保存失败: ' + (r.reason || ''))); } catch(e) {}   // 来源索引+归档清单（A2）持久化（此前从未接线：重启清零导致手动下载判定全丢、订阅角标消失）
  asr.configure({
    binDir: binDir(), enginesDir, modelsDir: path.join(userData, 'asr-models'),
    onPersist: patch => settings.set(patch)   // 默认模型持久化到 settings.json
  });
  asr.restoreActive(settings.get().asrModel);   // 恢复上次选的默认模型
  if (settings.get().asrMirror) asr.setMirror(settings.get().asrMirror);   // 恢复持久化的模型下载源
  require('./lib/download_source').setMode(settings.get().downloadSource);   // 恢复引擎/更新下载源选择

  // 转写串行队列：同一时间只跑一个 whisper，避免 CPU 打爆；状态经 asr:queue 事件暴露，可暂停/取消待转项
  const _asrDownloading = new Set();
  const _asrCanceling = new Set();   // cancelDownload 关闭旧 stream / 清理 .part 时禁止同 id 重新启动下载
  const asrQueue = asr.createTranscribeQueue(async (item, setProgress) => {
    const mediaPath = item.mediaPath, source = item.source;
    // 字幕优先：自动转写（订阅/全局兜底/批量）已有同名 .srt 直接跳过；手动点转写 force 重转
    if (asr.shouldSkipAutoTranscribe(mediaPath, { force: source === 'manual' })) {
      const foundSub = asr.findSubtitle(mediaPath);
      const r = { skipped: true, srt: foundSub ? foundSub.path : asr.subtitlePath(mediaPath), txt: null };
      if (win && !win.isDestroyed()) win.webContents.send('asr:done', { filePath: mediaPath, ...r });
      if (settings.get().autoSummary) {
        const aiMd = stripFileExt(mediaPath) + '.ai.md';
        if (aiTextSource(mediaPath) && !fs.existsSync(aiMd)) enqueueSummary(mediaPath);
      }
      return r;
    }
    try {
      const r = await asr.transcribe(mediaPath, {
        onProgress: pct => { setProgress(pct, null); if (win && !win.isDestroyed()) win.webContents.send('asr:progress', { filePath: mediaPath, pct, source }); },
        onPhase: phase => { setProgress(null, phase); if (win && !win.isDestroyed()) win.webContents.send('asr:phase', { filePath: mediaPath, phase, source }); }
      });
      if (win && !win.isDestroyed()) win.webContents.send('asr:done', { filePath: mediaPath, ...r });
      if (win && !win.isDestroyed()) win.webContents.send('library:changed');
      // 自动摘要链尾：转写产出 .txt 后视频终于有文本源，autoSummary 开着就自动接上
      if (settings.get().autoSummary) {
        const aiMd = stripFileExt(mediaPath) + '.ai.md';
        if (aiTextSource(mediaPath) && !fs.existsSync(aiMd)) enqueueSummary(mediaPath);
      }
      if (win && !win.isDestroyed() && (!win.isVisible() || win.isMinimized()) && Notification.isSupported()) {
        const n = new Notification({ title: '转写完成 ✓', body: path.basename(mediaPath), silent: false });
        n.on('click', () => { if (win && !win.isDestroyed()) { win.show(); win.focus(); } });
        n.show();
      }
      return r;
    } catch (e) {
      if (win && !win.isDestroyed()) win.webContents.send('asr:error', { filePath: mediaPath, reason: e.message });
      return null;
    }
  }, state => { if (win && !win.isDestroyed()) win.webContents.send('asr:queue', state); },
  { persistFile: path.join(userData, 'asr-queue.json') });   // P2：转写队列持久化，重启恢复未转完清单
  function enqueueTranscribe(mediaPath, source) { return asrQueue.enqueue(mediaPath, source).promise; }

  // 归档后自动 AI 总结（2026-12-02 主理人拍板：默认关，设置「任务与磁盘」卡开关）：
  // AI 串行链（同 asrChain 思路，防并发打爆接口）；文本源复用 U1 的 aiTextSource（.txt/.srt/.md），
  // 产物同名 .ai.md（与手动「AI 摘要」同格式）；无文本源/未配 AI/.ai.md 已存在都静默跳过不报错。
  let aiChain = Promise.resolve();
  function enqueueSummary(mediaPath) {
    aiChain = aiChain.then(async () => {
      try {
        if (!ai.ready()) return;   // 未配 AI 接口：静默跳过，开关开着也不骚扰
        const src = aiTextSource(mediaPath);
        if (!src) return;
        const base = stripFileExt(mediaPath);
        const out = base + '.ai.md';
        if (fs.existsSync(out)) return;   // 已有摘要不重跑（防对旧摘要再摘要）
        const text = fs.readFileSync(src, 'utf-8');
        const md = await ai.run('summary', text);
        fs.writeFileSync(out, md);
        if (win && !win.isDestroyed()) win.webContents.send('library:changed');
        if (win && !win.isDestroyed() && (!win.isVisible() || win.isMinimized()) && Notification.isSupported()) {
          const n = new Notification({ title: 'AI 总结完成 ✓', body: path.basename(mediaPath), silent: true });
          n.on('click', () => { if (win && !win.isDestroyed()) { win.show(); win.focus(); } });
          n.show();
        }
      } catch (e) { log.warn('ai', '自动摘要失败 ' + mediaPath + ': ' + e.message); }   // 失败不打扰，下次任务完成会重试（.ai.md 不存在）
      return null;
    });
    return aiChain;
  }

  // ===== 阶段一：双语字幕 / 烧字幕（媒体库 🌐 🎬）=====
  function jobState(p, state, note) {   // 媒体库通用任务状态（翻译/烧字幕），渲染层 jobStates 消费
    if (win && !win.isDestroyed()) win.webContents.send('lib:job', { filePath: p, state, note });
  }
  // 翻译串行链：逐个跑，防并发打爆 AI 接口；无 SRT 时自动先转写（对用户零门槛）
  let srtChain = Promise.resolve();
  function enqueueTranslate(mediaPath) {
    srtChain = srtChain.then(() => translateOne(mediaPath)).catch(e => {
      log.warn('srt', '双语字幕失败 ' + mediaPath + ': ' + e.message);
      jobState(mediaPath, 'error', e.message);
      if (win && !win.isDestroyed()) win.webContents.send('toast:event', { msg: '双语字幕失败：' + String(e.message).slice(0, 100) });
    });
    return srtChain;
  }
  async function translateOne(mediaPath) {
    // 源字幕：优先原文类（官方语言后缀/转写 .srt），双语/中文产物不作翻译源防重复翻译
    const subs = require('./lib/subtitles').listSubtitles(mediaPath);
    let srcSub = subs.find(x => x.kind === 'official' || x.kind === 'plain') || null;
    if (!srcSub) {
      jobState(mediaPath, 'running', '尚无字幕，先本地转写（排队中）…');
      // 走统一转写队列串行，禁止直调 transcribe 与队列并发两个 whisper
      const tr = await enqueueTranscribe(mediaPath, 'srt');
      if (!tr || tr.cancelled) throw new Error('转写未完成（已取消或失败），双语字幕中止');
      srcSub = require('./lib/subtitles').listSubtitles(mediaPath).find(x => x.kind === 'official' || x.kind === 'plain') || null;
      if (!srcSub) throw new Error('转写未产出字幕文件，双语字幕中止');
    }
    jobState(mediaPath, 'running', '翻译中…');
    const r = await srtLib.translateSrt(srcSub.path, {
      translator: async (prompt, hint) => ai.run('srtTranslate', hint ? hint + prompt : prompt),
      onProgress: (d, t) => jobState(mediaPath, 'running', `翻译 ${d}/${t} 条`),
      keep: settings.get().srtKeep || 'all',   // 用户自主选择保留哪版（默认全部保留）
      mediaPath,
    });
    jobState(mediaPath, 'done', r.outFile);
    log.info('srt', `双语字幕完成 ${r.blocks} 条 → ${r.outFile}（keep=${r.keep}，清理 ${r.removed.length} 个）`);
    toastMsg('双语字幕已生成 ✓ ' + path.basename(r.outFile) + (r.removed.length ? `（已按设置清理 ${r.removed.length} 个字幕文件）` : ''));
    if (win && !win.isDestroyed()) win.webContents.send('library:changed');
    return r;
  }
  // 烧字幕：优先双语 .zh.srt，否则原 .srt；ffmpeg 硬字幕（libx264 重编码 + 音频直拷）
  function burnSubs(videoPath) {
    return new Promise((resolve, reject) => {
      const base = stripFileExt(videoPath);
      const foundSub = asr.findSubtitle(videoPath);
      const srt = [base + '.zh.srt', base + '.zh-only.srt'].find(f => fs.existsSync(f)) || (foundSub && foundSub.path);
      if (!srt) return reject(new Error('该文件还没有字幕，先点 🌐 生成双语字幕'));
      const out = base + '.burned.mp4';
      const ff = enginePick('ffmpeg');
      if (!fs.existsSync(ff)) return reject(new Error('ffmpeg 未就绪'));
      // P3 转义不全：字幕复制到临时安全名+cwd 引用（见 subtitles.stageBurnSubtitle）
      let staged;
      try { staged = require('./lib/subtitles').stageBurnSubtitle(srt); }
      catch (e) { return reject(new Error('字幕临时复制失败: ' + e.message)); }
      const child = procreg.register(spawn(ff, ['-y', '-i', videoPath, '-vf', staged.filter, '-c:v', 'libx264', '-crf', '20', '-preset', 'fast', '-c:a', 'copy', out], { windowsHide: true, cwd: staged.dir }));
      let err = '';
      child.stderr.on('data', d => { err = (err + d).slice(-65536); });   // P3 stderr 上限（只留尾部）
      child.on('error', e => { staged.cleanup(); reject(e); });
      child.on('close', code => {
        staged.cleanup();
        if (code === 0 && fs.existsSync(out)) return resolve({ ok: true, out });
        const m = err.match(/Error[^\n]*|No such filter[^\n]*|[^\n]*Unable to open[^\n]*/i);
        reject(new Error('烧字幕失败 code=' + code + (m ? ': ' + m[0].slice(0, 120) : '')));
      });
    });
  }
  let burnChain = Promise.resolve();
  function enqueueBurn(videoPath) {
    burnChain = burnChain.then(() => {
      jobState(videoPath, 'running', '烧字幕中（视频重编码，可能几分钟）…');
      return burnSubs(videoPath);
    }).then(r => {
      jobState(videoPath, 'done', r.out);
      log.info('srt', '烧字幕完成 → ' + r.out);
      toastMsg('字幕已烧入视频 ✓ ' + path.basename(r.out));
      if (win && !win.isDestroyed()) win.webContents.send('library:changed');
    }).catch(e => {
      jobState(videoPath, 'error', e.message);
      toastMsg('烧字幕失败：' + String(e.message).slice(0, 100));
    });
    return burnChain;
  }

  // 恢复标记：恢复时已存在的 done 任务不算「新完成」（不触发媒体库刷新）
  const resumedDone = new Set();
  const _errLogged = new Set();   // 已记过失败日志的任务 id（snapshot 是副本，标记存任务对象上无效）
  // P1-8 转写/摘要防重复：snapshot 是浅拷贝，标记写快照副本下轮即丢、每次 push 重复入队。
  // 改为 main 侧 id Set（键含 _doneAt+filePath：重试完成是新一轮可再触发）+ 写回队列本体
  // （随 tasks.json 落盘，重启后 restored done 带标记不重跑）。恢复的存量 done 在恢复段播种。
  const _transcribeQueued = new Set();
  const _summaryQueued = new Set();
  const _postKey = t => t.id + '|' + (t._doneAt || '') + '|' + (t.filePath || '');
  let _batchDone = [];   // batch 通知模式：累积本轮下载周期完成的任务标题，队列全部空闲时统一弹一条

  // 回溯补位状态：必须声明在队列构造之前——queue.push()（启动恢复）会同步触发回调调
  // drainBackfills()，若声明留在下方回溯段则闭包引用时仍是 TDZ（实测 UnhandledPromiseRejection）
  const _pendingBackfills = [];   // sub id FIFO（去重）
  const _pendingBackfillAuto = new Set();   // P2（第三批⑤）：排队中的自动回溯 id（drain 时保留 auto 语义，不变手动 force）
  // 回溯并发数（设置页可调，持久化到 settings；默认 3、范围 1-6）
  const MAX_BACKFILL_PARALLEL = () => { const v = settings.get().backfillParallel; return Number.isInteger(v) && v >= 1 && v <= 6 ? v : 3; };
  let _runningBackfills = 0;
  const _activeBackfillIds = new Set();   // P2（第五批）：同订阅回溯重入闸（并发双跑+预算双扣）
  let _pendingBackfillTimer = null;   // P3：被挡回溯的 60s 重试定时器单例——drainBackfills 被队列每次状态变化调用，旧实现每轮 blocked 都新设定时器，增殖后同刻齐发重复 drain

  queue = new DownloadQueue(snapshot => {
    if (win && !win.isDestroyed()) win.webContents.send('queue:snapshot', snapshot);
    { const sig = snapshot.map(t => t.status).join(','); if (sig !== queue._traySig) { queue._traySig = sig; if (_refreshTray) _refreshTray(); } }
    store.save(snapshot);          // 每次状态变化持久化
    // 回溯补位兜底：回溯并发 3 路（不再等队列全空），有回溯结束即补位；
    // 队列每次状态变化都顺带判一次（代价仅是个 while 条件，绝大多数时候直接跳过）
    try { drainBackfills(); } catch (e) {}
    // 媒体库自动刷新：有任务新进 done（排除恢复的存量）
    let freshDone = false;
    const doneTitles = [];
    for (const t of snapshot) {
      if (t.status === 'done' && !resumedDone.has(t.id)) { resumedDone.add(t.id); freshDone = true; doneTitles.push(t.title); log.info('queue', '下载完成: ' + t.title + ' → ' + (t.filePath || '?')); }
      if (t.status === 'error' && !_errLogged.has(t.id)) { _errLogged.add(t.id); log.error('queue', '任务失败: ' + t.title + ' — ' + (t.error || '')); }
    }
      if (freshDone && win && !win.isDestroyed()) {
        win.webContents.send('library:changed');
        // 完成通知（设置页可关/选模式）：notifyMode=each 单项即通知 / batch 全部下载完成后统一通知。
        // 仅窗口隐藏/最小化时弹通知（前台时不打扰）；body 带保存位置（
        const sc = settings.get();
        const notifyOn = sc.notifyDone !== false;
        if (sc.notifyMode === 'batch') {
          _batchDone.push(...doneTitles);
          const busy = snapshot.some(t => ['queued', 'downloading', 'held'].includes(t.status));
          if (!busy && _batchDone.length) {
            const titles = _batchDone;
            _batchDone = [];
            if (notifyOn && (!win.isVisible() || win.isMinimized()) && Notification.isSupported()) {
              const n = new Notification({
                title: `全部下载完成 ✓（${titles.length} 个任务）`,
                body: titles.slice(0, 3).join('、') + (titles.length > 3 ? ` 等 ${titles.length} 个` : '') + '\n保存在：' + sc.outDir,
                silent: false
              });
              n.on('click', () => { if (win) { win.show(); win.focus(); } });
              n.show();
              pushEvent('queueDone', `下载全部完成 ✓（${titles.length} 个）`, titles.slice(0, 5).join('\n') + (titles.length > 5 ? `\n等共 ${titles.length} 个` : '') + `\n保存在：${sc.outDir}`);   // 通知渠道增强：远程版同文案
            }
          }
        } else if (notifyOn && (!win.isVisible() || win.isMinimized()) && Notification.isSupported()) {
          const n = new Notification({
            title: freshDone === 1 ? '下载完成 ✓' : `下载完成 ✓（${freshDone} 个任务）`,
            body: doneTitles[0] + (freshDone > 1 ? ` 等 ${freshDone} 个` : '') + '\n保存在：' + sc.outDir,
            silent: false
          });
          n.on('click', () => { if (win) { win.show(); win.focus(); } });
          n.show();
          pushEvent('queueDone', `下载完成 ✓（${freshDone} 个）`, doneTitles.slice(0, 5).join('\n') + `\n保存在：${sc.outDir}`);   // 通知渠道增强
        }
      // 勾了「转写」的任务：下载完成自动转写产物（视频/音频都可，whisper 吃 ffmpeg 提的音轨）
      // 自动字幕总开关（S2）：全局开着时，视频下载完若没有 .srt 字幕则自动兜底本地转写。
      // 只处理视频/音频文件；已有 .srt（官方字幕或转写产物）跳过，避免重复吃 CPU。
      const autoSubFallback = !!settings.get().autoSubtitle;
      for (const t of snapshot) {
        if (t.status !== 'done' || !t.filePath) continue;
        const body = queue.items.get(t.id);   // 本体（标记写回这里才持久，P1-8）
        if (!t._transcribed && !_transcribeQueued.has(_postKey(t))) {
          let needTranscribe = !!t._transcribe;
          if (autoSubFallback && /\.(mp4|mkv|webm|mov|avi|flv|m4a|mp3|wav)$/i.test(t.filePath)) {
            if (!asr.hasSubtitle(t.filePath)) needTranscribe = true;   // 无任何字幕（含官方语言后缀）→ 兜底转写
          }
          if (needTranscribe) {
            _transcribeQueued.add(_postKey(t));
            if (body) body._transcribed = true;
            t._transcribed = true;   // 防重复
            enqueueTranscribe(t.filePath, 'task');
          }
        }
        // 归档后自动 AI 总结（2026-12-02 主理人拍板立项，默认关）：有文本源且无旧摘要才跑；
        // 已有官方 .srt 的视频立即可摘，纯视频无文本源等转写完成后在 asr 链尾自动接上。
        // 与转写独立判定（旧实现被 _transcribed 的 continue 连带跳过，标记持久后更会永久跳过）
        if (settings.get().autoSummary && !t._summarized && !_summaryQueued.has(_postKey(t))) {
          if (aiTextSource(t.filePath) && !fs.existsSync(stripFileExt(t.filePath) + '.ai.md')) {
            _summaryQueued.add(_postKey(t));
            if (body) body._summarized = true;
            t._summarized = true;
            enqueueSummary(t.filePath);
          }
        }
      }
    }
  });

  // ===== UI v4 §7 数据前提（规格唯一授权的后端改动）：归档完成时补存删帖对比弹层快照 =====
  // ①封面（视频 ffmpeg 抽帧 → userData/thumbnails；图集直接引用首图，本地已有源图不复制）
  // ②时长/张数/大小 ③原文案（归档文本化 note.md）。全部异步补存不阻塞队列，失败静默降级。
  const snapFfmpeg = () => enginePick('ffmpeg');   // P1-10 动态 pick：首启下载完成后同进程即生效（旧 const 冻在安装目录）
  function probeDuration(file) {
    return new Promise(resolve => {
      try {
        if (!fs.existsSync(snapFfmpeg())) return resolve(null);
        const { spawn } = require('child_process');
        const p = procreg.register(spawn(snapFfmpeg(), ['-i', file], { windowsHide: true }));
        let err = '';
        p.stderr.on('data', d => { if (err.length < 262144) err += d; });   // P3 stderr 上限（Duration 在头部，留头）
        let done = false;
        const fin = v => { if (!done) { done = true; resolve(v); } };
        p.on('close', () => {
          const m = /Duration:\s*(\d+):(\d+):(\d+)[.,](\d+)/.exec(err);
          // 2026-12-08 修存量 bug：m[3] 未做数值转换，0+0+'02' 走字符串拼接（'0020'→20s，长视频更离谱）
          fin(m ? m[1] * 3600 + m[2] * 60 + Number(m[3]) + ('0.' + m[4]) * 1 : null);
        });
        p.on('error', () => fin(null));
        setTimeout(() => { try { p.kill(); } catch (e) {} fin(null); }, 10000);
      } catch (e) { resolve(null); }
    });
  }
  function extractThumb(file) {
    return new Promise(resolve => {
      try {
        if (!fs.existsSync(snapFfmpeg())) return resolve(null);
        const tdir = path.join(app.getPath('userData'), 'thumbnails');
        fs.mkdirSync(tdir, { recursive: true });
        const out = path.join(tdir, require('crypto').createHash('md5').update(file).digest('hex').slice(0, 16) + '.jpg');
        const thumbOk = () => {   // P3 残图永不重抽修复：被 kill 的 ffmpeg 留 0 字节/截断图，exists 即复用会永久坏图
          try { const fd = fs.openSync(out, 'r'); const b = Buffer.alloc(3); const n = fs.readSync(fd, b, 0, 3, 0); fs.closeSync(fd);
            return n === 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff && fs.statSync(out).size > 512; }
          catch (e) { return false; }
        };
        if (thumbOk()) return resolve(out);   // 幂等：同文件重复归档不重抽（仅完整 JPEG）
        const { spawn } = require('child_process');
        const p = procreg.register(spawn(snapFfmpeg(), ['-y', '-ss', '1', '-i', file, '-frames:v', '1', '-q:v', '4', out], { windowsHide: true }));
        let done = false;
        const fin = () => { if (!done) { done = true; const ok = thumbOk(); if (!ok) { try { fs.unlinkSync(out); } catch (e) {} } resolve(ok ? out : null); } };   // 坏残图删掉，下次补封面重抽
        p.on('close', fin);
        p.on('error', fin);
        setTimeout(() => { try { p.kill(); } catch (e) {} fin(); }, 15000);
      } catch (e) { resolve(null); }
    });
  }
  function findNoteMd(files) {
    // 归档文本化产物（小红书/X）：视频为同名 .md，图集为目录内 note.md
    for (const p of [stripFileExt(files[0]) + '.md', path.join(path.dirname(files[0]), 'note.md')]) {
      try { if (fs.existsSync(p) && fs.statSync(p).isFile()) return p; } catch (e) {}
    }
    return null;
  }
  // 远程原封面落地：经 netguard 公网校验拉取 → userData/thumbnails/cover-<hash>.<ext>（幂等）
  async function saveRemoteCover(url) {
    try {
      if (!url || !/^https?:\/\//i.test(url)) return null;
      const dataUrl = await require('./lib/netguard').fetchPublicImageDataUrl(url);
      const m = /^data:image\/(jpeg|png|webp|gif|bmp|avif);base64,(.+)$/i.exec(dataUrl || '');
      if (!m) return null;
      const tdir = path.join(app.getPath('userData'), 'thumbnails');
      fs.mkdirSync(tdir, { recursive: true });
      const ext = m[1].toLowerCase() === 'jpeg' ? 'jpg' : m[1].toLowerCase();
      const out = path.join(tdir, 'cover-' + require('crypto').createHash('md5').update(url).digest('hex').slice(0, 16) + '.' + ext);
      let _sz = 0; try { _sz = fs.statSync(out).size; } catch (e) {}
      if (!_sz) fs.writeFileSync(out, Buffer.from(m[2], 'base64'));   // P3 0 字节残图重写，不永久复用
      return out;
    } catch (e) { return null; }
  }
  async function buildSnap(it, files) {
    try {
      const vids = files.filter(f => /\.(mp4|mkv|webm|mov|avi|flv)$/i.test(f));
      const imgs = files.filter(f => /\.(jpe?g|png|webp|gif|bmp)$/i.test(f));
      // 共享字段：note.md 原文案/日期（单帖语义）；其余 cover/dur/date/size 逐文件各自对账，
      // 合集/分P 不再共用第一张封面与第一条时长（spec 半兑现②）。
      const shared = {};
      const md = findNoteMd(files);
      if (md) {
        try {
          let txt = fs.readFileSync(md, 'utf-8');
          const fm = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?/.exec(txt);   // 剥 frontmatter，date 单独存
          if (fm) {
            txt = txt.slice(fm[0].length);
            const d = /(?:^|\n)date:\s*"([^"]*)"/.exec(fm[1]);
            if (d && d[1]) shared.date = d[1];
          }
          txt = txt.trim();
          if (txt) shared.text = txt.slice(0, 4000);
        } catch (e) {}
      }
      for (const f of files) {
        const snap = { ...shared };
        try { const sz = fs.statSync(f).size; if (sz) snap.size = sz; } catch (e) {}
        // 发帖时间数据源（spec 08）：yt-dlp META 行 upload_date/timestamp 按 [id] 对账；
        // MEDIA_LIB info-json 为兜底；都没有不写，抽屉显形「未记录」不拿归档时间冒充。
        const meta = metaForFile(f, it._metaById);
        if (meta) {
          if (meta.uploadDate) snap.uploadDate = meta.uploadDate;
          if (meta.timestamp) snap.date = new Date(meta.timestamp * 1000).toISOString();
          if (meta.dur) snap.dur = meta.dur;
        } else {
          const infoPath = matchInfoForFile(f, it._infoFiles || []);
          if (infoPath) {
            try {
              const info = JSON.parse(fs.readFileSync(infoPath, 'utf-8'));
              if (/^\d{8}$/.test(String(info.upload_date || ''))) snap.uploadDate = String(info.upload_date);
              if (Number(info.timestamp) > 0) snap.date = new Date(Number(info.timestamp) * 1000).toISOString();
              if (Number(info.duration) > 0 && !snap.dur) snap.dur = Math.round(Number(info.duration) * 10) / 10;
            } catch (e) {}
          }
        }
        if (imgs.includes(f)) { snap.count = imgs.length; snap.cover = f; }   // 图集每张用自己作封面
        if (vids.includes(f)) {
          if (!snap.dur) { const dur = await probeDuration(f); if (dur) snap.dur = Math.round(dur * 10) / 10; }
          // 封面优先级逐文件：①源站原封面按 [id] 对账 ②单视频任务的入队封面/远程封面
          // （任务级封面只属于单帖，合集多文件共用即串图，禁止）③本文件 ffmpeg 抽帧
          let cover = matchCoverForFile(f, it._coverFiles || []);
          if (cover && !fs.existsSync(cover)) cover = null;
          if (!cover && vids.length === 1 && it.coverPath && fs.existsSync(it.coverPath)) cover = it.coverPath;
          if (!cover && vids.length === 1) cover = await saveRemoteCover(it.coverUrl || (it._directPayload && it._directPayload.coverUrl));
          if (!cover) cover = await extractThumb(f);
          if (cover) snap.cover = cover;
        }
        if (Object.keys(snap).length) source.updateSnap([f], snap);
      }
    } catch (e) {
      log.warn('source', '归档快照补存失败（不影响主流程）: ' + (e.message || e));
    }
  }

  // 来源索引：任务完成 → 记录产出文件 ↔ 来源链接/订阅标记（媒体库溯源用；老文件无记录，UI 不显示徽标）
  // 注意：必须挂在 queue 创建之后——先前误放创建前，queue 为 null，whenReady 直接炸掉窗口都出不来（实测翻车 2026-10-10）
  // P1（2026-12-12 审查）：忽略订阅任务 = 本批条目明确不要——记 known 防下轮
  // 重推同一批。容器型（gdl/X 主页 range）不进 URL 黑名单（queue 层），靠这里
  // 按条目 id 记账；条目级任务同理（黑名单之外再免每轮 fresh 重报）。
  queue.onIgnore = it => {
    if (it._subId && Array.isArray(it._knownIds) && it._knownIds.length) { try { subs.markKnown(it._subId, it._knownIds); } catch (e) {} }
    if (Array.isArray(it._knownExtra)) for (const ex of it._knownExtra) { try { subs.markKnown(ex.subId, ex.ids); } catch (e) {} }
  };
  queue.onDone = it => {
    // 复审第二批 P2：partial/error/held（部分失败）也落账，但只记对账命中的
    // 已产出条目——旧实现只认 done，range 一条 404 全批 error、已产出条目
    // 每轮重复入队无限循环。失败条目不记 known，下轮检查单独 fresh 重入队。
    if (['done', 'partial', 'error', 'held'].includes(it.status)) {
      // P1-5：gdl range 任务落账前按产出文件名对账——序号漂移下到的实物与 knownIds
      // 对不上时只记命中的，未命中下轮仍 fresh 按新序号重入队（旧实现全量记 = 永久漏）。
      // 非 range 任务 done（单帖 URL）无漂移，维持全量记；非 done 一律对账记。
      const outFiles = [...(Array.isArray(it._files) ? it._files : []), ...(Array.isArray(it.outputFiles) ? it.outputFiles : []), ...(it.filePath ? [it.filePath] : [])];
      // P2（第三批②）：记账口径收敛到 queue.knownIdsToMark——partial/error
      // 单条任务有产出即记账（文件名与 id 对不上曾永不记账无限重入队），
      // 容器/range 维持对账防漂移记错。
      if (it._subId && Array.isArray(it._knownIds)) { try { subs.markKnown(it._subId, knownIdsToMark(it, it._knownIds, outFiles)); } catch (e) {} }
      if (Array.isArray(it._knownExtra)) for (const ex of it._knownExtra) { try { subs.markKnown(ex.subId, knownIdsToMark(it, ex.ids, outFiles)); } catch (e) {} }
    }
    const files = (Array.isArray(it._files) && it._files.length) ? it._files : (it.filePath ? [it.filePath] : []);
    if (!files.length) return;
    source.record(files, { url: it.url, via: it._subId ? 'sub' : 'task', subId: it._subId || null, title: it.title });   // via 按 _subId 判定（_subs 是字幕选项，此前误用导致订阅内容混进手动添加视图）
    // A2 第二步：归档清单落账（五问：源头/何时抓/应有几件/现有几件/最后验证）。
    // expectedFiles：图组任务带 totalFiles（含失败数），其余任务产出即应有（partial 重试补齐同 URL 合流到同一档案）
    try {
      source.recordArchive(files, { url: it.url, via: it._subId ? 'sub' : 'task', subId: it._subId || null, title: it.title, expectedFiles: it.totalFiles || null, contentId: it._contentId || it.vid || null });
    } catch (e) { log.warn('source', '归档清单落账失败（不影响主流程）: ' + (e.message || e)); }
    log.info('source', `来源记录 ${files.length} 个文件 ← ${it.url}`);
    buildSnap(it, files).catch(() => {});   // §7 快照异步补存（§ 规格唯一授权后端改动）
  };

  // P2（第三批⑦）：终态失败记尝试账——error 未记账条目、partial 唯一未
  // 记账条目记一次失败（退避 30m→4h、上限 5 次，subs.recordItemFailures），自动通道到
  // 期才重试、耗尽停推并在订阅卡显形。旧实现失败不记 known 即每轮 fresh
  // 重入队，确定性失败（404/私密/已删）每 10 分钟重打站点无限循环。
  // done 的未记账部分是 range 漂移未命中（下轮按新序号自愈），不算失败。
  queue.onTerminal = it => {
    // 夜审计①②：回溯终态证据当刻落 sub（不靠下轮检查从队列任务反推，
    // 任务被淘汰/清终态后证据不丢）。gdl/x 整页型：done/canceled/ignored/
    // error/partial 全记（失败退避）；逐条型 auto 任务失败由 failAttempts
    // 退避管，这里只记整页型。断档整页任务（_gapBackfill）done 清
    // gapPending，失败记 gap 退避下轮再补。
    try {
      const sub = it._subId ? subs.get(it._subId) : null;
      if (sub && it._gapBackfill) {
        if (it.status === 'done') { delete sub.gapPending; delete sub.gapAt; delete sub.gapAnchorId; delete sub.gapNextAt; delete sub.gapFailStreak; subs.save(); }
        else if (['error', 'partial', 'canceled', 'ignored'].includes(it.status)) {
          const n = (Number(sub.gapFailStreak) || 0) + 1;
          sub.gapFailStreak = n;
          sub.gapNextAt = Date.now() + Math.min(24 * 3600e3, 30 * 60e3 * Math.pow(4, n - 1));
          subs.save();
        }
      } else if (sub && (sub.kind === 'gdl' || sub.kind === 'x') && it._backfill
          && (it._backfillAuto || it.status === 'done')) {
        const act = subs.recordBackfillOutcome(sub, it.status, Date.now(), it.error);
        if (act) { subs.save(); log.info('subs', `自动回溯终态 ${it.status} → ${act}: ${sub.name}`); }
      }
    } catch (e) {}
    if (!['error', 'partial'].includes(it.status)) return;
    const outFiles = [...(Array.isArray(it._files) ? it._files : []), ...(Array.isArray(it.outputFiles) ? it.outputFiles : []), ...(it.filePath ? [it.filePath] : [])];
    const record = (subId, ids) => {
      if (!subId || !Array.isArray(ids) || !ids.length) return;
      // P3 夜审计①：partial 未产出者不一律记失败（没轮到/对账未命中者会被
      // 退避耗尽）——口径收敛到 queue.failedIdsToRecord（partial 仅唯一未
      // 记账者记，error 全记），多条未产出下轮 fresh 缩小批次隔离坏条目。
      let failed = failedIdsToRecord(it, ids, outFiles);
      // 🔴#10 partial 多嫌疑死局修复：failedIdsToRecord 不记账时，把未产出集合
      // 交给 subs 账本观察——同一批条目连续 3 轮集合不变说明批次缩不小（两嫌疑
      // 同时持续失败），此时按多嫌疑记账触发退避，打破「无限 fresh 重推」。
      // 口径来源仍是一套：queue.unproducedIds（knownIdsToMark 命中=已产出）。
      if (!failed.length && it.status === 'partial' && Array.isArray(ids)) {
        const stale = subs.notePartialStale(subId, unproducedIds(it, ids, outFiles));
        if (stale && stale.length) failed = stale;
      }
      if (failed.length) { try { subs.recordItemFailures(subId, failed, it.error); } catch (e) {} }
    };
    record(it._subId, it._knownIds);
    if (Array.isArray(it._knownExtra)) for (const ex of it._knownExtra) record(ex.subId, ex.ids);
  };

  // 存量视频补封面（2026-12-08 主人反馈「视频只能显示占位图标么」）：快照机制（v0.3.10）之前归档的
  // 视频没有 snap.cover → 网格卡只有图标。boot 后台逐个 ffmpeg 抽帧回填 source-index（幂等：
  // 已有有效 cover 的跳过；extractThumb 对同文件天然幂等）。失败静默降级，不影响主流程。
  async function backfillCovers() {
    try {
      if (!fs.existsSync(snapFfmpeg())) return;
      const r = await library.scan();
      const jobs = [];
      for (const g of r.groups) for (const f of g.files) {
        if (f.kind !== 'video') continue;
        const rec = source.get(f.path);
        if (rec && rec.snap && rec.snap.cover && (() => { try { return fs.statSync(rec.snap.cover).size > 512; } catch (e) { return false; } })()) continue;   // P3 0 字节残图不算已有封面，待重抽
        if (!rec) continue;   // 来源索引建立前的最老文件无记录可回填（诚实局限，与来源徽标同界）
        jobs.push(f);
      }
      if (!jobs.length) return;
      let done = 0;
      for (const f of jobs) {   // 串行：后台低优先级，不与下载任务抢 IO
        try {
          const dur = await probeDuration(f.path);
          const thumb = await extractThumb(f.path);
          if (!thumb && !dur) continue;
          const snap = Object.assign({}, (source.get(f.path) || {}).snap || {});   // 合并保留 text/date 等
          if (thumb) snap.cover = thumb;
          if (dur) snap.dur = Math.round(dur * 10) / 10;
          source.updateSnap([f.path], snap);
          done++;
        } catch (e) {}
      }
      if (done) {
        log.info('source', `存量视频补封面 ${done}/${jobs.length} 个`);
        if (win && !win.isDestroyed()) win.webContents.send('library:changed');
      }
    } catch (e) { log.warn('source', '存量补封面失败（不影响主流程）: ' + (e.message || e)); }
  }
  deferBoot(() => { backfillCovers().catch(() => {}); }, 60000);   // 首屏后 60s 后台跑（全量重扫+逐个 ffmpeg 抽帧，旧 10s 正撞用户刚打开操作期）

  // 图站任务 CBZ 打包完成提示（打包本身在 queue._maybeCbz 异步进行，这里只管播报）
  queue.onCbz = (it, out) => {
    if (win && !win.isDestroyed()) win.webContents.send('toast:event', { msg: '📦 已打包漫画册：' + path.basename(out) });
    log.info('queue', 'CBZ 打包完成: ' + out);
  };

  // 浏览器登录态预警（任务启动时检测到未装/正在运行，queue 去重后转发）：
  // toast 提醒用户先退出浏览器或换 cookies.txt，别等下载失败/静默游客态才发
  queue.onWarn = msg => toastMsg(msg);

  // #32 受控内嵌浏览器：归档载荷免嗅探直落入队（跳过 20-30s 探针）；窗口事件转 toast
  embed = new EmbedBrowserManager();
  embed.configure({
    onPayload: p => {
      const url = p.directUrl || (Array.isArray(p.directUrls) && p.directUrls[0]) || '';
      if (!url) return;
      queue.add(url, { engine: 'direct', title: p.title || url, uploader: p.uploader || null, _directPayload: p, _pageUrl: p.noteUrl || p.pageUrl || null });   // 夜审计④ 页面身份落盘，载荷过期/重启靠它现取
    },
    onEvent: ev => {
      if (!ev || !ev.msg) return;
      toastMsg(ev.msg);
      if (win && !win.isDestroyed()) win.webContents.send((ev.siteKey === 'xhs' ? 'xhs:event' : 'channels:event'), ev);
    },
    // 受控窗「归档当前作者」：当前 URL 是作者主页才订阅；不是主页如实提示，不编造
    onAuthor: ({ url }) => {
      const r = subs.add(String(url || ''), null, 0);
      if (r && r.ok) {
        toastMsg('已订阅当前作者，正在记录内容清单并追更');
        if (win && !win.isDestroyed()) win.webContents.send('subs:changed', subs.list());
        checkAllSubs(r.sub.id).catch(() => {});
      } else {
        toastMsg('未能订阅当前作者：' + ((r && r.reason) || '请先打开作者主页再点「归档当前作者」'));
      }
    },
  });

  // ★★#4 崩溃恢复（机制借鉴 Parabolic RecoverableDownload，clean-room）：tasks.json 每次 push 都
  // 落盘（1s 防抖），崩溃/强关时「downloading」状态原样留在盘上——与正常退出（before-quit 先 cancel
  // 再 flush，盘上全是终态）天然区分。这里把中断任务自动重排回队 + 提示用户。
  // #39 异常退出检测：before-quit 会写 userData/cleanExit.flag；启动时标记缺失 = 上次异常退出。
  // 异常退出且存在未达终态任务 → 标 interrupted 交顶部横幅（一键恢复/忽略），不自动续跑；
  // 标记存在（正常退出）→ 消费标记后走原有自动续跑。首次启动（无历史）/ 全终态不提示；
  // 重复启动实例拿不到锁即退出（booted=false 不写标记），不会把常驻实例刚写的标记误判成异常。
  const cleanExitFlag = path.join(userData, 'cleanExit.flag');
  const flagExists = fs.existsSync(cleanExitFlag);
  if (flagExists) { try { fs.unlinkSync(cleanExitFlag); } catch (e) {} }   // 消费标记：本次退出会重新写
  const persistedTasks = store.load();
  const recovery = store.startupRecovery({ cleanExitFlagExists: flagExists, tasks: persistedTasks });
  let restoredN = 0;
  let interruptedN = 0;
  for (const raw of persistedTasks) {
    if (recovery.abnormalExit && recovery.interrupted.includes(raw)) {
      // 异常退出且未达终态：标 interrupted（快照剔除 _directPayload 等运行时字段的行为不受影响）
      raw.status = 'interrupted';
      raw.error = '上次异常退出导致中断——点 ⟳ 恢复下载（已下载的文件引擎会自动跳过）';
      raw.progress = 0;
      queue.items.set(raw.id, raw);
      queue.order.push(raw.id);
      interruptedN++;
      continue;
    }
    if (raw.status === 'downloading') { raw.status = 'queued'; raw.error = '应用退出中断，已自动重排'; raw.progress = 0; restoredN++; }
    if (raw.status === 'held') raw.status = 'queued';
    if (raw.status === 'queued') {
      // 夜审计④：url 与 _pageUrl 分开透传（旧实现 url 被页面 URL 顶替、
      // 载荷指纹/uploader 丢失，direct 任务重启后身份与去重口径全变）；
      // _directPayload 本体不落盘，恢复后靠 _pageUrl 现取探测。
      const item = queue.add(raw.url, { engine: raw.engine, title: raw.title, uploader: raw.uploader || null, _range: raw._range, _playlistItems: raw._playlistItems, _subs: raw._subs, _audio: raw._audio, _transcribe: raw._transcribe, _subId: raw._subId, _knownIds: raw._knownIds, _knownExtra: raw._knownExtra, _pageUrl: raw._pageUrl, _directFingerprint: raw._directFingerprint || null, _producedIds: raw._producedIds, _outputMap: raw._outputMap, outputFiles: raw.outputFiles, _backfill: raw._backfill, _backfillAuto: raw._backfillAuto, _gapBackfill: raw._gapBackfill, _guestDownload: raw._guestDownload, _guestFallbackUsed: raw._guestFallbackUsed, _forceAuthRetry: raw._forceAuthRetry });   // 产出映射透传：重启后对账仍有据   // _playlistItems 补传（P2：重启丢分P挑选变全量）
      item.filePath = raw.filePath; item.fileCount = raw.fileCount;
      restoredN++;   // 未完成续跑（用户反馈）：排队任务也计入恢复数
    } else {
      queue.items.set(raw.id, raw);
      queue.order.push(raw.id);
      // P2（第三批⑤）：存量 done/partial 订阅任务播种 doneIds——升级后首次
      // 回溯不再把已下条目全量重入队（无此播种要等一轮全量回溯落账才自愈）。
      if (['done', 'partial'].includes(raw.status) && raw._subId && Array.isArray(raw._knownIds)) {
        try { subs.markKnown(raw._subId, knownIdsToMark(raw, raw._knownIds, raw.outputFiles)); } catch (e) {}
        if (Array.isArray(raw._knownExtra)) for (const ex of raw._knownExtra) { try { subs.markKnown(ex.subId, knownIdsToMark(raw, ex.ids, raw.outputFiles)); } catch (e) {} }
      }
      if (raw.status === 'done') {
        resumedDone.add(raw.id);
        // P1-8：存量 done 播种防重复 Set——旧版标记写在快照上从未落盘，重启后不得
        // 把历史任务的转写/摘要全部重跑一遍；重试完成 _doneAt 变化会生成新键正常触发
        _transcribeQueued.add(_postKey(raw));
        _summaryQueued.add(_postKey(raw));
      }
    }
  }
  if (restoredN) {
    const msg = '已自动继续上次未完成的 ' + restoredN + ' 个任务';
    toastMsg(msg);
    log.info('queue', msg);
  }
  if (interruptedN) {
    const msg = '上次未正常退出，有 ' + interruptedN + ' 个任务未完成（已标 interrupted，等用户一键恢复或忽略）';
    log.info('queue', msg);
    if (win && !win.isDestroyed()) win.webContents.send('queue:interrupted', { count: interruptedN });
  }
  // P3 启动对账接线 collectOutputs：已完成/部分完成任务的产出文件若缺来源索引/归档清单
  // （崩溃恰落在下载完成与 onDone 落账之间、或旧版本无索引），按 tasks.json 的 outputFiles
  // 补记——只补缺失，已有记录不覆盖（snap 等不被冲掉，record 本身也保留 snap）。
  try {
    let reconciled = 0;
    for (const o of collectOutputs(persistedTasks)) {
      if (!['done', 'partial'].includes(o.status) || !o.existing.length || !o.url) continue;
      const missingRec = o.existing.filter(f => !source.get(f));
      if (missingRec.length) {
        source.record(missingRec, { url: o.url, via: o.subId ? 'sub' : 'task', subId: o.subId || null, title: o.title });
        reconciled += missingRec.length;
      }
      if (!source.archiveGet(o.url)) {
        try { source.recordArchive(o.existing, { url: o.url, via: o.subId ? 'sub' : 'task', subId: o.subId || null, title: o.title }); } catch (e) {}
      }
    }
    if (reconciled) log.info('queue', `启动对账补来源索引 ${reconciled} 个文件（collectOutputs）`);
  } catch (e) { log.warn('queue', '启动对账失败（不影响启动）: ' + e.message); }
  // #46② 启动也跑一次终态淘汰：历史 tasks.json 里可能积了大量终态任务（pruneFinished 原来只在
  // push 时触发，冷启动载入后首场 push 前不会清）；顺带广播初始快照并触发持久化
  try { queue.push(); } catch (e) { console.warn('[boot] 初始快照推送/终态淘汰失败:', e.message); }
  booted = true;   // #39：初始化完成，此后正常退出才写干净标记

  // 订阅改名 → 队列历史任务标题同步（老任务入队时还带着「订阅 N」占位名，改名后追平）
  subs.onNameChange((id, name) => {
    const n = queue.renameSub(id, name);
    if (n && win && !win.isDestroyed()) win.webContents.send('queue:snapshot', queue.snapshot());
  });

  // 发布闸门②配套：安装包不捆绑任何引擎（gallery-dl GPL-3.0 合规 + 安装包体积），首启在线引导下载
  // win/mac 均五件套（yt-dlp/gallery-dl/ffmpeg/bili-probe/whisper）到 userData/engines；
  // 已有好引擎不重复下载，离线失败逐引擎显形（下方 toast 带引擎名与错因）
  // Mac 残留清理（v0.3.10 受害用户）：旧版更新链路在 Mac 上误下载过 Windows PE 二进制
  // （engines 目录里的 *.exe，Mac 无法执行，纯垃圾 ~30MB）。命名修复后更新通道不再产生，清一次
  if (process.platform === 'darwin') {
    try {
      for (const f of fs.readdirSync(enginesDir)) {
        if (f.toLowerCase().endsWith('.exe')) { try { fs.unlinkSync(path.join(enginesDir, f)); console.log('[boot] mac 清理误装的 Windows 引擎残留:', f); } catch (e) {} }
      }
    } catch (e) {}
  }
  // 引擎引导重试（2026-12-09 实锤）：boot 只跑一次，早高峰网络抖动/清单瞬断后用户当天再无
  // 自愈机会（只能重启）——改为失败后 60s/120s 自动重试两轮（ensureEngines 自带缺失检测，
  // 重试只补缺的件，已装好的一律跳过）；最终仍失败才提示，提示里带具体引擎与错因
  // 启动卡顿修复：延后到首屏加载后 2.5s 再探活/下载（旧实现 createWindow
  // 之前就 spawn 五引擎 --version + whisper 全集哈希，与首屏渲染抢 CPU/杀软扫描）
  deferBoot(() => { (async () => {
    await _engineProxyReady.catch(() => {});   // setProxy 落地后才开始首启下载
    let last = null;
    for (let i = 0; i < 3; i++) {
      if (i > 0) await new Promise(r => setTimeout(r, (i === 1 ? 60 : 120) * 1000));
      try {
        last = await enginesBoot.ensureEngines(enginesDir, (name, received, total) => {   // P1-10 落 userData/engines（win/mac 一致）
          // boot 引擎下载进度 → 复用 engine:progress 通道（UI 引擎卡在视野用行内条，不在视野落全局 chip）
          // 2026-12-15 真机修复：ensureEngines 回报逻辑名（yt-dlp/whisper…），设置页行 id
          // 用 checkAll 的引擎名（win: yt-dlp.exe/whisper-cli.exe…）——不对齐则 win 行内条
          // 永不亮、进度只落 chip，下载完列表仍显示「未安装」，像没自动安装。
          const engine = process.platform === 'win32' ? (name === 'whisper' ? 'whisper-cli.exe' : name + '.exe') : name;
          if (win && !win.isDestroyed()) win.webContents.send('engine:progress', { engine, received, total, pct: total ? Math.round(received / total * 100) : null, boot: true });
        }, { bundledDir: binDir() });   // 复审第二批 P2：坏 userData 副本隔离后回退随包好版（全部引擎自愈）
        if (win && !win.isDestroyed()) win.webContents.send('engine:progress', { engine: '_boot_clear', done: true });   // boot 结束清全局 chip
      }
      catch (e) { last = { ok: false, boot: String(e.message || e).slice(0, 120) }; continue; }
      // Linux 等不支持的平台 ensureEngines 返回 {skip:true}（无 ok 字段）——直接当成功收场，
      // 别空转重试 3 分钟再弹「下载失败（空原因）」的误导 toast
      if (last && (last.ok || last.skip)) {
        if (last.healed && last.healed.length) toastMsg('已隔离损坏的本地引擎副本（' + last.healed.join('、') + '），已回退备用版本');
        if (last.installed && last.installed.length) {
          log.info('boot', 'engines installed: ' + last.installed.join(', '));
          console.log(`[boot] ${process.platform} engines installed:`, last.installed.join(', '));
          toastMsg('首次运行：已下载必需组件 ' + last.installed.join('、') + '，功能全部可用');
        }
        return;
      }
    }
    const bad = last ? Object.keys(last).filter(k => !['ok', 'installed', 'fresh', 'skip', 'healed'].includes(k)).map(k => k + ': ' + last[k]).join('; ') : '未知原因';
    console.warn('[boot] engines fail after retries:', bad);
    toastMsg('组件联网下载失败（' + bad.slice(0, 80) + '）。重启软件可重试；也可到 设置 → 下载引擎 手动更新对应引擎，或「从本地文件安装」');
  })(); }, 2500);

  // 引擎自检
  ipcMain.handle('engine:probe', async () => runEngine(enginesDir, binDir()));

  // 手动导入引擎（下载兜底：自动源全挂时，用户从官方页手动下载后本地安装）
  // 审查第二批 P2：引擎枚举（只许五件、落点写死）、zip 仅 win ffmpeg 且过 pin 哈希、
  // keepSource 不删用户原文件、回传 sha256/pin 命中如实明示
  ipcMain.handle('engine:pickLocal', async (e, { engine }) => {
    const spec = enginesBoot.localEngineSpec(engine);
    if (!spec) return { ok: false, reason: '引擎不在枚举内（只许 ' + enginesBoot.LOCAL_ENGINE_BASES.join(' / ') + '）' };
    const r = await dialog.showOpenDialog(win, {
      title: '选择引擎文件（' + spec.file + (spec.zipOk ? '；ffmpeg 可选官方 zip 包' : '') + '）',
      filters: [{ name: '引擎文件', extensions: spec.zipOk ? ['exe', 'zip'] : ['exe', '*'] }],
      properties: ['openFile'],
    });
    if (r.canceled || !r.filePaths[0]) return { ok: false, reason: '已取消' };
    try {
      const out = await enginesBoot.installLocalEngine({ engine, src: r.filePaths[0], destDir: enginesDir });   // P1-10 手动导入同落 userData/engines
      if (out.ok) log.info('engine', `本地导入 ${spec.file} sha256=${String(out.sha256 || '').slice(0, 12)}… pin=${out.pinMatch === null ? 'n/a' : out.pinMatch}`);
      return out;
    } catch (e2) { return { ok: false, reason: String(e2.message || e2) }; }
  });

  // 引擎更新（风控对抗第一防线）
  ipcMain.handle('engine:checkUpdate', async () => autoupdate.checkAll());
  // P2 第五批①：清单驱动引擎（bili-probe/whisper/Win ffmpeg）走
  // engines_boot.updateManifestEngine 整套换装（staging 校验+备份+
  // 探测回滚）；yt-dlp/gallery-dl/mac ffmpeg 走 autoupdate 单文件通道。
  // src 必须来自主进程 checkAll 受信清单，渲染层只传意图（R1.6）。
  const MANIFEST_ENGINES = ['bili-probe', 'bili-probe.exe', 'whisper', 'whisper-cli.exe', 'ffmpeg.exe'];
  async function applyEngineUpdateTrusted(u, src, onProgress, allowDowngrade) {
    if (MANIFEST_ENGINES.includes(u.engine) || src.files || src.zip) {
      return enginesBoot.updateManifestEngine(u.engine, src, enginesDir,
        (eng, received, total) => onProgress(received, total),
        { localVersion: u.local || null, allowDowngrade: allowDowngrade === true });
    }
    return autoupdate.updateEngine(u.engine, src.url, onProgress, src.sha256 || '', {
      channel: 'stable', targetVersion: src.version || null,
      localVersion: u.local || undefined, allowDowngrade: allowDowngrade === true,
    });
  }
  ipcMain.handle('engine:applyUpdate', async (e, { engine, channel, allowDowngrade }) => {
    // R1.6 供应链收口（2026-11-29）：渲染层只传「更新哪个引擎哪个通道」的意图——
    // url/sha256 以主进程 checkAll 受信清单为准，不再信任渲染层回传（清单劫持时可诱导装任意 exe）
    if (!engine) return { ok: false, reason: '缺少引擎名' };
    const onProgress = (received, total) => {
      if (win && !win.isDestroyed()) win.webContents.send('engine:progress', { engine, received, total, pct: total ? Math.round(received / total * 100) : null });
    };
    let src, localVersion = null;
    try {
      const list = await autoupdate.checkAll();
      if (!list || !list.length) throw new Error('引擎清单不可得');
      const u = list.find(x => x.engine === engine);
      if (!u) throw new Error('清单中无 ' + engine);
      localVersion = u.local || null;
      src = channel === 'dev' ? u.dev : (u.stable || { url: u.url, sha256: '' });
      if (!src || !src.url) throw new Error(channel === 'dev' ? 'dev 通道清单不可得（无 dev 构建）' : 'stable 清单不可得');
    } catch (err) {
      return { ok: false, reason: '拒绝更新：受信清单获取失败（' + (err.message || err) + '）' };
    }
    try {
      // ok:true 必须带上：渲染层以 r.ok 判成败——以前裸返 updateEngine 结果（无 ok 字段），
      // 更新成功也报「引擎更新失败：未知原因」（实测实锤：重启后才发现其实装上了）
      // dev 通道只有 yt-dlp/gallery-dl（autoupdate 单文件）；stable 按
      // 引擎分发（清单引擎整套换装）。防降级双闸两路同口径，
      // allowDowngrade 只认渲染层回退确认后的显式 true。
      const r = channel === 'dev'
        ? await autoupdate.updateEngine(engine, src.url, onProgress, src.sha256 || '', {
            channel: 'dev', targetVersion: src.version || null,
            localVersion: localVersion || undefined, allowDowngrade: allowDowngrade === true,
          })
        : await applyEngineUpdateTrusted({ engine, local: localVersion }, src, onProgress, allowDowngrade === true);
      return { ok: true, ...r };
    } catch (err) {
      return { ok: false, reason: err.message || String(err) };
    } finally {
      if (win && !win.isDestroyed()) win.webContents.send('engine:progress', { engine, done: true });
    }
  });

  // ===== 引擎自动更新：启动 5 分钟后 + 每 24 小时，仅在队列空闲时静默更新 =====
  async function engineAutoUpdateOnce() {
    if (process.platform !== 'win32') return;   // mac 静默自动更新未开启（手动通道五引擎齐全，见 checkAll）
    if (settings.get().engineAutoUpdate === false) return;
    const busy = queue.active > 0 || [...queue.items.values()].some(x => ['queued', 'downloading'].includes(x.status));
    if (busy) return;
    const list = await autoupdate.checkAll().catch(() => null);
    if (!list) return;
    for (const u of list.filter(x => x.needUpdate)) {
      // 防降级：本地是 dev 构建（1.33.0-dev / nightly / master）绝不被自动换回稳定版——
      // dev 是用户主动选的，自动更新只负责稳定通道（0.2.7 双通道后 needUpdate 是字符串不等，dev 本地会误报）
      if (autoupdate.isDevVer(u.local)) continue;
      // 只有稳定版确实比本地新才动（本地 dev→稳定 由用户在设置页手动选）
      const c = autoupdate.cmpVer(u.remote, u.local);
      if (c === null || c <= 0) continue;
      try {
        // P2 第五批①：自动更新同走分发（清单引擎整套换装，失败保留旧版）；
        // 上方 cmpVer 严格新版闸保证自动更新永不降级/同版同步
        const r = await applyEngineUpdateTrusted(u, u.stable || { version: u.remote, url: u.url, sha256: '' }, (received, total) => {
          if (win && !win.isDestroyed()) win.webContents.send('engine:progress', { engine: u.engine, received, total, pct: total ? Math.round(received / total * 100) : null });
        }, false);
        if (r.probeError) throw new Error(r.probeError);   // 探测失败已回滚，静默下轮再试、不谎报已更新
        toastMsg(`${u.engine.replace('.exe', '')} 引擎已自动更新 → ${r.newVersion}`);
      } catch (e) {
        // 静默失败下轮再试，但日志显形；done 在 finally 必发（旧实现失败
        // 不发 done，右下角进度卡永久挂着像还在下载）
        log.warn('engine', '引擎自动更新失败 ' + u.engine + ': ' + String(e && e.message).slice(0, 160));
      } finally {
        if (win && !win.isDestroyed()) win.webContents.send('engine:progress', { engine: u.engine, done: true });
      }
    }
  }
  setTimeout(() => { engineAutoUpdateOnce(); setInterval(() => engineAutoUpdateOnce(), 24 * 3600 * 1000); }, 5 * 60 * 1000);

  // ===== 软件自身更新（手动检查 + 启动自动检查）=====
  function cmpVer(a,b){ return _cmpVer(a,b); }
  async function appCheckUpdate() {
    const r = await appCheckUpdateInner().catch(e => ({ ok: false, reason: '检查失败：' + String((e && e.message) || e).slice(0, 120) }));
    // 上次检查落盘（设置页更新卡常驻显示）+ 更新就绪态同步托盘；落盘失败不拖垮检查结论
    try { settings.set({ appUpdateLastCheckAt: Date.now(), appUpdateLastResult: r.ok ? (r.hasUpdate ? '发现新版本 ' + r.version : '已是最新（' + r.current + '）') : ('检查失败：' + String(r.reason || '未知原因').slice(0, 80)) }); } catch (e) {}
    _updateReady = (r.ok && r.hasUpdate) ? { version: r.version, current: r.current } : null;
    if (_refreshTray) _refreshTray();
    return { ...r, lastCheckAt: settings.get().appUpdateLastCheckAt || null };
  }
  async function appCheckUpdateInner() {
    let updateUrl = settings.get().updateUrl || UPDATE_URL_PRESET;
    // 双清单（2026-12-04）：mac 拉独立 update-mac.json（同私钥同 canonical 签名）——
    // update.json 的 url/sha256 指 exe，mac 直接用会下错包；mac 块若混进 update.json
    // 又不进签名 = dmg 地址可被篡改指向恶意包（RCE），独立清单最干净
    if (process.platform === 'darwin') updateUrl = updateUrl.replace(/update\.json(\?|$)/, 'update-mac.json$1');
    if (!updateUrl) return { ok: false, reason: '未配置更新源（设置页填写 updateUrl 后可用）' };
    // cache-busting：Pages/Fastly 有 10 分钟 CDN 缓存，修正清单后旧哈希可能被节点续命——
    // 带 _t 参数强制回源（0.2.15 哈希事故教训：线上改对了，用户拉到的还是缓存旧值）
    const bust = (updateUrl.includes('?') ? '&' : '?') + '_t=' + Date.now();
    // 清单多源（2026-12-15）：Pages 直连不通自动切 jsdelivr 国内 CDN
    // 同仓库镜像；清单 Ed25519 验签在下方不变，镜像只作传输改不了内容。
    // 自定义更新源不展开镜像（pagesCandidates 原样返回单源）。
    let j = null, lastErr = null;
    const _ds = require('./lib/download_source');
    for (const cand of _ds.pagesCandidates(updateUrl)) {
      const _t0 = Date.now();
      // 健康记账：死/慢源下轮自动降序。自定义更新源 prefixOf 返回 null
      // （不属于任何已知镜像前缀）——跳过记账，勿把用户自有源记进镜像
      // （注意 '' 是 github 直连的合法健康键，判空须用 != null 不能用真值）
      // 健康表污染排序（lib 侧改 null 语义，main 侧判空配合）。
      try { j = await autoupdate.getJsonPublic(cand + bust); const _p = _ds.prefixOf(cand); if (_p != null) _ds.recordProbeSuccess(_p, Date.now() - _t0); break; }
      catch (e) { lastErr = e; const _p = _ds.prefixOf(cand); if (_p != null) _ds.recordFailure(_p); }
    }
    if (!j) throw lastErr || new Error('更新清单拉取失败（直连+国内镜像均不通）');
    const remote = j.version;
    if (!remote) return { ok: false, reason: '更新源格式错误（需要 {"version":"x.y.z","url":"安装包下载地址"}）' };
    // 发布闸门③：更新清单必须带 Ed25519 签名，验证失败一律拒绝（防更新通道劫持 = 持久化 RCE）
    const vd = updateSign.verifyDetailed(j);
    if (!vd.ok) return { ok: false, reason: vd.reason };   // legacy 过期/清单过期/签名不符分别显形（P2 第五批③）
    // P1③：mac 清单架构闸——双架构清单取本机条目，单架构清单 arch 与
    // process.arch 不一致（或无法判定）拒绝并显形，防错架构 bundle 替换变砖
    const sel = updateSign.selectUpdateBuild(j, process.platform === 'darwin' ? process.arch : null);
    if (!sel.ok) { _verifiedUpdate = null; return { ok: false, reason: sel.reason }; }
    // 验签通过的清单留存在主进程，安装路径只信这份，不信渲染层回传参数
    const hasUpdate = cmpVer(remote, app.getVersion()) > 0;
    if (hasUpdate) {
      // P2 第五批②：检查路径只读 highestSeen，绝不落盘新版本——坏版
      // 仅被检查过就撤回时，修复版不得被防重放闸挡住。落盘只发生在
      // app:applyUpdate 安装提交点。存量毒化文件（highestSeen>当前，
      // 必是见过没装上）对账回退清除并自愈落盘。
      const highestFile = path.join(app.getPath('userData'), 'update-highest.json');
      let highestSeen = null; try { highestSeen = JSON.parse(fs.readFileSync(highestFile, 'utf-8')).version; } catch(e) {}
      const ar = updateSign.checkAntiRollback(j, { currentVersion: app.getVersion(), highestSeen });
      if (!ar.ok) { _verifiedUpdate = null; return { ok: false, reason: ar.reason }; }
      if (highestSeen && ar.highestSeen !== highestSeen) {
        try { atomicWrite(highestFile, JSON.stringify({ version: ar.highestSeen })); }
        catch(e) { log.warn('update', 'highestSeen 对账回退落盘失败: ' + e.message); }
      }
    }
    _verifiedUpdate = hasUpdate ? { version: remote, url: sel.url || '', sha256: sel.sha256 || '', arch: sel.arch || null } : null;
    return { ok: true, hasUpdate, version: remote, current: app.getVersion(), url: sel.url || '', notes: j.notes || '', page: j.page || '', sha256: sel.sha256 || '', arch: sel.arch || null };
  }
  function toastMsg(msg) {
    if (win && !win.isDestroyed()) win.webContents.send('toast:event', { msg });
  }
  ipcMain.handle('app:version', () => app.getVersion());
  // UI v4：Win 自绘标题栏窗口控制（最小化/最大化还原/关闭）
  ipcMain.handle('win:ctrl', (e, act) => {
    if (!win || win.isDestroyed()) return;
    if (act === 'min') win.minimize();
    else if (act === 'max') { win.isMaximized() ? win.unmaximize() : win.maximize(); }
    else if (act === 'close') win.close();
  });
  ipcMain.handle('app:checkUpdate', () => appCheckUpdate());
  // 下载新版安装包 → 静默安装到当前目录 → 自动重启（NSIS /S /D=）
  // url/sha256 一律取自主进程留存验签后的清单，忽略渲染层回传（防渲染层失守被静默装包）
  let _verifiedUpdate = null;
  // P2 第五批②：highestSeen 只在安装提交成功后落盘（mac bundle 替换
  // 完成 / Win 安装器已起跑）；安装最终失败时下次检查对账回退清除，
  // 坏版撤回后的修复版不被挡。
  function persistInstalledHighest(version) {
    try {
      const f = path.join(app.getPath('userData'), 'update-highest.json');
      let prev = null; try { prev = JSON.parse(fs.readFileSync(f, 'utf-8')).version; } catch(e) {}
      atomicWrite(f, JSON.stringify({ version: updateSign.recordInstalledHighest({ installedVersion: version, highestSeen: prev }) }));
    } catch(e) { log.warn('update', 'highestSeen 安装后落盘失败: ' + e.message); }
  }
  ipcMain.handle('app:applyUpdate', async () => {
    // 安装前强制重新拉一次清单：_verifiedUpdate 是内存变量，app 长期驻留托盘时
    // 会拿着发版当天之前的旧清单去校验新 exe——线上改对了也照样报「哈希校验失败」
    //（0.2.0 用户实锤：今天上午拉的清单，下午修好线上后没重启就点安装，永远失败）
    let _chk; try { _chk = await appCheckUpdate(); } catch (e) { _verifiedUpdate = null; return { ok: false, reason: '刷新更新清单失败（' + String(e.message || e).slice(0, 80) + '），请检查网络后重试' }; }
    if (!_chk || !_chk.ok || !_chk.hasUpdate || cmpVer(_chk.version, app.getVersion()) <= 0) { _verifiedUpdate = null; return { ok: false, reason: '无可用新版本或更新清单已过期，已拒绝降级安装' }; }
    const mu = _verifiedUpdate;
    if (!mu || !mu.url) return { ok: false, reason: '请先在设置页检查更新' };
    if (!mu.sha256) return { ok: false, reason: '更新清单未带 sha256，已拒绝安装（完整性无法验证）' };
    if (queue.active > 0 || [...queue.items.values()].some(x => ['queued', 'downloading'].includes(x.status)))
      return { ok: false, reason: '队列还有任务，完成或清空后再更新软件' };
    const isMac = process.platform === 'darwin';
    const pkg = isMac ? 'dmg' : 'exe';
    const inst = path.join(os.tmpdir(), 'keepsake-setup-' + Date.now() + '.' + pkg);
    // 下载进度透传（2026-12-09 统一进度条：百 MB 安装包下载不再黑箱）
    const onProg = (received, total) => {
      if (win && !win.isDestroyed()) win.webContents.send('app:update-progress', { received, total, pct: total ? Math.round(received / total * 100) : null });
    };
    try {
      // expectSha 进竞速：镜像给坏包在下载内判失败自动换源，不等整包下完
      await autoupdate.downloadPublic(mu.url, inst, onProg, { expectSha: mu.sha256 });
    } finally {
      if (win && !win.isDestroyed()) win.webContents.send('app:update-progress', { done: true });
    }
    const size = fs.existsSync(inst) ? fs.statSync(inst).size : 0;
    if (size < 10 * 1024 * 1024) { try { fs.unlinkSync(inst); } catch (e2) {} return { ok: false, reason: '安装包异常（' + Math.round(size / 1048576) + 'MB），已取消' }; }
    // 魔数校验：镜像/被墙网络把网页当文件返回时（200+大 HTML），
    // 明确报「下载到的是网页」而不是误导性的哈希不符。win=PE(MZ)，mac=dmg(koly 尾块)
    if (isMac) {
      const tail = Buffer.alloc(512);
      const fd = fs.openSync(inst, 'r'); fs.readSync(fd, tail, 0, 512, size - 512); fs.closeSync(fd);
      if (tail.toString('ascii', 0, 4) !== 'koly') { try { fs.unlinkSync(inst); } catch (e2) {} return { ok: false, reason: '下载到的不是 dmg 安装包（可能被网络拦截/重定向到网页），已取消' }; }
    } else {
      const mz = Buffer.alloc(2);
      const fd = fs.openSync(inst, 'r'); fs.readSync(fd, mz, 0, 2, 0); fs.closeSync(fd);
      if (mz.toString('hex') !== '4d5a') { try { fs.unlinkSync(inst); } catch (e2) {} return { ok: false, reason: '下载到的不是安装包（可能被网络拦截/重定向到网页），已取消' }; }
    }
    // 发布闸门③：安装包 sha256 与签名清单核对，不一致即销毁。
    // 报错必须带「期望/实得」哈希——排查更新问题最需要的就是实得值（0.2.15 事故教训：
    // 没有实得哈希，同一个报错可能是清单错/下载错/缓存错三种原因，排查绕一大圈）
    if (!(await updateSign.sha256ok(inst, mu.sha256))) {   // sha256ok 为流式 async 版，与签名清单核对
      const got = await autoupdate.sha256File(inst);
      try { fs.unlinkSync(inst); } catch (e2) {}
      return { ok: false, reason: '安装包哈希校验失败（期望 ' + String(mu.sha256).slice(0, 12) + '…，实得 ' + String(got).slice(0, 12) + '…）——多为缓存了旧更新清单，请完全退出应用重新打开后再试，或到 GitHub 页手动下载安装包' };
    }
    if (isMac) {
      // mac 安装：hdiutil 挂载 → ditto 替换 app bundle → 重启。无 NSIS/Sparkle（ad-hoc 签名下
      // Squirrel.Mac 不可用），自实现替换式更新；完整性由上方 sha256 闸门保证。
      // API 下载不加 quarantine xattr，替换出的新 app 不触发 Gatekeeper 全屏拦截（比手动下载省右键步骤）
      if (!app.isPackaged) return { ok: false, reason: '开发模式不执行更新' };
      const bundle = process.execPath.split('/Contents/')[0];   // /Applications/Keepsake.app
      if (!bundle || !bundle.endsWith('.app') || !fs.existsSync(bundle))
        return { ok: false, reason: '未找到应用安装目录（' + (bundle || '空') + '），请手动安装 dmg' };
      const mnt = path.join(os.tmpdir(), 'keepsake-mnt-' + Date.now());
      fs.mkdirSync(mnt, { recursive: true });
      // 夜审计⑧⑨：hdiutil/ditto 带超时+排空（旧实现挂死则更新永不结算）
      const run = async (cmd, args) => {
        const r = await runSpawn(cmd, args, { timeoutMs: 10 * 60 * 1000 });
        if (r.code !== 0) throw new Error(cmd + ' exit ' + r.code + (r.timedOut ? '（超时）' : ''));
      };
      try { await run('hdiutil', ['attach', inst, '-nobrowse', '-readonly', '-mountpoint', mnt]); }
      catch (e) { try { fs.unlinkSync(inst); } catch (e2) {} return { ok: false, reason: '挂载安装镜像失败（' + String(e.message || e).slice(0, 60) + '）' }; }
      let apps;
      try { apps = fs.readdirSync(mnt).filter(n => n.endsWith('.app')); } catch (e) { apps = []; }
      if (!apps.length) {
        run('hdiutil', ['detach', mnt, '-force']).catch(() => {});
        try { fs.unlinkSync(inst); } catch (e2) {}
        return { ok: false, reason: 'dmg 内未找到 .app，安装包内容异常' };
      }
      const srcApp = path.join(mnt, apps[0]);
      const parent = path.dirname(bundle);
      const name = path.basename(bundle);
      // P3 .old 累积：清扫历次更新残留的同名 .old-<ts>（当前运行版已
      // 确认可用，旧副本无回滚价值）；范围严格限定同目录同名模式。
      try {
        for (const f of fs.readdirSync(parent)) {
          if (new RegExp('^' + name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&') + '\\.(old|new)-\\d+$').test(f))   // 夜审计⑨ staging 残留一并清扫
            fs.rmSync(path.join(parent, f), { recursive: true, force: true });
        }
      } catch (e) {}
      // 夜审计⑨：staging 两段式替换（lib/mac_update）——ditto 先拷到
      // .new-<ts> 并校验结构，成功才 rename 替换；中途失败旧版原样不动，
      // 不再留半成品 bundle 谎报已回滚。
      const inst2 = await macUpdate.installMacBundle({ srcApp, bundle, run });
      if (!inst2.ok) {
        run('hdiutil', ['detach', mnt, '-force']).catch(() => {});
        return { ok: false, reason: inst2.reason };
      }
      const bak = inst2.bak;
      run('hdiutil', ['detach', mnt, '-force']).catch(() => {});
      persistInstalledHighest(mu.version);   // bundle 已替换成功=安装提交点
      // P3 清理改 detached 子进程延迟删除：旧 setTimeout 30s 在 app.quit
      // 后随进程被杀，.old 每更新累积一份完整 app。路径经 argv 传递不拼 shell。
      try {
        spawn('/bin/sh', ['-c', 'sleep 30; rm -rf -- "$1"; rm -f -- "$2"', 'keepsake-cleanup', bak, inst],
          { detached: true, stdio: 'ignore' }).unref();
      } catch (e) {}
      setTimeout(() => { spawn('open', [bundle], { detached: true, stdio: 'ignore' }).unref(); app.quit(); }, 1500);
      return { ok: true, restarting: true };
    }
    // NSIS /D= 必须不带引号（含空格目录也裸写），改用 shell 串拼装——
    // P3 shell 拼接守卫：路径含 cmd 元字符（& ^ % | < > " 换行）时
    // 引号也救不了（%VAR% 展开/& 分隔），拒绝自动更新改手动安装。
    const dir = path.dirname(process.execPath).replace(/[\\"]+$/, '');
    if (/[&^%|<>"\r\n]/.test(inst) || /[&^%|<>"\r\n]/.test(dir))
      return { ok: false, reason: '安装路径含特殊字符，自动更新已取消——请手动运行安装包：' + inst };
    const child = spawn(`"${inst}" /S /D=${dir}`, { detached: true, stdio: 'ignore', shell: true });
    // P3 查失败：确认安装器真起跑（spawn 成功且 800ms 内未异常退出）
    // 才记已安装并退出；起跑失败如实返回、不退出、不记账。
    const started = await new Promise(resolve => {
      let settled = false;
      const done = v => { if (!settled) { settled = true; resolve(v); } };
      child.on('error', e => done({ ok: false, reason: String(e.message || e) }));
      child.on('exit', code => { if (code !== 0) done({ ok: false, reason: '安装器退出码 ' + code }); });
      setTimeout(() => done({ ok: true }), 800);
    });
    if (!started.ok) return { ok: false, reason: '安装器未能启动（' + started.reason + '）——请手动运行安装包：' + inst };
    child.unref();
    persistInstalledHighest(mu.version);   // 安装器已起跑=安装提交点（失败残留靠对账回退）
    setTimeout(() => app.quit(), 1500);   // 给安装器起跑时间后退出
    return { ok: true };
  });
  // P2 第四批①：settings.set 落盘失败回滚并带 _saveOk:false——旧 handler
  // 一律回 {ok:true}，渲染层 toast 谎报成功（磁盘满/只读保护时设置根本
  // 没存上）。统一经此传播失败，成功才报成功。
  function settingsSaveResult(r, extra) {
    if (r && r._saveOk === false)
      return { ok: false, reason: '保存失败：' + (r._saveError || '磁盘写入失败') + '——检查磁盘空间与权限后重试（改动未生效）' };
    return { ok: true, ...(extra || {}) };
  }
  // 更新源配置（只许写 updateUrl 字段，防 renderer 被攻破时改其它配置）
  ipcMain.handle('settings:setUpdateUrl', (e, { url }) => {
    const u = String(url || '').trim();
    // P2：updateUrl 只收 https（http 仅 localhost），与迁移包导入同口径；空串=清空回预置源
    if (u && !settings.isHttpsOrLocalhost(u)) return { ok: false, reason: '更新源须为 https 地址（http 仅限 localhost），未保存' };
    return settingsSaveResult(settings.set({ updateUrl: u }));
  });
  ipcMain.handle('settings:setEngineAuto', (e, { on }) => settingsSaveResult(settings.set({ engineAutoUpdate: !!on })));
  // 下载源选择（引擎下载+软件更新共用）：auto 直连优先镜像兜底 / direct 只直连 / mirror 国内镜像优先
  ipcMain.handle('settings:setDownloadSource', (e, { mode }) => {
    const ds = require('./lib/download_source');
    const m = ds.normalize(mode);
    const r = settingsSaveResult(settings.set({ downloadSource: m }));
    if (r && r.ok !== false) ds.setMode(m);
    return { ...r, downloadSource: m };
  });
  // 下载源可用性（设置页展示+手动检测）：三通道共用健康注册表
  ipcMain.handle('settings:mirrorStatus', () => require('./lib/download_source').mirrorStatus());
  ipcMain.handle('settings:probeMirrors', async () => {
    await _engineProxyReady.catch(() => {});
    return require('./lib/download_source').probeMirrors(_engineFetchImpl);
  });
  // 开机自启动（用户反馈）：settings.autoStart → 系统 login item。
  // dev 下 process.execPath 是 electron.exe，注册了也没意义 → 只记设置不注册（诚实返回）
  function applyAutoStart() {
    if (!app.isPackaged) return;
    try { app.setLoginItemSettings({ openAtLogin: !!settings.get().autoStart, path: process.execPath, args: [] }); }
    catch (e) { console.warn('[autostart]', e.message); }
  }
  applyAutoStart();
  ipcMain.handle('settings:setAutoStart', (e, { on }) => {
    const _sr = settings.set({ autoStart: !!on });
    if (_sr._saveOk === false) return settingsSaveResult(_sr);
    applyAutoStart();
    if (!app.isPackaged) return { ok: true, openAtLogin: false, dev: true };
    const cur = app.getLoginItemSettings();
    return { ok: cur.openAtLogin === !!on, openAtLogin: cur.openAtLogin };
  });
  // 通知设置：on=是否弹下载完成通知；mode=each 单项即通知 / batch 全部完成后统一通知
  ipcMain.handle('settings:setNotify', (e, { on, mode }) => {
    return settingsSaveResult(settings.set({ notifyDone: on !== false, notifyMode: mode === 'batch' ? 'batch' : 'each' }));
  });
  // 远程推送设置（2026-12-04 通知渠道增强）：token/webhookUrl 由 settings 落盘加密（enc:v1:），内存明文
  ipcMain.handle('settings:setNotifyRemote', (e, cfg = {}) => {
    const cur = settings.get().notifyRemote || {};
    const next = {
      enable: !!cfg.enable,
      channel: ['serverchan', 'pushplus', 'webhook'].includes(cfg.channel) ? cfg.channel : cur.channel || 'serverchan',
      // 复审 P2：token 输入不回显——空串/未传=未改动保留现值（及 settings 保留密文），
      // 只有显式 clearToken 才传 null 真正清空；webhook 同理（掩码/空串保留，clearWebhook 清空）
      token: cfg.clearToken ? null : (typeof cfg.token === 'string' && cfg.token.trim() ? cfg.token.trim() : (cur.token || '')),
      webhookUrl: cfg.clearWebhook ? null : ((typeof cfg.webhookUrl === 'string' && cfg.webhookUrl.trim() && !cfg.webhookUrl.includes('…')) ? cfg.webhookUrl.trim() : (cur.webhookUrl || '')),
      events: { ...(cur.events || {}) },
    };
    for (const k of ['gone', 'subNew', 'queueDone', 'subPaused']) if (cfg.events && cfg.events[k] !== undefined) next.events[k] = !!cfg.events[k];
    return settingsSaveResult(settings.set({ notifyRemote: next }));
  });
  ipcMain.handle('notify:testPush', () => notify.testPush({ settings, secure, log }));
  // #70① 磁盘挂起阈值设置（0=关闭检测）
  ipcMain.handle('settings:setMinFree', (e, { mb }) => {
    const mbN = Math.max(0, Math.floor(Number(mb) || 0));
    const _sr = settings.set({ minFreeMB: mbN });
    if (_sr._saveOk === false) return settingsSaveResult(_sr);   // 落盘失败不热生效，运行时与磁盘保持一致
    configure({ minFreeMB: mbN });   // 热更新必须调模块级 configure——DownloadQueue 实例没有 reconfigure 方法
    return { ok: true, minFreeMB: mbN };
  });
  // 并发数/限速设置（v0.1.9：队列参数进设置页，外部
  // 浏览器登录态：设了浏览器 → 引擎 --cookies-from-browser 直读（免导出 cookies.txt）；清空回落 cookies.txt
  ipcMain.handle('settings:setCookieBrowser', (e, { b }) => {
    const r = settings.set({ cookieBrowser: String(b || '') });
    if (r._saveOk === false) return settingsSaveResult(r);   // P2 落盘失败不热生效（运行时与磁盘保持一致）
    setCookieBrowser(r.cookieBrowser);
    subs.setCookieBrowser(r.cookieBrowser);
    // 选了未安装/正在运行的浏览器 → 立刻口头提醒（切完等下载才暴露就太晚了）
    const warning = r.cookieBrowser ? cookieBrowserWarning(r.cookieBrowser) : null;
    if (warning) toastMsg(warning);
    return { ok: true, cookieBrowser: r.cookieBrowser, warning: warning || undefined };
  });
  // B站 线路/CDN 手动选线（#15）：热更新进下载参数（前向兼容钩子，待 yt-dlp 支持 cdn extractor-arg 生效）
  ipcMain.handle('settings:setBiliLine', (e, { line }) => {
    const r = settings.set({ biliLine: String(line || '') });
    if (r._saveOk === false) return settingsSaveResult(r);   // P2 落盘失败不热生效
    setBiliLine(r.biliLine);
    subs.setBiliLine(r.biliLine);
    return settingsSaveResult(r, { biliLine: r.biliLine });
  });
  // 图站任务完成后自动打包 CBZ（漫画归档）
  ipcMain.handle('settings:setCbz', (e, { on }) => {
    const r = settings.set({ autoCbz: !!on });
    if (r._saveOk === false) return settingsSaveResult(r);   // P2 落盘失败不热生效
    setAutoCbz(r.autoCbz);
    return settingsSaveResult(r, { autoCbz: r.autoCbz });
  });
  // 媒体库兼容模式（批次⑥）：开→新下载带 info-json，完成后写 nfo/poster/fanart
  ipcMain.handle('settings:setMediaLib', (e, { on }) => {
    const r = settings.set({ mediaLibMode: !!on });
    if (r._saveOk === false) return settingsSaveResult(r);   // P2 落盘失败不热生效
    setMediaLibMode(r.mediaLibMode);
    return settingsSaveResult(r, { mediaLibMode: r.mediaLibMode });
  });
  // B站弹幕转 ASS（批次⑦，默认开：弹幕不可补采）
  ipcMain.handle('settings:setDanmaku', (e, { on }) => {
    const r = settings.set({ biliDanmaku: !!on });
    if (r._saveOk === false) return settingsSaveResult(r);   // P2 落盘失败不热生效
    setDanmaku(r.biliDanmaku);
    return settingsSaveResult(r, { biliDanmaku: r.biliDanmaku });
  });
  // 自动字幕总开关（S2）：开→新下载默认抓官方字幕，下载后无字幕则本地转写兜底
  ipcMain.handle('settings:setAutoSubtitle', (e, { on }) => {
    const r = settings.set({ autoSubtitle: !!on });
    return settingsSaveResult(r, { autoSubtitle: r.autoSubtitle });
  });
  // 归档后自动 AI 总结（2026-12-02 立项，默认关）：开→新归档有文本源时自动生成 .ai.md
  // 双语字幕保留选项（all/bilingual/zh/original，默认 all 不删文件）
  ipcMain.handle('settings:setSrtKeep', (e, { keep }) => {
    const r = settings.set({ srtKeep: String(keep || 'all') });
    return settingsSaveResult(r, { srtKeep: r.srtKeep });
  });
  ipcMain.handle('settings:setAutoSummary', (e, { on }) => {
    const r = settings.set({ autoSummary: !!on });
    return settingsSaveResult(r, { autoSummary: r.autoSummary });
  });
  // U6 外观设置（theme/accent；layout 留给 U6.2）。渲染层负责即时生效，主进程只持久化
  ipcMain.handle('settings:setUi', (e, ui) => {
    const r = settings.set({ ui: ui || {} });
    return settingsSaveResult(r, { ui: r.ui });
  });
  // ★★#5 剪贴板监听开关（热启停：开=启动轮询，关=停止并丢弃实例）
  ipcMain.handle('settings:setClipboard', (e, { on }) => {
    const r = settings.set({ clipboardWatch: !!on });
    if (r._saveOk === false) return settingsSaveResult(r);   // P2 落盘失败不热生效
    applyClipboardWatch(r.clipboardWatch);
    return settingsSaveResult(r, { clipboardWatch: r.clipboardWatch });
  });
  ipcMain.handle('settings:setQueue', (e, { max, rate }) => {
    const maxN = Math.min(5, Math.max(1, Math.floor(Number(max) || 2)));
    const rateN = Math.min(100, Math.max(0, Math.floor(Number(rate) || 0)));
    const _sr = settings.set({ maxConcurrent: maxN, rateLimitMB: rateN });
    if (_sr._saveOk === false) return settingsSaveResult(_sr);
    configure({ maxConcurrent: maxN, rateLimitMB: rateN });
    try { queue.tick(); } catch (er) {}   // 调大并发立即补位启动排队任务（调小由 tick 自然收敛）
    return { ok: true, maxConcurrent: maxN, rateLimitMB: rateN };
  });
  // 回溯并发数设置（#30：设置页可调，持久化；范围 1-6，默认 3；回溯时实时读取 settings，无需模块级热更新）
  ipcMain.handle('settings:setBackfillParallel', (e, { n }) => {
    const parsed = Number(n);
    const nN = Math.min(6, Math.max(1, Number.isFinite(parsed) ? Math.floor(parsed) : 3));
    const _sr = settings.set({ backfillParallel: nN });
    if (_sr._saveOk === false) return settingsSaveResult(_sr);
    try { drainBackfills(); } catch (er) {}   // 调大后立刻补位，无需等待其他回溯结束或下载队列变化
    return { ok: true, backfillParallel: nN };
  });
  // #70① 数据安全包：导出（用户选路径存 JSON）/ 导入（选文件 → 设置覆盖合并 + 订阅按 URL 合并）
  ipcMain.handle('settings:export', async (e, opts = {}) => {
    try {
      const r = await dialog.showSaveDialog(win, {
        title: '导出 Keepsake 迁移包',
        defaultPath: 'Keepsake-迁移包-' + new Date().toISOString().slice(0, 10) + '.json',
        filters: [{ name: 'Keepsake 迁移包', extensions: ['json'] }],
      });
      if (r.canceled || !r.filePath) return { ok: false, reason: '已取消' };
      const bundle = backup.collect({ liveSettings: settings.get(), flushBefore: () => { try { source.flush(); } catch (e) {} try { source.flushJsonSnapshot(); } catch (e) {} try { subs.flushJsonSnapshot(); } catch (e) {} }, includeSourceIndex: opts.includeSourceIndex !== false, settingsFile: path.join(app.getPath('userData'), 'settings.json'), subsFile: path.join(app.getPath('userData'), 'subs.json'), sourceIndexFile: path.join(app.getPath('userData'), 'source-index.json'), manifestFile: path.join(app.getPath('userData'), 'archive-manifest.json') });
      if (!bundle.ok) return bundle;
      atomicWrite(r.filePath, backup.serializeBundle(bundle.bundle));   // 与 collect 体积估算同一序列化口径   // tmp+rename，磁盘满不再留半截 JSON
      log.info('backup', `导出迁移包 → ${r.filePath}（${bundle.counts.subs} 个订阅）`);
      return { ok: true, file: r.filePath, counts: bundle.counts, bundleBytes: bundle.bundleBytes, ...(bundle.warning ? { warning: bundle.warning } : {}) };   // P2：超限警告透传渲染层
    } catch (e) { return { ok: false, reason: e.message }; }
  });
  ipcMain.handle('settings:import', async () => {
    try {
      const r = await dialog.showOpenDialog(win, {
        title: '导入 Keepsake 迁移包', properties: ['openFile'],
        filters: [{ name: 'Keepsake 迁移包', extensions: ['json'] }],
      });
      if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, reason: '已取消' };
      const MAX_IMPORT_BYTES = backup.MAX_BUNDLE_BYTES;   // P2：与 parseBundle/导出警告同一上限（旧 20MB vs 50MB 自家包被自家拒）
      if (fs.statSync(r.filePaths[0]).size > MAX_IMPORT_BYTES) return { ok: false, reason: '迁移包超过 ' + Math.round(MAX_IMPORT_BYTES / 1048576) + 'MB 上限，已拒绝' };
      const _pb = backup.parseBundle(fs.readFileSync(r.filePaths[0], 'utf-8')); if (!_pb.ok) return { ok:false, reason:_pb.reason }; const bundle = _pb.bundle;
      // 导入前明示影响面（覆盖设置项数 / 订阅数 / AI 密钥），用户确认才执行
      const bs = (bundle && bundle.settings) || {};
      const pendingKeys = backup.SETTINGS_KEYS.filter(k => bs[k] !== undefined && bs[k] !== null && bs[k] !== '');
      const pendingSubs = Array.isArray(bundle.subs) ? bundle.subs.filter(x => x && typeof x === 'object' && (String(x.url || '').trim() || (x.kind === 'weread' && x.mpId))).length : 0;   // P3 公众号订阅计入披露
      const pendingIndex = bundle.sourceIndex && typeof bundle.sourceIndex === 'object' ? Object.keys(bundle.sourceIndex).length : 0;
      const pendingManifest = bundle.sourceManifest && typeof bundle.sourceManifest === 'object' ? Object.keys(bundle.sourceManifest).length : 0;
      const mb = await dialog.showMessageBox(win, {
        type: 'warning',
        title: '确认导入迁移包',
        message: `将覆盖 ${pendingKeys.length} 项设置${pendingKeys.includes('aiUrl') || pendingKeys.includes('aiKey') ? '（含 AI 接口地址/密钥）' : ''}，并合并 ${pendingSubs} 个订阅。`,
        detail: '订阅增量状态与删帖记录随包恢复（已有订阅合并增量、不重复添加）；AI Key 不随包迁移（请重填）；包内可能含订阅清单、本地路径、归档标题与原文案，请勿分享给他人。'
        + (pendingIndex || pendingManifest ? `\n来源索引 ${pendingIndex} 条、归档清单 ${pendingManifest} 个档案将合并恢复（本机已有保留）。` : '')
        + (bs.aiUrl ? `\nAI 接口：${settings.get().aiUrl || '(未设置)'} → ${bs.aiUrl}（变更后将清空本机 AI Key）` : '')
        + (bs.outDir ? `\n下载目录：${settings.get().outDir} → ${bs.outDir}（仅接受已存在目录）` : '')
        // P2：敏感设置逐项披露新旧值（代理/更新源/bridge/mcp/自启/剪贴板/Cookie 浏览器），确认才覆盖
        + (() => { const pv = backup.sensitiveImportPreview(bs, settings.get());
            return pv.length ? '\n\n敏感设置将被覆盖（当前 → 导入后）：\n' + pv.map(x => `· ${x.label}：${x.from} → ${x.to}`).join('\n') : ''; })(),
        buttons: ['取消', '导入'],
        defaultId: 0, cancelId: 0, noLink: true,
      });
      if (mb.response !== 1) return { ok: false, reason: '已取消' };
      const setterErrors = [];   // settingsSetter 内校验失败的键经此上报（apply 的 errors 数组此时还没返回）
      subs.beginBatch();   // P2 第四批⑨：导入期订阅只标脏，整包合并后单次落盘（旧逐条全量落盘 O(n²) 冻结主进程）
      const needRestart = [];    // 复审第二批 P2：导入后无法热生效的项明示需重启，不再 toast 谎报全生效
      let droppedOutDir = false;
      const out = await backup.apply(bundle, {
        currentSettings: settings.get(),   // P2 mcpTools 保守合并需本机禁用状态（不静默重启用写工具）
        settingsSetter: async patch => {
          const p = { ...patch };
          // outDir 导入前先过目录校验，失败剔除该键（不写坏目录）
          if (p.outDir !== undefined) {
            if (!fs.existsSync(p.outDir) || !fs.statSync(p.outDir).isDirectory()) { delete p.outDir; droppedOutDir = true; setterErrors.push('outDir: 目录不存在，已保留当前下载目录'); }
            else { const v = settings.validateDir(p.outDir); if (!v.ok) { delete p.outDir; droppedOutDir = true; setterErrors.push('outDir: 目录不可写（' + v.reason + '），已保留当前下载目录'); } }
          }
          if (p.aiUrl !== undefined && p.aiUrl !== settings.get().aiUrl) p.aiKey = ''; // 接口变更清空本机 Key，防改道带 Key
          const _oldOutDir = settings.get().outDir;   // 换目录前保存旧值，供存量索引重映射
          const _sr = settings.set(p);
          // P2：保存失败立即中止——不做 ai 重配/目录切换/索引重映射，apply 据此整体中止导入
          if (_sr && _sr._saveOk === false) return _sr;
          // P2 热生效任一步抛错不穿透 setter：设置已落盘，抛错曾让整包
          // 半导入且重试语义不清。失败逐项显形+标需重启，导入继续完成。
          try {
          if (p.aiUrl !== undefined || p.aiKey !== undefined || p.aiModel !== undefined) {
            const c = settings.get(); ai.configure({ url: c.aiUrl, key: secure.decryptSecret(c.aiKey), model: c.aiModel });
          }
          if (p.minFreeMB !== undefined) configure({ minFreeMB: p.minFreeMB });   // 模块级 configure（实例无 reconfigure）
          if (p.maxConcurrent !== undefined || p.rateLimitMB !== undefined) {
            const c = settings.get();
            configure({ maxConcurrent: c.maxConcurrent, rateLimitMB: c.rateLimitMB });   // v0.1.9：队列参数导入后热更新
            try { queue.tick(); } catch (er) {}
          }
          // 换目录即时生效（对齐 settings:pickDir：模块级 configure 更新 OUTDIR + library 重挂 outDir）
          if (p.outDir !== undefined) {
            configure({ outDir: p.outDir });
            library.configure({ outDir: p.outDir, sourceGet: pp => source.get(pp), cacheFile: path.join(userData, 'library-cache.db'), driver: STORE_DRIVER });
            try { if (_oldOutDir && _oldOutDir !== p.outDir) source.remapOutDir(_oldOutDir, p.outDir); } catch(e) {}
          }
          // 复审第二批 P2：导入设置逐项热生效——旧实现 proxy/cookieBrowser/biliLine/
          // autoCbz/clipboardWatch/autoStart/asrMirror/bridge 只落盘不 apply，
          // toast 却报导入完成，实际要重启才生效且无任何提示。现与各 settings:set*
          // 通道同口径逐项 apply；其余键（notify*/autoSummary/closeAction/
          // wereadEnabled/mcp*/engineAutoUpdate/updateUrl/autoSubtitle/srtKeep/
          // backfillParallel/ui）均在使用点实时读 settings.get() 或渲染层
          // loadSettings 刷新，落盘即生效，无需额外 apply。
          const cur = settings.get();
          if (p.proxy !== undefined) { configure({ proxy: cur.proxy }); identify.setProxy(cur.proxy); subs.setProxy(cur.proxy); await applyEngineDownloadProxy(cur.proxy); }
          if (p.cookieBrowser !== undefined) { setCookieBrowser(cur.cookieBrowser); subs.setCookieBrowser(cur.cookieBrowser); }
          if (p.biliLine !== undefined) { setBiliLine(cur.biliLine); subs.setBiliLine(cur.biliLine); }
          if (p.autoCbz !== undefined) setAutoCbz(cur.autoCbz);
          if (p.mediaLibMode !== undefined) setMediaLibMode(cur.mediaLibMode);
          if (p.biliDanmaku !== undefined) setDanmaku(cur.biliDanmaku);
          if (p.clipboardWatch !== undefined) applyClipboardWatch(!!cur.clipboardWatch);
          if (p.asrMirror !== undefined) asr.setMirror(cur.asrMirror);
          if (p.autoStart !== undefined) {
            applyAutoStart();
            if (!app.isPackaged) needRestart.push('autoStart（开发模式未注册系统自启，正式版导入即生效）');
          }
          if (p.bridgeOn !== undefined || p.bridgePort !== undefined) {
            try {
              await bridge.stop();
              if (cur.bridgeOn) {
                const br = await bridge.start();
                if (!br.ok) setterErrors.push('bridge: 已导入开启状态但启动失败（' + (br.reason || '未知') + '），请在设置页重试');
              }
            } catch (e) { setterErrors.push('bridge: 热生效失败（' + e.message + '），重启后按导入设置生效'); needRestart.push('bridge'); }
          }
          } catch (e) { setterErrors.push('导入设置热生效失败（' + e.message + '），已落盘，重启后生效'); needRestart.push('settings-apply'); }
          return _sr;
        },
        subsAdd: (url, name, extra, increment) => {
          const a = subs.add(url, name);
          // 迁移包内订阅属性（分组/频率/暂停/自动转写）随添加恢复；subs.update 白名单钳制类型
          if (a.ok && extra && typeof extra === 'object') {
            const u = subs.update(a.sub.id, extra);
            if (u && u.ok && u.sub) a.sub = { ...a.sub, group: u.sub.group, intervalMin: u.sub.intervalMin, userPaused: u.sub.userPaused, autoTranscribe: u.sub.autoTranscribe };
          }
          // A3：增量状态（known/lastSeen/goneSeen/删帖账本）恢复——backup.extractIncrement 已钳制类型
          if (a.ok && increment) subs.restoreIncrement(a.sub.id, increment);
          return a; // 导入不逐条立即检查，统一走巡检调度与预算
        },
        subsAddWeread: (sub, extra, increment) => {
          const applyMp = target => {   // P2：mp 回溯断点/fakeid 随包恢复（update 白名单不管这些字段，直写后 save）
            if (!extra) return;
            let dirty = false;
            for (const k of ['mpFakeid', 'mpBackfillBegin', 'mpBackfillTotal', 'mpBackfillAdded', 'mpBackfillSkipped', 'mpBackfillScanned', 'mpBackfillPageOffset', 'mpBackfillDone', 'mpBackfillPageAnchor']) {
              if (extra[k] !== undefined) { target[k] = extra[k]; dirty = true; }
            }
            if (dirty) { try { subs.save(); } catch (e) {} }
          };
          const a = subs.addWeread({ mpId: sub.mpId, biz: sub.biz, url: sub.url || null, name: sub.name });
          if (a.ok) {
            if (extra) subs.update(a.sub.id, extra);
            const real = subs.get(a.sub.id); if (real) applyMp(real);
            if (increment) subs.restoreIncrement(a.sub.id, increment);
            return a;
          }
          // P2：已有公众号合并增量+属性（旧实现直接跳过，known/账本连续性丢失）
          const ex = subs.list().find(x => x.kind === 'weread' && String(x.mpId) === String(sub.mpId));
          if (ex) {
            if (extra) subs.update(ex.id, extra);
            const real = subs.get(ex.id); if (real) applyMp(real);
            const mr = increment ? subs.restoreIncrement(ex.id, increment) : { ok: true };
            return { ok: false, merged: !!(mr && mr.ok), reason: mr && mr.ok ? '已在订阅中，增量已合并' : (mr && mr.reason) };
          }
          return a;
        },
        subsUrls: subs.list().map(su => su.url), subsMerge: (url, inc) => { const ex = subs.findByUrl(url); return ex ? subs.restoreIncrement(ex.id, inc) : false; },
      }).catch(e => { subs.endBatch(); throw e; });
      // P2 第四批⑨：整包单次落盘结果显形——失败则导入的订阅只在内存、
      // 重启即丢，绝不报导入完成（设置已落盘部分如实说明，可重导同一包）
      const _batchSave = subs.endBatch();
      if (!_batchSave.ok) {
        return { ok: false, reason: '订阅落盘失败：' + (_batchSave.reason || '磁盘写入失败') + '——设置可能已导入，订阅仅在内存中、重启会丢失；检查磁盘空间与权限后可重新导入同一迁移包', settingsApplied: out.settingsApplied || 0, subsAdded: 0, subsMerged: 0, subsSkipped: out.subsSkipped || 0, errors: out.errors || [] };
      }
      if (out.ok) {
        if (droppedOutDir) out.settingsApplied = Math.max(0, out.settingsApplied - 1);   // 被剔除的键不计入成功数
        if (setterErrors.length) out.errors.push(...setterErrors);
        if (needRestart.length) out.needRestart = needRestart;   // 渲染层 toast 明示需重启项
        // A3：来源索引随包恢复（本机已有键保留，只补缺失）——换机后来源对照不断
        if (out.sourceIndex) { try { const n = source.restoreAll(out.sourceIndex, { remapFrom: bs.outDir || null, remapTo: settings.get().outDir }); if (n) log.info('backup', `来源索引恢复 ${n} 条`); } catch (e) { out.errors.push('来源索引恢复失败: ' + e.message); } }
        if (out.sourceManifest) { try { const m = source.restoreManifests(out.sourceManifest); if (m) log.info('backup', `归档清单恢复 ${m} 个档案（A2）`); } catch (e) { out.errors.push('归档清单恢复失败: ' + e.message); } }
        log.info('backup', `导入迁移包：设置 ${out.settingsApplied} 项，订阅 +${out.subsAdded}（跳过 ${out.subsSkipped}）`);
      }
      return out;
    } catch (e) { return { ok: false, reason: '导入失败: ' + e.message }; }
  });
  // #70③ 文稿全文搜索
  ipcMain.handle('text:search', (e, { q, limit }) => {
    const lim = Math.min(100, Math.max(1, Number(limit) || 30));   // limit 钳制，防渲染层传大值放大 snippet 读盘
    return { ok: true, results: textindex.search(q, lim), stats: textindex.stats() };
  });
  // AI 文本源统一查找（U1）：覆盖三种落盘形态——
  //   ① 视频/音频转写稿：同名 .txt / .srt（whisper 产物）
  //   ② 小红书视频 note.md：同名 .md；图组 note.md：所在目录内 note.md
  //   ③ 图文文章存档：f.path 是目录，正文在目录内 article.md
  // 单篇 ai:run 与分组 lib:summarize 共用，避免两条路径规则分叉。
  // 注意 insideOutDir 由调用方做——本函数只挑候选路径；.ai.md 刻意排除（防对旧摘要再摘要）。
  function aiTextSource(mediaPath) {
    const p = String(mediaPath || '');
    const isFile = f => { try { return fs.statSync(f).isFile(); } catch (e) { return false; } };
    // 文章条目：path 本身是目录（目录名可能含点，不能套去扩展名逻辑），正文只在目录内
    if (isFile(path.join(p, 'article.md'))) return path.join(p, 'article.md');
    if (isFile(path.join(p, 'note.md'))) return path.join(p, 'note.md');
    let isDir = false;
    try { isDir = fs.statSync(p).isDirectory(); } catch (e) {}
    if (isDir) return null;
    const base = stripFileExt(p);
    const dir = path.dirname(p);
    // 转写稿 .txt 优先；其次字幕（官方语言后缀中文优先 / 原始 .srt，双语产物排最后防重复行）
    const sub = asr.findSubtitle(p);
    const cands = [
      base + '.txt',
      ...(sub ? [sub.path] : []),
      base + '.md',                                   // 视频同名 note.md
      path.join(dir, 'note.md'),                      // 图组 note.md（图片所在目录）
    ];
    return cands.find(isFile) || null;
  }
  ipcMain.handle('lib:summarize', async (e, { key, paths }) => {
    if (!ai.ready()) return { ok: false, reason: '请先在设置页配置 AI 接口（地址 / Key / 模型）' };
    // 不再全量重扫媒体库——文件清单由渲染层传入，逐个过 insideOutDir 校验防路径注入
    const list = (Array.isArray(paths) ? paths : []).map(p => insideOutDir(p)).filter(Boolean);
    if (!list.length) return { ok: false, reason: '分组不存在或没有有效文件' };
    const txts = [];
    const seenSrc = new Set();   // 图组多张图共用目录 note.md，去重防同一篇喂 N 次
    for (const p of list) {
      const src0 = aiTextSource(p);
      const src = src0 ? insideOutDir(src0) : null;   // P2① 文本源本身也要在界内（符号链接 note.md 指向界外不读）
      if (!src || seenSrc.has(src)) continue;
      seenSrc.add(src);
      try { txts.push({ name: path.basename(src), text: fs.readFileSync(src, 'utf-8').slice(0, 8000) }); } catch (e2) {}
      if (txts.length >= 20) break;   // 防超长+费用失控
    }
    if (!txts.length) return { ok: false, reason: '该组还没有可总结的文本——先点「📝 全组转写」，或确认笔记/文章正文已归档（.md）' };
    const content = txts.map(t => `## ${stripFileExt(t.name)}\n${t.text}`).join('\n\n');
    const md = await ai.run('groupSummary', content);
    // 组目录取第一个有效 path 的 dirname
    const outFile = path.join(path.dirname(list[0]), `AI摘要-${new Date().toISOString().slice(0, 10)}.md`);
    fs.writeFileSync(outFile, md, 'utf-8');
    log.info('ai', `组级摘要完成（${key || '未分组'}，${txts.length} 篇）→ ${outFile}`);
    if (win && !win.isDestroyed()) win.webContents.send('library:changed');
    return { ok: true, out: outFile, md, docs: txts.length };
  });
  // 启动 30 秒后自动检查软件更新（可在 settings.json 关：appAutoUpdate=false）
  setTimeout(async () => {
    if (settings.get().appAutoUpdate === false) return;
    const r = await appCheckUpdate().catch(() => null);
    if (r && r.ok && r.hasUpdate) {
      toastMsg(`发现新版本 Keepsake ${r.version}（当前 ${r.current}）— 设置页可一键更新`);
      if (Notification.isSupported() && win && !win.isDestroyed() && (!win.isVisible() || win.isMinimized())) {
        const n = new Notification({ title: `Keepsake 新版本 ${r.version} 已就绪`, body: `当前 ${r.current}。点此打开更新页，确认后下载安装（不会打断正在下载的任务）。`, silent: true });
        n.on('click', () => { if (win && !win.isDestroyed()) { win.show(); win.focus(); win.webContents.send('tray:gotoUpdate'); } });
        n.show();
      }
    }
  }, 30 * 1000);


  // 策略快照（UI 显示各站风控档位）
  ipcMain.handle('strategy:snapshot', () => strategy.snapshot());
  // 手动立即更新远程风控规则（UI「⟳ 更新策略」按钮）
  ipcMain.handle('strategy:refresh', () => refreshRemoteRules());
  ipcMain.handle('strategy:version', () => ({ version: _rulesVersion, url: RULES_URL }));

  // 识别 / 队列
  // 封面图拉取转 dataURL（#41 确认卡片）：CSP img-src 只许 self/data:，远程图必须在主进程转 base64。
  // 5s 超时 + 2MB 上限 + 重定向跳数 ≤6（与 subs.js fetchFeed 同守卫），失败抛错由调用方降级为无图卡片——绝不阻塞确认卡片弹出
  // P3 SSRF：netguard 逐跳校验协议/host/DNS（IPv4-mapped IPv6、DNS 解析内网全拒）
  // + 连接钉住已校验 IP 防重绑定；5s/2MB/重定向≤6/image-only 在 netguard 内
  const fetchCoverDataUrl = url => netguard.fetchPublicImageDataUrl(url);
  ipcMain.handle('link:identify', async (e, url, timeoutMs) => identify.identify(url, timeoutMs));
  // #41 确认卡片数据组装 + 封面拉取：identify() 原始结果 → confirmCard() 纯函数 → 封面转 dataURL
  // （CSP img-src 只许 self/data:，远程封面必须在主进程转 base64，拉取失败降级为无图卡片）
  ipcMain.handle('link:confirmCard', async (e, { url, meta } = {}) => {
    const card = identify.confirmCard(String(url || ''), meta || {});
    if (card.cover && /^https?:\/\//i.test(card.cover)) {
      try { card.cover = await fetchCoverDataUrl(card.cover); } catch (e2) { card.cover = null; }
    }
    return card;
  });
  ipcMain.handle('clipboard:markSelf', (e, { url } = {}) => { markSelfCopiedUrl(url); return { ok: true }; });
  ipcMain.handle('queue:add', async (e, { urls, opts }) => {
    const added = [];
    const duplicates = [];
    const invalid = [];
    for (const url of (Array.isArray(urls) ? urls : [urls])) {
      if (!url || !url.trim()) continue;
      const meta = await identify.identify(url.trim());
      if (meta.engine === 'invalid') {   // 识别失败的链接不再入队跑一遍注定失败的任务
        invalid.push({ url: url.trim(), reason: meta.reason || '无法识别' });
        continue;
      }
      if (meta.engine === 'feed') {   // feed 不是单篇内容：入队必然失败，提前指路订阅页
        invalid.push({ url: url.trim(), reason: '这是 RSS 订阅源：到「📡 订阅」页粘贴添加，更新即自动下载' });
        continue;
      }
      // 自动字幕总开关：全局开着时，手动下载默认也抓官方字幕（用户可再手动取消胶囊）
      const autoSubOn = !!settings.get().autoSubtitle;
      const coverPath = meta.thumbnail ? await saveRemoteCover(meta.thumbnail) : null;
      const item = queue.add(url.trim(), { ...meta, coverPath, _subs: !!(opts && opts.subs) || autoSubOn, _audio: !!(opts && opts.audio), _transcribe: !!(opts && opts.trans), _playlistItems: (opts && opts.playlistItems) || null });
      if (!item) continue;
      if (item.duplicate) duplicates.push(url.trim());
      else added.push(item.id);
    }
    return { added, duplicates, invalid };
  });
  // P2：cancel/ignore/prioritize 统一 {ok,reason}（旧返回布尔，渲染层按 {ok} 判断失败也报成功）
  ipcMain.handle('queue:cancel', (e, { id }) => queue.cancel(id) ? { ok: true } : { ok: false, reason: '任务不存在或已结束，无法取消' });
  ipcMain.handle('queue:retry', (e, { id }) => queue.retryEx ? queue.retryEx(id) : { ok: !!queue.retry(id) });
  // 忽略/插队/优雅停止（借鉴 Tube Archivist 队列交互，clean-room）
  ipcMain.handle('queue:ignore', (e, { id }) => queue.ignore(id) ? { ok: true } : { ok: false, reason: '任务不存在或已忽略' });
  ipcMain.handle('queue:prioritize', (e, { id }) => queue.prioritize(id) ? { ok: true } : { ok: false, reason: '只有排队中的任务可以插队' });
  ipcMain.handle('queue:gracefulStop', (e, { on }) => queue.setGracefulStop(!!on));
  ipcMain.handle('queue:gracefulState', () => !!queue.stopNew);
  ipcMain.handle('queue:ignoredList', () => queue.ignoredList());
  ipcMain.handle('queue:unignore', (e, { url }) => queue.unignore(url));
  // 引擎就绪态（真实磁盘探测：yt-dlp/gallery-dl/ffmpeg 是否齐）
  ipcMain.handle('queue:engineState', () => queueEngine());
  // 删除任务记录（不动磁盘文件）/ 清空全部已完-失败记录
  ipcMain.handle('queue:remove', (e, { id }) => queue.remove(id));
  ipcMain.handle('queue:clearFinished', () => queue.clearFinished());
  ipcMain.handle('queue:snapshot', () => queue.snapshot());

  // ===== #39 中断任务恢复（异常退出后顶部横幅的两个按钮走这里）=====
  // 一键恢复：interrupted → queued（复用 retry 机制重置进度；引擎幂等跳过已存在文件，不重复下载）
  ipcMain.handle('queue:resumeInterrupted', () => {
    let n = 0;
    for (const it of [...queue.items.values()]) {
      if (it.status === 'interrupted' && queue.retry(it.id)) n++;
    }
    if (n) log.info('queue', '一键恢复 ' + n + ' 个中断任务');
    return { ok: true, resumed: n };
  });
  // 忽略：清除 interrupted 标记（状态归档为 canceled，不再弹横幅；磁盘文件不动，随时可 ⟳ 恢复）
  ipcMain.handle('queue:dismissInterrupted', () => {
    let n = 0;
    for (const it of queue.items.values()) {
      if (it.status === 'interrupted') { it.status = 'canceled'; it.error = '上次异常退出中断，已忽略——点 ⟳ 可恢复'; n++; }
    }
    if (n) { log.info('queue', '忽略 ' + n + ' 个中断任务'); queue.push(); }
    return { ok: true, dismissed: n };
  });

  // ===== #32 本土平台受控浏览器（视频号 / 小红书）=====
  ipcMain.handle('channels:open', (e, { url } = {}) => embed.open('channels', url));   // 可带分享页初始 URL（weixin.qq.com/sph 短链 / finder-preview 页）
  ipcMain.handle('channels:state', () => embed.state('channels'));
  ipcMain.handle('channels:clearSession', () => embed.clearSession('channels').then(ok => ({ ok })));
  ipcMain.handle('xhs:open', (e, { url } = {}) => { _xhsExpiredToasted = false; return embed.open('xhs', url); });   // 打开受控窗即复位登录失效提示（重新扫码后下一轮检查自然恢复）
  ipcMain.handle('xhs:state', () => embed.state('xhs'));
  ipcMain.handle('xhs:clearSession', () => embed.clearSession('xhs').then(ok => ({ ok })));
  // 功能⑦：抖音受控窗（persist:douyin 与 douyincapture 隐形捕获窗共享登录态）
  ipcMain.handle('douyin:open', (e, { url } = {}) => embed.open('douyin', url));
  ipcMain.handle('ks:open', (e, { url } = {}) => { _ksExpiredToasted = false; return embed.open('kuaishou', url); });   // 快手受控窗：打开即复位登录失效提示
  ipcMain.handle('zhihu:open', (e, { url } = {}) => { _zhihuExpiredToasted = false; return embed.open('zhihu', url); });   // 知乎受控窗：打开即复位登录/风控失效提示
  ipcMain.handle('douyin:state', () => embed.state('douyin'));
  ipcMain.handle('douyin:clearSession', () => embed.clearSession('douyin').then(ok => ({ ok })));
  // 统一会话清理入口：{ site: 'channels' | 'xhs' | 'douyin' | 'kuaishou' | 'zhihu' }
  ipcMain.handle('nativeSession:state', (e, { site } = {}) => {
    const key = ['xhs', 'channels', 'douyin', 'kuaishou', 'zhihu'].includes(site) ? site : null;
    return key ? embed.state(key) : { isOpen: false, hasCaptured: false, currentTitle: null };
  });
  ipcMain.handle('nativeSession:clear', (e, { site } = {}) => {
    const key = site === 'xhs' ? 'xhs' : site === 'channels' ? 'channels' : site === 'douyin' ? 'douyin' : site === 'kuaishou' ? 'kuaishou' : site === 'zhihu' ? 'zhihu' : null;
    if (!key) return Promise.resolve({ ok: false, reason: '未知会话: ' + site });
    return embed.clearSession(key).then(ok => ({ ok, reason: ok ? null : '清理失败（会话可能被占用）' }));
  });
  // 受控窗口浮条一键归档：载荷直接入队（跳过二次嗅探）
  ipcMain.handle('queue:addDirect', (e, { payload } = {}) => {
    const p0 = payload || {};
    // P1-2：与受控窗 dispatch 同闸——https 公网才放行（http 公网升 https、内网拒）
    const p = { site: String(p0.site || 'other').slice(0, 40), kind: p0.kind === 'images' ? 'images' : 'video',
      directUrl: typeof p0.directUrl === 'string' ? netguard.normalizeMediaUrl(p0.directUrl) : null,
      directUrls: Array.isArray(p0.directUrls) ? p0.directUrls.map(u => netguard.normalizeMediaUrl(u)).filter(Boolean).slice(0, 200) : null,
      title: String(p0.title || '').slice(0, 200), uploader: String(p0.uploader || '').slice(0, 100),
      vid: String(p0.vid || '').slice(0, 100), noteUrl: typeof p0.noteUrl === 'string' ? p0.noteUrl : null, pageUrl: typeof p0.pageUrl === 'string' ? p0.pageUrl : null };
    const url = p.directUrl || (Array.isArray(p.directUrls) && p.directUrls[0]) || '';
    if (!url) return { ok: false, reason: 'payload 缺少有效媒体直链（须 https 公网地址）' };
    const item = queue.add(url, { engine: 'direct', title: p.title || url, uploader: p.uploader || null, _directPayload: p, _pageUrl: p.noteUrl || p.pageUrl || null });
    return { ok: !!item, id: item && item.id };
  });

  ipcMain.handle('app:outDir', () => settings.get().outDir);

  // ===== 设置 =====
  ipcMain.handle('settings:get', () => settingsDto());
  // P2 degraded 处置入口：逐个尝试恢复只读保护的数据文件（主文件可读/恢复 .bak，
  // 现场另存 .bad），全部成功后重启重新加载——重启前写保护保持，退出刷盘不会
  // 把 fallback 空值覆盖刚恢复的数据。任一失败不重启、如实回报原因。
  ipcMain.handle('settings:recoverDegraded', async () => {
    const list = degradedFiles();
    if (!list.length) return { ok: true, results: [], reason: '无只读保护中的数据文件' };
    const results = list.map(x => ({ file: x.file, ...recoverDegraded(x.file) }));
    const failed = results.filter(r => !r.ok);
    if (failed.length) return { ok: false, results, reason: failed.map(r => r.reason).join('；') };
    log.warn('boot', 'degraded 数据文件已恢复（' + results.map(r => r.action).join(',') + '），重启重新加载');
    setTimeout(() => { try { app.relaunch(); } catch (e) {} app.quit(); }, 800);
    return { ok: true, restarting: true, results };
  });
  ipcMain.handle('settings:pickDir', async () => {
    // 不绑主窗口（窗口可能处于托盘隐藏状态导致对话框弹不出），用顶层对话框
    if (win && !win.isDestroyed()) { win.show(); win.focus(); }
    const r = await dialog.showOpenDialog({ properties: ['openDirectory', 'createDirectory'], title: '选择下载保存目录', defaultPath: settings.get().outDir });
    if (r.canceled || !r.filePaths.length) return { ok: false, reason: '已取消' };
    const dir = r.filePaths[0];
    const v = settings.validateDir(dir);
    if (!v.ok) return { ok: false, reason: '目录不可写：' + v.reason };
    const _oldDir = settings.get().outDir; const s = settings.set({ outDir: dir }); if (s._saveOk === false) return { ok: false, reason: '保存失败: ' + s._saveError };
    // 即时切换新任务的输出目录（运行中任务沿用开始时的目录）。
    // 注意：必须调模块级 configure（支持 outDir/proxy/minFreeMB 热更新），不能调实例 queue.configure/reconfigure——DownloadQueue 没有实例方法
    configure({ outDir: dir });
    library.configure({ outDir: dir, sourceGet: p => source.get(p), cacheFile: path.join(userData, 'library-cache.db'), driver: STORE_DRIVER }); try { source.remapOutDir(_oldDir, dir); } catch(e) {}
    return { ok: true, outDir: s.outDir };
  });
  // 网络代理（YouTube 等被墙站点必需）：即时生效于探针/下载引擎/订阅检查
  ipcMain.handle('settings:setProxy', async (e, { proxy }) => {
    let p = String(proxy || '').trim();
    try { const nu = new URL(p), ou = new URL(settings.get().proxy || '');
      if (p && !nu.username && ou.username && nu.host === ou.host) { nu.username = ou.username; nu.password = ou.password; p = nu.toString(); } } catch (e) {}
    if (p && !/^https?:\/\/\S+|^socks5:\/\/\S+/i.test(p)) return { ok: false, reason: '格式示例：http://127.0.0.1:7890 或 socks5://127.0.0.1:7890' };
    const _sr = settings.set({ proxy: p });
    if (_sr._saveOk === false) return settingsSaveResult(_sr);   // 落盘失败不热生效（旧实现运行时改了、重启又变回去且 toast 谎报）
    configure({ proxy: p });
    identify.setProxy(p);
    subs.setProxy(p);
    await applyEngineDownloadProxy(p);   // setProxy 落地后才回报生效
    let _pubProxy = p, _hasAuth = false;
    try { const u = new URL(p); if (u.username || u.password) { _hasAuth = true; u.password = ''; u.username = ''; _pubProxy = u.toString(); } } catch (e) {}   // P3：仅用户名（token 式凭据）同样剥除
    return { ok: true, proxy: _pubProxy, hasProxyAuth: _hasAuth };   // 回包不带代理凭据明文
  });

  // ===== Cookie 管理（多站点通用，Netscape 格式合并导入；R1.4b 后明文只在临时区，退出即收编加密）=====
  function cookieFile() { return cred.tempCookies(userData); }
  ipcMain.handle('cookie:info', () => {
    const domains = new Set();
    try {
      for (const line of fs.readFileSync(cookieFile(), 'utf-8').split('\n')) {
        const p = line.replace(/^#HttpOnly_/, '').split('\t');
        if (p.length >= 7 && p[0].trim().startsWith('.')) domains.add(p[0].trim());
      }
    } catch (e) {}
    return { file: cookieFile(), domains: [...domains].sort() };
  });
  ipcMain.handle('cookie:import', async () => {
    if (win && !win.isDestroyed()) { win.show(); win.focus(); }
    const r = await dialog.showOpenDialog({ properties: ['openFile'], title: '选择导出的 cookies.txt（Netscape 格式）', filters: [{ name: 'cookies.txt', extensions: ['txt'] }] });
    if (r.canceled || !r.filePaths.length) return { ok: false, reason: '已取消' };
    const target = cookieFile();
    // 合并：现有 cookie 为底，导入的按 (domain, path, name) 覆盖 → B 站登录态不会被误删
    const map = new Map();
    const readNetscape = file => {
      let text = '';
      try { text = fs.readFileSync(file, 'utf-8'); } catch (e) { return; }
      for (const raw of text.split('\n')) {
        let line = raw.trim();
        if (!line) continue;
        const httpOnly = line.startsWith('#HttpOnly_');
        if (line.startsWith('#') && !httpOnly) continue;   // 跳过注释（#HttpOnly_ 是合法 cookie）
        const body = (httpOnly ? line.slice('#HttpOnly_'.length) : line).split('\t');
        if (body.length >= 7) map.set(body[0] + '|' + body[2] + '|' + body[5], (httpOnly ? '#HttpOnly_' : '') + body.join('\t'));
      }
    };
    readNetscape(target);
    readNetscape(r.filePaths[0]);
    try { fs.writeFileSync(target, [...map.values()].join('\n') + '\n'); }
    catch (e) { return { ok: false, reason: e.message }; }
    subs.resetCookieCache();   // 域清单缓存失效：订阅添加时的「需要 cookie」提醒要按最新文件判断
    cred.collect(userData);   // R1.4b：导入后立即收编加密（密文为唯一持久态）
    return { ok: true, count: map.size };
  });
  ipcMain.handle('cookie:openDir', () => {
    const f = cookieFile();
    if (!fs.existsSync(f)) { fs.mkdirSync(path.dirname(f), { recursive: true }); fs.writeFileSync(f, '# Netscape HTTP Cookie File\n'); }
    shell.showItemInFolder(f);   // 临时区文件：退出时收编加密后删除，手工编辑也会被同步
    return { ok: true };
  });
  // ===== 浏览器登录态一键读取闭环（#12，不做 VSS）=====
  function safeSize(f) { try { return fs.statSync(f).size; } catch (e) { return 0; } }
  function countCookies(f) {
    let n = 0;
    try { for (const l of fs.readFileSync(f, 'utf-8').split('\n')) { const p = l.replace(/^#HttpOnly_/, '').split('\t'); if (p.length >= 7 && p[0].trim().startsWith('.')) n++; } } catch (e) {}
    return n;
  }
  // 返回当前所选浏览器的安装/运行状态 + 人话预警（renderer 据此展示按钮与提示）
  ipcMain.handle('cookie:state', () => {
    const b = settings.get().cookieBrowser;
    if (!b) return { browser: '', installed: false, running: false, warning: null };
    const st = browserState(b);
    return { browser: b, name: st.name, installed: st.installed, running: st.running, warning: cookieBrowserWarning(b) };
  });
  // 一键读取：用 yt-dlp 把浏览器登录态导出到现有 cookies.txt（复用落盘路径；浏览器运行时锁文件则友好报错）
  ipcMain.handle('cookie:readBrowser', async () => {
    const b = settings.get().cookieBrowser;
    if (!b) return { ok: false, reason: '请先在「浏览器登录态」里选择已登录的浏览器' };
    const st = browserState(b);
    if (!st.installed) return { ok: false, reason: '未检测到已安装的 ' + st.name + '，无法读取登录态' };
    if (st.running) return { ok: false, reason: st.name + ' 正在运行，Windows 锁定了 Cookie 文件——请先在任务管理器结束 ' + st.exe + ' 进程后再读取' };
    const target = cookieFile();
    const before = safeSize(target);
    return await new Promise(resolve => {
      // yt-dlp 的 --cookies FILE 语义是「读入并 dump cookie jar 进 FILE」：把浏览器登录态合并导出到现有 cookies.txt。
      // 注意：不能用 --simulate（其语义是「不向磁盘写任何东西」，会连同 cookie jar 一起禁止落盘，功能悄悄变 no-op）；
      // 仅用 --skip-download（不下载媒体但允许写入相关文件，含 cookie jar），确保登录态真正导出。
      const child = procreg.register(spawn(enginePick('yt-dlp'), [
        '--ignore-config', '--cookies-from-browser', b, '--cookies', target,
        '--no-warnings', '--skip-download', 'https://www.bilibili.com/',
      ], { windowsHide: true }));
      let err = '';
      const dec = new TolerantDecoder();   // #46⑤ yt-dlp 输出容错解码（中文环境报错可能吐 GBK）
      child.stderr.on('data', d => { err = (err + dec.decode(d, { stream: true })).slice(-131072); });   // P3 stderr 上限（留尾）
      const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} resolve({ ok: false, reason: '读取超时（45s），请确认浏览器已完全退出后重试' }); }, 45000);
      child.on('error', e => { clearTimeout(timer); resolve({ ok: false, reason: '启动 yt-dlp 失败：' + e.message }); });
      child.on('close', code => {
        clearTimeout(timer);
        const lock = /Could not copy Chrome cookie database/i.test(err) || /Permission denied[^\n]*\bCookies\b/i.test(err);
        if (lock) return resolve({ ok: false, reason: st.name + ' 仍在运行或 Cookie 文件被锁——请完全退出浏览器后重试' });
        const after = safeSize(target);
        const hasBili = fs.existsSync(target) && /bilibili\.com/i.test(fs.readFileSync(target, 'utf-8'));
        if (after > before || hasBili) {
          try { subs.resetCookieCache(); } catch (e) {}   // 域清单缓存失效：订阅添加时的「需要 cookie」提醒按最新文件判断
          cred.collect(userData);   // R1.4b：yt-dlp dump 落临时区后立即收编加密
          return resolve({ ok: true, count: countCookies(target) });
        }
        if (code !== 0) return resolve({ ok: false, reason: (err.split('\n').find(l => /error/i.test(l)) || ('yt-dlp 退出码 ' + code)).slice(0, 120) });
        resolve({ ok: true, count: countCookies(target) });
      });
    });
  });

  // ===== Pixiv OAuth 授权（gallery-dl 的 Pixiv 通道只认 refresh-token，cookie 完全无效——2026-10-17 实测）=====
  ipcMain.handle('pixiv:login', async () => {
    const r = await pixivauth.pixivLogin(userData, { cookieFile: cookieFile(), proxy: settings.get().proxy });
    if (r.ok) { log.info('subs', `Pixiv 授权成功：${r.userName || ''}`); cred.collect(userData); }   // R1.4b：授权产物立即收编加密
    return r;
  });
  ipcMain.handle('pixiv:state', () => pixivauth.pixivState(userData));
  ipcMain.handle('pixiv:logout', async () => { const r = pixivauth.pixivLogout ? pixivauth.pixivLogout(userData) : { ok: false, reason: '登出不可用' }; const fails = []; if (!r || r.ok === false) fails.push((r && r.reason) || 'Pixiv 凭据删除失败'); for (const n of ['pixiv-auth.json', 'gdl-pixiv.json']) { const d = cred.deleteCredential(userData, n); if (!d.ok) fails.push(d.reason); } try { const ses = require('electron').session.fromPartition('persist:pixiv'); await ses.clearStorageData(); } catch (e) {} return fails.length ? { ok: false, reason: [...new Set(fails)].join('；') } : { ok: true }; });   // P2 两件凭据（含 gdl 配置里的 refresh token）密文一并删，崩溃重启不复活

  // ===== MCP 设置与配置片段（功能②）=====
  ipcMain.handle('settings:setMcp', (e, { on }) => settingsSaveResult(settings.set({ mcpOn: !!on }), { on: !!on }));
  ipcMain.handle('settings:setMcpTool', (e, { tool, on }) => { const name = String(tool || ''); if (!mcp.TOOLS.some(t => t.name === name)) return { ok: false, reason: '未知 MCP 工具：' + name }; const tools = { ...(settings.get().mcpTools || {}), [name]: !!on }; return settingsSaveResult(settings.set({ mcpTools: tools }), { mcpTools: tools }); });
  // [mcp-confs-pure] 配置生成纯函数（单测抽取本段真跑，勿依赖外层变量）：
  // 同一 stdio 命令，各家格式不同。Codex TOML：JSON.stringify 转义
  // （反斜杠/引号/控制符一并处理，JSON 字符串与 TOML basic string
  // 转义兼容）；Claude Code 命令：单引号包裹防路径含空格/$ 被 shell
  // 拆词或展开，-s user 注册到用户级（所有项目可用，非仅当前目录）。
  // 内嵌单引号转义两套词法不通用：PowerShell 靠 '' 双写，POSIX shell
  // 靠 '\''（闭合-转义-重开）——win32 误用 POSIX 写法时，路径含单
  // 引号（如用户名 O'Brien）命令直接拆词失效。
  function buildMcpConfs(exePath, platform) {
    const exe = String(exePath || '');
    const json = JSON.stringify({ mcpServers: { keepsake: { command: exe, args: [], env: { KEEPSAKE_MCP: '1' } } } }, null, 2);
    const codex = '[mcp_servers.keepsake]\ncommand = ' + JSON.stringify(exe) + '\nargs = []\n\n[mcp_servers.keepsake.env]\nKEEPSAKE_MCP = "1"';
    const isWin = platform === 'win32';
    const quoted = "'" + (isWin ? exe.replace(/'/g, "''") : exe.replace(/'/g, "'\\''")) + "'";
    const claudeCode = 'claude mcp add -s user keepsake -e KEEPSAKE_MCP=1 -- ' + quoted;
    // hint 由 main 产出（平台相关文案只有 main 知道，渲染层读 confs.note
    // 展示在 Claude Code 选项下）：win32 必须提醒用 PowerShell——cmd 里
    // 单引号不起引用作用，粘过去路径含空格必被拆开。
    const note = isWin
      ? '在 PowerShell 里执行这一条命令（不要用 cmd：单引号在 cmd 里不起引用作用，路径含空格会被拆开）；装好后 claude mcp list 应能看到 keepsake：'
      : '在终端执行这一条命令（装好后 claude mcp list 应能看到 keepsake）：';
    return { json, codex, claudeCode, note };
  }
  // [/mcp-confs-pure]
  ipcMain.handle('mcp:conf', () => {
    const exePath = process.execPath;   // 打包态=Keepsake.exe；开发态=electron.exe（配置里带 env KEEPSAKE_MCP=1）
    const confs = buildMcpConfs(exePath, process.platform);
    return { conf: confs.json, confs, exePath, mcpOn: !!settings.get().mcpOn, mcpTools: settings.get().mcpTools || {}, triggerCheck: (settings.get().mcpTools || {}).trigger_check !== false };
  });
  // C6 降级版（2026-12-01 主理人拍板）：设置卡「最近调用」读审计日志尾部。
  // 页化等 AI 总结解锁（U1/U2/U3）落地、调用暴增再立项——现阶段几张行就够。
  ipcMain.handle('mcp:recent', () => {
    try {
      const f = path.join(userData, 'mcp-calls.jsonl');
      let txt = '';
      try {
        const st = fs.statSync(f);
        if (st.size > 64 * 1024) {   // 日志可能长期增长：只尾读 64KB，掐掉开头半行
          const fd = fs.openSync(f, 'r');
          const buf = Buffer.alloc(64 * 1024);
          fs.readSync(fd, buf, 0, buf.length, st.size - buf.length);
          fs.closeSync(fd);
          txt = buf.toString('utf8');
          txt = txt.slice(txt.indexOf('\n') + 1);
        } else txt = fs.readFileSync(f, 'utf8');
      } catch (e) { if (e && e.code === 'ENOENT') return { ok: true, calls: [] }; return { ok: false, calls: [], reason: '调用记录读取失败：' + String((e && e.message) || e) }; }   // P2 仅文件不存在=还没调用过；权限/IO 失败不得谎报空记录
      const calls = txt.trim().split('\n').filter(Boolean).slice(-8)
        .map(l => { try { return JSON.parse(l); } catch (e) { return null; } })
        .filter(Boolean).reverse();   // 最新在前
      return { ok: true, calls };
    } catch (e) { return { ok: false, calls: [], reason: String(e) }; }
  });

  // ===== C6 页化（2026-12-02 主理人拍板）：AI 调用记录完整管理——全量归组 / 清空 / 导出 =====
  // 读取/归组纯函数在 lib/mcp.js（可单测）；>5MB 掐头保留最近部分
  ipcMain.handle('mcp:page', () => {
    try {
      const { calls, truncated } = mcp.readLogSlice(path.join(userData, 'mcp-calls.jsonl'));
      return { ok: true, groups: mcp.groupByDay(calls), total: calls.length, truncated, file: 'mcp-calls.jsonl' };
    } catch (e) { return { ok: false, groups: [], total: 0, truncated: false, reason: String(e) }; }
  });
  ipcMain.handle('mcp:clear', () => {
    try {
      fs.writeFileSync(path.join(userData, 'mcp-calls.jsonl'), '');
      return { ok: true };
    } catch (e) { return { ok: false, reason: String(e) }; }
  });
  ipcMain.handle('mcp:export', async () => {
    try {
      const src = path.join(userData, 'mcp-calls.jsonl');
      if (!fs.existsSync(src) || !fs.statSync(src).size) return { ok: false, reason: '还没有调用记录' };
      const r = await dialog.showSaveDialog(win, {
        title: '导出 AI 调用记录',
        defaultPath: path.join(app.getPath('documents'), `keepsake-mcp-calls-${new Date().toISOString().slice(0, 10)}.jsonl`),
        filters: [{ name: 'JSONL', extensions: ['jsonl'] }],
      });
      if (r.canceled || !r.filePath) return { ok: false, canceled: true };
      fs.copyFileSync(src, r.filePath);
      return { ok: true, path: r.filePath };
    } catch (e) { return { ok: false, reason: String(e) }; }
  });

  // ===== 功能① D1 浏览器插件桥（2026-11-30）：回环 HTTP + 配对 token，默认关，治理口径同 MCP =====
  bridge.configure({
    getSettings: () => settings.get(),
    setSettings: (p) => settings.set(p),
    userData,
    log: (tag, msg) => log.info(tag, msg),
    // 扩展推 URL：复用 queue:add 同款识别管线（invalid/feed 提前拦下），页面标题优先，via 标插件
    onAdd: async ({ url, title }) => {
      const meta = await identify.identify(url);
      if (meta.engine === 'invalid') return { ok: false, error: meta.reason || '无法识别这个链接' };
      if (meta.engine === 'feed') return { ok: false, error: '这是 RSS 订阅源：请在 Keepsake 订阅页添加' };
      // D4 订阅主页去重：右键收藏到 UP 主/作者主页时指路订阅，不收进队列（新内容本来就会自动下载）
      const sameSub = subs.list().find(s => urlnorm.samePage(url, s.url));
      if (sameSub) return { ok: false, error: '「' + (sameSub.name || '这个源') + '」已在你的订阅里，新内容更新时会自动下载，不用手动收藏', kind: 'sub' };
      if (title) meta.title = title;
      const autoSubOn = !!settings.get().autoSubtitle;
      const item = queue.add(url, Object.assign({}, meta, { _subs: autoSubOn, _via: 'extension' }));
      if (!item) return { ok: false, error: '入队失败（队列不可用）' };
      // queue.add 的查重只覆盖「队列中的活跃任务」——文案如实，不夸大说「库里」
      if (item.duplicate) return { ok: true, duplicate: true, taskId: item.id, message: '这条已在队列里了，未重复添加' };
      return { ok: true, taskId: item.id, engine: meta.engine };   // engine 回传：插件历史按类型标注（视频/图集/文章…）
    },
    statusFn: async () => {
      let active = 0, doneToday = 0;
      const d0 = new Date(); d0.setHours(0, 0, 0, 0);
      for (const it of queue.items.values()) {
        if (it.status === 'queued' || it.status === 'downloading' || it.status === 'held') active++;
        if (it.status === 'done' && it._doneAt && it._doneAt >= d0.getTime()) doneToday++;
      }
      return { active, doneToday, port: bridge.state().port };   // port 供扩展 baseUrl 自愈（端口冲突 +1 后配对页/插件感知实际端口）
    },
    // 插件 popup「查看队列」：主窗唤到前台（与托盘「显示 Keepsake」/second-instance 同款处理）
    onFocus: () => {
      if (win && !win.isDestroyed()) { if (win.isMinimized()) win.restore(); win.show(); win.focus(); return { ok: true }; }
      return { ok: false, error: '主窗口不可用' };
    },
  });
  ipcMain.handle('bridge:state', () => bridge.state());
  ipcMain.handle('bridge:pairToken', () => bridge.newPairToken());
  ipcMain.handle('bridge:revoke', (e, { deviceId } = {}) => bridge.revoke(deviceId));   // P2 第四批①：透传落盘失败，不谎报已撤销
  ipcMain.handle('bridge:setOn', async (e, { on }) => {
    const _sr = settings.set({ bridgeOn: !!on });
    if (_sr._saveOk === false) {
      // 落盘失败：开启不启动（重启即消失的桥不谎报开启）；关闭仍停运行时（安全优先）但如实报保存失败
      if (!on) await bridge.stop();
      return settingsSaveResult(_sr);
    }
    if (on) {
      const r = await bridge.start();
      return { ok: r.ok, port: r.port || null, reason: r.reason || null };
    }
    await bridge.stop();
    return { ok: true, stopped: true };
  });
  // 启动自启：settings.bridgeOn 开着就直接拉起（队列在下方已就绪——本注册点在 queue 构造之后）
  if (settings.get().bridgeOn) {
    bridge.start().then(r => { if (!r.ok) log.warn('bridge', '自启失败: ' + (r.reason || '')); });
  }

  // ===== MCP trigger_check 消费：lib 复核开关/工具/subId/nonce/过期/重放/间隔 =====
  const _mcpTriggerState = mcp.newTriggerState();
  setInterval(() => {
    try {
      const r = mcp.consumeTrigger(userData, { state: _mcpTriggerState, settings: settings.get(), subs: subs.list() });
      if (r.empty) return;
      if (!r.ok) { if (win && !win.isDestroyed()) win.webContents.send('toast:event', { msg: 'AI 助手检查请求未执行：' + r.reason }); return; }
      checkAllSubs(r.subId || null).then(rs => {
        const need = Array.isArray(rs) && rs.some(x => x.needConfirm);
        if (win && !win.isDestroyed()) win.webContents.send('toast:event', { msg: need ? 'AI 助手请求检查：因站点冷却未执行' : 'AI 助手请求了订阅检查：已执行（走站点错峰闸）' });
      }).catch(() => {});
    } catch (e) {}
  }, 30 * 1000);

  // ===== 发给 AI（2026-11-29 功能⑤，借鉴 Captae share_video 思路 clean-room）：文字稿/原文案/关键帧组装进剪贴板 =====
  ipcMain.handle('ai:pack', async (e, { filePath }) => {
    try {
      filePath = insideOutDir(filePath); if (!filePath || !fs.existsSync(filePath)) return { ok: false, reason: '只允许处理下载目录内的文件' };
      const name = path.basename(filePath);
      const stem = stripFileExt(name);
      const isVid = /\.(mp4|mkv|webm|mov|avi|flv)$/i.test(name);
      const parts = ['# ' + stem, '文件: ' + filePath];
      // 关键帧：视频均分 4 张（-ss 均分点抽帧，复用 buildSnap 的 ffmpeg 通道）；图片直接引用原图
      const frames = [];
      if (isVid && fs.existsSync(snapFfmpeg())) {
        const dur = await probeDuration(filePath);
        const tdir = path.join(userData, 'ai-pack', require('crypto').createHash('md5').update(filePath).digest('hex').slice(0, 12));
        fs.mkdirSync(tdir, { recursive: true });
        for (let i = 0; i < 4; i++) {
          const out = path.join(tdir, 'frame_' + (i + 1) + '.jpg');
          if (!fs.existsSync(out)) {
            const ss = dur ? Math.max(1, Math.floor(dur * (i + 0.5) / 4)) : 1 + i * 10;
            await new Promise(res => {
              const { spawn } = require('child_process');
              const p = procreg.register(spawn(snapFfmpeg(), ['-y', '-ss', String(ss), '-i', filePath, '-frames:v', '1', '-q:v', '4', out], { windowsHide: true }));
              let fin = false; const done = () => { if (!fin) { fin = true; res(); } };
              p.on('close', done); p.on('error', done);
              setTimeout(done, 15000);
            });
          }
          if (fs.existsSync(out)) frames.push(out);
        }
      } else if (/\.(jpe?g|png|webp|gif|bmp)$/i.test(name)) frames.push(filePath);
      if (frames.length) parts.push('关键帧:\n' + frames.map(f => '- ' + f).join('\n') + '\n（能读本地文件的 AI 工具可直接打开这些路径看画面）');
      // 文字稿优先级：同名 .txt（转写产物）→ .srt → 目录 note.md（小红书/X 原文案）→ 同名 .md
      let script = '', scriptSrc = '';
      const _sub = asr.findSubtitle(filePath);
      for (const cand0 of [stripFileExt(filePath) + '.txt', ...(_sub ? [_sub.path] : []), path.join(path.dirname(filePath), 'note.md'), stripFileExt(filePath) + '.md']) {
        // P2 安全②：候选文稿同过 insideOutDir realpath 闸——同名 .txt/note.md
        // 是指向界外的符号链接时不读（否则界外文件内容进剪贴板）
        const cand = insideOutDir(cand0);
        if (!cand) continue;
        try { if (fs.existsSync(cand) && fs.statSync(cand).size > 0) { script = fs.readFileSync(cand, 'utf-8'); scriptSrc = cand; break; } } catch (err) {}
      }
      if (script) parts.push('文字稿/原文（来自 ' + scriptSrc + '）:\n\n' + script.slice(0, 8000));
      else if (isVid) parts.push('（该视频暂无文字稿——在档案抽屉点「本地转写」生成后再发，或让 AI 直接读关键帧路径）');
      const md = parts.join('\n\n');
      require('electron').clipboard.writeText(md);
      return { ok: true, chars: md.length, frames: frames.length, hasScript: !!script };
    } catch (err) { return { ok: false, reason: err.message }; }
  });

  // ===== 媒体库（只读索引，永不删除文件）=====
  // 启动卡顿修复：文稿索引增量与 scan IPC 解耦——旧实现 scan 返回前同步
  // 跑完整 reindex，渲染层首屏 loadLibrary(true) 触发后主进程冻结数秒至
  // 十余秒（万级库模拟 6.2s）。现 scan 立即返回，索引后台分片增量
  // （reindexAsync 每 100 条让出事件循环）；连续扫描只保留最新一轮排队，
  // 搜索在增量完成前用上一轮索引（与旧实现扫描期间同理，不回退正确性）。
  let _reindexRunning = false, _reindexPending = null;
  const scheduleTextReindex = (scanResult) => {
    _reindexPending = scanResult;
    if (_reindexRunning) return;
    _reindexRunning = true;
    (async () => {
      while (_reindexPending) {
        const r = _reindexPending; _reindexPending = null;
        try { await runTextReindex(r); } catch (e) { log.warn('textindex', '索引更新失败: ' + e.message); }
      }
      _reindexRunning = false;
    })();
  };
  async function runTextReindex(r) {
    // #70③：增量重建文稿索引（扫描结果里全是媒体文件，文稿=同名 .txt；mtime 没变的跳过）
    // 文章条目（kind=article）：索引本体是 article.md，key 用目录路径（渲染层按条目 path 命中徽标）
    {
      const entries = [];
      const _noteCache = new Map();   // dir -> note.md 是否存在（同目录图组只 stat 一次）
      const noteMdIn = (dir) => {
        if (!_noteCache.has(dir)) {
          let ok = false;
          try { ok = fs.statSync(path.join(dir, 'note.md')).isFile(); } catch (e) {}
          _noteCache.set(dir, ok);
        }
        return _noteCache.get(dir) ? path.join(dir, 'note.md') : null;
      };
      let _entrySlice = 0;
      for (const g of r.groups) for (const f of g.files) {
        if (++_entrySlice % 2000 === 0) await new Promise(res => setImmediate(res));   // 万级库组装也分片，不成一片冻结
        if (f.kind === 'article') { entries.push({ path: f.path, src: path.join(f.path, 'article.md'), key: f.path, title: f.name, up: g.uploader }); continue; }
        // 归档文本化 T1/T3/S2：小红书 / X(twitter) 媒体所在目录有 note.md 时纳入全文索引。
        // 视频（小红书）：note.md 与 mp4 同目录、扩展名换 .md，key=mp4 path；
        // 图组/推文图：note.md 在目录内，key=笔记目录（一条笔记/一次推文归档只建一条 doc，
        //   不按图片数刷屏；渲染层按目录前缀给每张图显示徽标）。
        let noteMd = null, noteKey = f.path;
        if (g.site === 'xiaohongshu') {
          if (f.kind === 'video') {
            const candidate = f.path.replace(/\.mp4$/i, '.md');
            try { if (fs.statSync(candidate).isFile()) { noteMd = candidate; noteKey = f.path; } } catch (e) {}
          } else {
            const dir = path.dirname(f.path);
            noteMd = noteMdIn(dir); if (noteMd) noteKey = dir;
          }
        } else if (g.site === 'twitter' || g.site === 'x') {
          const dir = path.dirname(f.path);
          noteMd = noteMdIn(dir); if (noteMd) noteKey = dir;
        }
        if (noteMd) {
          entries.push({ path: f.path, src: noteMd, key: noteKey, title: f.name, up: g.uploader });
          continue;
        }
        // 元数据语料回填 S1：白名单站点带 nameCorpus 候选。textindex 仅在同名 .txt/.srt 等
        // 正文都不存在时才退用文件名建 doc——有正文的绝不退化；纯数字 ID 文件名清洗后为空，自动跳过。
        // key 统一用媒体真实路径（与 article/小红书同构，UI 的 txtHit 按媒体路径命中；
        //   reindex 清理循环按 key 判 existsSync，文件名 doc 不会被误摘）。
        const e = { path: f.path, key: f.path, title: f.name, up: g.uploader };
        if (NAME_CORPUS_SITES.has(g.site)) e.nameCorpus = cleanNameCorpus(f.name);
        entries.push(e);
      }
      // P3：扫描不完整（目录不可达/读失败/超上限）时只增量、不全量摘除，防误摘没扫到的文稿索引
      const s = await textindex.reindexAsync(entries, { prune: r.complete !== false });
      if (r.complete === false) log.warn('library', '本次扫描不完整（scanErrors=' + (r.scanErrors || 0) + '），文稿索引跳过全量摘除');
      if (s.indexed) log.info('textindex', `文稿索引更新 ${s.indexed} 篇（共 ${textindex.stats().docs} 篇）`);
    }
  }
  ipcMain.handle('library:scan', async () => {
    const r = await library.scan();
    scheduleTextReindex(r);   // 索引后台增量，不阻塞 scan 返回（见上注）
    return r;
  });
  // 路径必须落在下载目录内（审查第二批 P3）：insideDir 对最深已存在祖先取 realpath
  // 再拼剩余段，符号链接/联接点逃逸与「目标不存在回落词法校验」双堵；目录本身放行
  function insideOutDir(p) {
    return insideDir(p, settings.get().outDir);
  }
  // 允许打开的目录范围扩展（#18）：除下载目录外，再放行 userData 下的安全子目录
  // （engines / asr-models），供「打开引擎目录 / 模型目录」用。同走 insideDir realpath 闸。
  function insideAllowedDir(p) {
    const out = insideOutDir(p);
    if (out) return out;
    const ud = app.getPath('userData');
    for (const sub of ['engines', 'asr-models']) {
      const hit = insideDir(p, path.join(ud, sub));
      if (hit) return hit;
    }
    return null;
  }
  // ===== #37 媒体库一键成册：散图目录 → 平级 <目录名>.cbz（与任务自动联动共用 lib/cbz 打包核心）=====
  // 必须走 insideAllowedDir 校验：只允许操作下载目录（及引擎/模型目录）内的路径，防任意路径注入
  ipcMain.handle('library:makeCbz', async (e, { p } = {}) => {
    try {
      const resolved = insideAllowedDir(p);
      if (!resolved) return { ok: false, reason: '只允许对下载目录内的路径成册' };
      let st = null;
      try { st = fs.statSync(resolved); } catch (err) { return { ok: false, reason: '路径不存在' }; }
      const dir = st.isDirectory() ? resolved : path.dirname(resolved);   // 传文件卡路径时取所在目录
      const imgN = cbzLib.countImagesInDir(dir);
      if (imgN < cbzLib.CBZ_MIN_IMAGES) return { ok: false, reason: `该目录图片不足 ${cbzLib.CBZ_MIN_IMAGES} 张（当前 ${imgN}），未成册` };
      // 元数据：标题=目录名；Series/Writer 取路径里的 UP 主段（{站点}/{UP主}/…）；来源 URL 取来源索引
      const relSegs = path.relative(insideOutDir(settings.get().outDir) || path.resolve(settings.get().outDir), dir).split(path.sep).filter(Boolean);
      const uploader = relSegs.length >= 2 ? relSegs[1] : null;
      const src = source.get(resolved) || source.get(dir) || null;
      const r = await cbzLib.makeCbzFromDir(dir, {
        title: path.basename(dir),
        series: uploader || path.basename(dir),
        writer: uploader,
        web: src ? src.url : null,
        date: Date.now(),
      }, { forbidDirs: [settings.get().outDir, path.join(app.getPath('userData'), 'engines'), path.join(app.getPath('userData'), 'asr-models')] });   // P3：应用根目录不成册
      if (!r.ok) { log.warn('cbz', '手动成册失败: ' + (r.reason || '?')); return { ok: false, reason: r.reason || '打包失败' }; }
      log.info('cbz', '手动成册: ' + r.cbz + (r.skipped ? '（已存在，幂等返回）' : ''));
      if (win && !win.isDestroyed()) win.webContents.send('library:changed');
      return { ok: true, cbz: r.cbz, skipped: !!r.skipped };
    } catch (err) { return { ok: false, reason: String(err.message || err).slice(0, 200) }; }
  });

  // 退出双保险（#19，审查第二批 P2）：只杀登记表里的自家引擎 PID 进程树。
  // 旧实现按镜像名全系统杀（taskkill /IM / pkill -f），会误杀用户其他
  // yt-dlp/ffmpeg/whisper；登记点覆盖 queue/subs/identify/asr 与本文件 ffmpeg/yt-dlp spawn。
  function killEngineSubprocesses() {
    procreg.killAllRegistered();
  }
  // 改名迁移通用函数（#27）：把 legacyName 目录下的 files（逐文件拷贝，断点续迁）/ dirs（同盘改名）搬入 userData。
  // 关键加固：仅当所有拷贝/改名都成功才写 doneMark 并封存旧目录——否则不写标记，下次启动自动重试，
  // 避免「标记已写但实际有文件漏迁」导致用户数据丢失（旧实现弱点在 doneMark 写在拷贝前、且失败也照写）。
  function migrateLegacyDir(legacyName, doneMark, files, dirs) {
    const userData = app.getPath('userData');
    const legacy = path.join(path.dirname(userData), legacyName);
    if (!fs.existsSync(legacy) || fs.existsSync(doneMark)) return;
    let ok = true;
    for (const f of files) {
      const s = path.join(legacy, f), d = path.join(userData, f);
      if (fs.existsSync(s) && !fs.existsSync(d)) {   // 目标已存在一律不覆盖现行数据（半拷贝靠 tmp+rename+校验防，不靠覆盖）；DGO 先迁=新代优先
        try { const tmp = d + '.migtmp'; fs.copyFileSync(s, tmp); if (fs.statSync(tmp).size !== fs.statSync(s).size) throw new Error('size mismatch'); if (f.endsWith('.json')) JSON.parse(fs.readFileSync(tmp, 'utf-8')); fs.renameSync(tmp, d); }
        catch (e) { console.warn('[migrate] copy fail:', f, e.message); ok = false; }
      }
    }
    for (const dir of dirs) {
      const s = path.join(legacy, dir), d = path.join(userData, dir);
      if (fs.existsSync(s) && !fs.existsSync(d)) {
        try { fs.renameSync(s, d); } catch (e) { console.warn('[migrate] rename fail:', dir, e.message); ok = false; }
      }
    }
    if (!ok) { console.log('[migrate] ' + legacyName + ' 部分迁移失败，不写完成标记，下次启动重试'); return; }
    try { fs.writeFileSync(doneMark, String(Date.now())); } catch (e) {}
    try { fs.renameSync(legacy, legacy + '.migrated-bak'); }   // 封存旧目录（内含明文 cookies.txt，凭证不散落）
    catch (e) { try { fs.unlinkSync(path.join(legacy, 'cookies.txt')); } catch (e2) {} }   // 改名不成至少删明文凭证
    console.log('[migrate] ' + legacyName + ' → Keepsake 数据迁移完成');
  }
  // ===== AI 文稿后处理（BYOK：任意 OpenAI 兼容接口，key 经 safeStorage 加密后存本地 settings.json）=====
  ipcMain.handle('ai:getConfig', () => {
    const c = settings.get();
    return { url: c.aiUrl || '', key: '', hasKey: !!c.aiKey, keyMask: c.aiKey ? '••••••••' : '', model: c.aiModel || '', ready: ai.ready() };
  });
  ipcMain.handle('ai:saveConfig', (e, cfg) => {
    const _k = String(cfg.key || '').trim();
    const _newUrl = String(cfg.url || '').trim(); const _urlChanged = _newUrl !== (settings.get().aiUrl || '');
    const _sr = settings.set({ aiUrl: _newUrl, ...(_k ? { aiKey: secure.encryptSecret(_k) } : (_urlChanged ? { aiKey: '' } : {})), aiModel: String(cfg.model || '').trim() });
    if (_sr._saveOk === false) return settingsSaveResult(_sr, { ready: ai.ready() });   // 落盘失败不重配运行时
    const c = settings.get();
    ai.configure({ url: c.aiUrl, key: secure.decryptSecret(c.aiKey), model: c.aiModel });
    return { ok: true, ready: ai.ready() };
  });
  // 拉取模型列表：只读 settings 的 aiUrl/aiKey，避免依赖 CFG 是否最新（ai.js 的 fetchModels 自行处理 GET + 解析 + 兜底）
  ipcMain.handle('ai:fetchModels', () => {
    const s = settings.get();
    return ai.fetchModels(s.aiUrl, secure.decryptSecret(s.aiKey));
  });
  // 对有文本源的条目跑 AI：读转写稿 / note.md / article.md（U1 统一走 aiTextSource），结果存同名 .ai.md
  // 补 insideOutDir 校验（同文件其他文件操作都有，唯独这里漏了 → 越界读写）
  ipcMain.handle('ai:run', async (e, { p, task }) => {
    try {
      // P2 安全组①：先把 p 本身规范化并验界，再段内剥扩展名——旧正则跨段
      // 吞噬可让校验对象（界内 base）与读取对象（界外真实路径）分叉越界读。
      const resolved = insideOutDir(p);
      if (!resolved) return { ok: false, reason: '路径不在下载目录内' };
      const base = stripFileExt(resolved);
      if (!insideOutDir(base)) return { ok: false, reason: '路径不在下载目录内' };
      const src0 = aiTextSource(resolved);
      const src = src0 ? insideOutDir(src0) : null;   // 文本源（同名 txt/note.md/article.md）同样验界，防链接逃逸
      if (!src) return { ok: false, reason: '该内容还没有文本源——视频先点 📝 转写，笔记/文章需归档时保存正文（.md）' };
      const text = fs.readFileSync(src, 'utf-8');
      const out = await ai.run(task, text);
      const outFile = insideOutDir(base + '.ai.md');
      if (!outFile) return { ok: false, reason: '路径不在下载目录内' };
      fs.writeFileSync(outFile, out);
      if (win && !win.isDestroyed()) win.webContents.send('library:changed');
      return { ok: true, text: out, file: outFile };
    } catch (err) { return { ok: false, reason: String(err.message || err).slice(0, 200) }; }
  });

  // 打开外部链接（订阅「源头已删除」明细点回源用）：白名单域名，防渲染层被诱导开任意 URL。
  // 改用 URL 解析锚定主机名——原前缀正则可被 https://evil-bilibili.com/ 这类字符串绕过
  ipcMain.handle('app:openExternal', (e, url) => {
    let u = null;
    try { u = new URL(String(url || '')); } catch (err) { return { ok: false, reason: '非白名单链接' }; }
    if (u.protocol !== 'https:') return { ok: false, reason: '非白名单链接' };
    const ALLOW_HOSTS = ['bilibili.com', 'x.com', 'twitter.com', 'youtube.com', 'pixiv.net', 'weibo.com',
      'danbooru.donmai.us', 'gelbooru.com', 'yande.re', 'konachan.com', 'konachan.net', 'artstation.com',
      'deviantart.com', 'imgur.com', 'flickr.com', 'tumblr.com', 'reddit.com', 'tiktok.com', 'instagram.com',
      'github.com', 'gist.github.com', 'xiaohongshu.com', 'xhslink.com', 'douyin.com', 'iesdouyin.com', 'kuaishou.com', 'zhihu.com', 'weixin.qq.com', 'mp.weixin.qq.com', 'channels.weixin.qq.com'];   // github.com：更新弹窗「去 GitHub 下载」用
    const host = u.hostname.toLowerCase();
    const ok = ALLOW_HOSTS.some(h => host === h || host.endsWith('.' + h)) || /^pinterest\.\w+$/.test(host);
    if (!ok) return { ok: false, reason: '非白名单链接' };
    shell.openExternal(u.href);   // 用已校验过的规范化 URL，杜绝传入字符串被二次解析绕过
    return { ok: true };
  });

  // 打开文件夹/定位文件：只允许操作下载目录内部的路径（防任意路径注入）
  ipcMain.handle('app:openFolder', (e, p) => {
    const resolved = insideAllowedDir(p);
    if (!resolved) return { ok: false, reason: '只允许打开下载目录或引擎/模型目录内的路径' };
    let st = null;
    try { st = fs.statSync(resolved); } catch { return { ok: false, reason: '路径不存在' }; }
    if (st.isFile()) { shell.showItemInFolder(resolved); return { ok: true }; }
    return shell.openPath(resolved).then(err => err ? { ok: false, reason: err } : { ok: true });
  });

  // 直接打开本地文件（视频/图片用系统默认程序播放/查看；媒体库点卡即看，不在信息层多绕一步）
  ipcMain.handle('app:openFile', (e, p) => {
    const resolved = insideAllowedDir(p);
    if (!resolved) return { ok: false, reason: '只允许打开下载目录内的文件' };
    let st = null;
    try { st = fs.statSync(resolved); } catch { return { ok: false, reason: '文件不存在' }; }
    if (!st.isFile()) return { ok: false, reason: '不是文件' };
    // P2 媒体扩展名白名单（黑名单可被 .lnk/.hta/.jar 等绕过）；非媒体走「打开文件夹」定位
    if (!isOpenableMediaFile(resolved)) return { ok: false, reason: '只直接打开音视频/图片/漫画册文件，其他类型请用「打开文件夹」定位' };
    return shell.openPath(resolved).then(err => err ? { ok: false, reason: err } : { ok: true });
  });

  // ===== 订阅（RSS）=====
  // 串行化队列——定时轮/手动检查/添加订阅触发的首检串行执行，不再互相吞掉。
  // 夜审计⑤：轮次合并（check_coalesce）——定时轮撞运行轮次丢弃本 tick 不积压，
  // 手动全轮/同 id 单查合并共享；旧 _subChain 无界积压会变连续打站。
  // 站点检查错峰闸：host -> 上次检查时刻（A 方案，X 封号实证；间隔规则见 subs.checkGapMs）
  // R1 风控调度：错峰时刻改由 strategy.site-state.json 持久化（重启不清零，防重启后同站连查），不再用内存 Map
  // R1 风控调度：每 host 每轮检查配额——同站一轮最多查 K 个订阅，超出顺延下一轮（账号信誉是全局预算，防单轮内同站连打）
  const CHECK_ROUND_HOST_QUOTA = 5;
  // #24 删帖检测通知去重：记录各订阅已通知过的 gone id，避免已删除项每轮检查都重复弹通知
  const _goneNotified = new Map();   // subId -> Set<goneId>
  const _goneEverNotified = new Map();   // subId -> Set<goneId>；避免 gone 清空后旧条目再次出现时重复通知
  // M-A5 公众号登录失效提示去重：同批次多公众号订阅失效只弹一次托盘，重新登录成功后复位
  let _wereadExpiredToasted = false;
  let _xhsExpiredToasted = false;   // 小红书登录失效提示只弹一次（打开受控窗重新扫码后复位）
  let _ksExpiredToasted = false;    // 快手登录失效提示只弹一次（同语义）
  let _zhihuExpiredToasted = false; // 知乎登录/风控失效提示只弹一次（同语义）
  // 小红书标题带发帖日期（文件名/任务列表可按发帖时间对齐）；time 为 unix 秒，无则返回空串
  const xhsDate = (it) => {
    if (!it || !it.time) return '';
    const d = new Date(it.time * 1000), p = (n) => String(n).padStart(2, '0');
    return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())} `;
  };
  // B 落地小红书：解析单条笔记页 → 媒体直链（图组/视频）→ direct 引擎入队（与受控窗口「📥 归档」同一 payload 形态）。
  // 返回码：'ok' 已入队 / 'duplicate' 同笔记任务活跃中 / 'paused' 解析期间被暂停删除 /
  // 'resolve-fail' 解析失败或无媒体（调用方记失败尝试，退避防每轮重解析打站点）。
  // P2（第五批）：检查/回溯是长 await 链，用户中途暂停/删除订阅后不得再入队。
  // 入队前一刻重查存活态（real 是捕获的旧引用，删除后对象仍在但已不在订阅表）
  function subStillActive(id) { const cur = subs.get(id); return !!cur && !cur.userPaused; }
  async function enqueueXhsNote(noteUrl, title, sub, knownId, extra = {}) {
    // P2（第三批③⑦）：同笔记已有活跃/已忽略任务时解析前就返回——xsec_token
    // 会轮换、页面 URL 身份对不上时靠 knownId 认；省一次打站点的解析，
    // 已忽略笔记也不再每轮解析重推。
    if (knownId && [...queue.items.values()].some(x => Array.isArray(x._knownIds) && x._knownIds.includes(knownId)
      && ['queued', 'downloading', 'held', 'ignored'].includes(x.status))) return 'duplicate';
    let meta = null;
    try { meta = await xhs.resolveNote(noteUrl); } catch (e) { return 'resolve-fail'; }
    if (!subStillActive(sub.id)) return 'paused';   // 解析期间被暂停/删除：不入队、不记 known
    // 归档文本化 T1：正文全文/时间/原文链接随 payload 落到 note.md（订阅路径 meta 来自 resolveNote）
    const base = { site: 'xiaohongshu', title: meta.title || title, uploader: meta.uploader || null, vid: meta.vid || null, coverUrl: null, headers: meta.headers, noteText: meta.noteText || '', noteTime: meta.noteTime || null, noteUrl: noteUrl };
    // 视频优先：视频笔记的 imageList 里也带封面帧，图组先判会把视频笔记误判成图组（只下封面）
    // 第二批残留：direct payload 过 dispatch 同款网络闸（netguard.normalizeMediaUrl）——
    // resolveNote 的直链来自页面 __INITIAL_STATE__，可被污染指向内网；https 公网才放行
    const videoUrl = typeof meta.videoUrl === 'string' ? netguard.normalizeMediaUrl(meta.videoUrl) : null;
    const imageUrls = Array.isArray(meta.imageUrls)
      ? meta.imageUrls.map(u => netguard.normalizeMediaUrl(u)).filter(Boolean).slice(0, 200) : [];
    const payload = videoUrl
      ? { ...base, kind: 'video', directUrl: videoUrl, directUrls: null }
      : imageUrls.length
        ? { ...base, kind: 'images', directUrl: null, directUrls: imageUrls } : null;
    if (!payload) return 'resolve-fail';
    // P2（第三批③）：任务 url 用笔记页（稳定身份），不用签名 CDN 直链——
    // 旧实现 queue.add(first) 拿签名直链做去重/串行/忽略/来源键，每次
    // 解析签名都变，同笔记可并发双下共写同一 .part。直链只进 payload。
    const t = queue.add(noteUrl, { engine: 'direct', title, uploader: payload.uploader, _directPayload: payload, _subId: sub.id, _knownIds: knownId ? [knownId] : null, _pageUrl: noteUrl, _backfill: !!extra.backfill, _backfillAuto: !!extra.backfillAuto, _audio: !!sub.autoAudio, _transcribe: !!sub.autoTranscribe });
    if (t && t.duplicate) return 'duplicate';
    if (t && t.status === 'ignored') return 'duplicate';   // 已忽略：不记失败尝试、不重复推
    return 'ok';
  }
  const _checkCoalescer = createCheckCoalescer((onlyId, opts) => doCheckAllSubs(onlyId, opts));
  function checkAllSubs(onlyId = null, opts = {}) {
    return _checkCoalescer.schedule(onlyId, opts);
  }
  // 订阅关键词过滤：kw 为空=全收；否则标题/文件名含任一关键词才入队（known 照常记录，不影响增量比对）
  function kwMatch(sub, text) {
    if (!sub.kw || !sub.kw.length) return true;
    const t = String(text || '').toLowerCase();
    return sub.kw.some(k => t.includes(String(k).toLowerCase()));
  }
  // feed 条目链接 → 引擎分流（RSS 语义）：视频/图站/直连按现有 identify 规则走对应引擎，
  // 不硬塞 article（博客 feed 里混播客/视频也能走对）；剩余 unknown（普通网页）→ article 引擎
  // （RSS 订阅的本意就是文字内容，article 引擎有 Readability 兜底，覆盖绝大多数博客文章页）
  function engineForFeedItem(url) {
    const cls = identify.classify(url);
    if (cls.engine === 'yt-dlp' || cls.engine === 'gallery-dl' || cls.engine === 'direct') return cls.engine;
    return 'article';
  }
  async function doCheckAllSubs(onlyId, opts = {}) {
    try {
      const results = [];
      const _hostQuota = new Map();   // R1：本轮 host -> 已检查订阅数（每轮重置）
      for (const sub of subs.list()) {
        if (onlyId && sub.id !== onlyId) continue;
        const real = subs.get(sub.id);
        if (real.userPaused) { results.push({ id: sub.id, ok: false, reason: '已暂停（手动）' }); continue; }   // #70②
        if (real.paused) {
          // 手动单查自动解除连续失败暂停：cookie/授权修好后用户点 ⟳ 应立即生效，而非强制先点 ▶ 恢复。
          // 根因场景：IG 订阅在没 cookie 时期被 failStreak≥3 自动暂停，cookie 导入后点 ⟳ 仍被这里拦住（实测）
          if (onlyId === sub.id) { real.paused = false; real.failStreak = 0; real.lastError = null; subs.save(); }
          else { results.push({ id: sub.id, ok: false, reason: '已暂停（连续失败）' }); continue; }
        }
        // #70② 频率档位：订阅可设更长间隔（10/30/60 分钟）；手动单查（onlyId）不受限
        // 夜审计⑦：到期基准含失败/尝试时刻（subs.intervalDue）——旧实现只看
        // 成功才更新的 lastCheck，失败订阅 30/60 分钟档实际每 10 分钟重试。
        if (!onlyId && !subs.intervalDue(real, Date.now(), CHECK_INTERVAL_MS / 60000)) {
          results.push({ id: sub.id, name: sub.name, ok: false, reason: '间隔未到（订阅 ⚙ 可调频率）' });   // 跳过留痕，UI 不再静默
          continue;
        }
        // M-A5 公众号追更预检：weread 会话未登录/已过期 → 短路跳过，不计 failStreak。
        // 失效是会话问题而非站点故障：计入 failStreak 只会连坐 3 轮后自动暂停，
        // 用户重新扫码后还得再多点一次 ▶，不如不记（真正网络故障仍走下方 catch 常规路径）
        if (real.kind === 'weread') {
          // m3：功能总开关关闭 → 静默跳过（不弹托盘不误报登录失效），存量订阅等重新开启后自然恢复
          if (settings.get().wereadEnabled === false) {
            results.push({ id: sub.id, name: sub.name, ok: false, reason: '公众号追更功能已关闭（设置页可开启）' });
            continue;
          }
          let wst = null;
          try { wst = await weread.wereadState(); } catch (e2) { wst = { loggedIn: false, expired: false }; }
          if (!wst.loggedIn || wst.expired) {
            if (!_wereadExpiredToasted) {
              notifyTray('公众号追更 · 需要重新登录', sub.name + ' 的检查已跳过，请到订阅页重新扫码登录');
              _wereadExpiredToasted = true;
            }
            results.push({ id: sub.id, name: sub.name, ok: false, reason: wst.expired ? '登录已过期，请重新扫码' : '未登录，请先扫码登录' });
            continue;
          }
        }
        // R1 风控调度：站点熔断贯通——host 熔断中时巡检跳过（此前只有下载队列吃熔断，
        // 巡检照打等于绕过熔断保护继续消耗账号信誉）。手动单查（onlyId）保留豁免（修好 cookie 立即生效的既定语义），
        // 风险确认与审计留痕属 R2
        if (!onlyId && strategy.isBreakered(real.url)) {
          results.push({ id: sub.id, name: sub.name, ok: false, reason: `站点冷却中（剩 ${Math.ceil(strategy.breakerRemainMs(real.url) / 60000)} 分钟，防风控升级）` });
          continue;
        }
        // R4 降级阶梯最高级：host 全日冷却 → 该站订阅转观察档（发现新增不入队，徽章提示待批准；
        // 用户在订阅卡「批准执行」或次日冷却到期后恢复）
        if (strategy.isDayCooled(real.url) && !real.observe) { subs.setObserve(real.id); } try { subs.expireObserve(); } catch(e) {}
        if (real.observe && !strategy.isDayCooled(real.url) && real.observeSince && Date.now() - real.observeSince > 24*3600*1000) { real.observe = false; real.observeFreshCount = 0; subs.save(); }
        // R2 手动覆盖纪律：熔断中的手动单查先要确认——首次调用返回 needConfirm 由前端弹层，
        // 用户确认后 bypassBreaker=true 才放行，并写本地审计日志（时间/订阅/是否绕熔断）
        if (onlyId === sub.id && strategy.isBreakered(real.url)) {
          if (!opts.bypassBreaker) {
            return [{ id: sub.id, name: sub.name, needConfirm: true, remainMin: Math.ceil(strategy.breakerRemainMs(real.url) / 60000) }];
          }
          strategy.auditLog({ action: 'manual-check-bypass', sub: sub.name, subId: sub.id, host: subs.checkGapHost(real.url), bypassBreaker: true });
        }
        // R1 风控调度：每 host 每轮配额（手动单查不受限）
        const _quotaHost = subs.checkGapHost(real.url);
        if (!onlyId && _quotaHost && (_hostQuota.get(_quotaHost) || 0) >= CHECK_ROUND_HOST_QUOTA) {
          results.push({ id: sub.id, name: sub.name, ok: false, reason: `本轮 ${_quotaHost} 检查配额已用完（${CHECK_ROUND_HOST_QUOTA} 个），顺延下一轮` });
          continue;
        }
        // R3 每日 host 预算：达限后当日剩余轮次跳过该 host 全部订阅（显形原因，明日自动恢复；手动单查豁免）
        if (strategy.budgetExceeded(real.url, real.kind) && !(onlyId && opts.bypassBreaker)) {
          const bu = strategy.budgetUsed(real.url, real.kind);
          results.push({ id: sub.id, name: sub.name, ok: false, reason: `今日该平台检查预算已用完（${bu.used}/${bu.budget}），明日自动恢复` });
          continue;
        }
        try {
          real.lastAttemptAt = Date.now();   // 夜审计⑦ 真发起检查才起算间隔（配额/熔断/预算跳过不算尝试，防饿死）
          // 站点错峰闸（手动单查也吃闸）：同 host 间隔敏感站 60s/默认 15s；等待期间按钮 busy 转圈即「排队中」反馈
          const _host = subs.checkGapHost(real.url);
          if (_host) {
            const wait = subs.checkGapMs(real.url, strategy.siteCheckAt(_host), Date.now());
            if (wait > 0) {
              if (onlyId === sub.id && win && !win.isDestroyed()) win.webContents.send('toast:event', { msg: `${real.name || _host} 站点检查错峰中：${Math.ceil(wait / 1000)}s 后自动开始（防连续访问触发站点风控）` });
              await new Promise(r => setTimeout(r, wait));
            }
            strategy.setSiteCheckAt(_host, Date.now());
            if (_quotaHost) _hostQuota.set(_quotaHost, (_hostQuota.get(_quotaHost) || 0) + 1);
          }
          strategy.recordCheck(real.url);   // R3 每日预算计数（实际发起检查才计）
          // 占位名/URL 兜底名（订阅 N、Instagram · nasa）先补救：入队标题才有真名，不再出现「订阅 3」这种标记（bilibili 也在 refreshName 覆盖范围内）
          if ((real.name || '').startsWith('订阅 ') || real._auto) { try { await subs.refreshName(real.id); } catch (e) {} }
          const gdlSeqs = [];   // gallery-dl 型订阅：新内容只有序号没有独立 URL，先收集再合并连续段
          queue.beginBatch();   // S-queue 批量入队：批内 add 查重走索引 O(1)/不 tick/push，结束统一一次（百条回溯不再 O(n²) 卡主进程）
          try {
            const r = await subs.checkSub(real, (s, it) => {
              if (!subStillActive(real.id)) return false;   // P2：拉清单期间暂停/删除 → 全批不入队（false=不记 known，恢复后下轮补查）
              if (it.type === 'text') return 'skip';   // 纯文字动态无媒体，只记录不入队
              // R4 观察档：发现新增不入队（返回 false 不记 known，下轮仍算 fresh；用户「批准执行」后自然入队）
              if (real.observe) return false;   // P3 计数只在 subs.checkSub 一处（recordObserveFresh），此处逐条再加会双计
              if (!kwMatch(real, it.text || it.title)) return 'skip';   // 关键词不匹配：记 known 但不入队（text||title：探针字段错位兜底，第三批④）
              if (it.type === 'gdl') { gdlSeqs.push({ seq: it.seq, id: it.id }); return 'pending'; }   // 合并段真入队后才计数（duplicate 不谎报）
              // RSS feed 条目：按链接分流引擎（文章/视频/图站各自走对），不硬塞 article
              if (it.type === 'feed') {
                const url2 = subs.itemUrl(s, it);
                if (!url2) return 'skip';   // 无链接条目记 known 跳过（P2：返回 undefined 不记 known，每轮重复报新）
                const t2 = queue.add(url2, { engine: engineForFeedItem(url2), title: `[订阅] ${s.name} · ${(it.text || '新文章').slice(0, 40)}`, _subId: s.id, _knownIds: [it.id], _transcribe: !!real.autoTranscribe, _audio: !!real.autoAudio, _subs: !!real.autoSubs || !!settings.get().autoSubtitle });
                if (t2 && t2.duplicate) return false;   // 同 URL 已在队列：不记 known，下轮重查防吞
                return true;
              }
              // B 落地小红书新笔记：先解析笔记页拿媒体直链（图组/视频）再 direct 入队；返回 Promise 由 checkSub await
              if (s.kind === 'xhs-user') {
                const url2 = subs.itemUrl(s, it);
                if (!url2) return false;
                // P2（第三批⑦）：解析失败记失败尝试（退避/上限），不再每轮重解析打站点
                return enqueueXhsNote(url2, `[订阅] ${s.name} · ${xhsDate(it)}${(it.text || '新笔记').slice(0, 40)}`, s, it.id)
                  .then(code => {
                    if (code === 'resolve-fail') { try { subs.recordItemFailures(s.id, [it.id], '小红书笔记解析失败'); } catch (e) {} }
                    return code === 'ok';
                  });
              }
              // 快手新作品：单作品页直接入队——classify 命中 DIRECT_PATTERNS 走 direct 引擎（directprobe 快手分支现成），无需预解析
              if (s.kind === 'kuaishou-user') {
                const url2 = subs.itemUrl(s, it);
                if (!url2) return false;
                const t3 = queue.add(url2, { engine: 'direct', title: `[订阅] ${s.name} · ${(it.text || '新作品').slice(0, 40)}`, _subId: s.id, _knownIds: [it.id], _transcribe: !!real.autoTranscribe, _audio: !!real.autoAudio, _subs: !!real.autoSubs || !!settings.get().autoSubtitle });   // P1-3：快手单作品走 direct（漏传 engine 默认 unknown 直接 error）
                if (t3 && t3.duplicate) return false;   // 同 URL 已在队列：不记 known，下轮重查防吞
                return true;
              }
              // 知乎/B站专栏新文章：type=article，链接走 article 引擎（identify 已判 zhihu /p/、question/answer、bilibili read/cv）
              const engine = it.type === 'video' ? 'yt-dlp' : (it.type === 'article' ? 'article' : 'gallery-dl');
              // #70④ 自动转写 / U1b 抓官方字幕：订阅开关透传到队列标记（下载完自动转写；yt-dlp 抓平台字幕）
              const t = queue.add(subs.itemUrl(s, it), { engine, _guestDownload: subs.shouldGuestDownload(real), title: `[订阅] ${s.name} · ${it.text || it.type}`, _subId: s.id, _knownIds: [it.id], _transcribe: !!real.autoTranscribe, _audio: !!real.autoAudio, _subs: !!real.autoSubs || !!settings.get().autoSubtitle });
              if (t && t.duplicate) return false;   // 同 URL 任务已在队列（可能失败/被取消）→ 不记 known，下轮仍算 fresh 重查，防增量被永久吞掉
              return true;
            }, { forceRetry: !!onlyId });   // P2（第三批⑦）：手动单查 = 用户明确重试，绕过失败退避/上限
            // gdl 新内容：连续序号合并成 range 段（如 1,2,3,7 → 1-3 与 7 两段），gallery-dl 按段拉取
            if (gdlSeqs.length && subStillActive(real.id)) {   // P2：同上，合并段入队前重查
              gdlSeqs.sort((x, y) => x.seq - y.seq);
              const runs = [];
              for (const q of gdlSeqs) {
                const last = runs[runs.length - 1];
                if (last && q.seq === last[1] + 1) { last[1] = q.seq; last[2].push(q.id); } else runs.push([q.seq, q.seq, [q.id]]);
              }
              for (const [a, b, ids] of runs) {
                const gt = queue.add(real.url, { engine: 'gallery-dl', _guestDownload: subs.shouldGuestDownload(real), _range: a === b ? String(a) : `${a}-${b}`,
                  title: `[订阅] ${real.name} · 新内容 #${a}${b !== a ? '-' + b : ''}`, _subId: real.id, _knownIds: ids, _subs: !!real.autoSubs, _audio: !!real.autoAudio, _transcribe: !!real.autoTranscribe });
                if (gt && gt.duplicate) { /* 已有活跃任务：不记 known，下轮重查 */ }
                else { r.enqueued = (r.enqueued || 0) + ids.length; r.newCount = r.enqueued; real.lastNew = (real.lastNew || 0) + ids.length; }
              }
            }
            real.failStreak = 0;
          } finally { queue.endBatch(); }   // 异常也必须收批（否则 _batchDepth 泄漏、push 永久被抑制）
          real.lastError = null;   // 检查通过：清失败原因（UI「检查失败」态复位）
          subs.refreshName(real.id);   // 占位名补救（bilibili/gdl/x 都覆盖；已修好的直接跳过）
          // 新订阅自动全量（用户需求：订阅=要全部）：首检建好基线就自动回溯。
          // P2（第三批⑤）：入队即清标记是假完成——任务失败/取消后历史条目
          // 永不补。标记保留到回溯一轮零新增（全部已处置/失败耗尽）才清；
          // 活跃任务在跑时 wait 不重复拉清单；用户取消过自动回溯任务则停。
          if (subs.shouldRunAutoBackfill(real, r) && subStillActive(real.id)) {   // P1：partial 轮不跑回溯（防每轮重跑）；P2：检查期间暂停/删除不再触发
            const decision = subs.autoBackfillDecision(real, [...queue.items.values()]);
            if (decision === 'clear-canceled' || decision === 'clear-done' || decision === 'clear-failed') {
              // 夜审计①：证据落 sub（recordBackfillOutcome），任务淘汰后不复活
              subs.recordBackfillOutcome(real, decision === 'clear-done' ? 'done' : decision === 'clear-canceled' ? 'canceled' : 'error', Date.now(), real.backfillLastError);
              if (decision === 'clear-failed') real.backfillFailedAt = real.backfillFailedAt || Date.now();
              subs.save();
              log.info('subs', `自动回溯结束（${decision === 'clear-canceled' ? '用户取消' : decision === 'clear-failed' ? '连续失败停自动重试' : '整页任务完成'}）: ${real.name}`);
            } else if (decision === 'run') {
              runBackfill(real, { auto: true }).then(r2 => {
                if (!r2 || !r2.ok) return;
                if (r2.windowCapped) {
                  // 夜审计⑥：weread 拉满 5 页未证拉完——显形停自动重试
                  // （每轮重拉 5 页是风控面），不清成「已完成」假象。
                  real.autoBackfill = false; real.backfillWindowCapped = true; subs.save();
                  log.warn('subs', `自动回溯窗口拉满未证拉完，停自动重试: ${real.name}（${r2.partialReason || ''}）`);
                  toastMsg('公众号回溯已拉满 5 页，更早文章未确认拉完：' + real.name);
                  return;
                }
                delete real.backfillFailStreak; delete real.backfillNextAt;   // 清单拉取成功，失败退避复位
                if (!r2.partial && !(r2.added > 0) && !(r2.pendingActive > 0) && !(r2.skippedBackoff > 0)) {   // 退避中条目未处置完不清标记（到期后自动补）
                  subs.recordBackfillOutcome(real, 'done');
                  log.info('subs', `自动回溯完成（零新增，已处置 ${r2.skippedDone || 0} / 失败耗尽 ${r2.skippedFailed || 0}）: ${real.name}`);
                }
                subs.save();
              }).catch(() => {});   // 失败退避在 runBackfill 内记录（夜审计①）
            }
          }
          // 夜审计②：断档补回溯（锚点限定，只补中间篇不拉全历史）。
          // 观察档不自动补（等用户批准）；退避未到期不重打；浅窗 kind 只显形。
          if (real.gapPending && subs.GAP_BACKFILL_KINDS.has(real.kind) && !real.observe
              && subStillActive(real.id) && !(real.gapNextAt && real.gapNextAt > Date.now())) {
            runGapBackfill(real).catch(() => {});
          }
          results.push({ id: sub.id, name: sub.name, ...r });
          log.info('subs', `检查 ${sub.name}: fresh=${r.fresh} enqueued=${r.enqueued || 0} gone=${r.gone} total=${r.total}`);
          // P3：通知只按真入队数（基线整窗/latestN 跳过/纯文字/关键词/观察档都不算「已入库」）
          if (r.ok && Number(r.enqueued) > 0) pushEvent('subNew', '订阅更新 · ' + sub.name, `发现 ${r.enqueued} 条新内容，已加入下载队列。`);
          // #24 删帖检测命中：与已通知集合比对，仅对「新增」命中弹通知（gone 里的旧条目每轮仍在，不重复骚扰）
          {
            const prev = _goneNotified.get(sub.id) || new Set();
            const cur = new Set(real.gone || []);
            const ever = _goneEverNotified.get(sub.id) || new Set();
            const newly = [...cur].filter(id => !prev.has(id) && !ever.has(id));
            _goneNotified.set(sub.id, cur);   // 每轮替换快照（含清空），让新命中的 id 下一轮可被发现
            if (newly.length) {
              for (const id of newly) ever.add(id);
              _goneEverNotified.set(sub.id, ever);
              notifyTray('源站已删 · ' + sub.name, `发现 ${newly.length} 条内容已被作者删除（源站已不可见），你的本地存档不受影响，可在订阅卡片查看 / 导出删帖清单。`);
              pushEvent('gone', '删帖检测命中 · ' + sub.name, `发现 ${newly.length} 条内容已被作者删除（源站已不可见），你的本地存档不受影响。`);   // 通知渠道增强：人不在电脑前也能第一时间知道
            }
          }
        } catch (e) {
          // B 落地：小红书登录态失效（fetchPosted 抛 e.xhsExpired）——同公众号 wereadExpired 语义：
          // 不计 failStreak、不自动暂停，打开受控窗重新扫码后自然恢复
          if (e && e.xhsExpired) {
            if (!_xhsExpiredToasted) {
              notifyTray('小红书订阅 · 需要重新登录', sub.name + ' 的检查已跳过，请打开小红书受控浏览器重新扫码登录');
              _xhsExpiredToasted = true;
            }
            results.push({ id: sub.id, name: sub.name, ok: false, reason: '小红书未登录/已过期，请打开受控浏览器扫码' });
            continue;
          }
          // 快手登录态失效（fetchProfile 抛 e.ksExpired）——同 xhsExpired 语义：不计 failStreak、不自动暂停
          if (e && e.ksExpired) {
            if (!_ksExpiredToasted) {
              notifyTray('快手订阅 · 需要重新登录', sub.name + ' 的检查已跳过，请打开快手受控浏览器重新登录');
              _ksExpiredToasted = true;
            }
            results.push({ id: sub.id, name: sub.name, ok: false, reason: '快手未登录/已过期，请打开受控浏览器登录' });
            continue;
          }
          // 知乎游客态被拦（fetchProfile 抛 e.zhihuExpired）——同 ksExpired 语义：不计 failStreak、不自动暂停
          if (e && e.zhihuExpired) {
            if (!_zhihuExpiredToasted) {
              notifyTray('知乎订阅 · 需要登录', sub.name + ' 的检查已跳过，请打开知乎受控浏览器登录知乎');
              _zhihuExpiredToasted = true;
            }
            results.push({ id: sub.id, name: sub.name, ok: false, reason: '知乎被风控拦截，请打开受控浏览器登录知乎' });
            continue;
          }
          // P3：快手/知乎清单为空但无法确认是真 0 作品（结构变化/风控空清单与
          // 新作者 0 作品不可区分）——不计 failStreak、不自动暂停，只显形待确认。
          if (e && (e.ksParseEmpty || e.zhihuParseEmpty)) {
            real.lastFailAt = Date.now();
            real.lastError = String(e.message).slice(0, 120);
            results.push({ id: sub.id, name: sub.name, ok: false, emptyUnconfirmed: true, reason: real.lastError });
            continue;
          }
          // M-A5：公众号登录会话在检查中途失效（fetchForSub 抛 e.wereadExpired）——
          // 与上方预检同语义：不计 failStreak、不自动暂停，等重新扫码后自然恢复
          if (e && e.wereadExpired) {
            if (!_wereadExpiredToasted) {
              notifyTray('公众号追更 · 登录已过期', sub.name + ' 请到订阅页重新扫码登录');
              _wereadExpiredToasted = true;
            }
            results.push({ id: sub.id, name: sub.name, ok: false, reason: '登录已过期，请重新扫码' });
            continue;
          }
          real.failStreak = (real.failStreak || 0) + 1;
          // P3 失败类型双计：reportCheckFailure 内部已 recordFailType 记账，旧实现紧接着
          // 再 recordFailType 一次，非 auth 失败每轮记 2 次、分布虚高。只调一处：
          // auth/other 在 reportCheckFailure 内只记账不喂熔断，rateLimit/forbidden 记账+熔断。
          try { strategy.reportCheckFailure(real.url, /rate|limit|429|频/i.test(String(e.message)) ? 'rateLimit' : /403|forbidden/i.test(String(e.message)) ? 'forbidden' : /cookie|登录|auth|expired/i.test(String(e.message)) ? 'auth' : 'other'); } catch(e2) {}
          // 失败态显式化：lastCheck 保持旧值不动，另记 lastFailAt/lastError——
          // 旧行为失败时UI永远显示「尚未检查」，用户根本不知道该站点是缺 cookie 还是网络断了
          real.lastFailAt = Date.now();
          real.lastError = String(e.message).slice(0, 120);
          if (real.failStreak >= 3) {
            real.paused = true; subs.save();   // 连续 3 轮失败暂停，防风控硬撞（状态落盘）
            notifyTray('订阅已自动暂停 · ' + sub.name, `连续 ${real.failStreak} 轮检查失败（${String(real.lastError || '原因未知').slice(0, 60)}），已暂停检查。排查后可在订阅卡片手动恢复。`);
            pushEvent('subPaused', '订阅已自动暂停 · ' + sub.name, `连续 ${real.failStreak} 轮检查失败（${String(real.lastError || '原因未知').slice(0, 80)}），已暂停。排查后手动恢复。`);   // 原先暂停无任何提醒，容易错过
          }
          log.warn('subs', `检查失败 ${sub.name}: ${real.lastError}`);
          // #24 轻量托盘通知：首次失败即提示（连续失败不再重复骚扰），让用户知道某订阅为什么没更新
          if (real.failStreak === 1) notifyTray('订阅检查失败 · ' + sub.name, real.lastError);
          results.push({ id: sub.id, name: sub.name, ok: false, reason: real.lastError });
        }
      }
      try { subs.save(); } catch (e) {}   // 夜审计⑦ lastAttemptAt/lastFailAt 落盘，重启后间隔不失效
      if (win && !win.isDestroyed()) win.webContents.send('subs:changed', subs.list());
      return results;
    } finally { }
  }
  // #43 只读订阅状态：不触发网络请求、不修改调度状态。订阅 URL 是现有已存映射依据；
  // strategy 使用实际 URL host，只有已知策略域名且订阅 URL host 本身即目标 host 时才返回冷却，其他情况明确不可用。
  ipcMain.handle('subs:getStatus', () => observability.subscriptionStatuses(subs.list(), strategy));
  ipcMain.handle('storage:getDownloadCapacity', () => observability.downloadCapacity(fs, settings.get().outDir));
  ipcMain.handle('subs:list', () => subs.list());
  // 一键直达订阅原链接：URL 由主进程按 id 从订阅表取，不信任渲染层传 URL（防注入钓鱼）；
  // 只放行 https（订阅都是 http(s)），不做站点白名单——订阅本来就是用户自己加的，打开自己的订阅页没有额外风险
  ipcMain.handle('subs:openUrl', (e, { id }) => {
    const sub = subs.list().find(s => s.id === id);
    const url = sub && sub.url;
    if (!url || !/^https:\/\//i.test(url)) return { ok: false, reason: '订阅链接缺失或不是 https，已在主进程拦截' };
    shell.openExternal(url);
    return { ok: true };
  });
  // 媒体库一键直达来源：URL 由主进程按文件路径查来源索引取得。
  // 索引只记录建档之后的下载（source.js 的诚实声明），老文件查不到要明说，别让用户以为按钮坏了
  ipcMain.handle('lib:openSource', (e, { filePath }) => {
    const src = source.get(String(filePath || ''));
    if (!src || !src.url) return { ok: false, reason: '这个文件没有来源记录：来源索引只记录建档之后的下载，老文件查不到' };
    if (!/^https:\/\//i.test(src.url)) return { ok: false, reason: '来源链接不是 https，已在主进程拦截' };
    shell.openExternal(src.url);
    return { ok: true };
  });
  // A2 第二步：按文件路径反查归档清单（五问数据）；无清单返回 null（UI 显形「未记录」，不伪造完整）
  ipcMain.handle('archive:getByPath', (e, { filePath }) => {
    if (!insideOutDir(String(filePath || ''))) return { ok: false, reason: '路径不在下载目录内', manifest: null };
    const m = source.archiveByPath(String(filePath || ''));
    if (!m) return { ok: true, manifest: null };
    const v = source.verifyArchive(m.archiveId || m.url); return { ok: true, manifest: { url: m.url, via: m.via, capturedAt: m.capturedAt, expectedFiles: m.expectedFiles, expectedKnown: m.expectedKnown, actualFiles: v && v.actualFiles != null ? v.actualFiles : m.actualFiles, missingFiles: v ? v.missingFiles : [], files: m.files } };
  });
  // 08 文稿页签正文：只读下载目录内同名文稿（txt/srt/note.md/md/文章 article.md），上限截断显形
  ipcMain.handle('archive:readText', (e, { filePath }) => {
    const p = insideOutDir(String(filePath || ''));
    if (!p) return { ok: false, reason: '路径不在下载目录内' };
    const _sub = asr.findSubtitle(p);
    const cands = [path.join(p, 'article.md'), stripFileExt(p) + '.txt', ...(_sub ? [_sub.path] : []), path.join(path.dirname(p), 'note.md'), stripFileExt(p) + '.md'];
    for (const cand of cands) {
      try {
        const st = fs.statSync(cand);
        if (!st.isFile() || !st.size) continue;
        const CAP = 200000;
        const fd = fs.openSync(cand, 'r');
        const buf = Buffer.alloc(Math.min(st.size, CAP));
        fs.readSync(fd, buf, 0, buf.length, 0); fs.closeSync(fd);
        return { ok: true, src: cand, text: buf.toString('utf-8'), truncated: st.size > CAP, bytes: st.size };
      } catch (err) {}
    }
    return { ok: false, reason: '没有找到同名文稿文件' };
  });
  ipcMain.handle('subs:add', (e, { url, name, maxBackfill }) => {
    const r = subs.add(url, name, maxBackfill);
    // 添加即检查：首检建基线 → 自动全量回溯立刻开跑（不等 10 分钟轮询）
    if (r.ok) checkAllSubs(r.sub.id).catch(() => {});
    return r;
  });
  // 关键词过滤设置（空=全收）
  ipcMain.handle('subs:setKw', (e, { id, kw }) => {
    const s = subs.get(id);
    if (!s) return { ok: false, reason: '订阅不存在' };
    s.kw = String(kw || '').split(/[,，\s]+/).map(x => x.trim()).filter(Boolean).slice(0, 20);
    subs.save();
    if (win && !win.isDestroyed()) win.webContents.send('subs:changed', subs.list());
    return { ok: true, kw: s.kw };
  });
  ipcMain.handle('subs:remove', (e, { id }) => subs.remove(id));
  ipcMain.handle('subs:check', (e, { id, bypass }) => checkAllSubs(id || null, { bypassBreaker: !!bypass }));
  // R2 全部同步预览：点击前显形「将检查 N 个平台 / M 个订阅 / X 轮错峰 / Y 个冷却中将跳过」（§3.5）
  ipcMain.handle('subs:checkPreview', () => {
    const buckets = { willCheck:0, paused:0, intervalSkip:0, coolingSkip:0, budgetSkip:0, observeSkip:0, loginSkip:0 };
    const hosts = new Map(); const quota = new Map();
    for (const s of subs.list()) {
      if (s.userPaused || s.paused) { buckets.paused++; continue; }
      if (!subs.intervalDue(s, Date.now(), CHECK_INTERVAL_MS/60000)) { buckets.intervalSkip++; continue; }   // 夜审计⑦ 与检查轮同口径
      if (s.kind==='weread' && settings.get().wereadEnabled===false) { buckets.loginSkip++; continue; }
      if (strategy.isBreakered(s.url)) { buckets.coolingSkip++; continue; }
      if (strategy.budgetExceeded(s.url, s.kind)) { buckets.budgetSkip++; continue; }
      const h = subs.checkGapHost(s.url) || '_direct';
      if ((quota.get(h)||0) >= CHECK_ROUND_HOST_QUOTA) { buckets.coolingSkip++; continue; }
      quota.set(h,(quota.get(h)||0)+1); hosts.set(h,(hosts.get(h)||0)+1); buckets.willCheck++;
      if (s.observe) buckets.observeSkip++;
    }
    let rounds=1; for (const [,n] of hosts) rounds=Math.max(rounds, Math.ceil(n/CHECK_ROUND_HOST_QUOTA));
    return { platforms: hosts.size, subs: buckets.willCheck, cooling: buckets.coolingSkip, rounds, quota: CHECK_ROUND_HOST_QUOTA, intervalMin: Math.round(CHECK_INTERVAL_MS/60000), ...buckets };
  });
  // R4 账号风险摘要：各平台今日预算/冷却/全日冷却/失败类型 + 手动绕闸审计近 20 条（本地留痕，不遥测）
  ipcMain.handle('risk:summary', () => ({
    hosts: strategy.accountSummary(),
    audit: strategy.getAudit(20),
    observeSubs: subs.list().filter(s => s.observe).map(s => ({ id: s.id, name: s.name })),
  }));
  // R4 全日冷却用户确认解除（写审计；次日到期本就自动解除）
  ipcMain.handle('risk:clearDayCool', (e, { host }) => {
    const h = String(host || '');
    const ok = (strategy.clearDayCoolByHost ? strategy.clearDayCoolByHost(h) : strategy.clearDayCool(h.startsWith('http') ? h : 'https://' + h));
    let clearedObserve = 0;
    if (ok) { for (const s of subs.list()) { const real = subs.get(s.id); if (real && real.observe && (subs.checkGapHost(real.url) === h || real.url.includes(h))) { real.observe = false; real.observeFreshCount = 0; clearedObserve++; } } if (clearedObserve) subs.save(); strategy.auditLog({ action: 'daycool-clear', host: h, clearedObserve }); }
    return { ok, clearedObserve };
  });
  // #70② 订阅属性：暂停/分组/频率/自动转写（白名单见 subs.update）
  ipcMain.handle('subs:update', (e, { id, patch }) => {
    if (patch && patch.observe === false) { const real = subs.get(id); if (real) { const rec = strategy.approveRecovery(real.url, { force: !!patch.clearDayCool }); if (!rec.ok) return { ok:false, reason: rec.reason || '仍在全日冷却中', remainMin: rec.remainMin }; subs.approveObserve(id); } }
    const r = subs.update(id, patch);
    if (r.ok && patch && patch.observe === false) { const real=subs.get(id); if(real){real.observeFreshCount=0;} checkAllSubs(id).catch(()=>{}); }
    // 手动改名 → 队列历史任务标题同步（旧任务还挂着「订阅 N」，改名后追平；机制同 onNameChange）
    if (r.ok && r.renamed) {
      const n = queue.renameSub(id, r.renamed);
      if (n && win && !win.isDestroyed()) win.webContents.send('queue:snapshot', queue.snapshot());
    }
    if (win && !win.isDestroyed()) win.webContents.send('subs:changed', subs.list());
    return r;
  });
  // 订阅卡片 📂：打开该订阅实际的下载子目录。
  // yt-dlp 结构 {outDir}/{site}/{uploader}；gallery-dl 结构 {outDir}/{category}/{作者目录}（x→twitter/xxx、weibo→weibo/xxx…）
  const GDL_CATEGORY = [
    [/pixiv\.net/i, 'pixiv'], [/weibo\./i, 'weibo'], [/danbooru/i, 'danbooru'], [/gelbooru/i, 'gelbooru'],
    [/yande\.re/i, 'yandere'], [/konachan/i, 'konachan'], [/artstation/i, 'artstation'], [/deviantart/i, 'deviantart'],
    [/imgur/i, 'imgur'], [/flickr/i, 'flickr'], [/pinterest/i, 'pinterest'], [/tumblr/i, 'tumblr'],
    [/reddit/i, 'reddit'], [/tiktok/i, 'tiktok'], [/instagram/i, 'instagram'],
  ];
  function subFolderCandidates(s) {
    const base = settings.get().outDir;
    // P2 路径穿越：name/handle/kind 拼路径前剥分隔符（存量恶意名/导入名兜底，
    // 写入侧 subs.sanitizeSubName 已清洗，这里是第二道）
    const seg = v => subs.sanitizeSubName(v);
    if (s.kind === 'x') {
      // twitter 提取器的目录名 = 作者 name（观察=handle）；显示名/命名都可能是别的，逐个候选
      return [path.join(base, 'twitter', seg(s.handle)), path.join(base, 'twitter', seg(s.name)), path.join(base, 'twitter')];
    }
    if (s.kind === 'gdl') {
      const cat = (GDL_CATEGORY.find(([re]) => re.test(s.url)) || [null, null])[1];
      return [cat ? path.join(base, cat, seg(s.name)) : '', cat ? path.join(base, cat) : ''];
    }
    return [path.join(base, seg(s.kind) || 'other', seg(s.name))];
  }
  ipcMain.handle('subs:openFolder', (e, { id }) => {
    const s = subs.get(id);
    if (!s) return { ok: false, reason: '订阅不存在' };
    // P2：候选必须 insideOutDir（realpath 闸）且是目录——订阅名穿越到 exe 等文件不再打开
    const hit = subFolderCandidates(s)
      .map(d => d && insideOutDir(d))
      .find(d => { if (!d) return false; try { return fs.statSync(d).isDirectory(); } catch (e2) { return false; } });
    const target = hit || insideOutDir(settings.get().outDir) || settings.get().outDir;   // 全没命中退回下载根目录
    return shell.openPath(target).then(err => err ? { ok: false, reason: err } : { ok: true });
  });
  // 「源头已删除」明细 → 对应本地文件：gallery-dl 用动态 id 命名图片、BV 号在视频文件名里，按 id 搜订阅目录
  // 抽成共用函数：UI 角标查询与删帖清单导出（CSV）同源，避免两套逻辑漂移
  const goneFilesOf = (s) => {
    if (!s || !(s.gone || []).length) return {};
    // P2：根目录限下载目录内（insideOutDir realpath 闸），遍历不跟符号链接、
    // 文件逐个复核在目录内——订阅名/链接都不能把遍历带到目录外
    const roots = [...new Set(subFolderCandidates(s)
      .map(d => d && insideOutDir(d))
      .filter(d => { if (!d) return false; try { return fs.statSync(d).isDirectory(); } catch (e) { return false; } }))];
    const files = [];
    const walk = (dir, depth) => {
      if (depth > 3 || files.length > 2000) return;
      let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
      for (const ent of ents) {
        if (ent.isSymbolicLink()) continue;
        const full = path.join(dir, ent.name);
        if (ent.isDirectory()) walk(full, depth + 1);
        else if (ent.isFile() && insideOutDir(full)) files.push(full);
      }
    };
    roots.forEach(d => walk(d, 0));
    const map = {};
    for (const gid of s.gone) {
      const hit = files.filter(f => path.basename(f).includes(gid)).slice(0, 10);
      if (hit.length) map[gid] = hit;
    }
    return map;
  };
  ipcMain.handle('subs:goneFiles', (e, { id }) => {
    const s = subs.get(id);
    return { ok: true, files: goneFilesOf(s) };
  });
  // 删帖清单导出（v0.1.9）：全部订阅的 gone 明细 → CSV（带 BOM，Excel 直接打开中文不乱码）
  // 列：订阅名 / 类型 / 内容 ID / 源头链接 / 本地文件（; 分隔多文件）/ 本地是否还在
  ipcMain.handle('subs:exportGone', async () => {
    try {
      const result = await exportGone({
        subscriptions: subs.list(),
        getFiles: s => goneFilesOf(subs.get(s.id)),
        itemUrl: (s, item) => subs.itemUrl(s, item),
        showSaveDialog: async defaultPath => dialog.showSaveDialog(win, {
          title: '导出删帖清单', defaultPath,
          filters: [{ name: 'CSV 表格', extensions: ['csv'] }],
        }),
        writeFile: async (filePath, csv) => fs.writeFileSync(filePath, csv, 'utf8'),
      });
      if (result.ok) log.info('subs', `导出删帖清单 → ${result.path}（${result.count} 条）`);
      return result;
    } catch (e) {
      return { ok: false, reason: String(e && e.message || e).slice(0, 120) };
    }
  });
  ipcMain.handle('subs:resume', (e, { id }) => {   // 暂停的订阅可恢复（#70② 起同时清手动/自动两种暂停）
    const r = subs.get(id);
    if (!r) return { ok: false, reason: '订阅不存在' };
    r.paused = false; r.failStreak = 0; r.userPaused = false;
    subs.save();
    if (win && !win.isDestroyed()) win.webContents.send('subs:changed', subs.list());
    return { ok: true };
  });
  // ===== M-A5 公众号追更（weread:*）：受总开关 settings.wereadEnabled 守卫 =====
  // 对外措辞只说「公众号追更」，不点名内部路线（只做不说红线）
  function _wereadGate() {
    return settings.get().wereadEnabled === false
      ? { ok: false, reason: '公众号追更功能已关闭（设置页可开启）' } : null;
  }
  ipcMain.handle('weread:login', async () => {
    const g = _wereadGate(); if (g) return g;
    const r = await weread.openLoginWindow();
    if (r.ok) {
      _wereadExpiredToasted = false;   // 重新登录成功：失效托盘提示去重复位
      weread.clearExpired();           // 双保险：清除失效标记（openLoginWindow 内已复位）
      checkAllSubs().catch(() => {});  // 登录成功立即跑一轮：失效中的公众号订阅当场恢复检查
    }
    return r;
  });
  ipcMain.handle('weread:state', async () => {
    const g = _wereadGate(); if (g) return { ...g, loggedIn: false, expired: false };
    return weread.wereadState();
  });
  ipcMain.handle('weread:logout', async () => {
    const g = _wereadGate(); if (g) return g;
    return weread.logout();
  });
  ipcMain.handle('weread:search', async (e, { keyword }) => {
    const g = _wereadGate(); if (g) return { ...g, candidates: [] };
    return weread.mpSearch(String(keyword || ''));
  });
  // 添加公众号订阅：贴文章链接路径（extractBiz → bizToBookId 直接算出 mpId）；UI 传入 mpId 的候选路径仍可直加。
  // 2026-11 端点校准：/web/mp/search、/web/mp/subscribe 是 404 死链，网页端也搜不到公众号，
  // 故不再搜索定位、不再发关注请求——bookId 从 __biz 离线算出，首检由 /api/mp/cover 打底。
  // 微信短链（/s/<token>）不带 ?__biz=：页内 var biz 可抓，fetchArticleMeta 一次请求同时拿 biz + 昵称。
  ipcMain.handle('weread:add', async (e, { mpId, url, name }) => {
    const g = _wereadGate(); if (g) return g;
    try {
      let theMpId = String(mpId || '').trim();
      let biz = null;
      let displayName = String(name || '').trim();
      if (!theMpId && url) {
        biz = weread.extractBiz(url);
        let meta = null;
        if (!biz) {
          meta = await weread.fetchArticleMeta(url);   // 非白名单 URL 内部直接返回 null，不发请求
          biz = meta && meta.biz;
        }
        if (!biz) return { ok: false, reason: weread.NO_BIZ_REASON };
        theMpId = weread.bizToBookId(biz);
        // 昵称抓不到不拒加：subs.addWeread 会用链接派生名兜底并打 _auto，cover 真名随后可覆盖
        if (!displayName) {
          displayName = (meta && meta.nickname) || (meta ? '' : (await weread.fetchArticleNickname(url)) || '');
        }
      }
      if (!theMpId) return { ok: false, reason: '缺少公众号标识（请粘贴该公众号的一篇文章链接）' };
      const r = subs.addWeread({ mpId: theMpId, biz, url: url || null, name: displayName });
      if (!r.ok) return r;
      if (win && !win.isDestroyed()) win.webContents.send('subs:changed', subs.list());
      checkAllSubs(r.sub.id).catch(() => {});   // 添加即首检：立即建立已知文章基线
      return { ok: true, sub: r.sub };
    } catch (e2) {
      return { ok: false, reason: String(e2.message || e2).slice(0, 120) };
    }
  });
  // 用户手动确认已重新登录（UI 提示条上的按钮）：清失效标记并立即补一轮检查（m2：补齐 wereadEnabled 守卫，与其余 5 个 weread IPC 一致）
  ipcMain.handle('weread:clearExpired', () => {
    const g = _wereadGate(); if (g) return g;
    weread.clearExpired();
    checkAllSubs().catch(() => {});
    return { ok: true };
  });
  // ===== 公众号历史回溯（mpadmin:*）：公众平台后台路线，与 weread 增量互补 =====
  // 回溯运行态（内存）：subId -> { paused, begin, total, added, skipped, scanned, running }
  // 断点续传：begin/added/skipped/scanned 持久化到订阅字段 mpBackfill*，暂停/重启后从 begin 继续；
  // 已处置条目靠 doneIds 比对跳过（planBackfillItems，P1②：known 含基线见过未下载，不得跳过），重复回溯安全。
  const _mpBackfills = new Map();
  function mpBackfillSnapshot(id) {
    const st = _mpBackfills.get(id);
    const real = subs.get(id);
    return {
      running: !!(st && st.running), paused: !!(st && st.paused),
      begin: st ? st.begin : (real && real.mpBackfillBegin) || 0,
      total: st ? st.total : (real && real.mpBackfillTotal) || 0,
      added: st ? st.added : (real && real.mpBackfillAdded) || 0,
      skipped: st ? st.skipped : (real && real.mpBackfillSkipped) || 0,
      scanned: st ? st.scanned : (real && real.mpBackfillScanned) || 0,
      done: !!(real && real.mpBackfillDone),
    };
  }
  function mpBackfillProgress(id) {
    if (win && !win.isDestroyed()) win.webContents.send('mpadmin:progress', { id, ...mpBackfillSnapshot(id) });
  }
  function mpBackfillPersist(real, st) {
    real.mpBackfillBegin = st.begin; real.mpBackfillTotal = st.total;
    real.mpBackfillAdded = st.added; real.mpBackfillSkipped = st.skipped; real.mpBackfillScanned = st.scanned;
    real.mpBackfillPageOffset = st.pageOffset || 0;   // 复审第二批 P2：页内已扫偏移随断点持久化
    real.mpBackfillPageAnchor = st.pageAnchor || null;   // P3：页内锚点随断点持久化（防暂停期新篇平移跳篇）
    try { subs.save(); } catch (e) {}
  }
  async function runMpBackfill(real) {
    const existing = _mpBackfills.get(real.id);
    if (existing && existing.running) return { ok: false, reason: '该公众号正在回溯中' };
    const st = {
      running: true, paused: false,
      begin: real.mpBackfillDone ? 0 : (real.mpBackfillBegin || 0),
      total: real.mpBackfillTotal || 0,
      added: real.mpBackfillDone ? 0 : (real.mpBackfillAdded || 0),
      skipped: real.mpBackfillDone ? 0 : (real.mpBackfillSkipped || 0),
      scanned: real.mpBackfillDone ? 0 : (real.mpBackfillScanned || 0),
      pageOffset: real.mpBackfillDone ? 0 : (real.mpBackfillPageOffset || 0),
      pageAnchor: real.mpBackfillDone ? null : (real.mpBackfillPageAnchor || null),
      reachedEnd: false,   // P2 显式末页标志：空页/短页/total 到顶的 break 才置位，完成判定以此为准
    };
    if (real.mpBackfillDone) { real.mpBackfillDone = false; }
    _mpBackfills.set(real.id, st);
    mpBackfillProgress(real.id);
    try {
      // ① 定位目标号：缓存 fakeid 优先；否则按订阅名 searchbiz 精确匹配，搜不到明确报错（关闭搜索）
      if (!real.mpFakeid) {
        if (real._auto || /^公众号 ·/.test(real.name || '')) return { ok: false, kind: 'search-closed', reason: '订阅名称尚未认领为公众号昵称，无法在后台定位该号。等一轮增量检查拿到真名后再回溯，或把订阅改名为公众号昵称' };
        const sr = await mpadmin.searchBiz(real.name);
        if (!sr.ok) return { ok: false, kind: sr.kind, reason: sr.reason };
        const cand = mpadmin.pickCandidate(sr.candidates, real.name);
        if (!cand) return { ok: false, kind: 'search-closed', reason: mpadmin.SEARCH_CLOSED_REASON };
        real.mpFakeid = cand.fakeid;
        try { subs.save(); } catch (e) {}
      }
      // ② 分页拉历史：节流/配额/熔断在 mpadmin 层；每页 doneIds 比对后逐篇入 article 队列（P1②）
      const cap = real.maxBackfill > 0 ? real.maxBackfill : Infinity;
      while (!st.paused) {
        if (st.scanned >= cap) break;
        const page = await mpadmin.fetchHistoryPage(real.mpFakeid, st.begin);
        if (!page.ok) return { ok: false, kind: page.kind, reason: page.reason, ...mpBackfillSnapshot(real.id) };
        if (page.total) st.total = page.total;
        if (!page.items.length) {
          // 整页无可解析条目（全删/形态异常）：按 rawCount 推进防断点卡死同页；rawCount=0 才是真末页
          if (!(page.rawCount > 0)) { st.reachedEnd = true; break; }   // 空页=末页（total 未到顶也算扫完，防永不完成）
          st.begin += page.rawCount; st.pageOffset = 0;
          mpBackfillPersist(real, st); mpBackfillProgress(real.id);
          if (st.total && st.begin >= st.total) { st.reachedEnd = true; break; }
          continue;
        }
        // P2：cap 入队前截断——单页多篇曾整页突破 maxBackfill。
        // 复审第二批 P2：scanned 只计新扫条目——旧语义截断时不推进 begin、
        // 续跑重扫整页且 scanned 重复计已扫前缀，提高 cap 也被重复计数吃掉、
        // 被截断篇目永远补不齐。现 pageOffset 记页内已处理条数，续跑只取
        // offset 之后的新条目，scanned 随新条目单调增长，提高 cap 可继续补齐。
        st.pageOffset = mpadmin.anchorOffset(page.items, st.pageOffset, st.pageAnchor);   // P3：先用锚点校正平移后的页内位置
        const win = mpadmin.capWindow(page.items, st.pageOffset, cap - st.scanned);
        const pageItems = win.items;
        const capTruncated = win.truncated;
        const plan = mpadmin.planBackfillItems(pageItems, {
          mpId: real.mpId, doneIds: real.doneIds || [],   // P1② 只跳已处置，基线见过未下载照常入队补下
          queuedUrls: [...queue.items.values()].filter(x => ['queued', 'downloading', 'held'].includes(x.status)).map(x => x.url),   // 只认活跃任务：error/canceled/done 旧任务不得永久挡住重入队
        });
        if (plan.deletedDone.length) subs.recordGone(real.id, plan.deletedDone);   // 源头已删且本地已处置存档：删帖账本记账（P1②）
        st.skipped += plan.skippedDone + plan.skippedQueued;
        for (const { item, knownId } of plan.enqueue) {
          const t = queue.add(item.link, {
            engine: 'article',
            title: `[公众号回溯] ${real.name} · ${(item.title || '文章').slice(0, 40)}`,
            _subId: real.id, _knownIds: knownId ? [knownId] : [],
          });
          if (t && t.duplicate) st.skipped++; else st.added++;
        }
        st.scanned += pageItems.length;   // 只计本轮新扫条目（capWindow 已跳过已扫前缀）
        st.pageOffset = win.pageDone ? 0 : win.nextOffset;
        st.pageAnchor = win.pageDone ? null : (mpadmin.itemAnchorKey(pageItems[pageItems.length - 1]) || st.pageAnchor);
        if (!capTruncated) st.begin += Math.max(page.rawCount || 0, 1);   // begin 是发布单元偏移（多图文一页多篇，按 rawCount 推进防漏页）；cap 截断不推进，续跑靠 pageOffset 接续本页
        // rawCount 是 publish_list 条数；begin 按发布单元推进，与社区实现一致（待实测校准）
        mpBackfillPersist(real, st);
        mpBackfillProgress(real.id);
        if (st.total && st.begin >= st.total) { st.reachedEnd = true; break; }
        if ((page.rawCount || 0) < mpadmin.PAGE_COUNT && !page.total) { st.reachedEnd = true; break; }   // 无 total 时短页即末页
      }
      // cap 截停不算完成，断点保留可续；恰好扫到末页且 cap 用满也算完成（旧条件 scanned<cap 恒假永不完成）
      const finished = !st.paused && !st.pageOffset && (st.reachedEnd || (st.total && st.begin >= st.total) || (st.scanned < cap && !st.total));
      if (finished) { real.mpBackfillDone = true; real.mpBackfillBegin = 0; real.mpBackfillPageOffset = 0; real.mpBackfillPageAnchor = null; try { subs.save(); } catch (e) {} }
      return { ok: true, paused: st.paused, finished, ...mpBackfillSnapshot(real.id) };
    } finally {
      st.running = false;
      mpBackfillPersist(real, st);
      mpBackfillProgress(real.id);
      if (win && !win.isDestroyed()) { win.webContents.send('queue:snapshot', queue.snapshot()); win.webContents.send('subs:changed', subs.list()); }
    }
  }
  ipcMain.handle('mpadmin:state', async () => {
    const g = _wereadGate(); if (g) return { ...g, loggedIn: false, expired: false };
    return mpadmin.mpState();
  });
  ipcMain.handle('mpadmin:login', async () => {
    const g = _wereadGate(); if (g) return g;
    return mpadmin.openLoginWindow();
  });
  ipcMain.handle('mpadmin:logout', async () => {
    const g = _wereadGate(); if (g) return g;
    return mpadmin.logout();
  });
  ipcMain.handle('mpadmin:backfillState', (e, { id }) => mpBackfillSnapshot(String(id || '')));
  ipcMain.handle('mpadmin:backfillPause', (e, { id, paused }) => {
    const g = _wereadGate(); if (g) return g;
    const st = _mpBackfills.get(String(id || ''));
    if (st) st.paused = !!paused;
    mpBackfillProgress(String(id || ''));
    return { ok: true, ...mpBackfillSnapshot(String(id || '')) };
  });
  ipcMain.handle('mpadmin:backfill', async (e, { id }) => {
    const g = _wereadGate(); if (g) return g;
    const real = subs.get(String(id || ''));
    if (!real) return { ok: false, reason: '订阅不存在' };
    if (real.kind !== 'weread') return { ok: false, reason: '历史回溯仅适用于公众号订阅' };
    const ms = await mpadmin.mpState();
    // expired 标记可能已自愈（外部重登录），不预拦，放行由 probe/接口实判
    if (!ms.loggedIn) return { ok: false, kind: 'need-login', reason: '尚未登录公众平台后台：点「扫码登录公众平台」用自己的公众号扫码一次' };
    return runMpBackfill(real);
  });
  // 回溯下载（手动 ⤓ 与「新订阅自动全量」共用）：拉订阅源全部媒体逐条入队（队列内已有同 URL 的自动跳过）
  // 用户反馈「回溯只能一个一个来」：旧实现 FIFO 要等整个下载队列全空才跑下一个回溯——
  // A 订阅回溯入队 200 个任务后，B 订阅要等这 200 个全下完才开始拉清单，干等几小时。
  // 回溯本身只是「拉清单 + 入队」（gdl/x 一次请求搞定，bilibili 全量翻页较重），
  // 下载并发/风控由队列自己管，没道理串行。改为并发 3 个回溯（bilibili 全量翻页 3 路并行是
  // 探测风控与等待时长的平衡点），其余进 FIFO 排队，有回溯结束即补位。
  // （_pendingBackfills / MAX_BACKFILL_PARALLEL / _runningBackfills 已上提到队列构造前——
  //   2026-11-29 TDZ 修复；此处不再重复声明）
  async function _runBackfillNow(real, opts = {}) {   // opts.auto：自动回溯（任务打 _backfillAuto 标记、失败退避不绕过）；手动回溯 force 重试
    if ((real.name || '').startsWith('订阅 ') || real._auto) { try { await subs.refreshName(real.id); } catch (e) {} }   // 回溯标题也别带「订阅 N」占位名/URL 兜底名
    let added = 0, skipped = 0, pendingActive = 0;   // pendingActive：已有活跃任务在下本条（autoBackfill 不得据 added=0 误判完成）
    // gdl 型订阅：所有项共享同一主页 URL（逐条入队会被同 URL 去重吞掉），整段一个任务即可
    // （gallery-dl 自动翻页拉完整列表全量下载；下载时自动跳过已存在的文件，重复回溯安全）
    if (real.kind === 'gdl') {
      if (!subStillActive(real.id)) return { ok: false, reason: '订阅已暂停或已删除，回溯中止', added: 0, skipped: 0, total: 0, media: 0 };
      // P2：回溯上限 maxBackfill 以 --range 1-N 落地（旧实现整页任务无视上限全量拉）
      const gt = queue.add(real.url, { engine: 'gallery-dl', _guestDownload: subs.shouldGuestDownload(real), _range: real.maxBackfill > 0 ? `1-${real.maxBackfill}` : null, title: `[订阅回溯] ${real.name} · ${real.maxBackfill > 0 ? '最近 ' + real.maxBackfill + ' 条' : '全量'}`, _subId: real.id, _backfill: true, _backfillAuto: !!opts.auto, _subs: !!real.autoSubs, _audio: !!real.autoAudio, _transcribe: !!real.autoTranscribe });
      if (win && !win.isDestroyed()) win.webContents.send('queue:snapshot', queue.snapshot());
      return { ok: true, added: gt && gt.duplicate ? 0 : 1, pendingActive: gt && gt.duplicate ? 1 : 0, skipped: 0, total: 0, media: 0 };
    }
    // X 订阅回溯：yt-dlp 无用户时间线提取器（Unsupported URL 根因），整个回溯就是一个 gdl 任务
    // （gallery-dl twitter 提取器图+视频一起下，全量翻页直到拉完；下载时自动跳过已存在文件）
    if (real.kind === 'x') {
      if (!subStillActive(real.id)) return { ok: false, reason: '订阅已暂停或已删除，回溯中止', added: 0, skipped: 0, total: 0, media: 0 };
      const xt = queue.add(real.url, { engine: 'gallery-dl', _guestDownload: subs.shouldGuestDownload(real), _range: real.maxBackfill > 0 ? `1-${real.maxBackfill}` : null, title: `[订阅回溯] ${real.name} · ${real.maxBackfill > 0 ? '最近 ' + real.maxBackfill + ' 条' : '全量'}`, _subId: real.id, _backfill: true, _backfillAuto: !!opts.auto });   // P2：同 gdl，maxBackfill → --range 1-N
      if (xt && xt.duplicate) pendingActive++; else added++;
      subs.refreshName(real.id);
    }
    const xhsBackfillQueue = [];   // 小红书回溯暂存：统一按发帖时间旧→新入队（下载顺序 = 发帖顺序）
    const r = await subs.backfill(real.id, async (s, it) => {
      if (!subStillActive(real.id)) { skipped++; return; }   // P2：拉清单/逐条入队期间暂停/删除，剩余条目不再入队
      const url = subs.itemUrl(s, it);
      if (!url) return;
      if (!kwMatch(real, it.text || it.title)) return;   // 关键词过滤（text||title 兜底同检查路径）
      // B 落地小红书回溯：暂存到 xhsBackfillQueue，循环结束后按发帖时间升序逐条解析入队
      if (s.kind === 'xhs-user') {
        xhsBackfillQueue.push({ url, it });
        return;
      }
      // P2：只认活跃任务跳过——失败/取消/已完成旧任务不得永久挡住回溯重入队
      if ([...queue.items.values()].some(x => (x._pageUrl || x.url) === url && ['queued', 'downloading', 'held'].includes(x.status))) { skipped++; pendingActive++; return; }
      // RSS feed 条目回溯：同样按链接分流引擎（与增量检查同一套规则）；知乎/B站专栏文章 type=article → article 引擎；
      // 快手单作品走 direct（P1-3 第二处：旧分流 video→yt-dlp/normal→gallery-dl 均下不了）
      const engine = s.kind === 'kuaishou-user' ? 'direct'
        : it.type === 'feed' ? engineForFeedItem(url) : (it.type === 'video' ? 'yt-dlp' : (it.type === 'article' ? 'article' : 'gallery-dl'));
      // P2（第三批⑤）：回溯任务带 _knownIds——旧实现不带，下载完成不记
      // known/doneIds，下轮回溯全量重下、失败条目也无从记尝试账。
      const bt = queue.add(url, { engine, _guestDownload: subs.shouldGuestDownload(real), title: `[订阅回溯] ${s.name} · ${(it.text || it.type || '').slice(0, 30)}`, _subId: s.id, _knownIds: [it.id], _backfill: true, _backfillAuto: !!opts.auto , _subs: !!s.autoSubs, _audio: !!s.autoAudio, _transcribe: !!s.autoTranscribe });
      if (bt && bt.duplicate) { skipped++; pendingActive++; } else added++;
    }, { force: !opts.auto && !opts.gap, untilId: opts.untilId || null });   // 夜审计② gap 锚点限定
    // 小红书回溯统一入队：cut.enqueue 是最新在前，反转后旧→新逐条解析（标题带发帖日期）
    for (const { url, it } of xhsBackfillQueue.slice().reverse()) {
      if (!subStillActive(real.id)) { skipped++; continue; }   // P2：同上
      const code = await enqueueXhsNote(url, `[订阅回溯] ${real.name} · ${xhsDate(it)}${(it.text || '笔记').slice(0, 30)}`, real, it.id, { backfill: true, backfillAuto: !!opts.auto });
      if (code === 'ok') added++;
      else {
        skipped++;
        if (code === 'duplicate') pendingActive++;
        if (code === 'resolve-fail') { try { subs.recordItemFailures(real.id, [it.id], '小红书笔记解析失败'); } catch (e) {} }
      }
    }
    if (win && !win.isDestroyed()) win.webContents.send('queue:snapshot', queue.snapshot());
    return { ok: true, added, skipped, pendingActive, skippedDone: r.skippedDone || 0, skippedFailed: r.skippedFailed || 0, skippedBackoff: r.skippedBackoff || 0, total: r.total, media: r.media, partial: !!r.partial, partialReason: r.partialReason || undefined, windowCapped: !!r.windowCapped, anchorFound: r.anchorFound };   // P1：残缺清单显形（调用方据此不清 autoBackfill、UI 提示）；夜审计⑥ windowCapped 透传
  }
  async function drainBackfills() {
    const blocked = [];   // 本轮被挡 id：循环结束后放回，本轮不再处理，防同步死循环
    while (_pendingBackfills.length && _runningBackfills < MAX_BACKFILL_PARALLEL()) {
      const id = _pendingBackfills.shift();
      const real = subs.get(id);
      if (!real) continue;
      delete real._pendingBackfill;
      if (win && !win.isDestroyed()) win.webContents.send('subs:changed', subs.list());
      if (real.userPaused || real.paused || real.observe || strategy.isBreakered(real.url) || strategy.budgetExceeded(real.url, real.kind)) { real._pendingBackfill = true; try{subs.save();}catch(e){} if (!blocked.includes(id)) blocked.push(id); continue; }
      _runningBackfills++;
      _activeBackfillIds.add(id);
      (async () => {
        const wasAuto = _pendingBackfillAuto.has(id); _pendingBackfillAuto.delete(id);
        try { toastMsg('开始回溯：' + real.name + '（并发 ' + _runningBackfills + '/' + MAX_BACKFILL_PARALLEL() + '）'); await _runBackfillNow(real, { auto: wasAuto }); }
        catch (e) {
          toastMsg('回溯失败：' + real.name + ' — ' + String(e.message || e).slice(0, 80));
          if (wasAuto) { subs.recordBackfillOutcome(real, 'error', Date.now(), e.message); subs.save(); }   // 夜审计① 清单拉取失败退避，不每轮重拉
        }
        finally { _runningBackfills--; _activeBackfillIds.delete(id); drainBackfills(); }   // 腾出位子给排队的回溯
      })();
    }
    if (blocked.length) { for (const id of blocked) if (!_pendingBackfills.includes(id)) _pendingBackfills.push(id); if (!_pendingBackfillTimer) _pendingBackfillTimer = setTimeout(() => { _pendingBackfillTimer = null; drainBackfills(); }, 60000); }
  }
  async function runBackfill(real, opts = {}) {
    // P2（第五批）：同订阅回溯并发重入闸——旧实现只在排队路径去重，有空位时
    // 连点/自动+手动可同订阅双跑（清单双拉、预算双扣、条目靠队列去重硬扛）。
    // 重入直接返回 queued 形态（autoBackfill 不清标记，下轮再试），且不扣预算。
    if (_activeBackfillIds.has(real.id) || _pendingBackfills.includes(real.id)) {
      return { ok: false, queued: true, reason: '该订阅回溯进行中（或已排队），不重复启动', added: 0, skipped: 0, total: 0, media: 0 };
    }
    // R3：回溯吃熔断+每日回溯预算（双倍权重）——熔断触发时回溯立即挂起而非继续（§3.3-③）
    if (strategy.isBreakered(real.url)) return { ok: false, reason: '站点冷却中，回溯已挂起（防风控升级），冷却后自动重试或手动触发' };
    if (strategy.budgetExceeded(real.url, real.kind)) {
      const bu = strategy.budgetUsed(real.url, real.kind);
      return { ok: false, reason: `今日该平台预算已用完（${bu.used}/${bu.budget}），回溯暂缓，明日自动恢复` };
    }
    strategy.recordCheck(real.url, { backfill: true });   // 双倍权重计入同预算
    if (_runningBackfills < MAX_BACKFILL_PARALLEL()) {
      // 有空位即刻开跑（不再等下载队列全空——回溯只是拉清单入队，下载限速由队列管）
      _runningBackfills++;
      _activeBackfillIds.add(real.id);
      try { return await _runBackfillNow(real, opts); }
      catch (e) {
        // 夜审计①：自动回溯清单拉取失败记退避（旧实现 catch 吞掉、下轮整表重拉）
        if (opts.auto) { subs.recordBackfillOutcome(real, 'error', Date.now(), e.message); subs.save(); }
        throw e;
      }
      finally { _runningBackfills--; _activeBackfillIds.delete(real.id); drainBackfills(); }
    }
    if (!_pendingBackfills.includes(real.id)) {
      _pendingBackfills.push(real.id);
      if (opts.auto) _pendingBackfillAuto.add(real.id);
      real._pendingBackfill = true; try{subs.save();}catch(e){}
      if (win && !win.isDestroyed()) win.webContents.send('subs:changed', subs.list());
    }
    return { ok: false, queued: true, reason: '回溯已排队，完成后才清除自动回溯标记', added: 0, skipped: 0, total: 0, media: 0 };
  }
  // 夜审计②：断档补回溯。gdl/x 整页型先 simulate 拉深窗（200）定位锚点，
  // 只下锚点之前的 range 段（不拉全历史）；锚点不在深窗内则下满 200 并
  // 保持 gapPending 显形未证补齐。逐条型走 subs.backfill untilId 锚点限定。
  async function runGapBackfill(real) {
    const anchor = real.gapAnchorId || null;
    const gapFail = (msg) => {
      const n = (Number(real.gapFailStreak) || 0) + 1;
      real.gapFailStreak = n;
      real.gapNextAt = Date.now() + Math.min(24 * 3600e3, 30 * 60e3 * Math.pow(4, n - 1));
      subs.save();
      log.warn('subs', `断档补回溯失败（第 ${n} 次，退避中）: ${real.name} ${msg || ''}`);
    };
    if (real.kind === 'gdl' || real.kind === 'x') {
      if ([...queue.items.values()].some(t => t._subId === real.id && t._gapBackfill
          && ['queued', 'downloading', 'held'].includes(t.status))) return { ok: false, queued: true };
      if (strategy.isBreakered(real.url) || strategy.budgetExceeded(real.url, real.kind)) {
        real.gapNextAt = Date.now() + 30 * 60e3; subs.save(); return { ok: false, reason: '冷却/预算中，断档补回溯顺延' };
      }
      // 保号：断档补回溯与检查/回溯同走 guest-first 入口（公开收藏
      // 形态游客态拉清单、坐实私密才回落登录态），不得直调 fetchViaGdl
      // 绕过；URL 先过 validatedFetchUrl 复检（防冒认 host 存量订阅）。
      let fetchUrl;
      try { fetchUrl = subs.validatedFetchUrl(real); }
      catch (e) { gapFail(e.message); return { ok: false, reason: e.message }; }
      strategy.recordCheck(real.url, { backfill: true });
      let items;
      try { items = await subs.fetchCollectionGuestFirst(real, fetchUrl, 200, subs.fetchViaGdl); }
      catch (e) { gapFail(e.message); return { ok: false, reason: e.message }; }
      if (!subStillActive(real.id)) return { ok: false, reason: '订阅已暂停或已删除' };
      const idx = anchor ? items.findIndex(it => it.id === anchor) : -1;
      const rangeN = idx >= 0 ? idx : items.length;   // 锚点之前条数；锚点缺席下满深窗
      if (rangeN <= 0) {   // 锚点就在头部：无中间篇，断档解除
        delete real.gapPending; delete real.gapAt; delete real.gapAnchorId; delete real.gapNextAt; delete real.gapFailStreak;
        subs.save(); return { ok: true, added: 0 };
      }
      const gt = queue.add(fetchUrl, { engine: 'gallery-dl', _guestDownload: subs.shouldGuestDownload(real), _range: `1-${rangeN}`,
        title: `[断档补回溯] ${real.name} · 最近 ${rangeN} 条`, _subId: real.id, _backfill: true, _gapBackfill: true });
      if (gt && gt.duplicate) { real.gapNextAt = Date.now() + 30 * 60e3; subs.save(); return { ok: false, queued: true }; }
      if (idx < 0) log.warn('subs', `断档锚点不在 200 深窗内，下满深窗仍未证补齐: ${real.name}`);
      return { ok: true, added: 1, anchorFound: idx >= 0 };
    }
    let r2;
    try { r2 = await runBackfill(real, { gap: true, untilId: anchor }); }
    catch (e) { gapFail(e.message); return { ok: false, reason: e.message }; }
    if (r2 && r2.ok && !r2.partial && !(r2.pendingActive > 0)) {
      delete real.gapPending; delete real.gapAt; delete real.gapAnchorId; delete real.gapNextAt; delete real.gapFailStreak;
      subs.save();
      log.info('subs', `断档补回溯完成（新增 ${r2.added || 0}）: ${real.name}`);
    } else if (r2 && r2.ok && r2.partial) gapFail(r2.partialReason);
    else { real.gapNextAt = Date.now() + 30 * 60e3; subs.save(); }   // 排队/冷却/预算：顺延不每轮撞
    return r2;
  }
  ipcMain.handle('subs:backfill', async (e, { id }) => {
    const real = subs.get(id);
    if (!real) return { ok: false, reason: '订阅不存在' };
    // 夜审计①⑥：手动回溯=用户明确重试，清失败退避/停自动标记重新计数
    delete real.backfillFailStreak; delete real.backfillNextAt; delete real.backfillFailedAt; delete real.backfillWindowCapped;
    subs.save();
    const r = await runBackfill(real);
    // 夜审计②：手动回溯成功且清单完整 → 断档标记解除（深窗 kind 已补齐；
    // 浅窗 kind 回溯同窗补不了，手动动作视为用户确认知情）
    if (r && r.ok && !r.partial && real.gapPending) {
      delete real.gapPending; delete real.gapAt; delete real.gapAnchorId; delete real.gapNextAt; delete real.gapFailStreak;
      subs.save();
    }
    return r;
  });

  // ===== B 站登录（扫码，Chromium 网络栈，绕开 TLS 指纹风控）=====
  ipcMain.handle('login:open', async () => new Promise(resolve => {
    const r = login.openLoginWindow(userData, res => { if (res && res.ok) { try { cred.collect(userData); } catch(e) {} } resolve(res); });
    if (!r.ok) resolve(r);   // 窗口已打开等情况立即返回
  }));
  ipcMain.handle('login:state', () => login.loginState(userData));
  ipcMain.handle('login:logout', () => login.logout(userData));

  // B 站 cookie（SESSDATA）过期检测——Netscape 格式第 5 列是过期时间戳。
  // 过期后只能游客身份下载（清晰度降/风控变严），主动提醒重新扫码，别让用户纳闷为啥下载变差了
  function biliCookieExpired() {
    try {
      for (const line of fs.readFileSync(cookiePath, 'utf-8').split('\n')) {
        const l = line.replace(/^#HttpOnly_/, '');
        if (l.startsWith('#')) continue;
        const p = l.split('\t');
        if (p.length >= 7 && p[5] === 'SESSDATA' && /bilibili/i.test(p[0])) {
          const exp = parseInt(p[4], 10) * 1000;
          return exp > 0 && exp < Date.now();
        }
      }
    } catch (e) {}
    return false;
  }
  function checkBiliCookie() {
    if (biliCookieExpired()) {
      log.warn('login', 'B 站 SESSDATA 已过期');
      toastMsg('B 站登录已过期：请点左下角「登录 B 站」重新扫码，否则只能以游客身份下载');
    }
  }
  setTimeout(checkBiliCookie, 15 * 1000);
  setInterval(checkBiliCookie, 24 * 3600 * 1000);

  // ===== 本地转写（Whisper，照 VidBee 方法：模型自选下载 + 镜像切换）=====
  ipcMain.handle('asr:models', () => ({ models: asr.listModels(), mirrors: asr.MIRRORS, mirror: asr.getMirror(), activeModel: asr.anyModel(), engineReady: asr.engineReady() }));
  ipcMain.handle('asr:setMirror', (e, { id }) => { const _prev = asr.getMirror(); asr.setMirror(id); const _sr = settings.set({ asrMirror: asr.getMirror() }); if (_sr._saveOk === false) { asr.setMirror(_prev); return settingsSaveResult(_sr); } return { ok: true, mirror: asr.getMirror() }; });   // 镜像选择持久化，重启不再退回默认；落盘失败回滚运行时不谎报
  // 设默认转写模型（已下载的模型可互相切换）
  ipcMain.handle('asr:setModel', (e, { id }) => {
    const ok = asr.setActive(id);
    return ok ? { ok: true, activeModel: asr.anyModel() } : { ok: false, reason: '该模型尚未下载或不存在' };
  });
  ipcMain.handle('asr:deleteModel', (e, { id }) => asr.deleteModel(id));
  ipcMain.handle('asr:download', (e, { id }) => {
    // 防双击并发下载（同一模型同时只允许一个下载任务
    if (_asrDownloading.has(id) || _asrCanceling.has(id)) return { ok: false, reason: '该模型正在下载或取消中' };
    _asrDownloading.add(id);
    return asr.downloadModel(id, pct => {
      if (win && !win.isDestroyed()) win.webContents.send('asr:downloadProgress', { id, pct });
    }).finally(() => _asrDownloading.delete(id));
  });
  ipcMain.handle('asr:cancelDownload', async (e, { id }) => {
    if (_asrCanceling.has(id)) return { ok: false };
    _asrCanceling.add(id);   // 必须先锁住同 id；downloadModel 的 Promise rejection 会先触发 finally 删除 downloading
    try {
      const ok = await asr.cancelDownload(id);
      _asrDownloading.delete(id);
      return { ok };
    } finally {
      _asrCanceling.delete(id);   // 文件流已 close 且 .part 已清理后，才允许重新下载
    }
  });
  ipcMain.handle('asr:transcribe', (e, { filePath }) => {
    const resolved = insideOutDir(filePath);   // 只许转写下载目录内的媒体（防任意文件读取/CPU 滥用）
    if (!resolved) return { ok: false, reason: '只允许转写下载目录内的文件' };
    if (!fs.existsSync(resolved)) return { ok: false, reason: '文件不存在' };
    enqueueTranscribe(resolved, 'manual');
    return { ok: true };
  });
  // 阶段一：全组批量转写——组内每个未转写的音视频入串行队列（已有 .srt 的跳过）
  ipcMain.handle('asr:batch', (e, { paths }) => {
    let added = 0, skipped = 0;
    for (const p of (Array.isArray(paths) ? paths : [])) {
      const resolved = insideOutDir(p);
      if (!resolved || !fs.existsSync(resolved)) continue;
      if (!/\.(mp4|mkv|webm|mov|avi|flv|m4a|mp3|wav)$/i.test(resolved)) continue;
      if (asr.hasSubtitle(resolved)) { skipped++; continue; }   // 官方语言后缀字幕也算已有
      enqueueTranscribe(resolved, 'batch');
      added++;
    }
    if (added) toastMsg(`已加入批量转写队列：${added} 个文件（${skipped} 个已有字幕跳过），逐个处理中`);
    else toastMsg(skipped ? '该组全部文件都已有字幕' : '没有可转写的媒体文件');
    return { ok: true, added, skipped };
  });
  // 转写队列状态/控制：待转数、当前文件与进度；取消只作用于待转项，暂停不中断正在转的
  ipcMain.handle('asr:queueState', () => asrQueue.state());
  ipcMain.handle('asr:queuePause', (e, { paused }) => ({ ok: true, paused: asrQueue.setPaused(!!paused), state: asrQueue.state() }));
  ipcMain.handle('asr:queueCancel', (e, { id }) => ({ ok: asrQueue.cancel(Number(id)), state: asrQueue.state() }));
  // 阶段一：双语字幕——无 SRT 自动先转写，再分块翻译合成中英对照（走用户已配置的 AI key）
  ipcMain.handle('srt:translate', (e, { filePath }) => {
    const resolved = insideOutDir(filePath);
    if (!resolved) return { ok: false, reason: '只允许处理下载目录内的文件' };
    if (!fs.existsSync(resolved)) return { ok: false, reason: '文件不存在' };
    if (!ai.ready()) return { ok: false, reason: '请先在设置页配置 AI 接口（翻译用），转写不受影响' };
    enqueueTranslate(resolved);
    return { ok: true };
  });
  // 阶段一：烧字幕——ffmpeg 硬字幕，优先双语版
  ipcMain.handle('srt:burn', (e, { filePath }) => {
    const resolved = insideOutDir(filePath);
    if (!resolved) return { ok: false, reason: '只允许处理下载目录内的文件' };
    if (!fs.existsSync(resolved)) return { ok: false, reason: '文件不存在' };
    enqueueBurn(resolved);
    return { ok: true };
  });
  // 媒体库删除：移入系统回收站（可恢复），只许删下载目录内的文件
  ipcMain.handle('lib:trash', async (e, { filePath }) => {
    const resolved = insideOutDir(filePath);
    if (!resolved) return { ok: false, reason: '只允许删除下载目录内的文件' };
    if (!fs.existsSync(resolved)) return { ok: false, reason: '文件不存在（可能已被删除，刷新即可）' };
    if (!fs.statSync(resolved).isFile()) {
      // P3 文章删不掉：文章条目 path 是存档目录。仅当目录含可信文章
      // 标记（meta.json kind=keepsake-article + index.html）才整目录
      // 入回收站；任意目录仍拒绝（防借删除通道删整组/任意文件夹）。
      let isArticle = false;
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(resolved, 'meta.json'), 'utf-8'));
        isArticle = meta && meta.kind === 'keepsake-article' && fs.existsSync(path.join(resolved, 'index.html'));
      } catch (e) {}
      if (!isArticle) return { ok: false, reason: '只允许删除单个文件或文章存档（整组删除走分组入口）' };
    }
    try {
      await shell.trashItem(resolved);   // 回收站失败（如文件被占用）要给出明确反馈，不能静默吞掉
    } catch (err) {
      return { ok: false, reason: '移入回收站失败（文件可能被占用）：' + String(err.message || err).slice(0, 100) };
    }
    if (win && !win.isDestroyed()) win.webContents.send('library:changed');
    return { ok: true };
  });
  // 整组删除（2026-12-08 用户要求）：{站点}/{UP主} 目录整体移入回收站（可恢复，非永久删除）
  // 三重闸：key 必须两段且非特殊分组；目标路径必须 insideOutDir 且恰好两层；存在性检查
  ipcMain.handle('lib:trashGroup', async (e, { key } = {}) => {
    const segs = String(key || '').split('|');
    if (segs.length !== 2 || !segs[0].trim() || !segs[1].trim()
      || segs[0].trim() === '未分类' || segs[1].trim() === '（根目录文件）') {
      return { ok: false, reason: '该分组不支持整体删除（无独立文件夹）' };
    }
    const outDir = path.resolve(settings.get().outDir);
    const target = insideOutDir(path.join(outDir, segs[0], segs[1]));
    if (!target) return { ok: false, reason: '路径越界' };
    // target 已 realpath 规范化，rel 须对规范化根算（下载目录本身是链接时不误拒）
    const rel = path.relative(insideOutDir(outDir) || outDir, target);
    if (!rel || rel.split(path.sep).length !== 2) return { ok: false, reason: '分组路径异常，拒绝删除' };
    if (!fs.existsSync(target)) return { ok: false, reason: '文件夹不存在（可能已被删除，刷新即可）' };
    try {
      await shell.trashItem(target);   // 整目录一次进回收站，恢复时也是一个整体
    } catch (err) {
      return { ok: false, reason: '移入回收站失败（文件可能被占用）：' + String(err.message || err).slice(0, 100) };
    }
    if (win && !win.isDestroyed()) win.webContents.send('library:changed');
    return { ok: true };
  });

  // ===== 文章引擎（M-A2/A3）=====
  // 阅读已存档文章：article 目录里的 index.html 用系统默认浏览器/浏览器内核打开
  // （内嵌阅读样式、图片全本地化，离线可看）
  ipcMain.handle('article:open', (e, { filePath }) => {
    const dir = insideOutDir(filePath);
    if (!dir) return { ok: false, reason: '只允许打开下载目录内的文章' };
    const idx = path.join(dir, 'index.html');
    if (!fs.existsSync(idx)) return { ok: false, reason: '文章文件缺失（目录里没有 index.html）' };
    return shell.openPath(idx).then(err => err ? { ok: false, reason: err } : { ok: true });
  });
  // 重新检查（删帖检测最小版）：重抓原文页——
  // 404 /「内容已被发布者删除」/「此内容因违规无法查看」→ meta 标记删除态；
  // 正文 hash 变化 → 标记「内容有编辑」（本地存档不动，是否重新存档由用户决定）
  ipcMain.handle('article:recheck', async (e, { filePath }) => {
    const dir = insideOutDir(filePath);
    if (!dir) return { ok: false, reason: '只允许检查下载目录内的文章' };
    try {
      // cancel 语义补齐（P1-1）：传入 cancel 控制对象（窗口会挂其上，供后续取消扩展）；
      // recheck 内部每个 executeJavaScript 均有 30s 超时兜底，页面卡死时最坏几十秒内
      // reject，此 IPC 绝不永挂
      const r = await articleLib.recheck({ dir, cancel: { canceled: false } });
      log.info('article', `重新检查 ${path.basename(dir)}: status=${r.status} edited=${r.edited}`);
      if (win && !win.isDestroyed()) win.webContents.send('library:changed');
      return { ok: true, ...r };
    } catch (err) {
      return { ok: false, reason: (err && err.human) || String((err && err.message) || err).slice(0, 160) };
    }
  });

  createWindow();
  createTray();
  // 延后启动任务：首屏加载完成才放行（兜底 15s，加载事件异常也不丢任务）
  {
    let _flushed = false;
    const _flushOnce = () => { if (!_flushed) { _flushed = true; flushBootDeferred(); } };
    try { win.webContents.once('did-finish-load', _flushOnce); } catch (e) {}
    setTimeout(_flushOnce, 15000);
  }

  // P2 第四批⑧：数据文件损坏恢复/回退显形——启动期已发生的恢复事件
  // 写日志 + toast 告知（详情在设置页横幅），不再静默回滚一代/回退空值
  {
    const _rec = recoveryEvents();
    if (_rec.length) {
      for (const ev of _rec) log.warn('jsonfile', `恢复事件 ${ev.kind} ${ev.file}${ev.quarantined ? ' 隔离=' + ev.quarantined : ''} ${ev.reason || ''}`);
      const _names = [...new Set(_rec.map(x => x.file.split(/[\\/]/).pop()))].join('、');
      setTimeout(() => toastMsg('⚠ 数据文件曾损坏并已自动恢复/回退（' + _names + '），最近改动可能丢失——详情见设置页顶部横幅'), 2500);
    }
  }

  // UI 冒烟：策略页 DOM 渲染检查（仅 autotest 时）
  if (process.env.FETCHIE_AUTOTEST && win) {
    win.webContents.on('did-finish-load', async () => {
      try {
        const r = await win.webContents.executeJavaScript(`
          (async () => {
            switchPage('strategy');
            await loadStrategy();
            const t = document.getElementById('strategyList').innerText;
            const l = document.getElementById('learnedList').innerText;
            return JSON.stringify({
              siteRows: (t.match(/bilibili\\.com|pixiv\\.net/g) || []).length,
              sourceTag: t.includes('远程') || t.includes('内置'),
              learnedShown: l.length > 0
            });
          })()
        `);
        console.log('[autotest] strategy ui:', r);
      } catch (e) { console.log('[autotest] strategy ui FAIL:', e.message); }
    });
  }

  // 订阅检查循环：启动 30s 后第一轮，之后每 10 分钟 ±10% jitter（R1 风控调度：固定整点节奏是机器指纹，
  // gallery-dl 社区共识「区间随机让节奏不可预测」，9-11 分钟浮动对追新时效无感）
  let checkTimer = setTimeout(function schedule() {
    checkAllSubs(null, { fromTimer: true }).catch(() => {});   // 夜审计⑤ 运行中丢弃本 tick，不积压
    checkTimer = setTimeout(schedule, CHECK_INTERVAL_MS * (0.9 + Math.random() * 0.2));
  }, 30 * 1000);

  // 自动测试（主进程级，不依赖渲染层）
  if (process.env.FETCHIE_AUTOTEST) {
    setTimeout(async () => {
      try {
        const probe = await runEngine(enginesDir, binDir());
        console.log('[autotest] engines:', JSON.stringify(probe));
        if (!probe.ytDlp.ok || !probe.galleryDl.ok || !probe.ffmpeg.ok) throw new Error('engine probe failed');

        // 引擎更新检查（只查不装，验证通路）
        const updates = await autoupdate.checkAll().catch(e => { console.log('[autotest] update check fail:', e.message); return null; });
        if (updates) for (const u of updates) console.log('[autotest] update:', u.engine, u.local, '->', u.remote, u.needUpdate ? '(NEED UPDATE)' : '(latest)');

        // 策略层自检：B站档位 + 熔断接口
        const st = strategy.forUrl('https://www.bilibili.com/video/x');
        console.log('[autotest] strategy bilibili:', JSON.stringify({ sleep: st.sleep, level: st.level, threshold: st.breakerThreshold }));
        if (!st.sleep || st.sleep < 3) throw new Error('strategy bilibili sleep invalid');

        // 去重探针：活跃任务同 URL 再 add 必须返回已有项并带 duplicate 标记（
        const AUDIO_URL = 'https://www.bilibili.com/video/BV1GJ411x7h7';
        const t1 = queue.add(AUDIO_URL, { engine: 'yt-dlp', title: 'autotest-video' });
        const dup = queue.add(AUDIO_URL, { engine: 'yt-dlp', title: 'autotest-dup-probe' });
        if (!dup || !dup.duplicate || dup.id !== t1.id) throw new Error('URL dedup broken: ' + JSON.stringify(dup && { id: dup.id, duplicate: !!dup.duplicate }));
        console.log('[autotest] dedup probe: OK (same-URL add returned existing', dup.id + ')');
        const t2 = queue.add('https://www.bilibili.com/opus/1251190976967344129', { engine: 'gallery-dl', title: 'autotest-gallery', _range: '1-3' });
        console.log('[autotest] tasks added:', t1.id, t2.id, '（音频任务延后到 t1 完成后再入队——同 URL 去重只拦活跃任务，老写法 t3 会被拦成 t1 导致音频模式没跑）');

        // 远程规则热更通路：对象直调验证「校验+合并+生效」，persist=false 不污染 remote-rules.json
        strategy.applyRemoteRules([
          { host: 'rules-test.example.com', sleep: 7, breakerThreshold: 2, backoffLevels: [7, 14, 30] },
          { host: 'bad host!!', sleep: 999 },          // 应被过滤
          { host: 'bilibili.com', sleep: 5 },           // 覆盖内置项
        ], { persist: false });
        const tr = strategy.forUrl('https://rules-test.example.com/a');
        const tb = strategy.forUrl('https://www.bilibili.com/video/x');
        console.log('[autotest] rules: test-host sleep=', tr.sleep, 'bilibili sleep=', tb.sleep, '(被本轮测试临时覆盖为 5)');
        if (tr.sleep !== 7) throw new Error('applyRemoteRules new-host merge failed');
        if (tb.sleep !== 5) throw new Error('applyRemoteRules existing-host override failed');

        // 远程规则真实拉取通路（内置线上端点）；网络失败 WARN 不阻塞（环境因素）
        const rr = await refreshRemoteRules();
        console.log('[autotest] rules fetch:', rr.ok ? `OK version=${rr.version} applied=${rr.applied}/${rr.total}` : 'WARN ' + rr.reason);

        const ids = new Set([t1.id, t2.id]);
        const snap = await new Promise(resolve => {
          const iv = setInterval(() => {
            const s = queue.snapshot();
            if (s.filter(x => ids.has(x.id)).every(x => ['done', 'error', 'canceled'].includes(x.status))) { clearInterval(iv); resolve(s); }
          }, 1000);
        });
        for (const s of snap.filter(x => ids.has(x.id))) console.log('[autotest] task:', s.status, s.engine, s.progress + '%', s.fileCount || '', s.error || '');
        let pass = snap.filter(x => ids.has(x.id)).every(s => s.status === 'done');
        // 音频模式延后入队：t1 已 done，同 URL 不再被去重拦截（顺带验证 done 后可重下）
        const t3 = queue.add(AUDIO_URL, { engine: 'yt-dlp', title: 'autotest-audio', _audio: true });
        if (!t3 || t3.duplicate || t3.id === t1.id) throw new Error('audio task blocked by dedup (t1 should be done)');
        console.log('[autotest] audio task added:', t3.id);
        const audioTask = await new Promise(resolve => {
          const iv = setInterval(() => {
            const s = queue.snapshot().find(x => x.id === t3.id);
            if (s && ['done', 'error', 'canceled'].includes(s.status)) { clearInterval(iv); resolve(s); }
          }, 1000);
        });
        console.log('[autotest] task:', audioTask.status, audioTask.engine, audioTask.progress + '%', audioTask.error || '');
        const audioOk = audioTask.status === 'done' && /\.mp3$/i.test(audioTask.filePath || '');
        console.log('[autotest] audio mode product:', audioOk ? 'OK ' + audioTask.filePath : 'FAIL ' + (audioTask.filePath || '?'));
        if (!audioOk) throw new Error('audio-only task did not produce mp3');

        // 本地转写断言：有模型才跑（tiny 75MB；无模型 WARN 不阻塞）
        if (asr.anyModel()) {
          const tr = await asr.transcribe(audioTask.filePath, { language: 'auto' });
          const srtOk = tr.srt && fs.existsSync(tr.srt);
          console.log('[autotest] transcribe:', srtOk ? 'OK ' + tr.srt : 'FAIL');
          if (!srtOk) throw new Error('transcribe did not produce srt');
        } else {
          console.log('[autotest] transcribe: SKIP（未下载模型）');
        }

        // 媒体库索引自检：本轮已下载完成，目录内应有文件可聚合
        const lib = await library.scan();
        console.log('[autotest] library:', lib.groups.length, 'groups,', lib.totalFiles, 'files,',
          (lib.totalSize / 1048576).toFixed(1) + 'MB',
          lib.groups.slice(0, 3).map(g => `${g.site}/${g.uploader}(${g.fileCount})`).join(', '));
        if (lib.totalFiles < 1) throw new Error('library scan found no files');

        // ===== DGO6 QA 回归检查点（v0.1.3 修复轮）：磁盘挂起 / 文稿检索 / 字幕翻译 / 迁移包 =====
        // 任何一项失败：pass 置 false → 最终输出 M1_E2E_FAIL（不中断后续 RSS 检查）
        let dgo6Fail = null;
        const dgo6Check = async (name, fn) => {
          try { await fn(); console.log('[autotest] dgo6/' + name + ': OK'); }
          catch (e) { dgo6Fail = dgo6Fail || name; console.log('[autotest] dgo6/' + name + ': FAIL — ' + e.message); }
        };
        // ① 磁盘挂起：阈值拉到 100TB（远超任何真实磁盘，防真机剩余超 1TB 漏判）→ 新任务必须立即 held
        //    （不 spawn 引擎）→ 恢复阈值 → wakeHeld 回队 → 取消清理
        await dgo6Check('disk-hold', () => {
          const prevMinFree = settings.get().minFreeMB;
          settings.set({ minFreeMB: 104857600 });        // 100TB，确保必挂起
          configure({ minFreeMB: 104857600 });           // 模块级 configure（实例无 reconfigure）
          const probe = queue.add('https://www.bilibili.com/opus/dgo6-diskhold-probe', { engine: 'yt-dlp', title: 'autotest-diskhold-probe' });
          let s = queue.snapshot().find(x => x.id === probe.id);
          if (!s || s.status !== 'held' || !String(s.error || '').includes('磁盘空间不足'))
            throw new Error('磁盘不足应立即挂起: ' + JSON.stringify(s && { status: s.status, error: s.error }));
          settings.set({ minFreeMB: prevMinFree });
          configure({ minFreeMB: prevMinFree });
          queue.wakeHeld();
          s = queue.snapshot().find(x => x.id === probe.id);
          if (!s || s.status !== 'queued') throw new Error('空间恢复后应回队: ' + JSON.stringify(s && s.status));
          queue.cancel(probe.id);
          if (!queue.snapshot().find(x => x.id === probe.id && x.status === 'canceled')) throw new Error('回队后应可取消清理');
        });
        // ② 文稿全文检索：造探针文稿 → reindex → 中文 2-gram 命中 + 原型键 token（DGO6-01 回归）不崩
        await dgo6Check('text-search', () => {
          const dir = path.join(app.getPath('userData'), 'dgo6-probe');
          const media = path.join(dir, 'bilibili', 'autotestUP', 'autotest视频 [BVdgo6].mp4');
          fs.mkdirSync(path.dirname(media), { recursive: true });
          fs.writeFileSync(media, 'x');
          fs.writeFileSync(media.replace(/\.mp4$/, '.txt'), 'DGO 自动测试文稿：量子计算与 constructor 方法入门。');
          const r = textindex.reindex([{ path: media, title: path.basename(media), up: 'autotestUP' }]);
          if (r.indexed !== 1) throw new Error('reindex 应收录 1 篇: ' + JSON.stringify(r));
          const hits = textindex.search('量子计算');
          if (hits.length !== 1 || !String(hits[0].snippet || '').includes('量子')) throw new Error('中文 2-gram 检索失败');
          if (textindex.search('constructor').length !== 1) throw new Error('原型键 token 检索失败（DGO6-01 回归）');
          fs.rmSync(dir, { recursive: true, force: true });
          textindex.reindex([]);   // 摘除探针文稿，不留脏索引
        });
        // ③ 字幕翻译（假翻译器直调，不走 ai.ready/网络）：双语产物含原文+译文
        await dgo6Check('srt-translate', async () => {
          const dir = path.join(app.getPath('userData'), 'dgo6-probe');
          fs.mkdirSync(dir, { recursive: true });
          const src = path.join(dir, 'autotest.srt');
          fs.writeFileSync(src, '1\n00:00:01,000 --> 00:00:02,000\nhello autotest\n\n2\n00:00:03,000 --> 00:00:04,000\nsecond line\n');
          const fake = async prompt => prompt.split('\n')
            .map(l => { const m = /^(\d+)\|(.+)$/.exec(l); return m ? m[1] + '|译' + m[1] : ''; })
            .filter(Boolean).join('\n');
          const r = await srtLib.translateSrt(src, { translator: fake });
          const out = fs.readFileSync(r.outFile, 'utf-8');
          if (!out.includes('hello autotest') || !out.includes('译1') || !out.includes('译2')) throw new Error('双语产物缺失原文/译文');
          fs.rmSync(src, { force: true }); fs.rmSync(r.outFile, { force: true });
        });
        // ④ 迁移包 collect+apply 对象直调（绕 dialog）：自环导入应全部去重跳过、无 errors；畸形包逐条 errors 不中断（DGO6-04 回归）
        await dgo6Check('bundle-roundtrip', async () => {
          const udd = app.getPath('userData');
          const sf = path.join(udd, 'settings.json');
          if (!fs.existsSync(sf)) fs.writeFileSync(sf, '{}');   // 自测 userData 是全新临时目录，自给自足保证文件存在（subs.json 缺失 collect 自带容忍）
          const c = backup.collect({ settingsFile: sf, subsFile: path.join(udd, 'subs.json') });
          if (!c.ok || c.bundle.app !== 'Keepsake' || !c.bundle._warning) throw new Error('collect 失败或缺 _warning');
          const beforeUrls = subs.list().map(su => su.url);
          const a = await backup.apply(JSON.parse(JSON.stringify(c.bundle)), {
            settingsSetter: p => {
              const keep = { ...p }; delete keep.outDir;   // 不动正在用的下载目录
              settings.set(keep);
              if (keep.minFreeMB !== undefined) configure({ minFreeMB: keep.minFreeMB });   // 模块级 configure（实例无 reconfigure）
            },
            subsAdd: (url, name, extra) => { const r2 = subs.add(url, name); if (r2.ok && extra) subs.update(r2.sub.id, extra); return r2; },
            subsUrls: beforeUrls,
          });
          if (!a.ok) throw new Error('apply 自环失败: ' + (a.reason || ''));
          if (a.subsAdded !== 0 || a.subsSkipped !== beforeUrls.length)
            throw new Error(`订阅应全部去重跳过: +${a.subsAdded}/skip=${a.subsSkipped}（期望 skip=${beforeUrls.length}）`);
          if (a.errors.length) throw new Error('apply 不应有 errors: ' + a.errors.join(' | '));
          const bad = await backup.apply({ app: 'DGO', bundleVersion: 1, settings: {}, subs: [null, 42] },
            { settingsSetter: () => {}, subsAdd: () => ({ ok: true }), subsUrls: [] });
          if (!bad.ok || bad.errors.length < 2) throw new Error('畸形包应逐条记 errors 不中断（DGO6-04 回归）: ' + JSON.stringify(bad));
        });
        if (dgo6Fail) { pass = false; console.log('[autotest] dgo6 summary: FAIL (' + dgo6Fail + ')'); }
        else console.log('[autotest] dgo6 summary: 4/4 OK');

        // RSS 通路验证：订阅影视飓风 → 探针拉动态列表（投稿+图文）
        // 本测试机 IP 可能处于风控冷却期（空列表），断言分两级：
        //   基础 = 探针通路不抛错；完整 = 列表非空时做「模拟增量」→ 触发下载 → done
        let rssOk = false, rssDetail = 'no-run';
        try {
          const added = subs.add('https://space.bilibili.com/946974', 'autotest-sub');
          const sub = subs.get(added.sub.id);
          const r1 = await subs.checkSub(sub, () => {});
          rssDetail = `total=${r1.total ?? '?'} fresh=${r1.fresh ?? '?'}`;
          rssOk = r1.ok;
          if (r1.ok && r1.total > 0 && sub.known.length > 1) {
            // 模拟增量：删一条 known 再查 → 应发现 1 条新 → 自动入队下载
            sub.checked = 1;
            sub.known = sub.known.slice(1);
            let dlDone = null;
            const r2 = await subs.checkSub(sub, (s, it) => {
              const engine = it.type === 'video' ? 'yt-dlp' : 'gallery-dl';
              queue.add(subs.itemUrl(s, it), { engine, title: `[RSS增量] ${it.type} ${it.id}` });
            });
            if (r2.fresh > 0) {
              const ok2 = await new Promise(resolve => {
                const iv = setInterval(() => {
                  const s = queue.snapshot().filter(x => x.title.startsWith('[RSS增量]'));
                  if (s.length && s.every(x => ['done', 'error', 'canceled'].includes(x.status))) { clearInterval(iv); resolve(s.every(x => x.status === 'done')); }
                }, 1000);
              });
              rssDetail += ` 增量下载:${ok2 ? 'OK' : 'FAIL'}`;
              rssOk = rssOk && ok2;
            }
          }
          subs.remove(added.sub.id);
        } catch (e) { rssDetail = String(e.message).slice(0, 100); }
        console.log('[autotest] rss:', rssOk ? 'OK' : 'WARN(风控冷却或探针异常)', `(${rssDetail})`);
        const persisted = fs.existsSync(path.join(app.getPath('userData'), 'tasks.json'));
        console.log('[autotest] persisted tasks.json:', persisted);
        console.log('[autotest] login state:', JSON.stringify(login.loginState(app.getPath('userData'))), '（未登录属正常，扫码后变 true）');
        console.log('[autotest] settings:', JSON.stringify(settingsDto()));   // P3：脱敏 DTO，不打印完整 settings（含代理凭据/aiKey/webhook）
        if (!settings.get().outDir) throw new Error('settings outDir missing');
        // 整体判定不含 rss（探针受 IP 风控冷却影响，属环境因素）；rss 状态独立输出供人工确认
        console.log(pass && persisted ? 'M1_E2E_PASS' : 'M1_E2E_FAIL');
        setTimeout(() => app.exit(pass && persisted ? 0 : 1), 1500);
      } catch (e) {
        console.error('[autotest]', e.message);
        app.exit(2);
      }
    }, 3000);
  }

  app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
}).catch(e => {
  // 启动兜底：whenReady 里任何一步炸掉都不能静默卡死（2026-10-10 实测：queue.onDone 挂早了导致白屏卡住无任何提示）
  console.error('[boot] startup failed:', e);
  try { log.error('app', '启动失败: ' + (e && e.stack || e)); } catch (e2) {}
  if (process.env.FETCHIE_AUTOTEST) app.exit(3);
  else dialog.showErrorBox('Keepsake 启动失败', String(e && e.message || e).slice(0, 300) + '\n\n详细日志见 userData/logs/ 目录');
});

app.on('window-all-closed', () => {
  // 托盘常驻：窗口全关（=全部隐藏）不退出；真正退出走托盘菜单（quitting=true）
  if (quitting) app.quit();
});

app.on('before-quit', () => {
  quitting = true;
  // P3 cleanExit.flag 先于刷盘：旧实现先写标记再刷任务状态，刷盘失败/
  // 被杀时下次启动误判干净退出。现全部关键刷盘成功后最后写标记；
  // 任一失败不写（下次按异常退出走恢复横幅，宁可多提示不谎报干净）。
  let flushOk = true;
  try { if (queue) queue.killRunning(); } catch (e) { flushOk = false; }
  try { if (embed) embed.closeAll(); } catch (e) {}   // #32 退出前关受控窗口与轮询（persist 会话保留在磁盘）
  try { if (credClean) credClean(); } catch (e) { flushOk = false; }   // R1.4b：凭据收编加密 + 临时明文删除
  try { killEngineSubprocesses(); } catch (e) {}
  try { const r = source.flush(); if (r && r.ok === false) flushOk = false; } catch (e) { flushOk = false; }
  try { const r = subs.save(); if (r && r.ok === false) flushOk = false; } catch (e) { flushOk = false; }
  try { const r = store.flushNow(); if (r && r.ok === false) flushOk = false; } catch (e) { flushOk = false; }
  // S1 双驱动：JSON 快照刷新（删 .db 回滚的锚点）。JSON 模式下与上面 save 重复但幂等且退出仅一次；
  // SQLite 模式下这是 JSON 快照落后于 DB 的补齐点（备份前另有 flushBefore 同步刷）。
  try { const r = source.flushJsonSnapshot(); if (r && r.ok === false) flushOk = false; } catch (e) { flushOk = false; }
  try { const r = subs.flushJsonSnapshot(); if (r && r.ok === false) flushOk = false; } catch (e) { flushOk = false; }
  try { store.snapshot(); } catch (e) {}
  // #39 干净退出标记：仅真实运行过的实例写（booted=false 的重复启动
  // 实例不写，防把常驻实例误报成异常退出）；刷盘全成功才写。
  try {
    if (booted && flushOk) fs.writeFileSync(path.join(app.getPath('userData'), 'cleanExit.flag'), String(Date.now()));
  } catch (e) {}
});
}   // 单实例锁 else 分支闭合：只有拿到锁的实例才注册以上生命周期

}   // MCP 分流 else 闭合：只有非 --mcp 模式才执行 GUI 主逻辑
