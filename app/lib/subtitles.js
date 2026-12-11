// 字幕文件发现：统一识别三种同目录字幕命名，避免各处只认 <base>.srt 而漏掉官方字幕。
//   ① 转写/原始字幕：<base>.srt
//   ② yt-dlp 官方字幕：<base>.<lang>.srt（如 .zh-Hans.srt / .zh-CN.srt / .en.srt）
//   ③ 双语产物：<base>.zh.srt（源为 <base>.srt 时）或 <base>.<lang>.zh.srt（源带语言后缀时）
//   ④ 中文版产物：<base>.zh-only.srt（双语字幕保留选项生成）
// 偏好序（文本源/摘要/检索用）：中文官方 > 原始 .srt > 中文版 > 其他语言官方 > 双语
// （双语含原文+译文双行，喂摘要/检索会重复，故排最后；仅作「已有字幕」判定时任意一种都算。）
const fs = require('fs');
const path = require('path');

const LANG_RE = /^[A-Za-z]{2,3}(-[A-Za-z0-9]{2,8})*$/;

// 由文件名判定它是否为 stem 对应媒体的字幕；返回 { lang, kind } 或 null。纯字符串判定，供 library 扫描复用。
function classifySubtitleName(stem, name) {
  const s = String(stem || '').toLowerCase();
  const n = String(name || '');
  const lower = n.toLowerCase();
  if (!s || !lower.startsWith(s + '.') || !lower.endsWith('.srt')) return null;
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
  if (sub.kind === 'official' && /^zh(-|$)/i.test(sub.lang)) return 0; // 中文官方最优先
  if (sub.kind === 'plain') return 1;
  if (sub.kind === 'zh') return 2;
  if (sub.kind === 'official') return 3;
  return 4; // bilingual
}

// 列出媒体同目录全部字幕（非空文件），按偏好序排序：[{ path, name, lang, kind }]
function listSubtitles(mediaPath) {
  const p = String(mediaPath || '');
  if (!p) return [];
  const dir = path.dirname(p);
  const stem = path.basename(p).replace(/\.[^.]+$/, '');
  let names;
  try { names = fs.readdirSync(dir); } catch (e) { return []; }
  const out = [];
  for (const name of names) {
    const c = classifySubtitleName(stem, name);
    if (!c) continue;
    const full = path.join(dir, name);
    try { const st = fs.statSync(full); if (!st.isFile() || st.size === 0) continue; } catch (e) { continue; }
    out.push({ path: full, name, lang: c.lang, kind: c.kind });
  }
  out.sort((a, b) => (rankOf(a) - rankOf(b)) || a.name.localeCompare(b.name));
  return out;
}

// 最优字幕（文本源用）；无则 null
function findSubtitle(mediaPath) {
  const list = listSubtitles(mediaPath);
  return list.length ? list[0] : null;
}

function hasSubtitle(mediaPath) { return !!findSubtitle(mediaPath); }

module.exports = { classifySubtitleName, listSubtitles, findSubtitle, hasSubtitle };
