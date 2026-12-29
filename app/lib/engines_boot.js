// 首启引擎引导（发布闸门②配套）：安装包不捆绑 gallery-dl（GPL-3.0）与 ffmpeg，
// 用户首次运行时由本模块在线下载到引擎目录 —— Keepsake 自身代码保持专有、可收费。
//
// 下载源实测（2026-10-08）：
// - gallery-dl 官方二进制实际发布在 **Codeberg**（GitHub releases 只有源码包！
//   autoupdate.js 同源）；Codeberg API 不限流。
// - ffmpeg：gyan.dev essentials(~109MB) 优先，BtbN(~200MB) 兜底；
//   GitHub 资产直连失败自动切换国内镜像（ghproxy 系）。
// 五件套双平台全走首启下载（安装包不带任何引擎二进制）：
// - yt-dlp：官方 release + 官方 SHA2-256SUMS（mac 资产 yt-dlp_macos / win 资产 yt-dlp.exe）
// - bili-probe / whisper-cli：mac 从 Keepsake Release 装 CI 自建版；win 同样从 Keepsake
//   Release 装（bili-probe.exe / whisper-cli.exe + 依赖 DLL，源文件在仓库 resources/bin、
//   CI 发布时算哈希生成 *-win.json manifest，fail-closed）。whisper win 为动态链接：
//   exe 仅 468KB、靠同目录 12 个 ggml/whisper DLL 才能跑，manifest 必须全集校验、exe 最后落盘。
// 旧版升级：userData/engines 已有好引擎不重复下载；旧安装目录存量引擎由
// migrateBundledEngines 搬入 userData（覆盖安装清掉安装目录前能搬多少算多少，搬不到走下载）。
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');
const autoupdate = require('./autoupdate');   // 1.2 boot/update 共用 ENGINE_ALLOW
const { withEngineLock } = require('./engine_lock');   // P2 per-engine 互斥（与更新/手动导入共用）
const { runSpawn } = require('./spawn_timeout');   // 夜审计⑧ spawn 超时+排空管道
const manifestPin = require('./manifest_pin');   // P1② 清单 pin 锚（签名优先、未签名必须与随包 pin 一致）
const downloadSource = require('./download_source');   // 下载源选择（auto/direct/mirror，用户规格12）
const netguard = require('./netguard');   // bug hunt P2 安全①：引擎下载每跳 SSRF 校验
const { fsyncFile, fsyncFd } = require('./jsonfile');   // Win 只读 fd fsync 必 EPERM，统一 r+ best-effort

const HDRS = { headers: { 'User-Agent': 'Keepsake/0.1 (github release bootstrap)' } };

// content-encoding 判定：gzip/br 等编码下 content-length 是压缩后
// 长度，而 fetch 层（session/undici）交给我们的是解压后正文——拿
// 声明长度闸解压正文必误杀（正文恒 > 声明）。编码响应只靠总量上限
// （readCappedBody maxBytes / dlOnce 1GB）兜底，声明闸仅 identity/
// 无编码时 enforce。
function hasContentEncoding(headers) {
  const v = headers && headers.get && headers.get('content-encoding');
  if (!v) return false;
  return String(v).split(',').some(x => x.trim().toLowerCase() && x.trim().toLowerCase() !== 'identity');
}
// rename 占用重试：Win 上目标 exe/DLL 正被运行中的引擎占用时 rename
// 覆盖抛 EPERM/EBUSY（ffmpeg 转写中更新、whisper DLL 被加载）。等待
// 重试给占用进程退出窗口（默认 20 次×500ms=10s），其余错误立即抛。
// renameImpl/sleepImpl 可注入单测。
async function renameWithRetry(src, dest, opts = {}) {
  const renameImpl = opts.renameImpl || fs.renameSync;
  const sleepImpl = opts.sleepImpl || (ms => new Promise(r => setTimeout(r, ms)));
  const attempts = Math.max(1, Math.floor(opts.renameAttempts) || 20);
  const delayMs = opts.renameDelayMs !== undefined ? opts.renameDelayMs : 500;
  let lastErr = null;
  for (let i = 0; i < attempts; i++) {
    try { renameImpl(src, dest); return; }
    catch (e) {
      lastErr = e;
      if (!e || (e.code !== 'EPERM' && e.code !== 'EBUSY') || i === attempts - 1) throw e;
      await sleepImpl(delayMs);
    }
  }
  throw lastErr;
}
// 目录体积（轮询监控用）：迭代遍历、超 cap 立即返回（不数完）、
// 不跟符号链接、文件消失/无权限忽略。
function dirSizeCapped(dir, cap) {
  let total = 0;
  const stack = [dir];
  while (stack.length) {
    const cur = stack.pop();
    let names;
    try { names = fs.readdirSync(cur); } catch (e) { continue; }
    for (const name of names) {
      const fp = path.join(cur, name);
      let st;
      try { st = fs.lstatSync(fp); } catch (e) { continue; }
      if (st.isDirectory()) stack.push(fp);
      else {
        total += st.size;
        if (total > cap) return total;
      }
    }
  }
  return total;
}

// GitHub 资产国内镜像前缀：统一注册表（download_source，三通道共用
// 健康状态与自动检测；候选顺序由 mode+健康排序决定）
const MIRRORS = downloadSource.ALL_PREFIXES;

// 单源下载：连接/响应头 20s 超时；正文 10 分钟超时；<200KB 视为错误页拒绝落盘
// onProgress(received,total)：流式分块计数（2026-12-09 进度条统一改造——此前整包 arrayBuffer
// 无从报进度，百 MB 引擎下载全程黑箱）；回调按 ≥256KB 或总量 5% 节流，避免 IPC 风暴
function sha256Buf(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }
function parseSums(text, asset) {
  for (const line of String(text || '').split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim());
    if (m && m[2].trim() === asset) return m[1].toLowerCase();
  }
  return null;
}
// 固定 asset 枚举（1.2）：stable 清单 key → 允许的 asset 名/引擎 allowlist 键
const STABLE_ASSETS = {
  'gallery-dl-macos-x64': { engine: 'gallery-dl', asset: 'gallery-dl-macos-x64' },
  'gallery-dl-macos-arm64': { engine: 'gallery-dl', asset: 'gallery-dl-macos-arm64' },
  'gallery-dl-macos': { engine: 'gallery-dl', asset: 'gallery-dl-macos' },
  'ffmpeg-macos-x64': { engine: 'ffmpeg', asset: 'ffmpeg-macos-x64' },
  'ffmpeg-macos-arm64': { engine: 'ffmpeg', asset: 'ffmpeg-macos-arm64' },
  'bili-probe-macos-x64': { engine: 'bili-probe', asset: 'bili-probe-macos-x64' },
  'bili-probe-macos-arm64': { engine: 'bili-probe', asset: 'bili-probe-macos-arm64' },
  'whisper-macos-x64': { engine: 'whisper', asset: 'whisper-macos-x64' },
  'whisper-macos-arm64': { engine: 'whisper', asset: 'whisper-macos-arm64' },
  'yt-dlp.exe': { engine: 'yt-dlp.exe', asset: 'yt-dlp.exe' },
  'yt-dlp_macos': { engine: 'yt-dlp', asset: 'yt-dlp_macos' },   // P1③ mac 首启 pin 锚条目（stable 清单带此条目时直连不通也可装）
  'gallery-dl.exe': { engine: 'gallery-dl.exe', asset: 'gallery-dl.exe' },
};
// stable 条目校验：asset 枚举 + URL allowlist（stable 通道）+ sha256 格式；任意 HTTPS+自配哈希也拒
function validateStableEntry(key, entry) {
  const spec = STABLE_ASSETS[key];
  if (!spec) throw new Error('stable 清单未知条目，拒绝: ' + key);
  if (!entry || !entry.version || !entry.url || !/^[0-9a-f]{64}$/i.test(String(entry.sha256 || ''))) {
    throw new Error('stable 条目不完整（version/url/sha256），拒绝安装');
  }
  const asset = String(entry.url).split('/').pop();
  if (asset !== spec.asset || (entry.asset && entry.asset !== spec.asset)) throw new Error('stable 条目 asset 不在固定枚举，拒绝: ' + asset);
  if (!autoupdate.validateEngineUrl(spec.engine, entry.url, 'stable')) throw new Error('stable 条目 URL 不在 allowlist，拒绝: ' + entry.url);
  return { version: entry.version, url: entry.url, sha256: String(entry.sha256).toLowerCase(), asset: spec.asset };
}
// win ffmpeg pin：定义在 autoupdate.FFMPEG_WIN_PIN（P2 第五批①更新通道
// 与首启共用同一锚），此处别名保持既有引用/导出不变。
const FFMPEG_WIN_PIN = autoupdate.FFMPEG_WIN_PIN;

// 主进程注入的真实 fetch（lib/session_fetch：net.request+专用 session，
// 吃用户代理设置+系统代理；session.fetch manual 遇 302 必抛已弃用）。
// 旧实现用 Node 全局 fetch——不读 Keepsake 代理设置、也不读系统代理，
// 国内用户配了代理首启下载照样直连 GitHub 慢/挂。模块级注入点让 boot
// 全部下载/清单/SUMS 通道统一走它。走 session/代理时连接由 Chromium/
// 代理建立，本地 DNS 预判定既钉不住 IP 又误杀 fake-ip（198.18/15），
// 故注入 fetch 时 guard 只留协议/userinfo/字面量闸（skipDns）；只有
// 无注入的 Node 全局 fetch 直连路径才做本地 DNS 判定。
let _fetchImpl = null;
function setFetchImpl(fn) { _fetchImpl = typeof fn === 'function' ? fn : null; }
function pickFetch(opts) { return (opts && opts.fetchImpl) || _fetchImpl || fetch; }
function viaInjectedFetch(opts) { return !!((opts && opts.fetchImpl) || _fetchImpl); }

// 全局连接总数预算（P2）：五引擎 3 并发 × 候选竞速 2 × 分片 4 理论
// 上限 24 条连接，会挤爆代理/路由器连接表且互相抢带宽。信号量把
// dlOnce 在飞请求总数钳在预算内（默认 16），超限排队、abort 可取消
// 排队。单测可经 _setDlConnectionBudget 调小验证。
let _dlConnBudget = 16;
let _dlConnInUse = 0;
const _dlConnWaiters = [];
function setDlConnectionBudget(n) {
  const prev = _dlConnBudget;
  const v = Math.floor(Number(n));
  if (Number.isFinite(v) && v >= 1) _dlConnBudget = v;
  pumpDlConnWaiters();
  return prev;
}
function pumpDlConnWaiters() {
  while (_dlConnInUse < _dlConnBudget && _dlConnWaiters.length) {
    const w = _dlConnWaiters.shift();
    if (w.signal && w.signal.aborted) { w.reject(new Error('abort')); continue; }
    _dlConnInUse++;
    w.resolve(makeDlConnRelease());
  }
}
function makeDlConnRelease() {
  let released = false;
  return () => {
    if (released) return;
    released = true;
    _dlConnInUse = Math.max(0, _dlConnInUse - 1);
    pumpDlConnWaiters();
  };
}
function acquireDlConnection(signal) {
  if (signal && signal.aborted) return Promise.reject(new Error('abort'));
  if (_dlConnInUse < _dlConnBudget && !_dlConnWaiters.length) {
    _dlConnInUse++;
    return Promise.resolve(makeDlConnRelease());
  }
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject, signal };
    if (signal && signal.addEventListener) {
      waiter.onAbort = () => {
        const i = _dlConnWaiters.indexOf(waiter);
        if (i >= 0) _dlConnWaiters.splice(i, 1);
        reject(new Error('abort'));
      };
      signal.addEventListener('abort', waiter.onAbort, { once: true });
      const origResolve = resolve;
      waiter.resolve = v => { signal.removeEventListener('abort', waiter.onAbort); origResolve(v); };
    }
    _dlConnWaiters.push(waiter);
  });
}

