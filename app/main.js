// ===== MCP 服务器入口分流（2026-11-29 功能②，必须在任何 app 逻辑之前）=====
// AI 客户端（Claude Desktop/Cursor）以 stdio spawn：env KEEPSAKE_MCP=1 走 mcp-entry 独立进程逻辑
// （不建窗口、不请求单实例锁），结束时 process.exit，不会落回下方主逻辑。
// 不用命令行参数：Electron 运行时会报 bad option 或把首个参数当 app 路径（实测）
const _mcpMode = process.env.KEEPSAKE_MCP === '1' || process.argv.includes('--mcp');
if (_mcpMode) require('./mcp-entry.js');
if (_mcpMode) {
  // mcp-entry 在 app.exit(0) 前不会返回到这里；保险兜底防止异步竞态走到 GUI 初始化
} else {

const { app, BrowserWindow, ipcMain, shell, Tray, Menu, Notification, dialog, clipboard, protocol, nativeImage } = require('electron');

// ★ Pixiv 授权深链接管（必须在 app ready 前、且全局只能调一次）：把 pixiv 注册为内部标准协议，
// 页面 location 跳 pixiv:// 才会路由进 protocol.handle（pixivauth.installPixivProtocol），
// 否则 Chromium 交给 OS「外部协议启动」→ 没装 Pixiv App 弹「获取打开此链接的应用」，
// 授权 code 直接丢失（实测）
protocol.registerSchemesAsPrivileged([
  { scheme: 'pixiv', privileges: { standard: true, secure: true } },
  // V09-08 ksimg:// 本地媒体直链：渲染进程（file:// origin + sandbox）引用 file:// 子资源
  // 会被 webSecurity 判跨源拦截（CSP 加 file: 也救不了，实测）——媒体库封面图长期
  // onerror 静默消失、评论区缩略图同理。改走内部协议由主进程读盘回传。
  // corsEnabled 必须开（实测 file:// origin 为 opaque，缺它请求报 CorsDisabledScheme）。
  { scheme: 'ksimg', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true, corsEnabled: true, bypassCSP: false } }
]);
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
const ocr = require('./lib/ocr');   // V08-03a 截图/封面 OCR（Windows 内置 WinRT；本地识别进全文索引；须在 textindex.configure 之前 require）
const diarize = require('./lib/diarize');   // V08-03b 说话人分离（FunASR 可选插件）+ <base>.speakers.json 数据模型
const dedup = require('./lib/dedup');   // V08-04 感知去重（pHash 重复组；默认只提示不删文件）
const asrEnginesMod = require('./lib/asr_engines');   // 与 asr.js 同一单例：取 python 命令名（分离插件探测/运行复用）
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
const kb = require('./lib/kb');
const kbsync = require('./lib/kbsync');   // V07.1 知识库对接：IMA 开放平台 / Notion API / zip 导出
const inappAssets = require('./lib/inapp_assets');   // V08：应用内获取随包资源（浏览器插件包 zip / ASR 插件脚本导出）
const health = require('./lib/health');   // V07-04 完整性/健康：巡检只读、坏文件标记、报告导出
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
const mobileServer = require('./lib/mobile_server');   // V09-01：移动只读/本地 Web 服务（默认关，Bearer token，只读）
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

