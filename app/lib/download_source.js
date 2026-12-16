'use strict';
// 下载源统一体系（2026-12-15 用户规格）：首启引擎下载、软件内引擎
// 更新、软件自身更新三通道共用同一镜像注册表与健康状态。
// - 多个国内镜像源内置，自动检测可用性（probeMirrors 并行探活），
//   源无效/太慢自动切换：候选按健康排序，下载竞速先过 sha256 者胜，
//   失败源降序 10 分钟、成功源按延迟 EMA 升序。
// - auto=直连带偏好参与健康排序：直连健康/未知时靠前，探活死或明显
//   慢于镜像时真正降序到镜像之后（仍作兜底）；direct=只直连；
//   mirror=镜像优先、直连兜底。清单（Pages）例外：auto 直连恒优先，
//   仅直连 dead 时 CDN 才靠前，慢不降序（清单小、直连最新鲜）。
// - 探活延迟与下载耗时分账：latencyMs 只由 probeMirrors 探活写入、
//   排序只用它；下载成功只记 ok/耗时/速率（downloadMs/rateBps），
//   大文件下载耗时不得污染延迟排序（下得久≠源反应慢）。
// 安全口径不变：镜像只供二进制字节与 pin/签名锚定清单；上游
// SUMS/元数据仍只直连官方（调用方 getTextDirect 不经本模块），
// 镜像改二进制过不了锚定哈希即被拒并自动换源。
const MODES = ['auto', 'direct', 'mirror'];
let _mode = 'auto';
function normalize(mode) { return MODES.includes(mode) ? mode : 'auto'; }
function setMode(mode) { _mode = normalize(mode); return _mode; }
function getMode() { return _mode; }

// 国内镜像注册表（唯一真源，三通道共用；2026-12-15 实测：
// gh-proxy.com/ghfast.top/gh.idayer.com 均可达并回二进制，
// ghproxy.net 沙箱出口超时但国内常用，保留靠健康降序自动排后）
const GH_MIRRORS = [
  'https://gh-proxy.com/',
  'https://ghfast.top/',
  'https://gh.idayer.com/',
  'https://ghproxy.net/',
];
const ALL_PREFIXES = ['', ...GH_MIRRORS];   // 空串=直连官方
// 自家 Pages 清单源：直连 + jsdelivr 多域名（同一 gh 仓库镜像的不同
// CDN 入口，单域名被墙/故障时其余域名仍可达）。健康键用各源 base，
// 与 github.com 直连（空串）分开记账，互不连坐。
const PAGES_DIRECT = 'https://guanyafei00.github.io/';
const JSDELIVR_HOSTS = ['cdn.jsdelivr.net', 'fastly.jsdelivr.net', 'gcore.jsdelivr.net', 'testingcf.jsdelivr.net'];
const JSDELIVR_BASES = JSDELIVR_HOSTS.map(h => 'https://' + h + '/');
const PAGES_SOURCES = [PAGES_DIRECT, ...JSDELIVR_BASES];

