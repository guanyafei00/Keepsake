// 下载队列：并发控制 + 自适应风控（档位退避/站点熔断）+ 事件推送
const { spawn } = require('child_process');
const path = require('path');
const { AsyncLocalStorage } = require('node:async_hooks');

// 平台化引擎文件名：win 加 .exe，mac/linux 裸名
function exe(n) { return process.platform === 'win32' ? n + '.exe' : n; }
const fs = require('fs');
const strategy = require('./strategy');
const article = require('./article');   // 文章引擎：进程内执行（同 direct 先例，不 spawn 子进程）
const { cookieBrowserWarning } = require('./browsercookies');   // 浏览器登录态预警（Windows 文件锁根因见该文件头注释）
const { TolerantDecoder } = require('./dec');   // #46⑤ 引擎输出 UTF-8 优先、GBK 回退容错解码
const { normalize: urlNorm } = require('./urlnorm');   // 忽略名单用保守归一化口径（与订阅去重同源）
const { atomicWrite, readJson } = require('./jsonfile');
const { ytDlpProxyArgs, gdlProxyArgs } = require('./proxyargs');   // 带凭据代理不进 argv（P3）
const procreg = require('./procregistry');   // 退出只杀登记 PID（P2）
const { createResolver } = require('./engine_paths');   // P1-10 统一 pick 优先级（engines 优先、随包回退）
const netguard = require('./netguard');   // 复审 P1：直链下载每跳 SSRF 闸（协议/host/DNS/钉 IP）
const guestFallback = require('./guest_fallback');   // 游客回落分类器+按站 hasAuth（与 subs 共用口径）
const storage = require('./storage');   // V07-02 W3 存储治理：配额判定（409 语义 held）
const failkind = require('./failkind');   // V07-10b 失败分类同源库（riskguard.classifyError 同源）
const _resolver = createResolver();

let BIN = path.join(__dirname, '..', 'resources', 'bin');
let ENGINES = null;   // 可写引擎目录（userData/engines）：自更新落这里；spawn 时优先取新版
let COOKIE = path.join(__dirname, '..', 'resources', 'cookies.txt');
let OUTDIR = null;
let USERDATA_DIR = null;   // 3.5 磁盘双卷：userData 卷与 outDir 卷分别检查
let PROXY = null;
let MIN_FREE_MB = 1000;   // #70①：目标盘剩余空间低于此值任务挂起（0=关闭检测）
let QUOTA_MB = 0;         // V07-02 W3：下载目录配额 MB（0=不限）；超限任务 held（409 语义：保留任务可恢复）
let _usedBytesFn = null;  // outDir 已用字节回调（ipc/main 提供 storage.usageStat 结果，60s 缓存）；null=跳过检测
let MAX_CONCURRENT = 2;   // 同时下载任务数（设置页可调 1-5，热更新即时生效）
let RATE_LIMIT = 0;       // 下载限速字节/秒（0=不限；yt-dlp --limit-rate + 直连引擎节流；gallery-dl 图文站不适用）
let GDL_CFG = null;   // gallery-dl 配置：stdout/stderr 强制 UTF-8（韩/日/emoji 否则被内部替换成 '???')
let PIXIV_CFG = null;   // gdl-pixiv.json：Pixiv OAuth refresh-token 配置（授权后存在，spawn 时才查 → 即时生效）
let COOKIE_BROWSER = '';   // 浏览器登录态来源（''=用 cookies.txt 文件；chrome/edge/firefox/brave=引擎 --cookies-from-browser 直读）
let BILI_LINE = '';   // B站 CDN/线路手动选线（''=自动；baidu/tencent/aliyun/wscloud/huawei=国内 CDN 线路枚举，经 --extractor-args "bilibili:cdn=<值>" 透传）
let AUTO_CBZ = false;   // gallery-dl/direct 图组任务完成后自动把图片目录打包 CBZ（#37）
let MEDIA_LIB = false;  // 媒体库兼容模式（批次⑥）：开→yt-dlp 额外落 info-json + 完成后写 nfo/poster/fanart；默认关零污染
let DANMAKU = true;     // B站弹幕转 ASS（批次⑦）：默认开——弹幕删帖后不可补采；关则不拉不写
const cbz = require('./cbz');   // #37 CBZ 打包核心：目录选取/阈值/ComicInfo/bsdtar 全在 lib/cbz.js（与媒体库手动成册共用）
const medialib = require('./medialib');   // 批次⑥ nfo/poster/fanart sidecar
const danmaku = require('./danmaku');     // 批次⑦ B站弹幕拉取+ASS 布局

// ===== 忽略名单（借鉴 Tube Archivist 队列 Ignore，clean-room）=====
// 用户对某条任务点「忽略」= 从队列移除语义 + URL 进黑名单：订阅追新再扫到同链永不重推。
// 名单持久化在 userData/ignored-urls.json（与 tasks.json 同目录）；「解除」即从名单移除，恢复可入队。
let IGNORE_PATH = null;
let _ignoreUrls = new Map();   // normUrl -> { url, title, at }
function loadIgnore() {
  if (!IGNORE_PATH) return;
  const arr = readJson(IGNORE_PATH, [], Array.isArray);
  _ignoreUrls = new Map();
  for (const it of arr) {
    if (it && typeof it.url === 'string' && it.url) _ignoreUrls.set(urlNorm(it.url), { url: it.url, title: it.title || null, at: it.at || 0 });
  }
}
function saveIgnore() {
  if (!IGNORE_PATH) return;
  try { atomicWrite(IGNORE_PATH, JSON.stringify([..._ignoreUrls.values()])); } catch (e) { console.warn('[queue] ignore save fail:', e.message); }
}
function isIgnored(url) { return _ignoreUrls.has(urlNorm(url)); }
// P1（2026-12-12 审查）：容器型任务的 URL 是订阅主页/合集页而非条目页——
// gdl/X 订阅增量与回溯（_range 段）、分P挑选（_playlistItems）、gdl 回溯
// 全量（_subId 且无条目级 _knownIds）都属此类。忽略它们只能忽略本批，
// 绝不能把主页 URL 写进黑名单，否则后续所有 range 任务被拦截、条目永不
// 记 known、整个订阅毒化。条目级任务（单帖 URL）维持原黑名单语义。
function isContainerTask(t) {
  if (!t || typeof t !== 'object') return false;
  if (t._range || t._playlistItems) return true;
  const knownIds = Array.isArray(t._knownIds) ? t._knownIds : [];
  return t.engine === 'gallery-dl' && !!t._subId && !knownIds.length;
}

// ===== B 级错误码映射（2026-11-29）：主进程分类一次给码，前端 ERR_UI 表只管渲染 =====
// 码表改动两端要同步：码在此生成，title/hint/下一步按钮在 index.html ERR_UI。
// 没匹配上返回 null，前端回落 translateError 原文案（老任务快照无 errCode 同样回落）。
function errCodeOf(msg) {
  const s = String(msg || '');
  if (/抖音要求登录|抖音需登录/.test(s)) return 'DY_LOGIN';
  if (/抖音风控连续拦截/.test(s)) return 'DY_BLOCKED';
  if (/抖音页面连续.*未给出视频信息|站点可能弹了验证/.test(s)) return 'DY_CAPTCHA';
  if (/private|members-only|付费|登录.*观看/i.test(s)) return 'PRIVATE';   // 须在 GONE 前：Private video=要登录不是已删
  if (/已被发布者删除|已删除|removed by the uploader|视频不存在|作品不可见/i.test(s)) return 'GONE';
  if (/\b412\b|-352|请求过于频繁|Precondition|\b429\b|Too Many Requests|rate.?limit/i.test(s)) return 'RATE';
  if (/\b403\b/.test(s)) return 'DENIED';
  if (/timeout|timed out|ETIMEDOUT|ECONNRESET|ECONNREFUSED|ENOTFOUND|网络|unable to download/i.test(s)) return 'NET';   // yt-dlp 的 unable to download video data 多是网络/超时
  if (/\b404\b|not found|Unsupported URL/i.test(s)) return 'NOTFOUND';
  if (/HTTP Error 5\d\d/i.test(s)) return 'SERVER';
  return null;
}

function configure({ binDir, cookiePath, outDir, userDataDir, proxy, minFreeMB, storageQuotaMB, usedBytesFn, enginesDir, watchdogTotalMin, watchdogStallMin, maxConcurrent, rateLimitMB, dyingStepMs, dyingMaxMs }) {
  if (binDir) BIN = binDir;
  _resolver.configure({ bundledDir: BIN, enginesDir: enginesDir || ENGINES });
  if (cookiePath) COOKIE = cookiePath;
  if (outDir) { OUTDIR = outDir; pruneCovers(OUTDIR); }
  if (userDataDir) USERDATA_DIR = userDataDir;
  if (proxy !== undefined) PROXY = proxy || null;   // 空串清除
  if (minFreeMB !== undefined) MIN_FREE_MB = Math.max(0, Number(minFreeMB) || 0);
  if (storageQuotaMB !== undefined) QUOTA_MB = Math.max(0, Math.floor(Number(storageQuotaMB) || 0));
  if (usedBytesFn !== undefined) _usedBytesFn = typeof usedBytesFn === 'function' ? usedBytesFn : null;
  if (enginesDir) ENGINES = enginesDir;
  _resolver.configure({ bundledDir: BIN, enginesDir: ENGINES });
  if (watchdogTotalMin !== undefined) WATCHDOG_TOTAL_MIN = Math.max(0, Number(watchdogTotalMin) || 0);   // 0=关闭
  if (watchdogStallMin !== undefined) WATCHDOG_STALL_MIN = Math.max(0, Number(watchdogStallMin) || 0);   // 0=关闭
  // 并发热更新：调小立即生效（tick 读模块级值）；调大需外层触发 tick 补位
  if (maxConcurrent !== undefined) MAX_CONCURRENT = Math.min(5, Math.max(1, Math.floor(Number(maxConcurrent) || 2)));
  if (rateLimitMB !== undefined) RATE_LIMIT = Math.min(100, Math.max(0, Math.floor(Number(rateLimitMB) || 0))) * 1024 * 1024;
  if (dyingStepMs !== undefined && Number(dyingStepMs) > 0) DYING_FALLBACK_STEP_MS = Number(dyingStepMs);   // 🔴#1 测试注入用
  if (dyingMaxMs !== undefined && Number(dyingMaxMs) > 0) DYING_FALLBACK_MAX_MS = Number(dyingMaxMs);
  try {
    GDL_CFG = path.join(path.dirname(COOKIE), 'gdl-utf8.json');
    fs.writeFileSync(GDL_CFG, JSON.stringify({ output: {
      stdout: { encoding: 'utf-8', errors: 'replace' },
      stderr: { encoding: 'utf-8', errors: 'replace' },
    } }));
  } catch (e) { GDL_CFG = null; console.warn('[queue] gdl config write fail:', e.message); }
  PIXIV_CFG = path.join(path.dirname(COOKIE), 'gdl-pixiv.json');
  IGNORE_PATH = path.join(path.dirname(COOKIE), 'ignored-urls.json');
  loadIgnore();
}

// 运行时可调项（设置页热更；与 configure 分开避免整包重读）
function setCookieBrowser(b) { COOKIE_BROWSER = ['', 'chrome', 'edge', 'firefox', 'brave'].includes(b) ? b : ''; }
// B站 线路/CDN 手动选线（#15）：热更新；选中非自动时透传进 bilibili 下载的 yt-dlp 参数
function setBiliLine(l) { BILI_LINE = ['', 'baidu', 'tencent', 'aliyun', 'wscloud', 'huawei'].includes(l) ? l : ''; }
function setAutoCbz(on) { AUTO_CBZ = !!on; }
function setMediaLibMode(on) { MEDIA_LIB = !!on; }
function setDanmaku(on) { DANMAKU = !!on; }

// cookie 来源参数：浏览器直读优先（免导出），回落 cookies.txt。两引擎同款参数（各自原生支持）
function cookieArgs() {
  if (COOKIE_BROWSER) return ['--cookies-from-browser', COOKIE_BROWSER];
  if (fs.existsSync(COOKIE)) return ['--cookies', COOKIE];
  return [];
}

// 浏览器登录态预警去重：run() 每个任务都会跑，同一条警告 10 分钟内只放行一次，
// 否则队列连跑 N 个任务就 toast 刷屏 N 次（用户反馈过 toast 骚扰）
let _lastWarn = { msg: '', t: 0 };
function warnOnce(msg) {
  const now = Date.now();
  if (msg === _lastWarn.msg && now - _lastWarn.t < 10 * 60 * 1000) return false;
  _lastWarn = { msg, t: now };
  return true;
}

// 浏览器登录态读取失败的错误翻译：引擎原始报错是英文技术细节（yt-dlp 的
// "Could not copy Chrome cookie database" / "Permission denied ... Cookies"）用户看不懂，
// 替换成人话并附带原文（方便排查）。判定收敛避免误翻：Permission denied 与 Cookies 必须
// 同一行且 Cookies 带词边界（\b）——真实报错是 Cookie 数据库路径（...\Network\Cookies），
// 而「Permission denied: D:/Downloads/MyCookies Backup/file.jpg」这类普通文件权限错误里
// MyCookies 不构成词边界（y 与 C 都是字母），不会被误翻成浏览器锁文案
function translateCookieError(text) {
  const s = String(text || '');
  const locked = /Could not copy Chrome cookie database/i.test(s)
    || /Permission denied[^\n]*\bCookies\b/i.test(s);
  if (!locked) return null;
  return '无法读取浏览器登录态（浏览器正在运行，Windows 锁定了 Cookie 文件）——请完全退出该浏览器后重试，或改用手动导入的 cookies.txt｜原始报错：' + s.slice(0, 120);
}
// gallery-dl 启动参数前缀（所有 spawn 共用）；游客态不加载 Pixiv
// OAuth token 配置（同 subs.gdlBaseArgs 保号口径）
function gdlBaseArgs(guest) {
  // --config-ignore 隔离用户默认 gallery-dl 配置（可能带 cookies/凭据，
  // 游客态漏登录态）；显式 --config（UTF-8/Pixiv/代理）照常加载。
  const args = ['--config-ignore', ...(GDL_CFG ? ['--config', GDL_CFG] : [])];
  if (!guest && PIXIV_CFG && fs.existsSync(PIXIV_CFG)) args.push('--config', PIXIV_CFG);
  return args;
}

// 公开清单条目游客态下载（保号延伸到本体）：入队标记
// _guestDownload 的任务不带 cookies/token 下载；失败只对私密/年龄门/
// 会员/需登录/403 登录墙回落登录态重试一次（_guestFallbackUsed 置位
// 后带登录态）；限流 429/412/-352/captcha/blocked/网络/404/引擎缺失
// 不回落（与 subs 清单共用 guest_fallback 分类器）——游客已被限流时
// 立刻带登录态重打等于把账号送进风控面。duplicate 升级置的
// _forceAuthRetry 可放宽未知类错误，但风控硬拒绝类仍不回落。
function guestDownloadActive(it) { return !!(it && it._guestDownload && !it._guestFallbackUsed); }
function guestFallbackEligible(it, msg, hasAuth) {
  return guestDownloadActive(it) && !!hasAuth
    && guestFallback.guestFallbackAllowed(msg, { forceAuth: !!(it && it._forceAuthRetry) });
}
// hasAuth 按站点判：cookie 文件须含目标站域名；Pixiv OAuth 只算
// pixiv.net；浏览器直读无法预判站点视为有。无 url 时退化为任一登录态。
function hasAuthAvailable(url) {
  return guestFallback.hasAuthForUrl(url, {
    cookieBrowser: COOKIE_BROWSER, cookiePath: COOKIE, pixivCfgPath: PIXIV_CFG,
  });
}

// 引擎错误分类：识别风控/限流信号（词边界防误判：避免匹配到文件大小「412MB」之类）
function isRateLimitError(text) {
  return /\b(412|429)\b|-352|rate.?limit|Too Many Requests|Waiting for \d+ (minutes|seconds)|Precondition Failed|请求过于频繁/i.test(text || '');
}
// P2：只有风控类失败喂熔断。删帖/404/私密/付费/格式不支持是内容问题，
// 喂熔断会把整站打进冷却、连坐正常任务。403/captcha/验证/风控/限流才算风控信号。
function isRiskError(text) {
  const t = String(text || '');
  if (/\b404\b|not found|deleted|removed|private|unavailable|gone|已删除|不存在|私密|下架|付费|unsupported|no video formats|无法解析|未取得媒体直链/i.test(t) && !isRateLimitError(t)) return false;
  return isRateLimitError(t) || /\b403\b|forbidden|captcha|风控|验证|拦截|blocked|too many|频控|账号异常|登录.*失效|cookie.*(失效|过期)|sign in|login required/i.test(t);
}
// 同大小文件内容比对（sha256 分块读，防大文件整读进内存）；读失败按不同处理（走后缀保留）
function sameFileHash(a, b) {
  try {
    const crypto = require('crypto');
    const hashOf = f => {
      const h = crypto.createHash('sha256');
      const fd = fs.openSync(f, 'r');
      try { const buf = Buffer.alloc(1024 * 1024); let n; while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n)); }
      finally { fs.closeSync(fd); }
      return h.digest('hex');
    };
    return hashOf(a) === hashOf(b);
  } catch (e) { return false; }
}
// 失败统一处置：风控才 reportFailure 喂熔断；非风控直接 error（不 held）
function feedBreaker(url, msg) {
  if (!isRiskError(msg)) return { fed: false, level: strategy.forUrl(url).level, breakered: strategy.isBreakered(url) };
  const st = strategy.reportFailure(url, isRateLimitError(msg));
  return { fed: true, level: st.level, breakered: strategy.isBreakered(url) };
}

// Windows 下引擎会再 spawn 子进程（yt-dlp→ffmpeg 合并）；只 kill 父进程会留孤儿
// 继续写同一文件。taskkill /T 连整棵进程树一起杀，失败回落 SIGKILL
function killTree(child) {
  if (!child) return;
  try { if (child.exitCode !== null) return; } catch (e) {}
  if (child.pid && procreg.killTreePid(child.pid)) return;
  try { child.kill('SIGKILL'); } catch (e) {}
}

// #70① 磁盘空间检测：下载目录所在盘剩余 < MIN_FREE_MB 视为不足。
let WATCHDOG_TOTAL_MIN = 240;   // 下载总时长上限（分钟）：超时杀进程标 error，任务可重试；0=关闭（外部
let WATCHDOG_STALL_MIN = 15;    // 连续无输出判定（分钟）：引擎网络挂死防永久占用队列；0=关闭
const WATCHDOG_MAX_RETRIES = 2;   // 看门狗触发后自动重试上限：真挂死最多重试 2 次，仍失败才最终标 error（不误杀正常长任务）
// 🔴#1 _dying 兜底参数（configure 可调，测试用短步长）：步长=单次重臂等待，上限=硬释放墙钟
let DYING_FALLBACK_STEP_MS = 60 * 1000;
let DYING_FALLBACK_MAX_MS = 10 * 60 * 1000;

// 引擎解析（P1-10 统一口径，见 lib/engine_paths）：userData/engines 优先，随包回退
function pick(name) { return _resolver.pick(name); }

