// 引擎自更新：风控对抗第一道防线——上游社区（yt-dlp/gallery-dl）每天在更新对抗规则，
// 我们只负责保持引擎最新。 yt-dlp: GitHub latest（重定向法绕 API 限流）
//                    gallery-dl: Codeberg API（不限流）
const { spawn } = require('child_process');
const path = require('path');
const fs = require('fs');
const https = require('https');
const crypto = require('crypto');
const manifestPin = require('./manifest_pin');   // P1② 清单 pin 锚（签名优先、未签名必须与随包 pin 一致）
const { withEngineLock } = require('./engine_lock');   // P2 per-engine 互斥（与首启下载/手动导入共用）
const { runSpawn } = require('./spawn_timeout');   // 夜审计⑧ spawn 超时+排空管道
const netguard = require('./netguard');   // bug hunt P2 安全①：引擎/更新每跳 SSRF 校验+钉 IP
const { fsyncFile } = require('./jsonfile');   // Win 只读 fd fsync 必 EPERM，统一 r+ best-effort

let BIN = null;          // 可写引擎目录（userData/engines）：更新落这里（装到 Program Files 时 resources/bin 只读）
let FALLBACK_BIN = null; // 随包目录（resources/bin）：本地版本探测的回退位
function configure({ binDir, fallbackBinDir }) { BIN = binDir; FALLBACK_BIN = fallbackBinDir || null; }

// 主进程注入（2026-12-15 P1③）：session fetch（net.request+专用
// session，吃用户/系统代理）与 engines_boot.dl（Range 分片+镜像竞速）。
// 旧更新通道全走 Node https.get 直连串行：配了代理也不吃、fake-ip
// 被本地 DNS 闸误杀、大文件单连接慢。注入后 SUMS/清单/tag 经代理
// 传输到官方（CONNECT 隧道内 TLS 源站认证不变，绝不走镜像前缀），
// 二进制下载复用 dl 提速。未注入（单测/非 Electron）保持直连旧路。
let _fetchImpl = null;
let _downloadImpl = null;
function setFetchImpl(fn) { _fetchImpl = typeof fn === 'function' ? fn : null; }
function setDownloadImpl(fn) { _downloadImpl = typeof fn === 'function' ? fn : null; }
// 经 session 拉文本：逐跳 guard（skipDns 只留字面量闸，fake-ip 不误杀）
// + 总超时 + 大小上限 + 非 200 取消正文。
async function sessionText(url, opts = {}) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 20000);
  try {
    const res = await netguard.fetchManualRedirect(_fetchImpl, url,
      { headers: { 'User-Agent': 'Mozilla/5.0', ...(opts.headers || {}) }, signal: ctrl.signal },
      { guard: true, skipDns: true, maxRedirects: opts.maxRedirects != null ? opts.maxRedirects : 5 });
    if (res.status !== 200) {
      const status = res.status;
      try { if (res.body && res.body.cancel) await res.body.cancel(); } catch (e) {}
      throw new Error('HTTP ' + status);
    }
    const { text, truncated } = await netguard.readBodyCapped(res, opts.maxBytes || 5 * 1024 * 1024);
    if (truncated) throw new Error('响应超过上限');
    return text;
  } catch (e) {
    throw new Error(/abort/i.test(String(e && (e.name + ' ' + e.message))) ? 'timeout' : String((e && e.message) || e));
  } finally { clearTimeout(timer); }
}

// ===== 平台映射（2026-12-08 Mac 实锤修复：更新链路此前全按 Windows .exe 命名，Mac 上
// localVersion 恒 null → 「有更新」恒真 → 手动更新把 Windows PE 二进制下载进 userData/engines，
// toast 显示「引擎已更新到 null」）=====
// Mac：首启 engines_boot 装无后缀 mac 二进制（yt-dlp/ffmpeg/gallery-dl）；更新通道只提供 yt-dlp
// （官方 yt-dlp_macos 资产 + 官方 SHA2-256SUMS 的 yt-dlp_macos 行校验）；gallery-dl 上游不发 mac
// 二进制（Codeberg/GitHub 只有 .exe 与源码包），mac 更新通道如实不提供，随首启版本使用。
const IS_MAC = process.platform === 'darwin';
// CPU 架构键（2026-12-09 双架构化：CI 出 x64/arm64 两个 mac 资产，按 process.arch 取用）
// process.arch: 'arm64' | 'x64'（Intel Mac 与黑苹果都是 x64）
const ARCH_KEY = process.arch === 'arm64' ? 'arm64' : 'x64';
// win ffmpeg pin（原 engines_boot.FFMPEG_WIN_PIN，P2 第五批①移至此处供
// 更新通道与首启共用同一锚，避免循环 require）：gyan.dev 9.1 essentials
// 固定版本包。哈希三源核对（2026-12-10）：gyan.dev 官方 .zip.sha256、
// GyanD/codexffmpeg 9.1 Release 资产 digest、本地实下载 zip 与内含
// ffmpeg.exe 分别算哈希，三者一致。升级 pin 时三源重核并同步改四字段。
// engine-stable.json 出现更新的 ffmpeg.exe 条目（pin/签名锚定）时以清单为准。
const FFMPEG_WIN_PIN = {
  version: '9.1',
  url: 'https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.1-essentials_build.zip',
  sha256: 'b9bbbb3acece000cbeec994f856649354e52c773807841e78908374b24d658fd',
  exeSha256: 'ed8f66cb877087a96f5bbb40a2944f0e764f2ad8870d5cb647360d912e62bc07',
};
// win whisper 动态链接全集（与 engines_boot.WIN_WHISPER_FILES 同一枚举，
// 阻断测试断言两处一致防漂移）：更新须整套同版替换，单换 exe 必混版。
const WIN_WHISPER_FILES = ['whisper-cli.exe', 'whisper.dll', 'ggml.dll', 'ggml-base.dll',
  'ggml-cpu-x64.dll', 'ggml-cpu-sse42.dll', 'ggml-cpu-haswell.dll', 'ggml-cpu-alderlake.dll',
  'ggml-cpu-cannonlake.dll', 'ggml-cpu-cascadelake.dll', 'ggml-cpu-icelake.dll',
  'ggml-cpu-sandybridge.dll', 'ggml-cpu-skylakex.dll'];
// 逻辑名 → 本机二进制文件名：入参两种历史形态都收（'yt-dlp' / 'yt-dlp.exe'）
function binName(engine) {
  const k = String(engine || '').replace(/\.exe$/, '');
  return IS_MAC ? k : k + '.exe';
}

// 国内镜像回退（用户反馈：直连 GitHub/Codeberg 失败时自动换镜像重试）
// P1（2026-12-12 夜审计③）：镜像只供二进制/自家 pin 清单。ghproxy 类
// 代理 TLS 在代理处终止，可同时改写上游 SUMS 与二进制使哈希自洽——
// 上游 SUMS 只许直连官方，期望哈希或来自直连 SUMS、或来自 pin 清单
// expectSha；镜像二进制过不了锚定哈希即被拒。
// 镜像表与健康状态走统一注册表（download_source）：首启/引擎更新/
// 软件更新共用同一组国内镜像、同一份可用性判断，源无效自动切换。
const downloadSource = require('./download_source');
const GH_MIRRORS = downloadSource.GH_MIRRORS;
function urlCandidates(url) {
  return downloadSource.candidates(url);
}

