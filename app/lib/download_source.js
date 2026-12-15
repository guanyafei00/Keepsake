'use strict';
// 下载源统一体系（2026-12-15 用户规格）：首启引擎下载、软件内引擎
// 更新、软件自身更新三通道共用同一镜像注册表与健康状态。
// - 多个国内镜像源内置，自动检测可用性（probeMirrors 并行探活），
//   源无效/太慢自动切换：候选按健康排序，下载竞速先过 sha256 者胜，
//   失败源降序 10 分钟、成功源按延迟 EMA 升序。
// - auto=直连优先、镜像兜底；direct=只直连；mirror=镜像优先、直连兜底。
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

// 健康状态：prefix -> { ok, fail, lastOkAt, lastFailAt, latencyMs }
const _health = new Map();
const DEAD_MS = 10 * 60000;
function _entry(prefix) {
  let h = _health.get(prefix);
  if (!h) { h = { ok: 0, fail: 0, lastOkAt: 0, lastFailAt: 0, latencyMs: null }; _health.set(prefix, h); }
  return h;
}
function prefixOf(url) {
  const u = String(url || '');
  return GH_MIRRORS.find(p => u.startsWith(p)) || '';
}
function recordSuccess(prefix, latencyMs) {
  const h = _entry(prefix || '');
  h.ok++; h.lastOkAt = Date.now();
  if (Number.isFinite(latencyMs) && latencyMs >= 0)
    h.latencyMs = h.latencyMs == null ? latencyMs : Math.round(h.latencyMs * 0.6 + latencyMs * 0.4);
}
function recordFailure(prefix) {
  const h = _entry(prefix || '');
  h.fail++; h.lastFailAt = Date.now();
}
function isDead(prefix, now = Date.now()) {
  const h = _health.get(prefix || '');
  return !!(h && h.lastFailAt > h.lastOkAt && now - h.lastFailAt < DEAD_MS);
}
// 健康排序键：死源最后；有延迟记录按 EMA 升序；未知居中（保持注册序）
function _healthKey(prefix, idx, now) {
  const h = _health.get(prefix || '');
  const dead = isDead(prefix, now) ? 1 : 0;
  const lat = h && h.latencyMs != null ? h.latencyMs : 3000;
  return [dead, lat, idx];
}
function sortByHealth(prefixes) {
  const now = Date.now();
  return prefixes.map((p, i) => ({ p, k: _healthKey(p, i, now) }))
    .sort((a, b) => a.k[0] - b.k[0] || a.k[1] - b.k[1] || a.k[2] - b.k[2])
    .map(x => x.p);
}
// prefixes: ['', 'https://ghproxy…/', …]（空串=直连）。按 mode 排序/过滤。
// 镜像段内部按健康排序（死源降序、快源靠前）；直连位置由 mode 决定：
// auto 直连第一（镜像竞速兜底），mirror 镜像在前直连兜底，direct 只直连。
function orderPrefixes(prefixes, mode) {
  const list = [...(prefixes && prefixes.length ? prefixes : ALL_PREFIXES)];
  const m = normalize(mode || _mode);
  if (m === 'direct') return [''];
  const mirrors = sortByHealth(list.filter(p => p));
  if (m === 'mirror') return [...mirrors, ''];
  return ['', ...mirrors];
}
// url + 镜像前缀表 → 候选 URL 列表（仅 github.com 展开 gh 镜像；
// codeberg 等非 GitHub 源 gh 镜像必然 403/404，只直连，避免掩盖真实错误）
function candidates(url, prefixes, mode) {
  const u = String(url || '');
  if (!/^https:\/\/github\.com\//.test(u)) return [u];
  return orderPrefixes(prefixes, mode).map(p => p + u);
}
// 自家 Pages 清单候选：直连 + jsdelivr 国内 CDN 同仓库镜像。
// 清单有签名/pin 锚，镜像只作传输；direct 模式只直连，mirror 模式
// CDN 优先。非 fetchie-rules 的自定义更新源不展开（不猜镜像形态）。
function pagesCandidates(url, mode) {
  const u = String(url || '');
  const m = /^https:\/\/guanyafei00\.github\.io\/fetchie-rules\/(.+)$/.exec(u);
  if (!m) return [u];
  const cdn = 'https://cdn.jsdelivr.net/gh/guanyafei00/fetchie-rules@main/' + m[1];
  const md = normalize(mode || _mode);
  if (md === 'direct') return [u];
  if (md === 'mirror') return [cdn, u];
  return [u, cdn];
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
  const run = (async () => {
    await Promise.all(ALL_PREFIXES.map(async (prefix) => {
      const ctrl = new AbortController();
      const timer = setTimeout(() => ctrl.abort(), timeoutMs);
      const t0 = Date.now();
      try {
        const r = await doFetch(prefix + probeUrl, {
          method: 'GET', redirect: 'manual',
          headers: { Range: 'bytes=0-0', 'User-Agent': 'Mozilla/5.0' },
          signal: ctrl.signal,
        });
        const status = r && r.status;
        try { if (r && r.body && r.body.cancel) await r.body.cancel(); } catch (e) {}
        // 200/206 直达资产；3xx 是镜像/官方重定向到资产，均算源活着。
        // 403/404/5xx = 源无效（如镜像误套或已下线），记失败降序。
        if (status === 200 || status === 206 || (status >= 300 && status < 400))
          recordSuccess(prefix, Date.now() - t0);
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
    sources: ALL_PREFIXES.map(p => {
      const h = _health.get(p);
      return {
        prefix: p,
        name: p ? p.replace(/^https:\/\//, '').replace(/\/$/, '') : '直连官方',
        ok: h ? h.ok : 0, fail: h ? h.fail : 0,
        latencyMs: h ? h.latencyMs : null,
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
  GH_MIRRORS, ALL_PREFIXES, prefixOf, recordSuccess, recordFailure,
  isDead, sortByHealth, pagesCandidates, probeMirrors, mirrorStatus,
  PROBE_URL, _resetHealthForTest,
};