// statfs 在部分环境不可用时返回 null（= 跳过检测，绝不能因检测失败阻断下载）
function freeMBFor(dir) {
  if (!dir || !MIN_FREE_MB) return null;
  try {
    if (typeof fs.statfsSync !== 'function') return null;
    const st = fs.statfsSync(dir);
    return Math.floor(st.bavail * st.bsize / (1024 * 1024));
  } catch (e) { return null; }
}
function freeMB() { return freeMBFor(OUTDIR); }
// 3.5 双卷状态：检测失败 freeMB=null + error 显形（不阻断下载，但调用方可提示）
function diskStatus() {
  return [['outDir', OUTDIR], ['userData', USERDATA_DIR]].map(([label, dir]) => {
    if (!dir) return { label, dir: null, freeMB: null, low: false, error: '未配置' };
    let mb = null, error = null;
    try {
      if (typeof fs.statfsSync !== 'function') error = 'statfs 不可用';
      else { const st = fs.statfsSync(dir); mb = Math.floor(st.bavail * st.bsize / (1024 * 1024)); }
    } catch (e) { error = e.message; }
    return { label, dir, freeMB: mb, low: mb !== null && MIN_FREE_MB > 0 && mb < MIN_FREE_MB, error };
  });
}
function diskLow() { return diskStatus().some(v => v.low); }
// V07-02 W3 配额检测：与 diskLow 同口径——检测失败/未配置一律放行（绝不因检测失败阻断下载）
function quotaStateNow() {
  if (!QUOTA_MB) return { quotaMB: 0, over: false };
  let used = null;
  try { used = _usedBytesFn ? _usedBytesFn() : null; } catch (e) { used = null; }
  return storage.quotaState({ usedBytes: used, quotaMB: QUOTA_MB });
}
function quotaFull() { return quotaStateNow().over; }
const QUOTA_HELD_MSG = '存储配额已满（409 语义：任务保留，清理下载目录或调大配额后自动继续）';
// V07-03 掉盘保护：下载目录不可达（移动硬盘拔出/盘符变更/目录被删）→ 全局 hold。
// 口径与 diskLow/quotaFull 的「检测失败放行」铁律区分：只有 statfs 明确报
// ENOENT/EIO/ENXIO（目录不存在或设备层不可读 = 确凿的掉盘特征）才判 down；
// EBUSY/EACCES 等不确定状况仍放行，绝不因检测失败阻断下载。下载挂起不丢任务
// （409 同语义），盘恢复后 wakeHeld 自动回队并触发恢复重扫（onOutDirRestore）。
function outDirDown() {
  if (!OUTDIR) return false;
  try { fs.statfsSync(OUTDIR); return false; }
  catch (e) { return !!(e && (e.code === 'ENOENT' || e.code === 'EIO' || e.code === 'ENXIO')); }
}
const OUTDIR_DOWN_MSG = '下载目录不可用（可能已拔出或盘符变更），已暂停——重新接入后自动继续，任务不丢失';
// 1.3 统一终态集合：partial 是终态（可重试补齐/清理/淘汰/忽略），不得再各处手写漏项
const TERMINAL_STATUSES = ['done', 'partial', 'error', 'canceled', 'ignored', 'interrupted'];
const FINISHED_STATUSES = ['done', 'partial', 'error', 'canceled'];
const RETRYABLE_STATUSES = ['error', 'held', 'canceled', 'done', 'partial', 'interrupted', 'ignored'];
// P1（2026-12-12 夜审计①）：yt-dlp 临时分片名不是产出。DASH 双流下载时
// Destination 行先报 <标题>.f137.mp4 / .f140.m4a（合并前临时名，磁盘上
// 实际是 .f137.mp4.part），旧实现把临时名进 _files：中途失败被判
// partial（有产出）、单条任务「有产出即记账」写 known+doneIds，最终
// 文件不存在却永不自动补下。临时名一律不进产出记账：parseOutput 不收、
// knownIdsToMark/reconcileKnownIds 过滤存量 outputFiles 里的临时名、
// 失败判定只数真产出（无真产出判 error 可重试补下）。
// 形态：.f<format_id>.<ext>（可带 .part）、.part / .part-FragN、.ytdl。
function isTempOutputFile(p) {
  const base = String(p || '').replace(/\\/g, '/').split('/').pop() || '';
  return /\.f\d+\.[a-z0-9]+(\.part(-frag\d+)?)?$/i.test(base)
    || /\.part(-frag\d+|-[a-z0-9]+-[a-z0-9]+)?$/i.test(base)   // P3 夜审计：direct 每尝试独立 .part-<seq>-<rand> 同属临时名
    || /\.incomplete-\d+(\.meta)?$/i.test(base)   // 断点续传残件与记账 sidecar（2026-12-18）
    || /\.ytdl$/i.test(base);
}