// 通用超时 GET（GitHub 半开连接不再让检查永久挂死）
// P2 全阶段超时：socket 空闲超时之外再加绝对期限——响应头不来、handler 等正文
// 挂死、细水长流 trickle 都在期限内 reject，不再锁死引擎更新锁。
function getWithTimeout(url, headers, handler, timeoutMs = 15000, opts = {}) {
  return new Promise((resolve, reject) => {
    let settled = false, req = null;
    const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(deadline); fn(v); } };
    const deadline = setTimeout(() => { try { if (req) req.destroy(new Error('timeout')); } catch (e) {} done(reject, new Error('timeout')); }, timeoutMs);
    // P2 安全①：首跳也过 SSRF 闸（https/无 userinfo/非内网/DNS 公网+钉 IP）；
    // 注入假 transport 的单测只跳 DNS，字面量校验照做。
    netguard.guardHttpsHop(url, { skipDns: !!opts.transport, lookupImpl: opts.lookupImpl })
      .then(g => {
        if (settled) return;
        const transport = opts.transport || https.get;
        const reqOpts = { headers };
        if (g.addrs) reqOpts.lookup = netguard.pinnedLookup(g.addrs);
        req = transport(g.url, reqOpts, res => {
          try { handler(res, v => done(resolve, v), e => done(reject, e)); } catch (e) { done(reject, e); }
        });
        if (req.on) req.on('error', e => done(reject, e));
        if (req.setTimeout) req.setTimeout(timeoutMs, () => req.destroy && req.destroy(new Error('timeout')));
      })
      .catch(e => done(reject, e));
  });
}
function getRedirect(url, opts = {}) {
  if (_fetchImpl && !opts.transport) {
    return (async () => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), opts.timeoutMs || 15000);
      try {
        await netguard.guardHttpsHop(url, { skipDns: true });
        const res = await _fetchImpl(url, { headers: { 'User-Agent': 'Mozilla/5.0' }, redirect: 'manual', signal: ctrl.signal });
        const loc = res.headers && res.headers.get && res.headers.get('location');
        try { if (res.body && res.body.cancel) await res.body.cancel(); } catch (e) {}
        if (!(res.status >= 300 && res.status < 400 && loc)) throw new Error('no redirect: ' + res.status);
        let next = null;
        try { next = new URL(loc, url).href; } catch (e) {}
        if (!next) throw new Error('bad redirect');
        const g = await netguard.guardHttpsHop(next, { skipDns: true });
        return g.url;
      } finally { clearTimeout(timer); }
    })();
  }
  return getWithTimeout(url, { 'User-Agent': 'Mozilla/5.0' }, (res, resolve, reject) => {
    if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
      // P2 安全①：返回的跳转目标同样校验——调用方虽只取 tag，也不当 SSRF 跳板传下去
      let next = null;
      try { next = new URL(res.headers.location, url).href; } catch (e) {}
      if (!next) { res.resume(); return reject(new Error('bad redirect')); }
      netguard.guardHttpsHop(next, { skipDns: !!opts.transport, lookupImpl: opts.lookupImpl })
        .then(g => resolve(g.url), reject);
    } else { res.resume(); reject(new Error('no redirect: ' + res.statusCode)); }
  }, 15000, opts);
}
// 3.3 getJson 硬化：跟重定向（上限/相对路径/https-only 不降级）+ 状态码 + 响应上限 + 超时
function getJson(url, opts = {}) {
  if (_fetchImpl && !opts.transport) {
    return sessionText(url, { timeoutMs: opts.timeoutMs || 15000, maxBytes: opts.maxBytes || 2 * 1024 * 1024,
      maxRedirects: opts.maxRedirects, headers: { Accept: 'application/json' } })
      .then(txt => JSON.parse(txt));
  }
  const maxRedirects = opts.maxRedirects !== undefined ? opts.maxRedirects : 5;
  const maxBytes = opts.maxBytes || 2 * 1024 * 1024;
  const transport = opts.transport || https.get;
  const attempt = (u, redirects) => new Promise((resolve, reject) => {
    if (redirects > maxRedirects) return reject(new Error('too many redirects'));
    let req, settled = false;
    const timeoutMs = opts.timeoutMs || 15000;
    // P2 绝对期限：覆盖连接/响应头/正文全阶段（socket 空闲超时挡不住 trickle，
    // 响应头永不来时 setTimeout 在部分 mock/代理下也不触发）
    const deadline = setTimeout(() => {
      if (settled) return; settled = true;
      try { if (req && req.destroy) req.destroy(new Error('timeout')); } catch (e) {}
      reject(new Error('timeout'));
    }, timeoutMs);
    const finish = (fn, v) => { if (!settled) { settled = true; clearTimeout(deadline); fn(v); } };
    // P2 安全①：每跳（含重定向目标）guardHttpsHop 后才发请求，连接钉已校验 IP
    netguard.guardHttpsHop(u, { skipDns: !!opts.transport, lookupImpl: opts.lookupImpl }).then(g => {
      if (settled) return;
      const reqOpts = { headers: { 'User-Agent': 'Mozilla/5.0', 'Accept': 'application/json' } };
      if (g.addrs) reqOpts.lookup = netguard.pinnedLookup(g.addrs);
      try {
        req = transport(g.url, reqOpts, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          if (res.resume) res.resume();
          let next = null;
          try { next = new URL(res.headers.location, u).toString(); } catch (e) {}
          if (!next) return finish(reject, new Error('bad redirect'));
          return finish(resolve, attempt(next, redirects + 1));
        }
        if (res.statusCode !== 200) { if (res.resume) res.resume(); return finish(reject, new Error('HTTP ' + res.statusCode)); }
        const chunks = []; let size = 0;
        res.on('data', c => { size += c.length; if (size > maxBytes) { finish(reject, new Error('响应超过上限 ' + maxBytes)); if (req.destroy) req.destroy(); return; } chunks.push(c); });
        res.on('error', e => finish(reject, e));
        res.on('end', () => { try { finish(resolve, JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { finish(reject, e); } });
        });
      } catch (e) { return finish(reject, e); }
      if (req.on) req.on('error', e => finish(reject, e));
      if (req.setTimeout) req.setTimeout(timeoutMs, () => req.destroy && req.destroy(new Error('timeout')));
    }).catch(e => finish(reject, e));
  });
  return attempt(url, 0);
}
function getText(url, redirects = 0, opts = {}) {
  // 2026-12-06 修复：GitHub release 资产链接（含 SHA2-256SUMS）一律 302 到 objects.githubusercontent.com——
  // 旧版不跟重定向、不拒非 200，302 空文本被当「成功」resolve → expect=null → fail-closed 必炸；
  // 且镜像回退只在抛异常时触发，空文本不算异常 → gh-proxy 镜像从未被用上。改为：跟重定向 + 非 200 拒绝。
  if (redirects > 5) return Promise.reject(new Error('too many redirects'));
  if (_fetchImpl && !opts.transport) {
    return sessionText(url, { timeoutMs: opts.timeoutMs || 20000, maxRedirects: 5 - redirects });
  }
  const transport = opts.transport || https.get;
  const timeoutMs = opts.timeoutMs || 20000;
  return new Promise((resolve, reject) => {
    let req, settled = false;
    // P2 绝对期限覆盖连接/响应头/正文全阶段（同 getJson）
    const deadline = setTimeout(() => {
      if (settled) return; settled = true;
      try { if (req && req.destroy) req.destroy(new Error('timeout')); } catch (e) {}
      reject(new Error('timeout'));
    }, timeoutMs);
    const finish = (fn, v) => { if (!settled) { settled = true; clearTimeout(deadline); fn(v); } };
    // P2 安全①：每跳 guardHttpsHop 后才发请求（重定向目标在递归里同样过闸）
    netguard.guardHttpsHop(url, { skipDns: !!opts.transport, lookupImpl: opts.lookupImpl }).then(g => {
      if (settled) return;
      const reqOpts = { headers: { 'User-Agent': 'Mozilla/5.0' } };
      if (g.addrs) reqOpts.lookup = netguard.pinnedLookup(g.addrs);
      try {
        req = transport(g.url, reqOpts, res => {
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
          res.resume();
          let next = null;
          try { next = new URL(res.headers.location, url).toString(); } catch (e) {}
          if (!next) return finish(reject, new Error('bad redirect: ' + res.headers.location));
          return finish(resolve, getText(next, redirects + 1, opts));
        }
        if (res.statusCode !== 200) { res.resume(); return finish(reject, new Error('HTTP ' + res.statusCode)); }
        const chunks = []; let size = 0;
        res.on('data', c => { size += c.length; if (size > 5 * 1024 * 1024) { finish(reject, new Error('响应超过上限')); res.destroy(new Error('响应超过上限')); return; } chunks.push(c); });
        res.on('error', e => finish(reject, e));
          res.on('end', () => finish(resolve, Buffer.concat(chunks).toString('utf8')));
        });
      } catch (e) { return finish(reject, e); }
      if (req.on) req.on('error', e => finish(reject, e));
      if (req.setTimeout) req.setTimeout(timeoutMs, () => req.destroy && req.destroy(new Error('timeout')));
    }).catch(e => finish(reject, e));
  });
}
// P1③ 上游 SUMS 直连拉取（两轮重试抗瞬时抖动，绝不走镜像）：只请求
// 官方 URL 本身；传输可经用户/系统代理到官方（sessionText，CONNECT
// 隧道内 TLS 源站认证不变，代理改不了 SUMS），ghproxy 类镜像前缀
// 在代理处终止 TLS、可与二进制自洽投毒，仍绝不采信。不通时调用方
// 只能靠 pin 清单 expectSha 锚定，否则 fail-closed 拒装。
async function getTextDirect(url) {
  let lastErr = null;
  for (let round = 0; round < 2; round++) {
    if (round > 0) await new Promise(r => setTimeout(r, 1000));
    try { return await getText(url); } catch (e) { lastErr = e; }
  }
  throw lastErr;
}
// onProgress(received, total) 可选：引擎下载 20~30MB 要几十秒，没进度条用户以为卡死
// 直连失败自动换镜像前缀重试（用户反馈）
function download(url, dest, onProgress, opts = {}) {
  // 复用 engines_boot.dl（Range 分片+镜像对冲竞速+session 代理）；
  // expectSha 透传让投毒候选在竞速内判失败补位，不等整包下完。
  if (_downloadImpl && !opts.transport) {
    return _downloadImpl(url, dest, onProgress, { expectSha: opts.expectSha || undefined, minBytes: opts.minBytes });
  }
  const cands = [...new Set((Array.isArray(url) ? url : [url]).flatMap(u => urlCandidates(u)))];
  const transport = opts.transport || https.get;
  const headerTimeoutMs = opts.headerTimeoutMs || 20000;   // 连接/响应头阶段
  const stallTimeoutMs = opts.stallTimeoutMs || 60000;     // 正文停滞
  const totalTimeoutMs = opts.totalTimeoutMs || 600000;    // 单候选总时长（对齐 engines_boot dlOnce 正文 10 分钟）
  const attempt = u => new Promise((resolve, reject) => {
    // P2 全阶段超时：此前只有正文停滞超时，响应头永不来（半开连接/镜像挂死）
    // 时 promise 永不 settle，per-engine 锁被永久占住、更新链整条锁死。
    // 现每跳响应头 20s、正文停滞 60s、单候选总时长 10 分钟，任一触发即
    // destroy 并 reject，外层换下一个镜像候选。
    let settled = false, req = null, res = null, file = null;
    const timers = [];
    const cleanup = () => { for (const t of timers) clearTimeout(t); };
    const fail = e => {
      if (settled) return; settled = true; cleanup();
      try { if (res && res.destroy) res.destroy(); } catch (e2) {}
      try { if (req && req.destroy) req.destroy(); } catch (e2) {}
      try { if (file && file.destroy) file.destroy(); } catch (e2) {}
      reject(e);
    };
    const succeed = v => { if (!settled) { settled = true; cleanup(); resolve(v); } };
    timers.push(setTimeout(() => fail(new Error('下载总时长超过 ' + Math.round(totalTimeoutMs / 1000) + ' 秒，已中断')), totalTimeoutMs));
    const get = (uu, redirects = 0) => {
      if (settled) return;
      if (redirects > 5) return fail(new Error('too many redirects'));
      const headerTimer = setTimeout(() => fail(new Error('连接/响应头超时（' + Math.round(headerTimeoutMs / 1000) + ' 秒无响应）')), headerTimeoutMs);
      timers.push(headerTimer);
      // P2 安全①：每跳 guardHttpsHop 后才发请求，连接钉已校验 IP
      netguard.guardHttpsHop(uu, { skipDns: !!opts.transport, lookupImpl: opts.lookupImpl }).then(g => {
        if (settled) { clearTimeout(headerTimer); return; }
        const reqOpts = { headers: { 'User-Agent': 'Mozilla/5.0' } };
        if (g.addrs) reqOpts.lookup = netguard.pinnedLookup(g.addrs);
        try {
          req = transport(g.url, reqOpts, r => {
          clearTimeout(headerTimer);
          res = r;
          res.on('error', fail);   // 网络半途断开不再变未捕获异常
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location) {
            // 镜像可能回相对路径重定向（实测 ghfast.top 回 '/https://...' 形式）——
            // new URL 解析成绝对再跟进；解析失败 reject 而不是让同步抛错击穿（ERR_INVALID_URL 实锤）
            try {
              const next = new URL(res.headers.location, uu).toString();
              if (res.resume) res.resume();   // 下一跳 get() 内 guardHttpsHop 校验（含内网/降级拒）
              return get(next, redirects + 1);
            } catch (e) { return fail(new Error('bad redirect: ' + res.headers.location)); }
          }
          if (res.statusCode !== 200) { if (res.resume) res.resume(); return fail(new Error('HTTP ' + res.statusCode)); }
          // 停滞超时：60s 无任何数据流动就主动断（自管计时，不依赖 res.setTimeout
          // 的 socket 语义，mock/代理下同样生效）
          let stallTimer = setTimeout(() => fail(new Error('下载停滞超过 ' + Math.round(stallTimeoutMs / 1000) + ' 秒（网络中断？）')), stallTimeoutMs);
          timers.push(stallTimer);
          const total = parseInt(res.headers['content-length'] || '0', 10) || 0;
          let received = 0;
          res.on('data', c => {
            clearTimeout(stallTimer);
            stallTimer = setTimeout(() => fail(new Error('下载停滞超过 ' + Math.round(stallTimeoutMs / 1000) + ' 秒（网络中断？）')), stallTimeoutMs);
            timers.push(stallTimer);
            received += c.length;
            if (received > 1024 * 1024 * 1024) return fail(new Error('下载超过 1GB 上限'));
            if (onProgress) { try { onProgress(received, total); } catch (e) {} }
          });
          const part = dest + '.part';
          file = fs.createWriteStream(part, { mode: 0o600 });
          res.pipe(file);
          file.on('finish', () => file.close(() => {
            if (settled) return;
            try { fsyncFile(part); fs.renameSync(part, dest); succeed(dest); }
            catch (e) { try { fs.unlinkSync(part); } catch (e2) {} fail(e); }
          }));
            file.on('error', e => { try { fs.unlinkSync(part); } catch (e2) {} fail(e); });
          });
        } catch (e) { clearTimeout(headerTimer); return fail(e); }
        if (req && req.on) req.on('error', fail);
      }).catch(e => { clearTimeout(headerTimer); fail(e); });
    };
    get(u);
  });
  return (async () => {
    const errs = [];
    for (const u of cands) {
      const t0 = Date.now();
      try {
        const r = await attempt(u);
        // expectSha 闸（与竞速路同口径）：镜像投毒/截断在此判失败换源，
        // 不把坏包交给调用方才发现。无 expectSha 保持旧行为由调用方校验。
        if (opts.expectSha) {
          const got = await sha256File(dest).catch(() => '');
          if (got !== String(opts.expectSha).toLowerCase()) {
            try { fs.unlinkSync(dest); } catch (e2) {}
            throw new Error('sha256 校验失败（期望 ' + String(opts.expectSha).slice(0, 12) + '…），已丢弃换源');
          }
        }
        // 下载成功只记 ok/耗时/速率，不污染探活 latencyMs（分账）
        downloadSource.recordSuccess(downloadSource.prefixOf(u),
          { durationMs: Date.now() - t0, bytes: (() => { try { return fs.statSync(dest).size; } catch (e) { return 0; } })() });
        return r;
      } catch (e) {
        downloadSource.recordFailure(downloadSource.prefixOf(u));
        errs.push(e); try { fs.unlinkSync(dest + '.part'); } catch (e2) {}
      }
    }
    // 报首源（直连）真实错误，末源镜像 403 不掩盖首因
    throw errs.length > 1 ? new Error(`${errs[0] && errs[0].message || errs[0]}（已试 ${errs.length} 个源，末源：${errs[errs.length-1] && errs[errs.length-1].message || errs[errs.length-1]}）`) : (errs[0] || new Error('download failed'));
  })();
}

