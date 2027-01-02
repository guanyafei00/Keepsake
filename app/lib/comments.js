'use strict';
// V09-08 评论区归档（2027-01-01）：
//   B站：view API 取 aid/UP mid → x/v2/reply/main 分页拉评论（含楼中楼首页、content.pictures 评论图），
//        UP主回复用评论者 mid === owner.mid 判定；图片带 bilibili Referer 下载落盘（防盗链）。
//   YouTube：InnerTube next API（WEB client，无需官方 Key）取评论文本，creator 标记为 UP主；
//        评论图片多为外链，本期不支持下载（归档中留原文链接）。
// 设计约束：
//   - 网络与落盘全部走可注入 io（单测 mock、真窗本地 mock 服务器复用同一模块）；
//   - 失败绝不抛给调用方，返回 {ok:false, reason}；
//   - 页间节流（B站评论接口有风控频率限制），默认 maxPages=5 页；
//   - 归档 Markdown 落媒体同目录 {stem}.comments.md（hasText/全文索引同口径识别），图片落 {dir}/comments-img/{stem}/。

const https = require('https');
const http = require('http');
const zlib = require('zlib');
const fs = require('fs');
const path = require('path');

const UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const BILI_BASE = 'https://api.bilibili.com';
const YT_BASE = 'https://www.youtube.com';

// ---- 来源 ID 解析：yt-dlp 命名口径「标题 [ID].ext」，取最后一个括号组 ----
function parseSourceId(name) {
  const stem = String(name || '').replace(/\.[^.\\/]+$/, '');
  const m = stem.match(/\[([A-Za-z0-9_-]{1,20})\]\s*$/);
  if (!m) return null;
  const id = m[1];
  if (/^BV[0-9A-Za-z]{10}$/.test(id)) return { site: 'bili', id };
  if (/^[A-Za-z0-9_-]{11}$/.test(id)) return { site: 'youtube', id };
  return null;
}

// ---- B站 view 归一化 ----
// B站业务码 → 可行动中文文案（未登录/风控是最常见失败原因）
function biliReason(code, message) {
  const hint = '（在设置页导入 B站 cookie 登录后可改善）';
  if (code === -412) return 'B站风控拦截（-412）：请求被判定异常，稍等几分钟再试' + hint;
  if (code === -352) return 'B站风控校验（-352）：需要登录态，请导入 cookie ' + hint;
  if (code === -101) return 'B站要求登录（-101）' + hint;
  if (code === -404 || code === 62002 || code === 62004) return 'B站接口无数据（' + code + '）：视频可能已删除或评论关闭';
  return 'B站返回 code=' + code + (message ? '：' + message : '') + hint;
}
function normalizeBiliView(json) {
  try {
    const d = typeof json === 'string' ? JSON.parse(json) : json;
    if (!d || Number(d.code) !== 0 || !d.data) return { ok: false, reason: d && Number(d.code) ? biliReason(Number(d.code), d.message) : (d && d.message ? String(d.message) : 'view 接口返回异常') };
    const data = d.data;
    const aid = Number(data.aid) || 0;
    const ownerMid = data.owner && data.owner.mid != null ? String(data.owner.mid) : '';
    if (!aid || !ownerMid) return { ok: false, reason: 'view 接口缺 aid/UP mid' };
    return { ok: true, aid, ownerMid, title: String(data.title || ''), upName: String((data.owner && data.owner.name) || '') };
  } catch (e) { return { ok: false, reason: 'view 响应解析失败: ' + e.message }; }
}

