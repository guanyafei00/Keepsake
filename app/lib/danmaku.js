// B站弹幕转 ASS（2026-12-14 大项目批次⑦，借鉴 bili-sync §七/§十#5）。
// 路线选择：yt-dlp --write-comments 拉的是评论区、不是弹幕，B站提取器不产弹幕；
// 故直连弹幕接口：view/pagelist 取 cid → x/v1/dm/list.so 拉弹幕 XML → ASS 布局。
// 选 XML 而非 protobuf 分段接口：零依赖可解析、纯函数可单测；代价是单次返回
// 有条数上限（maxlimit，热门视频只拿到一部分，ASS 头注释里如实标注条数）。
// 沙箱实测（2026-12-14）：list.so 直连 200 返回 XML；view 接口在沙箱出口 IP
// 被回错误页——用户本机国内 IP + 登录 cookie 的实际可达性待真机验证，
// 拉取失败一律静默跳过、绝不影响下载本体。
// 默认开（设置 biliDanmaku）：弹幕是删帖后不可补采的数据层，事后补不回来；
// 每视频仅多 2 个只读请求，产物是可选字幕轨。不想要可在设置关。
const https = require('https');
const zlib = require('zlib');
const fs = require('fs');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';

// ---- 纯函数：身份解析 ----
function bvidOf(s) {
  const m = /(BV[0-9A-Za-z]{10})(?![0-9A-Za-z])/.exec(String(s || ''));   // 后接 _p2 分P尾缀也要认
  return m ? m[1] : null;
}
// 分P序号：文件名 [BV.._p2] / 标题 p2 尾缀不认（防误判），只认 _pN 与 URL ?p=N
function pageOf(s) {
  const str = String(s || '');
  // P3 pageOf 误认收紧：_pN 只认 [BV.._pN] 括号内或文件名尾部（_pN[.ext] 结尾），
  // 标题中间的 _p2_讲解 / 路径段不再误判分P；?p= 只认 bilibili 域 URL。
  let m = /\[BV[0-9A-Za-z]{10}_p(\d{1,3})\]/i.exec(str);
  if (m) return Math.max(1, parseInt(m[1], 10));
  m = /_p(\d{1,3})(?:\.[^./\\]+)?\s*$/.exec(str.trim());
  if (m && !str.includes('://')) return Math.max(1, parseInt(m[1], 10));
  if (/^https?:\/\/(?:[\w-]+\.)*bilibili\.com\//i.test(str.trim())) {
    m = /[?&]p=(\d{1,3})\b/.exec(str);
    if (m) return Math.max(1, parseInt(m[1], 10));
  }
  return null;
}
function assPathFor(videoPath) {
  return String(videoPath || '').replace(/\.[^./\\]+$/, '') + '.zh-CN.default.ass';
}

// Netscape cookies.txt → 只取 bilibili 域的 Cookie 头（同 yt-dlp 带登录态口径，
// 只发给 api.bilibili.com 本域）。纯函数，坏行跳过。
function biliCookieHeader(text) {
  const byName = new Map();   // P3 cookie 重复：同名多行（多域/过期残留）只留最后一行，不拼重复 Cookie 头
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line || (line.startsWith('#') && !line.startsWith('#HttpOnly_'))) continue;
    const f = line.replace(/^#HttpOnly_/, '').split('\t');
    if (f.length < 7) continue;
    const domain = f[0].replace(/^\./, '').toLowerCase();
    if (domain !== 'bilibili.com' && !domain.endsWith('.bilibili.com')) continue;
    if (f[5] && f[6] != null) byName.set(f[5], f[5] + '=' + f[6]);
  }
  const pairs = [...byName.values()];
  return pairs.length ? pairs.join('; ') : null;
}