// 健康状态：prefix -> { ok, fail, lastOkAt, lastFailAt, latencyMs(探活),
// downloadMs/rateBps(下载分账，不参与排序) }
const _health = new Map();
const DEAD_MS = 10 * 60000;
const KNOWN_PREFIXES = new Set(ALL_PREFIXES.concat(PAGES_SOURCES));
function _entry(prefix) {
  let h = _health.get(prefix);
  if (!h) {
    h = { ok: 0, fail: 0, lastOkAt: 0, lastFailAt: 0, latencyMs: null, downloadMs: null, rateBps: null, _seq: 0, _okSeq: 0, _failSeq: 0 };
    _health.set(prefix, h);
  }
  return h;
}
// URL → 健康键：镜像/jsdelivr/Pages 直连/github 直连（空串）可识别；
// 其余源（codeberg/gyan.dev/未知站）返回 null——记账跳过，不把未知
// 源的成败记到直连头上连坐 github 直连排序。
function prefixOf(url) {
  const u = String(url || '');
  return GH_MIRRORS.find(p => u.startsWith(p))
    || JSDELIVR_BASES.find(p => u.startsWith(p))
    || (u.startsWith(PAGES_DIRECT) ? PAGES_DIRECT : null)
    || (/^https:\/\/github\.com\//.test(u) ? '' : null);
}
function _known(prefix) { return typeof prefix === 'string' && KNOWN_PREFIXES.has(prefix); }
// 下载成功记账：只记 ok + 下载耗时/速率 EMA，绝不写 latencyMs。
// info 可为数字（旧调用方的下载耗时 ms）或 { durationMs, bytes }。
function recordSuccess(prefix, info) {
  if (!_known(prefix)) return;
  const h = _entry(prefix);
  h.ok++; h.lastOkAt = Date.now(); h._okSeq = ++h._seq;
  const durationMs = typeof info === 'number' ? info : info && info.durationMs;
  const bytes = info && typeof info === 'object' ? info.bytes : null;
  if (Number.isFinite(durationMs) && durationMs >= 0)
    h.downloadMs = h.downloadMs == null ? Math.round(durationMs)
      : Math.round(h.downloadMs * 0.6 + durationMs * 0.4);
  if (Number.isFinite(bytes) && bytes > 0 && Number.isFinite(durationMs) && durationMs > 0) {
    const bps = Math.round(bytes / (durationMs / 1000));
    h.rateBps = h.rateBps == null ? bps : Math.round(h.rateBps * 0.6 + bps * 0.4);
  }
}
// 探活成功记账：latencyMs 的唯一写入者，排序只认它。
function recordProbeSuccess(prefix, latencyMs) {
  if (!_known(prefix)) return;
  const h = _entry(prefix);
  h.ok++; h.lastOkAt = Date.now(); h._okSeq = ++h._seq;
  if (Number.isFinite(latencyMs) && latencyMs >= 0)
    h.latencyMs = h.latencyMs == null ? Math.round(latencyMs)
      : Math.round(h.latencyMs * 0.6 + latencyMs * 0.4);
}
function recordFailure(prefix) {
  if (!_known(prefix)) return;
  const h = _entry(prefix);
  h.fail++; h.lastFailAt = Date.now(); h._failSeq = ++h._seq;
}
function isDead(prefix, now = Date.now()) {
  if (!_known(prefix)) return false;
  const h = _health.get(prefix);
  return !!(h && h._failSeq > h._okSeq && now - h.lastFailAt < DEAD_MS);   // 序号判先后，同毫秒成败不误判
}
// 健康排序键：死源最后；有延迟记录按 EMA 升序；未知居中（保持注册序）。
// directBias（auto 模式）：直连延迟打折 1200ms 参与比较——直连健康或
// 未知时仍靠前（官方源优先），但探活明显慢于镜像（如直连 4s、镜像
// 0.3s）时镜像真正排到直连前面，不再恒定直连第一干等超时。
const DIRECT_BIAS_MS = 1200;
function _isDirectKey(prefix) { return !prefix || prefix === PAGES_DIRECT; }
function _healthKey(prefix, idx, now, directBias) {
  const h = _health.get(prefix);
  const dead = isDead(prefix, now) ? 1 : 0;
  let lat = h && h.latencyMs != null ? h.latencyMs : 3000;
  if (directBias && _isDirectKey(prefix)) lat = Math.max(0, lat - DIRECT_BIAS_MS);
  return [dead, lat, idx];
}
function sortByHealth(prefixes, opts = {}) {
  const now = Date.now();
  return prefixes.map((p, i) => ({ p, k: _healthKey(p, i, now, !!opts.directBias) }))
    .sort((a, b) => a.k[0] - b.k[0] || a.k[1] - b.k[1] || a.k[2] - b.k[2])
    .map(x => x.p);
}
// prefixes: ['', 'https://ghproxy…/', …]（空串=直连）。按 mode 排序/过滤。
// auto：直连与镜像一起按健康排序（直连带偏好折扣，死/慢真正降序、
// 仍保留作兜底）；mirror 镜像在前直连兜底；direct 只直连。
function orderPrefixes(prefixes, mode) {
  const list = [...new Set(prefixes && prefixes.length ? prefixes : ALL_PREFIXES)];
  const m = normalize(mode || _mode);
  if (m === 'direct') return [''];
  const mirrors = sortByHealth(list.filter(p => p));
  if (m === 'mirror') return [...mirrors, ''];
  return sortByHealth(['', ...list.filter(p => p)], { directBias: true });
}
// url + 镜像前缀表 → 候选 URL 列表（仅 github.com 展开 gh 镜像；
// codeberg 等非 GitHub 源 gh 镜像必然 403/404，只直连，避免掩盖真实错误）
function candidates(url, prefixes, mode) {
  const u = String(url || '');
  if (!/^https:\/\/github\.com\//.test(u)) return [u];
  return orderPrefixes(prefixes, mode).map(p => p + u);
}
// 自家 Pages 清单候选：直连 + jsdelivr 多域名同仓库镜像（auto 直连
// 恒优先、仅 dead 时 CDN 靠前、慢不降序；mirror CDN 在前直连兜底；
// direct 只直连）。清单有签名/pin 锚，镜像只作传输。非
// fetchie-rules 的自定义更新源不展开（不猜镜像形态）。
function pagesCandidates(url, mode) {
  const u = String(url || '');
  const m = /^https:\/\/guanyafei00\.github\.io\/fetchie-rules\/(.+)$/.exec(u);
  if (!m) return [u];
  const md = normalize(mode || _mode);
  if (md === 'direct') return [u];
  const byKey = new Map(PAGES_SOURCES.map(base => [base,
    base === PAGES_DIRECT ? u : base + 'gh/guanyafei00/fetchie-rules@main/' + m[1]]));
  // auto：直连恒优先（清单小、直连最新鲜），仅直连 dead 时 CDN 靠前、
  // 直连沉底兜底；探活慢不降序。CDN 之间仍按探活健康排序。
  const keys = md === 'mirror'
    ? [...sortByHealth(JSDELIVR_BASES), PAGES_DIRECT]
    : isDead(PAGES_DIRECT)
      ? [...sortByHealth(JSDELIVR_BASES), PAGES_DIRECT]
      : [PAGES_DIRECT, ...sortByHealth(JSDELIVR_BASES)];
  return keys.map(k => byKey.get(k));
}

// 可用性检测：并行探直连+全部镜像（Range 1 字节，拿到响应头即算通，
// 立即取消正文不吃流量）。结果写入健康状态，后续候选排序自动用。
// fetchImpl 由主进程注入（吃用户/系统代理）；未注入用全局 fetch。
const PROBE_URL = 'https://github.com/yt-dlp/yt-dlp/releases/latest/download/yt-dlp.exe';
let _lastProbeAt = 0;
let _probeInFlight = null;
async function probeMirrors(fetchImpl, opts = {}) {
  if (_probeInFlight) return _probeInFlight;
  const doFetch = fetchImpl || (typeof fetch === 'function' ? fetch : null);
  if (!doFetch) return mirrorStatus();
  const timeoutMs = opts.timeoutMs || 6000;
  const probeUrl = opts.probeUrl || PROBE_URL;
  // 探活目标：github 直连+gh 镜像（probeUrl）与 Pages 清单源
  // （直连+jsdelivr 多域名，探 update.json 本体）一并写健康注册表，
  // pagesCandidates 与 candidates 共用同一套死/慢降序。
  const targets = [
    ...ALL_PREFIXES.map(prefix => ({ key: prefix, url: prefix + probeUrl })),
    { key: PAGES_DIRECT, url: PAGES_DIRECT + 'fetchie-rules/update.json' },
    ...JSDELIVR_BASES.map(base => ({ key: base, url: base + 'gh/guanyafei00/fetchie-rules@main/update.json' })),
  ];
  const run = (async () => {
    await Promise.all(targets.map(async ({ key: prefix, url: targetUrl }) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      const t0 = Date.now();
      try {
        const r = await doFetch(targetUrl, {
          method: 'GET', redirect: 'manual',
          headers: { Range: 'bytes=0-0', 'User-Agent': 'Mozilla/5.0' },
          signal: ctrl.signal,
        });
        const status = r && r.status;
        try { if (r && r.body && r.body.cancel) await r.body.cancel(); } catch (e) {}
        // 200/206 直达资产；3xx 是镜像/官方重定向到资产，均算源活着。
        // 403/404/5xx = 源无效（如镜像误套或已下线），记失败降序。
        if (status === 200 || status === 206 || (status >= 300 && status < 400))
          recordProbeSuccess(prefix, Date.now() - t0);
        else recordFailure(prefix);
      } catch (e) {
        recordFailure(prefix);
      } finally { clearTimeout(timer); }
    }));
    _lastProbeAt = Date.now();
    return mirrorStatus();
  })();
  _probeInFlight = run;
  try { return await run; } finally { if (_probeInFlight === run) _probeInFlight = null; }
}
// 健康状态快照（设置页展示/日志）：直连+各镜像可用性与延迟
function mirrorStatus() {
  const now = Date.now();
  return {
    mode: _mode,
    lastProbeAt: _lastProbeAt || null,
    sources: [...ALL_PREFIXES, ...PAGES_SOURCES].map(p => {
      const h = _health.get(p);
      return {
        prefix: p,
        name: !p ? '直连官方' : p === PAGES_DIRECT ? 'Pages 直连' : p.replace(/^https:\/\//, '').replace(/\/$/, ''),
        ok: h ? h.ok : 0, fail: h ? h.fail : 0,
        latencyMs: h ? h.latencyMs : null,
        downloadMs: h ? h.downloadMs : null, rateBps: h ? h.rateBps : null,
        dead: isDead(p, now),
        lastOkAt: h && h.lastOkAt ? h.lastOkAt : null,
        lastFailAt: h && h.lastFailAt ? h.lastFailAt : null,
      };
    }),
  };
}
function _resetHealthForTest() { _health.clear(); _lastProbeAt = 0; }
module.exports = {
  MODES, normalize, setMode, getMode, orderPrefixes, candidates,
  GH_MIRRORS, ALL_PREFIXES, PAGES_DIRECT, JSDELIVR_HOSTS, JSDELIVR_BASES, PAGES_SOURCES,
  prefixOf, recordSuccess, recordProbeSuccess, recordFailure,
  isDead, sortByHealth, pagesCandidates, probeMirrors, mirrorStatus,
  PROBE_URL, _resetHealthForTest,
};
