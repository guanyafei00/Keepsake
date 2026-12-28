// V07-06 导入引擎：浏览器书签 HTML / OPML 解析 + URL 去重计划（纯函数，IPC 层执行入队/加订阅）。
// 去重口径：URL 规范化（协议/主机小写、去尾斜杠）后比对已存在集合与批内已见集合。
'use strict';

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

// URL 规范化：trim、协议小写、主机小写、去尾斜杠（仅路径尾部，query 不动）
function normUrl(u) {
  const s = String(u || '').trim();
  const m = s.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/);
  if (!m) return s;
  const rest = m[2].replace(/\/+$/, '');
  const slash = rest.indexOf('/');
  if (slash === -1) return m[1].toLowerCase() + '://' + rest.toLowerCase();
  return m[1].toLowerCase() + '://' + rest.slice(0, slash).toLowerCase() + rest.slice(slash);
}

// 浏览器书签 HTML（Netscape 格式）：按文档序扫描 H3（文件夹）/A HREF（条目），
// 最近一个 H3 即当前条目归属文件夹（简化层级，够导入语义用）。
function parseBookmarksHtml(html) {
  const items = [];
  let folder = '';
  const re = /<H3[^>]*>([\s\S]*?)<\/H3>|<A\s+HREF="([^"]*)"[^>]*>([\s\S]*?)<\/A>/gi;
  let m;
  while ((m = re.exec(String(html || ''))) !== null) {
    if (m[1] !== undefined) { folder = decodeXmlEntities(m[1].replace(/<[^>]+>/g, '')).trim(); continue; }
    const url = decodeXmlEntities(m[2]).trim();
    const title = decodeXmlEntities((m[3] || '').replace(/<[^>]+>/g, '')).trim();
    if (!url) continue;
    items.push({ url, title, folder });
  }
  return items;
}

// OPML：收所有带 xmlUrl 的 outline（含嵌套）
function parseOpml(xml) {
  const items = [];
  const re = /<outline\b([^>]*)>/gi;
  let m;
  while ((m = re.exec(String(xml || ''))) !== null) {
    const attrs = m[1];
    const attr = name => {
      const mm = attrs.match(new RegExp(name + '="([^"]*)"', 'i'));
      return mm ? decodeXmlEntities(mm[1]).trim() : '';
    };
    const url = attr('xmlUrl');
    if (!url) continue;
    items.push({ name: attr('text') || attr('title') || url, url, kind: attr('kind') });
  }
  return items;
}

// 去重计划：existingSet = 已存在 URL 的规范化集合（调用方由订阅/队列/库记录构建）。
// 返回 { add, skippedExisting, skippedDup }——批内重复与已存在都不进 add。
function dedupePlan(items, existingSet) {
  const add = [], skippedExisting = [], skippedDup = [];
  const seen = new Set();
  for (const it of (items || [])) {
    const key = normUrl(it.url || it);
    if (!key) continue;
    if (existingSet && existingSet.has && existingSet.has(key)) { skippedExisting.push(it); continue; }
    if (seen.has(key)) { skippedDup.push(it); continue; }
    seen.add(key);
    add.push(it);
  }
  return { add, skippedExisting, skippedDup };
}

module.exports = { normUrl, parseBookmarksHtml, parseOpml, dedupePlan };