// 引擎更新白名单（engine 只许这两个文件名，URL 只许可信发布域名——
// 堵死 renderer 被攻破后借 applyUpdate 任意下载/任意路径写 exe 的口子）。
// 每个引擎允许多个来源：官方稳定版 + 官方/自建开发版。
const ENGINE_ALLOW = {
  'yt-dlp': [   // macOS：资产 yt-dlp_macos（官方稳定版 + 官方 master 构建），URL 前缀模式同 win
    /^https:\/\/github\.com\/yt-dlp\/yt-dlp\/releases\/download\//,
    /^https:\/\/github\.com\/yt-dlp\/yt-dlp-master-builds\/releases\/download\//
  ],
  'yt-dlp.exe': [
    /^https:\/\/github\.com\/yt-dlp\/yt-dlp\/releases\/download\//,                 // 稳定版
    /^https:\/\/github\.com\/yt-dlp\/yt-dlp-master-builds\/releases\/download\//    // 官方 master 构建（每日）
  ],
  'gallery-dl': [   // macOS：上游无官方二进制，用 Keepsake CI 自建资产（同 Release manifest 校验）。
    // 2026-12-09 双架构：-x64（Intel 原生）/-arm64（Apple Silicon 原生），旧 gallery-dl-macos 兼容保留
    /^https:\/\/github\.com\/guanyafei00\/Keepsake\/releases\/latest\/download\/gallery-dl-macos(-x64|-arm64)?$/,
    /^https:\/\/github\.com\/guanyafei00\/Keepsake\/releases\/download\/[^\/]+\/gallery-dl-macos(-x64|-arm64)?$/
  ],
  'gallery-dl.exe': [
    /^https:\/\/codeberg\.org\/mikf\/gallery-dl\/releases\/download\//,             // 稳定版
    /^https:\/\/github\.com\/guanyafei00\/Keepsake\/releases\/download\/[^\/]+\/gallery-dl-dev\.exe$/,  // 自建开发版（2026-11-19 起改为固定 tag 直链，正则必须带 tag 段——11-19 后 dev 通道一直被误拒）
    /^https:\/\/github\.com\/guanyafei00\/Keepsake\/releases\/latest\/download\/gallery-dl-dev\.exe$/,  // latest 跳转
    // 注：Keepsake Release 的 gallery-dl.exe 副本不在 allowlist——发布流水线
    // 从不产该资产（恒 404 死源），真实两源只有 Codeberg 官方 + GitHub 副本。
    /^https:\/\/github\.com\/mikf\/gallery-dl\/releases\/download\//                                    // GitHub 副本（上游已迁 Codeberg，此源仅作同 tag 字节兜底，哈希锚不变）
  ],
  // mac ffmpeg（2026-12-09 设置页补卡）：上游无官方 mac 发行源（evermeet.cx 已 410 下线），
  // 用 Keepsake CI 分发的 ffmpeg-static per-arch 静态构建（GPL-3.0），哈希走受信清单（fail-closed）
  'ffmpeg': [
    /^https:\/\/github\.com\/guanyafei00\/Keepsake\/releases\/latest\/download\/ffmpeg-macos(-x64|-arm64)?$/,          // latest 跳转（无 tag 段）
    /^https:\/\/github\.com\/guanyafei00\/Keepsake\/releases\/download\/[^\/]+\/ffmpeg-macos(-x64|-arm64)?$/            // 固定 tag 直链
  ],
  // 1.2 boot 共用 allowlist：bili-probe mac 自建、win ffmpeg 官方源
  'bili-probe': [
    /^https:\/\/github\.com\/guanyafei00\/Keepsake\/releases\/latest\/download\/bili-probe-macos(-x64|-arm64)?$/,
    /^https:\/\/github\.com\/guanyafei00\/Keepsake\/releases\/download\/[^\/]+\/bili-probe-macos(-x64|-arm64)?$/
  ],
  'whisper': [   // macOS 转写引擎：Keepsake CI 从 whisper.cpp 官方源码构建（MIT），manifest sha256 硬闸
    /^https:\/\/github\.com\/guanyafei00\/Keepsake\/releases\/latest\/download\/whisper-macos(-x64|-arm64)?$/,
    /^https:\/\/github\.com\/guanyafei00\/Keepsake\/releases\/download\/[^\/]+\/whisper-macos(-x64|-arm64)?$/
  ],
  // win 首启下载（安装包不带引擎）：bili-probe/whisper 从 Keepsake Release 装，
  // 资产名枚举写死（whisper 含动态链接 DLL 全集），manifest sha256 硬闸在 engines_boot
  'bili-probe.exe': [
    /^https:\/\/github\.com\/guanyafei00\/Keepsake\/releases\/latest\/download\/bili-probe\.exe$/,
    /^https:\/\/github\.com\/guanyafei00\/Keepsake\/releases\/download\/[^\/]+\/bili-probe\.exe$/
  ],
  'whisper-cli.exe': [
    /^https:\/\/github\.com\/guanyafei00\/Keepsake\/releases\/latest\/download\/(whisper-cli\.exe|whisper\.dll|ggml(-base|-cpu-(x64|sse42|haswell|alderlake|cannonlake|cascadelake|icelake|sandybridge|skylakex))?\.dll)$/,
    /^https:\/\/github\.com\/guanyafei00\/Keepsake\/releases\/download\/[^\/]+\/(whisper-cli\.exe|whisper\.dll|ggml(-base|-cpu-(x64|sse42|haswell|alderlake|cannonlake|cascadelake|icelake|sandybridge|skylakex))?\.dll)$/
  ],
  'ffmpeg.exe': [
    /^https:\/\/www\.gyan\.dev\/ffmpeg\/builds\/(packages\/)?ffmpeg-[^\/]+\.zip$/,
    /^https:\/\/github\.com\/BtbN\/FFmpeg-Builds\/releases\/download\/[^\/]+\/ffmpeg-[^\/]+win64[^\/]*\.zip$/
  ]
};
// dev 通道 URL 特征（master-builds / -dev 资产）：stable 校验一律拒绝（3.3 stable-only）
const DEV_URL_RE = /yt-dlp-master-builds|gallery-dl-dev|engine-dev/i;
function validateEngineUrl(engine, url, channel) {
  const allowRe = ENGINE_ALLOW[engine];
  if (!allowRe) return false;
  let u = String(url || '');
  try { const parsed = new URL(u); if (parsed.search || parsed.hash || parsed.username) return false;
    if (parsed.pathname.split('/').some(seg => { try { return ['..', '.'].includes(decodeURIComponent(seg)) || /%2f|%5c/i.test(seg); } catch (e) { return true; } })) return false;
    u = parsed.href; } catch (e) { return false; }
  if (!allowRe.some(re => re.test(u))) return false;
  if (channel === 'stable' && DEV_URL_RE.test(u)) return false;
  return true;
}