// ---- 纯函数：弹幕 XML 解析 ----
// <d p="出现秒,模式,字号,颜色十进制,发送时间戳,池,用户哈希,弹幕id">文本</d>
// 模式：1/2/3 滚动，4 底部，5 顶部，6 反向滚动，7 高级定位，8 代码（后两者跳过）
function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'")
    .replace(/&#x([0-9a-fA-F]+);/g, (m, n) => {
      const c = parseInt(n, 16);
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : '';
    }).replace(/&#(\d+);/g, (m, n) => {
      const c = parseInt(n, 10);
      return c > 0 && c < 0x110000 ? String.fromCodePoint(c) : '';
    }).replace(/&amp;/g, '&');
}
function parseDanmakuXml(xml) {
  const out = [];
  const re = /<d\s+p="([^"]*)"[^>]*>([\s\S]*?)<\/d>/g;
  let m;
  const src = String(xml || '');
  while ((m = re.exec(src))) {
    const f = m[1].split(',');
    const time = parseFloat(f[0]);
    const mode = parseInt(f[1], 10);
    const size = parseInt(f[2], 10) || 25;
    const color = parseInt(f[3], 10);
    const text = decodeXmlEntities(m[2]).replace(/[\u0000-\u001f\u007f]/g, '').trim();
    if (!Number.isFinite(time) || time < 0 || !text) continue;
    if (![1, 2, 3, 4, 5, 6].includes(mode)) continue;   // 高级/代码弹幕不转，避免布局灾难
    out.push({ time, mode, size, color: Number.isFinite(color) ? color : 0xffffff, text });
  }
  out.sort((a, b) => a.time - b.time);
  return out;
}

// ---- 纯函数：ASS 布局（参数默认参考 danmu2ass/bili-sync §七）----
const ASS_DEFAULTS = {
  width: 1920, height: 1080,
  fontName: 'Microsoft YaHei', fontSize: 36,
  scrollDuration: 12,     // 滚动弹幕横穿屏幕秒数
  stillDuration: 5,       // 顶部/底部停留秒数
  scrollArea: 0.5,        // 滚动区占屏高比例
  opacity: 0.8,
  outline: 1,
};
function assTime(sec) {
  const s = Math.max(0, sec);
  const h = Math.floor(s / 3600), m = Math.floor((s % 3600) / 60);
  const ss = Math.floor(s % 60), cc = Math.floor((s - Math.floor(s)) * 100);
  const p2 = n => String(n).padStart(2, '0');
  return `${h}:${p2(m)}:${p2(ss)}.${p2(cc)}`;
}
// 文本宽度估算：CJK/全角 ≈ 字号，半角 ≈ 0.55 字号（轨道防重叠只需量级正确）
function textWidth(text, fontSize) {
  let w = 0;
  for (const ch of String(text || '')) {
    w += ch.codePointAt(0) > 0x2e7f ? fontSize : fontSize * 0.55;
  }
  return w;
}
function assEscape(text) {
  return String(text || '').replace(/\\/g, '＼').replace(/\{/g, '｛').replace(/\}/g, '｝')
    .replace(/\r?\n/g, '\\N');
}
function colorTag(color) {
  // P3 黑字变白：color=0 是纯黑弹幕，旧 !color 把它当无色→默认白。只对
  // 缺失/非法/纯白省略标签，0 必须显式写 \c&H000000&。
  if (color == null || !Number.isFinite(color) || color === 0xffffff) return '';
  const r = (color >> 16) & 0xff, g = (color >> 8) & 0xff, b = color & 0xff;
  const h = n => n.toString(16).padStart(2, '0').toUpperCase();
  return `\\c&H${h(b)}${h(g)}${h(r)}&`;   // ASS 颜色序 BGR
}

