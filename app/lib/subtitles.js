// 字幕文件发现：统一识别三种同目录字幕命名，避免各处只认 <base>.srt 而漏掉官方字幕。
//   ① 转写/原始字幕：<base>.srt
//   ② yt-dlp 官方字幕：<base>.<lang>.srt（如 .zh-Hans.srt / .zh-CN.srt / .en.srt）
//   ③ 双语产物：<base>.zh.srt（源为 <base>.srt 时）或 <base>.<lang>.zh.srt（源带语言后缀时）
//   ④ 中文版产物：<base>.zh-only.srt（双语字幕保留选项生成）
//   ⑤ 弹幕 ASS：<base>.zh-CN.default.ass（批次⑦）——classify 认它（播放器字幕轨），
//      但它不是文本源：listSubtitles 默认排除，免得「有弹幕」被误判「有字幕」
//      而跳过自动转写、或把弹幕喂给摘要/检索。其他 <base>.<lang>.ass 同理 kind=ass 排除。
// 偏好序（文本源/摘要/检索用）：中文官方 > 原始 .srt > 中文版 > 其他语言官方 > 双语
// （双语含原文+译文双行，喂摘要/检索会重复，故排最后；仅作「已有字幕」判定时任意一种都算。）
const fs = require('fs');
const os = require('os');
const path = require('path');

const LANG_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

// 由文件名判定它是否为 stem 对应媒体的字幕；返回 { lang, kind } 或 null。纯字符串判定，供 library 扫描复用。
function classifySubtitleName(stem, name) {
  const s = String(stem || '').toLowerCase();
  const n = String(name || '');
  const lower = n.toLowerCase();
  if (!s || !lower.startsWith(s + '.')) return null;
  if (lower.endsWith('.ass')) {
    const midAss = n.slice(s.length + 1, -4);
    if (/^zh-cn\.default$/i.test(midAss)) return { lang: 'zh-CN', kind: 'danmaku' };
    if (LANG_RE.test(midAss)) return { lang: midAss, kind: 'ass' };
    return null; // <base>.extra.ass 不认，防误判
  }
  if (!lower.endsWith('.srt')) return null;
  const mid = n.slice(s.length + 1, -4); // stem 与 .srt 之间的部分（保留原大小写供 lang 展示）
  if (mid === '') return { lang: '', kind: 'plain' };
  const midLower = mid.toLowerCase();
  if (midLower === 'zh') return { lang: 'zh', kind: 'bilingual' };          // 双语产物约定名
  if (midLower === 'zh-only') return { lang: 'zh', kind: 'zh' };            // 中文版产物约定名
  if (/\.zh$/i.test(mid) && LANG_RE.test(mid.slice(0, -3))) {
    return { lang: mid.slice(0, -3), kind: 'bilingual' };                   // <base>.<lang>.zh.srt
  }
  if (LANG_RE.test(mid)) return { lang: mid, kind: 'official' };
  return null; // <base>.extra.srt 之类非语言后缀不认，防误判别的媒体的字幕
}

function rankOf(sub) {
  if (sub.kind === 'danmaku' || sub.kind === 'ass') return 5; // 非文本源，永远排最后
  if (sub.kind === 'official' && /^zh(-|$)/i.test(sub.lang)) return 0; // 中文官方最优先
  if (sub.kind === 'plain') return 1;
  if (sub.kind === 'zh') return 2;
  if (sub.kind === 'official') return 3;
  return 4; // bilingual
}

// 列出媒体同目录全部字幕（非空文件），按偏好序排序：[{ path, name, lang, kind }]
// 默认排除弹幕/ASS（非文本源）；opts.includeAss=true 时才带上（展示/播放用途）。
function listSubtitles(mediaPath, opts = {}) {
  const p = String(mediaPath || '');
  if (!p) return [];
  const dir = path.dirname(p);
  const stem = path.basename(p).replace(/\.[^.]+$/, '');
  // opts.names：调用方已缓存的同目录清单（textindex 批量 reindex 每目录只读一次，
  // 旧实现每文件 readdirSync 全目录，作者目录文件越多越平方级慢、启动主进程同步冻结）
  let names = Array.isArray(opts.names) ? opts.names : null;
  if (!names) { try { names = fs.readdirSync(dir); } catch (e) { return []; } }
  const out = [];
  for (const name of names) {
    const c = classifySubtitleName(stem, name);
    if (!c) continue;
    if (!opts.includeAss && (c.kind === 'danmaku' || c.kind === 'ass')) continue;
    const full = path.join(dir, name);
    try { const st = fs.statSync(full); if (!st.isFile() || st.size === 0) continue; } catch (e) { continue; }
    out.push({ path: full, name, lang: c.lang, kind: c.kind });
  }
  out.sort((a, b) => (rankOf(a) - rankOf(b)) || a.name.localeCompare(b.name));
  return out;
}

// 最优字幕（文本源用）；无则 null
function findSubtitle(mediaPath, opts) {
  const list = listSubtitles(mediaPath, opts || {});
  return list.length ? list[0] : null;
}

function hasSubtitle(mediaPath) { return !!findSubtitle(mediaPath); }

// 烧字幕 filter 路径 staging（bug hunt P3 转义不全）：ffmpeg subtitles
// filter 对文件名做两层解析（filtergraph 引号 + option 冒号分隔），路径
// 含撇号/冒号/方括号/分号时任何手写转义都不可靠（实测 \' 会吞撇号、
// \: 仍被当 option 分隔）。正解：把字幕复制到临时目录固定安全名，
// ffmpeg 以该目录为 cwd 只引用 'sub.srt'——路径里零特殊字符。
// 返回 { dir, filter, cleanup }；复制失败抛错。
function stageBurnSubtitle(srtPath, tmpRoot) {
  const dir = fs.mkdtempSync(path.join(tmpRoot || os.tmpdir(), 'keepsake-burn-'));
  try {
    fs.copyFileSync(srtPath, path.join(dir, 'sub.srt'));
  } catch (e) {
    try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e2) {}
    throw e;
  }
  return {
    dir,
    filter: "subtitles='sub.srt'",
    cleanup() { try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) {} },
  };
}

module.exports = { classifySubtitleName, listSubtitles, findSubtitle, hasSubtitle, stageBurnSubtitle };
