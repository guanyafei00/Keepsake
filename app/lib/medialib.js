// 媒体库出口（2026-12-14 大项目批次⑥，借鉴 bili-sync §六/§十#4）：
// 视频下载完成后在同目录生成 Emby/Jellyfin 免刮削 sidecar：
//   {视频文件名}.nfo            标题/简介/UP主/发布时间/标签（Kodi movie 格式）
//   {视频文件名}-poster.jpg     海报（复用 .keepsake/covers 原封面复制）
//   {视频文件名}-fanart.jpg     背景图（同封面复制；原封面非 jpg 时保留真实扩展名，
//                               不拿 png/webp 字节冒充 .jpg——媒体库按扩展名解码）
// 命名以视频文件 stem（含尾部 [id]）为基：Emby/Jellyfin 按「与视频同名」匹配
// sidecar，Keepsake 文件名是 {标题} [id].mp4，只用标题命名反而匹配不上。
// 设置开关 mediaLibMode 默认关：关时不写任何 sidecar、不加 info-json 参数，
// 现有目录结构零污染。已存在的 sidecar 一律不覆盖（用户可能手工策展过）。
const fs = require('fs');
const path = require('path');

const VIDEO_EXTS = new Set(['.mp4', '.mkv', '.webm', '.mov', '.avi', '.flv', '.m4v', '.ts']);
function isVideoFile(p) {
  return VIDEO_EXTS.has(path.extname(String(p || '')).toLowerCase());
}
function pickVideoFiles(files) {
  return [...new Set((Array.isArray(files) ? files : []).filter(f => f && isVideoFile(f)))];
}

// XML 转义：& < > " ' 全转 + 剥控制字符（XML 1.0 非法字符会让刮削器整文件解析失败）
function xmlEscape(s) {
  return String(s == null ? '' : s)
    // P3 XML 非法字符补全：控制符之外还有 U+FFFE/U+FFFF 与孤立代理项，
    // 任一出现都会让刮削器整文件解析失败，一并剥除。
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f\ufffe\uffff]/g, '')
    .replace(/[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g, '')
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&apos;');
}

// 发布时间归一 → 'YYYY-MM-DD'（本地时区口径与媒体库排序一致）；认不出返回 null 不编造。
// 入参可为：秒/毫秒时间戳、ISO 字符串、yt-dlp upload_date 的 YYYYMMDD。
function premieredOf(v) {
  if (v == null || v === '') return null;
  let d = null;
  if (typeof v === 'number' && Number.isFinite(v) && v > 0) {
    d = new Date(v > 1e12 ? v : v * 1000);
  } else if (typeof v === 'string') {
    const s = v.trim();
    const m = /^(\d{4})(\d{2})(\d{2})$/.exec(s);
    if (m) {
      // upload_date 形态但日期不存在（20251340/20250230）不写进 nfo——
      // 媒体库按 premiered 排序/刮削会整条解析失败，宁可省略不编造
      const y = +m[1], mo = +m[2], d = +m[3];
      const dt = new Date(Date.UTC(y, mo - 1, d));
      if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== mo - 1 || dt.getUTCDate() !== d) return null;
      if (y < 1900 || y > 2100) return null;   // P3 年份闸与时间戳/ISO 路径同口径，YYYYMMDD 不得绕过
      return `${m[1]}-${m[2]}-${m[3]}`;
    }
    // P3 ISO 假日期：2025-02-30 / 2025-13-01 这类不存在日期 Date.parse
    // 会滚动归一成别的日期写进 nfo。ISO 形态先校验年月日真实存在。
    const iso = /^(\d{4})-(\d{2})-(\d{2})(?:[T ].*)?$/.exec(s);
    if (iso) {
      const y = +iso[1], mo = +iso[2], dd = +iso[3];
      const chk = new Date(Date.UTC(y, mo - 1, dd));
      if (chk.getUTCFullYear() !== y || chk.getUTCMonth() !== mo - 1 || chk.getUTCDate() !== dd) return null;
    }
    const t = Date.parse(s);
    if (Number.isFinite(t)) d = new Date(t);
  }
  if (!d || !Number.isFinite(d.getTime())) return null;
  if (d.getFullYear() < 1900 || d.getFullYear() > 2100) return null;   // 荒谬年份（时间戳单位误判等）不写假日期
  const p2 = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
}