// 轨道分配：滚动轨道在上一条尾巴完全进入屏幕后可复用
// （freeAt = 上一条开始 + 时长 × 其宽/(屏宽+其宽)）；无空轨则丢弃该条并计数，
// 宁可少显示也不重叠成糊。顶部/底部各自轨道池，停留时长内占用。
function buildAss(comments, opts = {}) {
  const o = { ...ASS_DEFAULTS, ...opts };
  const lineH = Math.round(o.fontSize * 1.25);
  const scrollRows = Math.max(1, Math.floor(o.height * o.scrollArea / lineH));
  const stillRows = Math.max(1, Math.floor(o.height * 0.25 / lineH));
  const scrollLast = new Array(scrollRows).fill(null);   // 每轨上一条 {time,width,reverse}（追尾判定需宽度）
  const topFree = new Array(stillRows).fill(0);
  const bottomFree = new Array(stillRows).fill(0);
  const events = [];
  let dropped = 0;
  const list = [...(Array.isArray(comments) ? comments : [])]
    .filter(c => c && Number.isFinite(c.time) && c.text)
    .sort((a, b) => a.time - b.time);
  for (const c of list) {
    const w = textWidth(c.text, o.fontSize);
    const ct = colorTag(c.color);
    if (c.mode === 4 || c.mode === 5) {
      const pool = c.mode === 5 ? topFree : bottomFree;
      const row = pool.findIndex(t => t <= c.time);
      if (row < 0) { dropped++; continue; }
      pool[row] = c.time + o.stillDuration;
      const y = c.mode === 5 ? row * lineH : o.height - row * lineH;
      const an = c.mode === 5 ? 8 : 2;
      events.push(`Dialogue: 0,${assTime(c.time)},${assTime(c.time + o.stillDuration)},Danmaku,,0,0,0,,{\\an${an}\\pos(${Math.round(o.width / 2)},${y})${ct}}${assEscape(c.text)}`);
    } else {
      // P3 轨道追尾：同 duration 下长弹幕速度更快（v=(屏宽+宽)/时长），只等
      // 前条尾巴入屏不够——后条会在屏内追上前条。入轨条件取两端最严：
      // t >= 前条开始 + 时长*max(前宽/(屏宽+前宽), 后宽/(屏宽+后宽))
      // （前项=尾巴入屏，后项=前条离屏时后条头不越过其尾巴）。反向与正向
      // 不同轨池语义下同轨反向相向而行必撞：方向不同视为占用至前条结束。
      const reverse0 = c.mode === 6;
      const row = scrollLast.findIndex(prev => {
        if (!prev) return true;
        if (!!prev.reverse !== reverse0) return c.time >= prev.time + o.scrollDuration;
        const need = prev.time + o.scrollDuration * Math.max(prev.width / (o.width + prev.width), w / (o.width + w));
        return c.time >= need;
      });
      if (row < 0) { dropped++; continue; }
      scrollLast[row] = { time: c.time, width: w, reverse: reverse0 };
      const y = row * lineH;
      const reverse = c.mode === 6;
      const x1 = reverse ? -Math.round(w) : o.width;
      const x2 = reverse ? o.width : -Math.round(w);
      events.push(`Dialogue: 0,${assTime(c.time)},${assTime(c.time + o.scrollDuration)},Danmaku,,0,0,0,,{\\an7\\move(${x1},${y},${x2},${y})${ct}}${assEscape(c.text)}`);
    }
  }
  const alpha = Math.round((1 - o.opacity) * 255).toString(16).padStart(2, '0').toUpperCase();
  const head = [
    '[Script Info]',
    '; Keepsake 弹幕转 ASS（B站弹幕 XML 接口，条数受接口上限约束）',
    `; comments: ${events.length}, dropped(no free track): ${dropped}`,
    'ScriptType: v4.00+',
    `PlayResX: ${o.width}`,
    `PlayResY: ${o.height}`,
    'WrapStyle: 2',
    'ScaledBorderAndShadow: yes',
    '',
    '[V4+ Styles]',
    'Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding',
    `Style: Danmaku,${o.fontName},${o.fontSize},&H${alpha}FFFFFF,&H${alpha}FFFFFF,&H${alpha}000000,&H${alpha}000000,0,0,0,0,100,100,0,0,1,${o.outline},0,7,0,0,0,1`,
    '',
    '[Events]',
    'Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text',
  ];
  return { ass: head.concat(events).join('\n') + '\n', count: events.length, dropped };
}