async function latestYtDlp() {
  const loc = await getRedirect('https://github.com/yt-dlp/yt-dlp/releases/latest');
  const tag = (loc.match(/tag\/(.+?)(?:\?|$)/) || [])[1];
  return { version: tag, url: `https://github.com/yt-dlp/yt-dlp/releases/download/${tag}/${IS_MAC ? 'yt-dlp_macos' : 'yt-dlp.exe'}`,
    page: 'https://github.com/yt-dlp/yt-dlp/releases/tag/' + tag,
    notes: await ghReleaseBody('yt-dlp/yt-dlp', tag) };
}
// yt-dlp 官方每日 master 构建（开发版通道）
async function latestYtDlpNightly() {
  const loc = await getRedirect('https://github.com/yt-dlp/yt-dlp-master-builds/releases/latest');
  const tag = (loc.match(/tag\/(.+?)(?:\?|$)/) || [])[1];
  return { version: tag, url: `https://github.com/yt-dlp/yt-dlp-master-builds/releases/download/${tag}/${IS_MAC ? 'yt-dlp_macos' : 'yt-dlp.exe'}`,
    page: 'https://github.com/yt-dlp/yt-dlp-master-builds/releases/tag/' + tag,
    notes: '官方每日自动构建，含最新修复（未经过完整测试，偶尔有副作用）' };
}
// GitHub release 正文（未认证 API 60 次/小时够用；失败降级为空，不挡检查）
async function ghReleaseBody(repo, tag) {
  try {
    const j = await getJson(`https://api.github.com/repos/${repo}/releases/tags/${tag}`);
    return String(j.body || '').slice(0, 800);
  } catch (e) { return ''; }
}
async function latestGalleryDl() {
  // releases/latest 可能只有源码资产（v1.32.16 实测无二进制，旧逻辑返回的 URL 404）。
  // 改为扫描最近 10 个 release，找最近一个带 gallery-dl.exe 的（与 engines_boot.gdlTag 同策略）
  const list = await getJson('https://codeberg.org/api/v1/repos/mikf/gallery-dl/releases?limit=10');
  for (const rel of (Array.isArray(list) ? list : [])) {
    const asset = (rel.assets || []).find(a => a.name === 'gallery-dl.exe');
    if (asset) return { version: rel.tag_name, url: asset.browser_download_url,
      page: rel.html_url || 'https://codeberg.org/mikf/gallery-dl/releases',
      notes: String(rel.body || '').slice(0, 800) };
  }
  throw new Error('codeberg 最近 10 个 release 均无 gallery-dl.exe');
}
// mac gallery-dl：Keepsake CI 自建版 manifest（资产与清单同 Release，sha256 由 updateEngine 的
// expectSha 硬闸执行；清单拉不到时本函数抛错 → checkAll 降级无该条目）。
// 2026-12-09 双架构：manifest 形如 {version, x64:{asset,sha256}, arm64:{asset,sha256}, ...}，
// 按 process.arch 取对应条目（黑苹果/Intel=x64，Apple Silicon=arm64）；
// 旧格式 {version, sha256}（单资产 gallery-dl-macos，arm64-only 实锤已废）兼容读取。
// 降级链：latest manifest → engine-stable.json 的 gallery-dl-macos-x64/-arm64 条目（固定 tag 直链 + sha256，
// 教训同 11-19 engine-dev.json：固定 tag 直链，禁 latest/download）
async function latestGalleryDlMac(deps = {}) {
  const gj = deps.getJson || getJsonMirrored;
  const stable = deps.stable || getStableMeta;
  const base = manifestPin.releaseBase({ pins: deps.pins });   // P1② 版本化 pinTag，不走 latest
  let firstErr = null;
  try {
    if (!base) throw new Error('引擎清单 pin 缺 releaseTag，拒绝采信清单');
    const m = await gj(base + '/gallery-dl-mac.json');
    const pv = manifestPin.verifyManifest('gallery-dl-mac.json', m, { pins: deps.pins });
    if (!pv.ok) throw new Error(pv.reason);
    const ent = m && m[ARCH_KEY];
    if (m && m.version && ent && ent.asset === 'gallery-dl-macos-' + ARCH_KEY && ent.sha256) {
      return { version: m.version, url: base + '/' + ent.asset, sha256: ent.sha256,
        page: 'https://github.com/guanyafei00/Keepsake/releases/latest',
        notes: 'Keepsake CI 自建 ' + ARCH_KEY + '（上游无 mac 官方二进制；PyInstaller 从上游 tag 构建）' };
    }
    // 旧单资产格式兼容（manifest 只有顶层 sha256，资产 gallery-dl-macos = x86_64-only 内容）——
    // 仅 x64 机器可落；arm64 机器拿它必 exec format error（12-09 实锤），fail-closed 拒绝
    if (ARCH_KEY === 'x64' && m && m.version && m.sha256) {
      return { version: m.version, url: base + '/gallery-dl-macos', sha256: m.sha256,
        page: 'https://github.com/guanyafei00/Keepsake/releases/latest',
        notes: 'Keepsake CI 自建（旧单资产格式）' };
    }
    firstErr = new Error('gallery-dl-mac.json 清单不完整');
  } catch (e) { firstErr = e; }
  try {
    const s = await stable();
    const cand = s && s['gallery-dl-macos-' + ARCH_KEY];
    if (cand && cand.version && cand.url && cand.sha256 && validateEngineUrl('gallery-dl', cand.url, 'stable')) {
      return { version: cand.version, url: cand.url, sha256: cand.sha256,
        page: cand.page || 'https://github.com/guanyafei00/Keepsake/releases',
        notes: cand.notes || 'Keepsake CI 自建（固定 tag 直链兜底）' };
    }
    // 兜底再降级：单资产条目（x64 机器可用；arm64 机器上该条目无意义，不落）
    if (ARCH_KEY === 'x64') {
      const legacy = s && s['gallery-dl-macos'];
      if (legacy && legacy.version && legacy.url && legacy.sha256 && validateEngineUrl('gallery-dl', legacy.url, 'stable')) {
        return { version: legacy.version, url: legacy.url, sha256: legacy.sha256,
          page: legacy.page || 'https://github.com/guanyafei00/Keepsake/releases',
          notes: legacy.notes || 'Keepsake CI 自建（固定 tag 直链兜底）' };
      }
    }
  } catch (e) {}
  throw firstErr || new Error('gallery-dl-mac 无可用更新源');
}

// mac ffmpeg：Keepsake CI 分发的 ffmpeg-static 静态构建（GPL-3.0）。
// 降级链同 mac gallery-dl：① ffmpeg-mac.json manifest（per-arch asset+sha256）② engine-stable.json
// 固定 tag 直链兜底。ffmpeg 输出首行形如 "ffmpeg version 6.1.1 Copyright ..."，本地版本按
// normFfVer 归一后再与清单比较。
function normFfVer(firstLine) {
  const m = /ffmpeg version\s+(\S+)/i.exec(String(firstLine || ''));
  // '6.1.1' / 'n6.1.1-static' / '7.1-essentials_build' → 归一到上游版本号（首段数字点分）
  return m ? m[1].replace(/^n/, '').replace(/^v/, '').replace(/-[a-z].*$/i, '') : null;
}
async function latestFfmpegMac(deps = {}) {
  const gj = deps.getJson || getJsonMirrored;
  const stable = deps.stable || getStableMeta;
  const base = manifestPin.releaseBase({ pins: deps.pins });   // P1② 版本化 pinTag，不走 latest
  let firstErr = null;
  try {
    if (!base) throw new Error('引擎清单 pin 缺 releaseTag，拒绝采信清单');
    const m = await gj(base + '/ffmpeg-mac.json');
    const pv = manifestPin.verifyManifest('ffmpeg-mac.json', m, { pins: deps.pins });
    if (!pv.ok) throw new Error(pv.reason);
    const ent = m && m[ARCH_KEY];
    if (m && m.version && ent && ent.asset === 'ffmpeg-macos-' + ARCH_KEY && ent.sha256) {
      return { version: m.version, url: base + '/' + ent.asset, sha256: ent.sha256,
        page: 'https://github.com/guanyafei00/Keepsake/releases/latest',
        notes: 'Keepsake CI 分发 ffmpeg-static ' + ARCH_KEY + ' 静态构建（GPL-3.0，上游无 mac 官方发行源）' };
    }
    firstErr = new Error('ffmpeg-mac.json 清单不完整');
  } catch (e) { firstErr = e; }
  try {
    const s = await stable();
    const c = s && s['ffmpeg-macos-' + ARCH_KEY];
    if (c && c.version && c.url && c.sha256 && validateEngineUrl('ffmpeg', c.url, 'stable')) {
      return { version: c.version, url: c.url, sha256: c.sha256,
        page: c.page || 'https://github.com/guanyafei00/Keepsake/releases',
        notes: c.notes || 'ffmpeg 固定 tag 直链兜底' };
    }
  } catch (e) {}
  throw firstErr || new Error('ffmpeg mac 无可用更新源');
}

// ===== P2 第五批①：bili-probe / whisper / Win ffmpeg 更新通道 =====
// 此前 checkAll 只给 yt-dlp/gallery-dl（+mac ffmpeg）条目，其余引擎首启
// 装上即冻结，只能等 app 升级或手动导入。现全部清单驱动：
//   mac bili-probe/whisper：Keepsake Release *-mac.json（per-arch）
//   win bili-probe/whisper：Keepsake Release *-win.json（files 全集）
//   win ffmpeg：engine-stable.json 的 ffmpeg.exe 条目，缺条目回落随包 pin
// 采信口径与第一批 pin 模型一致：清单先过 manifestPin.verifyManifest
// （有效签名优先、未签名必须与随包 pin 摘要一致、镜像只作传输），
// 二进制再过 allowlist + sha256 硬闸（安装侧 engines_boot 执行），
// 失败保留旧版（staging 全校验后才换装，见 updateManifestEngine）。
async function latestMacEngine(name, deps = {}) {
  // name: 'bili-probe' | 'whisper'（gallery-dl/ffmpeg 有各自历史降级链，不走此通用路）
  const gj = deps.getJson || getJsonMirrored;
  const stable = deps.stable || getStableMeta;
  const base = manifestPin.releaseBase({ pins: deps.pins });
  let firstErr = null;
  try {
    if (!base) throw new Error('引擎清单 pin 缺 releaseTag，拒绝采信清单');
    const m = await gj(base + '/' + name + '-mac.json');
    const pv = manifestPin.verifyManifest(name + '-mac.json', m, { pins: deps.pins });
    if (!pv.ok) throw new Error(pv.reason);
    const ent = m && m[ARCH_KEY];
    if (m && m.version && ent && ent.asset === name + '-macos-' + ARCH_KEY
        && /^[0-9a-f]{64}$/i.test(String(ent.sha256 || ''))) {
      return { version: m.version, url: base + '/' + ent.asset, sha256: String(ent.sha256).toLowerCase(),
        page: 'https://github.com/guanyafei00/Keepsake/releases/latest',
        notes: 'Keepsake CI 自建 ' + ARCH_KEY + '（清单 ' + name + '-mac.json，pin/签名锚定）' };
    }
    firstErr = new Error(name + '-mac.json 清单不完整');
  } catch (e) { firstErr = e; }
  try {
    const st = await stable();
    const c = st && st[name + '-macos-' + ARCH_KEY];
    if (c && c.version && c.url && c.sha256 && validateEngineUrl(name, c.url, 'stable')) {
      return { version: c.version, url: c.url, sha256: String(c.sha256).toLowerCase(),
        page: c.page || 'https://github.com/guanyafei00/Keepsake/releases',
        notes: c.notes || 'Keepsake CI 自建（固定 tag 直链兜底）' };
    }
  } catch (e) {}
  throw firstErr || new Error(name + ' mac 无可用更新源');
}
// win 自家 Release 清单（bili-probe/whisper）：files 枚举写死、sha256
// 格式硬闸、每文件 URL 过 allowlist；whisper 须恰为 DLL 全集。
async function latestWinReleaseEngine(name, deps = {}) {
  const gj = deps.getJson || getJsonMirrored;
  const base = manifestPin.releaseBase({ pins: deps.pins });
  if (!base) throw new Error('引擎清单 pin 缺 releaseTag，拒绝采信清单');
  const m = await gj(base + '/' + name + '-win.json');
  const pv = manifestPin.verifyManifest(name + '-win.json', m, { pins: deps.pins });
  if (!pv.ok) throw new Error(pv.reason);
  const want = name === 'whisper' ? WIN_WHISPER_FILES : ['bili-probe.exe'];
  const allowKey = name === 'whisper' ? 'whisper-cli.exe' : 'bili-probe.exe';
  if (!m || !m.version) throw new Error(name + '-win.json 清单不完整（缺 version）');
  const rawFiles = Array.isArray(m.files) && m.files.length ? m.files
    : (m.asset && m.sha256 ? [{ asset: m.asset, sha256: m.sha256, size: m.size }] : null);
  if (!rawFiles) throw new Error(name + '-win.json 清单不完整（缺 files）');
  const seen = new Set();
  const files = rawFiles.map(f => {
    if (!f || !want.includes(f.asset) || seen.has(f.asset) || !/^[0-9a-f]{64}$/i.test(String(f.sha256 || '')))
      throw new Error(name + '-win.json 条目不在固定枚举或 sha256 不合法，拒绝: ' + (f && f.asset));
    seen.add(f.asset);
    const url = base + '/' + f.asset;
    if (!validateEngineUrl(allowKey, url, 'stable')) throw new Error(name + ' 来源不在 allowlist，拒绝: ' + f.asset);
    return { asset: f.asset, url, sha256: String(f.sha256).toLowerCase(), size: Number(f.size) || 0 };
  });
  if (seen.size !== want.length) throw new Error(name + '-win.json 文件全集不齐（' + seen.size + '/' + want.length + '），拒绝');
  const main = files.find(f => f.asset === want[0]);
  return {
    // engineVersion=引擎自报版本（bili-probe 日期版）；缺失时 version 是
    // app 发布列车版本（whisper 上游版本未登记，靠列车版本+哈希同一性）
    version: m.engineVersion || m.version, releaseVersion: m.version,
    hasEngineVersion: !!m.engineVersion,
    url: main.url, sha256: main.sha256, files,
    page: 'https://github.com/guanyafei00/Keepsake/releases/latest',
    notes: name === 'whisper' ? 'Keepsake Release whisper 全集（exe+DLL 整套同版替换）' : 'Keepsake Release bili-probe（清单 pin/签名锚定）',
  };
}
// win ffmpeg：stable 清单条目优先（更新 pin 不必等 app 发版，清单本身
// pin/签名锚定、exeSha256 入 pin 摘要），无条目/条目不合规回落随包 pin。
async function latestFfmpegWin(deps = {}) {
  const stable = deps.stable || getStableMeta;
  try {
    const st = await stable();
    const c = st && st['ffmpeg.exe'];
    if (c && c.version && c.url && /^[0-9a-f]{64}$/i.test(String(c.sha256 || ''))
        && validateEngineUrl('ffmpeg.exe', c.url, 'stable')
        && (!c.exeSha256 || /^[0-9a-f]{64}$/i.test(String(c.exeSha256)))) {
      return { version: c.version, url: c.url, sha256: String(c.sha256).toLowerCase(),
        exeSha256: c.exeSha256 ? String(c.exeSha256).toLowerCase() : '', zip: true,
        page: c.page || 'https://www.gyan.dev/ffmpeg/builds/',
        notes: c.notes || 'gyan.dev essentials 固定版本包（zip+exe 双哈希校验）' };
    }
  } catch (e) {}
  return { version: FFMPEG_WIN_PIN.version, url: FFMPEG_WIN_PIN.url, sha256: FFMPEG_WIN_PIN.sha256,
    exeSha256: FFMPEG_WIN_PIN.exeSha256, zip: true,
    page: 'https://www.gyan.dev/ffmpeg/builds/',
    notes: '随包 pin 的 gyan.dev essentials 固定版本包（zip+exe 双哈希校验）' };
}

