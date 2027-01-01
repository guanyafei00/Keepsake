// V07-06 导入引擎：浏览器书签 HTML / OPML 解析 + URL 去重计划（纯函数，IPC 层执行入队/加订阅）。
// 去重口径：URL 规范化（协议/主机小写、去尾斜杠）后比对已存在集合与批内已见集合。
'use strict';

function decodeXmlEntities(s) {
  return String(s || '')
    .replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&quot;/g, '"')
    .replace(/&apos;/g, "'").replace(/&#39;/g, "'").replace(/&amp;/g, '&');
}

// URL 规范化：trim、协议小写、主机小写、去尾斜杠（仅路径尾部，query 不动）。
// 注意：query/hash 大小写敏感（token、片段锚点），只小写 authority——
// 复审修复：原实现 slash===-1 时把 query/hash 一并小写，与有路径分支不一致，去重键错误合并。
function normUrl(u) {
  const s = String(u || '').trim();
  const m = s.match(/^([a-zA-Z][a-zA-Z0-9+.-]*):\/\/(.*)$/);
  if (!m) return s;
  const rest = m[2].replace(/\/+$/, '');
  const cut = rest.search(/[/?#]/);   // authority 终点：路径 / 或 query ? 或片段 #（取最早出现者）
  if (cut === -1) return m[1].toLowerCase() + '://' + rest.toLowerCase();
  return m[1].toLowerCase() + '://' + rest.slice(0, cut).toLowerCase() + rest.slice(cut);
}

// 浏览器书签 HTML（Netscape 格式）：按文档序扫描 H3（文件夹）/A HREF（条目），
// 最近一个 H3 即当前条目归属文件夹（简化层级，够导入语义用）。
function parseBookmarksHtml(html) {
  const items = [];
  let folder = '';
  const re = /<H3[^>]*>([\s\S]*?)<\/H3>|<A\b[^>]*?\bHREF="([^"]*)"[^>]*>([\s\S]*?)<\/A>/gi;
  // 复审修复：原 <A\s+HREF= 要求 HREF 是首个属性，<A ADD_DATE="…" HREF="…">
  // （Firefox/Safari 导出的常见顺序）整条静默漏掉；改为属性任意位置匹配。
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

// OPML 详细解析：收所有带 xmlUrl 的 outline（含嵌套），并把「只有 htmlUrl 的网页条目」单列出来。
// V09-04：
//   - 还原分组层级——旧实现用扁平正则匹配所有 outline，完全丢掉父子关系，
//     导入后订阅全挤在一层、group 字段为空。改为按标签栈跟踪嵌套深度：
//     带 xmlUrl 的 outline 是订阅项，其外层最近的「无 xmlUrl 的 outline」是所属分组。
//   - htmlUrl-only 的条目（网页订阅）不再静默丢弃：单列 skipped 并给可行动原因。
// 返回 { items, skipped }：items 为订阅项（name/url/kind/group），skipped 为非订阅条目及原因。
function parseOpmlDetailed(xml) {
  const items = [];
  const skipped = [];
  const src = String(xml || '');
  // 逐标签扫描（outline 开/闭标签 + 自闭合），维护分组栈
  const tagRe = /<(\/?)outline\b([^>]*?)(\/?)>/gi;
  let m;
  const stack = [];   // 分组名栈（无 xmlUrl 的 outline 为分组容器）
  while ((m = tagRe.exec(src)) !== null) {
    const closing = m[1] === '/';
    const attrs = m[2] || '';
    const selfClose = m[3] === '/';
    if (closing) { stack.pop(); continue; }
    const attr = name => {
      // \b 词边界：防止 context="x" 被误匹配成 text（复审修复：无边界时订阅真名被丢弃）
      const mm = attrs.match(new RegExp('\\b' + name + '="([^"]*)"', 'i'));
      return mm ? decodeXmlEntities(mm[1]).trim() : '';
    };
    const url = attr('xmlUrl');
    const htmlUrl = attr('htmlUrl');
    const label = attr('text') || attr('title');
    if (!url) {
      // 网页订阅条目（只有 htmlUrl）：不是订阅源，显式记原因而非静默吞掉
      if (htmlUrl) skipped.push({ name: label || htmlUrl, url: htmlUrl, reason: '这是网页订阅（只有 htmlUrl、没有 xmlUrl 订阅源），Keepsake 只导入 RSS/Atom 源' });
      // 分组容器：无 xmlUrl 的 outline（有子项时）→ 入栈
      else if (!selfClose) stack.push(label || '');
      continue;
    }
    // 订阅项：所属分组 = 栈顶最近的非空分组名
    const group = [...stack].reverse().find(g => g) || '';
    items.push({ name: label || url, url, kind: attr('kind'), group });
    if (!selfClose) stack.push('');   // 订阅项若带子项：子项的分组不继承本订阅（栈顶空串挡住）
  }
  return { items, skipped };
}

// OPML：收所有带 xmlUrl 的 outline（含嵌套）。兼容入口——只返回订阅项。
function parseOpml(xml) {
  return parseOpmlDetailed(xml).items;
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

module.exports = { normUrl, parseBookmarksHtml, parseOpml, parseOpmlDetailed, dedupePlan };
