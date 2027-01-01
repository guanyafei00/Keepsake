// V07-06 导出引擎：全库 CSV/JSON（流式写，1 万条不 OOM）、条目 MD（Obsidian 可读）、
// 阅读列表 HTML、订阅 OPML。纯函数 + 流式文件写分离，便于单测。
// 流式约定：逐条 write + 背压 await drain，绝不 build 全量大字符串。
'use strict';
const fs = require('fs');
const { once } = require('events');

// CSV 字段转义：含逗号/引号/换行 → 引号包裹，内部引号翻倍
function csvEscape(s) {
  const v = s === undefined || s === null ? '' : String(s);
  return /[",\n\r]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v;
}
function escapeHtml(s) {
  return String(s === undefined || s === null ? '' : s)
    .replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;').replace(/'/g, '&#39;');
}
function fmtSize(n) {
  const b = Number(n) || 0;
  if (b >= 1073741824) return (b / 1073741824).toFixed(2) + ' GB';
  if (b >= 1048576) return (b / 1048576).toFixed(1) + ' MB';
  if (b >= 1024) return (b / 1024).toFixed(1) + ' KB';
  return b + ' B';
}
function fmtTime(ms) {
  if (!ms) return '';
  const d = new Date(Number(ms));
  const p = x => String(x).padStart(2, '0');
  return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
}

// 通用背压流写器：writeFn(w) 里逐条 await w(str)（w 返回写盘是否完成，仅做背压）。
// 复审修复：原实现无 'error' 监听——写流打开失败（路径不可写/盘满/网络盘断开）
// 是 unhandled 'error' event，直接崩溃整个主进程，ipc 层的 {ok:false} 分支永远走不到。
// 现统一转成 rejected/返回值语义，绝不让流错误逃逸。
async function _streamWrite(outPath, writeFn) {
  const ws = fs.createWriteStream(outPath, { encoding: 'utf8' });
  let streamErr = null;
  const errDone = new Promise(res => ws.once('error', e => { streamErr = streamErr || e; res(); }));
  const w = async s => {
    if (streamErr) throw streamErr;
    if (!ws.write(s)) { await Promise.race([once(ws, 'drain'), errDone]); if (streamErr) throw streamErr; }
  };
  try {
    await writeFn(w);
    await Promise.race([new Promise(res => ws.end(res)), errDone]);
    if (streamErr) throw streamErr;
    return { ok: true, path: outPath };
  } catch (e) {
    try { ws.destroy(); } catch (e2) {}
    return { ok: false, reason: e.message, path: outPath };
  }
}

// 全库 CSV：columns 逐条取值（缺字段空串）。\n 行尾（通用工具友好）。
async function exportCsv(rows, outPath, columns) {
  const cols = Array.isArray(columns) && columns.length ? columns : ['site', 'uploader', 'name', 'path', 'size', 'mtime', 'kind', 'srcUrl'];
  let count = 0;
  const r = await _streamWrite(outPath, async w => {
    await w(cols.map(csvEscape).join(',') + '\n');
    for (const row of rows) {
      await w(cols.map(c => csvEscape(row[c] === undefined || row[c] === null ? '' : (c === 'sizeText' ? fmtSize(row.size) : row[c]))).join(',') + '\n');
      count++;
    }
  });
  return { ...r, count };
}

// 全库 JSON：数组流式写（逐条 JSON.stringify，只取 columns 字段——字段完整且可 JSON.parse）
async function exportJson(rows, outPath, columns) {
  const cols = Array.isArray(columns) && columns.length ? columns : ['site', 'uploader', 'name', 'path', 'size', 'mtime', 'kind', 'hasText', 'srcUrl'];
  let count = 0;
  const r = await _streamWrite(outPath, async w => {
    await w('[');
    let first = true;
    for (const row of rows) {
      const o = {};
      for (const c of cols) o[c] = row[c] === undefined || row[c] === null ? '' : row[c];
      await w((first ? '\n' : ',\n') + JSON.stringify(o));
      first = false; count++;
    }
    await w('\n]\n');
  });
  return { ...r, count };
}