// ===== 自建开发版元数据（engine-dev.json 放 Pages 更新源同仓库）=====
// 结构：{ "gallery-dl.exe": { version, url, sha256, notes, built } }
// 为什么 gallery-dl 的 dev 要自建：上游只在正式 release 发 exe，master 分支没有现成二进制，
// 我们用 PyInstaller 从上游源码构建后传到 Keepsake Release（构建命令见工作区 2026-10-25 日志）。
// 为什么 yt-dlp 不需要：官方 yt-dlp/yt-dlp-master-builds 仓库每天发构建。
const DEV_META_URL = 'https://guanyafei00.github.io/fetchie-rules/engine-dev.json';
// 清单 JSON 镜像回退（直连优先）：github/codeberg 清单直连不通时走镜像，
// 与 engines_boot.fetchManifestJson 同口径（下游 allowlist+sha256 闸不变）
async function getJsonMirrored(url) {
  let last;
  for (const u of urlCandidates(url)) {
    try { return await getJson(u); } catch (e) { last = e; }
  }
  throw last || new Error('清单拉取失败: ' + url);
}
let _devMeta = null, _devMetaAt = 0, _stableMeta = null, _stableMetaAt = 0;
async function getDevMeta() {
  if (_devMeta && Date.now() - _devMetaAt < 600000) return _devMeta;   // 10 分钟缓存
  for (const metaUrl of downloadSource.pagesCandidates(DEV_META_URL)) {
  try {
    const j = await getJson(metaUrl);
    // P1②：带 sig 必须验过；未签名必须与随包 pin 一致（镜像伪造清单拒采信）
    const entries = j && j.entries && typeof j.entries === 'object' ? j.entries : j;
    if (j && typeof j === 'object' && manifestPin.verifyManifest('engine-dev.json', j).ok) { _devMeta = entries; break; }
    _devMeta = {};
  } catch (e) { _devMeta = {}; }   // 直连不通试 jsdelivr 镜像；全拉不到 = 无 dev 通道，静默
  }
  _devMetaAt = Date.now();
  return _devMeta;
}

// ===== 稳定版元数据兜底（engine-stable.json，与 dev 同仓库）=====
// 上游 API（github redirect / codeberg API）直连失败时用：Pages 直读 → jsdelivr 国内 CDN 镜像。
// 维护约定：每次确认有新引擎稳定版时更新此文件（sha256 有就带上，镜像下载的防篡改全靠它）
const STABLE_META_URL = 'https://guanyafei00.github.io/fetchie-rules/engine-stable.json';
async function getStableMeta() {
  // 10 分钟成功缓存（对齐 getDevMeta）：打开设置页不必每次都重新拉 Pages——
  // 缓存只在成功时写入，全断不缓存，下次照常重试（兜底语义不变）
  if (_stableMeta && Date.now() - _stableMetaAt < 600000) return _stableMeta;
  for (const u of downloadSource.pagesCandidates(STABLE_META_URL)) {
    try {
      const j = await getJson(u);
      if (j && typeof j === 'object' && !Array.isArray(j)) {
        const entries = j.entries && typeof j.entries === 'object' ? j.entries : j;
        if (!manifestPin.verifyManifest('engine-stable.json', j).ok) continue;   // P1② pin/签名闸
        _stableMeta = entries; _stableMetaAt = Date.now(); return entries;
      }
    } catch (e) {}   // 试下一个源
  }
  return {};
}

// ===== 版本比较（显示用 + 自动更新降级防护）=====
// '1.33.0-dev' → 取数字段 [1,33,0]；解析不了返回 null（调用方只判相等）
function verKey(v) {
  const m = String(v || '').replace(/^v/, '').match(/(\d+(?:\.\d+)+)/);
  return m ? m[1].split('.').map(Number) : null;
}
function cmpVer(a, b) {
  const pa = verKey(a), pb = verKey(b);
  if (!pa || !pb) return String(a) === String(b) ? 0 : null;
  const n = Math.max(pa.length, pb.length);
  for (let i = 0; i < n; i++) { const x = pa[i] || 0, y = pb[i] || 0; if (x > y) return 1; if (x < y) return -1; }
  return 0;
}
// 是否严格新版（P2 防降级）：本地缺失=需装；可比版本只认 remote>local；
// 不可比（无数字段）退回字符串不等。needUpdate 用它——旧实现字符串不等即
// 「有更新」，清单滞后/本地 dev 时手动更新会静默降回旧版。
function isNewer(remote, local) {
  if (!local) return true;
  const c = cmpVer(remote, local);
  return c === null ? String(remote).replace(/^v/, '') !== String(local).replace(/^v/, '') : c > 0;
}
// dev 构建识别：-dev / -nightly / master 字样的版本号（自动更新绝不碰这类本地版本）
function isDevVer(v) { return /-dev|-nightly|master/i.test(String(v || '')); }
// 探测带错误细节（2026-12-09：主人黑苹果 x86 包更新后仍失败——引擎「装上了」但探测失败的
// 真实原因（EACCES/ENOEXEC/crash exit code）必须透出给 UI，否则每次都只能显示「未安装」无从定位）
// 引擎落点：whisper 在 whisper/ 子目录（asr.js 约定），其余平铺 BIN。
// engine 入参兼容逻辑名与文件名（'whisper'/'whisper-cli.exe'/'bili-probe.exe'）。
function engineDestRel(engine) {
  const k = String(engine || '').replace(/\.exe$/, '');
  if (k === 'whisper' || k === 'whisper-cli') return path.join('whisper', IS_MAC ? 'whisper-cli' : 'whisper-cli.exe');
  return binName(k);
}
function engineDestPath(engine, dir) { return path.join(dir || BIN || '', engineDestRel(engine)); }
// 更新安装记录（P2 第五批①）：whisper 无 --version 自报、bili-probe win
// 清单版本与自报版本口径不同，本地身份靠「清单哈希同一性 + 本记录」判定。
// engines_boot.updateManifestEngine 装成功后写 BIN/.engine-versions.json。
function readEngineVersions(dir) {
  try { const j = JSON.parse(fs.readFileSync(path.join(dir || BIN || '', '.engine-versions.json'), 'utf8')); return (j && typeof j === 'object') ? j : {}; }
  catch (e) { return {}; }
}
function probeEngine(engine, timeoutMs = 20000) {
  return new Promise(resolve => {
    if (!BIN) return resolve({ version: null, error: '未 configure' });
    const rel = engineDestRel(engine);
    const exe = fs.existsSync(path.join(BIN, rel)) ? path.join(BIN, rel)
      : (FALLBACK_BIN && fs.existsSync(path.join(FALLBACK_BIN, rel)) ? path.join(FALLBACK_BIN, rel) : path.join(BIN, rel));
    if (!fs.existsSync(exe)) return resolve({ version: null, error: '文件不存在' });
    // ffmpeg 只认单横线选项（--version 会 Unrecognized option 报错退出 1）；
    // whisper-cli 无 --version，--help exit 0 即活（版本靠安装记录/哈希同一性）
    // yt-dlp/gallery-dl 探活也隔离用户默认配置（坏配置/cookies 不污染探活）
    const probeArgs = /ffmpeg/i.test(engine) ? ['-version'] : /whisper/i.test(engine) ? ['--help']
      : /gallery-dl/i.test(engine) ? ['--config-ignore', '--version']
      : /yt-dlp/i.test(engine) ? ['--ignore-config', '--version'] : ['--version'];
    let child;
    try { child = spawn(exe, probeArgs, { windowsHide: true }); }
    catch (e) { return resolve({ version: null, error: 'spawn 异常 ' + (e.code || e.message || e) }); }
    let out = '', errOut = '', done = false;
    const timer = setTimeout(() => { if (!done) { done = true; try { child.kill('SIGKILL'); } catch (e) {} resolve({ version: null, error: '探测超时' }); } }, timeoutMs);
    // 夜审计⑧：排空但限长——坏引擎狂刷输出不得把主进程内存撑爆
    child.stdout.on('data', d => { if (out.length < 65536) out += d; });
    child.stderr.on('data', d => { if (errOut.length < 65536) errOut += d; });
    child.on('error', e => { if (!done) { done = true; clearTimeout(timer); resolve({ version: null, error: (e.code || '') + ' ' + (e.message || e).slice(0, 80) }); } });
    child.on('close', code => {
      if (done) return;
      done = true; clearTimeout(timer);
      let v = (out.trim().split('\n')[0] || '').replace(/^v/, '');
      // bili-probe --version 输出 JSON {"code":0,"version":"2026.12.12",...}
      if (/bili-probe/i.test(engine)) {
        try { const j = JSON.parse(out.trim()); if (j && j.version) v = String(j.version); } catch (e) {}
      }
      if (/whisper/i.test(engine)) {
        // --help 活着即 ok；version 不自报（null），调用方不得据此判坏
        if (code === 0) resolve({ version: null, ok: true, error: null });
        else resolve({ version: null, ok: false, error: 'exit ' + code + (errOut ? '：' + errOut.trim().slice(0, 100) : '') });
        return;
      }
      if (code === 0 && v) resolve({ version: v, ok: true, error: null });
      else resolve({ version: null, ok: false, error: 'exit ' + code + (errOut ? '：' + errOut.trim().slice(0, 100) : '') });
    });
  });
}
function localVersion(engine) {
  return probeEngine(engine).then(p => p.version);
}

