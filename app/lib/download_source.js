'use strict';
// 下载源选择（2026-12-13 用户规格 12）：引擎下载与软件更新共用。
// auto=直连优先、国内镜像兜底（旧行为）；direct=只直连；mirror=国内镜像优先、直连兜底。
// 安全口径不变：镜像只供二进制字节与 pin 锚定清单；上游 SUMS/元数据仍只直连
// （调用方 getTextDirect 不经本模块），镜像改二进制过不了锚定哈希即被拒。
const MODES = ['auto', 'direct', 'mirror'];
let _mode = 'auto';
function normalize(mode) { return MODES.includes(mode) ? mode : 'auto'; }
function setMode(mode) { _mode = normalize(mode); return _mode; }
function getMode() { return _mode; }
// prefixes: ['', 'https://ghproxy…/', …]（空串=直连）。按 mode 排序/过滤，返回新数组。
function orderPrefixes(prefixes, mode) {
  const list = [...prefixes];
  const m = normalize(mode || _mode);
  if (m === 'direct') return list.filter(p => !p).length ? list.filter(p => !p) : [''];
  if (m === 'mirror') return [...list.filter(p => p), ...list.filter(p => !p)];
  return list;   // auto：保持调用方原序（直连第一）
}
// url + 镜像前缀表 → 候选 URL 列表（仅 github.com 展开 gh 镜像；
// codeberg 等非 GitHub 源 gh 镜像必然 403/404，只直连，避免掩盖真实错误）
function candidates(url, prefixes, mode) {
  const u = String(url || '');
  if (!/^https:\/\/github\.com\//.test(u)) return [u];
  return orderPrefixes(prefixes, mode).map(p => p + u);
}
module.exports = { MODES, normalize, setMode, getMode, orderPrefixes, candidates };