// 条目 MD：按组（站点/UP 主）出 Markdown 清单——Obsidian/Typora 直接可读
function groupMd(g) {
  const L = [];
  L.push('# ' + g.site + (g.uploader ? ' / ' + g.uploader : '') + '\n');
  L.push('> 共 ' + (g.fileCount || (g.files || []).length) + ' 个文件，合计 ' + (g.sizeText || fmtSize(g.totalSize || 0)) + '\n');
  for (const f of (g.files || [])) {
    const src = f.src && f.src.url ? '（[来源](' + f.src.url + ')）' : (f.srcUrl ? '（[来源](' + f.srcUrl + ')）' : '');
    const tags = f.tags ? ' · 标签: ' + f.tags : '';   // W8：条目标签列（有才带，老数据/未打标不带列）
    L.push('- ' + f.name + ' — ' + (f.sizeText || fmtSize(f.size)) + ' · ' + fmtTime(f.mtime) + src + tags);
  }
  return L.join('\n') + '\n';
}
async function exportMd(groups, outPath) {
  let count = 0;
  const r = await _streamWrite(outPath, async w => {
    await w('# Keepsake 条目导出（' + fmtTime(Date.now()) + '）\n\n');
    for (const g of (groups || [])) {
      await w(groupMd(g) + '\n');
      count += (g.files || []).length;
    }
  });
  return { ...r, count };
}

// 阅读列表 HTML：文章类条目目录页（标题+来源链接+时间），浏览器/Obsidian 可读
function readlistHtml(title, items) {
  const esc = escapeHtml;
  const rows = (items || []).map(it =>
    '<li><a href="' + esc(it.url || '') + '">' + esc(it.name || it.title || it.url || '') + '</a>' +
    ' <span class="meta">' + esc(it.site || '') + (it.mtime ? ' · ' + fmtTime(it.mtime) : '') + '</span></li>'
  ).join('\n');
  return '<!DOCTYPE html>\n<html lang="zh-CN">\n<head>\n<meta charset="utf-8">\n<title>' + esc(title || '阅读列表') + '</title>\n' +
    '<style>body{font-family:system-ui,sans-serif;max-width:760px;margin:2em auto;padding:0 1em;line-height:1.6}li{margin:.4em 0}.meta{color:#888;font-size:.85em}</style>\n' +
    '</head>\n<body>\n<h1>' + esc(title || '阅读列表') + '</h1>\n<ul>\n' + rows + '\n</ul>\n</body>\n</html>\n';
}

// 订阅 OPML 2.0：outline text/name + xmlUrl（RSS 阅读器通用导入格式）
// V09-04：按 group 分层嵌套（分组作父 outline，订阅项作子 outline）——
// 旧实现扁平导出，导入端的分组信息整段丢失，跨阅读器迁移后订阅全挤在一层。
function xmlEscape(s) { return escapeHtml(s).replace(/&apos;/g, '&#39;'); }
function opmlBuild(subs) {
  const esc = xmlEscape;
  const list = (subs || []).filter(Boolean);
  const itemLine = (s, indent) =>
    indent + '<outline text="' + esc(s.name || s.title || '') + '" type="rss" xmlUrl="' + esc(s.url || '') + '" kind="' + esc(s.kind || '') + '"/>';
  // 分组聚合：保持分组首次出现顺序，其余订阅排在对应分组下
  const groupOrder = [];
  const byGroup = new Map();
  for (const s of list) {
    const g = String((s && s.group) || '').trim();
    if (!g) continue;
    if (!byGroup.has(g)) { byGroup.set(g, []); groupOrder.push(g); }
    byGroup.get(g).push(s);
  }
  const out = [];
  for (const s of list) {
    const g = String((s && s.group) || '').trim();
    if (!g) out.push(itemLine(s, '    '));       // 无分组：顶层
  }
  for (const g of groupOrder) {
    out.push('    <outline text="' + esc(g) + '" title="' + esc(g) + '">');
    for (const s of byGroup.get(g)) out.push(itemLine(s, '      '));
    out.push('    </outline>');
  }
  return '<?xml version="1.0" encoding="UTF-8"?>\n<opml version="2.0">\n  <head><title>Keepsake 订阅</title></head>\n  <body>\n' + out.join('\n') + '\n  </body>\n</opml>\n';
}

module.exports = { csvEscape, escapeHtml, fmtSize, fmtTime, exportCsv, exportJson, exportMd, groupMd, readlistHtml, opmlBuild };
