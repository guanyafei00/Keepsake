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
    .replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, '')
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
      return `${m[1]}-${m[2]}-${m[3]}`;
    }
    const t = Date.parse(s);
    if (Number.isFinite(t)) d = new Date(t);
  }
  if (!d || !Number.isFinite(d.getTime())) return null;
  const p2 = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p2(d.getMonth() + 1)}-${p2(d.getDate())}`;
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
  if (meta.sourceUrl) lines.push(`  <source>${xmlEscape(meta.sourceUrl)}</source>`);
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
    sourceUrl: i.webpage_url || i.original_url || fallback.sourceUrl || '',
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

// 落盘单个视频的 sidecar：nfo 必写（已存在跳过），poster/fanart 有本地封面才复制。
// 返回 { written: [...], skipped: [...] }；抛错由调用方兜（失败不影响下载本体）。
function writeSidecars({ videoPath, meta, coverPath } = {}) {
  const written = [], skipped = [];
  if (!videoPath || !isVideoFile(videoPath)) return { written, skipped };
  const coverOk = coverPath && fs.existsSync(coverPath);
  const paths = sidecarPaths(videoPath, coverOk ? path.extname(coverPath) : '.jpg');
  if (fs.existsSync(paths.nfo)) skipped.push(paths.nfo);
  else { fs.writeFileSync(paths.nfo, buildNfo(meta || {}), 'utf-8'); written.push(paths.nfo); }
  if (coverOk) {
    for (const dest of [paths.poster, paths.fanart]) {
      if (fs.existsSync(dest)) { skipped.push(dest); continue; }
      fs.copyFileSync(coverPath, dest);
      written.push(dest);
    }
  }
  return { written, skipped };
}

module.exports = { isVideoFile, pickVideoFiles, xmlEscape, premieredOf, buildNfo, metaFromInfo, sidecarPaths, writeSidecars };