// ---- 网络拉取（失败返回 {ass:null, reason}，绝不抛给下载流程）----
function httpGet(url, cookieHeader, timeoutMs = 15000, maxBytes = 32 * 1024 * 1024) {
  return new Promise(resolve0 => {
    // P2 danmaku 无总超时：https timeout 只是 socket 空闲超时，慢滴响应可
    // 无限拖住整条拉取链。绝对计时器兜底，resolve 只生效一次。
    let settled = false;
    const resolve = v => { if (!settled) { settled = true; clearTimeout(absTimer); resolve0(v); } };
    const absTimer = setTimeout(() => { try { req && req.destroy(); } catch (e) {} resolve(null); }, Math.max(1, timeoutMs));
    const headers = { 'User-Agent': UA, Referer: 'https://www.bilibili.com/', 'Accept-Encoding': 'gzip' };
    if (cookieHeader) headers.Cookie = cookieHeader;
    let req;
    try { req = https.get(url, { headers, timeout: timeoutMs }, res => {
      const chunks = []; let total = 0;
      const stream = res.headers['content-encoding'] === 'gzip' ? res.pipe(zlib.createGunzip()) : res;
      stream.on('data', d => { total += d.length; if (total > maxBytes) { req.destroy(); resolve(null); return; } chunks.push(d); });
      stream.on('end', () => resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf-8') }));
      stream.on('error', () => resolve(null));
    }); } catch (e) { resolve(null); return; }
    req.on('timeout', () => { req.destroy(); resolve(null); });
    req.on('error', () => resolve(null));
  });
}

// cid 获取：view 接口优先（带分P pages），pagelist 兜底。纯解析部分单测覆盖。
function cidFromView(json, page) {
  try {
    const d = (typeof json === 'string' ? JSON.parse(json) : json);
    const pages = d && d.data && Array.isArray(d.data.pages) ? d.data.pages : null;
    if (pages && pages.length) {
      // P3 cid 下标错配：pages 带 page 字段时按 page 值找，不按数组下标
      // （接口排序/缺页时下标≠分P号，拿错 cid 拉到别P弹幕）；有 page 字段
      // 却找不到该P = 无此分P，返回 null 不钳制冒认。无 page 字段才下标钳制。
      const want = Math.max(1, page || 1);
      if (pages.some(x => x && Number(x.page) > 0)) {
        const hit = pages.find(x => x && Number(x.page) === want);
        return hit && hit.cid ? hit.cid : null;
      }
      const p = pages[Math.min(want, pages.length) - 1];
      if (p && p.cid) return p.cid;
    }
    if (d && d.data && d.data.cid) return d.data.cid;
  } catch (e) {}
  return null;
}
function cidFromPagelist(json, page) {
  try {
    const d = (typeof json === 'string' ? JSON.parse(json) : json);
    const arr = d && Array.isArray(d.data) ? d.data : null;
    if (arr && arr.length) {
      const want = Math.max(1, page || 1);
      if (arr.some(x => x && Number(x.page) > 0)) {
        const hit = arr.find(x => x && Number(x.page) === want);
        return hit && hit.cid ? hit.cid : null;
      }
      const p = arr[Math.min(want, arr.length) - 1];
      if (p && p.cid) return p.cid;
    }
  } catch (e) {}
  return null;
}

async function fetchDanmakuAss({ bvid, page = 1, cookiePath = null, cookieHeader = null, totalTimeoutMs = 45000 } = {}) {
  if (!bvid) return { ass: null, reason: 'no bvid' };
  // P2 总超时预算：view/pagelist/list.so 三段共享 deadline，任一段慢滴
  // 不得把整条链拖到 3×单段超时之外；剩余预算不足直接放弃（静默跳过）。
  const deadline = Date.now() + Math.max(1000, totalTimeoutMs);
  const budget = () => Math.min(15000, deadline - Date.now());
  let cookie = cookieHeader;
  if (!cookie && cookiePath) {
    try { cookie = biliCookieHeader(fs.readFileSync(cookiePath, 'utf-8')); } catch (e) { cookie = null; }
  }
  let cid = null;
  if (budget() <= 0) return { ass: null, reason: '弹幕拉取总超时' };
  const view = await httpGet(`https://api.bilibili.com/x/web-interface/view?bvid=${encodeURIComponent(bvid)}`, cookie, budget());
  if (view && view.status === 200) cid = cidFromView(view.body, page);
  if (!cid) {
    if (budget() <= 0) return { ass: null, reason: '弹幕拉取总超时' };
    const pl = await httpGet(`https://api.bilibili.com/x/player/pagelist?bvid=${encodeURIComponent(bvid)}&jsonp=jsonp`, cookie, budget());
    if (pl && pl.status === 200) cid = cidFromPagelist(pl.body, page);
  }
  if (!cid) return { ass: null, reason: 'cid 获取失败（接口不可达/风控，待真机验证）' };
  if (budget() <= 0) return { ass: null, reason: '弹幕拉取总超时' };
  const dm = await httpGet(`https://api.bilibili.com/x/v1/dm/list.so?oid=${encodeURIComponent(cid)}`, cookie, budget());
  if (!dm || dm.status !== 200 || !dm.body.includes('<d ')) {
    return { ass: null, reason: '弹幕接口无数据（可能弹幕已关闭或被限流）' };
  }
  const comments = parseDanmakuXml(dm.body);
  if (!comments.length) return { ass: null, reason: '弹幕为空' };
  const { ass, count, dropped } = buildAss(comments);
  return { ass, count, dropped, cid };
}

module.exports = {
  bvidOf, pageOf, assPathFor, biliCookieHeader,
  parseDanmakuXml, buildAss, assTime, textWidth, ASS_DEFAULTS,
  cidFromView, cidFromPagelist, fetchDanmakuAss, colorTag, httpGet,
};