// 单源下载（2026-12-15 提速改造）：
// ① Range 分片多连接：先发 Range 0-2MB 探针——源支持 Range 且总量
//    ≥2MB 时切 1~8MB 分片、4 连接并行拉（分片队列动态分配，慢连接
//    不拖整包；单分片失败重试 2 次）；源忽略 Range（回 200）或总量
//    小则用探针响应单流下完，不浪费已发请求。源是否支持 Range 以
//    探针响应为准（206 才分片），不支持的源自动回退单连接。
// ② 连接/响应头 8s 超时、分片正文 30s 无数据停滞超时、总 10 分钟；
//    <200KB 视为错误页拒绝落盘；sha256 校验过才 rename（分片乱序
//    落盘，校验时流式读回 .part 算哈希，不整包入内存）。
// onProgress(received,total)：聚合已收字节，≥256KB 或总量 5% 节流，
// 完成时必发终值 (total,total)，进度不回退（分片重试不倒扣显示）。
const DL_SEGMENTS = 4;
const DL_SEGMENT_MIN = 2 * 1024 * 1024;
async function dlOnce(url, dest, onProgress, opts = {}) {
  const fetchImpl = pickFetch(opts);
  const ctrl = new AbortController();
  const onExternalAbort = () => ctrl.abort();
  if (opts.signal) {
    if (opts.signal.aborted) ctrl.abort();
    else if (opts.signal.addEventListener) opts.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  const totalTimer = setTimeout(() => ctrl.abort(), opts.totalTimeoutMs || 600 * 1000);
  if (totalTimer.unref) totalTimer.unref();
  const part = dest + '.part';
  // 断点续传（2026-12-18）：分片下载失败不再整包清零。sidecar meta 记
  // {url,total,probeEnd,done[chunkStart…]}，与 .part 配对；重入时 url 与
  // total 都吻合才续传（换源/内容变更一律弃旧）。done 按分片起点偏移记账
  // ——分片网格由 total+segments+probeLen 决定，同参数下确定性不变，乱序
  // 写盘互不污染。probeEnd 记账时 chunk0 的实际覆盖末尾（本轮探针截断点）：
  // 源截断行为逐轮可变 → 网格逐轮可漂移，probeEnd 是判定「已齐字节覆盖到
  // 哪」的唯一凭据（缺失/无效一律视为不可信，安全降级重下覆盖）。
  const metaPath = part + '.meta';
  let resume = null, metaSaved = false;
  try {
    const m = JSON.parse(fs.readFileSync(metaPath, 'utf8'));
    const mTotal = Number(m && m.total);
    if (m && m.url === url && mTotal > 0 && fs.statSync(part).size === mTotal) {
      const mProbeEnd = Number(m.probeEnd);
      resume = { url: m.url, total: mTotal, probeEnd: (Number.isInteger(mProbeEnd) && mProbeEnd >= 0 && mProbeEnd < mTotal) ? mProbeEnd : -1, done: new Set((Array.isArray(m.done) ? m.done : []).map(Number).filter(n => Number.isInteger(n) && n >= 0 && n < mTotal)) };
      metaSaved = true;   // 已有可续传现场：本轮失败保留 .part+meta 供下轮
    }
  } catch (e) { /* 无 meta/损坏：全新下载 */ }
  const _reqMeta = new WeakMap();   // res -> { ctrl, release }（Response 可能冻结不可挂属性）
  let fd = null, received = 0, total = 0, lastSent = 0;
  // 进度竞态修复：按分片记各自已计字节的峰值，received=各片峰值和。
  // 旧实现分片重试 received=before 回滚会抹掉并行分片同期计入的进度。
  const partCounted = new Map();
  const countBytes = (partKey, writtenInPart) => {
    const prev = partCounted.get(partKey) || 0;
    if (writtenInPart > prev) {
      partCounted.set(partKey, writtenInPart);
      received += writtenInPart - prev;
    }
    if (received > 1024 * 1024 * 1024) throw new Error('下载超过 1GB 上限');
    emit(false);
    if (opts.onRawProgress) { try { opts.onRawProgress(received, total); } catch (e) {} }   // 未节流原值供竞速估速
  };
  const emit = (force) => {
    if (!onProgress || !total) return;
    if (force || received - lastSent >= Math.max(256 * 1024, total / 20)) {
      lastSent = Math.max(lastSent, received);
      try { onProgress(Math.min(received, total), total); } catch (e) {}
    }
  };
  // 丢弃一个不消费的响应：cancel 正文释放连接 + 归还连接预算
  const discard = async (res) => {
    if (!res) return;
    try { if (res.body && res.body.cancel) await res.body.cancel(); } catch (e) {}
    const meta = _reqMeta.get(res);
    if (meta && meta.onCtrlAbort) ctrl.signal.removeEventListener('abort', meta.onCtrlAbort);
    if (meta && meta.release) meta.release();
  };
  // 单请求：逐跳 SSRF 校验（镜像 302 到内网不跟）+ 响应头超时。
  // 每请求独立 AbortController（链到总 ctrl）：单分片连接/停滞超时只
  // 杀本分片供重试，不误杀并行分片；总 ctrl 中止（换源/总超时）全杀。
  // 连接/响应头超时默认 20s 且与正文停滞（30s）、总时长（10 分钟）分开
  // 计时：经代理+302 跳转链（CONNECT+两次 TLS）8s 经常不够（P2 放宽）。
  const request = async (headers) => {
    const reqCtrl = new AbortController();
    const onCtrlAbort = () => reqCtrl.abort();
    if (ctrl.signal.aborted) reqCtrl.abort();
    else ctrl.signal.addEventListener('abort', onCtrlAbort, { once: true });
    let release = null;
    try {
      release = await acquireDlConnection(reqCtrl.signal);
      const t = setTimeout(() => reqCtrl.abort(), opts.connectTimeoutMs || 20000);
      try {
        const res = await netguard.fetchManualRedirect(fetchImpl, url,
          { headers: { ...HDRS.headers, ...headers }, signal: reqCtrl.signal },
          { guard: true, skipDns: viaInjectedFetch(opts), lookupImpl: opts.lookupImpl });
        _reqMeta.set(res, { ctrl: reqCtrl, release, onCtrlAbort });
        release = null;   // 预算随响应正文消费/丢弃时归还（consume/discard）
        return res;
      } finally { clearTimeout(t); }
    } catch (e) {
      if (release) release();
      ctrl.signal.removeEventListener('abort', onCtrlAbort);
      throw new Error(/abort/i.test(String(e && (e.name + ' ' + e.message))) ? '连接超时' : String((e && e.message) || e));
    }
  };
  // 流式消费一个响应体写到 fd 的 offset 处；expectLen>0 时严格核对长度。
  // 停滞超时按本响应独立计时（分片互不误杀）。writeSync 查返回值循环
  // 写满（短写不查会留空洞、哈希才发现）。结束/失败都归还连接预算、
  // 摘除 abort 监听；失败 cancel 正文不留半开连接。
  const consume = async (res, offset, expectLen, partKey) => {
    let written = 0, stallTimer = null;
    const meta = _reqMeta.get(res) || {};
    const arm = () => {
      if (stallTimer) clearTimeout(stallTimer);
      stallTimer = setTimeout(() => { if (meta.ctrl) meta.ctrl.abort(); }, opts.stallTimeoutMs || 30000);
      if (stallTimer.unref) stallTimer.unref();
    };
    try {
      arm();
      for await (const c of res.body) {
        const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
        if (expectLen && written + buf.length > expectLen) throw new Error('响应长度超出声明范围');
        let off = 0;
        while (off < buf.length) {
          const n = fs.writeSync(fd, buf, off, buf.length - off, offset + written + off);
          if (!(n > 0)) throw new Error('写盘失败（writeSync 返回 ' + n + '）');
          off += n;
        }
        written += buf.length;
        if (partKey) countBytes(partKey, written);
        arm();
      }
    } catch (e) {
      try { if (res.body && res.body.cancel) await res.body.cancel(); } catch (e2) {}
      throw new Error(/abort/i.test(String(e && (e.name + ' ' + e.message))) ? '下载超时/中断' : String((e && e.message) || e));
    } finally {
      if (stallTimer) clearTimeout(stallTimer);
      if (meta.onCtrlAbort) ctrl.signal.removeEventListener('abort', meta.onCtrlAbort);
      if (meta.release) meta.release();
    }
    if (expectLen && written !== expectLen) throw new Error('响应不完整（' + written + '/' + expectLen + ' 字节）');
    return written;
  };
  const parseRange = (res) => {
    const cr = /bytes\s+(\d+)-(\d+)\/(\d+|\*)/i.exec((res.headers && res.headers.get && res.headers.get('content-range')) || '');
    if (!cr) return null;
    return { start: Number(cr[1]), end: Number(cr[2]), total: cr[3] === '*' ? null : Number(cr[3]) };
  };
  try {
    const segments = Math.max(1, Math.min(8, Math.floor(opts.segments) || DL_SEGMENTS));
    const segMin = opts.segmentMinBytes || DL_SEGMENT_MIN;
    const probeLen = Math.min(segMin, 2 * 1024 * 1024);
    let res = segments > 1 ? await request({ Range: 'bytes=0-' + (probeLen - 1) }) : await request({});
    // 编码响应（gzip/br）+ Range：content-length/range 是压缩域坐标，
    // fetch 层解压后正文对不上分片偏移——放弃分片，普通 GET 单流下
    // （声明长度闸同样不 enforce，只靠 1GB 总量上限，见单流分支）。
    if (res.status === 206 && hasContentEncoding(res.headers)) {
      await discard(res);
      res = await request({});
      if (res.status === 206 && hasContentEncoding(res.headers)) {
        await discard(res);
        throw new Error('源站编码响应不支持 Range 分片（content-encoding），已放弃该源');
      }
    }
    // Range 探针被拒（403/416/400/501：部分 CDN/镜像对 Range 限流或不
    // 支持）或 206 形态不规范（Content-Range 缺失/总量 *）：回退普通
    // GET 单流，不因探针失败整源判死（P2）。
    if (segments > 1 && res.status !== 206 && !res.ok) {
      await discard(res);
      res = await request({});
    }
    let range = res.status === 206 ? parseRange(res) : null;
    if (res.status === 206 && (!range || range.start !== 0 || range.total === null)) {
      await discard(res);
      res = await request({});
      range = res.status === 206 ? parseRange(res) : null;
      if (res.status === 206 && (!range || range.start !== 0 || range.total === null)) {
        await discard(res);
        throw new Error('源站 Range 响应不规范（Content-Range 缺失/错位/总量未知）');
      }
    }
    if (res.status === 206 && range) {
      total = range.total;
      if (!(total > 0) || total > 1024 * 1024 * 1024) { await discard(res); throw new Error('下载大小异常（' + total + ' 字节）'); }
      // 续传闸：meta 的 total 与本次探针不符（源换了内容）→ 弃旧现场
      if (resume && resume.total !== total) { try { fs.unlinkSync(metaPath); } catch (e2) {} resume = null; metaSaved = false; }
      fd = fs.openSync(part, resume ? 'r+' : 'w', 0o755);
      if (fs.fstatSync(fd).size !== total) fs.ftruncateSync(fd, total);
      const probeEnd = Math.min(range.end, total - 1);
      if (probeEnd === total - 1) {
        // 整包已续齐才跳过正文：done.has(0) 只代表上轮 [0,上轮probeEnd]
        // 已写，上轮是分片轮时远端可能是整包大头——误跳过会落缺块文件
        // （bughunt 2026-12-18）。probeEnd===total-1 才证明 chunk0 覆盖过全包。
        if (resume && resume.done.has(0) && resume.probeEnd === total - 1 && fs.fstatSync(fd).size === total) { await discard(res); received = total; }   // 整包已续齐：跳过正文
        else await consume(res, 0, total, 'seg:0');
      } else {
        // 分片并行：探针响应是首分片（源截断 Range 时按实际 Content-Range
        // 续切，probeEnd 以实际为准）；其余按 chunk 切队列，segments 个
        // worker 动态领取（快连接多干活，慢源分片重试不拖整包）。首分片
        // 失败同样重试（旧实现首分片一挂整源判死）。
        fs.ftruncateSync(fd, total);
        const chunk = Math.max(1024 * 1024, Math.min(8 * 1024 * 1024, Math.ceil(total / (segments * 4))));
        const done = resume ? resume.done : new Set();
        const saveMeta = () => { metaSaved = true; try { fs.writeFileSync(metaPath, JSON.stringify({ url, total, probeEnd, done: [...done] })); } catch (e2) {} };
        // 网格：chunk0=[0,probeEnd]，此后按 chunk 递进（与上轮同参确定性一致）
        const starts = [];
        for (let off = probeEnd + 1; off < total; off += chunk) starts.push(off);
        const startsSet = new Set(starts); startsSet.add(0);   // 记账仅认网格起点（0=chunk0）；截断续切子段不记，重入按整片重下
        let baseBytes = probeEnd + 1;
        for (const off of starts) if (done.has(off)) baseBytes += Math.min(chunk, total - off);
        const queue = [];
        for (const off of starts) if (!done.has(off)) queue.push([off, Math.min(total, off + chunk) - 1]);
        if (baseBytes > 0) { received = baseBytes; }   // 续传起点：进度从已齐字节起算，不回退
        const fetchChunk = async ([start, end], initialRes) => {
          let lastErr = null;
          for (let attempt = 0; attempt < 3; attempt++) {
            try {
              const r = attempt === 0 && initialRes ? initialRes : await request({ Range: 'bytes=' + start + '-' + end });
              if (r.status !== 206) { await discard(r); throw new Error('HTTP ' + r.status + '（分片请求被拒）'); }
              if (hasContentEncoding(r.headers)) { await discard(r); throw new Error('分片响应带 content-encoding，解压正文与分片偏移对不上'); }
              const c2 = parseRange(r);
              if (!c2 || c2.start !== start || c2.total !== total || c2.end < start || c2.end > end) {
                await discard(r);
                throw new Error('分片 Content-Range 与请求不符');
              }
              await consume(r, start, c2.end - start + 1, 'seg:' + start);
              // 记账时机（bughunt 2026-12-18）：仅当本响应覆盖到分片末尾
              // （c2.end===end）且 start 是网格起点才记 done——源截断 Range
              // 时剩余段还在队列里，提前记账会在崩溃后把只写了一半的分片
              // 当已齐，重入跳过产出缺块文件（sha 闸拦下=续传静默失效）。
              if (c2.end === end && startsSet.has(start) && !done.has(start)) { done.add(start); saveMeta(); }
              if (c2.end < end) queue.unshift([c2.end + 1, end]);   // 截断 Range：剩余段回队列续切
              return;
            } catch (e) {
              lastErr = e;
              if (ctrl.signal.aborted) throw e;
            }
          }
          throw lastErr;
        };
        // worker 退出条件：队列空且无在飞分片——截断 Range 的剩余段是
        // 分片完成时才回队列的，只看 queue.length 会让剩余段无人处理。
        let activeChunks = 0;
        const proms = [];
        // chunk0 跳过须上轮已齐范围覆盖到本轮 probeEnd（probeEnd 逐轮可随
        // 源截断行为漂移，done.has(0) 只代表上轮的 [0,上轮probeEnd] 齐）。
        if (done.has(0) && resume && resume.probeEnd >= probeEnd) { proms.push(discard(res)); }   // chunk0 已续齐：探针响应只弃不收
        else { activeChunks = 1; proms.push(fetchChunk([0, probeEnd], res).finally(() => { activeChunks--; })); }
        const workers = Array.from({ length: Math.max(segments - 1, 1) }, async () => {
          for (;;) {
            if (ctrl.signal.aborted) throw new Error('abort');
            if (queue.length) {
              activeChunks++;
              try { await fetchChunk(queue.shift()); } finally { activeChunks--; }
            } else if (activeChunks > 0) {
              await new Promise(r => setTimeout(r, 10));
            } else return;
          }
        });
        try {
          await Promise.all(proms.concat(workers));
        } catch (e) {
          ctrl.abort();   // 一片彻底失败即停其余连接，交 dl() 换源
          await Promise.allSettled(proms.concat(workers));
          throw e;
        }
      }
    } else if (res.ok) {
      // 源忽略 Range 或未启用分片：单流（旧路径）
      // 编码响应声明长度是压缩域的，解压正文恒超声明——不 enforce
      // 声明闸（total 置 0=未知），只靠 countBytes 的 1GB 总量上限。
      const encoded = hasContentEncoding(res.headers);
      total = encoded ? 0
        : parseInt((res.headers && res.headers.get && res.headers.get('content-length')) || '0', 10) || 0;
      if (total < 0 || total > 1024 * 1024 * 1024) { await discard(res); throw new Error('下载大小异常（' + total + ' 字节）'); }
      fd = fs.openSync(part, 'w', 0o755);
      // 单流超声明长度即中止（consume 内 expectLen 闸，超限 chunk 不落盘）：
      // 旧实现 expectLen=0，谎报小 content-length 的源可灌满 1GB 才被发现。
      // identity/无编码才有此闸；编码响应 expectLen=0（见上）。
      await consume(res, 0, total, 'main');
      if (!total) total = received;
      if (total && received !== total) throw new Error('响应不完整（' + received + '/' + total + ' 字节）');
    } else {
      const status = res.status;
      await discard(res);
      throw new Error('HTTP ' + status);
    }
    fsyncFd(fd);
    fs.closeSync(fd); fd = null;
  } catch (e) {
    if (fd !== null) { try { fs.closeSync(fd); } catch (e2) {} }
    // 续传现场（meta 有效）保留 .part 供下轮续传；无现场维持旧行为整包清理
    if (!metaSaved) { try { fs.unlinkSync(part); } catch (e2) {} try { fs.unlinkSync(metaPath); } catch (e2) {} }
    throw e;
  } finally {
    clearTimeout(totalTimer);
    if (opts.signal && opts.signal.removeEventListener) opts.signal.removeEventListener('abort', onExternalAbort);
  }
  const minBytes = opts.minBytes !== undefined ? opts.minBytes : 200 * 1024;
  if (received < minBytes) {
    try { fs.unlinkSync(part); } catch (e) {}
    try { fs.unlinkSync(metaPath); } catch (e) {}
    throw new Error(`响应仅 ${Math.round(received / 1024)}KB，疑似错误页`);
  }
  if (opts.expectSha) {
    const hash = crypto.createHash('sha256');
    await new Promise((resolve, reject) => {
      const rs = fs.createReadStream(part);
      rs.on('data', c => hash.update(c));
      rs.on('end', resolve);
      rs.on('error', reject);
    }).catch(e => { try { fs.unlinkSync(part); } catch (e2) {} try { fs.unlinkSync(metaPath); } catch (e3) {} throw e; });
    if (hash.digest('hex') !== String(opts.expectSha).toLowerCase()) {
      try { fs.unlinkSync(part); } catch (e) {}
      try { fs.unlinkSync(metaPath); } catch (e) {}
      throw new Error('sha256 校验失败（期望 ' + String(opts.expectSha).slice(0, 12) + '…），已丢弃');
    }
  }
  try {
    fs.chmodSync(part, 0o755);
    fs.renameSync(part, dest);
    try { fs.unlinkSync(metaPath); } catch (e) {}   // 落位成功：清续传现场
  } catch (e) {
    try { fs.unlinkSync(part); } catch (e) {}
    throw e;
  }
  received = total || received;
  emit(true);
  if (opts.onRawProgress) { try { opts.onRawProgress(received, total); } catch (e) {} }
}

// 多源下载（2026-12-15 镜像竞速）：GitHub 资产展开「直连+镜像」候选。
// 旧实现逐个串行试——直连慢而不死（国内直连 GitHub 常见 10~100KB/s
// trickle）时要等满停滞/总超时才轮到镜像，首启五引擎逐个撞墙。
// 现对冲竞速：首源先跑，hedgeMs 后若平均速率低于阈值（或零进度）
// 并行启动下一候选，先完成且过 sha256 者胜、其余立即中止；首源够快
// 则不产生重复流量。候选失败立即补位下一源。进度报各候选最大值
// （单调不回退）。返回 { url } 胜出源。校验在 dlOnce 内，镜像投毒
// 同样被拒（哈希不符的候选算失败，竞速继续）。
// 死源降序/快源靠前走统一健康注册表（download_source），
// 首启/引擎更新/软件更新三通道共享同一份源可用性判断。
function mirrorPrefixOf(url) { return downloadSource.prefixOf(url); }
async function dl(urlOrList, dest, onProgress, opts = {}) {
  let list = Array.isArray(urlOrList)
    ? [...new Set(urlOrList.flatMap(u => downloadSource.candidates(u, MIRRORS)))]
    : downloadSource.candidates(urlOrList, MIRRORS);
  list = list.filter(Boolean);
  if (!list.length) throw new Error('无可用下载源（候选列表为空）');
  if (opts.signal && opts.signal.aborted) throw new Error('abort');
  // 候选已按 mode+健康排序（candidates 内）；多 URL 展开时死源再沉底
  list = list.map((c, i) => ({ c, i, dead: downloadSource.isDead(mirrorPrefixOf(c)) && !!mirrorPrefixOf(c) }))
    .sort((a, b) => (a.dead - b.dead) || (a.i - b.i)).map(x => x.c);
  if (list.length === 1) {
    const t0 = Date.now();
    try { await dlOnce(list[0], dest, onProgress, opts); }
    catch (e) { downloadSource.recordFailure(mirrorPrefixOf(list[0])); throw e; }
    downloadSource.recordSuccess(mirrorPrefixOf(list[0]), { durationMs: Date.now() - t0, bytes: (() => { try { return fs.statSync(dest).size; } catch (e) { return 0; } })() });
    return { url: list[0] };
  }
  const hedgeMs = opts.hedgeMs !== undefined ? opts.hedgeMs : 3000;
  const hedgeMinBps = opts.hedgeMinBytesPerSec !== undefined ? opts.hedgeMinBytesPerSec : 256 * 1024;
  // 候选并发上限（P2）：旧实现对冲可连环启动全部镜像（4 候选×4 分片
  // =16 连接/引擎），互相抢带宽且挤爆代理。默认同时最多 2 个候选。
  const maxCandidates = Math.max(1, Math.min(list.length, Math.floor(opts.maxCandidates) || 2));
  return new Promise((resolve, reject) => {
    let nextIdx = 0, settled = false, failures = 0, firstErr = null, lastErr = null;
    let bestReceived = 0, bestTotal = 0;
    const running = new Map();   // idx -> { ctrl, startedAt, received, samples, tmpDest }
    let hedgeTimer = null;
    const cleanupTmp = (idx) => {
      const tmp = dest + '.cand' + idx;
      // P1 修复（2026-12-19）：失败候选不得删 `.part` / `.part.meta`——那是断点续传现场
      // （dlOnce 失败时特意保留，旧这里一删全丢，默认镜像竞速下续传永远从 0 开始）。
      // 仅清理裸临时文件；残件由 dlOnce 的分片账本/ SHA 校验与 pruneStaleEngineTmp 管理。
      try { fs.unlinkSync(tmp); } catch (e) {}
    };
    const settleCleanup = () => {
      if (hedgeTimer) clearInterval(hedgeTimer);
      if (opts.signal && opts.signal.removeEventListener) opts.signal.removeEventListener('abort', onExternalAbort);
    };
    // 外部 signal 不被候选 ctrl 覆盖（P2）：外部中止杀全部候选并 reject
    const onExternalAbort = () => {
      if (settled) return;
      settled = true;
      settleCleanup();
      for (const e2 of running.values()) e2.ctrl.abort();
      reject(new Error('abort'));
    };
    if (opts.signal && opts.signal.addEventListener) opts.signal.addEventListener('abort', onExternalAbort, { once: true });
    // 估速用未节流 received 的近窗速率（P2）：onProgress 节流 256KB/5%
    // 会让慢源长时间报 0、快源速率被低估；onRawProgress 每块都报。
    const entryRate = (e2) => {
      const samples = e2.samples;
      if (samples.length >= 2) {
        const first = samples[0], last = samples[samples.length - 1];
        const dt = (last.t - first.t) / 1000;
        if (dt >= 0.5) return (last.rc - first.rc) / dt;
      }
      const dt = (Date.now() - e2.startedAt) / 1000;
      return dt > 0 ? e2.received / dt : 0;
    };
    const hasFastCandidate = () => [...running.values()].some(e2 =>
      Date.now() - e2.startedAt >= Math.min(hedgeMs, 1000) && entryRate(e2) >= hedgeMinBps);
    const launch = () => {
      if (settled || nextIdx >= list.length || running.size >= maxCandidates) return;
      const idx = nextIdx++;
      const url = list[idx];
      const ctrl = new AbortController();
      const entry = { ctrl, startedAt: Date.now(), received: 0, samples: [], tmpDest: dest + '.cand' + idx };
      running.set(idx, entry);
      const attempt = dlOnce(url, entry.tmpDest, (rc, tt) => {
        if (tt > bestTotal) bestTotal = tt;
        if (rc > bestReceived) {
          bestReceived = rc;
          if (onProgress) { try { onProgress(bestReceived, bestTotal); } catch (e) {} }
        }
      }, { ...opts, signal: ctrl.signal, onRawProgress: (rc, tt) => {
        entry.received = Math.max(entry.received, rc);
        if (tt > bestTotal) bestTotal = tt;
        const t = Date.now();
        entry.samples.push({ t, rc: entry.received });
        while (entry.samples.length > 2 && t - entry.samples[0].t > 5000) entry.samples.shift();
      } }).then(() => {
        running.delete(idx);
        if (settled) { cleanupTmp(idx); return; }
        settled = true;
        settleCleanup();
        for (const [j, e2] of running) { e2.ctrl.abort(); }
        try {
          fs.renameSync(entry.tmpDest, dest);
        } catch (e) {
          cleanupTmp(idx);
          return reject(e);
        }
        downloadSource.recordSuccess(mirrorPrefixOf(url), { durationMs: Date.now() - entry.startedAt, bytes: entry.received });
        if (onProgress && bestTotal) { try { onProgress(bestTotal, bestTotal); } catch (e) {} }
        resolve({ url });
      }, (e) => {
        running.delete(idx);
        cleanupTmp(idx);
        if (settled) return;
        failures++;
        if (!firstErr) firstErr = e;
        lastErr = e;
        downloadSource.recordFailure(mirrorPrefixOf(url));
        // 失败补位看快候选（P2）：已有候选够快就不补位抢带宽，hedge
        // 定时器会在它变慢时再启动下一源；无在跑候选必须立即补位。
        if (nextIdx < list.length && (!running.size || !hasFastCandidate())) launch();
        else if (!running.size && nextIdx >= list.length) {
          settled = true;
          settleCleanup();
          reject(new Error(`${firstErr && firstErr.message || firstErr}（已试 ${list.length} 个源，含国内镜像，末源：${lastErr && lastErr.message || lastErr}）`));
        }
      });
      attempt.finally(() => { if (settled) cleanupTmp(idx); }).catch(() => {});
    };
    launch();
    if (hedgeMs > 0) {
      hedgeTimer = setInterval(() => {
        if (settled || nextIdx >= list.length) { clearInterval(hedgeTimer); return; }
        if (running.size >= maxCandidates) return;   // 候选并发已满，等失败/完成腾位
        // 任一在跑候选够快就不对冲（避免重复流量挤占带宽）
        if ([...running.values()].some(e2 => Date.now() - e2.startedAt < hedgeMs)) return;   // 新候选宽限期，不连环对冲
        if (!hasFastCandidate()) launch();
      }, hedgeMs);
      if (hedgeTimer.unref) hedgeTimer.unref();
    }
  });
}

// 自家清单候选源（P2 引擎可用性）：清单有随包 pin/签名锚（fetchManifestJson
// 内校验），镜像伪造清单过不了 pin，故清单可走镜像、直连永远第一。
// P1（2026-12-12 夜审计③）：上游 SHA256SUMS/tag/API 无 pin 锚，绝不走
// 镜像——ghproxy 类代理 TLS 在代理处终止，可同时改写 SUMS 与二进制使
// 哈希自洽投毒。上游元数据只许直连官方（TLS 源站认证即锚），镜像只供
// 二进制字节（dl 展开，期望哈希来自直连 SUMS 或 pin 清单）；直连不通时
// 回落 pin 锚定的 engine-stable 条目（版本滞后但真品），再不行 fail-closed。
// Pages 清单的镜像是 jsdelivr 同仓库 CDN（与 autoupdate.getStableMeta 同口径）。
function mirrorCandidates(url) {
  const u = String(url || '');
  if (/^https:\/\/guanyafei00\.github\.io\/fetchie-rules\//.test(u))
    return downloadSource.pagesCandidates(u);
  return downloadSource.candidates(u, MIRRORS);
}
// 单候选拉取：连接/响应头/正文全阶段一个 AbortController 兜底超时（清单小，10s），
// 挂死候选不再堵死整链，超时即换下一个源。
// P3（夜审计·引擎/CI③）：响应体大小上限——旧实现 r.text()/r.json() 整包
// 入内存无上限，恶意/被劫持镜像在超时窗内灌 GB 级 body 即可 OOM 主进程
// （清单/SUMS/API 列表都是小文本，4MB 上限绰绰有余）。流式计数、超限
// 立即 abort；content-length 预声明超限不等正文。kind='text'|'json'。
const FETCH_CANDIDATE_MAX_BYTES = 4 * 1024 * 1024;
async function readCappedBody(r, ctrl, maxBytes) {
  // 编码响应（gzip/br）：content-length 是压缩长度、正文已解压，
  // 声明闸不 enforce，只靠流式 maxBytes 计数（见 hasContentEncoding）。
  const encoded = hasContentEncoding(r.headers);
  const declared = encoded ? 0
    : parseInt((r.headers && r.headers.get && r.headers.get('content-length')) || '0', 10) || 0;
  if (declared > maxBytes) {
    try { if (r.body && r.body.cancel) await r.body.cancel(); } catch (e) {}
    try { ctrl.abort(); } catch (e) {}
    throw new Error('响应过大（>' + Math.round(maxBytes / 1024 / 1024) + 'MB），已中止');
  }
  if (r.body && typeof r.body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let size = 0;
    for await (const c of r.body) {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      size += buf.length;
      if (size > maxBytes) { try { ctrl.abort(); } catch (e) {} throw new Error('响应过大（>' + Math.round(maxBytes / 1024 / 1024) + 'MB），已中止'); }
      // 单流超声明长度即中止：谎报小 content-length 不得灌到上限才停
      if (declared > 0 && size > declared) { try { ctrl.abort(); } catch (e) {} throw new Error('响应长度超出声明（' + size + '/' + declared + ' 字节），已中止'); }
      chunks.push(buf);
    }
    return Buffer.concat(chunks).toString('utf8');
  }
  // 无流式 body（测试注入/旧 fetch 实现）：text() 后按字节数复核
  const txt = typeof r.text === 'function' ? await r.text()
    : typeof r.json === 'function' ? JSON.stringify(await r.json()) : '';
  if (Buffer.byteLength(txt, 'utf8') > maxBytes) throw new Error('响应过大（>' + Math.round(maxBytes / 1024 / 1024) + 'MB），已中止');
  return txt;
}
async function fetchCandidate(url, fetchImpl, kind, timeoutMs = 12000, maxBytes = FETCH_CANDIDATE_MAX_BYTES, opts = {}) {
  const ctrl = new AbortController();
  const onExternalAbort = () => ctrl.abort();
  if (opts.signal) {
    if (opts.signal.aborted) ctrl.abort();
    else if (opts.signal.addEventListener) opts.signal.addEventListener('abort', onExternalAbort, { once: true });
  }
  // 连接/正文总超时默认 12s（旧 6s 经代理+302 链经常不够）；与 dlOnce
  // 连接超时同口径放宽，竞速候选仍靠 stagger 并行不等满。
  const timer = setTimeout(() => ctrl.abort(), timeoutMs || 12000);
  try {
    // P2 安全①：清单/SUMS 拉取同样逐跳校验重定向（镜像 302 内网不跟）；
    // 走 session/代理（模块级注入）时 skipDns 只留字面量闸（fake-ip 不误杀）
    const r = await netguard.fetchManualRedirect(fetchImpl || _fetchImpl || fetch, url,
      { ...HDRS, signal: ctrl.signal },
      { guard: true, skipDns: !!(fetchImpl || _fetchImpl), lookupImpl: opts.lookupImpl });
    if (!r.ok) {
      const status = r.status;
      try { if (r.body && r.body.cancel) await r.body.cancel(); } catch (e) {}
      throw new Error('HTTP ' + status);
    }
    const txt = await readCappedBody(r, ctrl, maxBytes);
    return kind === 'json' ? JSON.parse(txt) : txt;
  } catch (e) {
    if (e && /响应过大/.test(String(e.message || e))) throw e;
    throw new Error(/abort/i.test(String(e && (e.name + ' ' + e.message))) ? '连接超时' : String((e && e.message) || e));
  } finally {
    clearTimeout(timer);
    if (opts.signal && opts.signal.removeEventListener) opts.signal.removeEventListener('abort', onExternalAbort);
  }
}
// P3 降级链死源：清单候选旧逐个串行（每候选最长 10s，4 源全死 40s/清单，
// 五引擎串行首启数分钟）。现直连先行、1.2s 未回则镜像并行竞速，首个
// 通过校验者胜（pin/签名校验在 attempt 内，伪造清单赢不了竞速）；
// 直连快速失败立即启动镜像不等满间隔。
function raceCandidates(candidates, attempt, staggerMs = 1200) {
  return new Promise((resolve, reject) => {
    let started = 0, settled = false, failures = 0, lastErr = null, timer = null;
    const ctrls = [];
    const abortLosers = () => { for (const c of ctrls) { try { c.abort(); } catch (e) {} } };
    const launch = () => {
      while (started < candidates.length) {
        const cand = candidates[started++];
        const ctrl = new AbortController();
        ctrls.push(ctrl);
        Promise.resolve().then(() => attempt(cand, ctrl.signal)).then(v => {
          if (!settled) { settled = true; if (timer) clearTimeout(timer); abortLosers(); resolve(v); }
        }, e => {
          failures++; lastErr = e;
          if (settled) return;
          if (started < candidates.length && started === 1) launch();   // 直连快速失败：立即竞速
          else if (failures >= candidates.length) { settled = true; if (timer) clearTimeout(timer); reject(lastErr); }
        });
        if (started === 1 && candidates.length > 1) {
          timer = setTimeout(() => { if (!settled) launch(); }, staggerMs);
          if (timer.unref) timer.unref();
          return;
        }
      }
    };
    if (!candidates.length) return reject(new Error('无候选源'));
    launch();
  });
}
// P1③ 上游 SUMS 只许直连官方：不展开镜像候选，失败即抛（调用方回落
// pin 清单条目或 fail-closed），镜像给的 SUMS 一律不采信。传输可经
// 用户/系统代理到官方（CONNECT 隧道内 TLS 源站认证不变），代理只是
// 管道、改不了 SUMS 内容；ghproxy 类镜像在代理处终止 TLS 才被禁。
async function fetchTextDirect(url, fetchImpl, opts = {}) {
  return fetchCandidate(url, fetchImpl, 'text', opts.timeoutMs);
}
// 拉 JSON 清单并采信判定（P1②）：带 sig 必须验过；未签名必须与随包
// pin 摘要一致——镜像只作传输，伪造清单+二进制自洽哈希也过不了 pin。
// opts.pins 仅供测试注入（生产走随包 engine_manifest_pins.json）。
async function fetchManifestJson(url, fetchImpl, opts = {}) {
  const name = String(url || '').split(/[?#]/)[0].split('/').pop();
  const stagger = opts.timeoutMs ? Math.min(1200, Math.max(5, opts.timeoutMs / 3)) : 1200;
  try {
    return await raceCandidates(mirrorCandidates(url), async (cand, signal) => {
      const j = await fetchCandidate(cand, fetchImpl, 'json', opts.timeoutMs, undefined, { signal });
      const v = manifestPin.verifyManifest(name, j, { pins: opts.pins, requireSig: opts.requireSig });
      if (!v.ok) throw new Error(v.reason);
      return j;
    }, stagger);
  } catch (e) {
    throw new Error('清单拉取失败（直连+镜像均不通或未通过 pin/签名校验）: ' + String((e && e.message) || e));
  }
}
async function fetchStableEntry(key, fetchImpl, opts = {}) {
  const j = await fetchManifestJson('https://guanyafei00.github.io/fetchie-rules/engine-stable.json', fetchImpl, opts);
  const entries = j.entries && typeof j.entries === 'object' ? j.entries : j;
  return validateStableEntry(key, entries && entries[key]);
}

// gallery-dl 官方 sha256 pin（版本→exe 哈希，抄自 Codeberg SHA256SUMS；离线可用，新版本靠 gdlExpected 拉 SHA256SUMS 自校验）
const GDL_PIN = { '1.32.15': 'd6c8ac8ffdc9194e90787225e70d0a7c9eeed23dd41c9574e235632b6f9593a4' };
// gallery-dl Win 真实两源（顺序锁定，首启/更新同口径）：①Codeberg 官方
// ②GitHub 同 tag 副本（github.com URL 在 dl() 里自动展开国内镜像竞速）。
// 旧第三源「Keepsake Release 副本」已删：发布流水线从不产 gallery-dl.exe
// 资产，该源恒 404 是死源，只会拖慢竞速/误导排障。
function gdlSources(tag) {
  return [
    { label: 'Codeberg官方', url: `https://codeberg.org/mikf/gallery-dl/releases/download/${tag}/gallery-dl.exe` },
    { label: 'GitHub副本', url: `https://github.com/mikf/gallery-dl/releases/download/${tag}/gallery-dl.exe` },
  ];
}

// 期望哈希 fail-closed——pin 表优先，否则拉 Codeberg 官方 SHA256SUMS（覆盖未来新版本，无需发版更新 pin 表）
const _sumsCache = {};   // tag → sha256
async function gdlExpected(tag, fetchImpl) {
  if (GDL_PIN[tag]) return GDL_PIN[tag];
  if (!(tag in _sumsCache)) {
    // P1③ SHA256SUMS 只许直连 Codeberg 官方（镜像可与二进制自洽投毒）
    const txt = await fetchTextDirect(`https://codeberg.org/mikf/gallery-dl/releases/download/${tag}/SHA256SUMS`, fetchImpl);   // 实测文件名无 .txt
    const sha = parseSums(txt, 'gallery-dl.exe');   // 精确文件名匹配（endsWith 会误吃 old-gallery-dl.exe 行）
    if (!sha) throw new Error('SHA256SUMS 里没有 gallery-dl.exe 条目');
    _sumsCache[tag] = sha;
  }
  return _sumsCache[tag];
}

function sha256File(p) {
  const h = crypto.createHash('sha256');
  h.update(fs.readFileSync(p));
  return h.digest('hex');
}

// gallery-dl 最新「带 gallery-dl.exe 二进制」的 tag（Codeberg API 不限流）
// 实测：新版发布初期可能只有源码资产（v1.32.16 无二进制），要往后找最近一个带 exe 的版本
async function gdlTag(fetchImpl) {
  // P1③ tag 元数据只许直连官方 API（镜像可把 tag 指到旧版/伪造版）
  let list = null, last;
  try {
    list = await fetchCandidate('https://codeberg.org/api/v1/repos/mikf/gallery-dl/releases?limit=10', fetchImpl, 'json');
  } catch (e) { last = e; }
  if (!Array.isArray(list)) throw new Error('codeberg API 直连拉取失败: ' + String((last && last.message) || last));
  for (const j of list) {
    if ((j.assets || []).some(x => x.name === 'gallery-dl.exe')) return j.tag_name;
  }
  throw new Error('codeberg 最近 10 个 release 均无 gallery-dl.exe');
}

// P1③ 首启上游引擎解析（yt-dlp/gallery-dl）：期望哈希只能来自锚定来源——
// ①直连官方 tag+SUMS（TLS 源站认证）②pin 锚定的 engine-stable 条目
// （随包 pin 摘要覆盖，镜像改清单即被拒）。镜像只在 dl() 里供二进制
// 字节。两路皆不可得 fail-closed，绝不采信镜像给的 SUMS/tag。
// 返回 { version, url, expectSha, source }（gdl 为 sources 列表）。
async function resolveYtDlpBoot({ isWin, fetchImpl, pins } = {}) {
  const asset = isWin ? 'yt-dlp.exe' : 'yt-dlp_macos';
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 10000);
    let loc = '';
    try {
      const locRes = await (fetchImpl || _fetchImpl || fetch)('https://github.com/yt-dlp/yt-dlp/releases/latest',
        { ...HDRS, redirect: 'manual', signal: ctrl.signal });
      loc = (locRes.headers && locRes.headers.get && locRes.headers.get('location')) || '';
      try { if (locRes.body && locRes.body.cancel) await locRes.body.cancel(); } catch (e) {}
    } finally { clearTimeout(timer); }
    // P2 安全①：跳转目标只认 github.com 本域（tag 再拼回官方 URL，跳转
    // 目标本身从不被请求；域校验防 tag 提取被站外跳转误导）
    try { const lu = new URL(loc); if (lu.protocol !== 'https:' || lu.hostname !== 'github.com' || lu.username) loc = ''; } catch (e) { loc = ''; }
    const tag = (loc.match(/tag\/([^/?#]+)/) || [])[1] || null;
    if (!tag || !/^[\w.-]+$/.test(tag)) throw new Error('无法解析 yt-dlp 最新版本 tag（直连官方）');
    const sumsUrl = `https://github.com/yt-dlp/yt-dlp/releases/download/${tag}/SHA2-256SUMS`;
    const expect = parseSums(await fetchTextDirect(sumsUrl, fetchImpl), asset);
    if (!expect) throw new Error('官方 SHA2-256SUMS 里没有 ' + asset + ' 条目');
    return { version: tag, asset, expectSha: expect, source: 'upstream-direct',
      url: `https://github.com/yt-dlp/yt-dlp/releases/download/${tag}/${asset}` };
  } catch (directErr) {
    try {
      const c = await fetchStableEntry(asset, fetchImpl, { pins });
      return { version: c.version, asset, expectSha: c.sha256, source: 'pinned-stable', url: c.url };
    } catch (e) {
      throw new Error('无法获取可信 yt-dlp 校验和（直连官方 SUMS 不通且 pin 清单无 ' + asset
        + ' 条目），拒绝安装未校验二进制以防镜像投毒；可稍后重启重试，或在设置页「从本地文件安装」手动导入'
        + '（直连错误: ' + String((directErr && directErr.message) || directErr).slice(0, 80) + '）');
    }
  }
}
async function resolveGdlBoot({ fetchImpl, pins } = {}) {
  try {
    const tag = await gdlTag(fetchImpl);
    const expect = await gdlExpected(tag, fetchImpl);   // pin 表命中免网络；否则直连 SUMS
    return { version: tag, expectSha: expect, source: 'upstream-direct', sources: gdlSources(tag) };
  } catch (directErr) {
    try {
      const c = await fetchStableEntry('gallery-dl.exe', fetchImpl, { pins });
      // pin 清单条目同两源口径：从条目 URL 抽 tag 展开 Codeberg→GitHub
      // （顺序锁定）；条目指向非两源（如已删的 Keepsake 副本死源）则
      // validateStableEntry 的 allowlist 已先行拒绝，此处抽不到 tag 同样拒。
      const m = /^https:\/\/(?:codeberg\.org|github\.com)\/mikf\/gallery-dl\/releases\/download\/([^/]+)\/gallery-dl\.exe$/.exec(c.url);
      if (!m) throw new Error('pin 清单 gallery-dl.exe 条目不在真实两源内: ' + c.url);
      return { version: c.version, expectSha: c.sha256, source: 'pinned-stable', sources: gdlSources(m[1]) };
    } catch (e) {
      throw new Error('无法获取可信 gallery-dl 校验和（直连官方 API/SUMS 不通且 pin 清单无 gallery-dl.exe 条目），'
        + '拒绝下载以防镜像投毒；可稍后重启重试，或在设置页「从本地文件安装」手动导入'
        + '（直连错误: ' + String((directErr && directErr.message) || directErr).slice(0, 80) + '）');
    }
  }
}

// Zip Slip 防护（bug hunt P2 安全④）：Expand-Archive 在不同 PowerShell/
// .NET 版本上对 ../ 与绝对路径条目的防护不一致（待真机验证项），不把安
// 全押在解压器行为上——解压前先解析 zip 中央目录逐条校验：拒绝对路径/
// 盘符/.. 段/NUL/符号链接条目（unix 外部属性），任一命中整包拒绝。
// 只 seek 读尾部+中央目录，不整包入内存（ffmpeg zip ~100MB）。
// 解压总量上限（zip bomb 防护）：中央目录声明的 uncompressed 总和超
// 2GiB 整包拒绝（ffmpeg essentials 解压含 doc 约数百 MB，2GiB 余量足）；
// 声明值可谎报，Expand-Archive 实际写盘仍靠 staging+超时兜底，但声明
// 超限的包在解压前就拦下，不给它灌盘机会。opts.maxUncompressedBytes 供单测。
const ZIP_MAX_UNCOMPRESSED = 2 * 1024 * 1024 * 1024;
function validateZipEntries(zipPath, opts = {}) {
  const maxUncompressed = opts.maxUncompressedBytes > 0 ? opts.maxUncompressedBytes : ZIP_MAX_UNCOMPRESSED;
  let fd = null;
  try {
    const st = fs.statSync(zipPath);
    if (!st.isFile() || st.size < 22) return { ok: false, reason: 'zip 文件无效（过小）' };
    fd = fs.openSync(zipPath, 'r');
    const readAt = (len, pos) => {
      if (len < 0 || pos < 0 || pos + len > st.size) return null;
      const buf = Buffer.alloc(len);
      let got = 0;
      while (got < len) {
        const n = fs.readSync(fd, buf, got, len - got, pos + got);
        if (!n) return null;
        got += n;
      }
      return buf;
    };
    // EOCD：尾部 64KB+22 内从后往前找签名且注释长度严丝合缝
    const tailLen = Math.min(st.size, 65557);
    const tail = readAt(tailLen, st.size - tailLen);
    if (!tail) return { ok: false, reason: 'zip 尾部读取失败' };
    let eocd = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) === 0x06054b50 && i + 22 + tail.readUInt16LE(i + 20) === tailLen) { eocd = i; break; }
    }
    if (eocd < 0) return { ok: false, reason: 'zip 中央目录定位失败（非有效 zip）' };
    let count = tail.readUInt16LE(eocd + 10);
    let cdSize = tail.readUInt32LE(eocd + 12);
    let cdOffset = tail.readUInt32LE(eocd + 16);
    if (count === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff) {
      // ZIP64：EOCD 前 20 字节 locator → zip64 EOCD record
      const locPos = st.size - tailLen + eocd - 20;
      const loc = readAt(20, locPos);
      if (!loc || loc.readUInt32LE(0) !== 0x07064b50) return { ok: false, reason: 'zip64 定位失败' };
      const rec = readAt(56, Number(loc.readBigUInt64LE(8)));
      if (!rec || rec.readUInt32LE(0) !== 0x06064b50) return { ok: false, reason: 'zip64 中央目录定位失败' };
      count = Number(rec.readBigUInt64LE(32));
      cdSize = Number(rec.readBigUInt64LE(40));
      cdOffset = Number(rec.readBigUInt64LE(48));
    }
    if (!Number.isSafeInteger(count) || count < 0 || count > 20000) return { ok: false, reason: 'zip 条目数异常: ' + count };
    if (cdSize > 64 * 1024 * 1024 || cdOffset + cdSize > st.size) return { ok: false, reason: 'zip 中央目录大小异常' };
    const cd = readAt(cdSize, cdOffset);
    if (!cd) return { ok: false, reason: 'zip 中央目录读取失败' };
    let pos = 0, seen = 0, totalUncompressed = 0;
    while (pos + 46 <= cdSize) {
      if (cd.readUInt32LE(pos) !== 0x02014b50) return { ok: false, reason: 'zip 中央目录结构损坏' };
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      const extAttr = cd.readUInt32LE(pos + 38);
      const nameEnd = pos + 46 + nameLen;
      if (nameEnd + extraLen + commentLen > cdSize) return { ok: false, reason: 'zip 中央目录结构损坏' };
      const name = cd.subarray(pos + 46, nameEnd).toString('utf8');
      const bad = !name || name.includes('\0')
        || name.startsWith('/') || name.startsWith('\\') || /^[a-zA-Z]:/.test(name)
        || name.split(/[/\\]/).includes('..')
        || (((extAttr >>> 16) & 0o170000) === 0o120000);   // unix 符号链接条目
      if (bad) return { ok: false, reason: 'zip 含越界条目（Zip Slip 防护），已拒绝解压: ' + name.slice(0, 120) };
      // uncompressed 声明量累计（ZIP64 占位 0xffffffff 时真值在 extra
      // 0x0001 块，按 uncomp/comp/offset 顺序只出现占位字段）
      let uncomp = cd.readUInt32LE(pos + 24);
      const comp = cd.readUInt32LE(pos + 20);
      const localOff = cd.readUInt32LE(pos + 42);
      if (uncomp === 0xffffffff || comp === 0xffffffff || localOff === 0xffffffff) {
        let found = null;
        for (let ep = nameEnd; ep + 4 <= nameEnd + extraLen;) {
          const id = cd.readUInt16LE(ep), len = cd.readUInt16LE(ep + 2);
          if (ep + 4 + len > nameEnd + extraLen) return { ok: false, reason: 'zip 中央目录结构损坏' };
          if (id === 0x0001) { found = { at: ep + 4, len }; break; }
          ep += 4 + len;
        }
        if (!found) return { ok: false, reason: 'zip64 条目缺 extra 尺寸，已拒绝解压: ' + name.slice(0, 120) };
        let at = found.at;
        const take64 = () => {
          if (at + 8 > found.at + found.len) return null;
          const v = Number(cd.readBigUInt64LE(at)); at += 8; return v;
        };
        if (uncomp === 0xffffffff) { uncomp = take64(); if (uncomp === null) return { ok: false, reason: 'zip64 条目尺寸损坏，已拒绝解压' }; }
        if (comp === 0xffffffff && take64() === null) return { ok: false, reason: 'zip64 条目尺寸损坏，已拒绝解压' };
        if (localOff === 0xffffffff && take64() === null) return { ok: false, reason: 'zip64 条目尺寸损坏，已拒绝解压' };
      }
      if (!Number.isSafeInteger(uncomp) || uncomp < 0) return { ok: false, reason: 'zip 条目解压尺寸异常，已拒绝解压' };
      totalUncompressed += uncomp;
      if (totalUncompressed > maxUncompressed)
        return { ok: false, reason: 'zip 解压总量超上限（声明 ' + totalUncompressed + ' 字节 > ' + maxUncompressed + '），已拒绝解压' };
      seen++;
      pos = nameEnd + extraLen + commentLen;
    }
    if (seen !== count) return { ok: false, reason: 'zip 条目数与中央目录不符' };
    return { ok: true, entries: seen, totalUncompressed };
  } catch (e) {
    return { ok: false, reason: 'zip 校验失败: ' + String((e && e.message) || e) };
  } finally { if (fd !== null) { try { fs.closeSync(fd); } catch (e) {} } }
}

// win 解压：PowerShell Expand-Archive（把 zip 内的 ffmpeg.exe 提到 destDir）
// 路径里的单引号会截断 PS 字符串（甚至注入命令），PS 单引号串里 '' 才是一个字面单引号
// v0.1.9 修复：解压出的 ffmpeg-*-essentials_build 目录（含 doc/ 约 500MB）此前从不清理，
// 每次重下都往安装目录里堆一座垃圾山——复制出 ffmpeg.exe 后整个删掉
function winExpand(zipPath, destDir, opts = {}) {
  // P2 安全④：解压前 Zip Slip 条目校验（不押 Expand-Archive 版本行为）
  const zv = validateZipEntries(zipPath, opts);
  if (!zv.ok) return Promise.reject(new Error(zv.reason));
  // 1.2：解压到 staging 目录 → exe 哈希校验 → .part 原子 rename，失败不覆盖现有 ffmpeg.exe
  const staging = path.join(destDir, '.ffmpeg-staging-' + process.pid);
  const part = path.join(destDir, 'ffmpeg.exe.part');
  const cleanup = () => { try { fs.rmSync(staging, { recursive: true, force: true }); } catch (e) {} try { fs.unlinkSync(part); } catch (e) {} };
  // staging 体积上限：中央目录声明总量已过 2GiB 闸，但声明可谎报——
  // 实际写盘以声明量+余量（64MiB 与 10% 取大）为 cap 轮询监控，
  // 超限立即杀解压进程并清理 staging，不给 zip bomb 灌满磁盘的机会。
  const cap = opts.maxStagingBytes > 0 ? opts.maxStagingBytes
    : Math.min(ZIP_MAX_UNCOMPRESSED,
        (zv.totalUncompressed || 0) + Math.max(64 * 1024 * 1024, Math.ceil((zv.totalUncompressed || 0) * 0.1)));
  return new Promise((res, rej) => {
    try { fs.rmSync(staging, { recursive: true, force: true }); fs.mkdirSync(staging, { recursive: true }); } catch (e) { return rej(e); }
    const q = s => String(s).replace(/'/g, "''");
    const ps = `Expand-Archive -LiteralPath '${q(zipPath)}' -DestinationPath '${q(staging)}' -Force; ` +
      `$f = Get-ChildItem -Path '${q(staging)}' -Recurse -Filter 'ffmpeg.exe' | Select-Object -First 1; ` +
      `if ($f) { Copy-Item $f.FullName '${q(part)}' -Force; 'OK' } else { 'MISS' }`;
    // 自管 spawn（不用 runSpawn）：需要子进程句柄做体积超限杀进程。
    // 超时杀+双管道排空只留尾部，语义同 runSpawn。spawnImpl 可注入单测。
    const spawnImpl = opts.spawnImpl || spawn;
    let child;
    try {
      child = spawnImpl('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', ps],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { cleanup(); return rej(e); }
    let out = '', err = '', settled = false, timedOut = false, oversize = false;
    const append = (cur, d) => { const t = cur + d; return t.length > 65536 ? t.slice(t.length - 65536) : t; };
    if (child.stdout) child.stdout.on('data', d => { out = append(out, d); });
    if (child.stderr) child.stderr.on('data', d => { err = append(err, d); });
    let killGrace = null;
    const killChild = () => {
      try { child.kill('SIGKILL'); } catch (e) {}
      // 杀后宽限：close 迟迟不来也不无限挂（引擎锁），强制结算清理
      if (!killGrace) {
        killGrace = setTimeout(() => finish(null, null), opts.killGraceMs > 0 ? opts.killGraceMs : 5000);
        if (killGrace.unref) killGrace.unref();
      }
    };
    const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : 5 * 60 * 1000;
    const timer = setTimeout(() => { timedOut = true; killChild(); }, timeoutMs);
    if (timer.unref) timer.unref();
    // 体积轮询：默认 500ms 一查，超 cap 杀进程（close 后统一清理结算，
    // 进程未死时 staging 文件被占用删不干净，必须等 close）。
    const poll = setInterval(() => {
      if (settled || oversize) return;
      if (dirSizeCapped(staging, cap) > cap) { oversize = true; killChild(); }
    }, opts.pollMs > 0 ? opts.pollMs : 500);
    // poll 不 unref：解压结算前它必须活着（finish 时 clearInterval）
    const finish = async (code, spawnErr) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer); clearInterval(poll); if (killGrace) clearTimeout(killGrace);
      try {
        if (oversize)
          throw new Error('zip 解压体积超上限（staging 超过 ' + cap + ' 字节），已终止解压并清理');
        if (spawnErr && !timedOut) throw spawnErr;
        if (!(code === 0 && out.includes('OK') && fs.existsSync(part)))
          throw new Error('Expand-Archive 失败 code=' + code + (timedOut ? '（超时已终止）' : '') + (err ? '：' + String(err).trim().slice(-160) : ''));
        if (opts.exeSha256 && sha256File(part) !== String(opts.exeSha256).toLowerCase()) throw new Error('ffmpeg.exe sha256 与 pin 不符，已丢弃');
        fsyncFile(part);
        // ffmpeg 正被占用（转写中）时 rename EPERM/EBUSY：等待重试
        await renameWithRetry(part, path.join(destDir, 'ffmpeg.exe'), opts);
        if (!opts.keepSource) { try { if (fs.existsSync(zipPath)) fs.unlinkSync(zipPath); } catch (e) {} }   // keepSource：用户自选的原 zip 绝不删（P2）
        cleanup();
        res();
      } catch (e) { cleanup(); rej(e); }
    };
    child.on('error', e => finish(null, e));
    child.on('close', code => finish(code, null));
  });
}

// 引擎可执行性快速探测（2026-12-09 自愈闸：文件在 + 有执行位 ≠ 能跑——arm64 包在 Intel 上
// exec format error 实锤，X_OK 照样通过。boot 时对已存在的二进制 spawn --version，跑不动就重装）
function quickProbeOnce(p, args, timeoutMs) {
  return new Promise(resolve => {
    let child;
    try { child = spawn(p, args, { windowsHide: true }); }
    catch (e) { return resolve({ ok: false, reason: 'spawn', code: e && e.code, detail: String((e && e.message) || e).slice(0, 120) }); }
    let done = false, errOut = '', outTxt = '';
    // 排空但限长（夜审计⑧防狂刷撑爆）；stderr 保留尾部供失败显形——
    // 旧实现 stdio:'ignore' 把真实原因（缺 DLL/架构不符/杀软拦截）全吞，
    // 用户只看到「探测失败」无从定位（2026-12-16 真机反馈）
    if (child.stdout) child.stdout.on('data', d => { if (outTxt.length < 4096) outTxt += d; });
    if (child.stderr) child.stderr.on('data', d => { if (errOut.length < 4096) errOut += d; });
    const timer = setTimeout(() => { if (!done) { done = true; try { child.kill('SIGKILL'); } catch (e) {} resolve({ ok: false, reason: 'timeout', detail: '探测超时' }); } }, timeoutMs);
    child.on('error', e => { if (!done) { done = true; clearTimeout(timer); resolve({ ok: false, reason: 'spawn', code: e && e.code, detail: ((e && e.code) || '') + ' ' + String((e && e.message) || e).slice(0, 100) }); } });
    child.on('close', code => { if (!done) { done = true; clearTimeout(timer); resolve({ ok: code === 0, reason: code === 0 ? 'ok' : 'exit', code, out: outTxt, err: errOut, detail: code === 0 ? '' : ('exit ' + code + (errOut.trim() ? '：' + errOut.trim().split(/\r?\n/).slice(-2).join(' ').slice(0, 120) : '')) }); } });
  });
}
// 复审第三批 P3 探活假阴性：PyInstaller 冷启动/杀软扫描/系统繁忙时首探
// 超时或瞬时非零退出，旧实现直接判「引擎缺失/损坏」→ 重复下载覆盖好引擎
// （甚至隔离好副本）。明确不可执行（ENOENT/EACCES/ENOEXEC）不重试；
// 超时/非零退出等可瞬时失败重试一次，两次都失败才判坏。
// 探测带细节+退避重试：换装后立即 spawn 新 exe，Windows 杀软扫描/文件
// 占用常以 EACCES/EBUSY/EPERM 瞬时拒绝——旧实现把 EACCES 列入不重试
// 且只重试一次无间隔，好新版被误判回滚（2026-12-16 真机）。明确不存在/
// 架构不符（ENOENT/ENOEXEC）才不重试；其余退避重试 2 次。
async function quickProbeDetailed(p, args, timeoutMs = 15000, opts = {}) {
  const sleep = opts.sleepImpl || (ms => new Promise(r => setTimeout(r, ms)));
  let last = null;
  for (let attempt = 0; attempt < 3; attempt++) {
    last = await quickProbeOnce(p, args, timeoutMs);
    if (last.ok) return last;
    if ((args || []).includes('--help') && /usage/i.test(String(last.out || '') + String(last.err || ''))) return { ...last, ok: true, reason: 'ok-help' };
    if (last.reason === 'spawn' && ['ENOENT', 'ENOEXEC'].includes(last.code)) return last;
    if (attempt < 2) await sleep(attempt === 0 ? 600 : 1800);
  }
  return last;
}
async function quickProbe(p, args, timeoutMs = 15000) {
  return (await quickProbeDetailed(p, args, timeoutMs)).ok;
}

// mac 装后加固（对齐 autoupdate.updateEngine 的 mac 通道）：chmod 0755 已由 dlOnce 做，
// 这里补「剥下载隔离属性 + ad-hoc 重签」——ffmpeg-static 等无签名二进制在某些 macOS 配置下
// 隔离属性/无签名会被 exec 拒。两项失败都不阻断（探测闸随后会如实暴露跑不动的真相）
async function macHarden(p) {
  // 夜审计⑧：xattr/codesign 无超时+管道不排空会占死引擎锁——runSpawn 兜底，
  // 失败仍不阻断（探测闸随后如实暴露）。
  await runSpawn('xattr', ['-d', 'com.apple.quarantine', p], { timeoutMs: 30000 });
  await runSpawn('codesign', ['--force', '-s', '-', p], { timeoutMs: 60000 });
}

const PROBE_ARGS = { 'yt-dlp': ['--ignore-config', '--version'], 'gallery-dl': ['--config-ignore', '--version'], 'ffmpeg': ['-version'], 'bili-probe': ['--version'], 'whisper': ['--help'] };
// 平台引擎清单：win/mac 均五件套首启下载（安装包不带任何引擎二进制）
function platformEngines(platform) {
  return (platform === 'darwin' || platform === 'win32')
    ? ['yt-dlp', 'ffmpeg', 'gallery-dl', 'bili-probe', 'whisper'] : [];
}
// whisper win 动态链接全集（exe + 12 DLL，与仓库 resources/bin/whisper 一一对应；
// manifest 枚举写死，多一少一/改名一律拒装，防清单被塞任意文件落盘）
const WIN_WHISPER_FILES = ['whisper-cli.exe', 'whisper.dll', 'ggml.dll', 'ggml-base.dll',
  'ggml-cpu-x64.dll', 'ggml-cpu-sse42.dll', 'ggml-cpu-haswell.dll', 'ggml-cpu-alderlake.dll',
  'ggml-cpu-cannonlake.dll', 'ggml-cpu-cascadelake.dll', 'ggml-cpu-icelake.dll',
  'ggml-cpu-sandybridge.dll', 'ggml-cpu-skylakex.dll'];
// win 自家 Release manifest 解析（fail-closed）：version 必备、asset 枚举写死、
// sha256 64 位十六进制；whisper files 须恰为 WIN_WHISPER_FILES 全集（顺序不限）。
// 返回 { version, files: [{asset, sha256, size}] }（bili-probe 单文件同形，调用方统一下载）
function parseWinEngineManifest(engine, m) {
  const want = engine === 'bili-probe' ? ['bili-probe.exe']
    : engine === 'whisper' ? WIN_WHISPER_FILES : null;
  if (!want) throw new Error('win manifest 未知引擎，拒绝: ' + engine);
  if (!m || typeof m !== 'object' || !m.version) throw new Error(engine + '-win.json 清单不完整（缺 version），拒绝安装');
  const files = Array.isArray(m.files) && m.files.length ? m.files
    : (m.asset && m.sha256 ? [{ asset: m.asset, sha256: m.sha256, size: m.size }] : null);
  if (!files) throw new Error(engine + '-win.json 清单不完整（缺 files/asset+sha256），拒绝安装');
  const seen = new Set();
  const out = files.map(f => {
    if (!f || !want.includes(f.asset) || seen.has(f.asset) || !/^[0-9a-f]{64}$/i.test(String(f.sha256 || ''))) {
      throw new Error(engine + '-win.json 条目不在固定枚举或 sha256 不合法，拒绝: ' + (f && f.asset));
    }
    seen.add(f.asset);
    return { asset: f.asset, sha256: String(f.sha256).toLowerCase(), size: Number(f.size) || 0 };
  });
  if (seen.size !== want.length) throw new Error(engine + '-win.json 文件全集不齐（' + seen.size + '/' + want.length + '），拒绝安装');
  if (m.asset && m.asset !== want[0]) throw new Error(engine + '-win.json 主资产不符，拒绝: ' + m.asset);
  if (m.sha256 && String(m.sha256).toLowerCase() !== out.find(f => f.asset === want[0]).sha256) {
    throw new Error(engine + '-win.json 主资产 sha256 与 files 不一致，拒绝安装');
  }
  return { version: m.version, files: out };
}
// whisper win 安装基线（P2 DLL 自愈）：装机时把 manifest 全集哈希落盘
// whisper/.installed.json，boot 逐文件比对——DLL 缺失/被换/混版（exe 与 DLL
// 不同版本，--help 探测照样过、真转写才崩）一律判缺失，整套重下自愈。
// 无基线的存量安装无法证明全集同版，同样判缺失重下一次建立基线
// （重下失败时旧文件原样保留、仍可转写，只是 boot 如实报错）。
const WHISPER_BASELINE = '.installed.json';
function whisperBaselinePath(binDir) { return path.join(binDir, 'whisper', WHISPER_BASELINE); }
function writeWhisperBaseline(binDir, version, files) {
  const dest = whisperBaselinePath(binDir);
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  const part = dest + '.part';
  const body = JSON.stringify({ version: version || '', at: new Date().toISOString(),
    files: files.map(f => ({ asset: f.asset, sha256: String(f.sha256).toLowerCase(), size: Number(f.size) || 0 })) });
  const fd = fs.openSync(part, 'w');
  try { fs.writeFileSync(fd, body); fsyncFd(fd); } finally { fs.closeSync(fd); }
  fs.renameSync(part, dest);
}
// 当前盘上全集的哈希清单（迁移/手动导入采信现有整套时建基线用）
function whisperDiskFiles(binDir) {
  return WIN_WHISPER_FILES.map(asset => {
    const p = path.join(binDir, 'whisper', asset);
    return { asset, sha256: sha256File(p), size: fs.statSync(p).size };
  });
}
// 全集校验：文件齐 + 大小下限 +（基线在场时）逐文件 sha256/size 与基线一致。
// requireBaseline=false 仅供 healBadCopies 查随包备用目录（随包整套无基线，
// 不能因此判备用好版缺失而放弃回退）；userData 落点必须带基线。
function whisperSetOk(binDir, opts = {}) {
  const dir = path.join(binDir, 'whisper');
  for (const f of WIN_WHISPER_FILES) {
    try { if (fs.statSync(path.join(dir, f)).size < 1024) return false; } catch (e) { return false; }
  }
  let base = null;
  try { base = JSON.parse(fs.readFileSync(whisperBaselinePath(binDir), 'utf8')); } catch (e) {}
  if (!base) return opts.requireBaseline === false;
  const files = Array.isArray(base.files) ? base.files : [];
  if (files.length !== WIN_WHISPER_FILES.length) return false;
  const byAsset = new Map(files.map(f => [f && f.asset, f]));
  for (const asset of WIN_WHISPER_FILES) {
    const ent = byAsset.get(asset);
    if (!ent || !/^[0-9a-f]{64}$/i.test(String(ent.sha256 || ''))) return false;
    const p = path.join(dir, asset);
    try {
      if (ent.size && fs.statSync(p).size !== Number(ent.size)) return false;
      if (sha256File(p) !== String(ent.sha256).toLowerCase()) return false;   // 混版/被换 DLL
    } catch (e) { return false; }
  }
  return true;
}
function engineFilePath(binDir, n, platform) {
  // whisper 落点与 asr.js 约定一致：bin/whisper/whisper-cli(.exe)；其余引擎平铺 binDir
  // （复审第二批 P2：win 此前漏 .exe，自愈/缺失判定查的是不存在的无后缀路径）
  return n === 'whisper' ? path.join(binDir, 'whisper', platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli')
    : path.join(binDir, platform === 'win32' ? n + '.exe' : n);
}
// 单引擎缺失判定四连：①文件不存在 ②空/过小（中断残骸）③无执行位（非 win）
// ④跑不动（spawn 探测）。P2：win 已存引擎此前跳过④，损坏（截断/错架构/被杀软隔离
// 成空壳）永不自愈——现 win 同跑 quickProbe（30s 容 PyInstaller 冷启动，防误判重下循环）
async function engineMissing(binDir, n, platform, opts = {}) {
  const p = engineFilePath(binDir, n, platform);
  if (!fs.existsSync(p)) return true;
  // P3 探活三重重复：ensureEngines 一轮内 heal/need/锁内复检对同一文件
  // 各 spawn 一次 --version（坏引擎还重试）。opts.probeCache 按
  // 路径+size+mtime+基线口径缓存本轮结果，文件被替换指纹变即失效。
  let cacheKey = null;
  if (opts.probeCache) {
    try {
      const st = fs.statSync(p);
      cacheKey = [p, st.size, Math.round(st.mtimeMs), platform, opts.requireBaseline === false ? 'nb' : 'b'].join('|');
      if (opts.probeCache.has(cacheKey)) return opts.probeCache.get(cacheKey);
    } catch (e) { return true; }
  }
  const done = v => { if (cacheKey) opts.probeCache.set(cacheKey, v); return v; };
  // whisper-cli.exe 本体仅 468KB（动态链接靠 DLL），512KB 闸会把它恒判缺失、每启重下
  const minBytes = n === 'whisper' ? 1024 * 256 : 1024 * 512;
  try { if (fs.statSync(p).size < minBytes) return done(true); } catch (e) { return done(true); }
  // P2 win whisper DLL 全集校验：exe 在+--help 能跑 ≠ 整套同版可用（ggml-cpu-*
  // 按 CPU 特征动态加载，缺失/混版要到真转写才崩）。全集/基线哈希不过判缺失，
  // needEngines 整套重下自愈。mac whisper 是静态单文件，不走此闸。
  if (n === 'whisper' && platform === 'win32' && !whisperSetOk(binDir, opts)) return done(true);
  // 杀软拦截场景防重下死循环（2026-12-18 真机：下载+校验成功→装后探测被拦 exit 1→
  // 回滚→下轮检查探测仍被拦判缺失→再下 8MB→无限循环）。文件在场+安装账本哈希与
  // 实盘一致 → 视为已装，跳过探测——安装时已过全集 sha256 校验，探测被拦只影响
  // 就绪态与任务报错，不应触发重新下载。哈希不符（被隔离/换版）仍判缺失走重下自愈。
  try {
    const ledger = JSON.parse(fs.readFileSync(path.join(binDir, '.engine-versions.json'), 'utf8'));
    const rec = ledger && ledger[n];
    if (rec && /^[0-9a-f]{64}$/i.test(String(rec.sha256 || ''))) {
      if (sha256File(p).toLowerCase() === String(rec.sha256).toLowerCase()) return done(false);
    }
  } catch (e) { /* 无账本/读失败：照旧走探测 */ }
  if (platform !== 'win32') {
    try { fs.accessSync(p, fs.constants.X_OK); } catch (e) { return done(true); }
  }
  return done(!(await (opts.probeImpl ? opts.probeImpl(p, n) : quickProbe(p, PROBE_ARGS[n] || ['--version'], 30000))));
}
// 有界并行池（2026-12-15 提速）：items 逐项跑 worker，最多 limit 并发；
// 任一失败其余继续（调用方各自记账），全部 settle 后若有失败抛首错。
async function runPool(items, limit, worker) {
  const queue = [...items];
  // limit 设防：NaN/0/负数/小数/超大都不许让池子空转或失控并发
  const lim = Math.max(1, Math.min(queue.length || 1, Math.floor(Number(limit)) || 1));
  let firstErr = null;
  const runners = Array.from({ length: Math.min(lim, queue.length) }, async () => {
    while (queue.length) {
      const item = queue.shift();
      try { await worker(item); } catch (e) { if (!firstErr) firstErr = e; }
    }
  });
  await Promise.all(runners);
  if (firstErr) throw firstErr;
}
async function needEngines(binDir, platform, opts = {}) {
  // 五引擎探活并行（旧串行 spawn --version，坏引擎重试时首启干等）
  const names = platformEngines(platform);
  const missing = await Promise.all(names.map(n => engineMissing(binDir, n, platform, opts)));
  return names.filter((n, i) => missing[i]);
}
// P3 .bad-<ts> 永不清理：引擎目录（+whisper 子目录）每引擎只留最近 1 份
// 隔离副本，更旧的删。范围严格限定自有引擎目录与 .bad-<数字> 后缀。
function pruneBadCopies(binDir) {
  let removed = 0;
  for (const dir of [binDir, path.join(binDir, 'whisper')]) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { continue; }
    const byBase = new Map();
    for (const f of names) {
      const m = /^(.+)\.bad-(\d+)(?:-[a-z0-9]+)?$/i.exec(f);
      if (!m) continue;
      // 只清理自有引擎文件（含 whisper DLL 集），binDir 里其他文件不动
      if (!ALL_ENGINES.some(n => m[1] === n || m[1] === n + '.exe') && !/\.(dll|exe)$/i.test(m[1])) continue;
      if (!byBase.has(m[1])) byBase.set(m[1], []);
      byBase.get(m[1]).push({ f, ts: Number(m[2]) });
    }
    for (const list of byBase.values()) {
      list.sort((a, b) => b.ts - a.ts);
      for (const o of list.slice(1)) {
        try { fs.unlinkSync(path.join(dir, o.f)); removed++; } catch (e) {}
      }
    }
  }
  return removed;
}

// 复审第二批 P2：坏引擎副本永久遮蔽好版。engine_paths 优先 userData/engines，
// 手动导入选错文件/更新损坏后坏副本永不自愈，只能手删 userData。现 boot 对全部五件
// 已存在的 userData 副本做探测：跑不动且备用目录（旧版安装目录存量）有好版 → 把坏副本
// 隔离改名（.bad-<ts>，不删用户文件可找回），pick 随即回退备用好版；无备用好版时
// 五件套均可首启重下（win/mac 一致），交 needEngines 下载覆盖，不再隔离报错。
// 返回 { healed:[], broken:[] }（broken 仅剩隔离改名本身失败）。
const ALL_ENGINES = ['yt-dlp', 'gallery-dl', 'ffmpeg', 'bili-probe', 'whisper'];
async function healBadCopies(binDir, bundledDir, platform = process.platform, opts = {}) {
  const healed = [], broken = [];
  if (!binDir) return { healed, broken };
  const redownloadable = new Set(platformEngines(platform));
  await Promise.all(ALL_ENGINES.map(n => withEngineLock(n, async () => {
    // P3 锁外隔离：探测→改名之间并发更新/手动导入可能已换上好版，锁外
    // heal 会把刚装好的引擎改名隔离。与更新/导入/首启下载共用 per-engine 锁，
    // 锁内复检缺失后再隔离。
    const p = engineFilePath(binDir, n, platform);
    if (!fs.existsSync(p)) return;
    if (!(await engineMissing(binDir, n, platform, opts))) return;   // 好副本不动
    const bundledOk = bundledDir && path.resolve(bundledDir) !== path.resolve(binDir)
      && fs.existsSync(engineFilePath(bundledDir, n, platform))
      && !(await engineMissing(bundledDir, n, platform, { ...opts, requireBaseline: false }));   // 随包 whisper 整套无基线，不因此放弃回退
    if (!bundledOk && redownloadable.has(n)) return;   // 交 needEngines 重下覆盖
    try {
      let bad = p + '.bad-' + Date.now();
      if (fs.existsSync(bad)) bad += '-' + Math.random().toString(36).slice(2, 6);
      fs.renameSync(p, bad);
      (bundledOk ? healed : broken).push(n);
    } catch (e) { broken.push(n); }
  })));
  return { healed, broken };
}

// P1-10 升级迁移：旧版 win 引擎存量在安装目录（gallery-dl/ffmpeg 首启下载落点、
// yt-dlp/bili-probe/whisper 旧版随包），升级重装即清掉。新版安装包不带引擎、落点
// userData/engines，boot 先把安装目录存量五件套搬进 engines——搬到即免下载
// （离线升级用户不至于五件全挂），搬不到（覆盖安装已清）走首启下载。
// 目标已有好版不覆盖（比版本，见下）；.part+rename 原子落盘；源文件不删。返回搬运名单。
// 同步探引擎版本（迁移比版本用）：取输出首个 x.y[.z] 数字段；探不到返回 null
function probeVersionSync(p, n) {
  try {
    const { execFileSync } = require('child_process');
    const out = execFileSync(p, PROBE_ARGS[n] || ['--version'], { windowsHide: true, timeout: 5000, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    const m = /(\d+(?:\.\d+)+)/.exec(String(out || ''));
    return m ? m[1] : null;
  } catch (e) {
    const m = /(\d+(?:\.\d+)+)/.exec(String((e && (e.stdout || '')) || ''));
    return m ? m[1] : null;
  }
}
function cmpVersionStr(a, b) {
  const pa = String(a || '').split('.').map(Number), pb = String(b || '').split('.').map(Number);
  if (pa.some(isNaN) || pb.some(isNaN)) return null;
  for (let i = 0; i < Math.max(pa.length, pb.length); i++) {
    const x = pa[i] || 0, y = pb[i] || 0;
    if (x !== y) return x > y ? 1 : -1;
  }
  return 0;
}
// P3 完成标记：迁移比版本是同步探测（每引擎源+目标各 spawn 一次），旧实现
// 每次启动都全量重探、单探超时 30s，引擎卡死时启动可被拖数分钟。现超时降
// 5s，并以源/目标文件指纹（size+mtime）记完成标记：指纹未变直接跳过探测；
// 安装目录换新版或 userData 引擎被更新（指纹变化）才重查一轮。任一搬运
// 失败不写标记，下启重试。
const MIGRATE_MARKER = '.bundled-migrate.json';
function migrateFingerprint(fromDir, toDir) {
  const stat = f => { try { const st = fs.statSync(f); return st.size + ':' + Math.round(st.mtimeMs); } catch (e) { return '-'; } };
  const parts = [];
  for (const n of ['gallery-dl', 'ffmpeg', 'yt-dlp', 'bili-probe'])
    parts.push(n, stat(path.join(fromDir, n + '.exe')), stat(path.join(toDir, n + '.exe')));
  for (const f of WIN_WHISPER_FILES)
    parts.push('whisper/' + f, stat(path.join(fromDir, 'whisper', f)), stat(path.join(toDir, 'whisper', f)));
  return parts.join('|');
}
function migrateBundledEngines({ fromDir, toDir, platform = process.platform, probeVersion } = {}) {
  const moved = [];
  if (platform !== 'win32' || !fromDir || !toDir || path.resolve(fromDir) === path.resolve(toDir)) return moved;
  try { fs.mkdirSync(toDir, { recursive: true }); } catch (e) { return moved; }
  const markerFile = path.join(toDir, MIGRATE_MARKER);
  try {
    const marker = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    if (marker && marker.fingerprint === migrateFingerprint(fromDir, toDir)) return moved;   // 已查过且源/目标未变，跳过同步探测
  } catch (e) { /* 无标记/标记损坏：正常走一轮 */ }
  let failed = false;
  const probe = probeVersion || probeVersionSync;
  for (const n of ['gallery-dl', 'ffmpeg', 'yt-dlp', 'bili-probe']) {
    const src = path.join(fromDir, n + '.exe');
    const dest = path.join(toDir, n + '.exe');
    try {
      if (!fs.existsSync(src) || fs.statSync(src).size < 1024 * 512) continue;
      // 复审第三批 P3 迁移不比版本：目标已存在时旧实现一律跳过——安装目录
      // 后来更新的较新版永远进不来、userData 旧版长期遮蔽；反之若无条件
      // 覆盖，安装目录的旧版又会盖掉 userData 已更新的新版。现比版本：
      // 仅源严格新于目标才替换；任一版本探不到则保守不覆盖已有目标
      // （目标缺失时照常搬，ensureEngines 探活/下载兜底）。
      if (fs.existsSync(dest)) {
        if (fs.statSync(dest).size < 1024 * 512) { /* 目标是残骸，按缺失处理 */ }
        else {
          const sv = probe(src, n), dv = probe(dest, n);
          const c = (sv && dv) ? cmpVersionStr(sv, dv) : null;
          if (c === null || c <= 0) continue;
        }
      }
      const part = dest + '.part';
      fs.copyFileSync(src, part);
      fsyncFile(part);
      fs.renameSync(part, dest);
      moved.push(n);
    } catch (e) { failed = true; try { fs.unlinkSync(dest + '.part'); } catch (e2) {} }
  }
  // whisper 子目录整套搬（exe+DLL 全集枚举，缺任一目标文件才搬、只搬枚举内文件）
  try {
    const srcDir = path.join(fromDir, 'whisper'), destDir = path.join(toDir, 'whisper');
    const destExe = path.join(destDir, 'whisper-cli.exe');
    const destOk = fs.existsSync(destExe) && fs.statSync(destExe).size >= 1024 * 256
      && WIN_WHISPER_FILES.every(f => fs.existsSync(path.join(destDir, f)));
    if (!destOk && fs.existsSync(path.join(srcDir, 'whisper-cli.exe'))
        && WIN_WHISPER_FILES.every(f => fs.existsSync(path.join(srcDir, f)))) {
      fs.mkdirSync(destDir, { recursive: true });
      for (const f of WIN_WHISPER_FILES) {
        const part = path.join(destDir, f + '.part');
        fs.copyFileSync(path.join(srcDir, f), part);
        fsyncFile(part);
        fs.renameSync(part, path.join(destDir, f));
      }
      // 迁移源是安装目录随包整套（同版出厂），以其哈希建基线——否则刚搬完
      // 又被无基线判缺失强制重下，离线升级迁移就白做了
      try { writeWhisperBaseline(toDir, 'migrated', whisperDiskFiles(toDir)); } catch (e) {}
      moved.push('whisper');
    }
  } catch (e) { failed = true; /* 搬运失败不阻断，needEngines 下载兜底 */ }
  if (!failed) {
    // 标记记搬运后指纹（目标已被拷贝更新），下启指纹一致即跳过
    try { fs.writeFileSync(markerFile, JSON.stringify({ v: 1, at: new Date().toISOString(), fingerprint: migrateFingerprint(fromDir, toDir) })); } catch (e) {}
  }
  return moved;
}

// win bili-probe/whisper：Keepsake Release 资产 + *-win.json manifest（CI 由仓库
// resources/bin 源文件算哈希生成）。manifest 拉不到/不合枚举/哈希不符一律拒装；
// whisper DLL 先落、exe 最后落（中断时 exe 缺失/探测失败，下启整套重下自愈）。
async function installWinReleaseEngine(engine, binDir, onProgress, opts = {}) {
  const base = manifestPin.releaseBase({ pins: opts.pins });   // P1② 版本化 pinTag，不走 latest（latest 会被新 Release 替换、pin 对不上）
  if (!base) throw new Error('引擎清单 pin 缺 releaseTag，拒绝安装（fail-closed）');
  const m = await fetchManifestJson(base + '/' + engine + '-win.json', opts.fetchImpl, { pins: opts.pins });
  const parsed = parseWinEngineManifest(engine, m);
  const allowKey = engine === 'whisper' ? 'whisper-cli.exe' : 'bili-probe.exe';
  const destDir = engine === 'whisper' ? path.join(binDir, 'whisper') : binDir;
  fs.mkdirSync(destDir, { recursive: true });
  const files = [...parsed.files].sort((a, b) => (a.asset.endsWith('.exe') ? 1 : 0) - (b.asset.endsWith('.exe') ? 1 : 0));
  const totalAll = files.reduce((t, f) => t + (f.size || 0), 0);
  for (const f of files) {
    if (!autoupdate.validateEngineUrl(allowKey, base + '/' + f.asset, 'stable'))
      throw new Error(engine + ' 来源不在 allowlist，拒绝安装: ' + f.asset);
  }
  // whisper 13 文件旧串行逐个下（小 DLL 各付一遍连接/镜像竞速延迟）；
  // 现 DLL 4 并行、exe 仍最后落。先全集下载到 staging 并逐文件过
  // sha256，再整套替换（DLL 先、exe 最后）：旧实现 DLL 直接落现装
  // 目录，中途失败/中断留新 DLL+旧 exe 混版（下启自愈前跑转写必崩）。
  // 进度按各文件已收字节聚合（单调），总量为 manifest 全集大小。
  const staging = path.join(destDir, '.boot-staging-' + engine + '-' + process.pid + '-' + Date.now());
  fs.mkdirSync(staging, { recursive: true });
  const receivedBy = new Map();
  const report = () => {
    if (!onProgress) return;
    let sum = 0; for (const v of receivedBy.values()) sum += v;
    onProgress(engine, Math.min(sum, totalAll || sum), totalAll || sum);
  };
  const dlFile = async (f) => {
    await dl(base + '/' + f.asset, path.join(staging, f.asset),
      (rc) => { receivedBy.set(f.asset, Math.max(receivedBy.get(f.asset) || 0, rc)); report(); },
      { expectSha: f.sha256, minBytes: f.asset.endsWith('.dll') ? 1024 : 200 * 1024, fetchImpl: opts.fetchImpl });
    receivedBy.set(f.asset, f.size || receivedBy.get(f.asset) || 0);
    report();
  };
  try {
    await runPool(files.filter(f => !f.asset.endsWith('.exe')), 4, dlFile);
    for (const f of files.filter(f => f.asset.endsWith('.exe'))) await dlFile(f);
    // 全集校验已过才替换现装文件（.part+rename 原子，DLL 先 exe 最后）
    for (const f of files) {
      const dest = path.join(destDir, f.asset);
      const part = dest + '.part';
      fs.copyFileSync(path.join(staging, f.asset), part);
      fsyncFile(part);
      await renameWithRetry(part, dest, opts);   // 现装 exe/DLL 被占用时等待重试
    }
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch (e) {}
  }
  // 全集下载+哈希校验全过才写基线（P2 DLL 自愈的比对锚）；中途失败不写，
  // 下启无基线/哈希不符判缺失整套重下，不留半套冒充好版
  if (engine === 'whisper') writeWhisperBaseline(binDir, parsed.version, parsed.files);
  recordEngineVersion(binDir, engine, m.engineVersion || parsed.version, parsed.files[0] && parsed.files[0].sha256);
  return engine + '-win(' + parsed.version + ')';
}

// 引擎安装记录（P2 第五批①）：BIN/.engine-versions.json，autoupdate
// checkAll 本地身份判定读它（whisper 无自报版本、bili 清单口径过渡）。
function recordEngineVersion(binDir, base, version, sha256) {
  try {
    const file = path.join(binDir, '.engine-versions.json');
    let j = {};
    try { j = JSON.parse(fs.readFileSync(file, 'utf8')) || {}; } catch (e) {}
    j[base] = { version: String(version || ''), sha256: String(sha256 || '').toLowerCase(), at: new Date().toISOString() };
    const part = file + '.part';
    const fd = fs.openSync(part, 'w');
    try { fs.writeFileSync(fd, JSON.stringify(j, null, 2)); fsyncFd(fd); } finally { fs.closeSync(fd); }
    fs.renameSync(part, file);
  } catch (e) { /* 记录失败不阻断已装好的引擎，哈希同一性仍可判 upToDate */ }
}

// 清单驱动引擎更新安装（P2 第五批①：bili-probe/whisper/Win ffmpeg）。
// entry 来自主进程 checkAll 的受信清单条目（渲染层只传意图）：
// {version,url,sha256,files?,exeSha256?,zip?}。流程：allowlist+枚举
// 校验 → staging 全量下载+逐文件 sha256 → 备份旧版 → 整套换装 →
// 装后探测 → 失败回滚旧版。任一步失败旧版保留（下载/校验阶段根本
// 不动现装文件）。opts 注入点供确定性单测：fetchImpl/probeImpl/
// expandImpl/platform/localVersion/allowDowngrade。
function updateManifestEngine(engine, entry, binDir, onProgress, opts = {}) {
  const base = String(engine || '').replace(/\.exe$/, '').replace(/^whisper-cli$/, 'whisper');
  return withEngineLock(base, () => updateManifestEngineInner(engine, base, entry, binDir, onProgress, opts));
}
async function updateManifestEngineInner(engine, base, entry, binDir, onProgress, opts = {}) {
  const platform = opts.platform || process.platform;
  const isWin = platform === 'win32';
  if (!['bili-probe', 'whisper', 'ffmpeg'].includes(base)) throw new Error('清单更新未知引擎，拒绝: ' + engine);
  if (base === 'ffmpeg' && !isWin) throw new Error('mac ffmpeg 走 autoupdate 单文件通道');
  if (!entry || !entry.version || !entry.url || !/^[0-9a-f]{64}$/i.test(String(entry.sha256 || '')))
    throw new Error('更新清单条目不完整（version/url/sha256），拒绝安装');
  // 防降级前置闸（与 autoupdate.updateEngine 同口径）：本地可比版本已知
  // 且目标更旧、未显式确认回退 → 不下载直接拒绝。
  const localVersion = opts.localVersion || null;
  if (localVersion && !opts.allowDowngrade) {
    const c = autoupdate.cmpVer(entry.version, localVersion);
    if (c !== null && c < 0)
      throw new Error('拒绝降级：本地 ' + localVersion + ' → 目标 ' + entry.version + '（如需回退请显式确认）');
  }
  const allowKey = base === 'whisper' ? (isWin ? 'whisper-cli.exe' : 'whisper')
    : base === 'bili-probe' ? (isWin ? 'bili-probe.exe' : 'bili-probe') : 'ffmpeg.exe';
  // 目标文件集（dest 相对 binDir）：win whisper 整套、其余单文件
  let targets;   // [{asset, url, sha256, destRel, minBytes}]
  if (base === 'whisper' && isWin) {
    const files = Array.isArray(entry.files) ? entry.files : [];
    const seen = new Set(files.map(f => f && f.asset));
    if (files.length !== WIN_WHISPER_FILES.length || !WIN_WHISPER_FILES.every(f => seen.has(f)))
      throw new Error('whisper 更新清单文件全集不齐，拒绝整套替换');
    targets = files.map(f => ({ asset: f.asset, url: f.url, sha256: String(f.sha256 || '').toLowerCase(),
      destRel: path.join('whisper', f.asset), minBytes: f.asset.endsWith('.dll') ? 1024 : 200 * 1024 }));
  } else if (base === 'ffmpeg') {
    targets = [{ asset: 'ffmpeg.exe', url: entry.url, sha256: String(entry.sha256).toLowerCase(),
      exeSha256: String(entry.exeSha256 || '').toLowerCase(), zip: true, destRel: 'ffmpeg.exe', minBytes: 200 * 1024 }];
  } else {
    const asset = base === 'whisper' ? 'whisper-cli' : (isWin ? 'bili-probe.exe' : 'bili-probe');
    targets = [{ asset, url: entry.url, sha256: String(entry.sha256).toLowerCase(),
      destRel: base === 'whisper' ? path.join('whisper', asset) : asset, minBytes: 200 * 1024 }];
  }
  for (const t of targets) {
    if (!/^[0-9a-f]{64}$/i.test(t.sha256)) throw new Error('更新清单 sha256 不合法，拒绝: ' + t.asset);
    if (!autoupdate.validateEngineUrl(allowKey, t.url, 'stable'))
      throw new Error('更新来源不在 allowlist，拒绝: ' + t.asset);
  }
  fs.mkdirSync(binDir, { recursive: true });
  const staging = path.join(binDir, '.update-staging-' + base + '-' + process.pid + '-' + Date.now());
  const backupDir = path.join(staging, '.backup');
  fs.mkdirSync(backupDir, { recursive: true });
  // P3（夜审计·引擎/CI④）：回滚失败时保留 staging（含 .backup 旧版备份）
  // 供手动恢复，cleanup 不得把最后一份旧版删掉还谎报已回滚
  let keepStaging = false;
  const cleanup = () => { if (keepStaging) return; try { fs.rmSync(staging, { recursive: true, force: true }); } catch (e) {} };
  try {
    // ① staging 全量下载+哈希（dl 内 expectSha 硬闸，镜像投毒同样被拒）
    const totalAll = targets.reduce((n, t) => n + (Number(t.size) || 0), 0);
    const receivedBy = new Map();
    const report = () => {
      if (!onProgress) return;
      let sum = 0; for (const v of receivedBy.values()) sum += v;
      onProgress(engine, Math.min(sum, totalAll || sum), totalAll || sum);
    };
    // staging 下载 4 并行（whisper 整套更新同首启口径；zip 单目标不受影响）
    await runPool(targets, 4, async (t) => {
      if (t.zip) {
        const zip = path.join(staging, 'ffmpeg-dl.zip');
        await dl(t.url, zip, (rc) => { receivedBy.set(t.asset, Math.max(receivedBy.get(t.asset) || 0, rc)); report(); },
          { expectSha: t.sha256, fetchImpl: opts.fetchImpl });
        const expand = opts.expandImpl || winExpand;
        await expand(zip, staging, { exeSha256: t.exeSha256 || undefined });
        if (!fs.existsSync(path.join(staging, 'ffmpeg.exe'))) throw new Error('zip 内未找到 ffmpeg.exe');
        try { fs.unlinkSync(zip); } catch (e) {}
      } else {
        await dl(t.url, path.join(staging, t.asset),
          (rc) => { receivedBy.set(t.asset, Math.max(receivedBy.get(t.asset) || 0, rc)); report(); },
          { expectSha: t.sha256, minBytes: t.minBytes, fetchImpl: opts.fetchImpl });
      }
      receivedBy.set(t.asset, Number(t.size) || receivedBy.get(t.asset) || 0);
      report();
    });
    // ② 备份现装全集（不存在的记 absent，回滚时删新装恢复缺失态）
    for (const t of targets) {
      const dest = path.join(binDir, t.destRel);
      t.hadOld = fs.existsSync(dest);
      if (t.hadOld) fs.copyFileSync(dest, path.join(backupDir, t.asset));
    }
    // P3 引擎/CI④：回滚结果如实返回——旧实现吞掉单文件恢复失败，调用方
    // 无条件报「已回滚旧版」/rolledBack:true，且 cleanup 删掉 .backup，
    // 混版+无备份双失。现逐文件记失败，失败即保留 staging 备份并显形。
    const rollback = async () => {
      const failures = [];
      for (const t of targets) {
        const dest = path.join(binDir, t.destRel);
        try {
          if (t.hadOld) {
            const part = dest + '.part';
            fs.copyFileSync(path.join(backupDir, t.asset), part);
            await renameWithRetry(part, dest, opts);   // 回滚同样吃占用重试
          } else if (fs.existsSync(dest)) fs.unlinkSync(dest);
        } catch (e) { failures.push(t.asset); }
      }
      if (failures.length) keepStaging = true;
      return { ok: !failures.length, failures };
    };
    // ③ 整套换装（DLL 先、exe 最后：中断时 exe 缺失/探测失败，下启自愈重下）
    const ordered = [...targets].sort((a, b) => (a.asset.endsWith('.exe') || a.asset === 'whisper-cli' || a.asset === 'bili-probe' ? 1 : 0)
      - (b.asset.endsWith('.exe') || b.asset === 'whisper-cli' || b.asset === 'bili-probe' ? 1 : 0));
    try {
      for (const t of ordered) {
        const dest = path.join(binDir, t.destRel);
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const part = dest + '.part';
        fs.copyFileSync(path.join(staging, t.asset), part);
        fsyncFile(part);
        if (!isWin) { try { fs.chmodSync(part, 0o755); } catch (e) {} }
        await renameWithRetry(part, dest, opts);   // 换装 rename 占用（EPERM/EBUSY）等待重试
      }
    } catch (e) {
      const rb = await rollback();
      throw new Error(rb.ok
        ? '换装失败已回滚旧版：' + String(e.message || e).slice(0, 100)
        : '换装失败且回滚未完全成功（' + rb.failures.join('、') + ' 恢复失败，旧版备份保留于 ' + backupDir + '，请手动恢复）：' + String(e.message || e).slice(0, 100));
    }
    // ④ 装后探测（mac 先 xattr/codesign 加固同 boot）；失败回滚旧版
    const mainDest = path.join(binDir, targets.find(t => t.asset.endsWith('.exe') || t.asset === 'whisper-cli' || t.asset === 'bili-probe').destRel);
    if (platform === 'darwin') await macHarden(mainDest);
    let probeOk = false, probeDetail = '';
    try {
      if (opts.probeImpl) probeOk = await opts.probeImpl(mainDest, base);
      else { const pr = await quickProbeDetailed(mainDest, PROBE_ARGS[base] || ['--version'], 30000, opts); probeOk = pr.ok; probeDetail = pr.detail || ''; }
    } catch (e) { probeOk = false; probeDetail = String((e && e.message) || e).slice(0, 120); }   // P3④ 探测抛错同探测失败回滚，不留新版冒充
    if (!probeOk) {
      const rb = await rollback();
      cleanup();
      return { engine, newVersion: null,
        probeError: (rb.ok ? '新版安装后探测失败' : '新版安装后探测失败且回滚未完全成功（' + rb.failures.join('、') + ' 恢复失败，旧版备份保留于 ' + backupDir + '，请手动恢复）') + (probeDetail ? '（' + probeDetail + '）' : ''),
        rolledBack: rb.ok, rollbackFailures: rb.failures, ...(rb.ok ? {} : { backupDir }),
        hashChecked: true, fromVersion: localVersion, installDir: binDir };
    }
    // ⑤ 成功才落记录/基线（失败保留旧版且不污染身份记录）
    if (base === 'whisper' && isWin)
      writeWhisperBaseline(binDir, entry.releaseVersion || entry.version,
        targets.map(t => ({ asset: t.asset, sha256: t.sha256, size: fs.statSync(path.join(binDir, t.destRel)).size })));
    recordEngineVersion(binDir, base, entry.version, targets[0].sha256);
    const downgraded = !!(localVersion && autoupdate.cmpVer(entry.version, localVersion) !== null
      && autoupdate.cmpVer(entry.version, localVersion) < 0);
    cleanup();
    return { engine, newVersion: entry.version, probeError: null, hashChecked: true,
      fromVersion: localVersion, downgraded, installDir: binDir };
  } catch (e) {
    cleanup();
    throw e;
  }
}

// P3（夜审计·引擎/CI②）：boot 安装备份/回滚——旧实现 dl 直接 rename 覆盖
// dest、win whisper/bili 整套逐文件原地落盘：中途失败（网络/哈希/探测
// 不过）留半套混版，现装的旧版（哪怕只是基线不符、尚能跑）被毁且无
// 回滚。ensureEngines 每引擎安装前先把现装文件集备份到 staging，
// 成功（装后探测过）才丢弃，失败恢复原样；恢复失败如实报并保留备份
// 目录供手动恢复，绝不谎报已回滚。rels 为相对 binDir 的文件集。
function backupEngineFiles(binDir, rels, opts = {}) {
  const dir = path.join(binDir, '.boot-backup-' + process.pid + '-' + Date.now() + '-' + Math.random().toString(36).slice(2, 6));
  const entries = (rels || []).map(rel => ({ rel, hadOld: fs.existsSync(path.join(binDir, rel)) }));
  if (entries.some(e => e.hadOld)) {
    fs.mkdirSync(dir, { recursive: true });
    for (const e of entries) {
      if (!e.hadOld) continue;
      const bak = path.join(dir, e.rel);
      fs.mkdirSync(path.dirname(bak), { recursive: true });
      fs.copyFileSync(path.join(binDir, e.rel), bak);   // 备份失败抛错：调用方在覆盖前中止，不毁旧版
    }
  }
  return {
    dir,
    hadAny: entries.some(e => e.hadOld),
    async restore() {
      const failures = [];
      for (const e of entries) {
        const dest = path.join(binDir, e.rel);
        try {
          if (e.hadOld) {
            fs.mkdirSync(path.dirname(dest), { recursive: true });
            const part = dest + '.part';
            fs.copyFileSync(path.join(dir, e.rel), part);
            await renameWithRetry(part, dest, opts);   // 回滚 rename 占用重试
          } else if (fs.existsSync(dest)) fs.unlinkSync(dest);
        } catch (err) { failures.push(e.rel); }
      }
      return { ok: !failures.length, failures };
    },
    discard() { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} },
  };
}

// 陈旧临时残骸清理（P2）：只清 >1h 的（新鲜的可能是并发更新/导入在
// 写）；范围含 binDir 与 whisper 子目录——旧实现只扫顶层 .part，
// whisper/*.part、*.candN（竞速候选）、.boot-staging-* 永不清理。
function pruneStaleEngineTmp(binDir, now = Date.now()) {
  let removed = 0;
  const stale = fp => { try { return now - fs.statSync(fp).mtimeMs > 3600000; } catch (e) { return false; } };
  for (const dir of [binDir, path.join(binDir, 'whisper')]) {
    let names = [];
    try { names = fs.readdirSync(dir); } catch (e) { continue; }
    for (const f of names) {
      const fp = path.join(dir, f);
      try {
        if ((f.endsWith('.part') || f.endsWith('.part.meta') || /\.cand\d+(\.part(\.meta)?)?$/.test(f)) && stale(fp)) { fs.unlinkSync(fp); removed++; }
        else if ((f.startsWith('.update-staging-') || f.startsWith('.boot-backup-') || f.startsWith('.boot-staging-')) && stale(fp)) {
          fs.rmSync(fp, { recursive: true, force: true }); removed++;
        }
      } catch (e) {}
    }
  }
  return removed;
}

async function ensureEngines(binDir, onProgress, opts = {}) {
  // onProgress(engine, received, total)：boot 下载进度透传给 UI（2026-12-09 统一进度条）
  // binDir 语义（P1-10）：调用方必须传可写落点 userData/engines（win/mac 一致），
  // 不再传安装目录——装到 Program Files 时安装目录只读，首启下载必失败
  fs.mkdirSync(binDir, { recursive: true });
  pruneStaleEngineTmp(binDir);   // 陈旧 .part/.candN/staging/备份残骸（>1h，含 whisper 子目录）
  const out = { ok: true, installed: [], healed: [] };
  const isWin = process.platform === 'win32';
  const isMac = process.platform === 'darwin';
  if (!isWin && !isMac) return { skip: true };
  const exeName = n => isWin ? n + '.exe' : n;
  const probeArgs = PROBE_ARGS;
  const enginePath = n => engineFilePath(binDir, n, process.platform);
  // 复审第二批 P2：先自愈全部引擎的坏 userData 副本（隔离+备用回退/重下），再判下载缺失
  pruneBadCopies(binDir);
  const probeCache = new Map();   // 本轮探活缓存：heal/need/锁内复检共享
  const heal = await healBadCopies(binDir, opts.bundledDir || null, process.platform, { probeCache });
  out.healed = heal.healed;
  for (const n of heal.broken) { out.ok = false; out[n] = '本地副本损坏且隔离失败——请在设置页「从本地文件安装」重新导入或更新引擎'; }
  const need = await needEngines(binDir, process.platform, { probeCache });
  if (!need.length) {
    if (heal.broken.length) {
      const r = { ok: false, healed: heal.healed };
      for (const n of heal.broken) r[n] = '本地副本损坏且隔离失败——请在设置页「从本地文件安装」重新导入或更新引擎';
      return r;
    }
    return { ok: true, fresh: false, healed: heal.healed };
  }

  // 多引擎并行（2026-12-15 提速）：旧串行五引擎逐个下，总时长=各引擎
  // 之和且每引擎都要付一遍慢源/竞速延迟。现 3 并发池（每引擎内再有
  // 分片多连接+镜像竞速，总连接数有界）；per-engine 锁不变，单引擎
  // 失败不拖其余（各自记账回滚），installed 按 need 原序汇报。
  const installedBy = new Map();
  await runPool(need, opts.concurrency || 3, async (n) => {
    // P2 per-engine 互斥：与引擎更新/手动导入/另一轮 ensureEngines 串行同一引擎，
    // 锁内复检缺失（排队期间可能已被另一路装好，装好了就跳过不重复下载）
    await withEngineLock(n, async () => {
    if (!(await engineMissing(binDir, n, process.platform, { probeCache }))) return;
    let installedAs = n;
    // P3 引擎/CI②：安装前备份现装文件集（win whisper 整套、其余单文件），
    // 失败/探测不过恢复旧版；备份本身失败则在覆盖前中止（不毁旧版）。
    const bootRels = n === 'whisper'
      ? (isWin ? WIN_WHISPER_FILES.map(f => path.join('whisper', f)) : [path.join('whisper', 'whisper-cli')])
      : [exeName(n)];
    let bootBackup = null;
    try {
      bootBackup = backupEngineFiles(binDir, bootRels);
      if (n === 'yt-dlp') {
        // P1③ 期望哈希锚定：直连官方 tag+SHA2-256SUMS，或 pin 清单条目；
        // 镜像只供二进制字节（dl 展开），SUMS/tag 绝不走镜像（自洽投毒）。
        const plan = await resolveYtDlpBoot({ isWin, fetchImpl: opts.fetchImpl, pins: opts.pins });
        if (!autoupdate.validateEngineUrl(isWin ? 'yt-dlp.exe' : 'yt-dlp', plan.url, 'stable')) throw new Error('yt-dlp 来源不在 allowlist，拒绝安装');
        await dl(plan.url, path.join(binDir, exeName('yt-dlp')),
                 (rc, tt) => onProgress && onProgress(n, rc, tt), { expectSha: plan.expectSha, fetchImpl: opts.fetchImpl });
        installedAs = 'yt-dlp(' + plan.version + '/' + plan.source + ')';
      } else if (n === 'gallery-dl') {
        if (isWin) {
          const dest = path.join(binDir, 'gallery-dl.exe');
          // P1③ 期望哈希锚定：直连官方 API+SHA256SUMS（或 pin 表），直连
          // 不通回落 pin 清单条目；镜像只供二进制。降级链顺序写死、结果
          // 带来源标注供 UI 明示，拿不到可信哈希直接拒绝（fail-closed）。
          const plan = await resolveGdlBoot({ fetchImpl: opts.fetchImpl, pins: opts.pins });
          const expect = plan.expectSha;
          const sources = plan.sources;
          for (const s of sources) {
            if (!autoupdate.validateEngineUrl('gallery-dl.exe', s.url, 'stable')) throw new Error('来源不在 allowlist: ' + s.label);
          }
          // 两源（Codeberg官方→GitHub副本，GitHub 侧展开镜像）对冲竞速，先过哈希者胜
          const won = await dl(sources.map(s => s.url), dest,
            (rc, tt) => onProgress && onProgress(n, rc, tt), { expectSha: expect, fetchImpl: opts.fetchImpl });
          const used = (sources.find(s => won.url.endsWith(s.url)) || {}).label || '竞速源';
          installedAs = 'gallery-dl(' + used + ')';
        } else {
          // mac 无上游官方二进制（GitHub/Codeberg 只有 .exe+源码包）：用 Keepsake CI 自建版。
          // 2026-12-09 双架构：manifest {version, x64:{asset,sha256}, arm64:{asset,sha256}}，
          // 按 process.arch 取条目（黑苹果/Intel=x64，Apple Silicon=arm64；旧单资产格式兼容）。
          // 降级链：latest manifest → engine-stable.json 的 gallery-dl-macos-x64/-arm64（固定 tag 直链，含 sha256）
          // manifest 拉不到或哈希不符一律 fail-closed 拒装（同 win 供应链口径）
          const ARCH_KEY = process.arch === 'arm64' ? 'arm64' : 'x64';
          const base = manifestPin.releaseBase();   // P1② 版本化 pinTag，不走 latest（latest 会被新 Release 替换、pin 对不上）
          let expect = null, srcUrl = null;
          try {
            const m = await fetchManifestJson(base + '/gallery-dl-mac.json');
            const ent = m && m[ARCH_KEY];
            if (ent && ent.asset === 'gallery-dl-macos-' + ARCH_KEY && ent.sha256 && m.version) { expect = { sha: ent.sha256, ver: m.version }; srcUrl = base + '/' + ent.asset; }
            else if (ARCH_KEY === 'x64' && m && m.sha256 && m.version) { expect = { sha: m.sha256, ver: m.version }; srcUrl = base + '/gallery-dl-macos'; }   // 旧单资产=x86_64-only，arm64 绝不装（exec format error），落 stable per-arch 兜底
          } catch (e) {}
          if (!expect) {
            try { const c = await fetchStableEntry('gallery-dl-macos-' + ARCH_KEY); expect = { sha: c.sha256, ver: c.version }; srcUrl = c.url; } catch (e) {}
          }
          if (!expect) throw new Error('自建版清单（gallery-dl-mac.json）拉取失败，拒绝安装以防供应链投毒；稍后重启重试，或 python3 -m pip install -U gallery-dl 后在引擎页「从本地文件安装」导入');
          const dest = path.join(binDir, 'gallery-dl');
          if (!autoupdate.validateEngineUrl('gallery-dl', srcUrl, 'stable')) throw new Error('gallery-dl 来源不在 allowlist，拒绝安装');
          await dl(srcUrl, dest, (rc, tt) => onProgress && onProgress(n, rc, tt), { expectSha: expect.sha });
          fs.chmodSync(dest, 0o755);
          installedAs = ARCH_KEY + '/' + expect.ver;
        }
      } else if (n === 'ffmpeg') {
        if (isWin) {
          // 1.2 ffmpeg pin：滚动 zip 无哈希绝不装。FFMPEG_WIN_PIN 填入 pin 版本+zip/exe 哈希后才放行；
          // 在此之前 fail-closed，或设置页手动导入。
          if (!FFMPEG_WIN_PIN) throw new Error('ffmpeg 未 pin 可信版本/哈希，拒绝下载滚动构建（供应链校验）；请在设置页手动导入或等待签名清单');
          if (!autoupdate.validateEngineUrl('ffmpeg.exe', FFMPEG_WIN_PIN.url, 'stable')) throw new Error('ffmpeg pin URL 不在 allowlist');
          const zip = path.join(binDir, 'ffmpeg-dl.zip');
          try {
            await dl(FFMPEG_WIN_PIN.url, zip, (rc, tt) => onProgress && onProgress(n, rc, tt), { expectSha: FFMPEG_WIN_PIN.sha256 });
            await winExpand(zip, binDir, { exeSha256: FFMPEG_WIN_PIN.exeSha256 });
          } finally { try { fs.unlinkSync(zip); } catch (e) {} }
          if (!fs.existsSync(path.join(binDir, 'ffmpeg.exe'))) throw new Error('zip 内未找到 ffmpeg.exe');
        } else {
          // mac ffmpeg（2026-12-09：evermeet.cx 全线 410 服务下线——主人 Mac ffmpeg 恒缺失的真因）。
          // 新降级链：① Keepsake Release ffmpeg-mac.json manifest（per-arch asset ffmpeg-macos-x64/-arm64，
          //    github.com URL 自动吃镜像链，sha256 硬闸）② engine-stable.json 固定 tag 直链兜底
          const ARCH_KEY = process.arch === 'arm64' ? 'arm64' : 'x64';
          const dest = path.join(binDir, 'ffmpeg');
          const base = manifestPin.releaseBase();   // P1② 版本化 pinTag，不走 latest（latest 会被新 Release 替换、pin 对不上）
          let expect = null, srcUrl = null;
          try {
            const m = await fetchManifestJson(base + '/ffmpeg-mac.json');
            const ent = m && m[ARCH_KEY];
            if (ent && ent.asset === 'ffmpeg-macos-' + ARCH_KEY && ent.sha256 && m.version) { expect = { sha: ent.sha256, ver: m.version }; srcUrl = base + '/' + ent.asset; }
          } catch (e) {}
          if (!expect) {
            try { const c = await fetchStableEntry('ffmpeg-macos-' + ARCH_KEY); expect = { sha: c.sha256, ver: c.version }; srcUrl = c.url; } catch (e) {}
          }
          if (!expect) throw new Error('ffmpeg 清单（ffmpeg-mac.json）与固定清单均不可得，拒绝安装未校验的二进制；稍后重启重试');
          if (!autoupdate.validateEngineUrl('ffmpeg', srcUrl, 'stable')) throw new Error('ffmpeg 来源不在 allowlist，拒绝安装');
          await dl(srcUrl, dest, (rc, tt) => onProgress && onProgress(n, rc, tt), { expectSha: expect.sha });
          fs.chmodSync(dest, 0o755);
          installedAs = 'ffmpeg-macos-' + ARCH_KEY + '(' + expect.ver + ')';
        }
      } else if (n === 'bili-probe') {
        if (isWin) {
          // win：Keepsake Release bili-probe.exe + bili-probe-win.json manifest（fail-closed）
          installedAs = await installWinReleaseEngine('bili-probe', binDir, onProgress);
        } else {
        // mac 无随包探针（安装包不带任何二进制）。
        // B 站订阅检查专用（wbi 签名拉动态列表）：缺了它 B 站订阅在 Mac 上恒「检查失败→需关注」误报。
        // 链路同 mac gallery-dl： Keepsake CI PyInstaller 自建（tools/bili_probe.py，纯标准库），
        // ① bili-probe-mac.json manifest（per-arch + sha256 硬闸）② engine-stable.json 兜底
        const ARCH_KEY = process.arch === 'arm64' ? 'arm64' : 'x64';
        const dest = path.join(binDir, 'bili-probe');
        const base = manifestPin.releaseBase();   // P1② 版本化 pinTag，不走 latest（latest 会被新 Release 替换、pin 对不上）
        let expect = null, srcUrl = null;
        try {
          const m = await fetchManifestJson(base + '/bili-probe-mac.json');
          const ent = m && m[ARCH_KEY];
          if (ent && ent.asset === 'bili-probe-macos-' + ARCH_KEY && ent.sha256 && m.version) { expect = { sha: ent.sha256, ver: m.version }; srcUrl = base + '/' + ent.asset; }
        } catch (e) {}
        if (!expect) {
          try { const c = await fetchStableEntry('bili-probe-macos-' + ARCH_KEY); expect = { sha: c.sha256, ver: c.version }; srcUrl = c.url; } catch (e) {}
        }
        if (!expect) throw new Error('bili-probe 清单（bili-probe-mac.json）与固定清单均不可得，拒绝安装未校验的二进制；稍后重启重试');
        if (!autoupdate.validateEngineUrl('bili-probe', srcUrl, 'stable')) throw new Error('bili-probe 来源不在 allowlist，拒绝安装');
        await dl(srcUrl, dest, (rc, tt) => onProgress && onProgress(n, rc, tt), { expectSha: expect.sha });
        fs.chmodSync(dest, 0o755);
        installedAs = 'bili-probe-macos-' + ARCH_KEY + '(' + expect.ver + ')';
        }
      } else if (n === 'whisper') {
        if (isWin) {
          // win：Keepsake Release whisper-cli.exe + 12 DLL + whisper-win.json（全集校验，exe 最后落）
          installedAs = await installWinReleaseEngine('whisper', binDir, onProgress);
        } else {
        // mac 转写引擎（安装包不带二进制）。
        // Keepsake CI 从 whisper.cpp 官方源码 tag 构建双架构静态版（MIT，纯 CPU 无 Metal 依赖），
        // ① whisper-mac.json manifest（per-arch + sha256 硬闸）② engine-stable.json 兜底；
        // 落点 bin/whisper/whisper-cli 与 asr.js 的 cli 路径约定一致。
        const ARCH_KEY = process.arch === 'arm64' ? 'arm64' : 'x64';
        const dest = path.join(binDir, 'whisper', 'whisper-cli');
        fs.mkdirSync(path.dirname(dest), { recursive: true });
        const base = manifestPin.releaseBase();   // P1② 版本化 pinTag，不走 latest（latest 会被新 Release 替换、pin 对不上）
        let expect = null, srcUrl = null;
        try {
          const m = await fetchManifestJson(base + '/whisper-mac.json');
          const ent = m && m[ARCH_KEY];
          if (ent && ent.asset === 'whisper-macos-' + ARCH_KEY && ent.sha256 && m.version) { expect = { sha: ent.sha256, ver: m.version }; srcUrl = base + '/' + ent.asset; }
        } catch (e) {}
        if (!expect) {
          try { const c = await fetchStableEntry('whisper-macos-' + ARCH_KEY); expect = { sha: c.sha256, ver: c.version }; srcUrl = c.url; } catch (e) {}
        }
        if (!expect) throw new Error('whisper 清单（whisper-mac.json）与固定清单均不可得，拒绝安装未校验的二进制；稍后重启重试');
        if (!autoupdate.validateEngineUrl('whisper', srcUrl, 'stable')) throw new Error('whisper 来源不在 allowlist，拒绝安装');
        await dl(srcUrl, dest, (rc, tt) => onProgress && onProgress(n, rc, tt), { expectSha: expect.sha });
        fs.chmodSync(dest, 0o755);
        installedAs = 'whisper-macos-' + ARCH_KEY + '(' + expect.ver + ')';
        }
      }
      // mac 装后两道收尾（2026-12-09 实锤链）：① xattr/codesign 加固（无签名/隔离属性在部分
      // macOS 配置下 exec 被拒）② 装后探测——文件就位 ≠ 能跑，跑不动要当场报错而非等下次启动
      if (isMac) await macHarden(enginePath(n));
      // 装后探测双平台（P2：win 此前不探，装上跑不动的引擎要等任务失败才暴露）
      // 2026-12-17 真机反馈：quickProbe 丢 detail，用户只看到「无法执行」无从定位
      // （真因多为杀软拦截 EACCES/EBUSY 或扫描超时）——改 quickProbeDetailed 透出细节+处置指引
      const probe = await quickProbeDetailed(enginePath(n), probeArgs[n] || ['--version'], 30000);
      if (!probe.ok) throw new Error('已下载并校验，但安装后探测失败（本机无法执行该二进制）' + (probe.detail ? '——探测细节：' + probe.detail : '') + '；最常见原因是杀毒软件拦截，请把安装目录（及 bili-probe.exe）加入杀软白名单后重启软件重试');
      installedBy.set(n, installedAs);
      if (bootBackup) bootBackup.discard();   // 装后探测过才丢弃旧版备份
    } catch (e) {
      out.ok = false;
      let msg = String(e.message || e);
      // P3 引擎/CI②：失败恢复现装旧版；恢复失败如实显形并保留备份目录
      if (bootBackup && bootBackup.hadAny) {
        const rb = await bootBackup.restore();
        if (rb.ok) { bootBackup.discard(); msg += '（已恢复安装前的旧版文件）'; }
        else msg += '（回滚未完全成功：' + rb.failures.join('、') + ' 恢复失败，旧版备份保留于 ' + bootBackup.dir + '，请手动恢复）';
      } else if (bootBackup) {
        const rb = await bootBackup.restore();   // 原本缺失：清掉半套新装，不留混版
        if (rb.ok) bootBackup.discard();
        else msg += '（半套新装清理失败：' + rb.failures.join('、') + '）';
      }
      out[n] = msg.slice(0, 320);
    }
    });
  });
  out.installed = need.filter(n => installedBy.has(n)).map(n => installedBy.get(n));
  return out;
}

// ---- 本地手动导入（engine:pickLocal，审查第二批 P2）----
// 引擎枚举：只许这五件，落点写死（whisper 在 whisper/ 子目录）；旧实现任意文件名
// 都能写进 binDir、选 zip 还恒装 ffmpeg 并删用户原文件、无哈希。
const LOCAL_ENGINE_BASES = ['yt-dlp', 'gallery-dl', 'ffmpeg', 'bili-probe', 'whisper-cli'];
function localEngineSpec(name, platform = process.platform) {
  const base = String(name || '').trim().split(/[\\/]/).pop().toLowerCase().replace(/\.exe$/, '');   // 双分隔符都剥（win 路径在 mac 上也认）
  if (!LOCAL_ENGINE_BASES.includes(base)) return null;
  const win = platform === 'win32';
  const file = win ? base + '.exe' : base;
  return {
    base, file,
    destRel: base === 'whisper-cli' ? path.join('whisper', file) : file,
    zipOk: win && base === 'ffmpeg',   // 只有 win ffmpeg 官方 zip 包走解压+pin 校验
  };
}
// 安装用户自选引擎文件：zip 仅 ffmpeg（pin 哈希硬闸 + keepSource 不删原包）；
// 二进制原样复制（.part 原子落盘），回 sha256 与 pin 命中情况供 UI/日志明示。
// 手动导入的信任锚是用户亲自选文件，故非 pin 版本不硬拒——但哈希如实回传不装哑巴。
function installLocalEngine(args) {
  // P2 per-engine 互斥：与更新/首启下载共用同一把锁，防 .part 暂存互踩
  return withEngineLock(args && args.engine, () => installLocalEngineInner(args));
}
// V07-10a 版本回显：探测输出（stdout 优先，stderr 兜底——ffmpeg -version 走 stderr）首行，≤80 字符
function verLineOf(res) {
  const s = String((res && (res.out || res.err)) || '');
  const line = s.split(/\r?\n/).map(x => x.trim()).find(Boolean);
  return line ? line.slice(0, 80) : null;
}
async function installLocalEngineInner({ engine, src, destDir, platform = process.platform, probeImpl }) {
  const spec = localEngineSpec(engine, platform);
  if (!spec) return { ok: false, reason: '引擎不在枚举内（只许 ' + LOCAL_ENGINE_BASES.join(' / ') + '）' };
  if (!src || !fs.existsSync(src)) return { ok: false, reason: '所选文件不存在' };
  const dest = path.join(destDir, spec.destRel);
  if (path.resolve(src) === path.resolve(dest)) return { ok: false, reason: '所选文件已在引擎目录内，无需重复安装' };
  fs.mkdirSync(path.dirname(dest), { recursive: true });
  if (/\.zip$/i.test(src)) {
    if (!spec.zipOk) return { ok: false, reason: 'zip 包仅支持 Windows 的 ffmpeg 官方包；其他引擎请选择二进制文件本身' };
    await winExpand(src, destDir, { exeSha256: FFMPEG_WIN_PIN.exeSha256, keepSource: true });
    if (!fs.existsSync(dest)) return { ok: false, reason: 'zip 内未找到 ' + spec.file };
    // V07-10a：zip 路径没跑过源探测，装后补探一次拿版本（拿不到如实 null）
    let zipVer = null;
    try { zipVer = verLineOf(await quickProbeDetailed(dest, ['-version'], 30000)); } catch (e) {}
    return { ok: true, dest, sha256: FFMPEG_WIN_PIN.exeSha256, pinMatch: true, version: zipVer };
  }
  // 复审第二批 P2：导入先探测校验再覆盖——旧实现无探测直接 rename 覆盖，
  // 选错文件（错架构/文本/别的程序）即永久遮蔽好版。现复制到 .part 后
  // 先过大小闸（与 engineMissing 同口径 <512KB 判坏）+ quickProbe 真跑一遍
  // （--version/--help），全过才 rename 覆盖；失败删 .part、现有引擎原样保留。
  let verLine = null;   // V07-10a 版本回显（探测输出首行；zip 路径装后补探）
  const part = dest + '.part';
  try {
    fs.copyFileSync(src, part);
    if (platform !== 'win32') { try { fs.chmodSync(part, 0o755); } catch (e) {} }
    let size = 0;
    try { size = fs.statSync(part).size; } catch (e) {}
    if (size < (spec.base === 'whisper-cli' ? 1024 * 256 : 1024 * 512)) {   // whisper-cli.exe 本体 468KB
      try { fs.unlinkSync(part); } catch (e) {}
      return { ok: false, reason: '所选文件过小（' + size + ' 字节），不像完整的 ' + spec.base + ' 引擎，未覆盖现有引擎' };
    }
    const probeArgs = PROBE_ARGS[spec.base === 'whisper-cli' ? 'whisper' : spec.base] || ['--version'];
    // P3 whisper 手动导入死路（win）：whisper-cli.exe 动态链接 12 个 DLL，
    // 旧实现只复制 exe 到引擎目录再探测——DLL 缺失时探测恒失败（选对文件也
    // 装不上），DLL 齐全时也只换 exe 留下混版整套。现：探测源文件本身
    // （其同目录 DLL 齐全才能跑），通过后把源目录的 DLL 全集一并原子落盘，
    // 整套同版导入；源目录缺 DLL 时明确告知选整套所在目录的 exe。
    const isWinWhisper = spec.base === 'whisper-cli' && platform === 'win32';
    const srcDir = path.dirname(path.resolve(src));
    const siblingDlls = isWinWhisper ? WIN_WHISPER_FILES.filter(f => f !== 'whisper-cli.exe') : [];
    const missingDlls = siblingDlls.filter(f => {
      try { return fs.statSync(path.join(srcDir, f)).size < 1024; } catch (e) { return true; }
    });
    // V07-10a 版本回显：探测统一走 full 结果（{ok,out,err}）；probeImpl 注入
    // （hermetic 契约返回 bool）时包一层取 ok，拿不到输出如实 version=null 不编造
    const probeFull = probeImpl
      ? (async (p) => { const r = await probeImpl(p); return (r && typeof r === 'object') ? r : { ok: !!r }; })
      : (p => quickProbeDetailed(p, probeArgs, 30000));
    const probeRes = await probeFull(isWinWhisper ? src : part);
    verLine = verLineOf(probeRes);
    if (!probeRes.ok) {
      try { fs.unlinkSync(part); } catch (e) {}
      const hint = isWinWhisper && missingDlls.length
        ? '所选 whisper-cli.exe 同目录缺少依赖 DLL（' + missingDlls.slice(0, 3).join('、') + (missingDlls.length > 3 ? ' 等 ' + missingDlls.length + ' 个' : '') + '）——请选择完整 whisper 文件夹里的 whisper-cli.exe（exe 与全部 DLL 须在同一目录），未覆盖现有引擎'
        : '所选文件无法运行（探测 ' + probeArgs.join(' ') + ' 失败，可能是选错文件或架构不符），未覆盖现有引擎';
      return { ok: false, reason: hint };
    }
    if (isWinWhisper && !missingDlls.length) {
      for (const f of siblingDlls) {
        const dllDest = path.join(path.dirname(dest), f);
        const dllPart = dllDest + '.part';
        fs.copyFileSync(path.join(srcDir, f), dllPart);
        fs.renameSync(dllPart, dllDest);
      }
    }
    fs.renameSync(part, dest);
  } catch (e) {
    try { fs.unlinkSync(part); } catch (e2) {}
    throw e;
  }
  const sha256 = sha256File(dest);
  // win whisper 手动导入：用户亲选文件是信任锚，DLL 全集在场时以当前整套
  // 哈希重建基线（否则下启基线哈希不符判混版，整套重下覆盖手动导入）；
  // DLL 不全则不建基线，boot 整套重下补齐（如实回传 whisperSetComplete）
  let whisperSetComplete;
  if (spec.base === 'whisper-cli' && platform === 'win32') {
    whisperSetComplete = WIN_WHISPER_FILES.every(f => {
      try { return fs.statSync(path.join(destDir, 'whisper', f)).size >= 1024; } catch (e) { return false; }
    });
    if (whisperSetComplete) {
      try { writeWhisperBaseline(destDir, 'manual', whisperDiskFiles(destDir)); } catch (e) {}
    }
  }
  const pinMatch = spec.base === 'ffmpeg' && platform === 'win32' ? sha256 === FFMPEG_WIN_PIN.exeSha256
    : spec.base === 'gallery-dl' ? Object.values(GDL_PIN).includes(sha256)
    : null;
  return { ok: true, dest, sha256, pinMatch, version: verLine || null, ...(whisperSetComplete !== undefined ? { whisperSetComplete } : {}) };
}

function manifestExpect(m, arch, prefix) {
  const ent = m && m[arch];
  if (ent && ent.asset === prefix + arch && ent.sha256 && m.version) return { sha: ent.sha256, ver: m.version, asset: ent.asset };
  return null;
}
module.exports = { ensureEngines, setFetchImpl, _runPool: runPool, DL_SEGMENTS, DL_SEGMENT_MIN, updateManifestEngine, recordEngineVersion, manifestExpect, parseWinEngineManifest, WIN_WHISPER_FILES, _installWinReleaseEngine: installWinReleaseEngine, _platformEngines: platformEngines, winExpand, localEngineSpec, installLocalEngine, LOCAL_ENGINE_BASES, parseSums, validateStableEntry, fetchStableEntry, fetchManifestJson, FFMPEG_WIN_PIN, STABLE_ASSETS, migrateBundledEngines, MIGRATE_MARKER, _migrateFingerprint: migrateFingerprint, _needEngines: needEngines, _healBadCopies: healBadCopies, ALL_ENGINES, _engineMissing: engineMissing, _quickProbe: quickProbe, _quickProbeDetailed: quickProbeDetailed, _dl: dl, _dlOnce: dlOnce, _mirrorCandidates: mirrorCandidates, _fetchTextDirect: fetchTextDirect, _fetchCandidate: fetchCandidate, FETCH_CANDIDATE_MAX_BYTES, _backupEngineFiles: backupEngineFiles, _resolveYtDlpBoot: resolveYtDlpBoot, _resolveGdlBoot: resolveGdlBoot, _raceCandidates: raceCandidates, _pruneBadCopies: pruneBadCopies, _gdlTag: gdlTag, _gdlExpected: gdlExpected, _whisperSetOk: whisperSetOk, _writeWhisperBaseline: writeWhisperBaseline, _whisperDiskFiles: whisperDiskFiles, WHISPER_BASELINE, _validateZipEntries: validateZipEntries, ZIP_MAX_UNCOMPRESSED, _gdlSources: gdlSources, _pruneStaleEngineTmp: pruneStaleEngineTmp, _setDlConnectionBudget: setDlConnectionBudget, _renameWithRetry: renameWithRetry, _dirSizeCapped: dirSizeCapped, _hasContentEncoding: hasContentEncoding, _dlConnStats: () => ({ inUse: _dlConnInUse, budget: _dlConnBudget, waiters: _dlConnWaiters.length }) };