// P3 来源 URL 清洗：只收 http(s)，剥内嵌凭据与敏感 query（xsec_token/签名
// 等时效令牌不该永久写进 nfo 随媒体库扩散）；非法 URL 省略不写。
const SENSITIVE_Q = /(?:token|secret|apikey|password|passwd|signature|credential|session|cookie|auth|sign|sig|key)$|^(?:auth|sign|sig|key|token|session|cookie|xsec)/i;   // P2 auth_key/access_key 等复合令牌名（剥 -_. 后 authkey 以 auth 打头/key 结尾）一并剥
function cleanSourceUrl(v) {
  if (typeof v !== 'string' || !v.trim() || v.length > 2048) return '';
  try {
    const u = new URL(v.trim());
    if (!['https:', 'http:'].includes(u.protocol)) return '';
    u.username = ''; u.password = ''; u.hash = '';   // P2 fragment 常带 #access_token= 等令牌，整段剥除
    for (const k of [...u.searchParams.keys()])
      if (SENSITIVE_Q.test(k.replace(/[-_.]/g, ''))) u.searchParams.delete(k);
    return u.toString();
  } catch (e) { return ''; }
}

// nfo 组装（纯函数）：meta = { title, description, uploader, publishedAt,
// tags[], sourceUrl, sourceId, site, dateAdded }。缺字段就省略对应元素，
// 不写空标签/假日期。UP主写 actor（媒体库人物页聚合口径，bili-sync 同款）。
function buildNfo(meta = {}) {
  const title = String(meta.title || '').trim();
  const lines = ['<?xml version="1.0" encoding="UTF-8" standalone="yes"?>', '<movie>'];
  if (title) lines.push(`  <title>${xmlEscape(title)}</title>`);
  const plot = String(meta.description || '').trim();
  if (plot) lines.push(`  <plot>${xmlEscape(plot)}</plot>`);
  const premiered = premieredOf(meta.publishedAt);
  if (premiered) {
    lines.push(`  <premiered>${premiered}</premiered>`);
    lines.push(`  <year>${premiered.slice(0, 4)}</year>`);
  }
  const uploader = String(meta.uploader || '').trim();
  if (uploader) {
    lines.push('  <actor>');
    lines.push(`    <name>${xmlEscape(uploader)}</name>`);
    lines.push('    <type>Actor</type>');
    lines.push('  </actor>');
    lines.push(`  <studio>${xmlEscape(uploader)}</studio>`);
  }
  const tags = [...new Set((Array.isArray(meta.tags) ? meta.tags : [])
    .map(t => String(t || '').trim()).filter(Boolean))].slice(0, 30);
  for (const t of tags) lines.push(`  <tag>${xmlEscape(t)}</tag>`);
  if (meta.sourceId) {
    const type = /^[a-z0-9_-]+$/i.test(String(meta.site || '')) ? String(meta.site) : 'keepsake';
    lines.push(`  <uniqueid type="${xmlEscape(type)}" default="true">${xmlEscape(meta.sourceId)}</uniqueid>`);
  }
  const srcUrl = cleanSourceUrl(meta.sourceUrl);
  if (srcUrl) lines.push(`  <source>${xmlEscape(srcUrl)}</source>`);
  const added = premieredOf(meta.dateAdded);
  if (added) lines.push(`  <dateadded>${added}</dateadded>`);
  lines.push('</movie>', '');
  return lines.join('\n');
}

// yt-dlp info JSON → nfo meta（纯函数）。fallback 为任务侧已知字段
// （title/uploader/url），info 缺失时兜底；发布时间只认 info 的
// timestamp/upload_date，绝不用下载时间冒充发布时间。
function metaFromInfo(info, fallback = {}) {
  const i = (info && typeof info === 'object') ? info : {};
  const tags = [...(Array.isArray(i.tags) ? i.tags : []),
    ...(Array.isArray(i.categories) ? i.categories : [])];
  return {
    title: i.title || fallback.title || '',
    description: i.description || fallback.description || '',
    uploader: i.uploader || i.channel || i.uploader_id || fallback.uploader || '',
    publishedAt: i.timestamp != null ? i.timestamp : (i.upload_date || fallback.publishedAt || null),
    tags,
    sourceUrl: cleanSourceUrl(i.webpage_url || i.original_url || fallback.sourceUrl || ''),
    sourceId: i.id || fallback.sourceId || '',
    site: String(i.extractor_key || i.extractor || fallback.site || '').toLowerCase(),
    dateAdded: fallback.dateAdded || null,
  };
}