function fmtTime(sec) {
  const d = new Date((Number(sec) || 0) * 1000);
  if (isNaN(d.getTime())) return '';
  const p = n => String(n).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

// ---- 单条 B站评论归一化（根评论与楼中楼共用）----
function normalizeBiliReply(r, ownerMid) {
  if (!r || typeof r !== 'object') return null;
  const mid = r.member && r.member.mid != null ? String(r.member.mid) : (r.mid != null ? String(r.mid) : '');
  const content = r.content && typeof r.content.message === 'string' ? r.content.message : '';
  const pictures = r.content && Array.isArray(r.content.pictures) ? r.content.pictures : [];
  const images = pictures.filter(p => p && p.img_src).map(p => ({ url: String(p.img_src), w: Number(p.width) || 0, h: Number(p.height) || 0 }));
  const subReplies = Array.isArray(r.replies) ? r.replies.map(x => normalizeBiliReply(x, ownerMid)).filter(Boolean) : [];
  return {
    id: String(r.rpid != null ? r.rpid : (r.id != null ? r.id : '')),
    author: String((r.member && r.member.uname) || ''),
    mid, isUp: !!ownerMid && mid === String(ownerMid),
    content, time: fmtTime(r.ctime), likes: Number(r.like) || 0,
    images, replies: subReplies,
  };
}

function normalizeBiliReplyMain(json, ownerMid) {
  try {
    const d = typeof json === 'string' ? JSON.parse(json) : json;
    if (!d || Number(d.code) !== 0) return { ok: false, reason: biliReason(Number(d && d.code), d && d.message) };
    const data = d.data || {};
    const list = Array.isArray(data.replies) ? data.replies : [];
    const comments = list.map(r => normalizeBiliReply(r, ownerMid)).filter(Boolean);
    const cursor = data.cursor || {};
    return { ok: true, comments, next: Number(cursor.next) || 0, isEnd: cursor.is_end === true };
  } catch (e) { return { ok: false, reason: 'reply 响应解析失败: ' + e.message }; }
}

// ---- YouTube InnerTube 归一化（frameworkUpdates.entityBatchUpdate.mutations）----
function normalizeYtNext(json) {
  try {
    const d = typeof json === 'string' ? JSON.parse(json) : json;
    const mutations = d && d.frameworkUpdates && d.frameworkUpdates.entityBatchUpdate && Array.isArray(d.frameworkUpdates.entityBatchUpdate.mutations)
      ? d.frameworkUpdates.entityBatchUpdate.mutations : null;
    if (!mutations) return { ok: false, reason: 'InnerTube 响应缺 mutations（解析口径需跟进）' };
    const comments = [];
    for (const m of mutations) {
      const c = m && m.payload && m.payload.commentEntityPayload;
      if (!c) continue;
      const props = c.properties || {};
      const content = props.content && typeof props.content.content === 'string' ? props.content.content : '';
      if (!content) continue;
      comments.push({
        id: String(c.key || ''),
        author: String((props.author && props.author.displayName) || ''),
        mid: '', isUp: !!(c.author && c.author.isCreator),
        content, time: '', likes: 0, images: [], replies: [],
      });
    }
    return { ok: true, comments };
  } catch (e) { return { ok: false, reason: 'InnerTube 响应解析失败: ' + e.message }; }
}

// ---- 归档 Markdown（图片：已下载写相对链接，未下载写原图 URL）----
// imageNames：与图片引用顺序一一对应的实际落盘文件名数组（下载失败的项为 null）。
// 传入后归档只给成功落盘的图片写相对链接，失败图回退原图 URL —— 避免下载失败时
// 序号错位导致 md 指向不存在或别的评论的图片（V09 自查修复）。不传时兼容旧行为（全成功）。
function buildArchiveMd({ site, title, upName, url, when, comments, imageDir, downloaded, imageNames }) {
  const siteLabel = site === 'bili' ? 'B站' : site === 'youtube' ? 'YouTube' : site;
  let imgSeq = 0, imgN = 0, upN = 0;
  const lines = [];
  lines.push('# 评论归档 · ' + title);
  lines.push('');
  lines.push('- 来源：' + siteLabel + (url ? ' · ' + url : ''));
  lines.push('- UP主：' + (upName || '—'));
  lines.push('- 抓取时间：' + when);
  lines.push('- 图片：' + (downloaded ? '已下载到 comments-img/ 目录' : '未下载（链接在文中）'));
  lines.push('');
  lines.push('---');
  lines.push('');
  const imgLink = (c, img) => {
    const idx = imgSeq++;
    const fname = Array.isArray(imageNames)
      ? imageNames[idx]
      : (downloaded ? String(idx + 1).padStart(2, '0') + '_' + (c.id || 'x') + extOfImg(img.url) : null);
    if (fname) { imgN++; return '![' + imgN + '](' + imageDir + '/' + fname + ')'; }
    return '![' + (img.url || '') + '](' + (img.url || '') + ')';
  };
  // 图片扩展名：URL 有真实后缀用真实后缀，否则默认 .jpg（下载时已统一处理）
  const walk = (c, depth) => {
    if (c.isUp) upN++;
    const badge = c.isUp ? '（UP主）' : '';
    const meta = [c.time, c.likes ? '赞 ' + c.likes : ''].filter(Boolean).join(' · ');
    if (depth === 0) {
      lines.push('**' + c.author + '**' + badge + (meta ? ' · ' + meta : ''));
      lines.push(c.content);
      for (const img of c.images) lines.push(imgLink(c, img));
      lines.push('');
    } else {
      lines.push('> **' + c.author + '**' + badge + (meta ? ' · ' + meta : ''));
      lines.push('> ' + c.content.replace(/\n/g, '\n> '));
      for (const img of c.images) lines.push('> ' + imgLink(c, img));
    }
    for (const sub of c.replies || []) walk(sub, depth + 1);
  };
  for (const c of comments || []) walk(c, 0);
  lines.push('---');
  lines.push('');
  lines.push('- 评论 ' + (comments || []).length + ' 条（其中 UP主回复 ' + upN + ' 条）' + (downloaded && imgN ? ' · 图片 ' + imgN + ' 张' : ''));
  return lines.join('\n') + '\n';
}

function imageDirFor(dir, stem) { return path.join(dir, 'comments-img', stem); }

function extOfImg(url) {
  const m = String(url || '').split('?')[0].match(/\.(jpe?g|png|webp|gif|avif)$/i);
  return m ? '.' + m[1].toLowerCase().replace('jpeg', 'jpg') : '.jpg';
}

function sleep(ms) { return new Promise(r => setTimeout(r, Math.max(0, ms))); }

// ---- 高层流程：拉评论（+可选下载图片）→ 写归档 → 返回统计。绝不抛异常。 ----
async function archiveComments({ mediaPath, site, uploader, cookieText, opts, io, base, ytBase }) {
  const o = opts || {};
  try {
    if (!mediaPath) return { ok: false, reason: '缺少媒体路径' };
    const normSite = site === 'bilibili' ? 'bili' : (site === 'youtube' ? 'youtube' : String(site || ''));
    if (normSite !== 'bili' && normSite !== 'youtube') {
      return { ok: false, reason: '暂不支持该站点的评论抓取（当前支持 B站 / YouTube）' };
    }
    const src = parseSourceId(path.basename(mediaPath));
    const dir = path.dirname(mediaPath);
    const stem = path.basename(mediaPath).replace(/\.[^.\\/]+$/, '');
    const wantIo = io || realIO({ cookieText, timeoutMs: o.timeoutMs });
    const when = new Date().toLocaleString('sv-SE', { hour12: false }).replace('T', ' ');
    if (normSite === 'bili') {
      if (!src || src.site !== 'bili') return { ok: false, reason: '文件名未包含 BV 号（需「标题 [BVxxxx].扩展名」命名）' };
      const bBase = base || BILI_BASE;
      const headers = { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' };
      if (cookieText) headers.Cookie = cookieText;
      const v = normalizeBiliView(await wantIo.getJson(bBase + '/x/web-interface/view?bvid=' + encodeURIComponent(src.id), headers));
      if (!v.ok) return { ok: false, reason: '取视频信息失败：' + v.reason };
      // 分页拉评论（页间节流；B站评论接口有风控频率限制）
      const all = [];
      let next = 0, pages = 0;
      const maxPages = Math.max(1, Math.min(20, Number(o.maxPages) || 5));
      const pageDelayMs = Math.max(0, Number(o.pageDelayMs != null ? o.pageDelayMs : 300));
      for (;;) {
        const r = normalizeBiliReplyMain(await wantIo.getJson(bBase + '/x/v2/reply/main?jsonp=jsonp&next=' + next + '&type=1&oid=' + v.aid + '&mode=3', headers), v.ownerMid);
        if (!r.ok) return { ok: false, reason: '取评论失败：' + r.reason, title: v.title, upName: v.upName };
        all.push(...r.comments);
        pages++;
        if (r.isEnd || !r.next || pages >= maxPages) break;
        next = r.next;
        if (pageDelayMs) await sleep(pageDelayMs);
      }
      // 图片下载（防盗链必须带 bilibili Referer；单条失败跳过不中断）
      const imgDirAbs = imageDirFor(dir, stem);
      const imgDirRel = 'comments-img/' + stem;
      let imageCount = 0;
      const imageFiles = [], imageNames = [];
      if (o.downloadImages !== false) {
        const imgRefs = [];
        const collect = c => { for (const img of c.images || []) imgRefs.push({ cid: c.id || 'x', url: img.url }); for (const s of c.replies || []) collect(s); };
        for (const c of all) collect(c);
        const maxImages = Math.max(1, Math.min(200, Number(o.maxImages) || 100));
        if (imgRefs.length) {
          try { wantIo.mkdir(imgDirAbs); } catch (e) {}
          // imageNames 与 imgRefs 下标一一对应（成功=落盘文件名，失败/超限=null），
          // 供 buildArchiveMd 精确写相对链接，避免单张失败后序号错位（V09 自查修复）
          for (let i = 0; i < imgRefs.length; i++) {
            const ref = imgRefs[i];
            if (i >= maxImages) { imageNames.push(null); continue; }
            const seq = i + 1;
            let fname = null;
            try {
              const buf = await wantIo.getBin(ref.url, { 'User-Agent': UA, Referer: 'https://www.bilibili.com/' });
              if (buf && buf.length) {
                fname = String(seq).padStart(2, '0') + '_' + ref.cid + extOfImg(ref.url);
                const fp = path.join(imgDirAbs, fname);
                wantIo.writeFile(fp, buf);
                imageFiles.push(fp);
                imageCount++;
              }
            } catch (e) { /* 单张失败跳过，md 回退原图 URL */ }
            imageNames.push(fname);
          }
        }
      }
      const downloaded = imageCount > 0;
      const md = buildArchiveMd({ site: 'bili', title: v.title, upName: v.upName, url: 'https://www.bilibili.com/video/' + src.id, when, comments: all, imageDir: imgDirRel, downloaded, imageNames });
      const archivePath = path.join(dir, stem + '.comments.md');
      wantIo.writeFile(archivePath, md);
      const upCount = countUp(all);
      return { ok: true, site: 'bili', id: src.id, title: v.title, upName: v.upName, comments: all, commentCount: all.length, upCount, imageCount, imageFiles, archivePath, imageDir: downloaded ? imgDirAbs : undefined, anon: !cookieText };
    }
    // YouTube：InnerTube next（评论图片本期不支持，归档留原文链接）
    if (!src || src.site !== 'youtube') return { ok: false, reason: '文件名未包含视频 ID（需「标题 [xxxxxxxxxxx].扩展名」命名）' };
    const yBase = ytBase || YT_BASE;
    const body = { context: { client: { clientName: 'WEB', clientVersion: '2.20240101.00.00', hl: 'zh-CN', gl: 'CN' } }, videoId: src.id };
    const r = normalizeYtNext(await wantIo.postJson(yBase + '/youtubei/v1/next', { 'User-Agent': UA, 'Content-Type': 'application/json', Origin: 'https://www.youtube.com', Referer: 'https://www.youtube.com/watch?v=' + src.id }, body));
    if (!r.ok) return { ok: false, reason: r.reason };
    const md = buildArchiveMd({ site: 'youtube', title: stem, upName: '—', url: 'https://www.youtube.com/watch?v=' + src.id, when, comments: r.comments, downloaded: false });
    const archivePath = path.join(dir, stem + '.comments.md');
    wantIo.writeFile(archivePath, md);
    return { ok: true, site: 'youtube', id: src.id, title: stem, upName: '—', comments: r.comments, commentCount: r.comments.length, upCount: countUp(r.comments), imageCount: 0, archivePath };
  } catch (e) {
    const msg = String((e && e.message) || e);
    // 网络层错误 → 中文可行动提示（ENOTFOUND=域名解析失败/ECONNREFUSED=连接被拒/ETIMEDOUT=超时）
    if (/ENOTFOUND|getaddrinfo|ECONNREFUSED|EAI_AGAIN|ETIMEDOUT|ECONNRESET/i.test(msg)) {
      return { ok: false, reason: '无法连接目标站点（' + msg.slice(0, 60) + '）：请检查网络连通性/代理；YouTube 需网络可达，B站请稍后重试' };
    }
    return { ok: false, reason: msg };
  }
}

function countUp(list) {
  let n = 0;
  const walk = c => { if (c.isUp) n++; for (const s of c.replies || []) walk(s); };
  for (const c of list || []) walk(c);
  return n;
}

// ---- 真实网络 io（http/https 均支持：真窗 mock 服务器走 http://127.0.0.1）----
function httpReq(url, { headers, body, timeoutMs = 15000, maxBytes = 16 * 1024 * 1024 } = {}) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (e) { reject(new Error('URL 无效: ' + url)); return; }
    const mod = u.protocol === 'http:' ? http : https;
    const req = mod.request(u, { method: body ? 'POST' : 'GET', headers: { 'Accept-Encoding': 'gzip', ...headers }, timeout: timeoutMs }, res => {
      const stream = res.headers['content-encoding'] === 'gzip' ? res.pipe(zlib.createGunzip()) : res;
      const chunks = []; let total = 0;
      stream.on('data', d => { total += d.length; if (total > maxBytes) { req.destroy(); reject(new Error('响应超过 ' + maxBytes + ' 字节上限')); } else chunks.push(d); });
      stream.on('end', () => resolve(Buffer.concat(chunks)));
      stream.on('error', reject);
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('请求超时 ' + timeoutMs + 'ms')); });
    req.on('error', reject);
    if (body) req.write(typeof body === 'string' ? body : JSON.stringify(body));
    req.end();
  });
}