async function extraEngineEntry(engineKey, base, remotePromise) {
  let remote;
  try { remote = await remotePromise; } catch (e) { return null; }   // 清单不可得不给条目（同 mac ffmpeg 降级语义，boot 兜底仍在）
  if (!remote || !remote.version || !remote.url) return null;
  const records = readEngineVersions(BIN);
  const record = records[base] && records[base].version ? String(records[base].version) : null;
  let local = null, localLabel = null;
  const destIn = dir => engineDestPath(engineKey, dir);
  const installedDir = [BIN, FALLBACK_BIN].find(d => d && fs.existsSync(destIn(d))) || null;
  if (base === 'bili-probe') {
    const pr = await probeEngine(engineKey).catch(() => ({ version: null }));
    localLabel = pr.version || record;
    // win 旧清单无 engineVersion 时 version 是 app 列车版本，与探针
    // 日期版不可比：可比版本置空，靠哈希同一性判 upToDate（过渡期）
    local = (IS_MAC || remote.hasEngineVersion) ? (pr.version || record) : record;
    if (!IS_MAC && !remote.hasEngineVersion && record && cmpVer(record, remote.version) === null) local = null;
  } else if (base === 'whisper') {
    local = record;
    if (!local && !IS_MAC) {
      try {
        const bl = JSON.parse(fs.readFileSync(path.join(BIN, 'whisper', '.installed.json'), 'utf8'));
        if (bl && bl.version && verKey(bl.version)) local = String(bl.version);
      } catch (e) {}
    }
    localLabel = local || (installedDir ? '已安装' : null);
  } else if (base === 'ffmpeg') {
    const pr = await probeEngine(engineKey).catch(() => ({ version: null }));
    local = pr.version ? normFfVer(pr.version) : record;
    localLabel = local;
  }
  // 哈希同一性
  let identical = null;
  try {
    if (remote.files && remote.files.length) {
      const dir = base === 'whisper' ? (installedDir ? path.join(installedDir, 'whisper') : null) : installedDir;
      identical = !!dir;
      if (dir) {
        for (const f of remote.files) {
          const fp = path.join(dir, f.asset);
          if (!fs.existsSync(fp) || (await sha256File(fp)) !== f.sha256) { identical = false; break; }
        }
      }
    } else if (base === 'ffmpeg' && !IS_MAC) {
      identical = remote.exeSha256 && installedDir
        ? (await sha256File(destIn(installedDir))) === remote.exeSha256 : null;
    } else if (remote.sha256) {
      identical = installedDir ? (await sha256File(destIn(installedDir))) === remote.sha256 : false;
    }
  } catch (e) { identical = null; }
  const upToDate = identical === true;
  let needUpdate;
  if (upToDate) needUpdate = false;
  else if (!installedDir) needUpdate = true;
  else if (local) {
    const c = cmpVer(remote.version, local);
    needUpdate = c === null ? true : c >= 0;   // 同版不同构建也同步；更旧只作回退选项
  } else needUpdate = true;
  return {
    engine: engineKey, local: local || null, localLabel: localLabel || local || null,
    remote: remote.version, url: remote.url, needUpdate, upToDate,
    stable: { version: remote.version, url: remote.url, sha256: remote.sha256 || '',
      exeSha256: remote.exeSha256 || '', zip: !!remote.zip, files: remote.files || null,
      hasEngineVersion: !!remote.hasEngineVersion,
      notes: remote.notes || '', page: remote.page || '' },
    dev: null,
  };
}

// 检查全部引擎：每引擎给 稳定 stable + 开发 dev 两个可选通道
// 兼容字段（remote/url/needUpdate）保留 = 稳定通道语义，自动更新等旧消费方继续用
// 上游 API 全断 → 稳定版信息回落 Pages 固化元数据（engine-stable.json，jsdelivr 镜像兜底）
async function checkAll() {
  const [yLocal, gLocal, yRemote, gRemote, yNightly, devMeta, stableMeta] = await Promise.all([
    localVersion('yt-dlp'), localVersion('gallery-dl'),   // binName 平台化：win=gallery-dl.exe / mac=gallery-dl
    latestYtDlp().catch(() => null),
    IS_MAC ? latestGalleryDlMac().catch(() => null) : latestGalleryDl().catch(() => null),
    latestYtDlpNightly().catch(() => null), getDevMeta(), getStableMeta()
  ]);
  // mac 稳定清单兜底：engine-stable.json 存的是 win 资产直链——mac 上同 tag 换官方 mac 资产名
  // （yt-dlp_macos），哈希置空走官方 SUMS 实时校验；URL 形态不符则不给 mac 出条目（防装上 Windows PE）
  const yUse = (() => {
    if (yRemote) return yRemote;
    const s = stableMeta['yt-dlp.exe'];
    if (!s) return null;
    if (IS_MAC) {
      const url = (s.url && s.url.endsWith('/yt-dlp.exe')) ? s.url.slice(0, -'/yt-dlp.exe'.length) + '/yt-dlp_macos' : null;
      return url && validateEngineUrl('yt-dlp', url, 'stable') ? { ...s, url, sha256: '' } : null;
    }
    return validateEngineUrl('yt-dlp.exe', s.url, 'stable') ? s : null;
  })();
  // 2026-12-15 真机修复：yt-dlp 同 gallery-dl 的 2026-12-06 继承口径——实时条目
  // （latestYtDlp）不带 sha256，稳定清单同版时继承清单哈希作 pin 锚；否则
  // SUMS 直连一失败（镜像能下、二进制下完）就无锚拒装。mac 清单哈希对应
  // .exe 资产不可复用，不继承（走官方 SUMS 的 yt-dlp_macos 行）。
  if (!IS_MAC && yRemote && yUse === yRemote && stableMeta['yt-dlp.exe'] && stableMeta['yt-dlp.exe'].sha256
      && String(yRemote.version).replace(/^v/, '') === String(stableMeta['yt-dlp.exe'].version).replace(/^v/, '')) {
    yUse.sha256 = stableMeta['yt-dlp.exe'].sha256;
  }
  // 2026-12-09 Mac 实锤：win 的稳定清单条目（codeberg .exe 直链）绝不能落到 mac——
  // v0.3.11 期间 latest manifest 404 → gUse 落到 stableMeta['gallery-dl.exe'] → mac 白名单拒 → 「更新失败」
  let gUse = gRemote || (!IS_MAC && stableMeta['gallery-dl.exe'] ? stableMeta['gallery-dl.exe'] : null);
  if (gUse && gUse !== gRemote && !validateEngineUrl(IS_MAC ? 'gallery-dl' : 'gallery-dl.exe', gUse.url, 'stable')) gUse = null;   // 1.2 清单 URL 不在 allowlist 直接丢弃
  // 2026-12-06 供应链补链：上游实时版本与固化清单版本一致时继承清单 sha256——
  // 否则实时条目无哈希 → updateEngine fail-closed 拒装（v1.32.20 实锤：清单还 pin 在 1.32.17 期间，
  // codeberg 实时 API 返回 1.32.20 优先于清单，手动更新全部被「清单缺 sha256」拒绝）
  if (gRemote && gUse === gRemote && stableMeta['gallery-dl.exe'] && stableMeta['gallery-dl.exe'].sha256
      && String(gRemote.version).replace(/^v/, '') === String(stableMeta['gallery-dl.exe'].version).replace(/^v/, '')) {
    gUse.sha256 = stableMeta['gallery-dl.exe'].sha256;
    if (!gUse.notes) gUse.notes = stableMeta['gallery-dl.exe'].notes || '';
    if (!gUse.page) gUse.page = stableMeta['gallery-dl.exe'].page || '';
  }
  // 2026-12-06 主人反馈「依旧不能更新」：稳定清单滞后且实时条目仍无可信哈希时，
  // 回落到我们自发布的开发清单条目（engine-dev.json，带实测 sha256 的 Codeberg master 构建）——
  // 宁可更新到验证过的 dev 构建，也不让稳定通道自动更新永远失败；注意 gUse 重指向后 needUpdate 按新版本算
  // 3.3 stable-only：稳定通道无可信哈希时如实不可更新，绝不静默换 dev 构建；
  // dev 仅手动选择（checkAll 的 dev 字段）并在 UI 标注。
  const out = [];
  if (yUse) out.push({
    engine: IS_MAC ? 'yt-dlp' : 'yt-dlp.exe', local: yLocal,
    remote: yUse.version, url: yUse.url,
    needUpdate: isNewer(yUse.version, yLocal),
    // sha256 语义：win 继承清单（那是 yt-dlp.exe 的哈希）；mac 清单哈希对应 .exe 资产不可复用，
    // 置空走 updateEngine 的官方 SUMS 实时校验（yt-dlp_macos 行），拉不到 SUMS 时 fail-closed 拒装
    stable: { version: yUse.version, url: yUse.url, sha256: IS_MAC ? '' : (yUse.sha256 || ''), notes: yUse.notes || '', page: yUse.page || (yRemote ? yRemote.page : '') || '' },
    dev: yNightly ? { version: yNightly.version, url: yNightly.url, sha256: '', notes: yNightly.notes || '', page: yNightly.page || '', built: '' } : null
  });
  if (gUse && IS_MAC) out.push({
    engine: 'gallery-dl', local: gLocal,
    remote: gUse.version, url: gUse.url,
    needUpdate: isNewer(gUse.version, gLocal),
    stable: { version: gUse.version, url: gUse.url, sha256: gUse.sha256 || '', notes: gUse.notes || '', page: gUse.page || '' },
    dev: null
  });
  if (gUse && !IS_MAC) out.push({
    engine: 'gallery-dl.exe', local: gLocal,
    remote: gUse.version, url: gUse.url,
    needUpdate: isNewer(gUse.version, gLocal),
    stable: { version: gUse.version, url: gUse.url, sha256: gUse.sha256 || '', notes: gUse.notes || '', page: gUse.page || (gRemote ? gRemote.page : '') || '' },
    dev: (devMeta && devMeta['gallery-dl.exe']) ? { ...devMeta['gallery-dl.exe'], page: 'https://codeberg.org/mikf/gallery-dl/commits/branch/master' } : null
  });
  // mac ffmpeg（2026-12-09 设置页补卡）：此前 ffmpeg 只能 boot 首启自动装，装失败/装坏了
  // 设置页没有入口——用户只能干看「引擎缺失：ffmpeg」。现在给出真实本地版本（探测失败如实
  // 显示未安装）与受信清单更新通道，与 yt-dlp/gallery-dl 同权。
  if (IS_MAC) {
    const fp = await probeEngine('ffmpeg');
    const fLocal = fp.version ? normFfVer(fp.version) : null;
    try {
      const fRemote = await latestFfmpegMac();
      out.push({
        engine: 'ffmpeg', local: fLocal,
        remote: fRemote.version, url: fRemote.url,
        needUpdate: isNewer(fRemote.version, fLocal),
        stable: { version: fRemote.version, url: fRemote.url, sha256: fRemote.sha256 || '', notes: fRemote.notes || '', page: fRemote.page || '' },
        dev: null
      });
    } catch (e) { /* ffmpeg 清单不可得时不给条目（与 gUse 降级语义一致），boot 兜底仍在 */ }
  }
  // P2 第五批①：bili-probe/whisper（双平台）+ Win ffmpeg 纳入更新通道。
  // 本地身份判定：清单哈希同一性优先（装的就是清单这份构建 → upToDate，
  // 不受版本口径差异干扰）；哈希不同再比版本（本地可比版本缺失时如实
  // 提供更新到清单构建）；版本相同但哈希不同（同版重建）也提供同步更新。
  const extras = IS_MAC
    ? await Promise.all([
        extraEngineEntry('bili-probe', 'bili-probe', latestMacEngine('bili-probe')),
        extraEngineEntry('whisper', 'whisper', latestMacEngine('whisper')),
      ])
    : await Promise.all([
        extraEngineEntry('bili-probe.exe', 'bili-probe', latestWinReleaseEngine('bili-probe')),
        extraEngineEntry('whisper-cli.exe', 'whisper', latestWinReleaseEngine('whisper')),
        extraEngineEntry('ffmpeg.exe', 'ffmpeg', latestFfmpegWin()),
      ]);
  for (const e of extras) if (e) out.push(e);
  return out;
}

