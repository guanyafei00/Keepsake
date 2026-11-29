// 抖音链接解析与详情判用（功能⑦ P1，2026-11-29）
// 机制参考 Captae douyin.rs 的公开行为语义（video_id 判定 / 详情可用性判定），
// 实现为 clean-room 重写：纯函数、零 electron 依赖，可离线单测。
// 图集（/note/）、直播（live.douyin.com）不在此判定范围——直播不归档，图集后续单独定。

const HOST_RE = /^[a-z][a-z0-9+.-]*:\/\/([^/?#]+)/i;

function hostOf(url) {
  const m = HOST_RE.exec(String(url || ''));
  return m ? m[1].toLowerCase().split(':').shift() : null;
}

function under(host, base) {
  return host === base || host.endsWith('.' + base);
}

// 短链（分享文案里的 v.douyin.com/xxxx）：本身不含 id，需跟一跳重定向
function isShortUrl(url) {
  return hostOf(url) === 'v.douyin.com';
}

// 链接里的视频编号：douyin.com/video/<id>、iesdouyin.com/share/video/<id>、
// 任意 douyin 页面 ?modal_id=<id>（精选页/个人主页点开的视频）。
// 短链、直播、非 douyin 域不算；id 须为 ≥6 位纯数字（防路径误吞）
function videoId(url) {
  const h = hostOf(url);
  if (!h) return null;
  const isDy = under(h, 'douyin.com') || under(h, 'iesdouyin.com');
  if (!isDy || h === 'live.douyin.com' || h === 'v.douyin.com') return null;
  const digits = (s) => (s && s.length >= 6 && /^\d+$/.test(s)) ? s : null;
  // 取 pathname（去掉 query/hash），按 / 分段（容许多余斜杠）
  let path = String(url).replace(HOST_RE, '');
  path = path.split('?')[0].split('#')[0];
  let segs = path.split('/').filter(Boolean);
  let id = null;
  if (segs[0] === 'share') segs = segs.slice(1);   // iesdouyin.com/share/video/<id>
  if (segs[0] === 'video' && segs[1]) id = digits(segs[1]);
  if (!id) {
    const q = String(url).split('?')[1];
    if (q) {
      for (const kv of q.split('&')) {
        const [k, v] = kv.split('=');
        if (k === 'modal_id' && v) { id = digits(decodeURIComponent(v)); if (id) break; }
      }
    }
  }
  return id;
}

// 从隐形页接住的一份详情 JSON 判断可不可用：
//   1) aweme_detail 是对象 → 正常详情
//   2) status_code===0 且 aweme_detail 为 null 且有 filter_detail → 明说了「作品没了」
//   被风控拦的（Argus 签名失效返回空壳）、截断、非 JSON 一律不可用（上层据此决定重试/止损）
function usableDetail(body) {
  const t = String(body || '').trimStart();
  if (!t.startsWith('{')) return false;
  let v;
  try { v = JSON.parse(t); } catch (e) { return false; }
  if (!v || typeof v !== 'object') return false;
  if (v.aweme_detail && typeof v.aweme_detail === 'object' && !Array.isArray(v.aweme_detail)) return true;
  return v.status_code === 0 && v.aweme_detail === null && v.filter_detail !== undefined;
}

// ---- iesdouyin 分享页静态数据解析（P1 验证用：判断页内是否已带全量清晰度表）----
// 移动 UA 拉 https://www.iesdouyin.com/share/video/<id> 时页内嵌 window._ROUTER_DATA
// （旧版结构；新版回退到 __INITIAL_STATE__ 同构字段）。返回摘要或 null。
function _extractInlineJson(html, marker) {
  const i = html.indexOf(marker);
  if (i < 0) return null;
  const start = html.indexOf('{', i + marker.length);
  if (start < 0) return null;
  // 从 { 起做括号配对找 JSON 结束（容忍字符串里的括号与转义）
  let depth = 0, inStr = false, esc = false;
  for (let j = start; j < html.length; j++) {
    const c = html[j];
    if (esc) { esc = false; continue; }
    if (c === '\\') { esc = true; continue; }
    if (c === '"') { inStr = !inStr; continue; }
    if (inStr) continue;
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) {
        try { return JSON.parse(html.slice(start, j + 1)); } catch (e) { return null; }
      }
    }
  }
  return null;
}

function parseShareState(html) {
  const src = String(html || '');
  if (!src) return null;
  let st = _extractInlineJson(src, 'window._ROUTER_DATA') || _extractInlineJson(src, 'window.__INITIAL_STATE__');
  if (!st) return null;
  // 结构：loaderData → "video_(<id>)/page" → videoInfoRes → item_list[0]；或 aweme_detail 直挂
  let item = null;
  try {
    const ld = st.loaderData || {};
    for (const k of Object.keys(ld)) {
      const page = ld[k] || {};
      const res = page.videoInfoRes || page.video_info_res || null;
      const list = res && (res.item_list || res.itemList);
      if (list && list.length) { item = list[0]; break; }
      if (page.aweme_detail) { item = page.aweme_detail; break; }
    }
    if (!item && st.aweme_detail) item = st.aweme_detail;
  } catch (e) { /* 结构变化按 null 处理 */ }
  if (!item || typeof item !== 'object') return null;

  const video = item.video || {};
  const bitrate = Array.isArray(video.bit_rate) ? video.bit_rate.map(b => ({
    gear: b.gear_name || b.gearName || null,
    bitrate: b.bit_rate || b.bitrate || null,
    size: (b.play_addr && (b.play_addr.data_size || b.play_addr.dataSize)) || null,
    uri: (b.play_addr && (b.play_addr.uri || null)) || null,
  })) : [];
  return {
    id: item.aweme_id || item.awemeId || null,
    desc: (item.desc || item.title || '').slice(0, 120) || null,
    author: (item.author && (item.author.nickname || null)) || null,
    isImagePost: Array.isArray(item.images) && item.images.length > 0,
    hasPlayAddr: !!(video.play_addr && (video.play_addr.uri || (video.play_addr.url_list || video.play_addr.urlList || []).length)),
    qualityCount: bitrate.length,
    qualities: bitrate,
  };
}

module.exports = { hostOf, under, isShortUrl, videoId, usableDetail, parseShareState };