function realIO({ cookieText, timeoutMs } = {}) {
  const jsonHeaders = cookieText ? { Cookie: cookieText } : {};
  return {
    getJson: async (url, headers) => {
      const buf = await httpReq(url, { headers: { ...jsonHeaders, ...(headers || {}) }, timeoutMs });
      const txt = buf.toString('utf8');
      try { return JSON.parse(txt); }
      catch (e) {
        // 接口被风控页/网关拦截时常返回 HTML，解析错误对用户不可读——给出可行动提示
        throw new Error('接口响应非 JSON（HTTP ' + String(txt).slice(0, 40).replace(/\s+/g, ' ') + '…）：大概率被风控/网关拦截，稍后重试或导入 cookie');
      }
    },
    postJson: async (url, headers, body) => {
      const buf = await httpReq(url, { headers: headers || {}, body: JSON.stringify(body), timeoutMs });
      return JSON.parse(buf.toString('utf8'));
    },
    getBin: async (url, headers) => httpReq(url, { headers: headers || {}, timeoutMs }),
    writeFile: (p, data) => fs.writeFileSync(p, data),
    mkdir: p => fs.mkdirSync(p, { recursive: true }),
  };
}

module.exports = {
  parseSourceId, normalizeBiliView, normalizeBiliReply, normalizeBiliReplyMain, normalizeYtNext,
  buildArchiveMd, imageDirFor, archiveComments, realIO, extOfImg, biliReason,
};