// 流式 sha256（外部大文件不再整包读进内存）
function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    const s = fs.createReadStream(file);
    s.on('data', d => h.update(d));
    s.on('error', reject);
    s.on('end', () => resolve(h.digest('hex')));
  });
}
// yt-dlp 官方 SHA2-256SUMS 里抽 yt-dlp.exe 行的哈希（无官方哈希的引擎返回 null，调用方降级为仅 allowlist+HTTPS）
function parseEngineSha(sumsText, engine) {
  // 精确文件名匹配（P3）：endsWith 会误吃 old-yt-dlp.exe / yt-dlp.exe.sig
  // 之类行，锚错哈希。SUMS 行格式：<sha256>  [*]<filename>
  for (const line of String(sumsText || '').split(/\r?\n/)) {
    const m = /^([0-9a-fA-F]{64})\s+\*?(.+)$/.exec(line.trim());
    if (m && m[2].trim() === engine) return m[1].toLowerCase();
  }
  return null;
}
// 从 release 下载 URL 推同 tag 的校验和文件 URL（yt-dlp 官方发布 SHA2-256SUMS）。
// 2026-12-07 修复：仓库段从 URL 实际推导——旧版硬编码 yt-dlp/yt-dlp，master/每日构建通道
// （yt-dlp-master-builds 仓库，tag 是日期戳）拼出 stable 仓库不存在的 tag → SUMS 恒 404 →
// fail-closed 拒装，dev 通道引擎更新永远无法成功（用户实测踩中）
// 2026-12-15 真机修复：gallery-dl.exe 同理——Codeberg 官方 release 带 SHA256SUMS
// （engines_boot 首启一直直连拉它锚定），更新通道此前从不拉，只靠 stable 清单
// sha256 继承；上游一发新版（清单滞后）expectSha 即为空，整包下载完才被
// 「无法获得可信校验和」拒装并删暂存（用户反馈：下载完成但不自动安装）。
function sumsUrlFor(engine, url) {
  if (engine === 'gallery-dl.exe') {
    const g = /^https:\/\/codeberg\.org\/(mikf\/gallery-dl)\/releases\/download\/([^/]+)\/gallery-dl\.exe$/.exec(String(url || ''));
    return g ? 'https://codeberg.org/' + g[1] + '/releases/download/' + g[2] + '/SHA256SUMS' : null;
  }
  if (!(engine === 'yt-dlp.exe' || (IS_MAC && engine === 'yt-dlp'))) return null;
  const m = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/download\/([^/]+)\//.exec(String(url || ''));
  return m ? 'https://github.com/' + m[1] + '/releases/download/' + m[2] + '/SHA2-256SUMS' : null;
}

