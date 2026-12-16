// ===== 功能① D4：URL 归一化（订阅主页去重用，2026-11-30）=====
// 口径刻意保守：只抹掉「肯定等价」的差异——协议（http/https）、www. 前缀、尾斜杠、锚点。
// 查询串原样保留（抖音/小红书的 id 都在 query 里，动了会把两条不同作品误判成同一条）。
'use strict';

function normalize(u) {
  let s = String(u || '').trim().toLowerCase();
  if (!s) return '';
  s = s.replace(/^https?:\/\//, '').replace(/^\/\//, '');
  s = s.replace(/^[a-z0-9.-]*?\/\/[^/]*@/, '');   // 带凭据的 URL 先剥掉 userinfo（正常不会有，防御性）
  const cut = s.split('#')[0];                     // 去锚点
  let host = cut.split('/')[0].replace(/^www\./, '');
  let rest = cut.slice(cut.indexOf('/'));
  if (rest === '/' || rest === '') rest = '/';
  rest = rest.replace(/\/+$/, '/') === '/' ? '/' : rest.replace(/\/+$/, '');
  return host + rest;
}

/** 两条 URL 是否指向同一个页面（订阅主页去重判定）。 */
function samePage(a, b) {
  const na = normalize(a), nb = normalize(b);
  if (!na || !nb) return false;
  if (na === nb) return true;
  // 主页形态差异：带 / 与不带 / 已由 normalize 兜住；再兜一层「host 相同 + 一方仅是根路径」
  const ha = na.split('/')[0], hb = nb.split('/')[0];
  if (ha !== hb) return false;
  const pa = na.slice(ha.length), pb = nb.slice(hb.length);
  return (pa === '/' || pb === '/') && (pa === '/' || pb === '/');
}

module.exports = { normalize, samePage };