// ===== V09-08 ksimg:// 本地媒体直链 =====
// 背景（实测）：主窗口 loadFile 后渲染 origin 为 file://，sandbox + webSecurity 下
// <img>/<video> 引用 file:// 子资源一律按跨源拦截（加 CSP img-src file: 也无效，
// onerror 静默移除）——媒体库封面图长期不显示、评论区缩略图同理的真正根因。
// 修法：注册内部协议 ksimg://，渲染层把本地绝对路径编码进 URL，由主进程读盘回传；
// 路径必须落在下载目录（outDir）内，防任意文件读。
const KSIMG_MIME = {
  '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp',
  '.gif': 'image/gif', '.bmp': 'image/bmp', '.svg': 'image/svg+xml',
  '.mp4': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg'
};
// 按魔数嗅探真实图片类型优先（扩展名可能不可信，如 .jpg 名存 PNG 内容）
function ksimgSniffMime(head) {
  if (!head || head.length < 12) return '';
  if (head[0] === 0xFF && head[1] === 0xD8) return 'image/jpeg';
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4E && head[3] === 0x47) return 'image/png';
  if (head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50) return 'image/webp';
  if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) return 'image/gif';
  if (head[0] === 0x42 && head[1] === 0x4D) return 'image/bmp';
  return '';
}
function installKsimgProtocol() {
  const { protocol: proto } = require('electron');
  const fsx = require('fs');
  // Range 解析（仅支持 Chromium video 实际会发的单区间形式）：
  //   bytes=start-end / bytes=start- / bytes=-suffix（取末尾 N 字节）
  // 返回 [start, end]（含端）或 null；非法/多区间一律 null → 全量 200
  function ksimgRange(spec, size) {
    if (!spec) return null;
    const m = /^bytes=(\d*)-(\d*)$/.exec(String(spec).trim());
    if (!m || (m[1] === '' && m[2] === '')) return null;
    if (m[1] === '') {   // 后缀形式：取末尾 N 字节
      const n = parseInt(m[2], 10);
      if (!n) return null;
      const start = Math.max(0, size - n);
      return [start, size - 1];
    }
    const start = parseInt(m[1], 10);
    if (start >= size) return null;
    const end = m[2] === '' ? size - 1 : Math.min(parseInt(m[2], 10), size - 1);
    return end < start ? null : [start, end];
  }
  const KSIMG_CORS = { 'access-control-allow-origin': '*' };   // file:// 页面 origin 为 null，无此头 CORS 判失败
  const handler = async (req) => {
    try {
      if (req.method === 'OPTIONS') {   // CORS 预检（fetch 自定义 Range 头会触发；<img>/<video> 的 no-cors 请求不会）
        return new Response(null, { status: 204, headers: { ...KSIMG_CORS, 'access-control-allow-headers': '*', 'access-control-allow-methods': 'GET, HEAD, OPTIONS', 'access-control-max-age': '86400' } });
      }
      const u = new URL(req.url);
      const fp = decodeURIComponent(u.pathname.replace(/^\//, '')).replace(/\//g, path.sep);
      const outDir = path.resolve(settings.get().outDir);
      const real = path.resolve(fp);
      if (!real.toLowerCase().startsWith(outDir.toLowerCase() + path.sep)) {
        return new Response('ksimg: path outside outDir', { status: 403, headers: KSIMG_CORS });
      }
      const st = await fsx.promises.stat(real);
      if (!st.isFile()) return new Response('ksimg: not a file', { status: 404 });
      const head = Buffer.alloc(16);
      const fh = await fsx.promises.open(real, 'r');
      await fh.read(head, 0, 16, 0).finally(() => fh.close());
      const ct = ksimgSniffMime(head) || KSIMG_MIME[path.extname(real).toLowerCase()] || 'application/octet-stream';
      // Range 头兼容两种形态：Record<string,string>（键小写）或 Headers 实例（.get）
      const hdrs = req.headers || {};
      const rangeSpec = typeof hdrs.get === 'function' ? hdrs.get('range') : (hdrs.Range || hdrs.range || hdrs['Range']);
      const range = ksimgRange(rangeSpec, st.size);
      if (range) {
        const [s, e] = range;
        const len = e - s + 1;
        const buf = Buffer.alloc(len);
        const fh2 = await fsx.promises.open(real, 'r');
        try { await fh2.read(buf, 0, len, s); } finally { await fh2.close(); }
        return new Response(buf, {
          status: 206,
          headers: {
            'content-type': ct,
            'content-length': String(len),
            'content-range': `bytes ${s}-${e}/${st.size}`,
            'accept-ranges': 'bytes',
            'cache-control': 'no-cache',
            ...KSIMG_CORS,
            'access-control-allow-headers': '*'
          }
        });
      }
      const buf = await fsx.promises.readFile(real);
      return new Response(buf, {
        status: 200,
        headers: {
          'content-type': ct,
          'content-length': String(st.size),
          'accept-ranges': 'bytes',
          'cache-control': 'no-cache',
          ...KSIMG_CORS,
          'access-control-allow-headers': '*'
        }
      });
    } catch (e) {
      return new Response('ksimg error: ' + String(e && e.message).slice(0, 120), { status: 400 });
    }
  };
  try { proto.handle('ksimg', handler); }
  catch (e) { log.warn('ksimg', '协议注册失败: ' + String(e && e.message).slice(0, 100)); }
}

function createWindow() {
  const capture = !!process.env.KEEPSAKE_CAPTURE && !process.env.KEEPSAKE_E2E_DIR;   // 带 E2E_DIR 的评审截图不跑 README 自动流程
  win = new BrowserWindow({
    // V10-03：E2E 真窗钩子——KEEPSAKE_WIN_W/H 指定初始窗口尺寸（仅隔离 userData 冒烟用；
    // min 钳制与 minWidth/minHeight 一致）。生产不受影响。
    width: Number(process.env.KEEPSAKE_WIN_W) > 0 ? Math.max(940, Number(process.env.KEEPSAKE_WIN_W)) : 1180,
    height: Number(process.env.KEEPSAKE_WIN_H) > 0 ? Math.max(640, Number(process.env.KEEPSAKE_WIN_H)) : 800,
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
            if (!img || img.isEmpty()) throw new Error(file + ' 无可用帧');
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
  installKsimgProtocol();             // ksimg:// 本地媒体直链（封面图/评论区缩略图，见文件顶部 privileged 注释）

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
  configure({ binDir: binDir(), enginesDir, cookiePath, outDir, userDataDir: userData, proxy: settings.get().proxy, minFreeMB: settings.get().minFreeMB, storageQuotaMB: settings.get().storageQuotaMB, usedBytesFn: () => { try { return storageGovernance.usageStat(outDir).bytes; } catch (e) { return null; } }, maxConcurrent: settings.get().maxConcurrent, rateLimitMB: settings.get().rateLimitMB });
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
  // V07-09 回收站到期清理：启动后 2 分钟首查 + 每 6 小时一次；有到期项被清时托盘提示（清不掉的留在账本下轮重试）
  deferBoot(async () => {
    try {
      const pg = await recycleMod.purgeExpired();
      if (pg && pg.purged && pg.purged.length) {
        log.info('recycle', '回收站到期清理：' + pg.purged.length + ' 项（保留期已满，转入系统回收站兜底）');
        notifyTray('回收站到期清理', '已自动清理 ' + pg.purged.length + ' 个过期文件（保留期满）。系统回收站中仍可找回。');
      }
    } catch (e) { log.warn('recycle', '到期清理失败: ' + String(e && e.message).slice(0, 100)); }
  }, 2 * 60 * 1000);
  setInterval(async () => { try { const pg = await recycleMod.purgeExpired(); if (pg && pg.purged && pg.purged.length) notifyTray('回收站到期清理', '已自动清理 ' + pg.purged.length + ' 个过期文件（保留期满）。系统回收站中仍可找回。'); } catch (e) {} }, 6 * 3600 * 1000);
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
  // V07-04 健康巡检：库文件完整性（stat 全量 + 媒体抽样 ffprobe + 文稿尾读）；库目录不可达绝不标 missing（V07-03 口径）
  health.configure({
    resolver: require('./lib/engine_paths').createResolver({ enginesDir, bundledDir: binDir() }),
    libScan: () => library.scan(),
    stateFile: path.join(userData, 'health-report.json'),
    onProgress: p => { if (win && !win.isDestroyed()) win.webContents.send('health:progress', p); },
    onSaveError: r => log.warn('health', r && r.reason || ''),
    sourceGet: p => source.get(p)
  });
  textindex.configure({ file: path.join(userData, 'text-index.json'), driver: STORE_DRIVER, ocrDir: ocr.ocrDir(userData), ocrTextOf: (p) => { try { return settings.get().ocrOn ? ocr.cachedOcrText(userData, p) : null; } catch (e) { return null; } } });   // V08-03a：图片 OCR 文本进全文索引（ocrOn=false 时不采用）   // #70③：文稿全文检索索引（S1 第一增量已双驱动，此处切默认）
  source.configure({ file: path.join(userData, 'source-index.json'), manifestFile: path.join(userData, 'archive-manifest.json'), outDir, driver: STORE_DRIVER });
  try { weread.onSaveError(e => log.warn('weread', '状态保存失败: ' + e.message)); mpadmin.onSaveError(e => log.warn('mpadmin', '状态保存失败: ' + e.message)); textindex.onSaveError(e => log.warn('textindex', '索引保存失败: ' + e.message)); } catch(e) {}
  try { source.onSaveError(r => log.warn('source', '保存失败: ' + (r.reason || ''))); subs.onSaveError(r => { log.warn('subs', '保存失败: ' + (r.reason || '')); toastMsg('订阅保存失败：' + (r.reason || '')); }); strategy.onSaveError(r => log.warn('strategy', '保存失败: ' + (r.reason || ''))); } catch(e) {}   // 来源索引+归档清单（A2）持久化（此前从未接线：重启清零导致手动下载判定全丢、订阅角标消失）
  // V08-01 遗留：模型下载目录（settings.asrModelsDir 空=默认 userData/asr-models；改到 D 盘等由设置页切换）
  function asrModelsDirNow() { return settings.get().asrModelsDir || path.join(userData, 'asr-models'); }
  asr.configure({
    binDir: binDir(), enginesDir, modelsDir: asrModelsDirNow(),
    onPersist: patch => settings.set(patch),   // 默认模型持久化到 settings.json
    userPluginsDir: path.join(userData, 'asr-plugins'),   // V08-01：用户可覆盖的插件脚本目录
    pluginsBuiltinOnly: !!settings.get().pluginsBuiltinOnly,   // V10-03：仅随包插件（一键回滚用户覆盖）
    bundledPluginsDir: app.isPackaged ? path.join(process.resourcesPath, 'asr_plugins') : path.join(__dirname, 'resources', 'asr_plugins'),
    // V09-06：原生引擎（Sherpa-ONNX）走 utilityProcess.fork——
    // 打包版 electronFuses.runAsNode=false，ELECTRON_RUN_AS_NODE 失效，
    // spawn(process.execPath) 跑不了引擎脚本；utilityProcess 是独立 Node 环境，不受该 fuse 影响。
    nativeRunner: ({ script, args }) => {
      const { utilityProcess } = require('electron');
      return utilityProcess.fork(script, args, { stdio: 'pipe', serviceName: 'keepsake-asr' });
    },
  });
  asr.restoreActive(settings.get().asrModel);   // 恢复上次选的默认模型
  // 启动兜底：清掉上次被强杀/崩溃残留的 tmp-*.wav / tmp-asr-*（实测真实用户目录残留 7 个 wav 约 165MB）
  try { const ct = asr.cleanupTempFiles(); if (ct.removed) log.info('asr', `启动清理临时转写文件 ${ct.removed} 个（${Math.round(ct.bytes / 1048576)}MB）`); } catch (e) {}
  asr.restoreActiveEngine(settings.get().asrEngine);   // V08-01：恢复上次选的转写引擎（默认 whisper-cpp）
  asr.restoreEngineModels(settings.get().asrEngineModels);   // V09-06：恢复各引擎上次选的模型（引擎级二级选框）
  if (settings.get().asrMirror) asr.setMirror(settings.get().asrMirror);   // 恢复持久化的模型下载源
  require('./lib/download_source').setMode(settings.get().downloadSource);   // 恢复引擎/更新下载源选择

  // 转写串行队列：同一时间只跑一个 whisper，避免 CPU 打爆；状态经 asr:queue 事件暴露，可暂停/取消待转项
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
      try { maybeAutoTag(mediaPath, { title: path.basename(mediaPath) }); } catch (e) {}
      return r;
    }
    try {
      const r = await asr.transcribe(mediaPath, {
        onProgress: pct => { setProgress(pct, null); if (win && !win.isDestroyed()) win.webContents.send('asr:progress', { filePath: mediaPath, pct, source }); },
        onPhase: phase => { setProgress(null, phase); if (win && !win.isDestroyed()) win.webContents.send('asr:phase', { filePath: mediaPath, phase, source }); }
      });
      if (win && !win.isDestroyed()) win.webContents.send('asr:done', { filePath: mediaPath, ...r });
      if (win && !win.isDestroyed()) win.webContents.send('library:changed');
      // V08-03b：说话人分离（默认关）——字幕后台排队跑 FunASR 插件，失败只记日志绝不影响转写产物
      if (r && r.srt && settings.get().diarizeOn) { try { enqueueDiarize(mediaPath); } catch (e) {} }
      // 自动摘要链尾：转写产出 .txt 后视频终于有文本源，autoSummary 开着就自动接上
      if (settings.get().autoSummary) {
        const aiMd = stripFileExt(mediaPath) + '.ai.md';
        if (aiTextSource(mediaPath) && !fs.existsSync(aiMd)) enqueueSummary(mediaPath);
      }
      try { maybeAutoTag(mediaPath, { title: path.basename(mediaPath) }); } catch (e) {}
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

  // ===== V08-03b 说话人分离（可选引擎：FunASR paraformer-zh + cam++ 插件）=====
  // 串行链：转写完成（diarizeOn 开）或字幕工作台手动「自动分离」触发；ffmpeg 提 16k wav → 插件写临时
  // <tmp>.speakers.json → 归一后原子写 <媒体名>.speakers.json（已有标注被覆盖，用户改名可再改）。
  let diarChain = Promise.resolve();
  function enqueueDiarize(mediaPath) {
    diarChain = diarChain.then(() => runDiarizeFor(mediaPath)).catch(e => {
      const reason = String((e && e.message) || e);
      log.warn('diarize', '说话人分离失败 ' + path.basename(String(mediaPath || '')) + '：' + reason.slice(0, 160));
      return { ok: false, reason };
    });
    return diarChain;
  }
  async function runDiarizeFor(mediaPath) {
    if (!settings.get().diarizeOn) return { ok: false, reason: '未开启说话人分离（到设置页打开「说话人分离」开关）' };
    const plugin = diarize.findPlugin({
      userPluginsDir: path.join(userData, 'asr-plugins'),
      bundledPluginsDir: app.isPackaged ? path.join(process.resourcesPath, 'asr_plugins') : path.join(__dirname, 'resources', 'asr_plugins'),
      builtinOnly: settings.get().pluginsBuiltinOnly,   // V10-03：仅随包插件时回退官方脚本
    });
    if (!plugin) return { ok: false, reason: '缺少说话人分离插件脚本（asr_plugin_diarize.py）' };
    const py = asrEnginesMod.pythonCommand();
    const pr = await diarize.probe({ pythonCmd: py });
    if (!pr.ok) return { ok: false, reason: pr.reason };
    const stamp = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
    const workDir = asrModelsDirNow();   // V08-01 遗留：临时音频与 diarize 模型跟随模型下载目录（可配置到其它盘）
    const wav = path.join(workDir, 'tmp-diar-' + stamp + '.wav');
    const outBase = path.join(workDir, 'tmp-diar-' + stamp);
    try { fs.mkdirSync(workDir, { recursive: true }); } catch (e) {}
    try {
      try { await asr.extractWavForPlugin(mediaPath, wav); }
      catch (e) { return { ok: false, reason: '说话人分离准备音频失败：' + String((e && e.message) || e).slice(0, 160) }; }
      const r = await diarize.runDiarize({
        pluginPath: plugin, wavPath: wav, srtPath: '', outBase,
        modelsDir: path.join(workDir, 'diarize'), pythonCmd: pr.python || py,
      });
      if (!r.ok) return r;
      const outFile = diarize.speakersPathFor(mediaPath);
      // 重新分离保留已有改名：同一 SPK 编号的旧名字沿用（聚类编号语义稳定，尽量保住用户标注劳动）
      let prevNames = {};
      try { const prev = diarize.loadSpeakers(outFile); if (prev && prev.names) prevNames = prev.names; } catch (e) {}
      const norm = diarize.normalizeSpeakers({ v: 1, engine: r.engine || 'funasr-campplus', spks: [], names: prevNames, cues: r.turns });
      const sv = diarize.saveSpeakers(outFile, norm);
      if (!sv.ok) return sv;
      log.info('diarize', '说话人分离完成 ' + path.basename(mediaPath) + '：' + sv.speakers.spks.length + ' 位说话人 / ' + r.turns.length + ' 段');
      try {
        if (win && !win.isDestroyed()) win.webContents.send('sub:speakersReady', { filePath: mediaPath, srtPath: asr.subtitlePath(mediaPath), speakers: sv.speakers });
      } catch (e) {}
      return { ok: true, speakers: sv.speakers };
    } finally {
      try { fs.unlinkSync(wav); } catch (e) {}
      try { fs.unlinkSync(outBase + '.speakers.json'); } catch (e) {}
    }
  }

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
        const md = await ai.run('summary', text, { fetchImpl: _engineFetchImpl || undefined });   // AI 请求吃用户/系统代理（DNS 污染域名直连必挂）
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

  // ===== V08-06 自动标签 / 结构化笔记（默认关：settings.autoTagOn）=====
  // 规则标签离线必出；AI 就绪且有文本源时生成带引用的结构化笔记。串行队列防重复扣费；
  // 失败只落 error 状态（UI 可重试），绝不影响下载/转写主链。
  const _autoTagQueued = new Set();
  let autoTagChain = Promise.resolve();
  function enqueueAutoTag(mediaPath, meta) {
    const k = stripFileExt(mediaPath);
    if (_autoTagQueued.has(k)) return autoTagChain;
    _autoTagQueued.add(k);
    autoTagChain = autoTagChain.then(async () => {
      try {
        const r = await autotagMod.autoRun(mediaPath, meta || {});
        if (r && r.ok && win && !win.isDestroyed()) win.webContents.send('library:changed');
        return r;
      } catch (e) {
        log.warn('autotag', '自动标签失败 ' + mediaPath + ': ' + ((e && e.message) || e));
        return null;
      } finally { _autoTagQueued.delete(k); }
    });
    return autoTagChain;
  }
  function maybeAutoTag(mediaPath, meta) {
    if (!mediaPath || !settings.get().autoTagOn) return;
    let isDir = false;
    try { isDir = fs.statSync(mediaPath).isDirectory(); } catch (e) { return; }   // 不存在的产物不跑
    const base = isDir ? path.join(mediaPath, 'article') : stripFileExt(mediaPath);
    if (fs.existsSync(base + '.struct.json')) return;   // 已有结构化笔记不重复扣费（重生成走「重建」）
    const st = autotagMod.loadState();
    const rec = st.entries[insideOutDir(mediaPath) || mediaPath];   // 与 runOne 落状态键同口径（insideOutDir 会 realpath/规范化路径）
    if (rec && rec.status === 'error') return;   // 失败不自动死循环重试；用户可手动「重试」（失败可重试）
    if (rec && rec.status === 'ok' && (rec.ai || !ai.ready())) return;   // 已处理且无需因 AI 补跑
    enqueueAutoTag(mediaPath, meta);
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
      translator: async (prompt, hint) => ai.run('srtTranslate', hint ? hint + prompt : prompt, { fetchImpl: _engineFetchImpl || undefined }),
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
  const _autoTagItemQueued = new Set();   // V08-06：自动标签按任务键去重（与 _summaryQueued 同口径）
  const _postKey = t => t.id + '|' + (t._doneAt || '') + '|' + (t.filePath || '');
  let _batchDone = [];   // batch 通知模式：累积本轮下载周期完成的任务标题，队列全部空闲时统一弹一条

// 回溯子系统已整体迁出 app/lib/ipc_backfill.js（S3 B1）：回溯调度引擎 + 公众号历史回溯 + mpadmin:* IPC。
// configure 必须在队列构造（下方 new DownloadQueue）之前——queue.push() 启动恢复会同步触发回调调
// drainBackfills()；deps 用惰性箭头闭包，运行时求值，防各符号声明位置 TDZ。
const backfillMod = require('./lib/ipc_backfill');
backfillMod.configure(() => ({ queue, win, toastMsg, subStillActive, kwMatch, engineForFeedItem, enqueueXhsNote, xhsDate, _wereadGate, subs, strategy, log }));   // 找bug轮：补漏 deps subs/strategy/log（drainBackfills 解构缺了必炸）
const wereadMod = require('./lib/ipc_weread');
wereadMod.configure(() => ({ win, checkAllSubs, _wereadGate }));
const asrMod = require('./lib/ipc_asr');
asrMod.configure(() => ({ win, settingsSaveResult, insideOutDir, enqueueTranscribe, enqueueTranslate, enqueueBurn, asrQueue, toastMsg, dialog, app }));
const subworkMod = require('./lib/ipc_subwork');   // V08-02 字幕工作台：草稿/拆分合并/搜索替换/术语表/AI 润色/导出
subworkMod.configure(() => ({ win, userData, insideOutDir, toastMsg, _engineFetchImpl }));
const readerMod = require('./lib/ipc_reader');   // V08-05 阅读器：时间戳大纲/高亮批注/Side 问答/截图/高亮导出
readerMod.configure(() => ({ userData, insideOutDir, outDir: () => settings.get().outDir || '', toastMsg, _engineFetchImpl, enginePick, textindex, settings, aiRun: (ai.ready && ai.ready()) ? ((task, prompt) => ai.run(task, prompt, { fetchImpl: _engineFetchImpl || undefined })) : undefined }));
// V08-06：AI 调用/成本账本（userData/ai-usage.json；只记元数据不记内容）+ 自动标签/结构化笔记（规则 + LLM）
const aiUsage = require('./lib/ai_usage');
aiUsage.configure({ file: path.join(userData, 'ai-usage.json') });
ai.configure({ onUsage: rec => aiUsage.record(rec) });
const autotagMod = require('./lib/ipc_autotag');
autotagMod.configure(() => ({ userData, insideOutDir, stripFileExt, aiTextSource, settings, textindex, _engineFetchImpl, log, ensureTags: () => { try { tagsMod.ensure(); } catch (e) {} } }));
// V09-08：评论区归档（comments:fetch；site/uploader 从 outDir 相对路径推导；cookie 复用弹幕同源）
const commentsMod = require('./lib/ipc_comments');
commentsMod.configure(() => ({ userData, outDir, insideOutDir }));
const subsMod = require('./lib/ipc_subs');
subsMod.configure(() => ({ win, shell, dialog, queue, checkAllSubs, insideOutDir, CHECK_INTERVAL_MS, CHECK_ROUND_HOST_QUOTA, stripFileExt, settings }));   // 找bug轮：补漏 settings
const queueMod = require('./lib/ipc_queue');
const mcpMod = require('./lib/ipc_mcp');
const aiMod = require('./lib/ipc_ai');
const appMod = require('./lib/ipc_app');
mcpMod.configure(() => ({ settings, settingsSaveResult, userData, dialog, win }));
aiMod.configure(() => ({ win, userData, settings, settingsSaveResult, insideOutDir, stripFileExt, aiTextSource, snapFfmpeg, probeDuration, _engineFetchImpl }));   // _engineFetchImpl：AI 请求吃用户/系统代理（2026-12-17 真机：DNS 污染域名直连必挂）
appMod.configure(() => ({ insideAllowedDir }));
queueMod.configure(() => ({ queue, embed, win, insideOutDir, stripFileExt, aiTextSource, saveRemoteCover, markSelfCopiedUrl, queueEngine, _engineFetchImpl }));
// S5b：注册增量广播——push() 附发 {changed,removed} 轻量 delta（queue:delta），全量 queue:snapshot 恒保留兜底
const cookieMod = require('./lib/ipc_cookie');
cookieMod.configure(() => ({ win, shell, dialog, enginePick, userData }));
const settingsMod = require('./lib/ipc_settings');
settingsMod.configure(() => ({ win, dialog, userData, settingsSaveResult, settingsDto, applyClipboardWatch, toastMsg, queue, _engineProxyReady, _engineFetchImpl, STORE_DRIVER, applyEngineDownloadProxy, asr, asrModelsDirNow }));   // 找bug轮：补漏 applyEngineDownloadProxy；V08-01 遗留：模型目录切换用 asr/asrModelsDirNow
// V07-01 W2：备份中心 IPC（backup:* 六通道 + 失败通知接线）
const backupMod = require('./lib/ipc_backup');
backupMod.configure(() => ({ win, dialog, userData, settings, toastMsg, notifyTray, pushEvent, log }));
// V07-02 W3：存储治理 IPC（storage:* 四通道：用量/清理预览/清理/保护清单）
const storageGovernance = require('./lib/storage');
const storageMod = require('./lib/ipc_storage');
storageMod.configure(() => ({ getOutDir: () => settings.get().outDir, settings, log }));
// V07-06 导出/导入 IPC（export:run / import:run 两条）
const exportMod = require('./lib/ipc_export');
exportMod.configure({ winOf: () => win, dialog, library, subs, log, getDataDir: () => userData, tagNamesOf: (k) => tagsMod.entryTagNames(k) });   // W8④ 导出带标签列（tagsMod 在下方声明，惰性调用避 TDZ）
// V07-07 知识组织 IPC（tags:data / tags:query / tags:mutate 三条）——tags.db 独立文件，旧库迁移无损
const tagsMod = require('./lib/ipc_tags');
const syncMod = require('./lib/sync');   // V09-03 同步引擎（本地目录 / WebDAV；只同步元数据）
const riskMod = require('./lib/riskguard');   // V07-08 风控执行器（夜间静默/小时上限/验证码停手/阶梯冷却）
tagsMod.configure({ dbPathOf: () => require('path').join(app.getPath('userData'), 'tags.db'), log });
// V09-03 同步引擎：依赖 tags.db（经 ipc_tags.ensure 惰性打开）；同步配置存 settings.sync（含 WebDAV 密码，
// 不进 PUBLIC_KEYS——渲染进程只能经 sync:state 看到脱敏后的目标信息）
syncMod.configure({
  getSettings: () => settings.get(),
  setSettings: (p) => settings.set(p),
  log: (tag, msg) => log.info(tag, msg),
  tags: require('./lib/tags'),
  ensure: () => tagsMod.ensure(),
  deviceId: 'keepsake-local',
});
riskMod.configure({   // V07-08：状态落 risk-state.json（派生数据）；夜间窗口/小时上限每次检查轮从 settings 读活值
  stateFile: require('path').join(app.getPath('userData'), 'risk-state.json'),
  log,
  onSaveError: (r) => { if (win && !win.isDestroyed()) win.webContents.send('toast:event', { msg: r.reason || '风控状态保存失败' }); },
});
const recycleMod = require('./lib/recycle');   // V07-09 应用回收站：清理候选移入 userData/recycle/，可恢复，到期 purge 走系统回收站兜底
const podcastKeep = require('./lib/podcastkeep');   // V09-04：播客「只保留最新 N 期」清理编排（整期进回收站，不 rm）
const delmemoMod = require('./lib/delmemo');   // V08-E1 删除记忆（不再下载）：记住用户选「不再下载」的内容来源链接，订阅检查/回溯命中即跳过
delmemoMod.configure({ file: path.join(app.getPath('userData'), 'deleted-memory.json'), log });
recycleMod.configure({
  dirOf: () => app.getPath('userData'),
  log,
  retainDaysOf: () => { const s = settings.get(); const v = Number(s.recycleRetainDays); return (Number.isFinite(v) && v >= 0) ? v : 30; },
  // V08-E1：原路径→来源 URL（归档清单反查；老文件无来源记录返回空数组，按链接记忆对它们不生效）
  urlsOf: (p) => { try { const m = source.archiveByPath(p); const u = m && (m.url || m.archiveId); return u ? [String(u)] : []; } catch (e) { return []; } },
});

// V07-10c 一键脱敏诊断包：settings.publicGet 白名单 + 引擎自检 + 日志尾部（写盘已自带 redact），
// diagbundle 深洗密钥键 + 路径脱敏后落 userData/diagnostics/（只写本机，不自动外发）
const diagMod = require('./lib/diagbundle');
async function buildDiagSnapshot() {
  let logTail = '(无日志)';
  try {
    const logsDir = path.join(userData, 'logs');
    const files = fs.readdirSync(logsDir).filter(f => /^keepsake-.*\.log$/.test(f)).sort().slice(-2);   // 今天+昨天
    const parts = [];
    for (const f of files) { try { parts.push(fs.readFileSync(path.join(logsDir, f), 'utf8').split(/\r?\n/).slice(-200).join('\n')); } catch (e2) {} }
    if (parts.length) logTail = parts.join('\n');
  } catch (e) { logTail = '(日志读取失败: ' + String(e && e.message).slice(0, 80) + ')'; }
  let engines = [];
  try {
    const probe = await runEngine(enginesDir, binDir());
    engines = Object.entries(probe || {}).map(([k, v]) => ({ engine: k, ok: !!(v && v.ok), version: v && v.version, ms: v && v.ms, detail: v && !v.ok ? (v.version || '') : null }));
  } catch (e) { engines = [{ engine: 'probe', ok: false, detail: String(e && e.message).slice(0, 160) }]; }
  return diagMod.buildDiagBundle({
    version: app.getVersion(), platform: process.platform, arch: process.arch,
    settings: settings.publicGet(), engines, logTail,
    redactPaths: [settings.get().outDir || '', userData, app.getPath('home')].filter(Boolean),
  });
}


  queue = new DownloadQueue((snapshot, pushMeta) => {
    // 2026-12-19 性能（S5b）：delta 已发成功时不再重复发全量快照（pushMeta.deltaOnly）；落盘/托盘/完成检测照旧用 snapshot
    if (win && !win.isDestroyed() && !(pushMeta && pushMeta.deltaOnly)) win.webContents.send('queue:snapshot', snapshot);
    { const sig = snapshot.map(t => t.status).join(','); if (sig !== queue._traySig) { queue._traySig = sig; if (_refreshTray) _refreshTray(); } }
    store.save(snapshot, pushMeta && Array.isArray(pushMeta.changed) ? pushMeta.changed.map(t => String(t.id)) : undefined);          // 每次状态变化持久化（有增量变更清单时只脏行落盘）
    // 以下完成/自动转写/自动摘要检测只看本次变更项（无变更清单时退化为全量 snapshot 扫描）
    const _scanItems = pushMeta && Array.isArray(pushMeta.changed) ? pushMeta.changed : snapshot;
    // 回溯补位兜底：回溯并发 3 路（不再等队列全空），有回溯结束即补位；
    // 队列每次状态变化都顺带判一次（代价仅是个 while 条件，绝大多数时候直接跳过）
    // 找bug轮：drainBackfills 是 async——其内部同步段抛错会变成 rejected promise，
    // try/catch（非 await）捕获不到 → unhandled rejection 崩进程；且 ctx() 首调会读
    // createWindow 后段才声明的 const（xhsDate 等）→ TDZ。微任务化：同步流跑完后再
    // 求值（TDZ 消除），rejected 由 .catch 兜住。回溯补位延后一个微任务，无实质影响。
    Promise.resolve().then(() => backfillMod.drainBackfills()).catch((e) => { try { log.warn('backfill', '补位失败: ' + (e && e.message || e)); } catch (e2) {} });
    // 媒体库自动刷新：有任务新进 done（排除恢复的存量）
    let freshDone = false;
    const doneTitles = [];
    for (const t of _scanItems) {
      if (t.status === 'done' && !resumedDone.has(t.id)) { resumedDone.add(t.id); freshDone = true; doneTitles.push(t.title); log.info('queue', '下载完成: ' + t.title + ' → ' + (t.filePath || '?')); }
      else if (t.status !== 'done' && resumedDone.has(t.id)) resumedDone.delete(t.id);   // done 重试后重新排队：再次完成仍须通知与自动后处理
      if (t.status === 'error' && !_errLogged.has(t.id)) { _errLogged.add(t.id); log.error('queue', '任务失败(历史存档,非本次新失败): ' + t.title + ' — ' + (t.error || '')); }
    }
    if (freshDone) {
      const doneCount = doneTitles.length;
      if (win && !win.isDestroyed()) {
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
            title: doneCount === 1 ? '下载完成 ✓' : `下载完成 ✓（${doneCount} 个任务）`,
            body: doneTitles[0] + (doneCount > 1 ? ` 等 ${doneCount} 个` : '') + '\n保存在：' + sc.outDir,
            silent: false
          });
          n.on('click', () => { if (win) { win.show(); win.focus(); } });
          n.show();
          pushEvent('queueDone', `下载完成 ✓（${doneCount} 个）`, doneTitles.slice(0, 5).join('\n') + `\n保存在：${sc.outDir}`);   // 通知渠道增强
        }
      }
      // 勾了「转写」的任务：下载完成自动转写产物（视频/音频都可，whisper 吃 ffmpeg 提的音轨）
      // 自动字幕总开关（S2）：全局开着时，视频下载完若没有 .srt 字幕则自动兜底本地转写。
      // 只处理视频/音频文件；已有 .srt（官方字幕或转写产物）跳过，避免重复吃 CPU。
      // 与窗口状态解耦：窗口关闭/销毁期间完成的任务，仍需在后台补齐转写与摘要。
      const autoSc = settings.get();
      const autoSubFallback = !!autoSc.autoSubtitle;
      for (const t of _scanItems) {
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
        if (autoSc.autoSummary && !t._summarized && !_summaryQueued.has(_postKey(t))) {
          if (aiTextSource(t.filePath) && !fs.existsSync(stripFileExt(t.filePath) + '.ai.md')) {
            _summaryQueued.add(_postKey(t));
            if (body) body._summarized = true;
            t._summarized = true;
            enqueueSummary(t.filePath);
          }
        }
        // V08-06：归档完成自动标签/结构化笔记（默认关；无文本源先落规则标签，转写完成链尾再补 AI 笔记）
        if (autoSc.autoTagOn && !t._autoTagged && !_autoTagItemQueued.has(_postKey(t))) {
          _autoTagItemQueued.add(_postKey(t));
          if (body) body._autoTagged = true;
          t._autoTagged = true;
          try { maybeAutoTag(t.filePath, { title: t.title || '', uploader: t.uploader || '', site: t.site || '' }); } catch (e) {}
        }
      }
    }
  });
// S5b：注册增量广播——push() 附发 {changed,removed} 轻量 delta（queue:delta），全量 queue:snapshot 恒保留兜底
queue.setDeltaBroadcast(d => { if (win && !win.isDestroyed()) try { win.webContents.send('queue:delta', d); } catch (e) {} });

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
  // V09-04 播客「只保留最新 N 期」：订阅设了 keepLatestN 时，每期下载完成后把超出的旧期
  // 整期移入应用回收站（可恢复），绝不直接 rm 用户文件。
  // 铁律：只动该订阅自己产出、且落在下载目录 podcast/ 段下的音频；其他媒体一律不碰。
  function prunePodcastKeepLatest(subId) {
    try {
      const sub = subs.get(subId);
      if (!sub) return { ok: false, reason: '订阅不存在' };
      const n = Math.floor(Number(sub.keepLatestN) || 0);
      if (!(n >= 1)) return { ok: true, skipped: true, keepLatestN: 0 };   // 0=不限制，不做任何清理
      const files = podcastKeep.listSubPodcastFiles((id) => source.listBySub(id), subId, { outDir });
      if (!files.length) return { ok: true, skipped: true, keepLatestN: n, kept: 0 };
      const prot = new Set((settings.get().storageProtected || []).map(storageGovernance.normKey));
      const r = podcastKeep.pruneKeepLatest({
        files, keepLatestN: n,
        moveToRecycle: (cands) => recycleMod.moveInto(outDir, cands, prot),   // 回收站可恢复，不 rm
      });
      if (r.removed) {
        log.info('subs', `播客保留期清理 ${sub.name}：移入回收站 ${r.removed} 个文件（保留最新 ${r.keepLatestN} 期）`);
        try { storageGovernance.refreshUsage(); } catch (e2) {}
      }
      if (r.failed && r.failed.length) log.warn('subs', `播客保留期清理有 ${r.failed.length} 个文件未移入回收站：${r.failed.map(f => f.reason).join('；').slice(0, 200)}`);
      return r;
    } catch (e) {
      log.warn('subs', '播客保留期清理失败（不影响主流程）: ' + String((e && e.message) || e));
      return { ok: false, reason: String((e && e.message) || e) };
    }
  }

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
    // V09-04 播客保留期清理：新一期落盘后立刻按订阅配置裁掉超出的旧期（进回收站，可恢复）。
    // 放在 record 之后：来源索引先记上新文件，本轮清理才认得它（否则会把刚下的这期当旧期清掉）。
    if (it._podcast && it._subId) {
      try { prunePodcastKeepLatest(it._subId); } catch (e) {}
    }
  };

  // P2（第三批⑦）：终态失败记尝试账——error 未记账条目、partial 唯一未
  // 记账条目记一次失败（退避 30m→4h、上限 5 次，subs.recordItemFailures），自动通道到
  // 期才重试、耗尽停推并在订阅卡显形。旧实现失败不记 known 即每轮 fresh
  // 重入队，确定性失败（404/私密/已删）每 10 分钟重打站点无限循环。
  // done 的未记账部分是 range 漂移未命中（下轮按新序号自愈），不算失败。
  // V07-03：掉盘恢复边沿（wakeHeld 内掉盘挂起回队时触发）→ 档案库自动重扫：
  // 推 library:changed（渲染层 scheduleLibRefresh 单飞重扫，GAP-08 机制复用）+
  // 文稿索引对账。恢复重扫必须 force 全量——掉盘期间缓存签名可能整体失配。
  queue.onOutDirRestore = () => {
    try { log.info('queue', '下载目录恢复接入，自动重扫媒体库与文稿索引'); } catch (e) {}
    try { library.scan({ force: true }).then(r => { try { scheduleTextReindex(r); } catch (e) {} }).catch(() => {}); } catch (e) {}
    if (win && !win.isDestroyed()) { try { win.webContents.send('library:changed'); } catch (e) {} }
    pushEvent('diskRestore', '下载目录已恢复接入 ✓', '媒体库正在自动重扫，掉盘期间挂起的任务已自动回队。');   // V07-05 事件挂钩（notify 层统一脱敏/静音/重试）
  };
  // V07-05：掉盘 / 配额满 边沿 hook（queue.tick 内恰一次触发）→ 远程通知
  queue.onOutDirDown = () => {
    pushEvent('diskDown', '下载目录不可用 ⚠', '下载目录可能已拔出或盘符变更，队列任务已全部挂起（不丢失）。重新接入后自动继续。');
  };
  queue.onQuotaHold = () => {
    pushEvent('quotaFull', '存储配额已满 ⚠', '下载队列已暂停（409 语义：任务保留不丢）。清理下载目录或调大配额后自动继续。');
  };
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
        _autoTagItemQueued.add(_postKey(raw));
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
  // settings setter 区已迁 app/lib/ipc_settings.js（S3 B5b）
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
            // 只落盘不 apply（同 1789 行口径）——旧实现调不存在的 applyAutoStart()
            // 抛 ReferenceError 中断导入批次；autoStart 无启动时消费方，落盘即终态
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
  // ===== 知识库（2026-12-27 P1-P3）：问答 = textindex 召回 + BYOK 生成；笔记 = AI 提取存 userData/知识库（默认关） =====
  // V07.1：输出目录可配（settings.kbOutDir；直接指向 Obsidian 仓库即直连）；生成/整理后可自动推送 IMA / Notion
  const kbDefaultDir = () => path.join(app.getPath('userData'), '知识库');
  const kbDir = () => { const c = String(((settings.get() || {}).kbOutDir) || '').trim(); return c || kbDefaultDir(); };
  const kbSyncStateFile = () => path.join(app.getPath('userData'), 'kb-sync-state.json');
  const loadKbSyncState = () => { try { const j = JSON.parse(fs.readFileSync(kbSyncStateFile(), 'utf8')); return (j && typeof j === 'object') ? j : {}; } catch (e) { return {}; } };
  const saveKbSyncState = st => { try { fs.writeFileSync(kbSyncStateFile(), JSON.stringify(st, null, 2)); } catch (e) { log.warn('kb', '同步状态写入失败: ' + (e.message || e)); } };
  const kbSyncCfg = () => {
    const k = (settings.get() || {}).kbSync || {};
    const ima = k.ima || {}, notion = k.notion || {};
    return {
      ima: { enable: !!ima.enable, clientId: String(ima.clientId || ''), apiKey: String(ima.apiKey || ''), kbId: String(ima.kbId || ''), folderId: String(ima.folderId || '') },
      notion: { enable: !!notion.enable, token: String(notion.token || ''), parentId: String(notion.parentId || '') },
    };
  };
  const kbSyncReady = c => ({
    ima: !!(c.ima.enable && c.ima.clientId && c.ima.apiKey && c.ima.kbId),
    notion: !!(c.notion.enable && c.notion.token && kbsync.parseNotionPageId(c.notion.parentId)),
  });
  const kbSyncDto = () => {
    const c = kbSyncCfg();
    return {
      ok: true, dir: kbDir(), defaultDir: kbDefaultDir(),
      ima: { enable: c.ima.enable, clientId: c.ima.clientId, kbId: c.ima.kbId, folderId: c.ima.folderId, hasKey: !!c.ima.apiKey },
      notion: { enable: c.notion.enable, parentId: c.notion.parentId, hasToken: !!c.notion.token },
      ready: kbSyncReady(c),
    };
  };
  // 推送单篇笔记到已启用的渠道（内容 hash 去重：未变跳过；未启用任何渠道返回 null）
  async function kbPushFile(file) {
    const cfg = kbSyncCfg(); const ready = kbSyncReady(cfg);
    if (!ready.ima && !ready.notion) return null;
    let raw = '';
    try { raw = fs.readFileSync(file, 'utf8'); } catch (e) { return { ok: false, reason: '读不到笔记文件' }; }
    const hash = require('crypto').createHash('sha1').update(raw).digest('hex');
    const title = kbsync.titleFromMarkdown(raw) || path.basename(file).replace(/\.md$/i, '');
    const markdown = kbsync.stripFrontmatter(raw);
    const st = loadKbSyncState();
    const rec = (st[file] && typeof st[file] === 'object') ? st[file] : {};
    const out = { ok: true, file, ima: null, notion: null, pushed: 0 };
    if (ready.ima) {
      if (rec.ima && rec.ima.hash === hash) out.ima = { ok: true, skipped: true };
      else {
        const r = await kbsync.imaPushNote({ clientId: cfg.ima.clientId, apiKey: cfg.ima.apiKey, kbId: cfg.ima.kbId, folderId: cfg.ima.folderId, title, markdown, fetchImpl: _engineFetchImpl || undefined });
        out.ima = r;
        if (r.ok) { rec.ima = { hash, at: Date.now(), mediaId: r.mediaId || '' }; out.pushed++; }
      }
    }
    if (ready.notion) {
      if (rec.notion && rec.notion.hash === hash) out.notion = { ok: true, skipped: true };
      else {
        const r = await kbsync.notionPushNote({ token: cfg.notion.token, parentId: cfg.notion.parentId, title, markdown, fetchImpl: _engineFetchImpl || undefined });
        out.notion = r;
        if (r.ok) { rec.notion = { hash, at: Date.now(), pageId: r.pageId || '', url: r.url || '' }; out.pushed++; }
      }
    }
    if (out.ima || out.notion) { st[file] = rec; saveKbSyncState(st); }
    const fails = [];
    if (out.ima && !out.ima.ok) fails.push('IMA：' + out.ima.reason);
    if (out.notion && !out.notion.ok) fails.push('Notion：' + out.notion.reason);
    if (fails.length) { out.ok = false; out.reason = fails.join('；'); }
    return out;
  }
  // 递归列出知识库目录下全部 .md 笔记
  function kbListMd(root) {
    const out = [];
    const walk = (d, depth) => {
      if (depth > 4) return;
      let es = []; try { es = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
      for (const e of es) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p, depth + 1);
        else if (/\.md$/i.test(e.name)) out.push(p);
      }
    };
    walk(root, 0);
    return out.sort();
  }
  ipcMain.handle('kb:ask', async (e, { q, k } = {}) => {
    try {
      const r = await kb.ask(q, k, { fetchImpl: _engineFetchImpl || undefined });
      return r;
    } catch (err) { return { ok: false, reason: String(err.message || err).slice(0, 200) }; }
  });
  // 笔记清单：已索引文稿（转写完成自动出现在知识库）+ 已生成笔记（存在性标注）
  // V07-04 健康巡检 IPC：run（编排）/ get（状态+计数）/ export（save dialog → JSON 报告）
  let _healthRunning = false;
  ipcMain.handle('health:run', async (e, opts = {}) => {
    if (_healthRunning) return { ok: false, reason: '巡检进行中，请等当前一轮结束' };
    _healthRunning = true;
    try {
      const r = await health.runScan({ sampleN: Math.min(200, Math.max(5, Number(opts.sampleN) || 20)) });
      // V07-05 事件挂钩：巡检发现损坏/缺失 → 远程通知（标题带计数，路径细节 notify 层脱敏）
      if (r && r.ok && r.state && r.state.files) {
        let bad = 0, miss = 0;
        for (const p of Object.keys(r.state.files)) { const s = r.state.files[p].status; if (s === 'corrupt') bad++; else if (s === 'missing') miss++; }
        if (bad + miss > 0) pushEvent('healthBad', `完整性巡检发现问题 ⚠`, `发现 ${bad} 个损坏、${miss} 个缺失文件，共 ${bad + miss} 条。到守护页查看详情并重下/忽略。`);
      }
      return r;
    }
    catch (err) { log.warn('health', '巡检异常: ' + err.message); return { ok: false, reason: err.message }; }
    finally { _healthRunning = false; }
  });
  ipcMain.handle('health:get', async () => {
    try {
      const lib = await library.scan();
      const allPaths = [];
      const kindByPath = new Map();
      for (const g of (lib.groups || [])) for (const f of (g.files || [])) { allPaths.push(f.path); kindByPath.set(f.path, f.kind); }
      const st = await health.loadState();
      const issues = [];
      for (const p of allPaths) {
        const rec = st.files[p];
        const status = (st.ignored || []).some(x => x === p) ? 'ignored' : (rec ? rec.status : 'unchecked');
        if (status !== 'corrupt' && status !== 'missing') continue;
        const src = source.get(p);
        issues.push({ path: p, kind: kindByPath.get(p) || '', status, detail: rec ? (rec.detail || '') : '', at: rec ? rec.at : 0, url: (src && src.url) || '', title: (src && src.title) || '' });
      }
      return { ok: true, counts: health.countsOf(st, allPaths), issues, state: { lastRunAt: st.lastRunAt, ignored: st.ignored }, offline: lib.complete === false };
    } catch (err) { return { ok: false, reason: err.message }; }
  });
  ipcMain.handle('health:ignore', async (e, { p, on } = {}) => {
    try { return await health.setIgnored(String(p || ''), !!on); } catch (err) { return { ok: false, reason: err.message }; }
  });
  ipcMain.handle('health:export', async () => {
    try {
      return await health.exportReport(async defName => {
        const r = await dialog.showSaveDialog(win, { title: '导出健康巡检报告', defaultPath: defName, filters: [{ name: 'Keepsake 健康报告', extensions: ['json'] }] });
        return (r.canceled || !r.filePath) ? null : r.filePath;
      });
    } catch (err) { return { ok: false, reason: err.message }; }
  });
  ipcMain.handle('kb:notes', () => {
    const root = kbDir();
    const noteExists = (up, title) => {
      const f = path.join(root, kb.safeName(up, '未知作者'), kb.safeName(title, '未命名') + '.md');
      try { return fs.existsSync(f) ? f : null; } catch (err) { return null; }
    };
    const docs = textindex.listDocs(500).map(d => ({
      path: d.path, title: d.title, up: d.up, mtime: d.mtime,
      noteFile: noteExists(d.up, d.title),
    }));
    return { ok: true, docs, dir: root, aiReady: ai.ready() };
  });
  // 生成单条知识笔记：解析文字源（复用 aiTextSource）→ AI 提取 → userData/知识库/<博主>/<标题>.md
  ipcMain.handle('kb:note:run', async (e, { p } = {}) => {
    try {
      const resolved = insideOutDir(p);
      if (!resolved) return { ok: false, reason: '路径不在下载目录内' };
      const doc = textindex.docFor(resolved) || {};
      const src = aiTextSource(resolved);
      if (!src) return { ok: false, reason: '该内容还没有文字稿——先转写（视频/音频）或确认归档正文已保存' };
      const text = fs.readFileSync(src, 'utf-8').slice(0, kb.KB_NOTE_MAX_CHARS);
      const outBody = await ai.run('kbnote', text, { fetchImpl: _engineFetchImpl || undefined });
      const up = doc.up || '未知作者';
      const title = doc.title || path.basename(resolved);
      const dir = path.join(kbDir(), kb.safeName(up));
      fs.mkdirSync(dir, { recursive: true });
      let file = path.join(dir, kb.safeName(title) + '.md');
      for (let i = 2; fs.existsSync(file); i++) file = path.join(dir, kb.safeName(title) + ' ' + i + '.md');
      fs.writeFileSync(file, kb.noteMarkdown({ title, up, site: '', srcPath: resolved, archived: doc.mtime ? new Date(doc.mtime).toISOString().slice(0, 10) : '' }, text, outBody));
      let push = null;
      try { push = await kbPushFile(file); } catch (err) { push = { ok: false, reason: String(err.message || err).slice(0, 200) }; }
      return { ok: true, file, push };
    } catch (err) { return { ok: false, reason: String(err.message || err).slice(0, 200) }; }
  });
  // 一键整理全部：串行补齐缺失笔记（防打爆接口；默认关，用户手动触发）
  ipcMain.handle('kb:notes:generateAll', async () => {
    const root = kbDir();
    const docs = textindex.listDocs(500);
    let done = 0, failed = 0, skipped = 0, pushDone = 0, pushFailed = 0;
    for (const d of docs) {
      const expect = path.join(root, kb.safeName(d.up, '未知作者'), kb.safeName(d.title, '未命名') + '.md');
      if (fs.existsSync(expect)) { skipped++; continue; }
      try {
        const resolved = insideOutDir(d.path);
        if (!resolved) { skipped++; continue; }
        const src = aiTextSource(resolved);
        if (!src) { skipped++; continue; }
        const text = fs.readFileSync(src, 'utf-8').slice(0, kb.KB_NOTE_MAX_CHARS);
        const outBody = await ai.run('kbnote', text, { fetchImpl: _engineFetchImpl || undefined });
        const dir = path.join(root, kb.safeName(d.up || '未知作者'));
        fs.mkdirSync(dir, { recursive: true });
        let file = path.join(dir, kb.safeName(d.title || '未命名') + '.md');
        for (let i = 2; fs.existsSync(file); i++) file = path.join(dir, kb.safeName(d.title || '未命名') + ' ' + i + '.md');
        fs.writeFileSync(file, kb.noteMarkdown({ title: d.title, up: d.up, site: '', srcPath: resolved, archived: d.mtime ? new Date(d.mtime).toISOString().slice(0, 10) : '' }, text, outBody));
        done++;
        try { const pr = await kbPushFile(file); if (pr && pr.pushed > 0) pushDone++; else if (pr && !pr.ok) pushFailed++; } catch (e) { pushFailed++; }
      } catch (err) { failed++; log.warn('kb', '笔记生成失败 ' + d.path + ': ' + (err.message || err)); }
    }
    return { ok: true, done, failed, skipped, total: docs.length, pushDone, pushFailed };
  });
  // ===== V07.1 知识库对接（Obsidian 目录直连 / IMA / Notion / 导出 zip）=====
  ipcMain.handle('kb:sync:get', () => kbSyncDto());
  ipcMain.handle('kb:sync:set', (e, cfg = {}) => {
    try {
      const patch = {};
      if (cfg && cfg.dir !== undefined) {
        const s = String(cfg.dir || '').trim();
        if (s) {
          if (!path.isAbsolute(s)) return { ok: false, reason: '目录须为绝对路径' };
          const v = settings.validateDir(s);
          if (!v.ok) return { ok: false, reason: '目录不可用：' + v.reason };
        }
        patch.kbOutDir = s;
      }
      if (cfg && (cfg.ima || cfg.notion)) {
        const k = {};
        if (cfg.ima) {
          const i = cfg.ima; k.ima = {};
          for (const f of ['enable', 'clientId', 'kbId', 'folderId', 'apiKey', 'clearApiKey']) if (i[f] !== undefined) k.ima[f] = i[f];
          if (k.ima.kbId && (String(k.ima.kbId).length > 200 || /[\s\u0000-\u001f]/.test(String(k.ima.kbId)))) return { ok: false, reason: 'IMA 知识库 ID 含非法字符（空白/控制字符）' };
        }
        if (cfg.notion) {
          const n = cfg.notion; k.notion = {};
          for (const f of ['enable', 'token', 'parentId', 'clearToken']) if (n[f] !== undefined) k.notion[f] = n[f];
          if (typeof k.notion.parentId === 'string') k.notion.parentId = k.notion.parentId.trim();
          if (k.notion.parentId && !kbsync.parseNotionPageId(k.notion.parentId)) return { ok: false, reason: 'Notion 父页面 ID 无法识别（请粘贴页面链接或 32 位 ID）' };
        }
        patch.kbSync = k;
      }
      const r = settings.set(patch);
      if (r && r._saveOk === false) return { ok: false, reason: '保存失败：' + (r._saveError || '写盘失败') };
      return kbSyncDto();
    } catch (err) { return { ok: false, reason: String(err.message || err).slice(0, 200) }; }
  });
  ipcMain.handle('kb:sync:pickDir', async () => {
    try {
      const r = await dialog.showOpenDialog(win, { title: '选择知识库输出目录（可直接选 Obsidian 仓库）', properties: ['openDirectory', 'createDirectory'] });
      if (r.canceled || !r.filePaths || !r.filePaths[0]) return { ok: false, canceled: true };
      return { ok: true, dir: r.filePaths[0] };
    } catch (err) { return { ok: false, reason: String(err.message || err).slice(0, 200) }; }
  });
  ipcMain.handle('kb:sync:test', async (e, { channel } = {}) => {
    try {
      const c = kbSyncCfg();
      if (channel === 'ima') return await kbsync.imaTest({ clientId: c.ima.clientId, apiKey: c.ima.apiKey, fetchImpl: _engineFetchImpl || undefined });
      if (channel === 'notion') return await kbsync.notionTest({ token: c.notion.token, parentId: c.notion.parentId, fetchImpl: _engineFetchImpl || undefined });
      return { ok: false, reason: '未知渠道' };
    } catch (err) { return { ok: false, reason: String(err.message || err).slice(0, 200) }; }
  });
  ipcMain.handle('kb:sync:push', async () => {
    try {
      const files = kbListMd(kbDir());
      const ready = kbSyncReady(kbSyncCfg());
      if (!ready.ima && !ready.notion) return { ok: false, reason: '还没有启用任何对接渠道（先配置并勾选 IMA 或 Notion）', total: files.length, pushed: 0, skipped: 0, failed: 0, results: [] };
      let pushed = 0, skipped = 0, failed = 0; const results = [];
      for (const f of files) {
        const r = await kbPushFile(f);
        if (!r) continue;
        if (r.ok) { if (r.pushed > 0) pushed++; else skipped++; }
        else { failed++; if (results.length < 50) results.push({ file: f, ok: false, reason: r.reason }); }
      }
      return { ok: failed === 0, total: files.length, pushed, skipped, failed, results, ...(failed ? { reason: failed + ' 篇推送失败' } : {}) };
    } catch (err) { return { ok: false, reason: String(err.message || err).slice(0, 200) }; }
  });
  ipcMain.handle('kb:sync:exportZip', async () => {
    try {
      const root = kbDir(); const files = kbListMd(root);
      if (!files.length) return { ok: false, reason: '知识库里还没有笔记文件' };
      const r = await dialog.showSaveDialog(win, { title: '导出知识库笔记（zip）', defaultPath: 'Keepsake-知识库-' + new Date().toISOString().slice(0, 10) + '.zip', filters: [{ name: 'ZIP 压缩包', extensions: ['zip'] }] });
      if (r.canceled || !r.filePath) return { ok: false, canceled: true };
      const entries = files.map(f => ({ name: path.relative(root, f).replace(/\\/g, '/'), data: fs.readFileSync(f) }));
      fs.writeFileSync(r.filePath, kbsync.zipStore(entries));
      return { ok: true, file: r.filePath, count: entries.length };
    } catch (err) { return { ok: false, reason: String(err.message || err).slice(0, 200) }; }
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
  queueMod.registerIpc(ipcMain);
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

  // 识别/队列/受控窗域已迁 app/lib/ipc_queue.js（S3 B4）

  settingsMod.registerIpc(ipcMain);

  // V07-01 W2：备份中心（backup:* 六通道）
  backupMod.registerIpc(ipcMain);
  storageMod.registerIpc(ipcMain);   // V07-02 W3 存储治理
  exportMod.registerIpc(ipcMain);   // V07-06 导出/导入
  tagsMod.registerIpc(ipcMain);   // V07-07 知识组织（标签/星标/合集/备注/保存搜索）

  cookieMod.registerIpc(ipcMain);

  // ===== MCP 设置与配置片段（功能②）=====
  mcpMod.registerIpc(ipcMain);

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

  // ===== V09-01 移动只读/本地 Web 服务（默认关；Bearer token 只读 API；局域网绑定需用户显式选择）=====
  mobileServer.configure({
    getSettings: () => settings.get(),
    setSettings: (p) => settings.set(p),
    log: (tag, msg) => log.info(tag, msg),
    outDirOf: () => settings.get().outDir,
    libraryScan: (o) => library.scan(o || {}),
    version: app.getVersion(),
  });
  // ===== V09-03 同步（本地目录 / WebDAV；只同步标签·星标·笔记·收藏夹·保存搜索）=====
  ipcMain.handle('sync:state', () => syncMod.state());
  ipcMain.handle('sync:configure', (e, { patch } = {}) => syncMod.configureTarget(patch || {}));
  ipcMain.handle('sync:run', async (e, { opts } = {}) => {
    const r = await syncMod.run(opts || {});
    if (!r.ok) log.warn('sync', '同步失败：' + (r.reason || '') + (r.stage ? '（阶段 ' + r.stage + '）' : ''));
    return r;
  });
  ipcMain.handle('mobile:state', () => mobileServer.state());
  ipcMain.handle('mobile:setOn', async (e, { on }) => {
    const _sr = settings.set({ mobileServerOn: !!on });
    if (_sr._saveOk === false) {
      if (!on) await mobileServer.stop();
      return settingsSaveResult(_sr);
    }
    if (on) {
      const r = await mobileServer.start();
      return { ok: r.ok, port: r.port || null, reason: r.reason || null };
    }
    await mobileServer.stop();
    return { ok: true, stopped: true };
  });
  ipcMain.handle('mobile:renewToken', async (e, { startAfter }) => {
    const r = mobileServer.renewToken();
    if (!r.ok) return r;
    // 令牌重置后若服务开着需重启吗？token 每请求实时校验 settings——无需重启，立即生效
    if (startAfter && settings.get().mobileServerOn && !mobileServer.state().running) await mobileServer.start();
    return r;
  });
  ipcMain.handle('mobile:setBind', async (e, { bind }) => {
    if (!['loopback', 'lan'].includes(bind)) return { ok: false, reason: '绑定地址只能是 loopback（仅本机）或 lan（局域网）' };
    const _sr = settings.set({ mobileBind: bind });
    if (_sr._saveOk === false) return settingsSaveResult(_sr);
    // 绑定地址变更需重启监听才生效
    if (mobileServer.state().running) { await mobileServer.stop(); const r = await mobileServer.start(); return { ok: r.ok, port: r.port || null, reason: r.reason || null, restarted: true }; }
    return { ok: true };
  });
  // 启动自启：settings.mobileServerOn 开着就直接拉起（deferBoot，不与首屏抢 CPU）
  deferBoot(() => {
    if (settings.get().mobileServerOn) {
      mobileServer.start().then(r => { if (!r.ok) log.warn('mobile', '自启失败: ' + (r.reason || '')); });
    }
  });
  ipcMain.handle('bridge:revoke', (e, { deviceId } = {}) => bridge.revoke(deviceId));   // P2 第四批①：透传落盘失败，不谎报已撤销
  // V08：软件内直接保存浏览器插件包（zip）——随包 extension/ 现场打包，不用去 GitHub 找附件
  ipcMain.handle('bridge:downloadExt', async () => {
    try {
      const extDir = inappAssets.extensionDir({ isPackaged: app.isPackaged, appDir: __dirname, resourcesPath: process.resourcesPath });
      return await inappAssets.saveExtensionZip({
        extDir,
        downloadsDir: app.getPath('downloads'),
        showSaveDialog: o => dialog.showSaveDialog(win, o),
        writeFile: (p, b) => fs.writeFileSync(p, b),
      });
    } catch (err) { return { ok: false, reason: String((err && err.message) || err).slice(0, 200) }; }
  });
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

  aiMod.registerIpc(ipcMain);
  autotagMod.registerIpc(ipcMain);   // V08-06：自动标签/结构化笔记（autotag:status / autotag:run）
  commentsMod.registerIpc(ipcMain);   // V09-08：评论区归档（comments:fetch）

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
        // W8③：知识数据 prune 自动挂钩——与文稿索引同口径，只在完整在线扫描后清悬空键
        // （offline/截断扫描跳过，绝不把拔盘时的标签/星标/备注/合集当悬空数据误删）
        try { tagsMod.pruneAfterScan(r); } catch (e) { log.warn('tags', 'prune 挂钩异常: ' + e.message); }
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
      const _ocrImages = [];
      for (const g of r.groups) for (const f of g.files) {
        if (++_entrySlice % 2000 === 0) await new Promise(res => setImmediate(res));   // 万级库组装也分片，不成一片冻结
        if (f.kind === 'image') _ocrImages.push(f.path);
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
        // V08-07 性能修复（万级库启动/扫描后主进程冻结）：扫描已判定无文本源（无同名 .txt/.md/字幕）
        // 且非 OCR 图片、无文件名语料的条目，textindex 只会逐个 existsSync+字幕探测后丢弃——
        // 10 万条纯视频库会做数十万次同步文件探测把主进程事件循环拖住数秒到数十秒（采样实测 8000 条 4.9s）。
        // 直接不进 entries（旧索引残留由 prune 摘除，口径不变）。
        const nc = NAME_CORPUS_SITES.has(g.site) ? cleanNameCorpus(f.name) : '';
        const ocrMaybe = f.kind === 'image' && settings.get().ocrOn;
        if (!f.hasText && !nc && !ocrMaybe) continue;
        // 元数据语料回填 S1：白名单站点带 nameCorpus 候选。textindex 仅在同名 .txt/.srt 等
        // 正文都不存在时才退用文件名建 doc——有正文的绝不退化；纯数字 ID 文件名清洗后为空，自动跳过。
        // key 统一用媒体真实路径（与 article/小红书同构，UI 的 txtHit 按媒体路径命中；
        //   reindex 清理循环按 key 判 existsSync，文件名 doc 不会被误摘）。
        const e = { path: f.path, key: f.path, title: f.name, up: g.uploader };
        if (nc) e.nameCorpus = nc;
        entries.push(e);
      }
      // V08-05 修：阅读器高亮批注同步的 <base>.highlights.md 也要进本轮 entries，
      // 否则完整扫描（prune=true）会把它当「媒体已删/移动的文稿」从索引里摘掉（高亮搜索失效）。
      // V08-07 性能修复：高亮/结构化笔记 sidecar 存在性原对每个媒体做 2~4 次 statSync
      // （8000 条=约 1.6 万次同步 stat，每次扫描后台重建索引时把主进程卡住 1s+，10 万条更久）。
      // 改为按目录 readdirSync 一次建名集合 O(1) 判定（同目录文件共用）。
      const _sideDirNames = new Map();
      const sideInDir = (full) => {
        const dir = path.dirname(full), name = path.basename(full);
        let s = _sideDirNames.get(dir);
        if (!s) { try { s = new Set(fs.readdirSync(dir)); } catch (e) { s = new Set(); } _sideDirNames.set(dir, s); }
        if (!s.has(name)) return false;
        // 四心法修：同名目录不能当文稿进全文索引（旧版只判文件名存在，缺 isFile 校验）
        try { return fs.statSync(full).isFile(); } catch (e) { return false; }
      };
      {
        const _hlSeen = new Set();
        for (const g of r.groups) for (const f of g.files) {
          const b1 = String(f.path || '').replace(/\.[^.\\/]+$/, '');
          if (!b1 || b1 === f.path) continue;
          const b2 = b1.replace(/\.(zh|zh-only|zh-cn|zh-tw|en|ja|ko|ru|fr|de|es)(-[A-Za-z0-9]{2,8})?$/i, '');
          for (const base of [b1, b2]) {
            const hlMd = base + '.highlights.md';
            if (_hlSeen.has(hlMd)) continue;
            _hlSeen.add(hlMd);
            if (sideInDir(hlMd)) entries.push({ path: hlMd, src: hlMd, key: hlMd, title: f.name + ' · 高亮与批注', up: g.uploader });
          }
        }
      }
      // V08-06：自动标签/结构化笔记产物 <base>.struct.md 同样进本轮 entries（否则完整扫描 prune 会摘除，
      // 结构化笔记搜索失效）；存档文章为目录内 article.struct.md
      {
        const _stSeen = new Set();
        for (const g of r.groups) for (const f of g.files) {
          const b1 = String(f.path || '').replace(/\.[^.\\/]+$/, '');
          const cands = [];
          if (b1 && b1 !== f.path) {
            cands.push(b1 + '.struct.md');
            const b2 = b1.replace(/\.(zh|zh-only|zh-cn|zh-tw|en|ja|ko|ru|fr|de|es)(-[A-Za-z0-9]{2,8})?$/i, '');
            if (b2 !== b1) cands.push(b2 + '.struct.md');
            cands.push(b1 + '.comments.md');   // V09-08：评论区归档也进全文索引（否则完整扫描 prune 会摘除）
          }
          if (f.kind === 'article') cands.push(path.join(f.path, 'article.struct.md'));
          for (const stMd of cands) {
            if (_stSeen.has(stMd)) continue;
            _stSeen.add(stMd);
            if (sideInDir(stMd)) entries.push({ path: stMd, src: stMd, key: stMd, title: f.name + ' · AI 结构化笔记', up: g.uploader });
          }
        }
      }
      // P3：扫描不完整（目录不可达/读失败/超上限）时只增量、不全量摘除，防误摘没扫到的文稿索引
      const s = await textindex.reindexAsync(entries, { prune: r.complete !== false });
      if (r.complete === false) log.warn('library', '本次扫描不完整（scanErrors=' + (r.scanErrors || 0) + '），文稿索引跳过全量摘除');
      if (s.indexed) log.info('textindex', `文稿索引更新 ${s.indexed} 篇（共 ${textindex.stats().docs} 篇）`);
      try { scheduleOcr(r, _ocrImages); } catch (e) {}
    }
  }
  // V08-03a：截图/封面 OCR 队列——扫描后的图片后台逐张本地识别（缓存命中跳过，每轮上限 80 张，失败不中断）；
  // 有新结果时再跑一轮文稿索引（OCR 文本经 ocrTextOf 进 textindex），直到全部缓存就绪或失败。
  let _ocrRunning = false;
  const scheduleOcr = (r, images) => {
    if (_ocrRunning || !images || !images.length) return;
    if (!settings.get().ocrOn) return;
    if (!ocr.available().ok) return;
    _ocrRunning = true;
    (async () => {
      let more = false;
      try {
        const res = await ocr.processImages({ images, userData, enabled: true, recognize: p => ocr.recognizeWin(p), limit: ocr.OCR_BATCH_LIMIT });
        if (res.processed > 0) {
          log.info('ocr', `截图 OCR 新增 ${res.processed} 张（跳过 ${res.skipped}，失败 ${res.failed}）`);
          more = true;
        } else if (res.failed) {
          log.warn('ocr', `截图 OCR 失败 ${res.failed} 张` + (res.errors[0] ? '：' + res.errors[0].reason : ''));
        }
      } catch (e) { log.warn('ocr', 'OCR 队列异常: ' + ((e && e.message) || e)); }
      finally { _ocrRunning = false; }
      if (more) { try { await runTextReindex(r); } catch (e2) {} }
    })();
  };
  // ===== V08-04 感知去重（pHash）=====
  // 图片：nativeImage 缩 32x32 取 BGRA 灰度 → 64bit pHash；视频：ffmpeg 均匀抽 25 帧拼 5x5 拼图 → pHash（拼图存 dedup-evidence 作证据帧）。
  // 默认只提示：不删除、不移动任何文件；keep/merge/ignore 只写 dedup-state.json 决定记录（merge 也只标记主项）。
  const dedupIndexFile = path.join(userData, 'dedup-index.json');
  const dedupStateFile = path.join(userData, 'dedup-state.json');
  const dedupEvidenceDir = path.join(userData, 'dedup-evidence');
  let _dedupGroups = null;
  let _dedupRunning = false;
  let _dedupCancel = false;
  let _dedupLastEmit = 0;
  let _dedupProgress = { running: false, phase: '', done: 0, total: 0, totalFiles: 0, reused: 0, groups: 0, startedAt: 0, finishedAt: 0, error: '', truncated: false };
  const dedupStatusSnap = () => Object.assign({}, _dedupProgress, { running: _dedupRunning });
  const sendDedupStatus = force => {
    const now = Date.now();
    if (!force && now - _dedupLastEmit < 250) return;
    _dedupLastEmit = now;
    if (win && !win.isDestroyed()) { try { win.webContents.send('dedup:status', dedupStatusSnap()); } catch (e) {} }
  };
  const dedupRunFf = (ff, args, timeoutMs) => new Promise(resolve => {
    let stdout = '', stderr = '', done = false, timer = null, child = null;
    const fin = r => { if (done) return; done = true; if (timer) clearTimeout(timer); resolve(r); };
    try { child = spawn(ff, args, { windowsHide: true }); } catch (e) { return resolve({ code: -1, stdout: '', stderr: String((e && e.message) || e) }); }
    timer = setTimeout(() => { try { child.kill(); } catch (e) {} fin({ code: -2, stdout, stderr }); }, timeoutMs || 60000);
    try {
      child.stdout.on('data', d => { stdout += d.toString(); });
      child.stderr.on('data', d => { stderr += d.toString(); if (stderr.length > 200000) stderr = stderr.slice(-100000); });
      child.on('error', e => fin({ code: -1, stdout, stderr: String((e && e.message) || e) }));
      child.on('close', code => fin({ code, stdout, stderr }));
    } catch (e) { fin({ code: -1, stdout, stderr: String((e && e.message) || e) }); }
  });
  const dedupExtractImage = p => {
    try {
      const img = nativeImage.createFromPath(p);
      if (!img || img.isEmpty()) return { ok: false, reason: '无法解码图片' };
      const sz = img.getSize();
      if (!sz || !sz.width || !sz.height) return { ok: false, reason: '图片尺寸为 0' };
      const bmp = img.resize({ width: dedup.SAMPLE_N, height: dedup.SAMPLE_N, quality: 'good' }).toBitmap();
      const phash = dedup.phashFromBitmap(bmp, dedup.SAMPLE_N, dedup.SAMPLE_N);
      if (!phash) return { ok: false, reason: 'pHash 计算失败' };
      return { ok: true, phash, evidence: p };
    } catch (e) { return { ok: false, reason: String((e && e.message) || e) }; }
  };
  const dedupExtractVideo = async p => {
    try {
      const ff = enginePick('ffmpeg');
      if (!ff || !fs.existsSync(ff)) return { ok: false, reason: 'ffmpeg 未就绪' };
      const probe = await dedupRunFf(ff, ['-hide_banner', '-i', p], 30000);
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(probe.stderr || '');
      const dur = m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : 0;
      if (!dur || dur < 0.2) return { ok: false, reason: '无法读取视频时长' };
      fs.mkdirSync(dedupEvidenceDir, { recursive: true });
      const out = path.join(dedupEvidenceDir, require('crypto').createHash('sha1').update(p).digest('hex').slice(0, 20) + '.png');
      const fps = Math.max(0.0001, dedup.VIDEO_FRAMES / dur);   // 不设 0.01 下限：>2500s 的长视频此前只覆盖前 2500 秒
      const cw = 160, ch = 100;
      const vf = `fps=${fps.toFixed(5)},scale=${cw}:${ch}:force_original_aspect_ratio=decrease,pad=${cw}:${ch}:(ow-iw)/2:(oh-ih)/2:color=black,tile=${dedup.VIDEO_GRID}x${dedup.VIDEO_GRID}`;
      const r = await dedupRunFf(ff, ['-hide_banner', '-loglevel', 'error', '-y', '-i', p, '-vf', vf, '-frames:v', '1', out], 120000);
      if (r.code !== 0 || !fs.existsSync(out)) return { ok: false, reason: '抽帧拼图失败：' + String(r.stderr || '').trim().slice(0, 120) };
      const img = nativeImage.createFromPath(out);
      if (!img || img.isEmpty()) return { ok: false, reason: '拼图无法解码' };
      const bmp = img.resize({ width: dedup.SAMPLE_N, height: dedup.SAMPLE_N, quality: 'good' }).toBitmap();
      const phash = dedup.phashFromBitmap(bmp, dedup.SAMPLE_N, dedup.SAMPLE_N);
      if (!phash) return { ok: false, reason: 'pHash 计算失败' };
      return { ok: true, phash, evidence: out };
    } catch (e) { return { ok: false, reason: String((e && e.message) || e) }; }
  };
  const dedupRunScan = async opts => {
    _dedupRunning = true; _dedupCancel = false;
    _dedupProgress = { running: true, phase: 'collect', done: 0, total: 0, totalFiles: 0, reused: 0, groups: 0, startedAt: Date.now(), finishedAt: 0, error: '', truncated: false };
    sendDedupStatus(true);
    try {
      const lib = await library.scan();
      if (!lib || lib.offline) throw new Error('下载目录不可达');
      const files = [];
      for (const g of (lib.groups || [])) for (const f of (g.files || [])) {
        if (!f || !f.path || (f.kind !== 'video' && f.kind !== 'image')) continue;
        files.push({ path: f.path, kind: f.kind, size: Number(f.size) || 0, mtime: Number(f.mtime) || 0 });
      }
      _dedupProgress.totalFiles = files.length;
      sendDedupStatus(true);
      const prev = dedup.loadIndex(dedupIndexFile);
      const r = await dedup.processFiles(files, prev.items, {
        force: !!(opts && opts.force),
        concurrency: 1,   // 视频抽帧 CPU/磁盘重，串行更稳
        shouldCancel: () => _dedupCancel,
        onProgress: p => {
          _dedupProgress.phase = p.phase || _dedupProgress.phase;
          if (typeof p.done === 'number') _dedupProgress.done = p.done;
          if (typeof p.total === 'number') _dedupProgress.total = p.total;
          if (typeof p.totalFiles === 'number') _dedupProgress.totalFiles = p.totalFiles;
          if (typeof p.reused === 'number') _dedupProgress.reused = p.reused;
          sendDedupStatus(false);
        },
        extract: async it => it.kind === 'image' ? dedupExtractImage(it.path) : dedupExtractVideo(it.path),
        sha1: p => dedup.fileSha1(p)
      });
      if (r.canceled) {
        // 取消后保存已完成条目；本轮未算完/被跳过的条目沿用旧缓存（同 size+mtime+kind 且有 phash），避免取消把已有索引清空
        const merged = {};
        for (const [p, it] of Object.entries(r.items || {})) {
          const old = prev.items && prev.items[p];
          if (!it.phash && old && old.phash && old.size === it.size && old.mtime === it.mtime && old.kind === it.kind && !old.err) merged[p] = old;
          else merged[p] = it;
        }
        try { dedup.saveIndex(dedupIndexFile, { items: merged }); } catch (e) {}
        _dedupRunning = false;
        _dedupProgress.running = false; _dedupProgress.phase = 'canceled'; _dedupProgress.finishedAt = Date.now();
        log.info('dedup', `扫描已取消（已处理 ${r.processed}，复用 ${r.reused}）`);
        sendDedupStatus(true);
        return { ok: true, canceled: true, processed: r.processed, reused: r.reused };
      }
      const sv = dedup.saveIndex(dedupIndexFile, { items: r.items });
      if (!sv.ok) log.warn('dedup', sv.reason || '索引保存失败');
      _dedupGroups = { groups: r.groups || [], at: Date.now() };
      // 清孤儿证据帧：只保留本轮索引仍引用的 dedup-evidence/*.png（源文件改名/删除后旧拼图不再残留）
      try {
        const usedEv = new Set(Object.values(r.items || {}).map(it => it && it.evidence ? path.basename(it.evidence) : '').filter(Boolean));
        for (const fn of fs.readdirSync(dedupEvidenceDir)) {
          if (!/^[0-9a-f]{20}\.png$/.test(fn) || usedEv.has(fn)) continue;
          try { fs.unlinkSync(path.join(dedupEvidenceDir, fn)); } catch (e) {}
        }
      } catch (e) { /* 证据帧目录尚不存在等，忽略 */ }
      _dedupRunning = false;
      _dedupProgress.running = false; _dedupProgress.phase = 'done'; _dedupProgress.finishedAt = Date.now();
      _dedupProgress.groups = (r.groups || []).length; _dedupProgress.truncated = !!r.truncated;
      log.info('dedup', `扫描完成：文件 ${files.length}，复用 ${r.reused}，新算 ${r.processed}，失败 ${r.failed}，重复组 ${(r.groups || []).length}`);
      sendDedupStatus(true);
      return { ok: true, groups: (r.groups || []).length, processed: r.processed, reused: r.reused, failed: r.failed };
    } catch (e) {
      _dedupRunning = false;
      _dedupProgress.running = false; _dedupProgress.phase = 'error'; _dedupProgress.finishedAt = Date.now();
      _dedupProgress.error = String((e && e.message) || e).slice(0, 300);
      log.warn('dedup', '扫描失败: ' + _dedupProgress.error);
      sendDedupStatus(true);
      return { ok: false, reason: _dedupProgress.error };
    } finally {
      _dedupRunning = false;
      _dedupCancel = false;
    }
  };
  ipcMain.handle('dedup:scan', (e, { force, cancel } = {}) => {
    if (cancel) { if (_dedupRunning) { _dedupCancel = true; return { ok: true, canceling: true }; } return { ok: true, canceling: false }; }
    if (_dedupRunning) return { ok: false, reason: '正在扫描中' };
    dedupRunScan({ force: !!force });   // 后台跑：IPC 立即返回，进度经 dedup:status 推送
    return { ok: true, started: true };
  });
  ipcMain.handle('dedup:status', () => dedupStatusSnap());
  ipcMain.handle('dedup:list', async () => {
    try {
      if (!_dedupGroups) {
        const idx = dedup.loadIndex(dedupIndexFile);
        const vals = Object.values(idx.items || {});
        const g = vals.length ? await dedup.groupItems(vals) : { groups: [] };
        _dedupGroups = { groups: g.groups || [], at: idx.at || 0 };
      }
      const st = dedup.loadState(dedupStateFile);
      const dec = dedup.decorateGroups(_dedupGroups.groups, st);
      return { ok: true, active: dec.active, decided: dec.decided, at: _dedupGroups.at, status: dedupStatusSnap() };
    } catch (e) { return { ok: false, reason: String((e && e.message) || e), active: [], decided: [] }; }
  });
  ipcMain.handle('dedup:act', (e, { groupId, action, primary } = {}) => {
    try {
      if (action === 'merge') {
        const g = ((_dedupGroups && _dedupGroups.groups) || []).find(x => x.id === String(groupId || ''));
        if (!g) return { ok: false, reason: '找不到该重复组（请重新扫描）' };
        if (!(g.items || []).some(it => it.path === String(primary || ''))) return { ok: false, reason: '合并主项必须属于该重复组' };
      }
      const st = dedup.loadState(dedupStateFile);
      const r = dedup.applyDecision(st, { groupId, action, primary });
      if (!r.ok) return r;
      const sv = dedup.saveState(dedupStateFile, r.state);
      if (!sv.ok) return sv;
      return { ok: true, action: String(action) };
    } catch (e) { return { ok: false, reason: String((e && e.message) || e) }; }
  });
  ipcMain.handle('library:scan', async () => {
    const r = await library.scan();
    scheduleTextReindex(r);   // 索引后台增量，不阻塞 scan 返回（见上注）
    return r;
  });
  // V08-03a：截图/封面 OCR 开关（默认开）——落盘成功后立刻后台重扫 + 重建索引（开=识别图片文字进搜索；关=摘除 OCR 文本）
  ipcMain.handle('settings:setOcr', (e, { on } = {}) => {
    const r = settings.set({ ocrOn: !!on });
    const out = settingsSaveResult(r, { ocrOn: r.ocrOn });
    if (out.ok) {
      try { library.scan({ force: true }).then(x => { try { scheduleTextReindex(x); } catch (e2) {} }).catch(() => {}); } catch (e2) {}
    }
    return out;
  });
  // V10-03：仅随包插件开关（默认关=允许 userData/asr-plugins 用户覆盖；开=禁用用户覆盖一键回退），
  // 落盘后重新 configure 让 findPlugin 立即按新模式解析（在途转写不受影响，下一次解析生效）
  ipcMain.handle('settings:setPluginsBuiltinOnly', (e, { on } = {}) => {
    const r = settings.set({ pluginsBuiltinOnly: !!on });
    const out = settingsSaveResult(r, { pluginsBuiltinOnly: r.pluginsBuiltinOnly });
    if (out.ok) {
      try { asr.configure({ pluginsBuiltinOnly: !!r.pluginsBuiltinOnly }); } catch (e2) { log.warn('asr', '插件模式重新配置失败: ' + (e2 && e2.message || e2)); }
    }
    return out;
  });
  // V08-03b：说话人分离开关（默认关）——开启时顺手探测本机 FunASR 是否可用（probe 结果随返回带给 UI 提示，不阻断保存）
  ipcMain.handle('settings:setDiarize', async (e, { on } = {}) => {
    const r = settings.set({ diarizeOn: !!on });
    const out = settingsSaveResult(r, { diarizeOn: r.diarizeOn });
    if (out.ok && r.diarizeOn) {
      try { out.probe = await diarize.probe({ pythonCmd: asrEnginesMod.pythonCommand(), fresh: true }); } catch (e) { out.probe = { ok: false, reason: String((e && e.message) || e) }; }
    }
    return out;
  });
  // V08-03b：字幕工作台手动触发说话人分离（需 diarizeOn 开启 + 本机已装 funasr；失败返回原因不抛）
  ipcMain.handle('sub:diarize', async (e, { filePath } = {}) => {
    const resolved = insideOutDir(filePath);
    if (!resolved) return { ok: false, reason: '只允许处理下载目录内的音视频文件' };
    if (!fs.existsSync(resolved)) return { ok: false, reason: '文件不存在' };
    if (!/\.(mp4|mkv|webm|mov|avi|flv|m4a|mp3|wav)$/i.test(resolved)) return { ok: false, reason: '说话人分离只支持音视频文件（字幕请到对应视频上分离）' };
    try { return await enqueueDiarize(resolved); } catch (err) { return { ok: false, reason: String((err && err.message) || err).slice(0, 300) }; }
  });
  // V07-08 风控 IPC（+2 通道）：risk:state 摘要 / risk:resume 手动恢复停手
  ipcMain.handle('risk:state', () => {
    try { return { ok: true, state: riskMod.summary() }; } catch (e) { return { ok: false, reason: e.message }; }
  });
  ipcMain.handle('risk:resume', () => {
    try { riskMod.resume(); log.info('risk', '用户手动恢复：验证码停手已清除'); return { ok: true }; }
    catch (e) { return { ok: false, reason: e.message }; }
  });
  // V07-09 应用回收站 IPC（+4 通道）：列表 / 恢复 / 彻底删 / 到期清理；V08-E1 +1：不再下载标记
  ipcMain.handle('recycle:list', () => { try { return recycleMod.list(); } catch (e) { return { ok: false, reason: e.message }; } });
  ipcMain.handle('recycle:restore', async (e, { id } = {}) => {
    try {
      const r = await recycleMod.restore(String(id || ''));
      // V08-E1：恢复即撤销删除记忆（用户把内容找回来了，订阅再发现时应照常可下）
      if (r && r.ok && Array.isArray(r.urls) && r.urls.length) { try { delmemoMod.forget(r.urls); } catch (e2) {} }
      return r;
    } catch (err) { return { ok: false, reason: err.message }; }
  });
  ipcMain.handle('recycle:removeForever', async (e, { id } = {}) => { try { return await recycleMod.removeForever(String(id || '')); } catch (err) { return { ok: false, reason: err.message }; } });
  ipcMain.handle('recycle:purgeExpired', async () => { try { return await recycleMod.purgeExpired(); } catch (err) { return { ok: false, reason: err.message }; } });
  ipcMain.handle('recycle:setNoRedownload', (e, { id, on } = {}) => {
    try {
      const r = recycleMod.setNoRedownload(String(id || ''), !!on);
      if (r && r.ok && Array.isArray(r.urls) && r.urls.length) {
        if (r.noRedownload) delmemoMod.remember(r.urls, { path: r.origPath });
        else delmemoMod.forget(r.urls);
      }
      return r;
    } catch (err) { return { ok: false, reason: err.message }; }
  });
  // V07-10c 一键脱敏诊断包：落 userData/diagnostics/，返回路径（不自动外发）
  ipcMain.handle('diag:export', async () => {
    try {
      const dir = path.join(userData, 'diagnostics');
      fs.mkdirSync(dir, { recursive: true });
      const p = (d) => String(d).replace(/[:T]/g, m => m === ':' ? '' : '-').slice(0, 19);
      const file = path.join(dir, 'keepsake-diag-' + p(new Date().toISOString()) + '.json');
      const snap = await buildDiagSnapshot();
      require('./lib/jsonfile').atomicWrite(file, snap.json);
      log.info('diag', '诊断包已导出（已脱敏）: ' + file);
      return { ok: true, path: file, bytes: Buffer.byteLength(snap.json) };
    } catch (e) { return { ok: false, reason: String(e && e.message || e) }; }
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
    // V08-01 遗留：自定义模型下载目录同样放行（打开模型目录/定位证据等）
    const mhit = insideDir(p, asrModelsDirNow());
    if (mhit) return mhit;
    // V09-07：知识库目录（笔记产物所在处）放行——「打开笔记」「打开知识库文件夹」
    // 此前被白名单误拦（提示「只允许打开下载目录或引擎/模型目录内的路径」）。
    // kbOutDir 可自定义（直连 Obsidian 仓库），故按实际生效目录放行，不写死 userData 路径。
    const khit = insideDir(p, kbDir());
    if (khit) return khit;
    return null;
  }
  // ===== #37 媒体库一键成册：散图目录 → 平级 <目录名>.cbz（与任务自动联动共用 lib/cbz 打包核心）=====
  // 必须走 insideAllowedDir 校验：只允许操作下载目录（及引擎/模型目录）内的路径，防任意路径注入
  ipcMain.handle('library:makeCbz', async (e, { p } = {}) => {
    try {
      const resolved = insideAllowedDir(p);
      if (!resolved) return { ok: false, reason: '只允许对下载目录或知识库目录内的路径成册' };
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
      }, { forbidDirs: [settings.get().outDir, path.join(app.getPath('userData'), 'engines'), path.join(app.getPath('userData'), 'asr-models'), asrModelsDirNow()] });   // P3：应用根目录不成册；模型目录（含自定义位置）不成册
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

  appMod.registerIpc(ipcMain);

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
        // V07-08 风控闸：验证码停手 > 夜间静默 > 小时上限 > 站点冷却（只拦检查，不拦下载）。
        // 手动单查（点 ⟳）绕夜间静默，但停手/上限/站点冷却照拦——账号风险面前手动也不能硬撞。
        // 夜间窗口/小时上限每轮从 settings 读活值（rkNightFrom/rkNightTo/rkHourCap，缺省 23:00–07:00 / 不限）。
        {
          const _rkS = settings.get();
          riskMod.applySettingsCfg(_rkS);   // 夜间窗口/小时上限每轮刷活值（与 settings:setRiskCfg 同源，防口径漂移）
          const _rk = riskMod.gate(real.url, new Date(), { bypassNight: !!onlyId });
          if (!_rk.allowed) { results.push({ id: sub.id, name: sub.name, ok: false, reason: _rk.reason }); continue; }
          try { riskMod.hourTick(new Date()); } catch (e2) {}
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
            if (!wereadMod.toastState.expiredToasted) {
              notifyTray('公众号追更 · 需要重新登录', sub.name + ' 的检查已跳过，请到订阅页重新扫码登录');
              wereadMod.toastState.expiredToasted = true;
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
          let delmemoSkipped = 0, mediaSkipped = 0;   // V08-E1/E2：删除记忆拦截数 / 媒体类型过滤拦截数（进 r 显形，不安静吞）
          queue.beginBatch();   // S-queue 批量入队：批内 add 查重走索引 O(1)/不 tick/push，结束统一一次（百条回溯不再 O(n²) 卡主进程）
          let r;   // S-queue P0 修复：r 在 try 内赋值，但 finally 收批之后的回溯判定/results.push/通知还要读它——const 锁死在 try 块作用域，出块即 ReferenceError: r is not defined，0.5.6 每轮订阅检查必炸（2026-12-17 用户实测抓到）
          try {
            r = await subs.checkSub(real, (s, it) => {
              if (!subStillActive(real.id)) return false;   // P2：拉清单期间暂停/删除 → 全批不入队（false=不记 known，恢复后下轮补查）
              if (it.type === 'text') return 'skip';   // 纯文字动态无媒体，只记录不入队
              // R4 观察档：发现新增不入队（返回 false 不记 known，下轮仍算 fresh；用户「批准执行」后自然入队）
              if (real.observe) return false;   // P3 计数只在 subs.checkSub 一处（recordObserveFresh），此处逐条再加会双计
              // V08-E1 删除记忆：用户选「不再下载」的内容链接命中即跳过（记 known，下轮不再反复冒出来）
              const _itemUrl = subs.itemUrl(real, it);
              if (_itemUrl && delmemoMod.isBlocked(_itemUrl)) { delmemoSkipped++; return 'skip'; }
              // V08-E2 订阅级媒体类型过滤（视频/图片/文本）：feed 条目按实际分流引擎归类，与入队引擎同源
              if (!subs.mediaAllowed(real, it, it.type === 'feed' && _itemUrl ? engineForFeedItem(_itemUrl) : null)) { mediaSkipped++; return 'skip'; }
              if (!kwMatch(real, it.text || it.title)) return 'skip';   // 关键词不匹配：记 known 但不入队（text||title：探针字段错位兜底，第三批④）
              if (it.type === 'gdl') { gdlSeqs.push({ seq: it.seq, id: it.id }); return 'pending'; }   // 合并段真入队后才计数（duplicate 不谎报）
              // RSS feed 条目：按链接分流引擎（文章/视频/图站各自走对），不硬塞 article
              if (it.type === 'feed') {
                const url2 = subs.itemUrl(s, it);
                if (!url2) return 'skip';   // 无链接条目记 known 跳过（P2：返回 undefined 不记 known，每轮重复报新）
                // V09-04 播客：条目自带音频 enclosure（audioUrl）时直接下音频（direct 引擎），
                // 不去抓页面（播客页面往往只是播放器壳，抓页面拿不到音频）。
                // 非播客 feed 行为完全不变。
                if (it.podcast && it.audioUrl) {
                  const audioOk = netguard.normalizeMediaUrl(it.audioUrl);
                  if (!audioOk) return 'skip';   // 音频直链不合法（http 公网/内网等）：记 known 跳过，不硬下
                  // 落盘文件名的稳定标识：episode id 短且安全时直接用，否则取哈希。
                  // 不能用任务 id（每次入队都变）——同一期重下会落成另一个文件名、旧文件变孤儿，
                  // 「只保留最新 N 期」按期分组也会被拆散。
                  const epKey = (() => {
                    const raw = String(it.id || '').trim();
                    if (raw && raw.length <= 40 && /^[A-Za-z0-9._-]+$/.test(raw)) return raw;
                    try { return require('crypto').createHash('sha1').update(raw || String(audioOk)).digest('hex').slice(0, 10); }
                    catch (e) { return String(raw || 'ep').slice(0, 10).replace(/[^A-Za-z0-9._-]/g, '') || 'ep'; }
                  })();
                  const tPod = queue.add(audioOk, {
                    engine: 'direct',
                    title: `[播客] ${s.name} · ${(it.text || '新一期').slice(0, 40)}`,
                    uploader: s.name || null,
                    _subId: s.id, _knownIds: [it.id],
                    _podcast: true,   // V09-04：播客标记（下载完成后触发「只保留最新 N 期」清理）
                    _transcribe: !!real.autoTranscribe, _subs: !!real.autoSubs || !!settings.get().autoSubtitle,
                    _directPayload: { site: 'podcast', kind: 'audio', directUrl: audioOk, title: it.text || '', uploader: s.name || null, vid: epKey },
                    _pageUrl: it.url || null,
                  });
                  if (tPod && tPod.duplicate) return false;   // 同音频已在队列：不记 known，下轮重查防吞
                  return true;
                }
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
            // V08-E1/E2：拦截计数挂进 r（UI/日志显形；入队数 enqueued 口径不变，不把被拦的算成已入库）
            if (r && (delmemoSkipped || mediaSkipped)) {
              if (delmemoSkipped) r.deletedSkipped = delmemoSkipped;
              if (mediaSkipped) r.mediaSkipped = mediaSkipped;
              log.info('subs', `检查 ${real.name}: 删除记忆拦截 ${delmemoSkipped} 条，媒体类型过滤 ${mediaSkipped} 条`);
            }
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
              backfillMod.runBackfill(real, { auto: true }).then(r2 => {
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
              }).catch(() => {});   // 失败退避在 backfillMod.runBackfill 内记录（夜审计①）
            }
          }
          // 夜审计②：断档补回溯（锚点限定，只补中间篇不拉全历史）。
          // 观察档不自动补（等用户批准）；退避未到期不重打；浅窗 kind 只显形。
          if (real.gapPending && subs.GAP_BACKFILL_KINDS.has(real.kind) && !real.observe
              && subStillActive(real.id) && !(real.gapNextAt && real.gapNextAt > Date.now())) {
            backfillMod.runGapBackfill(real).catch(() => {});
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
            if (!queueMod.toastState.xhs) {
              notifyTray('小红书订阅 · 需要重新登录', sub.name + ' 的检查已跳过，请打开小红书受控浏览器重新扫码登录');
              queueMod.toastState.xhs = true;
            }
            results.push({ id: sub.id, name: sub.name, ok: false, reason: '小红书未登录/已过期，请打开受控浏览器扫码' });
            continue;
          }
          // 快手登录态失效（fetchProfile 抛 e.ksExpired）——同 xhsExpired 语义：不计 failStreak、不自动暂停
          if (e && e.ksExpired) {
            if (!queueMod.toastState.ks) {
              notifyTray('快手订阅 · 需要重新登录', sub.name + ' 的检查已跳过，请打开快手受控浏览器重新登录');
              queueMod.toastState.ks = true;
            }
            results.push({ id: sub.id, name: sub.name, ok: false, reason: '快手未登录/已过期，请打开受控浏览器登录' });
            continue;
          }
          // 知乎游客态被拦（fetchProfile 抛 e.zhihuExpired）——同 ksExpired 语义：不计 failStreak、不自动暂停
          if (e && e.zhihuExpired) {
            if (!queueMod.toastState.zhihu) {
              notifyTray('知乎订阅 · 需要登录', sub.name + ' 的检查已跳过，请打开知乎受控浏览器登录知乎');
              queueMod.toastState.zhihu = true;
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
            if (!wereadMod.toastState.expiredToasted) {
              notifyTray('公众号追更 · 登录已过期', sub.name + ' 请到订阅页重新扫码登录');
              wereadMod.toastState.expiredToasted = true;
            }
            results.push({ id: sub.id, name: sub.name, ok: false, reason: '登录已过期，请重新扫码' });
            continue;
          }
          real.failStreak = (real.failStreak || 0) + 1;
          // P3 失败类型双计：reportCheckFailure 内部已 recordFailType 记账，旧实现紧接着
          // 再 recordFailType 一次，非 auth 失败每轮记 2 次、分布虚高。只调一处：
          // auth/other 在 reportCheckFailure 内只记账不喂熔断，rateLimit/forbidden 记账+熔断。
          try { strategy.reportCheckFailure(real.url, /rate|limit|429|频/i.test(String(e.message)) ? 'rateLimit' : /403|forbidden/i.test(String(e.message)) ? 'forbidden' : /cookie|登录|auth|expired/i.test(String(e.message)) ? 'auth' : 'other'); } catch(e2) {}
          // V07-08：撞风控信号 → 风控层记账（与 strategy 并行——策略层管瞬态熔断，风控层管账号风险阶梯）
          const _rkKind = riskMod.classifyError(e.message);   // 分类与单测同源（riskguard.classifyError）
          if (_rkKind) {
            try { riskMod.noteRiskEvent(real.url, _rkKind, new Date()); } catch (e3) {}
            if (_rkKind === 'captcha') {
              notifyTray('验证码停手 · ' + sub.name, '检测到人机验证，全站订阅检查已暂停（阶梯冷却）。人工通过验证后可在设置恢复。');
              pushEvent('riskStop', '验证码停手 ⚠', '订阅检查「' + sub.name + '」检测到人机验证（captcha），已全站暂停检查（30min→2h→8h→24h 阶梯）。请人工通过验证后恢复。');
            }
          }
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
  subsMod.registerIpc(ipcMain);
  // ===== M-A5 公众号追更（weread:*）：受总开关 settings.wereadEnabled 守卫 =====
  // 对外措辞只说「公众号追更」，不点名内部路线（只做不说红线）
  function _wereadGate() {
    return settings.get().wereadEnabled === false
      ? { ok: false, reason: '公众号追更功能已关闭（设置页可开启）' } : null;
  }
  wereadMod.registerIpc(ipcMain);
  backfillMod.registerIpc(ipcMain);
  ipcMain.handle('subs:backfill', async (e, { id }) => {
    const real = subs.get(id);
    if (!real) return { ok: false, reason: '订阅不存在' };
    // 夜审计①⑥：手动回溯=用户明确重试，清失败退避/停自动标记重新计数
    delete real.backfillFailStreak; delete real.backfillNextAt; delete real.backfillFailedAt; delete real.backfillWindowCapped;
    subs.save();
    const r = await backfillMod.runBackfill(real);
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
  asrMod.registerIpc(ipcMain);
  subworkMod.registerIpc(ipcMain);   // V08-02 字幕工作台
  readerMod.registerIpc(ipcMain);   // V08-05 阅读器（大纲/高亮批注/Side 问答/截图/导出）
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
  try { procreg.killAllRegistered(); } catch (e) {}   // P0 修复：killEngineSubprocesses 定义在 whenReady 闭包内，before-quit 作用域引用不到（旧调用被 try-catch 静默吞掉，引擎子进程退出不清理）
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