// 随包哈希 pin（2026-12-15 真机「引擎更新还是不行」根因修复）：
// 更新通道此前只有「官方 SUMS 直连」一个锚——无代理/直连被墙时
// SUMS 拉不到、stable 清单 yt-dlp 条目 sha256 又为空，下载还没开始
// 就被 fail-closed 拒掉；首启有 pin 清单兜底、更新没有，两通道
// 口径不一致。现把当前稳定版官方哈希随包 pin（抄自官方 SUMS，
// 2026-12-15 实拉核对），SUMS 直连失败时凭 pin 锚定下载，镜像
// 只供字节、过不了 pin 即拒，安全口径不变。新版发布后 pin 未覆盖
// 的版本仍走 SUMS 直连（有代理/直连通时照常），不冒充锚定。
const ENGINE_SHA_PINS = {
  'yt-dlp.exe': { '2026.12.06': 'ac8abef21e2c2a6a341cff7969b05497aad40390b22beb5ab1bd1cdcf8792df5' },
  'yt-dlp_macos': { '2026.12.06': '4cc85940e10e5d7f8705d1461dba87fda6d9f703fc3ea3de978349c4492c1417' },
  'gallery-dl.exe': {
    '1.32.22': '93b935caee40296ce1d0a0498bd8cd711d9da77502e7c213bef2db6e1a9655b7',
    '1.32.20': 'e14e498e0d95a216b3019b4f899d813ebb322868052f4f0ecfa3a0600deb84b0',
  },
};
function pinnedEngineSha(engine, url, targetVersion) {
  const asset = IS_MAC && engine === 'yt-dlp' ? 'yt-dlp_macos' : engine;
  const table = ENGINE_SHA_PINS[asset];
  if (!table) return null;
  const tag = (String(url || '').match(/\/releases\/download\/([^/]+)\//) || [])[1] || targetVersion || '';
  return table[String(tag).replace(/^v/, '')] || null;
}
// 更新下载多源（同上真机根因二）：gallery-dl 官方源在 Codeberg，
// gh 镜像代理不了 codeberg，旧更新通道只有 Codeberg 直连单源——
// 直连不通即更新失败。真实两源（顺序锁定，与首启 engines_boot.gdlSources
// 同口径）：①Codeberg 官方 ②GitHub 同 tag 副本（自动展开国内镜像竞速）。
// 旧第三源 Keepsake Release 副本已删（流水线不产该资产、恒 404 死源）。
// 同一锚哈希硬闸，两源全过 allowlist。
function engineSourceUrls(engine, url) {
  const u = String(url || '');
  if (engine === 'gallery-dl.exe') {
    const m = /^https:\/\/(?:codeberg\.org|github\.com)\/mikf\/gallery-dl\/releases\/download\/([^/]+)\/gallery-dl\.exe$/.exec(u);
    if (m) {
      return [
        'https://codeberg.org/mikf/gallery-dl/releases/download/' + m[1] + '/gallery-dl.exe',
        'https://github.com/mikf/gallery-dl/releases/download/' + m[1] + '/gallery-dl.exe',
      ].filter(x => validateEngineUrl(engine, x, 'stable'));
    }
  }
  return [u];
}

const sleep = ms => new Promise(r => setTimeout(r, ms));

// 更新单个引擎：下载 temp → 校验（大小+SHA-256 可得时）→ 备份旧版 → 替换。
// onProgress(received, total) 可选：供 UI 画下载进度条。
// 占用处理：Windows 下正被下载任务 spawn 的 exe 是锁住的——旧逻辑让用户「等队列完成后更新」，
// 现在下载随时可点，只让替换这一步等当前引擎进程结束（重试 12 次×10s≈2 分钟，覆盖绝大多数任务时长）；
// 仍失败则留下 .new 并报错，下次点「更新」检测到 30 分钟内暂存的新版会跳过下载直接换。
// expectSha：dev 构建的可选校验（我们自建的 gallery-dl-dev 在 engine-dev.json 里带哈希）；
// 官方发布走官方 SHA2-256SUMS，没有官方哈希的引擎该参数为空 → 降级为仅 allowlist+HTTPS
function updateEngine(engine, url, onProgress, expectSha, opts = {}) {
  // P2 per-engine 互斥：并发更新同一引擎会互踩 .new/.bak（自动更新与手动更新撞车实锤面）
  return withEngineLock(engine, () => updateEngineInner(engine, url, onProgress, expectSha, opts));
}
async function updateEngineInner(engine, url, onProgress, expectSha, opts = {}) {
  const downloadImpl = opts.downloadImpl || download;       // 以下注入点供确定性单测（mock）
  const probeImpl = opts.probeImpl || probeEngine;
  const getTextImpl = opts.getTextImpl || getTextDirect;   // P1③ SUMS 只许直连官方（镜像可自洽投毒）
  const sleepImpl = opts.sleepImpl || sleep;
  if (!validateEngineUrl(engine, url, opts.channel)) throw new Error('update url not allowed');
  // 目标目录必须先建：userData/engines 平时不存在（Windows 引擎装在随包 resources/bin，
  // 只有自更新第一次落 userData）——不建目录 createWriteStream 直接 ENOENT（0.2.5 用户机器实锤，
  // 全新环境第一次引擎自动更新 100% 复现）
  // #10 加固：可写性探针——装到 Program Files / 只读卷时 userData/engines 建不出也不报错，
  // 写文件时才炸且信息含糊 → 这里提前用 W_OK 探一次，给出明确中文报错
  try {
    fs.mkdirSync(BIN, { recursive: true });
    fs.accessSync(BIN, fs.constants.W_OK);
  } catch (e) {
    throw new Error('引擎安装目录不可写（' + BIN + '）：请检查磁盘/权限，或将应用安装到非系统保护目录后再更新');
  }
  const exe = path.join(BIN, engine);
  const tmp = exe + '.new';
  const bak = exe + '.bak';
  const tmpMeta = tmp + '.json';
  // P2 防降级（前置闸）：目标版本已知且低于本地时，未显式强制（allowDowngrade，
  // 渲染层回退确认后才传）一律拒绝且不下载——此前只有自动更新在 main 侧比版本，
  // 手动更新选到滞后清单/稳定通道会静默把 dev/新版降回旧版。
  // 本地版本调用方可传（checkAll 已探过），未传则现探（含随包 fallback）。
  let localVersion = opts.localVersion !== undefined ? opts.localVersion : null;
  if (opts.localVersion === undefined) {
    try { localVersion = (await probeImpl(engine)).version; } catch (e) { localVersion = null; }
  }
  const targetVersion = opts.targetVersion || null;
  const allowDowngrade = opts.allowDowngrade === true;
  if (targetVersion && localVersion && !allowDowngrade) {
    const c = cmpVer(targetVersion, localVersion);
    if (c !== null && c < 0) {
      throw new Error('拒绝降级：本地 ' + localVersion + ' → 目标 ' + targetVersion
        + '（如需回退请在引擎页选带「回退」标注的版本并显式确认）');
    }
  }
  const clearStaged = () => { try { fs.unlinkSync(tmp); } catch (e) {} try { fs.unlinkSync(tmpMeta); } catch (e) {} };
  // 暂存包复用检查移到锚解析前（P1③）：已暂存的新版（上次下载完但
  // 没换成、30 分钟内、sidecar 元数据 url/版本一致且带下载时解析的
  // 可信锚 anchor）先判定——本次 SUMS 拉不到时凭暂存锚+文件哈希复核
  // 直接换装，不因锚通道瞬断把已下好的包晾着/重下。无元数据或锚
  // 格式不合法的存量暂存一律不复用（宁可重下）。
  let staged = false, stagedAnchor = null;
  try {
    const meta = JSON.parse(fs.readFileSync(tmpMeta, 'utf8'));
    const anchor = String((meta && (meta.anchor || meta.expectSha)) || '').toLowerCase();
    staged = fs.existsSync(tmp) && Date.now() - fs.statSync(tmp).mtimeMs < 30 * 60000
      && fs.statSync(tmp).size > 1_000_000
      && meta && meta.url === url
      && String(meta.targetVersion || '') === String(targetVersion || '')
      && /^[0-9a-f]{64}$/.test(anchor)
      && (!expectSha || anchor === String(expectSha).toLowerCase()
          || String(meta.expectSha || '').toLowerCase() === String(expectSha).toLowerCase());
    if (staged) stagedAnchor = anchor;
  } catch (e) { staged = false; stagedAnchor = null; }
  // R1.6 供应链 fail-closed（2026-11-29 收口）+ 2026-12-15 真机修复：可信
  // 校验和锚必须在下载之前解析——旧实现先整包下载、后查锚，无锚时下载
  // 进度到 100% 才拒装并删暂存，用户看到「下载完成但不自动安装」且每次
  // 重试都重下整包。锚来源：①官方 SUMS（yt-dlp SHA2-256SUMS /
  // gallery-dl Codeberg SHA256SUMS，只请求官方 URL、可经代理传输、
  // 镜像 SUMS 不采信 P1③）②pin 清单 expectSha ③暂存包下载时已解析
  // 的锚（仅复用路径）。三路皆无 → 未开始下载即拒绝（已有暂存保留，
  // 锚恢复后重试可直接换装不重下）。
  const sumsUrl = sumsUrlFor(engine, url);
  let expect = null;
  if (sumsUrl) {
    const sumsText = await getTextImpl(sumsUrl).catch(() => null);
    // SUMS 行名按下载资产名（mac 的 yt-dlp 二进制在官方 SUMS 里叫 yt-dlp_macos）
    expect = sumsText ? parseEngineSha(sumsText, IS_MAC && engine === 'yt-dlp' ? 'yt-dlp_macos' : engine) : null;
    if (expect && staged && stagedAnchor !== expect) { staged = false; stagedAnchor = null; }   // 官方锚已变：暂存作废重下
    if (!expect && !expectSha && staged) expect = stagedAnchor;   // SUMS 瞬断：凭暂存锚复核换装
    if (!expect && !expectSha) expect = pinnedEngineSha(engine, url, targetVersion);   // 随包 pin 锚（直连被墙时更新通道与首启同口径兜底）
    if (!expect && !expectSha)
      throw new Error('官方校验和文件（SUMS）拉取失败且无 pin 清单哈希锚定——拒绝安装未校验的引擎更新（防镜像投毒），请稍后重试（未开始下载）');
  } else if (!expectSha) {
    if (staged) expect = stagedAnchor;
    else throw new Error('无法获得可信校验和（该引擎无官方 SUMS 且清单缺 sha256）——拒绝安装未校验的引擎（未开始下载），请反馈修复清单');
  }
  if (!staged) {
    clearStaged();
    const sourceUrls = engineSourceUrls(engine, url);
    try { await downloadImpl(sourceUrls.length > 1 ? sourceUrls : url, tmp, onProgress, { expectSha: expect || expectSha || undefined }); }
    catch (e) {
      // 半截文件必须删：留在盘上会被 30 分钟内的 staged 快路径当成「完整新版」直接换上（损坏引擎）
      clearStaged();
      throw e;
    }
    const size = fs.existsSync(tmp) ? fs.statSync(tmp).size : 0;
    if (size < 1_000_000) { clearStaged(); throw new Error('downloaded file too small: ' + size); }
    try { fs.writeFileSync(tmpMeta, JSON.stringify({ url, expectSha: expectSha || '', anchor: expect || expectSha || '', targetVersion: targetVersion || '', at: Date.now() })); } catch (e) {}
  }
  // 哈希硬闸（锚已在下载前解析，见上）：官方 SUMS 与清单 sha 双检，不互相覆盖；
  // 校验对暂存快路径同样执行（暂存文件可能来自中断的旧下载）
  let hashChecked = false;
  if (expect) {
    const got = await sha256File(tmp);
    if (got !== expect) {
      clearStaged();
      throw new Error('SHA-256 校验失败（期望 ' + expect.slice(0, 12) + '…，实得 ' + got.slice(0, 12) + '…），已丢弃下载');
    }
    hashChecked = true;
  }
  if (expectSha) {   // 清单 sha 与 SUMS 双检，不互相覆盖
    const got = await sha256File(tmp);
    if (got !== String(expectSha).toLowerCase()) {
      clearStaged();
      throw new Error('SHA-256 校验失败（期望 ' + String(expectSha).slice(0, 12) + '…，实得 ' + got.slice(0, 12) + '…），已丢弃下载');
    }
    hashChecked = true;
  }
  if (!hashChecked) {
    clearStaged();
    throw new Error('无法获得可信校验和（该引擎无官方 SUMS 且清单缺 sha256）——拒绝安装未校验的引擎，请反馈修复清单');
  }
  // 替换（含占用重试）：unlink 成功但 rename 失败的窗口里必须回滚旧版——
  // 留空档期会让正在跑的下载任务 ENOENT（引擎文件凭空消失）
  try { fsyncFile(tmp); if (process.platform !== 'win32') fs.chmodSync(tmp, 0o755); } catch (e) {}
  let swapped = false, lastErr = null;
  for (let i = 0; i < 12 && !swapped; i++) {
    try {
      if (fs.existsSync(exe)) fs.copyFileSync(exe, bak);
      if (fs.existsSync(exe)) fs.unlinkSync(exe);
      fs.renameSync(tmp, exe);
      swapped = true;
    } catch (e) {
      lastErr = e;
      try { if (!fs.existsSync(exe) && fs.existsSync(bak)) fs.copyFileSync(bak, exe); } catch (e2) {}
      if (i < 11) await sleepImpl(10000);
    }
  }
  if (!swapped) throw new Error('新版已下载，但引擎文件正被下载任务占用——当前任务完成后重试即可直接替换（无需重新下载）' + (lastErr ? '：' + String(lastErr.message || lastErr).slice(0, 60) : ''));
  // 2026-12-09 Mac 实锤修复：下载落盘默认 0644 不可执行——win 无执行位概念感知不到，
  // mac 上 spawn EACCES → 更新「完成」但本地探测恒 null（显示未安装）
  if (process.platform !== 'win32') {
    try { fs.chmodSync(exe, 0o755); } catch (e) {}
    // Gatekeeper 加固：剥离下载隔离属性 + ad-hoc 重签（PyInstaller 产物无签名，
    // 某些 macOS 配置下隔离属性/无签名会导致 exec 被拒——两项都失败也不阻断，失败原因进探测错误）
    if (IS_MAC) {
      // 夜审计⑧：同 engines_boot.macHarden——超时+排空，挂死不占引擎锁
      await runSpawn('xattr', ['-d', 'com.apple.quarantine', exe], { timeoutMs: 30000 });
      await runSpawn('codesign', ['--force', '-s', '-', exe], { timeoutMs: 60000 });
    }
  }
  try { fs.unlinkSync(tmpMeta); } catch (e) {}   // 暂存已消费，元数据不留残骸
  // P3 装后探测单次假阴性回滚：杀软扫描/PyInstaller 冷启动/系统繁忙时首探
  // 瞬时失败，旧实现一次失败就回滚/删除好新版。探测失败重试 2 次（间隔递增），
  // 三次都无版本才走回滚；探到版本即停（降级判定用最终版本）。
  let probe = await probeImpl(engine);
  for (let attempt = 0; !probe.version && attempt < 2; attempt++) {
    await sleepImpl(attempt === 0 ? 500 : 1500);
    probe = await probeImpl(engine);
  }
  // P2 防降级（装后闸）：目标版本未知/清单谎报时前置闸看不见，装后探测版本
  // 低于本地且未显式强制 → 回滚旧版（无 bak 删新版恢复随包 fallback），
  // 绝不静默留下一个降级引擎。显式强制的回退在结果里 downgraded 显形。
  const downgraded = !!(probe.version && localVersion
    && cmpVer(probe.version, localVersion) !== null && cmpVer(probe.version, localVersion) < 0);
  if (downgraded && !allowDowngrade) {
    const reason = '新版 ' + probe.version + ' 低于本地 ' + localVersion + '，拒绝降级';
    if (fs.existsSync(bak)) {
      try { fs.copyFileSync(bak, exe); if (process.platform !== 'win32') fs.chmodSync(exe, 0o755); } catch (e) {}
      return { engine, newVersion: null, probeError: reason + '（已回滚旧版）', rolledBack: true, downgradeBlocked: true, fromVersion: localVersion, hashChecked, installDir: BIN };
    }
    let removedBad = false;
    try { fs.unlinkSync(exe); removedBad = true; } catch (e) {}
    return { engine, newVersion: null, probeError: reason + '（已移除降级版）', rolledBack: false, removedBad, downgradeBlocked: true, fromVersion: localVersion, hashChecked, installDir: BIN };
  }
  if (!probe.version && fs.existsSync(bak)) {
    // 探测失败但旧版还在：回滚到旧版，别让用户机器上躺一个坏引擎（旧版至少占住文件位）
    try { fs.copyFileSync(bak, exe); if (process.platform !== 'win32') fs.chmodSync(exe, 0o755); } catch (e) {}
    return { engine, newVersion: null, probeError: probe.error, rolledBack: true, hashChecked, installDir: BIN };
  }
  if (!probe.version) {
    // P2 探测失败且无 .bak（首次更新/旧版在随包目录）：删掉坏新 exe，恢复 pick 的
    // 随包 fallback——留着它会以 engines 优先权遮蔽随包好版，引擎链整条断且不自愈
    let removedBad = false;
    try { fs.unlinkSync(exe); removedBad = true; } catch (e) {}
    return { engine, newVersion: null, probeError: probe.error, rolledBack: false, removedBad, hashChecked, installDir: BIN };
  }
  return { engine, newVersion: probe.version, probeError: null, hashChecked, installDir: BIN,
    fromVersion: localVersion || null, downgraded };   // 显式回退显形（UI 据此报「已回退」而非「已更新」）
}

module.exports = { configure, setFetchImpl, setDownloadImpl, checkAll, updateEngine, localVersion, probeEngine, cmpVer, isDevVer, isNewer, getJsonPublic: getJson, downloadPublic: download, sha256File, parseEngineSha, sumsUrlFor, _binName: binName, _allow: ENGINE_ALLOW, _isMac: () => IS_MAC, _archKey: () => ARCH_KEY, _latestGalleryDlMac: latestGalleryDlMac, _latestFfmpegMac: latestFfmpegMac, _latestMacEngine: latestMacEngine, _latestWinReleaseEngine: latestWinReleaseEngine, _latestFfmpegWin: latestFfmpegWin, FFMPEG_WIN_PIN, WIN_WHISPER_FILES, _engineDestRel: engineDestRel, _readEngineVersions: readEngineVersions, _extraEngineEntry: extraEngineEntry, _normFfVer: normFfVer, validateEngineUrl, getTextPublic: getText, _getTextDirect: getTextDirect, _getJsonMirrored: getJsonMirrored, _urlCandidates: urlCandidates, _engineSourceUrls: engineSourceUrls, _pinnedEngineSha: pinnedEngineSha };
