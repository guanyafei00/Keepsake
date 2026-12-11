// ===== 功能① D4：URL 归一化（订阅主页去重用，2026-11-30）=====
// 口径刻意保守：只抹掉「肯定等价」的差异——协议（http/https）、www. 前缀、尾斜杠、锚点。
// 查询串原样保留（抖音/小红书的 id 都在 query 里，动了会把两条不同作品误判成同一条）。
// P3 修正：①裸域名（无路径）旧实现 slice(-1) 把末字符当路径（bilibili.com → bilibili.comm）；
// ②全串小写会把大小写敏感的 path/query id（BV 号、短链码）误判同链——只小写 host。
'use strict';

function normalize(u) {
  let s = String(u || '').trim();
  if (!s) return '';
  s = s.replace(/^https?:\/\//i, '').replace(/^\/\//, '');
  s = s.split('#')[0];                              // 去锚点
  // host 段 = 首个 / ? 之前的部分；裸域名无 / 时整串即 host（旧 bug 根源）
  const cutAt = s.search(/[/?]/);
  let host = (cutAt === -1 ? s : s.slice(0, cutAt));
  let rest = cutAt === -1 ? '' : s.slice(cutAt);
  // 带凭据的 URL 剥 userinfo（host 段内最后一个 @ 之前；正常不会有，防御性）
  const at = host.lastIndexOf('@');
  if (at !== -1) host = host.slice(at + 1);
  host = host.toLowerCase().replace(/^www\./, '');
  if (!host) return '';
  if (rest === '' || rest === '/') rest = '/';
  else if (rest.startsWith('/?')) rest = rest.slice(1);        // 根路径带 query：/?a=1 → ?a=1，与裸域名?query 同形
  else rest = rest.replace(/\/+(\?|$)/, '$1');                  // 尾斜杠（query 前的也算）
  return host + rest;
}

/** 两条 URL 是否指向同一个页面（订阅主页去重判定）。 */
function samePage(a, b) {
  const na = normalize(a), nb = normalize(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // 主页形态差异：带 / 与不带 / 已由 normalize 兜住；再兜一层「host 相同 + 一方仅是根路径」
  const hostOf = s => { const i = s.search(/[/?]/); return i === -1 ? s : s.slice(0, i); };
  const ha = hostOf(na), hb = hostOf(nb);
  if (ha !== hb) return false;
  const pa = na.slice(ha.length), pb = nb.slice(hb.length);
  return pa === '/' && pb === '/';
}

module.exports = { normalize, samePage };