// 断点续传（2026-12-18）：直链失败隔离出的 .incomplete-<ts> 残件即续传现场，
// sidecar .meta 记 {url,total}。仅同 URL 才续——直链重提取常换签名链，跨链
// 无法确认内容同一（「同大小≠同内容」原则不赌）；最新残件优先。
function pickResumeSeed(destPath, url) {
  try {
    const dir = path.dirname(destPath);
    const base = path.basename(destPath);
    const cands = fs.readdirSync(dir)
      .filter(n => n.startsWith(base + '.incomplete-') && n.endsWith('.meta'))
      .map(n => {
        const f = path.join(dir, n);
        try {
          const meta = JSON.parse(fs.readFileSync(f, 'utf8'));
          const part = f.slice(0, -5);   // 去掉 .meta 得残件路径
          const size = fs.statSync(part).size;
          if (meta && meta.url === url && Number.isFinite(meta.total) && meta.total > 0 && size > 0 && size < meta.total) {
            return { file: part, meta, size };
          }
        } catch (e) {}
        return null;
      })
      .filter(Boolean);
    cands.sort((a, b) => fs.statSync(b.file).mtimeMs - fs.statSync(a.file).mtimeMs);
    return cands[0] || null;
  } catch (e) { return null; }
}
function sweepResumeSeeds(destPath) {
  try {
    const dir = path.dirname(destPath); const base = path.basename(destPath);
    for (const n of fs.readdirSync(dir)) {
      if (n.startsWith(base + '.incomplete-')) { try { fs.unlinkSync(path.join(dir, n)); } catch (e) {} }
    }
  } catch (e) {}
}
function producedFiles(files) {
  return (Array.isArray(files) ? files : []).filter(f => f && !isTempOutputFile(f));
}
// 视频原封面随下载落地（2026-12-14 用户指令）：yt-dlp --write-thumbnail 把源站封面
// 写进下载目录下 .keepsake/covers/（隐藏目录，library 扫描跳过，不污染归档结构/
// 文件命名/清单计数）；不用 --embed-thumbnail（只嵌进 mp4、UI 无从引用且改文件本体）。
// 封面文件名 <extractor>-<id>.<ext>，与视频文件名尾部 [id] 对账后写 snap.cover；
// 拿不到原封面时 main 侧回退 ffmpeg 抽帧。封面文件不是产出：不进 _files/记账。
function coverArgs(outDir) {
  return ['--write-thumbnail', '-o', 'thumbnail:' + path.join(outDir, '.keepsake', 'covers', '%(extractor_key)s-%(id)s.%(ext)s')];
}
// 封面目录有界：只增不减会无限膨胀。保留最新 maxFiles 张（UI 缺图回退抽帧），
// configure 时修剪一次；纯函数可测。删除失败静默（占用中等下次）。
function pruneCovers(outDir, maxWorks = 6000) {
  try {
    const dir = path.join(outDir, '.keepsake', 'covers');
    const names = fs.readdirSync(dir).filter(n => isCoverFilePath(path.join(dir, n)));
    // 🔴#7 修复（queue-bugs 报告）：从「按文件数修剪」改为「按作品数修剪」。B 站长分P
    // 系列每个分P一张封面（文件名 _pN 结尾），按文件数 3000 修剪会让旧分P 封面被反复
    // 删又反复重建，用户看到「封面随机丢失」。作品键 = 去扩展名再去 _pN 后缀；
    // 无 _pN 后缀的封面每个文件自成一件作品（行为与旧实现一致）。保留最新 maxWorks 件
    // 作品的全部封面（UI 缺图回退抽帧）；configure 时修剪一次；删除失败静默（占用中等下次）。
    const workKey = n => n.replace(/\.[a-z0-9]+$/i, '').replace(/_p\d+$/i, '');
    const works = new Map();   // workKey → { m: 最新mtime, files: [路径] }
    for (const n of names) {
      const f = path.join(dir, n);
      let m = 0; try { m = fs.statSync(f).mtimeMs; } catch (e) {}
      const k = workKey(n);
      const w = works.get(k);
      if (w) { w.files.push({ f, m }); if (m > w.m) w.m = m; }
      else works.set(k, { m, files: [{ f, m }] });
    }
    if (works.size <= maxWorks) return 0;
    const ordered = [...works.values()].sort((a, b) => b.m - a.m);
    let removed = 0;
    for (const w of ordered.slice(maxWorks)) {
      for (const x of w.files) { try { fs.unlinkSync(x.f); removed++; } catch (e) {} }
    }
    return removed;
  } catch (e) { return 0; }
}
function isCoverFilePath(p) {
  return /[\\/]\.keepsake[\\/]covers[\\/][^\\/]+\.(jpe?g|png|webp|gif|bmp|avif)$/i.test(String(p || ''));
}
// 媒体库模式的 info JSON 落 .keepsake/info/（同 covers 的隐藏目录口径，不污染归档）：
// nfo 的简介/标签/发布时间只能从这里拿，任务侧只有标题/UP主。仅 MEDIA_LIB 开时拼参数。
function infoJsonArgs(outDir) {
  return ['--write-info-json', '-o', 'infojson:' + path.join(outDir, '.keepsake', 'info', '%(extractor_key)s-%(id)s.%(ext)s')];
}
function isInfoFilePath(p) {
  return /[\\/]\.keepsake[\\/]info[\\/][^\\/]+\.json$/i.test(String(p || ''));
}
// info 文件与封面同命名口径（<extractor>-<id>），按视频文件名尾部 [id] 对账
function matchInfoForFile(videoPath, infoFiles) {
  return matchCoverForFile(videoPath, infoFiles);
}
function matchCoverForFile(videoPath, coverFiles) {
  const m = /\[([^\[\]]+)\]\.[^.]+$/.exec(String(videoPath || '').replace(/\\/g, '/').split('/').pop() || '');
  if (!m) return null;
  // 分P 文件名 [BV.._p2]：封面/info 按裸 id 落地（<extractor>-<id>），
  // 先精确匹配、再剥 _pN 分P尾缀匹配，否则分P视频封面与 nfo poster 全对不上
  const ids = [m[1]];
  const bare = m[1].replace(/_p\d+$/i, '');
  if (bare !== m[1]) ids.push(bare);
  for (const id of ids) {
    const hit = (coverFiles || []).find(c => {
      const base = String(c).replace(/\\/g, '/').split('/').pop() || '';
      const stem = base.replace(/\.[^.]+$/, '').replace(/\.info$/i, '');
      const dash = stem.indexOf('-');
      return stem === id || (dash > 0 && stem.slice(dash + 1) === id);   // 后缀误配防串图：id 须为 extractor- 后的完整余段
    });
    if (hit) return hit;
  }
  return null;
}
// spec 08 发帖时间数据源：yt-dlp after_move 打印 id/upload_date/timestamp/duration，
// 解析进 it._metaById 供 buildSnap 按 [id] 对账写入快照（不依赖 MEDIA_LIB 的 info-json）。
// NA/空/非法值一律丢弃不编造；upload_date 只收 YYYYMMDD 真实日期形态。
function metaPrintArgs() {
  return ['--print', 'after_move:KEEPSAKE_META\t%(id)s\t%(upload_date)s\t%(timestamp)s\t%(duration)s'];
}
function parseMetaLine(line) {
  const m = /^KEEPSAKE_META\t([^\t]*)\t([^\t]*)\t([^\t]*)\t([^\t]*)$/.exec(String(line || ''));
  if (!m || !m[1] || m[1] === 'NA') return null;
  const meta = { id: m[1] };
  if (/^\d{8}$/.test(m[2])) {
    const y = +m[2].slice(0, 4), mo = +m[2].slice(4, 6), d = +m[2].slice(6, 8);
    const dt = new Date(Date.UTC(y, mo - 1, d));
    if (y >= 1900 && y <= 2100 && dt.getUTCFullYear() === y && dt.getUTCMonth() === mo - 1 && dt.getUTCDate() === d)
      meta.uploadDate = m[2];
  }
  const ts = Number(m[3]);
  if (Number.isFinite(ts) && ts > 0) meta.timestamp = ts;
  const dur = Number(m[4]);
  if (Number.isFinite(dur) && dur > 0) meta.dur = Math.round(dur * 10) / 10;
  return (meta.uploadDate || meta.timestamp || meta.dur) ? meta : null;
}
// 文件名 [id]（剥 _pN 分P尾缀）→ _metaById 对账（纯函数）
function metaForFile(filePath, metaById) {
  if (!metaById || typeof metaById !== 'object') return null;
  const m = /\[([^\[\]]+)\]\.[^.]+$/.exec(String(filePath || '').replace(/\\/g, '/').split('/').pop() || '');
  if (!m) return null;
  return metaById[m[1]] || metaById[m[1].replace(/_p\d+$/i, '')] || null;
}
// P1-5 gdl range 漂移对账（纯函数）：range 是位置序号，检查到执行间作者发新帖会整体错位，
// 下载到的实物与入队时记的 knownIds（simulate 文件名）对不上。落账前按文件名核对，
// 只把真下到的 id 记 known，未命中的下轮检查仍是 fresh、按新序号重入队自愈。
// 复审第二批 P2 归一化收紧：旧口径只留 basename 字母数字骨架，同名/仅标点或大小写
// 不同的条目会互相冒认、一并记 known 永久漏下。现只抹真正无区分度的差异：
// 目录前缀（-d OUTDIR 不同）、Windows 非法字符清洗（<>:"|?* 与控制符→_，与
// --windows-filenames 同口径）、扩展名大小写与 jpeg→jpg、尾随点/空格；
// 标点、空格、大小写一律保留。另加歧义闸：basename 键在候选 id 间不唯一时
// 必须靠父目录段消歧，消不了就不记（宁可下轮重下，不可永久漏下）。
function normFileKey(p) {
  const base = String(p || '').replace(/\\/g, '/').split('/').pop() || '';
  const m = /^(.*)\.([a-z0-9]{2,5})$/i.exec(base);
  const stem = (m ? m[1] : base).normalize('NFC')
    .replace(/[<>:"|?*\u0000-\u001f]/g, '_')
    .replace(/[. ]+$/, '');
  let ext = m ? m[2].toLowerCase() : '';
  if (ext === 'jpeg') ext = 'jpg';
  return stem ? stem + '.' + ext : '';
}
// 父目录段 + basename 键：同名文件靠作者/站点目录消歧；无父段返回 ''（不参与全键匹配）
function normPathKey(p) {
  const parts = String(p || '').replace(/\\/g, '/').split('/').filter(Boolean);
  if (parts.length < 2) return '';
  const parent = parts[parts.length - 2].normalize('NFC').replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/[. ]+$/, '');
  const base = normFileKey(p);
  return parent && base ? parent + '/' + base : '';
}
function reconcileKnownIds(knownIds, outputFiles, producedIds) {
  const ids = [...new Set(Array.isArray(knownIds) ? knownIds : [])];
  const outs = producedFiles(outputFiles);   // P1① 临时分片名不算产出（存量 outputFiles 同过滤）
  const produced = new Set(Array.isArray(producedIds) ? producedIds : []);
  // 无产出记录却 done（全被跳过且未打印/捕获缺失）：无据不记 known——未命中条目下轮
  // 检查仍 fresh、按新序号重入队，届时 gallery-dl 会打印已存在跳过行（# 路径）被捕获记账。
  // 旧语义全记会在序号漂移时把没下到的条目永久吞掉（残留子情形，本批消除）。
  if (!outs.length && !produced.size) return [];
  const baseKeys = new Set(outs.map(normFileKey).filter(Boolean));
  const pathKeys = new Set(outs.map(normPathKey).filter(Boolean));
  const keyCount = new Map();
  for (const id of ids) { const k = normFileKey(id); if (k) keyCount.set(k, (keyCount.get(k) || 0) + 1); }
  return ids.filter(id => {
    const bk = normFileKey(id);
    if (!bk) return false;
    const unique = keyCount.get(bk) === 1;
    // producedIds 是产出时逐行对账的结果：键唯一才可信；歧义键的旧记录同样不认
    if (produced.has(id) && unique) return true;
    const pk = normPathKey(id);
    if (pk && pathKeys.has(pk)) return true;   // 父目录消歧命中（同名不同作者）
    return unique && baseKeys.has(bk);
  });
}
// P2（v0.4.5 审查第三批②）：partial/error 单条任务记账。旧口径非 done 一律
// 按文件名对账——单条任务的产出文件名常是标题命名、与条目 id 对不上，对账
// 永不命中 → 不记 known → 每轮检查 fresh 重入队无限循环。单条非容器任务
// 的产出归属无歧义（任务 URL 就是该条目），有产出即记账；未下全的部分由
// 任务 partial 态显形、用户可手动 ⟳ 补齐，不再靠订阅每轮重推。容器型
// （range/分P/整页）位置会漂移，维持对账口径防记错条目永久漏下。
function knownIdsToMark(it, ids, outputFiles) {
  const list = Array.isArray(ids) ? ids : [];
  const outs = producedFiles(outputFiles);   // P1① 只有临时分片 = 无产出，不记 known/doneIds
  if (it && it.status === 'done' && !(it.engine === 'gallery-dl' && it._range)) return list;
  if (list.length === 1 && outs.length && !isContainerTask(it)) return list;
  return reconcileKnownIds(list, outs, it && it._producedIds);
}
// P3（2026-12-12 夜审计·订阅/队列①）：partial 未产出条目不得一律记失败尝试。
// partial 只证明「有产出且引擎非零退出」——未产出者可能是真失败、也可能是
// 引擎在坏条目处中止后根本没轮到的、或文件名对账未命中的（实物已下）。
// 全记失败会让没被尝试过的条目被退避账耗尽（5 次后自动通道永久停推）。
// 口径：error（无产出/整体失败）未记账者全记；partial 仅当未记账者恰剩
// 一条（唯一嫌疑）才记——多条时不记，下轮 fresh 以更小批次/逐条重试，
// 坏条目终会被隔离成单条 error 或 partial 唯一未产出而记账，退避不失效。
// 未产出条目集（error/partial）：knownIdsToMark 命中者视为已产出，其余为未产出。
// 抽出纯函数，供 failedIdsToRecord 与 main 的 partial 多嫌疑死局修复（🔴#10）共用一套口径。
function unproducedIds(it, ids, outputFiles) {
  const list = (Array.isArray(ids) ? ids : []).filter(Boolean);
  if (!it || !['error', 'partial'].includes(it.status)) return [];
  const marked = new Set(knownIdsToMark(it, list, outputFiles));
  return list.filter(x => !marked.has(x));
}
function failedIdsToRecord(it, ids, outputFiles) {
  const failed = unproducedIds(it, ids, outputFiles);
  if (it.status === 'partial' && failed.length !== 1) return [];
  return failed;
}
// 产出文件 → 条目 id 映射记录：gdl 打印产出行时即与任务 knownIds（含 duplicate 合并的
// _knownExtra）按归一化文件名对账，命中记 _producedIds + _outputMap，随任务快照落盘，
// 重启/重试后对账仍有据，不依赖 _files 捕获是否完整。歧义（多个候选同键且父目录
// 消不了）不记任何一条——记错一条就是永久漏下另一条。
function recordProduced(it, file) {
  if (!it || !file || isTempOutputFile(file)) return;   // P1① 临时名不记产出映射
  const key = normFileKey(file);
  if (!key) return;
  const cand = [...new Set([...(Array.isArray(it._knownIds) ? it._knownIds : []),
    ...(Array.isArray(it._knownExtra) ? it._knownExtra.flatMap(x => (x && Array.isArray(x.ids)) ? x.ids : []) : [])])];
  const keyCount = new Map();
  for (const id of cand) { const k = normFileKey(id); if (k) keyCount.set(k, (keyCount.get(k) || 0) + 1); }
  const filePathKey = normPathKey(file);
  const matches = cand.filter(id => {
    if (normFileKey(id) !== key) return false;
    const pk = normPathKey(id);
    if (pk && filePathKey && pk === filePathKey) return true;
    return keyCount.get(key) === 1;
  });
  if (matches.length !== 1) return;
  const id = matches[0];
  if (!Array.isArray(it._producedIds)) it._producedIds = [];
  if (!it._producedIds.includes(id)) it._producedIds.push(id);
  if (!it._outputMap || typeof it._outputMap !== 'object') it._outputMap = {};
  it._outputMap[id] = file;
}
// P1-4 去重键：同 URL 但引擎/range/分P/音频/字幕任一不同 = 不同下载意图，
// 不得合并记账（旧 range 下完会把新文件 id 记 known 永久漏下），须各建任务。
// P2 direct payload 指纹：同 URL（直链首图相同）但载荷不同（图组不同/签名
// 不同/文案不同）是不同下载意图——旧去重只比引擎/range 等，第二个载荷被
// duplicate 吞掉、图组永远下不全。稳定序列化（键序无关）+ sha256，只存
// 哈希不存载荷本体（headers 可能含凭据）；随快照落盘，重启恢复后仍可比对
// （_directPayload 本体不落盘，指纹是恢复任务唯一的载荷身份）。
function stableStringify(v, seen) {
  if (v === null || v === undefined) return 'null';
  if (typeof v !== 'object') return JSON.stringify(v);
  seen = seen || new Set();
  if (seen.has(v)) return '"<circular>"';
  seen.add(v);
  const out = Array.isArray(v)
    ? '[' + v.map(x => stableStringify(x, seen)).join(',') + ']'
    : '{' + Object.keys(v).sort().filter(k => v[k] !== undefined)
        .map(k => JSON.stringify(k) + ':' + stableStringify(v[k], seen)).join(',') + '}';
  seen.delete(v);
  return out;
}
function directPayloadFingerprint(payload) {
  if (!payload || typeof payload !== 'object') return null;
  return require('crypto').createHash('sha256').update(stableStringify(payload)).digest('hex');
}
function intentFingerprint(x) {
  if (!x) return null;
  return directPayloadFingerprint(x._directPayload) || x._directFingerprint || null;
}
function sameDownloadIntent(it, meta) {
  const norm = v => (v === undefined || v === null || v === '' ? null : String(v));
  // 复审第三批 P3：①漏转写标记——同 URL 一条要转写一条不要曾被合并，
  // 后来者的转写意图被吞；②引擎变异——运行中 fallback 会把 it.engine
  // 改写（如 gallery-dl→yt-dlp），拿变异后的 engine 与新任务的入队引擎
  // 比会误判不同意图重复入队。故比入队时冻结的 _intentEngine（存量任务
  // 无此字段回落 it.engine）。
  return ((it._intentEngine || it.engine) || 'unknown') === (meta.engine || 'unknown')
    && norm(it._range) === norm(meta._range)
    && norm(it._playlistItems) === norm(meta._playlistItems)
    && !!it._audio === !!meta._audio
    && !!it._subs === !!meta._subs
    && !!it._transcribe === !!meta._transcribe
    && intentFingerprint(it) === intentFingerprint(meta);   // P2：direct payload 不同各建任务（一方有载荷一方无亦不同）
}

// 3.5 队列产出对账（纯函数）：持久化任务的 outputFiles 与文件系统核对，供启动补 source/manifest
function collectOutputs(items) {
  const out = [];
  for (const it of (Array.isArray(items) ? items : [])) {
    if (!it) continue;
    const files = producedFiles([...new Set([...(Array.isArray(it.outputFiles) ? it.outputFiles : []), ...(it.filePath ? [it.filePath] : [])])]);   // P1① 存量临时名不进启动对账
    if (!files.length) continue;
    const existing = [], missing = [];
    for (const f of files) { try { (fs.existsSync(f) ? existing : missing).push(f); } catch (e) { missing.push(f); } }
    out.push({ id: it.id, url: it.url, status: it.status, subId: it._subId || null, title: it.title || '', files, existing, missing });
  }
  return out;
}

// P2（v0.4.5 审查第三批③）：任务身份键。direct 型任务（小红书等）的 url
// 是带签名时效的 CDN 直链，每次解析都不同——拿它做去重/串行/忽略键等于
// 没去重：同笔记并发双任务写同一 destPath/.part 互相踩。页面 URL
// （_pageUrl）才是稳定身份：去重、tick 串行、dying 占位、忽略名单统一
// 以身份键判定（无 _pageUrl 时回落 url，存量任务行为不变）。
function taskIdentity(x) {
  if (!x) return '';
  return String(x._pageUrl || x.url || '');
}
function sameTaskIdentity(it, url, meta) {
  const a = taskIdentity(it);
  const b = String((meta && meta._pageUrl) || url || '');
  return !!a && a === b;
}
// S-queue：查重索引只收活跃态（与 add 全表扫的 status 过滤口径一致）
function lookupLiveStatus(it) { return !!it && (it.status === 'queued' || it.status === 'downloading' || it.status === 'held'); }

class DownloadQueue {
  constructor(broadcast) {
    this.broadcast = broadcast;
    this.items = new Map();
    this.order = [];
    this.active = 0;
    this._heldTimer = null;
    this.stopNew = false;   // 优雅停止：true 时不接新任务，已开始的跑完自然停
    this._dying = new Map();   // url → Set<child>：已发 kill 但还没真退出的旧进程（见 _trackDying）
    this._spawnImpl = null;   // 测试缝（hermetic）：注入后替代 spawn；产品恒为 null 走真 spawn
    // 2026-12-19 二轮修复：批量上下文按异步调用链隔离（AsyncLocalStorage）——
    // 旧实现是全局 _batchDepth 计数：主进程订阅检查/回溯回调里跨 await 持有批次时，
    // 期间其他流程（用户手动 queue:add、别的 IPC）add 也被当成批内：不 tick/push，
    // 新任务一直不开始下载且 UI 不更新，直到长网络请求结束。现只有同一异步链里的 add 受批次影响。
    this._batchCtx = new AsyncLocalStorage();
    this._batchActive = 0;     // 仍有未收批的异步链数量（共享索引引用计数）
    this._batchLookup = null;  // 批量期查重/忽略索引（N 次 O(n) 扫描 → O(n) 总）
    this._deltaBroadcast = null;   // S-queue 增量广播（未注册则零开销，全量 broadcast 恒保留兼容）
    this._lastSnapJson = null;
  }

  // ---- S-queue 批量入队（审计原型移植，按 0.5.5+ 本轮修复后的代码重写）----
  // beginBatch 建一次查重索引；批内 add 走查表 O(1)、不 tick/push；endBatch 统一 tick+push 一次。
  // 场景：订阅检查/回溯一次入几十上百条，旧实现每条全表扫查重 + 每条全量广播 = O(n²)。
  _inBatch() { const st = this._batchCtx.getStore(); return !!(st && st.depth > 0); }
  beginBatch() {
    let st = this._batchCtx.getStore();
    if (!st) st = { depth: 0 };
    if (st.depth === 0) {
      if (this._batchActive === 0 || !this._batchLookup) this._batchLookup = this._buildLiveLookup();
      this._batchActive++;
    }
    st.depth++;
    this._batchCtx.enterWith(st);
  }
  endBatch() {
    const st = this._batchCtx.getStore();
    if (!st || st.depth <= 0) return;
    st.depth--;
    if (st.depth === 0) {
      this._batchActive = Math.max(0, this._batchActive - 1);
      if (this._batchActive === 0) this._batchLookup = null;
      this.tick();
      this.push();
    }
  }
  _buildLiveLookup() {
    const liveByIdentity = new Map(), liveByKnown = new Map(), ignoredByIdentity = new Map();
    for (const it of this.items.values()) {
      if (it.status === 'ignored') {
        const k = taskIdentity(it);
        if (k && !ignoredByIdentity.has(k)) ignoredByIdentity.set(k, it);   // 首见优先：与 add 的全表扫首中语义一致
        continue;
      }
      this._indexLive(it, liveByIdentity, liveByKnown);
    }
    return { liveByIdentity, liveByKnown, ignoredByIdentity };
  }
  _indexLive(it, liveByIdentity, liveByKnown) {
    if (!lookupLiveStatus(it)) return;
    const idk = taskIdentity(it);
    if (idk) { let arr = liveByIdentity.get(idk); if (!arr) { arr = []; liveByIdentity.set(idk, arr); } if (!arr.includes(it)) arr.push(it); }
    if (Array.isArray(it._knownIds)) for (const kid of it._knownIds) { let arr = liveByKnown.get(kid); if (!arr) { arr = []; liveByKnown.set(kid, arr); } if (!arr.includes(it)) arr.push(it); }
  }
  // 批量入队：entries = [{ url, meta }] 或 [[url, meta]]；返回与入参同序的结果数组（缺项/空 url 跳过）
  addMany(entries) {
    const list = Array.isArray(entries) ? entries : [];
    if (!list.length) return [];
    this.beginBatch();
    const out = [];
    try {
      for (const e of list) {
        if (!e) continue;
        const url = Array.isArray(e) ? e[0] : (e.url !== undefined ? e.url : e);
        const meta = Array.isArray(e) ? (e[1] || {}) : (e.meta || {});
        const r = this.add(url, meta);
        if (r) out.push(r);
      }
    } finally { this.endBatch(); }
    return out;
  }

  // 复审第三批 P3：取消后同 URL 新任务与未死透的旧进程同写路径——killTree
  // 只是发信号，旧引擎（尤其 yt-dlp→ffmpeg 子树）退出前仍在写 .part/目标
  // 文件；tick 的同 URL 串行只挡 downloading/held，canceled 不占位，新任务
  // 立即启动与旧进程同写同一路径互相踩。登记 dying 进程，tick 在其真
  // close/exit 前不启动同 URL 任务；退出后自动 tick 补位。
  _trackDying(it) {
    const child = it && it._child;
    if (!child || typeof child.once !== 'function') return;
    try { if (child.exitCode !== null && child.exitCode !== undefined) return; } catch (e) {}
    const key = taskIdentity(it);
    let set = this._dying.get(key);
    if (!set) { set = new Set(); this._dying.set(key, set); }
    if (set.has(child)) return;
    set.add(child);
    const clear = () => {
      set.delete(child);
      if (!set.size) this._dying.delete(key);
      this.tick(); this.push();
    };
    child.once('close', clear);
    child.once('exit', clear);
    // 🔴#1 修复（queue-bugs 报告）：兜底从「60s 一刀切强释」改为「活进程重臂」——
    // 60s 到点时进程若还没退出（杀软扫描大文件 / yt-dlp→ffmpeg 树收尾慢），强释占位
    // 会让新任务与未死透的旧进程同写同一路径，正是本机制要消灭的场景。改为：到点
    // 先查 exitCode，仍活着就再等一个步长，真退出才释放；硬上限 DYING_FALLBACK_MAX_MS
    // （10 分钟）后强制释放，防句柄泄漏进程把同 URL 永久卡死。
    let waited = 0;
    const arm = () => {
      const t = setTimeout(() => {
        let alive = true;
        try { alive = child.exitCode === null || child.exitCode === undefined; } catch (e) {}
        waited += DYING_FALLBACK_STEP_MS;
        if (!alive || waited >= DYING_FALLBACK_MAX_MS) { clear(); return; }
        arm();
      }, DYING_FALLBACK_STEP_MS);
      if (t.unref) t.unref();
    };
    arm();
  }
  _hasDying(x) { const s = this._dying.get(typeof x === 'string' ? x : taskIdentity(x)); return !!(s && s.size); }

  add(url, meta = {}) {
    const u = String(url || '').trim();
    if (!u) return null;
    // 忽略名单拦截：订阅追新/插件/粘贴再扫到同链，直接落成 ignored 终态（可见、可解除），不占队列
    // P1：容器型任务不吃黑名单——存量毒化条目（主页 URL 已在名单里）也由此自愈，后续更新照常入队
    // P2（夜审计漏下④）：direct 载荷任务的页面身份（重探锚点）——载荷带
    // noteUrl/pageUrl 时落 _pageUrl，签名直链过期/重启后靠页面 URL 现取，
    // 不再拿过期 CDN 链接当身份。meta 显式 _pageUrl 优先。
    if (!meta._pageUrl && meta._directPayload
        && (meta._directPayload.noteUrl || meta._directPayload.pageUrl)) {
      meta = { ...meta, _pageUrl: meta._directPayload.noteUrl || meta._directPayload.pageUrl };
    }
    const identity = String(meta._pageUrl || u);
    const lookup = this._inBatch() ? this._batchLookup : null;   // S-queue：本异步链在批内才走查表
    if (!isContainerTask(meta) && (isIgnored(u) || isIgnored(identity))) {
      // P3（夜审计·订阅/队列②）：撞忽略名单落 ignored 终态同样要记 known——
      // 旧实现只在用户主动 ignore() 时走 onIgnore 记账，订阅每轮扫到被忽略
      // 条目都判 fresh 重报（条数/通知虚高、永不收敛）。新建与复用两路都
      // 以本轮 meta 的记账字段触发 onIgnore（复用时可能是另一订阅的同链）。
      const notifyIgnore = () => {
        if (typeof this.onIgnore === 'function') {
          try { this.onIgnore({ _subId: meta._subId || null, _knownIds: meta._knownIds || null, _knownExtra: meta._knownExtra || null }); } catch (e) {}
        }
      };
      // 同身份已有 ignored 记录则复用（订阅每轮扫描都会撞名单，不挡会无限堆积重复记录）
      // S-queue：批内走 ignoredByIdentity 查表（首见优先语义一致），单条仍全表扫
      const ignoredHit = lookup ? lookup.ignoredByIdentity.get(identity)
        : [...this.items.values()].find(it => it.status === 'ignored' && taskIdentity(it) === identity);
      if (ignoredHit) { notifyIgnore(); return { ...ignoredHit, duplicate: true }; }
      const id = 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
      const item = {
        id, url: u, engine: meta.engine || 'unknown', _intentEngine: meta.engine || 'unknown',
        status: 'ignored', progress: 0, title: meta.title || u, uploader: meta.uploader || null,
        filePath: null, fileCount: 0, error: '此链接已被忽略（可在队列页「已忽略」里解除）', addedAt: Date.now(),
        _range: meta._range || null,
        _playlistItems: meta._playlistItems || null,
        _subs: !!meta._subs, _audio: !!meta._audio, _transcribe: !!meta._transcribe,
        _subId: meta._subId || null, _knownIds: Array.isArray(meta._knownIds) ? meta._knownIds : null, _pageUrl: meta._pageUrl || null,
        _podcast: !!meta._podcast,   // V09-04：播客音频直链任务标记（下载完成后触发「只保留最新 N 期」清理）
      _knownExtra: Array.isArray(meta._knownExtra) ? meta._knownExtra : null,
      _backfill: !!meta._backfill, _backfillAuto: !!meta._backfillAuto,
      _podcast: !!meta._podcast,   // V09-04：播客标记随快照落盘（重启恢复后仍能触发保留期清理）
        _guestDownload: !!meta._guestDownload, _guestFallbackUsed: !!meta._guestFallbackUsed, _forceAuthRetry: !!meta._forceAuthRetry,
        _directPayload: meta._directPayload || null,
        _directPayloadAt: meta._directPayload ? (meta._directPayloadAt || Date.now()) : null,
        _directFingerprint: directPayloadFingerprint(meta._directPayload) || meta._directFingerprint || null,
        _producedIds: Array.isArray(meta._producedIds) ? [...meta._producedIds] : [],
        _outputMap: (meta._outputMap && typeof meta._outputMap === 'object') ? { ...meta._outputMap } : {},
        outputFiles: Array.isArray(meta.outputFiles) ? [...meta.outputFiles] : [],
        coverPath: meta.coverPath || null,   // 入队时已落地的封面文件（任务行显示；无则占位）
        coverUrl: meta.thumbnail || (meta._directPayload && meta._directPayload.coverUrl) || null,
        _coverFiles: [],
        _infoFiles: [],
        _files: [],
      };
      this.items.set(id, item);
      this.order.push(id);
      if (this._batchLookup && identity && !this._batchLookup.ignoredByIdentity.has(identity)) this._batchLookup.ignoredByIdentity.set(identity, item);   // 共享索引同步（含批外并发 add）
      notifyIgnore();   // P3② 记 known 防每轮 fresh（见上）
      if (!this._inBatch()) this.push();   // 仅本异步链在批内时延后 tick/push
      return item;
    }
    // 查重（同 URL 活跃任务直接返回已有项并打 duplicate 标记，UI 提示不重复入队
    // 手工挑安全字段——整包展开会把 _child/_files/_diskTimer/_runSeq 等内部
    // 句柄泄漏进 IPC 序列化（spawn 子进程对象/大数组跨进程传递是事故隐患）
    // S-queue：批内候选取自查重索引（身份命中 ∪ knownId 命中），语义与全表扫一致
    const knownCand = lookup && meta.engine === 'direct' && Array.isArray(meta._knownIds) && meta._knownIds.length === 1
      ? (lookup.liveByKnown.get(meta._knownIds[0]) || []) : [];
    const candidates = lookup
      ? [...new Set([...(lookup.liveByIdentity.get(identity) || []), ...knownCand])]
      : this.items.values();
    for (const it of candidates) {
      // P2（第三批③）：同页面 direct 任务签名直链/载荷指纹每次解析都不同，
      // sameDownloadIntent 必然判异——同身份 + 同引擎即 duplicate（先到者
      // 下载，后来者只合并记账），不再并发双下共写 .part。
      const samePageDirect = sameTaskIdentity(it, u, meta) && !!meta._pageUrl
        && ((it._intentEngine || it.engine) || 'unknown') === (meta.engine || 'unknown');
      // xsec_token 轮换时页面 URL 身份对不上：direct 单条 knownId 相同即同条目
      // （同订阅或同页面 host 才认，防跨站 id 撞名误合并）
      const hostOf = u => { try { return new URL(u).hostname || null; } catch (e) { return null; } };   // 🔴#6 解析失败返回 null（原 '' 会让两个非法 URL 判成同源）
      const sameKnownDirect = meta.engine === 'direct' && Array.isArray(meta._knownIds) && meta._knownIds.length === 1
        && Array.isArray(it._knownIds) && it._knownIds.includes(meta._knownIds[0])
        && ((meta._subId && it._subId === meta._subId) || (meta._pageUrl && hostOf(taskIdentity(it)) && hostOf(taskIdentity(it)) === hostOf(meta._pageUrl)));   // 🔴#6 双方都解析成功且同 host 才算同源
      if ((sameTaskIdentity(it, u, meta) || sameKnownDirect) && ['queued', 'downloading', 'held'].includes(it.status)
        && (sameDownloadIntent(it, meta) || samePageDirect || sameKnownDirect)) {
        // duplicate 身份合并：后来者明确要登录态（私密夹/作者订阅同条目）
        // 时把游客任务升级为登录态——年龄门/会员内容不能因先到者是
        // 游客标记就注定失败；手动入队无此字段（undefined）不升级。
        // 排队/挂起态还没 spawn，直接摘游客标记；downloading 态进程已
        // 按游客参数启动，摘标记只会取消失败回落（本轮注定失败且不再
        // 重试）——改置强制登录重试标志：本轮游客跑完，失败后登录态
        // 重跑一次（guestFallbackEligible 认 _forceAuthRetry）。
        if (meta._guestDownload === false && meta._subId && it._guestDownload && !it._guestFallbackUsed) {
          if (it.status === 'downloading') it._forceAuthRetry = true;
          else it._guestDownload = false;
        }
        // duplicate 合并订阅记账：活跃任务成功后须替后来者 markKnown，否则该条目下轮重复/漏记
        if (meta._subId && Array.isArray(meta._knownIds) && meta._knownIds.length) {
          if (!it._subId) { it._subId = meta._subId; it._knownIds = [...meta._knownIds]; }
          else if (it._subId === meta._subId) it._knownIds = [...new Set([...(it._knownIds || []), ...meta._knownIds])];
          else { it._knownExtra = it._knownExtra || []; const ex = it._knownExtra.find(x => x.subId === meta._subId); if (ex) ex.ids = [...new Set([...ex.ids, ...meta._knownIds])]; else it._knownExtra.push({ subId: meta._subId, ids: [...meta._knownIds] }); }
        }
        return {
          id: it.id, url: it.url, engine: it.engine, status: it.status,
          progress: it.progress, title: it.title, uploader: it.uploader,
          filePath: it.filePath, fileCount: it.fileCount, error: it.error, addedAt: it.addedAt,
          _range: it._range, _subs: it._subs, _audio: it._audio, _transcribe: it._transcribe, _subId: it._subId, _playlistItems: it._playlistItems,
          duplicate: true,
        };
      }
    }
    const id = 't' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
    const item = {
      id, url: u, engine: meta.engine || 'unknown', _intentEngine: meta.engine || 'unknown',
      status: 'queued',               // queued|downloading|held|done|error|canceled
      progress: 0, title: meta.title || u, uploader: meta.uploader || null,
      filePath: null, fileCount: 0, error: null, addedAt: Date.now(),
      _range: meta._range || null,
      _playlistItems: meta._playlistItems || null,   // 功能⑨：分P挑选（yt-dlp --playlist-items 表达式，如 '1-3,5'）
      _subs: !!meta._subs, _audio: !!meta._audio, _transcribe: !!meta._transcribe,
      _podcast: !!meta._podcast,   // V09-04：播客音频直链任务标记（下载完成后触发「只保留最新 N 期」清理）
      _subId: meta._subId || null,   // 订阅来源任务：改名后标题同步用
      _knownIds: Array.isArray(meta._knownIds) ? meta._knownIds : null,   // 下载成功后回写订阅 known
      _knownExtra: Array.isArray(meta._knownExtra) ? meta._knownExtra : null,   // duplicate 合并的其他订阅记账
      _pageUrl: meta._pageUrl || null,   // direct 任务页面 URL（重启恢复重新解析，不用过期直链）
      _backfill: !!meta._backfill, _backfillAuto: !!meta._backfillAuto,   // 回溯任务标记（autoBackfill 真完成判定用，随快照落盘）
      _directPayload: meta._directPayload || null,   // #32 受控浏览器/一键归档预填充载荷（免嗅探直落；快照/落盘时剔除）
      _directPayloadAt: meta._directPayload ? (meta._directPayloadAt || Date.now()) : null,   // 夜审计④ 载荷时效戳：过期不用旧签名链
      _directFingerprint: directPayloadFingerprint(meta._directPayload) || meta._directFingerprint || null,   // P2 载荷指纹随快照落盘（本体不落盘）；重启恢复透传（夜审计④）
      _gapBackfill: !!meta._gapBackfill,   // 夜审计② 断档补回溯整页任务标记（终态清 gapPending）
      _guestDownload: !!meta._guestDownload,   // 公开清单游客态下载标记（不带 cookies，失败回落登录态一次）
      _guestFallbackUsed: !!meta._guestFallbackUsed,
      _forceAuthRetry: !!meta._forceAuthRetry,   // duplicate 升级强制登录重试（downloading 态置位）
      _producedIds: Array.isArray(meta._producedIds) ? [...meta._producedIds] : [],   // gdl 产出↔条目映射（对账记 known 的据，随快照落盘）
      _outputMap: (meta._outputMap && typeof meta._outputMap === 'object') ? { ...meta._outputMap } : {},
      outputFiles: Array.isArray(meta.outputFiles) ? [...meta.outputFiles] : [],
      coverPath: meta.coverPath || null,
      coverUrl: meta.thumbnail || (meta._directPayload && meta._directPayload.coverUrl) || null,
      _coverFiles: [],
      _infoFiles: [],
      _files: [],
    };
    // 入队即检查熔断：该站冷却中直接挂起
    if (strategy.isBreakered(item.url)) {
      item.status = 'held';
      item.error = '站点风控冷却中';
    }
    this.items.set(id, item);
    this.order.push(id);
    if (this._batchLookup) this._indexLive(item, this._batchLookup.liveByIdentity, this._batchLookup.liveByKnown);   // 共享索引同步（含批外并发 add）
    if (!this._inBatch()) { this.tick(); this.push(); }   // 仅本异步链在批内时延后 tick/push
    return item;
  }

  cancel(id) {
    const it = this.items.get(id);
    if (!it) return false;
    if (['queued', 'downloading', 'held'].includes(it.status)) {
      // P1-7：先递增 run 序号作废本轮所有迟到回调（direct 探测/capture 20-30s 窗口内
      // 取消/忽略/删除，探测回来不得再启动下载落盘）。ignore/remove 都经 cancel，同一闸。
      it._runSeq = (it._runSeq || 0) + 1;
      // 直连引擎没有子进程，取消 = destroy 正在传输的请求（_child 为空 killTree 自然跳过）
      if (it._directReq) { try { it._directReq.destroy(); } catch (e) {} it._directReq = null; }
      // 文章引擎同样无子进程：置取消标记，流水线在步骤间/图片循环内自检退出；
      // 顺带 destroy 挂在控制对象上的抓取窗口——页面脚本卡死时标记永远不会被自检到，
      // 不销毁窗口流水线就永远出不来（P1-1）
      if (it._articleCtl) {
        it._articleCtl.canceled = true;
        try { if (it._articleCtl.win) it._articleCtl.win.destroy(); } catch (e) {}
        it._articleCtl = null;
      }
      this._trackDying(it); killTree(it._child);
      if (it._wasActive) { this.active = Math.max(0, this.active - 1); it._wasActive = false; }
      // cancel 立即清磁盘巡检 timer（不留 30s 空转；兜底由 timer 自清分支与 close 事件覆盖）
      if (it._diskTimer) { clearInterval(it._diskTimer); it._diskTimer = null; }
      it.status = 'canceled';
      // 夜审计①：取消也是终态证据（自动回溯取消须当刻落 sub，不等下轮
      // 检查从队列任务反推——任务可能先被淘汰）。main onTerminal 按状态分流。
      if (this.onTerminal) { try { this.onTerminal(it); } catch (e) { console.warn('[queue] onTerminal hook fail:', e.message); } }
      this.tick();
      this.push();
      return true;
    }
    return false;
  }

  // 退出前清场但不取消任务（用户反馈：未完成项目下次启动自动续跑）：
  // 只杀 downloading 的子进程/请求防孤儿，状态就地改回 queued 落盘；
  // queued/held 原样保留 → 启动时 restore 自动重排续跑。与 cancel 的区别 = 不标 canceled
  killRunning() {
    for (const it of this.items.values()) {
      if (it.status !== 'downloading') continue;
      if (it._directReq) { try { it._directReq.destroy(); } catch (e) {} it._directReq = null; }
      // 同 cancel：退出前也 destroy 文章引擎的抓取窗口，防卡死窗口跨续跑泄漏（P1-1）
      if (it._articleCtl) {
        it._articleCtl.canceled = true;
        try { if (it._articleCtl.win) it._articleCtl.win.destroy(); } catch (e) {}
        it._articleCtl = null;
      }
      this._trackDying(it); killTree(it._child);
      if (it._wasActive) { this.active = Math.max(0, this.active - 1); it._wasActive = false; }
      if (it._diskTimer) { clearInterval(it._diskTimer); it._diskTimer = null; }
      it.status = 'queued';
    }
    this.push();
  }

  // 重试：error/held/canceled/done/interrupted/ignored → queued（重置进度统计，防跨次累加虚高）
  // done 也允许重试——doneCard 本来就渲染了 ⟳ 按钮，点了却无响应；gallery-dl 重跑会自动跳过已有文件
  // interrupted（#39 异常退出中断）同 error 语义：一键恢复/手动 ⟳ 都走这里
  retry(id) { return this.retryEx(id).ok; }
  // 1.3 结构化重试结果：IPC/UI 按 {ok,reason} 如实提示，不再误报「已重新排队」
  retryEx(id) {
    const it = this.items.get(id);
    if (!it) return { ok: false, reason: '任务不存在' };
    if (!RETRYABLE_STATUSES.includes(it.status)) return { ok: false, reason: '任务状态 ' + it.status + ' 不可重试', status: it.status };
    if (it.status === 'ignored' && !isContainerTask(it)) { this._unignoreUrl(it.url); this._unignoreUrl(taskIdentity(it)); }   // 重跑已忽略任务 = 用户改主意，顺带解除黑名单（容器型从未入名单，不误删条目级条目）
    // P2（夜审计漏下④）：重试不得复用过期载荷/infoJson——签名直链与抖音
    // 捕获 info 都有时效，旧实现重试原样再打旧值、必再失败。有页面身份
    // （_pageUrl）就丢载荷走现取探测；抖音 infoJson 丢弃并把引擎拨回
    // direct 重新捕获。无页面身份时载荷是唯一线索，保留但时效闸在
    // runDirect 仍会拦过期值并给出人话失败。
    if (it._infoJson) { it._infoJson = null; it._infoPlaylist = false; if (it.engine === 'yt-dlp') it.engine = 'direct'; }
    if (it._directPayload && it._pageUrl) { it._directPayload = null; it._directPayloadAt = null; }
    it.status = strategy.isBreakered(it.url) ? 'held' : 'queued';
    it.error = null;
    it.progress = 0;
    it.fileCount = 0;
    it._watchdogRetries = 0;   // 手动重试 = 重置看门狗额度，给用户一个干净的重跑机会
    // 手动重试回到游客态优先（保号），失败再回落登录态一次；但已置
    // 强制登录重试（duplicate 明示要登录态）的直接登录态跑，不再游客空转
    it._guestFallbackUsed = !!it._forceAuthRetry;
    it._forceAuthRetry = false;
    it._diskHeld = false;   // 手动重试 = 用户确认空间已处理，清磁盘挂起标记
    it._quotaHeld = false;   // V07-02 W3：手动重试同样越过配额挂起（用户显式意图优先，409 不拦重试）
    this.tick(); this.push();
    return { ok: true, status: it.status };
  }

  // 删除任务记录（只清列表记录，不动磁盘文件）。活跃任务先取消再删
  remove(id) {
    const it = this.items.get(id);
    if (!it) return false;
    if (!FINISHED_STATUSES.includes(it.status) && it.status !== 'ignored' && it.status !== 'interrupted') this.cancel(id);
    it._removed = true;   // P1-7：闭包仍引用本体时凭此标记识别已删除（区别于不在队列的调用方对象）
    this.items.delete(id);
    this.order = this.order.filter(x => x !== id);
    this.tick();   // 同 URL 串行被它挡住的排队任务补位（cancel 时它还是 held 占位）
    this.push();
    return true;
  }

  // 批量清空终态任务（done/error/canceled）的记录
  clearFinished() {
    const ids = this.order.filter(id => FINISHED_STATUSES.includes(this.items.get(id).status));
    for (const id of ids) this.items.delete(id);
    this.order = this.order.filter(id => this.items.has(id));
    this.push();
    return ids.length;
  }

  // ===== 忽略/插队/优雅停止（借鉴 Tube Archivist 队列交互，clean-room）=====
  // 忽略：活跃任务先取消，状态落 ignored 终态 + URL 进黑名单（订阅追新不再重推）
  // P1：容器型任务（主页 URL）不进黑名单，只忽略本批；本批条目由 onIgnore
  // 回调记 known（main 接线），下轮不再重推同一批，后续新内容照常入队。
  ignore(id) {
    const it = this.items.get(id);
    if (!it || it.status === 'ignored') return false;
    if (!FINISHED_STATUSES.includes(it.status) && it.status !== 'interrupted') this.cancel(id);
    it.status = 'ignored';
    it.ignoredAt = Date.now();
    it.progress = 0;
    if (isContainerTask(it)) {
      it.error = '已忽略本批内容（订阅后续更新不受影响）';
      this._unignoreUrl(it.url);   // 顺带清掉存量毒化条目（旧版把主页写进过名单）
    } else {
      it.error = '此链接已被忽略（可在队列页「已忽略」里解除）';
      const idKey = taskIdentity(it);   // P2（第三批③）：黑名单记页面身份，签名直链下次解析就变、记了也拦不住
      _ignoreUrls.set(urlNorm(idKey), { url: idKey, title: it.title || null, at: Date.now() });
      saveIgnore();
    }
    if (typeof this.onIgnore === 'function') { try { this.onIgnore(it); } catch (e) {} }
    if (this.onTerminal) { try { this.onTerminal(it); } catch (e) { console.warn('[queue] onTerminal hook fail:', e.message); } }   // 夜审计① 同 cancel
    this.tick();   // 同上：忽略后释放同 URL 占位
    this.push();
    return true;
  }
  _unignoreUrl(url) { _ignoreUrls.delete(urlNorm(url)); saveIgnore(); }
  // 解除忽略：从黑名单移除该 URL（已有 ignored 任务记录保留，重试即可重新排队）
  unignore(url) {
    const n = urlNorm(url);
    if (!_ignoreUrls.has(n)) return false;
    this._unignoreUrl(url);
    this.push();
    return true;
  }
  ignoredList() { return [..._ignoreUrls.values()].sort((a, b) => (b.at || 0) - (a.at || 0)); }

  // 插队：把排队中的任务提到队列最前，下一个并发空位立即执行（不影响正在下载的任务）
  prioritize(id) {
    const it = this.items.get(id);
    if (!it || it.status !== 'queued') return false;
    this.order = [id, ...this.order.filter(x => x !== id)];
    this.tick();
    this.push();
    return true;
  }

  // 优雅停止：不再接新任务，已开始的跑完自然停（onDone/tick 后保持空转）；取消即恢复接新
  setGracefulStop(on) {
    this.stopNew = !!on;
    // P2（第五批）：恢复接新必须 tick——旧实现只翻标志，排队任务要等下一个
    // 入队/完成事件才被调度，用户取消优雅停止后队列无限期不动
    if (!this.stopNew) this.tick();
    this.push();
    return this.stopNew;
  }

  // 订阅改名后同步历史任务标题（老任务在改名前入队，标题里还带着「订阅 N」占位名）
  renameSub(subId, name) {
    let n = 0;
    for (const it of this.items.values()) {
      if (it._subId !== subId) continue;
      const nt = it.title.replace(/^((?:\[订阅回溯\]|\[订阅\])\s+)[^·]+?(\s*·|$)/, `$1${name}$2`);
      if (nt !== it.title) { it.title = nt; n++; }
    }
    return n;
  }

  snapshot() {
    return this.order.map(id => {
      // 保留 _range（先前被剥离导致范围任务崩溃恢复后全量重下）；_files 巨大且只供 onDone 钩子用，不入快照；
      // _runSeq 是 run 序号（内部幂等标记），_directPayload 是内嵌归档载荷（含媒体直链/UA，不外泄渲染层）；
      // _directReq 是下载中挂着的 http.ClientRequest（含 TLSSocket 循环引用）：不剔除会导致
      // JSON.stringify 抛 circular structure（store 落盘全断）+ IPC 结构化克隆失败（UI 停更）——均不得泄漏
      const { _child, _wasActive, _files, _diskTimer, _diskHeld, _quotaHeld, _diskDownHeld, _runSeq, _articleCtl, _directPayload, _directPayloadAt, _directReq, _removed, _lineBufs, _infoJson, _infoPlaylist, _coverFiles, _infoFiles, _metaById, _spdT, _spdB, _probing, _rateBytes, _ratePaused, _directFinalPath, _watchdogRetries, _watchdogRetry, _lastOutput, _startedAt, _lastOutSize, ...rest } = this.items.get(id);   // 夜审计④ _infoJson 是带时效的捕获文件，落盘重启复用必过期——不入快照，恢复后重新捕获；🔴#12 补运行态字段：_probing 落盘会让重启恢复的任务恒显「正在读取视频信息」，_rateBytes/_ratePaused/_directFinalPath/_watchdogRetries/_watchdogRetry/_lastOutput/_startedAt/_lastOutSize 均为单次 run 内的瞬时值；V07-02 _quotaHeld 是运行态挂起标记，不入快照（重启后 quotaFull() 重新判定）；V07-03 _diskDownHeld 同口径（重启后 outDirDown() 重新判定）
      // 3.5 产出文件增量持久化：_files 本体不入快照，但 outputFiles 随 tasks.json 落盘，
      // 启动对账（collectOutputs）据此补 source/manifest
      rest.outputFiles = producedFiles([...new Set([...(Array.isArray(_files) ? _files : []), ...(Array.isArray(rest.outputFiles) ? rest.outputFiles : [])])]);   // P1① 临时分片名不落盘记账
      if (rest.status === 'held') rest.heldRemainMs = strategy.breakerRemainMs(rest.url);
      return rest;
    });
  }

  // 4.3 增量广播接口：注册后 push 额外发 {changed, removed} delta（全量 broadcast 保留兼容）
  setDeltaBroadcast(fn) { this._deltaBroadcast = typeof fn === 'function' ? fn : null; this._lastSnapJson = null; }
  push() {
    this.pruneFinished();   // 终态任务上限淘汰，防长驻内存/tasks.json 无限膨胀
    const snap = this.snapshot();
    let deltaOnly = false;
    let changed = null, removed = null;
    if (this._deltaBroadcast) {
      const cur = new Map(snap.map(i => [i.id, JSON.stringify(i)]));
      const prev = this._lastSnapJson || new Map();
      changed = snap.filter(i => prev.get(i.id) !== cur.get(i.id));
      removed = [...prev.keys()].filter(id => !cur.has(id));
      this._lastSnapJson = cur;
      // 2026-12-19 性能（S5b 收尾）：delta 已发成功时不再同时发全量 queue:snapshot（原每 push 双发 + UI 双渲染）；
      // 广播回调仍拿到 snap 用于落盘/托盘/完成事件，只是跳过向渲染层重复发送全量。渲染层启动/重载走 snapshot() IPC 兜底。
      if (changed.length || removed.length) { try { this._deltaBroadcast({ type: 'queue-delta', changed, removed }); deltaOnly = true; } catch (e) {} }
    }
    // 变更项透传：主进程仅对变更任务做完成检测/脏行落盘（避免每次 push 全表 O(N) 扫描与 stringify）
    this.broadcast(snap, deltaOnly ? { deltaOnly: true, changed, removed } : undefined);
  }

  pruneFinished() {
    // 只淘汰订阅任务（有 _subId）：手动任务（无 _subId）是用户亲自
    // 入队的，记录豁免淘汰——订阅洪水不该把手动下载记录挤出列表。
    const finished = this.order.filter(id => {
      const it = this.items.get(id);
      return FINISHED_STATUSES.includes(it.status) && it._subId;
    });
    if (finished.length > 200) {
      for (const id of finished.slice(0, finished.length - 200)) this.items.delete(id);
      this.order = this.order.filter(id => this.items.has(id));
    }
  }

  // S-queue：忙碌快照（O(n)，tick 每轮启动前算一次）——同身份串行 + direct 单 knownId 同订阅串行
  _busySnapshot() {
    const busyIdentity = new Set();
    const busyKnown = new Map();   // knownId → Set<subId>
    for (const id of this.order) {
      const o = this.items.get(id);
      if (o.status !== 'downloading' && o.status !== 'held') continue;
      busyIdentity.add(taskIdentity(o));
      if (Array.isArray(o._knownIds)) for (const kid of o._knownIds) {
        let s = busyKnown.get(kid); if (!s) { s = new Set(); busyKnown.set(kid, s); }
        s.add(o._subId);
      }
    }
    return { busyIdentity, busyKnown };
  }

  tick() {
    // 熔断解除的 held 任务回队（_diskHeld/_quotaHeld/_diskDownHeld 除外——磁盘/配额/掉盘挂起要等恢复，见 wakeHeld）
    for (const id of this.order) {
      const it = this.items.get(id);
      if (it.status === 'held' && !it._diskHeld && !it._quotaHeld && !it._diskDownHeld && !strategy.isBreakered(it.url)) {
        it.status = 'queued';
        it.error = null;
      }
    }
    // 入队/回队时磁盘不足 → 直接挂起（避免启动一瞬又停）
    if (diskLow()) {
      for (const id of this.order) {
        const it = this.items.get(id);
        if (it.status === 'queued') {
          it.status = 'held';
          it._diskHeld = true;
          it.error = '磁盘空间不足（剩余 ' + freeMB() + ' MB < ' + MIN_FREE_MB + ' MB），已暂停——清理空间后自动继续';
        }
      }
    }
    // V07-02 W3：配额已满 → queued 全量挂起（409 语义：任务保留不丢，腾出后 wakeHeld 自动继续）
    // V07-05：满→空边沿触发 onQuotaHold hook 恰一次（main 注入 → 远程通知），恢复态复位
    if (quotaFull()) {
      if (!this._quotaEdgeDown) { this._quotaEdgeDown = true; if (typeof this.onQuotaHold === 'function') { try { this.onQuotaHold(); } catch (e) {} } }
      for (const id of this.order) {
        const it = this.items.get(id);
        if (it.status === 'queued') {
          it.status = 'held';
          it._quotaHeld = true;
          it.error = QUOTA_HELD_MSG;
        }
      }
    } else this._quotaEdgeDown = false;
    // V07-03 掉盘保护：下载目录不可达 → queued 全量挂起（任务保留不丢；正在跑的
    // 让它自然失败，不杀进程——引擎报错后可重试，避免杀进程产生半截文件）
    // V07-05：掉→恢复边沿触发 onOutDirDown hook 恰一次（恢复边沿已由 wakeHeld onOutDirRestore 覆盖）
    if (outDirDown()) {
      if (!this._outDirDownEdge) { this._outDirDownEdge = true; if (typeof this.onOutDirDown === 'function') { try { this.onOutDirDown(); } catch (e) {} } }
      for (const id of this.order) {
        const it = this.items.get(id);
        if (it.status === 'queued') {
          it.status = 'held';
          it._diskDownHeld = true;
          it.error = OUTDIR_DOWN_MSG;
        }
      }
    } else this._outDirDownEdge = false;
    while (this.active < MAX_CONCURRENT && !this.stopNew) {   // 并发数热更新：读模块级值，调小立即生效；优雅停止时不接新
      // S-queue O(n) 调度（审计原型移植）：一次预计算「忙碌身份/knownId 集合」再线性找首个可启动任务。
      // 旧实现 find 内嵌 order.some → O(n²)（1000 排队实测 157ms/tick，回溯批量入队卡主进程）。
      // 同 URL 串行：异参任务（不同 range/音频）可并存排队，但不得同时跑——
      // gallery-dl/yt-dlp 写同一批路径并发会互相踩文件。held 同样占位（恢复后先跑它）。
      const { busyIdentity, busyKnown } = this._busySnapshot();
      let next = null;
      for (const id of this.order) {
        const it = this.items.get(id);
        if (it.status !== 'queued' || strategy.isBreakered(it.url) || this._hasDying(it)) continue;   // P2：每日预算只计/只挡订阅检查，不挡已入队下载
        if (busyIdentity.has(taskIdentity(it))) continue;
        if (it.engine === 'direct' && Array.isArray(it._knownIds) && it._knownIds.length === 1) {
          const s = busyKnown.get(it._knownIds[0]);
          if (s && s.has(it._subId)) continue;
        }
        next = it; break;
      }
      if (!next) break;
      if (diskLow()) { next.status = 'held'; next._diskHeld = true; next.error = '磁盘空间不足，已暂停——清理空间后自动继续'; continue; }
      if (quotaFull()) { next.status = 'held'; next._quotaHeld = true; next.error = QUOTA_HELD_MSG; continue; }   // V07-02 W3
      if (outDirDown()) { next.status = 'held'; next._diskDownHeld = true; next.error = OUTDIR_DOWN_MSG; continue; }   // V07-03 掉盘保护
      this.run(next);
    }
    // 定时回查：held（熔断/磁盘）或被熔断卡住的 queued，30 秒一轮。
    // 磁盘恢复的挂起任务也在这里唤醒（#70①）
    const hasHeld = this.order.some(i => this.items.get(i).status === 'held');
    const queuedOnBreaker = !hasHeld && this.order.some(i => {
      const it = this.items.get(i);
      return it.status === 'queued' && strategy.isBreakered(it.url);   // P2：预算不再卡下载，定时回查只看熔断
    });
    if ((hasHeld || queuedOnBreaker) && !this._heldTimer) {
      this._heldTimer = setTimeout(() => { this._heldTimer = null; this.wakeHeld(); this.tick(); this.push(); }, 30 * 1000);
    }
  }

  // 看门狗判定（独立方法便于单测）：返回 null 或终止原因文本
  // 🔴#4 看门狗误杀防护：极低限速 / ffmpeg 后期合并阶段 stdout 可能长期安静，但目标
  // 文件仍在增长——体积变化视为「活着」，刷新 _lastOutput 基准。文件不存在/读不到时
  // 不动基准（维持原判定，绝不把读不到误当活信号）。
  _touchOutputIfGrew(it, filePath) {
    if (!it || !filePath) return false;
    let size = 0;
    try { size = fs.statSync(filePath).size; } catch (e) { return false; }
    const grew = it._lastOutSize !== undefined && size > it._lastOutSize;
    it._lastOutSize = size;
    if (grew) it._lastOutput = Date.now();
    return grew;
  }

  _watchdogReason(it) {
    const now = Date.now();
    if (WATCHDOG_TOTAL_MIN > 0 && it._startedAt && now - it._startedAt > WATCHDOG_TOTAL_MIN * 60000)
      return '下载总时长超 ' + WATCHDOG_TOTAL_MIN + ' 分钟';
    if (WATCHDOG_STALL_MIN > 0 && it._lastOutput && now - it._lastOutput > WATCHDOG_STALL_MIN * 60000)
      return '连续 ' + WATCHDOG_STALL_MIN + ' 分钟无输出';
    return null;
  }

  // 看门狗触发后的统一处置：先杀进程/断请求（killFn），再按「自动重试 ≤ WATCHDOG_MAX_RETRIES 次」闭环；
  // 重试耗尽才标 error 并附人话原因。只在真静默/超时触发（_watchdogReason 已把关），绝不误杀正常长任务；
  // 重试直接重跑（本轮看门狗计时在 run 内清零，引擎幂等跳过已存在文件，不重复下载）。
  _watchdogFail(it, wdReason, seq, killFn) {
    if (seq !== it._runSeq || it.status !== 'downloading') return;   // 旧 run 的迟到事件 / 已结束，丢弃
    this._trackDying(it);   // 看门狗重试同样等旧进程死透再同写路径
    if (typeof killFn === 'function') { try { killFn(); } catch (e) {} }   // 杀子进程 / 断直连请求 / 关文章抓取窗口
    if (it._diskTimer) { clearInterval(it._diskTimer); it._diskTimer = null; }
    this.active = Math.max(0, this.active - 1);
    it._wasActive = false;
    it._watchdogRetries = (it._watchdogRetries || 0) + 1;
    if (it._watchdogRetries <= WATCHDOG_MAX_RETRIES) {
      // 自动重试：直接重跑（不排队、立即占回原并发槽）；_startedAt/_lastOutput 在 run() 内已重置
      it.status = 'queued';
      it.error = null;
      it.progress = 0;
      it.fileCount = 0;   // 🔴#5：gallery-dl 计数随尝试重置，retryEx 已清、这里补齐自动重试路径（防跨尝试累加）
      it._watchdogRetry = true;   // 经 tick 排队：熔断/优雅停止（预算只挡检查）照常生效，不再直跑绕过
      this.tick();
      this.push();
    } else {
      it.status = 'error';
      it._done = true;   // 看门狗终态同样走幂等守卫
      it.error = '下载长时间无响应（看门狗已自动中止并重试 ' + WATCHDOG_MAX_RETRIES + ' 次仍失败）：' + wdReason + '。请检查网络或站点是否可用，稍后可点 ⟳ 手动重试';
      it.errorKind = 'net';   // V07-10b：看门狗终态恒网络类（静默/超时才触发）
      // 复审第二批 P2：看门狗终态同样落账已产出条目（main 对账记 known），防整批陪跑
      if (this.onDone && (producedFiles(it._files).length || (Array.isArray(it._producedIds) && it._producedIds.length))) {
        try { this.onDone(it); } catch (e) { console.warn('[queue] onDone hook fail:', e.message); }
      }
      if (this.onTerminal) { try { this.onTerminal(it); } catch (e) { console.warn('[queue] onTerminal hook fail:', e.message); } }
      this.tick(); this.push();
    }
  }

  // 磁盘/配额/掉盘挂起任务：空间恢复、配额腾出或盘重新接入即回队（#70① / V07-02 W3 / V07-03）
  // V07-03：掉盘挂起恢复的边沿触发 this.onOutDirRestore()（main 注入 → 档案库自动重扫，
  // 恢复后 UI/索引立即对账，不等用户手动刷新）。无 hook 或回调异常不影响回队。
  wakeHeld() {
    let outDirRestored = false;
    for (const id of this.order) {
      const it = this.items.get(id);
      if (it.status !== 'held') continue;
      if (it._diskDownHeld && !outDirDown()) {
        it._diskDownHeld = false;
        it.status = 'queued';
        it.error = null;
        outDirRestored = true;
      } else if (it._diskHeld && !diskLow()) {
        it._diskHeld = false;
        it.status = 'queued';
        it.error = null;
      } else if (it._quotaHeld && !diskLow() && !quotaFull()) {
        it._quotaHeld = false;
        it.status = 'queued';
        it.error = null;
      }
    }
    if (outDirRestored && typeof this.onOutDirRestore === 'function') {
      try { this.onOutDirRestore(); } catch (e) { console.warn('[queue] onOutDirRestore hook fail:', e.message); }
    }
  }

  run(it) {
    // run 序号——重试/磁盘挂起重跑会再次 run 同一 it，旧 run 的 close/error/磁盘巡检
    // 事件晚到时凭 seq 识别并丢弃，绝不误清新一轮的 timer 或把新任务打成 error
    const seq = (it._runSeq = (it._runSeq || 0) + 1);
    it._done = false;   // 新一轮 run 重置幂等守卫（重试/磁盘挂起重跑都算新 run）
    it._transcribed = false; it._summarized = false;   // P1-8：防重复标记随新 run 清零，本轮 done 后 main 写回本体
    it.status = 'downloading'; it._watchdogRetry = false; // 复审第二批 P2：每日预算只计订阅检查/回溯清单请求（main checkAllSubs/recordCheck），下载任务不占检查预算——回溯入队 100 个任务曾把当日订阅检查全挡掉
    it._startedAt = Date.now();   // 看门狗：总时长基准（恢复的重试任务重新计时）
    it._lastOutput = Date.now();  // 看门狗：无输出判定基准
    it._probing = true;           // B 级探测阶段文案：还没拿到真实进度时任务卡显示「正在读取视频信息」（_runDirectDownload 入口清除）
    if (!Array.isArray(it._files)) it._files = [];   // 本次尝试产出的文件清单（跨重试累积；重试时引擎会跳过已存在文件）
    it._lineBufs = { out: '', err: '' };   // P2（第三批⑥）：引擎输出行缓冲（stdout/stderr 分开，见 parseOutput）
    this.active++;
    it._wasActive = true;
    const done = (status, extra = {}) => {
      if (!it._wasActive) return;   // 旧 run 的迟到事件（重试/磁盘挂起已把 _wasActive 置 false）
      if (it._done) return;         // 幂等守卫（#20）：spawn 的 error+close 双触发只算一次
      it._done = true;
      it.status = status;
      const isOk = status === 'done' || status === 'partial';   // A2：partial 算成功落账（部分文件已入库），但不算完整完成
      if (isOk) it._doneAt = Date.now();   // 完成时间戳：bridge /status「今日完成」统计用
      if (isOk) it._watchdogRetries = 0;   // 成功即清零看门狗重试计数（避免历史失败拖累后续重试额度）
      Object.assign(it, extra);
      // V07-10b：失败 reason → 分类（net/auth/risk/disk/other），UI 显分类徽标+建议；同源 failkind
      if (it.error && !isOk) { try { it.errorKind = failkind.classifyFail(it.error).kind; } catch (e) {} }
      else if (isOk && it.errorKind !== undefined) delete it.errorKind;   // 重试成功清旧分类
      if (status === 'done') {
        // 归档文本化 S2：X 推文 metadata json → note.md（在 onDone/来源索引前写，失败不阻塞）
        try { this._writeXNoteMd(it); } catch (e) { console.warn('[queue] X note hook fail:', e.message); }
      }
      // 复审第二批 P2：部分失败（error/held 但已有产出）同样回调落账——main 只把
      // 对账命中的已产出条目记 known，失败条目不记、下轮检查单独 fresh 重入队，
      // 不再整批陪跑无限循环。无产出的失败不回调（无账可落）。
      const hasProduced = producedFiles(it._files).length > 0
        || (Array.isArray(it._producedIds) && it._producedIds.length > 0);
      if ((isOk || hasProduced) && this.onDone) {
        try { this.onDone(it); } catch (e) { console.warn('[queue] onDone hook fail:', e.message); }   // 来源索引（媒体库溯源用）
      }
      // P2（第三批⑦）：终态回调（main 据此给未记账条目记失败尝试/退避）。
      // held 是冷却挂起不是终态、任务还会自动续跑，不触发——否则熔断一轮
      // 就把条目尝试账打满。onDone 先行记账，onTerminal 只算未记账部分。
      if (['done', 'partial', 'error'].includes(status) && this.onTerminal) {
        try { this.onTerminal(it); } catch (e) { console.warn('[queue] onTerminal hook fail:', e.message); }
      }
      if (status === 'done' && AUTO_CBZ) {   // partial 不打包漫画册（不完整图集，补齐后重试成功时触发）
        this._maybeCbz(it).catch(e => console.warn('[queue] cbz fail:', e.message));   // 异步打包，不阻塞队列补位
      }
      if (isOk && MEDIA_LIB) {   // 批次⑥ sidecar（partial 已产出视频同样写，sidecar 已存在不覆盖，补齐重试安全）：失败只告警，绝不影响下载本体/记账
        try { this._maybeMediaLib(it); } catch (e) { console.warn('[queue] medialib fail:', e.message); }
      }
      if (isOk && DANMAKU) {   // 批次⑦ 弹幕 ASS（partial 同样拉，删帖后不可补采）：异步拉取，失败只告警不影响下载
        this._maybeDanmaku(it).catch(e => console.warn('[queue] danmaku fail:', e.message));
      }
      this.active = Math.max(0, this.active - 1);
      it._wasActive = false;
      this.tick();
      this.push();
    };

    const args = this.buildArgs(it);
    if (it.engine === 'direct') return this.runDirect(it, done, seq);   // 直连引擎无子进程，独立执行路径
    if (it.engine === 'article') return this.runArticle(it, done, seq); // 文章引擎同 direct：进程内执行
    if (!args) return done('error', { error: '不支持的引擎: ' + it.engine });

    // 浏览器登录态预警：选了浏览器且（未安装/正在运行）就提前口头提示——
    // 未装的任务照样会失败，正在运行 gallery-dl 会静默回落游客态，都等引擎报错就太晚了。
    // 放在 spawn 之前但不阻塞热路径（检测是一次 tasklist，几十毫秒）；direct/article 不用 cookieArgs 不检测
    if (COOKIE_BROWSER && !guestDownloadActive(it)) {   // 游客态不读浏览器登录态，无需预警
      const cbw = cookieBrowserWarning(COOKIE_BROWSER);
      if (cbw && warnOnce(cbw) && this.onWarn) { try { this.onWarn(cbw); } catch (e) {} }
    }

    fs.mkdirSync(OUTDIR, { recursive: true });
    // 编码：两引擎本体已强制 UTF-8（yt-dlp --encoding / gallery-dl --config），但 ffmpeg/OS 层
    // 的中文报错仍可能吐 GBK 字节 → TolerantDecoder：UTF-8 严格优先，非法序列整流回退 GBK（#46⑤）
    const decOut = new TolerantDecoder();
    const decErr = new TolerantDecoder();
    const child = procreg.register(this._spawnImpl ? this._spawnImpl(args.exe, args.args, { windowsHide: true }) : spawn(args.exe, args.args, { windowsHide: true }));
    it._child = child;

    // #70① 下载中每 30 秒查一次磁盘：写满前主动挂起（杀进程树防半截文件），空间恢复后在 wakeHeld 回队
    // 外部同一定时器顺带跑看门狗——总时长超限/连续无输出即杀进程标 error，防引擎挂死永久占用队列
    it._diskTimer = setInterval(() => {
      if (seq !== it._runSeq || it.status !== 'downloading') { clearInterval(it._diskTimer); it._diskTimer = null; return; }
      // 🔴#4：spawn 路径先查目标文件是否仍在增长（限速/后期合并的「无声干活」期）
      this._touchOutputIfGrew(it, it._destPath || it.filePath);
      const wdReason = this._watchdogReason(it);
      if (wdReason) { this._watchdogFail(it, wdReason, seq, () => killTree(child)); return; }
      if (diskLow()) {
        this._trackDying(it); killTree(child);
        it.status = 'held';
        it._diskHeld = true;
        it.error = '磁盘空间不足（剩余 ' + freeMB() + ' MB），已暂停——清理空间后自动继续';
        this.active = Math.max(0, this.active - 1);
        it._wasActive = false;
        clearInterval(it._diskTimer); it._diskTimer = null;
        this.tick(); this.push();
      } else if (quotaFull()) {   // V07-02 W3：配额超限，409 语义保留任务
        killTree(child);
        it.status = 'held';
        it._quotaHeld = true;
        it.error = QUOTA_HELD_MSG;
        this.active = Math.max(0, this.active - 1);
        it._wasActive = false;
        clearInterval(it._diskTimer); it._diskTimer = null;
        this.tick(); this.push();
      }
    }, 30 * 1000);
    const clearDiskTimer = () => { if (it._diskTimer) { clearInterval(it._diskTimer); it._diskTimer = null; } };

    child.stdout.on('data', d => this.parseOutput(it, decOut.decode(d, { stream: true }), 'out'));
    child.stderr.on('data', d => this.parseOutput(it, decErr.decode(d, { stream: true }), 'err'));
    child.on('error', e => {
      if (seq !== it._runSeq) return;   // 旧 run 的 spawn 错误事件，新 run 已接管
      // 引擎文件缺失（首启在线引导还没下载完 / 杀软误删）→ 给出可行动的提示而非裸 ENOENT
      clearDiskTimer();
      const msg = /ENOENT|spawn/i.test(String(e)) && !fs.existsSync(args.exe)
        ? '下载引擎尚未就绪（首次运行需联网自动下载，几十秒后重试即可；若反复出现请检查杀毒软件是否拦截）'
        : String(e);
      done('error', { error: msg });
    });
    child.on('close', code => {
      if (seq !== it._runSeq) return;   // 旧 run 的进程退出事件——不得清新一轮的 _diskTimer、不得判结果
      clearDiskTimer();
      this.flushOutput(it);   // P2（第三批⑥）：末行无换行时行缓冲里还压着半行（常是 filepath），判结果前先冲刷
      if (!it._wasActive || it.status === 'canceled') return;   // 幂等守卫（含 cancel 后的 close）
      if (code === 0) {
        strategy.reportSuccess(it.url);
        done('done', { progress: 100, filePath: it.filePath });
      } else if (guestFallbackEligible(it, it.error, hasAuthAvailable(it.url))) {
        // 游客态失败 → 回落登录态重试一次（年龄门/会员/私密条目）：
        // 不喂熔断、不落终态账，产出保留（引擎跳过已存在文件续下）；
        // 登录态再失败才走下方常规终态处置。
        it._guestFallbackUsed = true;
        it._forceAuthRetry = false;   // 强制标志已兑现为登录态重跑
        it.status = 'queued';
        it.error = null;
        it.progress = 0;
        this.active = Math.max(0, this.active - 1);
        it._wasActive = false;
        this.tick();
        this.push();
      } else {
        const rate = isRateLimitError(it.error);
        const st = feedBreaker(it.url, it.error);   // P2：非风控失败（删帖/404）不喂熔断
        const breakerNow = st.fed && strategy.isBreakered(it.url);
        // Cookie 文件锁错误优先翻译成人话（translateCookieError 已附带原文）；风控/限流标记照旧叠加
        const base = translateCookieError(it.error) || it.error || ('引擎退出 code=' + code);
        const msg = (rate ? '[风控/限流] ' : '') + base;
        // 复审第二批 P2：range 一条 404 曾让全批 error、已产出条目每轮重复入队。
        // 有产出且未触发熔断 → partial 终态：已产出记 known（onDone 对账），
        // 未产出条目下轮检查单独 fresh 重入队；error 文案显形失败原因。
        // 熔断中保持 held 等冷却自动重试（产出同样已落账，不重复记）。
        const producedN = producedFiles(it._files).length;   // P1① 只有临时分片判 error 可重试，不判 partial
        if (!breakerNow && producedN > 0) {
          done('partial', {
            error: (msg + '（已产出 ' + producedN + ' 个文件已入库记账，未完成条目将在下轮订阅检查时单独重试）').slice(0, 300),
            level: st.level, fileCount: producedN,
          });
        } else {
          done(breakerNow ? 'held' : 'error', {
            error: msg.slice(0, 300),
            level: st.level
          });
        }
      }
    });
  }

  // 图站任务产物 → CBZ（#37）：打包核心已抽到 lib/cbz.js（任务联动与媒体库手动成册共用）。
  // 这里只保留任务侧职责：从本次产出文件里选「图片最多的目录」（阈值判定在 cbz.pickImageDir），
  // 带上任务元数据打包成平级 <目录名>.cbz（内含 ComicInfo.xml）。0 依赖、失败静默（不影响下载结果）
  async _maybeCbz(it) {
    try {
      // #32：direct 引擎的小红书图组任务也会产出图片目录，与 gallery-dl 同样联动 CBZ 打包
      if (!['gallery-dl', 'direct'].includes(it.engine)) return;
      const best = cbz.pickImageDir(it._files);
      if (!best) return;
      const r = await cbz.makeCbzFromDir(best, {
        title: path.basename(best),
        series: path.basename(best),
        writer: it.uploader || null,      // uploader 可得则写进 ComicInfo（Writer 字段）
        web: it.url || null,              // 来源 URL（ComicInfo Web 字段）
        date: it.addedAt || Date.now(),   // Year/Month 取任务入队时间
      }, { forbidDirs: [OUTDIR] });   // P3：产出直落下载根时不把整根打包
      if (r.ok && r.cbz) {
        it.cbz = r.cbz;
        if (!r.skipped && this.onCbz) { try { this.onCbz(it, r.cbz); } catch (e) {} }   // 幂等命中的已存在册子不重复播报
        this.push();
      }
    } catch (e) { console.warn('[queue] cbz:', e.message); }
  }

  // 批次⑥ 媒体库 sidecar：每个产出视频写同名 .nfo + 封面复制 -poster/-fanart。
  // meta 优先 info JSON（简介/标签/发布时间），缺失回落任务标题/UP主/URL；
  // 封面按 [id] 对账 _coverFiles，单视频任务回落 coverPath。已存在 sidecar 不覆盖。
  _maybeMediaLib(it) {
    if (it._audio) return;   // 纯音频不写 movie nfo
    const videos = medialib.pickVideoFiles(producedFiles(it._files));
    for (const v of videos) {
      let info = null;
      const infoPath = matchInfoForFile(v, it._infoFiles);
      if (infoPath) { try { info = JSON.parse(fs.readFileSync(infoPath, 'utf-8')); } catch (e) { info = null; } }
      const meta = medialib.metaFromInfo(info, {
        title: it.title && !/^https?:\/\//i.test(it.title) ? it.title : path.basename(v).replace(/\.[^.]+$/, ''),
        uploader: it.uploader || '',
        sourceUrl: it.url || '',
        dateAdded: Date.now(),
      });
      const cover = matchCoverForFile(v, it._coverFiles) || (videos.length === 1 ? it.coverPath : null);
      const r = medialib.writeSidecars({ videoPath: v, meta, coverPath: cover && fs.existsSync(cover) ? cover : null });
      if (r.written.length) console.log('[queue] medialib sidecars:', r.written.map(f => path.basename(f)).join(', '));
      if (r.errors && r.errors.length) {   // P2 sidecar 写失败不得静默（任务 done 不等于 sidecar 齐）
        it._mediaLibErrors = (it._mediaLibErrors || []).concat(r.errors);
        console.warn('[queue] medialib sidecar 失败:', r.errors.map(e => path.basename(e.path) + ': ' + e.error).join('; '));
      }
    }
  }

  // 批次⑦ B站弹幕 → {视频文件名}.zh-CN.default.ass（播放器/Emby 字幕轨自动加载）。
  // 仅 bilibili 视频任务；bvid 从 URL 或文件名 [BV..] 取，分P 从文件名 _pN / URL ?p= 取。
  // 已有 .ass 不覆盖（用户可能自备）；拉取失败静默告警，下载结果不受影响。
  async _maybeDanmaku(it) {
    if (it._audio) return;
    if (!/bilibili\.com/i.test(it.url || '') && !/BV[0-9A-Za-z]{10}/.test((it._files || []).join(' '))) return;
    const videos = medialib.pickVideoFiles(producedFiles(it._files));
    for (const v of videos) {
      const bvid = danmaku.bvidOf(it.url) || danmaku.bvidOf(path.basename(v));
      if (!bvid) continue;
      const dest = danmaku.assPathFor(v);
      if (fs.existsSync(dest)) continue;
      const page = danmaku.pageOf(path.basename(v)) || danmaku.pageOf(it.url) || 1;
      const r = await danmaku.fetchDanmakuAss({ bvid, page, cookiePath: guestDownloadActive(it) ? null : COOKIE });   // 游客态任务弹幕也不带登录 cookie（保号）
      if (!r || !r.ass) { console.warn('[queue] danmaku skip:', bvid, 'p' + page, (r && r.reason) || ''); it._danmakuErrors = (it._danmakuErrors || []).concat([{ bvid, page, error: (r && r.reason) || '弹幕拉取失败' }]); continue; }
      try { fs.writeFileSync(dest, r.ass, 'utf-8'); }
      catch (e) {   // P2 写盘失败逐文件隔离显形，不抛穿整批、不静默当成功
        it._danmakuErrors = (it._danmakuErrors || []).concat([{ bvid, page, error: String((e && e.message) || e) }]);
        console.warn('[queue] danmaku 写盘失败:', path.basename(dest), e.message);
        continue;
      }
      console.log('[queue] danmaku ass:', path.basename(dest), r.count + '条', r.dropped ? ('轨道满丢弃' + r.dropped) : '');
    }
  }

  buildArgs(it) {
    const ytdlp = pick(exe('yt-dlp'));
    const gdl = pick(exe('gallery-dl'));
    if (it.engine === 'direct' || it.engine === 'article') return null;   // 进程内引擎不走 spawn（run 已提前分流），防误用
    if (it.engine === 'yt-dlp') {
      // 媒体库物理目录：{站点}/{UP主}/{标题} [id].ext（与 gallery-dl 的 bilibili/{作者}/ 结构对齐）
      const site = /bilibili\.com/i.test(it.url) ? 'bilibili'
        : /youtube\.com|youtu\.be/i.test(it.url) ? 'youtube'
        : /douyin\.com|iesdouyin/i.test(it.url) || it._infoJson ? 'douyin' : 'other';
      const outTpl = path.join(OUTDIR, site, '%(uploader|Unknown)s', '%(title)s [%(id)s].%(ext)s');
      // ffmpeg 可能尚未就绪（首启在线引导下载中）→ 降级为单文件流，不合并、不抽轨，保住可用性
      const hasFfmpeg = fs.existsSync(pick(exe('ffmpeg')));
      // 功能⑦：抖音捕获路径——info JSON 模式（capture 层现取的带时效信息，yt-dlp 只负责选档下载）。
      // 图集 playlist 不传 -f/-S（图片 entry 无 av 格式可选，加了反而报错），视频照常组合选档
      if (it._infoJson) {
        const argsIj = [
          '--ignore-config',   // 隔离用户默认 yt-dlp 配置（cookies 等）；显式 --config-location 代理文件照常
          ...(it._infoPlaylist ? [] : ['-f', it._audio ? 'bestaudio/best' : (!hasFfmpeg ? 'b' : 'bv*[vcodec^=avc1]+ba[acodec^=mp4a]/bv*+ba/b'),
            '-S', it._audio ? 'abr' : 'res:1080',
            '--merge-output-format', 'mp4']),
          ...(hasFfmpeg && !it._infoPlaylist ? ['--ffmpeg-location', pick(exe('ffmpeg'))] : []),
          '-o', outTpl,
          ...(it._infoPlaylist ? [] : coverArgs(OUTDIR)),
          ...(MEDIA_LIB && !it._infoPlaylist ? infoJsonArgs(OUTDIR) : []),
          '--newline', '--windows-filenames',
          '--no-playlist',   // info JSON 单帖语义；playlist 的逐图下截不靠 --playlist-items
          '--encoding', 'utf-8',
          '--mtime',
          '--print', 'after_move:filepath',
          ...metaPrintArgs(),
        ];
        argsIj.push(...ytDlpProxyArgs(PROXY, COOKIE ? path.dirname(COOKIE) : null));
        if (RATE_LIMIT > 0) argsIj.push('--limit-rate', Math.floor(RATE_LIMIT / (1024 * 1024)) + 'M');
        argsIj.push('-P', OUTDIR, '--load-info-json', it._infoJson);
        return { exe: ytdlp, args: argsIj };
      }
    const args = [
        '--ignore-config',   // 隔离用户默认 yt-dlp 配置（cookies 等，游客态漏登录态）；显式 --config-location 照常
        '-f', it._audio ? 'bestaudio/best' : (!hasFfmpeg ? 'b' : 'bv*[vcodec^=avc1]+ba[acodec^=mp4a]/bv*+ba/b'),
        '-S', it._audio ? 'abr' : 'res:1080',
        '--merge-output-format', 'mp4',
        ...(hasFfmpeg ? ['--ffmpeg-location', pick(exe('ffmpeg'))] : []),
        '-o', outTpl,
        ...coverArgs(OUTDIR),
        ...(MEDIA_LIB ? infoJsonArgs(OUTDIR) : []),
        '--newline', '--windows-filenames',
        // 功能⑨ 分P挑选：指定项时必须去掉 --no-playlist（否则只下第一项）；未指定保持单帖语义
        ...(it._playlistItems ? ['--playlist-items', String(it._playlistItems)] : ['--no-playlist']),
        '--concurrent-fragments', '4',   // DASH 分段 4 路并行（B站/YouTube 视频皆分段下发），实测提速 2~4 倍
        '--encoding', 'utf-8',   // 管道默认 ANSI(GBK)，韩文/emoji 等字符直接丢——强制 UTF-8 保住完整文件名
        '--mtime',   // 用 HTTP Last-Modified 设文件时间＝发帖时间，媒体库才能按帖子发布时间排序
        '--print', 'after_move:filepath',
        ...metaPrintArgs(),
    ];
      // 仅音频模式（转写/听播客场景）：ffmpeg 抽轨转 mp3（无 ffmpeg 时降级下 bestaudio 原格式）
      if (it._audio && hasFfmpeg) args.push('-x', '--audio-format', 'mp3', '--audio-quality', '5');
      // 随视频下载字幕（转写替代/辅助）：优先中文，AI 自动字幕也收；拿不到不阻塞下载
      if (it._subs) args.push('--write-subs', '--write-auto-subs', '--sub-langs', 'zh.*,zh,en.*', '--convert-subs', 'srt');
      const st = strategy.forUrl(it.url);
      // 注意：yt-dlp 裸 --sleep 有歧义（ambiguous），必须用 --sleep-interval；gallery-dl 才用 --sleep
      if (st.sleep > 0) args.push('--sleep-interval', String(st.sleep), '--sleep-requests', String(Math.max(1, st.sleep)));
      // 下载限速（设置页可调，0=不限）；--limit-rate 接受 4.2M 这类后缀
      if (RATE_LIMIT > 0) args.push('--limit-rate', Math.floor(RATE_LIMIT / (1024 * 1024)) + 'M');
      args.push(...ytDlpProxyArgs(PROXY, COOKIE ? path.dirname(COOKIE) : null));   // YouTube 等被墙站点走用户代理（带凭据走配置文件不进 argv）
      if (!guestDownloadActive(it)) args.push(...cookieArgs());   // 公开收藏夹游客态：不带登录 cookie
      // B站 线路/CDN 手动选线（#15）：选中非自动时透传 --extractor-args "bilibili:cdn=<线路>"。
      // 当前 yt-dlp(2026.08.19) 的 bilibili 提取器未注册 cdn extractor-arg，属前向兼容钩子——
      // 引擎仅告警忽略、不影响下载；待上游/分支支持后无需改码即生效。
      if (BILI_LINE && site === 'bilibili') args.push('--extractor-args', 'bilibili:cdn=' + BILI_LINE);
      args.push('-P', OUTDIR, it.url);
      return { exe: ytdlp, args };
    }
    if (it.engine === 'gallery-dl') {
      const st = strategy.forUrl(it.url);
      const args = [...gdlBaseArgs(guestDownloadActive(it)), '-d', OUTDIR, '--windows-filenames'];
      // 归档文本化 S2：X(twitter/x.com) 任务额外写 metadata json（含 content 正文），
      // done 后由 _writeXNoteMd 汇总成目录级 note.md 接入全文索引/AI。其他站点不开，避免 json 噪音。
      if (/twitter\.com|x\.com/i.test(it.url)) args.push('--write-metadata');
      if (st.sleep > 0) args.push('--sleep', String(st.sleep));
      if (it._range) args.push('--range', it._range);
      args.push(...gdlProxyArgs(PROXY, COOKIE ? path.dirname(COOKIE) : null));
      if (!guestDownloadActive(it)) args.push(...cookieArgs());   // 公开收藏夹游客态：不带登录 cookie/token
      args.push(it.url);
      return { exe: gdl, args };
    }
    return null;
  }

  // P1-7 本轮 run 是否仍有效：序号未被 cancel 作废、仍占并发槽、状态仍 downloading、
  // 且任务还在队列里（remove 后本体对象仍被闭包引用，不得复活）。探测/capture 回调与
  // 下载入口统一过此闸——取消/忽略/删除/磁盘挂起后迟到结果一律丢弃，不落盘不占槽。
  _isLive(it, seq) {
    return seq === it._runSeq && it._wasActive && it.status === 'downloading' && !it._removed;
  }

  // 直连引擎：directprobe 隐藏窗口现取 CDN 直链（带签名/时效，每次运行必须现取）→ Node 流式下载。
  // 无子进程：看门狗/磁盘巡检用 destroy 请求代替 killTree；取消走 cancel 里的 _directReq 分支。
  // #32 免嗅探直落：任务带 _directPayload（受控浏览器/一键归档截获的带签名直链）时跳过探测，
  // 耗时从 20-30 秒降为 0 秒；支持视频单文件与图文多图两种落盘形态
  runDirect(it, done, seq) {
    const electron = require('electron');
    const dp = require('./directprobe');
    it._lastOutput = Date.now();
    // 磁盘/看门狗巡检（与 spawn 路径同节奏 30s，逻辑一致）
    it._diskTimer = setInterval(() => {
      if (seq !== it._runSeq || it.status !== 'downloading') { clearInterval(it._diskTimer); it._diskTimer = null; return; }
      const wdReason = this._watchdogReason(it);
      if (wdReason) { this._watchdogFail(it, wdReason, seq, () => { if (it._directReq) { try { it._directReq.destroy(); } catch (e) {} } }); return; }
      if (diskLow()) {
        if (it._directReq) { try { it._directReq.destroy(); } catch (e) {} }
        it.status = 'held';
        it._diskHeld = true;
        it.error = '磁盘空间不足（剩余 ' + freeMB() + ' MB），已暂停——清理空间后自动继续';
        this.active = Math.max(0, this.active - 1);
        it._wasActive = false;
        clearInterval(it._diskTimer); it._diskTimer = null;
        this.tick(); this.push();
      } else if (quotaFull()) {   // V07-02 W3：配额超限，409 语义保留任务
        if (it._directReq) { try { it._directReq.destroy(); } catch (e) {} }
        it.status = 'held';
        it._quotaHeld = true;
        it.error = QUOTA_HELD_MSG;
        this.active = Math.max(0, this.active - 1);
        it._wasActive = false;
        clearInterval(it._diskTimer); it._diskTimer = null;
        this.tick(); this.push();
      }
    }, 30 * 1000);
    const clearDiskTimer = () => { if (it._diskTimer) { clearInterval(it._diskTimer); it._diskTimer = null; } };

    const fail = (msg) => {
      clearDiskTimer();
      if (it._directReq) { try { it._directReq.destroy(); } catch (e) {} it._directReq = null; }
      if (seq !== it._runSeq || !it._wasActive || it.status === 'canceled') return;
      const st = feedBreaker(it.url, msg);   // P2：同 spawn 路径，非风控不喂熔断
      done(st.fed && strategy.isBreakered(it.url) ? 'held' : 'error', { error: String(msg).slice(0, 300), level: st.level, errCode: errCodeOf(msg) });
    };

    // 免嗅探直落：载荷里已有截获直链/图组，直接进入下载（载荷时效签名是现取的，绝不复用旧值）
    // P2（夜审计漏下④）：载荷时效闸——排队/熔断挂起久了签名链已过期，
    // 超过 30 分钟的载荷丢弃改走页面现取（无页面身份则如实失败，不拿
    // 过期链反复打 CDN）。存量任务无时效戳按过期处理（宁可现取）。
    const DIRECT_PAYLOAD_TTL_MS = 30 * 60 * 1000;
    if (it._directPayload && !(it._directPayloadAt && Date.now() - it._directPayloadAt < DIRECT_PAYLOAD_TTL_MS)) {
      if (it._pageUrl) { it._directPayload = null; it._directPayloadAt = null; }
      else return fail('直链载荷已过期且无页面链接可重新解析——请回到原页面重新点归档');
    }
    const p = it._directPayload;
    if (p && (p.directUrl || (Array.isArray(p.directUrls) && p.directUrls.length))) {
      const r = {
        ok: true,
        site: p.site || dp.siteOf(it._pageUrl || it.url),
        // kind：images（图组）/ audio（V09-04 播客音频直链）/ video（默认）
        kind: p.kind === 'images' ? 'images' : (p.kind === 'audio' ? 'audio' : 'video'),
        url: p.directUrl || (Array.isArray(p.directUrls) ? p.directUrls[0] : null),
        urls: Array.isArray(p.directUrls) ? p.directUrls : null,
        imageItems: Array.isArray(p.imageItems) ? p.imageItems : null,
        title: p.title || it.title || null,
        uploader: p.uploader || null,
        vid: p.vid || null,
        headers: p.headers || {},
      };
      return this._runDirectDownload(it, done, seq, r, dp, fail, clearDiskTimer);
    }

    // 功能⑦（抖音捕获）：视频直链/短链先走隐形窗 hook detail API → info JSON → yt-dlp 引擎重入
    // （与 HLS 转引擎同款模式）；skip（图集/直播/非视频链接）或捕获失败回落 directprobe 截流。
    // 订阅批量场景的风控节奏由 subs 错峰闸（checkGapMs）兜底，此处不再加频控。
    if (dp.siteOf(it._pageUrl || it.url) === 'douyin' && !it._directPayload) {
      const dyc = require('./douyincapture');
      const tmpDir = path.join(electron.app ? electron.app.getPath('userData') : require('os').tmpdir(), 'work', 'douyin');
      let dyNote = '';   // 捕获层判定需要登录时，最终失败文案带上引导（正常下载/回落成功不出现）
      const fallbackProbe = () => dp.probe(it._pageUrl || it.url, { electron }).then(r2 => {
        if (!this._isLive(it, seq)) return;   // P1-7：探测期间取消/忽略/删除/挂起 → 丢弃
        if (!r2 || r2.ok === false || r2.error) return fail(((r2 && r2.error) || '探测失败') + dyNote);
        if (r2.kind === 'video' && r2.url && /\.m3u8/i.test(r2.url)) {
          it.engine = 'yt-dlp';
          if (r2.title && (/^https?:\/\//i.test(it.title || '') || !it.title)) it.title = r2.title;
          clearDiskTimer();
          it._wasActive = false; it._done = true;
          this.active = Math.max(0, this.active - 1);
          setTimeout(() => { if (seq === it._runSeq && it.status === 'downloading' && it._wasActive === false && !it._removed) this.run(it); }, 50);
          return;
        }
        this._runDirectDownload(it, done, seq, r2, dp, fail, clearDiskTimer);
      }).catch(e => fail(e && e.message || e));
      // 夜审计④ 页面身份现取，不用过期直链
      dyc.captureToInfoFile(it._pageUrl || it.url, { electron, tmpDir }).then(r => {
        if (!this._isLive(it, seq)) return;   // P1-7：旧 run/已取消的捕获晚到，丢弃
        if (r && r.ok) {
          it.engine = 'yt-dlp';
          it._infoJson = r.infoPath;
          it._infoPlaylist = !!r.isPlaylist;
          if (r.title && (/^https?:\/\//i.test(it.title || '') || !it.title)) it.title = r.title;
          if (r.uploader && !it.uploader) it.uploader = r.uploader;
          clearDiskTimer();
          it._wasActive = false; it._done = true;
          this.active = Math.max(0, this.active - 1);
          setTimeout(() => { if (seq === it._runSeq && it.status === 'downloading' && it._wasActive === false && !it._removed) this.run(it); }, 50);
          return;
        }
        if (r && r.gone) return fail(r.error || '作品不可见（已被发布者删除）');   // GONE 语义：不再回落截流
        if (r && r.needLogin) dyNote = '（抖音需登录：设置 → 本土平台受控浏览器 → 打开抖音，登录一次后高清捕获自动生效）';
        return fallbackProbe();   // 失败/skip：回落截流通道
      }).catch(() => fallbackProbe());
      return;
    }

    dp.probe(it._pageUrl || it.url, { electron }).then(r => {   // 夜审计④ 同上
      if (!this._isLive(it, seq)) return;   // P1-7：旧 run/已取消的探测晚到，丢弃
      if (!r || r.ok === false || r.error) return fail((r && r.error) || '探测失败');
      if (r.kind === 'video' && r.url && /\.m3u8/i.test(r.url)) {
        // 2026-11-29 功能⑧（HLS）：分段流不再拒绝——转 yt-dlp 引擎重跑（generic extractor 原生支持 HLS，
        // ffmpeg 合并 ts 分段；--concurrent-fragments 4 已在 buildArgs）。
        // 引擎切换用 run 重入：旧 run 计数/守卫先按 done() 同款回退，新 run 重新维护
        it.engine = 'yt-dlp';
        if (r.title && (/^https?:\/\//i.test(it.title || '') || !it.title)) it.title = r.title;
        clearDiskTimer();
        it._wasActive = false; it._done = true;
        this.active = Math.max(0, this.active - 1);
        setTimeout(() => { if (seq === it._runSeq && it.status === 'downloading' && it._wasActive === false && !it._removed) this.run(it); }, 50);
        return;
      }
      this._runDirectDownload(it, done, seq, r, dp, fail, clearDiskTimer);
    }).catch(e => fail(e && e.message || e));
  }

  // 归档文本化 T1：小红书笔记写 note.md（Obsidian 友好 YAML frontmatter）。
  // 仅 xiaohongshu 站点 + payload 带 noteText 时写；文案缺失不阻塞归档主流程（只写标题/链接/时间）。
  // 视频：dest 是 .mp4 文件 → 同级同名 .md；图组：dest 是目录 → 目录内 note.md（同作者多帖不冲突）。
  _writeNoteMd(it, dest, r, p) {
    if (r.site !== 'xiaohongshu' || !p || !p.noteText) return null;
    try {
      const mdPath = r.kind === 'images'
        ? path.join(dest, 'note.md')
        : dest.replace(/\.mp4$/i, '.md');
      const esc = s => String(s == null ? '' : s).replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ').trim();
      let when = p.noteTime;
      if (when && typeof when === 'number') when = new Date(when > 1e12 ? when : when * 1000).toISOString();
      const lines = [
        '---',
        `title: "${esc(r.title || p.title || '')}"`,
        `author: "${esc(r.uploader || it.uploader || '')}"`,
        `url: "${esc(p.noteUrl || it.url || '')}"`,
        `date: "${esc(when || '')}"`,
        'source: xiaohongshu',
        '---',
        '',
        `# ${r.title || p.title || '小红书笔记'}`,
        '',
        String(p.noteText),
      ];
      fs.mkdirSync(path.dirname(mdPath), { recursive: true });
      fs.writeFileSync(mdPath, lines.join('\n'), 'utf-8');
      return mdPath;
    } catch (e) {
      console.warn('[queue] note.md 落盘失败（不影响媒体下载）:', e.message);
      return null;
    }
  }

  // 归档文本化 S2：X(twitter/x.com) 推文正文落 note.md。
  // gallery-dl 的 --write-metadata 给每个媒体写同名 .json（含 content/author/date/tweet_id）。
  // 这里在 done 后扫本次产出目录下的 *.json，按 tweet_id/content 去重，汇总成目录级 note.md。
  // 一条推文多图=多份重复 json，只写一条 note.md；json 保留（是 gallery-dl 标准元数据，不进媒体库）。
  // 失败/无正文不阻塞归档；只在 X 任务上跑（由调用点按 URL 判定）。
  _writeXNoteMd(it) {
    try {
      if (it.engine !== 'gallery-dl' || !/twitter\.com|x\.com/i.test(it.url || '')) return null;
      const files = Array.isArray(it._files) ? it._files : [];
      if (!files.length) return null;
      // 本次产出的目录集合（json 与媒体同目录；一条推文多图在同一目录）
      const dirs = new Set();
      for (const f of files) {
        try { if (fs.statSync(f).isFile()) dirs.add(path.dirname(f)); } catch (e) {}
      }
      let written = 0;
      for (const dir of dirs) {
        const jsons = fs.readdirSync(dir).filter(n => /\.json$/i.test(n));
        if (!jsons.length) continue;
        const seen = new Set();
        const notes = [];
        for (const jf of jsons) {
          let meta = null;
          try { meta = JSON.parse(fs.readFileSync(path.join(dir, jf), 'utf-8')); } catch (e) { continue; }
          const content = String(meta.content || '').trim();
          if (!content) continue;
          // 去重键：tweet_id 优先，退化用 content 前 200 字（多图同推文 content 一致）
          const key = meta.tweet_id ? ('id:' + meta.tweet_id) : ('txt:' + content.slice(0, 200));
          if (seen.has(key)) continue;
          seen.add(key);
          const author = meta.author && typeof meta.author === 'object'
            ? (meta.author.name || meta.author.nick || '') : String(meta.author || '');
          notes.push({ content, author, date: meta.date || '', url: meta.tweet_id ? ('https://x.com/i/status/' + meta.tweet_id) : '' });
        }
        if (!notes.length) continue;
        const esc = s => String(s == null ? '' : s).replace(/"/g, '\\"').replace(/[\r\n]+/g, ' ').trim();
        const lines = ['---', 'source: twitter', `count: ${notes.length}`, '---', ''];
        for (const n of notes) {
          lines.push(`## ${n.author ? '@' + n.author : '推文'}${n.date ? ' · ' + esc(String(n.date).slice(0, 10)) : ''}`);
          if (n.url) lines.push(`> ${n.url}`);
          lines.push('', n.content, '');
        }
        fs.writeFileSync(path.join(dir, 'note.md'), lines.join('\n'), 'utf-8');
        written++;
      }
      return written ? written : null;
    } catch (e) {
      console.warn('[queue] X note.md 落盘失败（不影响媒体下载）:', e.message);
      return null;
    }
  }

  // 直连下载公共段：站点归名 / vid / 目录拼装，按 kind 分流到单文件流式或图组批量下载
  _runDirectDownload(it, done, seq, r, dp, fail, clearDiskTimer) {
    if (!this._isLive(it, seq)) { clearDiskTimer(); return; }   // P1-7：入口统一查 status/_wasActive
    it._probing = false;   // 真实下载开始，任务卡的「正在读取视频信息」阶段文案撤掉
    const site = r.site || dp.siteOf(it._pageUrl || it.url) || 'other';
    // 内容 id：URL 里能抓就抓（媒体库溯源用），抓不到用任务 id 兜底
    const vid = r.vid || dp.vidOf(it._pageUrl || it.url) || it.id;
    const title = r.title || vid;
    it.title = title;                       // 探测/载荷拿到真实标题后回填任务卡
    if (r.uploader) it.uploader = r.uploader;
    if (site) it._site = site;              // 站点名（任务卡平台徽标展示用，随快照外发）
    const dest = dp.directOutPath({ outDir: OUTDIR, site, uploader: r.uploader, title, vid, kind: r.kind, url: r.url });
    // 归档文本化 T1：小红书文案落 note.md（在媒体下载前写，文案现成无需网络；失败不影响下载）
    this._writeNoteMd(it, dest, r, it._directPayload);
    // 请求头：默认与探测窗口同环境（CDN 防盗链对齐），载荷/探测结果显式带的 headers 优先
    const headers = Object.assign({
      'User-Agent': dp.UA_MOBILE,
      'Referer': site === 'xiaohongshu' ? 'https://www.xiaohongshu.com/'
        : site === 'weixin_channels' ? 'https://channels.weixin.qq.com/'
        : it.url,
    }, r.headers || {});

    if (r.kind === 'images' && Array.isArray(r.urls) && r.urls.length) {
      return this._downloadDirectImages(r.imageItems && r.imageItems.length ? r.imageItems : r.urls, dest, headers, it, done, seq, fail, clearDiskTimer);
    }
    if (!r.url) return fail('未取得媒体直链（载荷为空或探测未截获到流）');
    this._downloadDirectStream(r.url, dest, headers, it, seq, {
      onOk: () => {
        clearDiskTimer();
        it._directReq = null;
        if (!it._wasActive || it.status === 'canceled' || seq !== it._runSeq) return;
        const finalDest = it._directFinalPath || dest; if (!it._files.includes(finalDest)) it._files.push(finalDest);
        strategy.reportSuccess(it.url);
        done('done', { progress: 100, filePath: it._directFinalPath || dest, fileCount: 1 });
      },
      onErr: (msg) => fail(msg),
    });
  }

  // 单文件流式下载：跟随重定向（CDN 直链常 302）、进度回填、限速节流、看门狗喂活。
  // cbs.onOk/onErr 由调用方决定成败语义（视频=整体成败；图组=单张成败只计进度）。
  // onOk/onErr 均为一次性守卫：res 与 req 的 error 可能双触发（连接中断时双方都报错），
  // 不守卫会导致图组路径 next(i+1) 双跑（同一 fp 双写流有损坏风险）与 badN 虚计
  _downloadDirectStream(url, destPath, headers, it, seq, cbs) {
    let settled = false;   // 本条流的成败单次触发守卫
    const okOnce = () => { if (settled) return; settled = true; cbs.onOk(); };
    const errOnce = (msg) => { if (settled) return; settled = true; cbs.onErr(msg); };
    // 断点续传决策（一次性，作用于本次全部跳）：残件记账与本次起始 URL 同链
    // 才续，Range 头随每跳下发（CDN 直链常 302 到签名链，逐跳判断会丢）
    const resumeSeed = pickResumeSeed(destPath, url);
    const resetResumeSeed = () => { try { if (resumeSeed) { fs.unlinkSync(resumeSeed.file); fs.unlinkSync(resumeSeed.file + '.meta'); } } catch (e) {} };
    const reqHeaders = resumeSeed ? Object.assign({}, headers, { Range: 'bytes=' + resumeSeed.size + '-' }) : headers;
    // 复审 P1：每跳（含首跳与每次重定向）都过 netguard.guardedMediaGet——
    // 协议/host/DNS 解析全校验 + 钉已校验 IP，302 到内网或 DNS 重绑定在连接前拒。
    const doReq = async (u, redirects) => {
      if (redirects > 5) return errOnce('CDN 重定向次数过多');
      let failQuarantineRef = null;
      let req;
      try {
        req = await netguard.guardedMediaGet(u, { headers: reqHeaders }, res => {
        if (seq !== it._runSeq || it.status === 'canceled' || it.status === 'ignored' || it._removed) { res.resume(); return; }
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          return doReq(new URL(res.headers.location, u).href, redirects + 1);   // 3.5 相对重定向：location 为相对、u 为 base（旧版参数反了直接抛 Invalid URL）
        }
        // 断点续传判定：206 且 content-range 起始位/总量与残件记账吻合→追加
        // 续写；200（源忽略 Range）/416/不符→残件重置，本次全新下载。
        if (res.statusCode !== 200 && res.statusCode !== 206 && res.statusCode !== 416) { res.resume(); return errOnce('CDN 返回 HTTP ' + res.statusCode + '（直链可能已过期，重试会现取新链）'); }
        let total = parseInt(res.headers['content-length'] || '0', 10) || 0;
        let append = false;
        if (res.statusCode === 206) {
          const cr = /^bytes (\d+)-\d+\/(\d+)$/i.exec(String(res.headers['content-range'] || ''));
          if (resumeSeed && cr && Number(cr[1]) === resumeSeed.size && Number(cr[2]) === resumeSeed.meta.total) { total = Number(cr[2]); append = true; }
          else { res.resume(); resetResumeSeed(); return errOnce('CDN 返回 HTTP 206（续传起始位与残件记账不符，已重置——重试将全新下载）'); }
        } else if (res.statusCode === 416) {
          res.resume(); resetResumeSeed();
          return errOnce('CDN 返回 HTTP 416（残件超出源内容长度，已重置——重试将全新下载）');
        } else if (resumeSeed) {
          resetResumeSeed();   // 源忽略 Range 回 200：残件作废
        }
        // 3.5 写 .part 暂存：校验通过才原子 rename 到最终路径，半截文件隔离显形
        // P3（夜审计·订阅/队列③）：每尝试独立 .part 名——取消后立即重试时
        // 旧流的隔离 rename（out close 迟到）曾把新尝试正在写的同名 .part
        // 搬走成 .incomplete，新流落位失败/文件丢失。独立名后旧流只动自己
        // 的暂存文件；崩溃残留为 .part-<seq>-<rand>（isTempOutputFile 已认）。
        const partPath = destPath + '.part-' + seq + '-' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
        try {
          fs.mkdirSync(path.dirname(destPath), { recursive: true });
          if (append) fs.renameSync(resumeSeed.file, partPath);   // 残件就位续写
          else fs.writeFileSync(partPath, '');
          try { fs.writeFileSync(partPath + '.meta', JSON.stringify({ url, total })); } catch (e2) {}   // 记账随行：隔离时供下次续传判定
        } catch (e) {
          if (append) { append = false; try { fs.writeFileSync(partPath, ''); } catch (e2) {} }   // 残件被占/被清：降级全新
        }
        const out = fs.createWriteStream(partPath, { flags: append ? 'a' : 'w' });
        let got = append ? resumeSeed.size : 0;
        const quarantine = () => {
          const ts = Date.now();
          try { if (fs.existsSync(partPath)) fs.renameSync(partPath, destPath + '.incomplete-' + ts); } catch (e) {}
          try { if (fs.existsSync(partPath + '.meta')) fs.renameSync(partPath + '.meta', destPath + '.incomplete-' + ts + '.meta'); } catch (e) {}   // 记账随行
        };
        // 等写流真正关闭再隔离（createWriteStream 懒打开，立即 rename 会漏掉半截文件）
        const failQuarantine = (msg) => {
          if (settled) return;
          const done = () => { quarantine(); errOnce(msg); };
          if (out.closed) done();
          else { out.once('close', done); try { out.destroy(); } catch (e) { done(); } }
        };
        failQuarantineRef = failQuarantine;
        out.on('error', e => { req.destroy(); failQuarantine('写入文件失败: ' + e.message); });
        res.on('data', c => {
          if (seq !== it._runSeq || it.status === 'canceled' || it.status === 'ignored') { req.destroy(); return; }
          got += c.length;
          it._lastOutput = Date.now();   // 看门狗：收到数据 = 活着
          { const nowMs = Date.now();   // 直连速度：1s 窗口差分
            if (!it._spdT || nowMs - it._spdT >= 1000) { if (it._spdT) it.speed = ((got - (it._spdB || 0)) / ((nowMs - it._spdT) / 1000) / 1048576).toFixed(2) + 'MiB/s'; it._spdT = nowMs; it._spdB = got; } }
          if (total) it.progress = Math.min(99, Math.floor(got / total * 100));
          // 下载限速：每秒配额用完后暂停数据流，1 秒后恢复（1s 粒度对限速足够，不追求平滑）
          if (RATE_LIMIT > 0) {
            it._rateBytes = (it._rateBytes || 0) + c.length;
            if (it._rateBytes >= RATE_LIMIT && !it._ratePaused) {
              it._ratePaused = true;
              res.pause();
              setTimeout(() => {
                it._rateBytes = 0; it._ratePaused = false;
                if (seq === it._runSeq && it.status === 'downloading') { try { res.resume(); } catch (e) {} }
              }, 1000);
            }
          }
          this.pushThrottled();
        });
        res.on('error', e => failQuarantine('网络中断: ' + e.message));
        res.on('aborted', () => failQuarantine('网络中断: 响应被截断'));
        res.pipe(out);
        out.on('finish', () => {
          if (settled) { quarantine(); return; }
          // P1-7：取消/忽略/删除后不得 rename 落位（半截隔离，任务终态不被推翻）
          if (seq !== it._runSeq || it.status === 'canceled' || it.status === 'ignored' || it._removed) { quarantine(); return; }
          if (total && got !== total) { quarantine(); return errOnce('下载不完整: 收到 ' + got + '/' + total + ' 字节（半截已隔离）'); }
          try {
            let finalPath = destPath;
            if (fs.existsSync(destPath)) {
              const cur = fs.statSync(destPath).size;
              // P2：同大小 ≠ 同内容（源头换图/换视频同字节数）——比哈希，同内容才丢弃新下载，
              // 内容不同走 (2) 后缀保留两版，绝不静默保留旧版
              if (cur === got && sameFileHash(destPath, partPath)) { fs.unlinkSync(partPath); }
              else { const ext = path.extname(destPath); const base = destPath.slice(0, destPath.length - ext.length); let i = 1; while (fs.existsSync(finalPath)) finalPath = base + ' (' + (++i) + ')' + ext; fs.renameSync(partPath, finalPath); }
            } else fs.renameSync(partPath, finalPath);
            it._directFinalPath = finalPath;
          } catch (e) { quarantine(); return errOnce('落位失败: ' + e.message); }
          try { fs.unlinkSync(partPath + '.meta'); } catch (e) {}
          sweepResumeSeeds(destPath);   // 落位成功：全部续传现场清账
          okOnce();
        });
        });
      } catch (e) { return errOnce(e && e.message || String(e)); }
      // DNS 校验期间被取消/作废：连接已发出也立即掐断，不落盘（响应回调另有同款守卫）
      if (seq !== it._runSeq || it.status === 'canceled' || it.status === 'ignored' || it._removed) { try { req.destroy(); } catch (e) {} return; }
      req.on('error', e => {
        if (failQuarantineRef) failQuarantineRef('网络请求失败: ' + e.message);
        else errOnce('网络请求失败: ' + e.message);
      });
      req.setTimeout(20000, () => { req.destroy(new Error('CDN 连接超时')); });
      it._directReq = req;
    };
    doReq(url, 0);
  }

  // 图文图组串行下载：逐张写入 {destDir}/{01}.jpg…，全失败才算任务失败；
  // 部分成功即可入档（fileCount 如实记录）。完成由 AUTO_CBZ 联动 _maybeCbz 打包漫画册
  _downloadDirectImages(entries, destDir, headers, it, done, seq, fail, clearDiskTimer) {
    try { fs.mkdirSync(destDir, { recursive: true }); } catch (e) { return fail('创建图组目录失败: ' + e.message); }
    const items = (Array.isArray(entries) ? entries : []).map(x => typeof x === 'string' ? { url: x } : x).filter(x => x && x.url);
    const total = items.length;
    let okN = 0, badN = 0;
    const extOf = (u) => ((String(u).match(/\.(jpe?g|png|webp|gif|bmp|avif|heic|heif)(\?|!|$)/i) || [])[1] || 'jpg').toLowerCase();
    const sniffRename = (fp) => {
      try {
        const fd = fs.openSync(fp, 'r'); const b = Buffer.alloc(16); const n = fs.readSync(fd, b, 0, 16, 0); fs.closeSync(fd);
        let ext = null;
        if (n >= 3 && b[0] === 0xff && b[1] === 0xd8 && b[2] === 0xff) ext = 'jpg';
        else if (n >= 8 && b.subarray(0, 8).equals(Buffer.from([137,80,78,71,13,10,26,10]))) ext = 'png';
        else if (n >= 12 && b.toString('ascii',0,4) === 'RIFF' && b.toString('ascii',8,12) === 'WEBP') ext = 'webp';
        else if (n >= 12 && b.toString('ascii',4,8) === 'ftyp') {
          const brand = b.toString('ascii',8,12);
          if (/heic|heix|hevc|mif1|msf1/i.test(brand)) ext = 'heic';
          else if (/avif|avis/i.test(brand)) ext = 'avif';
        } else if (n >= 6 && /^GIF8[79]a/.test(b.toString('ascii',0,6))) ext = 'gif';
        if (!ext || fp.toLowerCase().endsWith('.' + ext)) return fp;
        const next = fp.replace(/\.[^.]+$/, '.' + ext);
        if (fs.existsSync(next)) return fp;
        fs.renameSync(fp, next);
        return next;
      } catch (e) { return fp; }
    };
    const next = (i) => {
      if (seq !== it._runSeq || it.status !== 'downloading' || it._removed) return;
      if (i >= total) {
        clearDiskTimer();
        it._directReq = null;
        if (!okN) return fail('全部图片下载失败（' + badN + '/' + total + '，防盗链或直链过期——重试会重新提取）');
        if (!it._files.includes(destDir)) it._files.push(destDir);
        strategy.reportSuccess(it.url);
        done(badN ? 'partial' : 'done', { progress: 100, filePath: destDir, fileCount: okN, failCount: badN, totalFiles: total });
        return;
      }
      const item = items[i];
      const base = String(i + 1).padStart(2, '0');
      let fp = path.join(destDir, base + '.' + extOf(item.fallbackUrl || item.url));
      const afterImage = () => {
        if (item.sniffExt) fp = sniffRename(it._directFinalPath || fp);
        if (!it._files.includes(fp)) it._files.push(fp);
        okN++; it.fileCount = okN;
        it.progress = Math.min(99, Math.floor(okN / total * 100));
        this.pushThrottled();
        if (!item.liveUrl) return next(i + 1);
        const livePath = path.join(destDir, base + '.mp4');
        this._downloadDirectStream(item.liveUrl, livePath, headers, it, seq, {
          onOk: () => { const lp = it._directFinalPath || livePath; if (!it._files.includes(lp)) it._files.push(lp); next(i + 1); },
          onErr: () => { badN++; next(i + 1); },
        });
      };
      this._downloadDirectStream(item.url, fp, headers, it, seq, {
        onOk: afterImage,
        onErr: () => {
          if (!item.fallbackUrl) { badN++; return next(i + 1); }
          this._downloadDirectStream(item.fallbackUrl, fp, headers, it, seq, {
            onOk: afterImage,
            onErr: () => { badN++; next(i + 1); },
          });
        },
      });
    };
    next(0);
  }

  // 文章引擎：lib/article.js 流水线进程内执行（隐藏窗口抓网页文章 → 4 件套归档）。
  // 无子进程：看门狗/磁盘巡检与 direct 路径同节奏；取消走 cancel 里的 _articleCtl 标记分支
  runArticle(it, done, seq) {
    it._articleCtl = { canceled: false };
    it._lastOutput = Date.now();
    // 磁盘/看门狗巡检（与 spawn/direct 路径同节奏 30s，逻辑一致）
    it._diskTimer = setInterval(() => {
      if (seq !== it._runSeq || it.status !== 'downloading') { clearInterval(it._diskTimer); it._diskTimer = null; return; }
      const wdReason = this._watchdogReason(it);
      if (wdReason) { this._watchdogFail(it, wdReason, seq, () => { if (it._articleCtl) { it._articleCtl.canceled = true; try { if (it._articleCtl.win) it._articleCtl.win.destroy(); } catch (e) {} } }); return; }
      if (diskLow()) {
        if (it._articleCtl) { it._articleCtl.canceled = true; try { if (it._articleCtl.win) it._articleCtl.win.destroy(); } catch (e) {} it._articleCtl = null; }
        it.status = 'held';
        it._diskHeld = true;
        it.error = '磁盘空间不足（剩余 ' + freeMB() + ' MB），已暂停——清理空间后自动继续';
        this.active = Math.max(0, this.active - 1);
        it._wasActive = false;
        clearInterval(it._diskTimer); it._diskTimer = null;
        this.tick(); this.push();
      } else if (quotaFull()) {   // V07-02 W3：配额超限，409 语义保留任务
        if (it._articleCtl) { it._articleCtl.canceled = true; try { if (it._articleCtl.win) it._articleCtl.win.destroy(); } catch (e) {} it._articleCtl = null; }
        it.status = 'held';
        it._quotaHeld = true;
        it.error = QUOTA_HELD_MSG;
        this.active = Math.max(0, this.active - 1);
        it._wasActive = false;
        clearInterval(it._diskTimer); it._diskTimer = null;
        this.tick(); this.push();
      }
    }, 30 * 1000);
    const clearDiskTimer = () => { if (it._diskTimer) { clearInterval(it._diskTimer); it._diskTimer = null; } };

    const fail = (msg, kind) => {
      clearDiskTimer();
      it._articleCtl = null;
      if (seq !== it._runSeq || !it._wasActive || it.status === 'canceled') return;
      // 删帖/付费墙/选不出正文 = 源头内容或版式问题，不是站点风控——不计熔断（P2-5），
      // 否则几篇被删文章就把整个站点打成冷却，后续正常文章全部误挂起
      if (kind === 'deleted' || kind === 'paywall' || kind === 'select') {
        return done('error', { error: String(msg).slice(0, 300) });
      }
      const st = feedBreaker(it.url, msg);   // P2：同上
      done(st.fed && strategy.isBreakered(it.url) ? 'held' : 'error', { error: String(msg).slice(0, 300), level: st.level });
    };

    article.fetchArticle({
      url: it.url,
      outDir: OUTDIR,
      cancel: it._articleCtl,
      // 进度回调：onProgress 百分比直接进进度条；任何回调都算「活着」（看门狗无输出判定）
      onProgress: (pct) => {
        if (seq !== it._runSeq) return;
        it._lastOutput = Date.now();
        it.progress = Math.min(99, Math.max(0, Math.round(pct)));
        this.pushThrottled();
      },
    }).then(r => {
      clearDiskTimer();
      it._articleCtl = null;
      if (seq !== it._runSeq || !it._wasActive || it.status === 'canceled') return;
      it.title = (r.meta && r.meta.title) || it.title;   // URL 占位标题换成文章真名
      it.filePath = r.dir;                               // 指向文章目录（📂 打开所在文件夹）
      it.fileCount = r.fileCount;
      if (!it._files.includes(r.dir)) it._files.push(r.dir);   // source.record 用（媒体库溯源）
      strategy.reportSuccess(it.url);
      done('done', { progress: 100, filePath: r.dir, fileCount: r.fileCount });
    }).catch(e => {
      clearDiskTimer();
      it._articleCtl = null;
      if (seq !== it._runSeq || !it._wasActive || it.status === 'canceled') return;
      // 取消在流水线内部抛出：此时 cancel() 已把任务置 canceled，静默返回即可
      if (e && e.kind === 'canceled') return;
      fail((e && e.human) || (e && e.message) || String(e), e && e.kind);
    });
  }

  // P2（v0.4.5 审查第三批⑥）：引擎输出无行缓冲时 chunk 分片会截断行——
  // filepath 行被切成两半，前半截可能被当完整路径记账、后半截丢失，
  // _files 对账/记 known 全错位。现按流（stdout/stderr 分开，交错不串行）
  // 缓冲：只处理以 \n 结尾的完整行，尾巴留到下一 chunk；进程 close 时
  // flushOutput 冲刷无换行的末行。缓冲设 64KB 上限防引擎无换行狂吐撑内存
  // （超限整段按一行处理，进度行本就短，filepath 行不会到这个量级）。
  parseOutput(it, chunk, stream) {
    if (it.status === 'downloading') it._lastOutput = Date.now();   // 看门狗：任何输出都算活着的信号
    if (!it._lineBufs) it._lineBufs = { out: '', err: '' };
    const key = stream === 'err' ? 'err' : 'out';
    const buf = it._lineBufs[key] + String(chunk == null ? '' : chunk);
    const parts = buf.split('\n');
    it._lineBufs[key] = parts.pop();
    if (it._lineBufs[key].length > 65536) { parts.push(it._lineBufs[key]); it._lineBufs[key] = ''; }
    for (const rawLine of parts) {
      const line = rawLine.trim();
      if (!line) continue;
      if (it.engine === 'yt-dlp') {
        const meta = parseMetaLine(line);
        if (meta) { if (!it._metaById) it._metaById = {}; it._metaById[meta.id] = meta; continue; }
        // 原封面落地行：只登记 _coverFiles 供 snap 对账，绝不进产出记账/标题回填
        const infoM = line.match(/Writing video metadata as JSON to:\s*(.+)$/i);
        if (infoM && isInfoFilePath(infoM[1].trim().replace(/^[\"']|[\"']$/g, ''))) {
          const ip = infoM[1].trim().replace(/^[\"']|[\"']$/g, '');
          if (!it._infoFiles) it._infoFiles = [];
          if (!it._infoFiles.includes(ip)) it._infoFiles.push(ip);
          continue;
        }
        const covM = line.match(/Writing video thumbnail.*to:\s*(.+)$/i) || line.match(/^\[download\]\s+Destination:\s*(.+)$/i);
        if (covM && isCoverFilePath(covM[1].trim().replace(/^["']|["']$/g, ''))) {
          const cp = covM[1].trim().replace(/^["']|["']$/g, '');
          if (!it._coverFiles) it._coverFiles = [];
          if (!it._coverFiles.includes(cp)) it._coverFiles.push(cp);
          if (!it.coverPath) it.coverPath = cp;
          continue;
        }
        if (!line.startsWith('[') && (/^[A-Za-z]:\\/.test(line) || line.startsWith('/'))) { if (isCoverFilePath(line)) { if (!it._coverFiles) it._coverFiles = []; if (!it._coverFiles.includes(line)) it._coverFiles.push(line); if (!it.coverPath) it.coverPath = line; continue; } if (isInfoFilePath(line)) { if (!it._infoFiles) it._infoFiles = []; if (!it._infoFiles.includes(line)) it._infoFiles.push(line); continue; } if (!isTempOutputFile(line)) { it.filePath = line; if (!it._files.includes(line)) it._files.push(line); } continue; }
        // Destination/Merger 行 = 真实文件名（粘贴入队的任务标题还是 URL，下载半天不知道在下什么——
        // 拿到文件名就回填：_destPath 供「打开文件夹」用，URL 标题换成文件名）
        const dm = line.match(/^\[download\]\s+Destination:\s*(.+)$/i) || line.match(/^\[Merger\]\s+Merging formats into\s+"(.+)"$/i);
        if (dm) {
          const p0 = dm[1].trim().replace(/^["']|["']$/g, '');
          if (/^[A-Za-z]:\\/.test(p0) || p0.startsWith('/')) {
            it._destPath = p0;   // DASH 分段时这是 .f137 临时名，但目录正确，打开文件夹不受影响
            // P1① 临时分片名不进 _files 产出记账（Merger/单流 Destination 是最终名，照常收）
            if (!isTempOutputFile(p0) && !it._files.includes(p0)) it._files.push(p0);
            if (/^https?:\/\//i.test(it.title || '')) {
              const base = p0.replace(/^.*[\\/]/, '').replace(/\.f\d+\.[a-z0-9]+$/i, '').replace(/\.[a-z0-9]+$/i, '');
              if (base) it.title = base.slice(0, 80);
            }
            continue;
          }
        }
        const m = line.match(/\[download\]\s+([\d.]+)%/);
        if (m) { it.progress = Math.max(it.progress, parseFloat(m[1])); it._probing = false;
          const sp = line.match(/\bat\s+([\d.]+\s*[KMGT]?i?B\/s)/i);   // yt-dlp 进度行速度透出（06 详情/05 行 meta）
          if (sp) it.speed = sp[1].replace(/\s+/g, '');
          else if (/\bat\s+Unknown\s+B\/s/i.test(line)) it.speed = null;   // Unknown 不留上一行旧速度冒充实时值
          const eta = line.match(/\bETA\s+([\d:]+)/i);
          if (eta) it.eta = eta[1];
          else if (/\bETA\s+Unknown/i.test(line)) it.eta = null;
        }
        if (line.startsWith('ERROR')) it.error = line;
      } else if (it.engine === 'gallery-dl') {
        // 实测输出格式："# D:\Downloads\...\1.jpg"（# 前缀=已存在跳过）；旧版本是 "./相对路径"；
        // 新下载文件是无前缀绝对路径行（P1-5 对账须捕获，否则 _files 只有跳过项、实物核对失真）
        const absPath = (/^[A-Za-z]:\\/.test(line) || line.startsWith('/')) && /\.[a-z0-9]{2,5}$/i.test(line) ? line : null;
        if (line.startsWith('# ') || line.startsWith('./') || absPath) {
          // 🔴#5 三重失真修复：①「# 」已存在跳过行不再计入 fileCount（fileCount=本次
          // 新下载数，任务卡「已完成 N 个文件」不再虚高；_files 仍收录跳过项供对账，
          // P1-5 口径不变）；②进度分母优先用 knownIds 真实条目数（已知要下多少就不
          // 猜每文件 10%），未知才回退 fileCount*10 估算；③watchdog 自动重试路径
          // 同样重置 fileCount（见 _watchdogFail，retryEx 已清）。
          const skipped = line.startsWith('# ');
          if (!skipped) it.fileCount++;
          it.filePath = skipped ? line.slice(2).trim() : (absPath || path.join(OUTDIR, line.slice(2)));
          if (!it._files.includes(it.filePath)) it._files.push(it.filePath);
          recordProduced(it, it.filePath);   // 产出↔条目映射即时记录（对账据，不等 done）
          const knownTotal = Array.isArray(it._knownIds) && it._knownIds.length ? it._knownIds.length : 0;
          if (knownTotal) {
            const doneN = Math.min(knownTotal, (Array.isArray(it._producedIds) ? new Set(it._producedIds).size : 0) + it.fileCount);
            it.progress = Math.min(99, Math.floor(doneN / knownTotal * 100));
          } else {
            it.progress = Math.min(99, it.fileCount * 10);
          }
          it._probing = false;
        }
        if (/^ERROR/i.test(line)) it.error = line;
        // gallery-dl 的限速等待也是风控信号
        const wait = line.match(/Waiting for (\d+) minutes?/i);
        if (wait) it.error = '站点限流：等待 ' + wait[1] + ' 分钟';
      }
    }
    this.pushThrottled();
  }

  // 冲刷行缓冲残行（进程 close 时调用）：残行按完整行再走一遍 parseOutput
  flushOutput(it) {
    if (!it || !it._lineBufs) return;
    for (const key of ['out', 'err']) {
      const rest = it._lineBufs[key];
      if (rest) { it._lineBufs[key] = ''; this.parseOutput(it, rest + '\n', key); }
    }
  }

  pushThrottled() {
    // P3：节流窗内的更新必须排尾随定时器——旧实现只标 _dirty、等下一次非节流调用才补推，
    // 下载收尾后若再无输出，最后一次进度/状态更新永远到不了渲染层（界面停在旧值）。
    const wait = this._lastPush ? 300 - (Date.now() - this._lastPush) : 0;
    if (wait > 0) {
      this._dirty = true;
      if (!this._pushTimer) {
        this._pushTimer = setTimeout(() => { this._pushTimer = null; if (this._dirty) { this._dirty = false; this.pushThrottled(); } }, wait + 20);
        if (this._pushTimer.unref) this._pushTimer.unref();
      }
      return;
    }
    this._lastPush = Date.now();
    this._dirty = false;
    this.push();
  }
}

// 引擎就绪态（真实磁盘探测，不给前端编造数据）：四个引擎可执行文件齐 = ready，
// 缺哪个如实报 missing——首次启动在线引导下载中/杀软误删都能看见。
// bili-probe：win 随安装包、mac 由 engines_boot 装（2026-12-09 补齐，此前 mac 恒缺 → B 站订阅
// 检查恒失败，芯片只报三件套看不出真凶）
function engineState() {
  const missing = ['yt-dlp', 'gallery-dl', 'ffmpeg', 'bili-probe'].filter(n => !fs.existsSync(pick(exe(n))));
  return { ready: missing.length === 0, missing };
}

module.exports = { DownloadQueue, configure, reconfigure: configure, setCookieBrowser, setAutoCbz, setMediaLibMode, setDanmaku, setBiliLine, isRateLimitError, engineState, TERMINAL_STATUSES, FINISHED_STATUSES, RETRYABLE_STATUSES, collectOutputs, diskStatus, outDirDown, isContainerTask, reconcileKnownIds, knownIdsToMark, failedIdsToRecord, unproducedIds, isTempOutputFile, producedFiles, taskIdentity, recordProduced, normFileKey, sameDownloadIntent, directPayloadFingerprint, isRiskError, sameFileHash, coverArgs, pruneCovers, isCoverFilePath, matchCoverForFile, infoJsonArgs, isInfoFilePath, matchInfoForFile, metaPrintArgs, parseMetaLine, metaForFile, guestDownloadActive, guestFallbackEligible, classifyGuestFailure: guestFallback.classifyGuestFailure, hasAuthAvailable };   // isRateLimitError：#46③ 词边界单测用；outDirDown：V07-03 掉盘判定单测用