// sidecar 路径（纯函数）：coverExt 决定 poster/fanart 扩展名（默认 .jpg）
function sidecarPaths(videoPath, coverExt) {
  const p = String(videoPath || '');
  const stem = p.replace(/\.[^./\\]+$/, '');
  let ext = String(coverExt || '.jpg').toLowerCase();
  if (!ext.startsWith('.')) ext = '.' + ext;
  if (ext === '.jpeg') ext = '.jpg';
  if (!/^\.[a-z0-9]{2,5}$/.test(ext)) ext = '.jpg';
  return { nfo: stem + '.nfo', poster: stem + '-poster' + ext, fanart: stem + '-fanart' + ext };
}

// P3 封面后缀误配：封面文件名扩展名与实际字节不符时（.jpg 名装 png/webp
// 字节）媒体库按扩展名解码失败/串图。按魔数识别真实格式定 sidecar 后缀，
// 识别不出才回落文件名扩展名。
function sniffImageExt(filePath) {
  try {
    const fd = fs.openSync(filePath, 'r');
    const buf = Buffer.alloc(16);
    const n = fs.readSync(fd, buf, 0, 16, 0);
    fs.closeSync(fd);
    if (n >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) return '.jpg';
    if (n >= 8 && buf.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))) return '.png';
    if (n >= 12 && buf.toString('ascii', 0, 4) === 'RIFF' && buf.toString('ascii', 8, 12) === 'WEBP') return '.webp';
    if (n >= 6 && /^GIF8[79]a$/.test(buf.toString('ascii', 0, 6))) return '.gif';
    if (n >= 12 && buf.toString('ascii', 4, 8) === 'ftyp' && /^(avif|avis)$/.test(buf.toString('ascii', 8, 12))) return '.avif';
    if (n >= 2 && buf.toString('ascii', 0, 2) === 'BM') return '.bmp';
  } catch (e) {}
  return null;
}
// P2 sidecar 原子写：先写同目录临时名再 rename，崩溃/断电不留半截 nfo
// 被「已存在不覆盖」永久当成品。临时名带 pid+随机防并发撞名，失败清理。
function atomicWriteFile(dest, writeFn) {
  const tmp = dest + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
  try { writeFn(tmp); fs.renameSync(tmp, dest); }
  catch (e) { try { fs.unlinkSync(tmp); } catch (e2) {} throw e; }
}

// 落盘单个视频的 sidecar：nfo 必写（已存在跳过），poster/fanart 有本地封面才复制。
// 返回 { written, skipped, errors }；P2 一处失败不断整批：逐文件隔离，
// nfo 写失败不挡 poster、poster 失败不挡 fanart，失败逐项进 errors 显形。
function writeSidecars({ videoPath, meta, coverPath } = {}) {
  const written = [], skipped = [], errors = [];
  if (!videoPath || !isVideoFile(videoPath)) return { written, skipped, errors };
  const coverOk = coverPath && fs.existsSync(coverPath);
  const paths = sidecarPaths(videoPath, coverOk ? (sniffImageExt(coverPath) || path.extname(coverPath)) : '.jpg');
  const attempt = (dest, fn) => {
    if (fs.existsSync(dest)) { skipped.push(dest); return; }
    try { atomicWriteFile(dest, fn); written.push(dest); }
    catch (e) { errors.push({ path: dest, error: String((e && e.message) || e) }); }
  };
  attempt(paths.nfo, tmp => fs.writeFileSync(tmp, buildNfo(meta || {}), 'utf-8'));
  if (coverOk) for (const dest of [paths.poster, paths.fanart])
    attempt(dest, tmp => fs.copyFileSync(coverPath, tmp));
  return { written, skipped, errors };
}

module.exports = { isVideoFile, pickVideoFiles, xmlEscape, premieredOf, buildNfo, metaFromInfo, sidecarPaths, writeSidecars, cleanSourceUrl, sniffImageExt };
