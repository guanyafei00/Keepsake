// V07.1 知识库对接（kbsync）：把知识库笔记（标准 Markdown）直接推到用户自己的笔记/知识工具。
//   · Obsidian：无需 API——把知识库输出目录设为 vault 即可（main.js 的 kbDir 读 settings.kbOutDir）
//   · IMA：开放平台 https://ima.qq.com/openapi —— import_doc 建笔记 → add_knowledge 入知识库
//         鉴权头 ima-openapi-clientid / ima-openapi-apikey（ima.qq.com/agent-interface 申请）
//   · Notion：API https://api.notion.com —— POST /v1/pages 在父页面下建子页（token 为 Integration token）
//   · 导出 zip：store 模式 zip（不压缩）自实现，零第三方依赖，供手动导入其它工具
// 设计：纯函数 + 可注入 fetchImpl（单测离线）；网络失败一律 {ok:false, reason} 不抛炸。
'use strict';

// ---------- 通用 ----------
const IMA_BASE = 'https://ima.qq.com';
const NOTION_BASE = 'https://api.notion.com';
const NOTION_VERSION = '2022-06-28';
const NOTION_BLOCKS_PER_REQ = 100;   // Notion API 单次 children 上限
const RICH_TEXT_MAX = 2000;          // Notion rich_text 单段上限

function netErr(e) { return '网络错误：' + String(e && e.message || e).slice(0, 200); }

// 请求超时：15 秒（外部 API 挂起时不让生成/整理流程无限等）
function reqSignal() { try { return (typeof AbortSignal !== 'undefined' && AbortSignal.timeout) ? AbortSignal.timeout(15000) : undefined; } catch (e) { return undefined; } }

// 去 YAML frontmatter（--- ... ---），返回正文
function stripFrontmatter(md) {
  const s = String(md || '');
  if (!/^---\r?\n/.test(s)) return s;
  const end = s.indexOf('\n---', 4);
  if (end < 0) return s;
  let p = s.indexOf('\n', end + 4);
  if (p < 0) return '';
  return s.slice(p + 1).replace(/^\r?\n/, '');
}

// 从笔记 frontmatter 取 title（JSON 字符串形式）；取不到返回 ''
function titleFromMarkdown(md) {
  const s = String(md || '');
  const m = /^---\r?\n[\s\S]*?\r?\ntitle:\s*(.+)\r?\n[\s\S]*?\r?\n---/.exec(s);
  if (!m) return '';
  try { return String(JSON.parse(m[1].trim()) || ''); } catch (e) { return m[1].trim().replace(/^["']|["']$/g, ''); }
}

// ---------- IMA 开放平台 ----------
function imaCode(j) { return j && (j.retcode !== undefined ? j.retcode : j.code); }
function imaMsg(j) { return String((j && (j.errmsg || j.msg)) || '未知错误').slice(0, 200); }

async function imaPost(apiPath, body, { clientId, apiKey, fetchImpl }) {
  const f = fetchImpl || globalThis.fetch;
  let res;
  try {
    res = await f(IMA_BASE + apiPath, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'ima-openapi-clientid': String(clientId || ''), 'ima-openapi-apikey': String(apiKey || '') },
      body: JSON.stringify(body || {}),
      ...(reqSignal() ? { signal: reqSignal() } : {}),
    });
  } catch (e) { return { ok: false, reason: netErr(e) }; }
  let j = null;
  try { j = await res.json(); } catch (e) { return { ok: false, reason: '响应解析失败（HTTP ' + res.status + '）' }; }
  const code = imaCode(j);
  if (code !== 0 && code !== '0') {
    return { ok: false, reason: imaMsg(j) + (code !== undefined ? '（code ' + code + '）' : '') };
  }
  return { ok: true, data: (j && j.data) || {} };
}

// 测试连接：拉「可添加的知识库列表」（返回 kbs 供 UI 选择知识库 ID）
async function imaTest({ clientId, apiKey, fetchImpl }) {
  if (!clientId || !apiKey) return { ok: false, reason: '未填写 Client ID 或 API Key' };
  const r = await imaPost('/openapi/wiki/v1/get_addable_knowledge_base_list', { cursor: '', limit: 50 }, { clientId, apiKey, fetchImpl });
  if (!r.ok) return r;
  const d = r.data || {};
  const list = d.addable_knowledge_base_list || d.knowledge_base_list || d.list || [];
  return { ok: true, kbs: (Array.isArray(list) ? list : []).map(x => ({ id: String(x.id || ''), name: String(x.name || '') })).filter(x => x.id) };
}

// 推送单篇笔记：import_doc（建笔记）→ add_knowledge（media_type=11 笔记入知识库）
async function imaPushNote({ clientId, apiKey, kbId, folderId, title, markdown, fetchImpl }) {
  if (!clientId || !apiKey) return { ok: false, reason: 'IMA 未配置 Client ID / API Key' };
  if (!kbId) return { ok: false, reason: 'IMA 未配置知识库 ID' };
  const t = String(title || '未命名').slice(0, 200);
  const content = '# ' + t + '\n\n' + String(markdown || '');
  const imp = await imaPost('/openapi/note/v1/import_doc', { content_format: 1, content }, { clientId, apiKey, fetchImpl });
  if (!imp.ok) return imp;
  const d = imp.data || {};
  const noteId = String(d.note_id || d.content_id || (d.note_info && d.note_info.content_id) || d.id || '');
  if (!noteId) return { ok: false, reason: 'IMA 未返回笔记 ID（import_doc 响应异常）' };
  const body = { media_type: 11, title: t, knowledge_base_id: String(kbId), note_info: { content_id: noteId } };
  if (folderId) body.folder_id = String(folderId);
  const add = await imaPost('/openapi/wiki/v1/add_knowledge', body, { clientId, apiKey, fetchImpl });
  if (!add.ok) return add;
  const ad = add.data || {};
  return { ok: true, noteId, mediaId: String(ad.media_id || ad.mediaId || '') };
}

// ---------- Notion ----------
// 页面 ID 解析：支持 32 位裸 hex / 带横线 UUID / 页面链接（Notion 链接尾 32 位 hex）
function parseNotionPageId(input) {
  const s = String(input || '').trim();
  if (!s) return '';
  const m = s.match(/([0-9a-f]{8}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{4}-?[0-9a-f]{12})/i);
  if (!m) return '';
  const h = m[1].replace(/-/g, '').toLowerCase();
  return h.slice(0, 8) + '-' + h.slice(8, 12) + '-' + h.slice(12, 16) + '-' + h.slice(16, 20) + '-' + h.slice(20, 32);
}

async function notionReq(apiPath, { method = 'GET', token, body, fetchImpl }) {
  const f = fetchImpl || globalThis.fetch;
  let res;
  try {
    res = await f(NOTION_BASE + apiPath, {
      method,
      headers: { 'Authorization': 'Bearer ' + String(token || ''), 'Notion-Version': NOTION_VERSION, 'Content-Type': 'application/json' },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      ...(reqSignal() ? { signal: reqSignal() } : {}),
    });
  } catch (e) { return { ok: false, reason: netErr(e) }; }
  let j = null;
  try { j = await res.json(); } catch (e) { return { ok: false, reason: '响应解析失败（HTTP ' + res.status + '）' }; }
  if (!res.ok) {
    const msg = (j && (j.message || j.code)) || ('HTTP ' + res.status);
    return { ok: false, reason: String(msg).slice(0, 200) };
  }
  return { ok: true, data: j || {} };
}

async function notionTest({ token, parentId, fetchImpl }) {
  if (!token) return { ok: false, reason: '未填写 Notion Integration Token' };
  const me = await notionReq('/v1/users/me', { token, fetchImpl });
  if (!me.ok) return me;
  const name = String((me.data && (me.data.name || (me.data.bot && me.data.bot.owner && me.data.bot.owner.workspace_name))) || '');
  if (parentId) {
    const pid = parseNotionPageId(parentId);
    if (!pid) return { ok: false, reason: '父页面 ID 无法识别（请粘贴 Notion 页面链接或 32 位 ID）' };
    const p = await notionReq('/v1/pages/' + pid, { token, fetchImpl });
    if (!p.ok) return { ok: false, reason: 'Token 有效，但父页面不可访问（请把目标页面共享给该 Integration）：' + p.reason };
  }
  return { ok: true, name };
}

function rt(content) {
  // 单段 rich_text 内容切到 2000 字符上限
  const out = [];
  const s = String(content || '');
  for (let i = 0; i < s.length; i += RICH_TEXT_MAX) out.push({ type: 'text', text: { content: s.slice(i, i + RICH_TEXT_MAX) } });
  if (!out.length) out.push({ type: 'text', text: { content: '' } });
  return out;
}

// Markdown → Notion blocks（标题/列表/代码/引用/段落；frontmatter 跳过）
function mdToNotionBlocks(markdown) {
  const lines = stripFrontmatter(markdown).split(/\r?\n/);
  const blocks = [];
  let inCode = false, codeBuf = [], codeLang = '';
  const flushCode = () => {
    if (!codeBuf.length) return;
    const text = codeBuf.join('\n');
    blocks.push({ object: 'block', type: 'code', code: { rich_text: rt(text), language: notionLang(codeLang) } });
    codeBuf = []; codeLang = '';
  };
  for (const raw of lines) {
    const line = raw.replace(/\r$/, '');
    const fence = /^\s*```(.*)$/.exec(line);
    if (fence) {
      if (!inCode) { inCode = true; codeLang = (fence[1] || '').trim(); codeBuf = []; }
      else { flushCode(); inCode = false; }
      continue;
    }
    if (inCode) { codeBuf.push(line); continue; }
    if (!line.trim()) continue;
    let m;
    if ((m = /^###\s+(.*)$/.exec(line))) blocks.push({ object: 'block', type: 'heading_3', heading_3: { rich_text: rt(m[1]) } });
    else if ((m = /^##\s+(.*)$/.exec(line))) blocks.push({ object: 'block', type: 'heading_2', heading_2: { rich_text: rt(m[1]) } });
    else if ((m = /^#\s+(.*)$/.exec(line))) blocks.push({ object: 'block', type: 'heading_1', heading_1: { rich_text: rt(m[1]) } });
    else if ((m = /^\s*[-*]\s+(.*)$/.exec(line))) blocks.push({ object: 'block', type: 'bulleted_list_item', bulleted_list_item: { rich_text: rt(m[1]) } });
    else if ((m = /^\s*\d+[.)]\s+(.*)$/.exec(line))) blocks.push({ object: 'block', type: 'numbered_list_item', numbered_list_item: { rich_text: rt(m[1]) } });
    else if ((m = /^\s*>\s?(.*)$/.exec(line))) {
      if (m[1].trim()) blocks.push({ object: 'block', type: 'quote', quote: { rich_text: rt(m[1]) } });
    } else blocks.push({ object: 'block', type: 'paragraph', paragraph: { rich_text: rt(line) } });
  }
  if (inCode) flushCode();
  return blocks;
}

// Notion code language 枚举兜底：不认识的一律 plain text
const NOTION_LANGS = new Set(['abap', 'arduino', 'bash', 'basic', 'c', 'clojure', 'coffeescript', 'c++', 'c#', 'css', 'dart', 'diff', 'docker', 'elixir', 'elm', 'erlang', 'flow', 'fortran', 'f#', 'gherkin', 'glsl', 'go', 'graphql', 'groovy', 'haskell', 'html', 'java', 'javascript', 'json', 'julia', 'kotlin', 'latex', 'less', 'lisp', 'livescript', 'lua', 'makefile', 'markdown', 'markup', 'matlab', 'mermaid', 'nix', 'objective-c', 'ocaml', 'pascal', 'perl', 'php', 'plain text', 'powershell', 'prolog', 'protobuf', 'python', 'r', 'reason', 'ruby', 'rust', 'sass', 'scala', 'scheme', 'scss', 'shell', 'solidity', 'sql', 'swift', 'typescript', 'vb.net', 'verilog', 'vhdl', 'visual basic', 'webassembly', 'xml', 'yaml', 'java/c/c#/c++']);
function notionLang(lang) {
  const l = String(lang || '').trim().toLowerCase();
  const alias = { js: 'javascript', ts: 'typescript', py: 'python', sh: 'bash', shell: 'shell', yml: 'yaml', md: 'markdown', 'c++': 'c++' };
  const v = alias[l] || l;
  return NOTION_LANGS.has(v) ? v : 'plain text';
}

// 推送单篇笔记到 Notion：建子页面（首页最多 100 块）+ 超量分页追加
async function notionPushNote({ token, parentId, title, markdown, fetchImpl }) {
  if (!token) return { ok: false, reason: 'Notion 未配置 Integration Token' };
  const pid = parseNotionPageId(parentId);
  if (!pid) return { ok: false, reason: 'Notion 父页面 ID 无法识别' };
  const blocks = mdToNotionBlocks(markdown);
  const t = String(title || '未命名').slice(0, 200);
  const body = {
    parent: { page_id: pid },
    properties: { title: { title: [{ type: 'text', text: { content: t.slice(0, RICH_TEXT_MAX) } }] } },
    children: blocks.slice(0, NOTION_BLOCKS_PER_REQ),
  };
  const r = await notionReq('/v1/pages', { method: 'POST', token, body, fetchImpl });
  if (!r.ok) return r;
  const pageId = String((r.data && r.data.id) || '');
  const url = String((r.data && r.data.url) || '');
  for (let i = NOTION_BLOCKS_PER_REQ; i < blocks.length; i += NOTION_BLOCKS_PER_REQ) {
    const ap = await notionReq('/v1/blocks/' + pageId + '/children', { method: 'PATCH', token, body: { children: blocks.slice(i, i + NOTION_BLOCKS_PER_REQ) }, fetchImpl });
    if (!ap.ok) return { ok: false, reason: '页面已创建，但追加正文失败：' + ap.reason, pageId, url };
  }
  return { ok: true, pageId, url };
}

// ---------- zip（store 不压缩，零依赖；UTF-8 文件名） ----------
let _crcTable = null;
function crc32(buf) {
  if (!_crcTable) {
    _crcTable = new Uint32Array(256);
    for (let n = 0; n < 256; n++) {
      let c = n;
      for (let k = 0; k < 8; k++) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
      _crcTable[n] = c >>> 0;
    }
  }
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) crc = (_crcTable[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8)) >>> 0;
  return (crc ^ 0xffffffff) >>> 0;
}

function dosTime(d = new Date()) {
  const time = ((d.getHours() & 0x1f) << 11) | ((d.getMinutes() & 0x3f) << 5) | ((d.getSeconds() >> 1) & 0x1f);
  const date = (((d.getFullYear() - 1980) & 0x7f) << 9) | (((d.getMonth() + 1) & 0xf) << 5) | (d.getDate() & 0x1f);
  return { time, date };
}

function zipStore(files, fixedDate) {
  const locals = [], centrals = [];
  let offset = 0;
  const { time, date } = dosTime(fixedDate instanceof Date ? fixedDate : new Date());
  for (const f of files) {
    const name = Buffer.from(String(f.name || '').replace(/\\/g, '/'), 'utf8');
    const data = Buffer.isBuffer(f.data) ? f.data : Buffer.from(String(f.data || ''), 'utf8');
    const crc = crc32(data);
    const lh = Buffer.alloc(30);
    lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(0x0800, 6);
    lh.writeUInt16LE(0, 8); lh.writeUInt16LE(time, 10); lh.writeUInt16LE(date, 12);
    lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(data.length, 18); lh.writeUInt32LE(data.length, 22);
    lh.writeUInt16LE(name.length, 26); lh.writeUInt16LE(0, 28);
    locals.push(lh, name, data);
    const ch = Buffer.alloc(46);
    ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6); ch.writeUInt16LE(0x0800, 8);
    ch.writeUInt16LE(0, 10); ch.writeUInt16LE(time, 12); ch.writeUInt16LE(date, 14);
    ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(data.length, 20); ch.writeUInt32LE(data.length, 24);
    ch.writeUInt16LE(name.length, 28); ch.writeUInt16LE(0, 30); ch.writeUInt16LE(0, 32);
    ch.writeUInt16LE(0, 34); ch.writeUInt16LE(0, 36); ch.writeUInt32LE(0, 38); ch.writeUInt32LE(offset, 42);
    centrals.push(ch, name);
    offset += 30 + name.length + data.length;
  }
  const cd = Buffer.concat(centrals);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); eocd.writeUInt16LE(0, 4); eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(files.length, 8); eocd.writeUInt16LE(files.length, 10);
  eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16); eocd.writeUInt16LE(0, 20);
  return Buffer.concat([...locals, cd, eocd]);
}

// 读回 store zip（自校验/测试用）：按中央目录遍历并还原各条目
function readZipStore(buf) {
  const eocdPos = buf.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  if (eocdPos < 0) throw new Error('不是 zip（缺 EOCD）');
  const count = buf.readUInt16LE(eocdPos + 10);
  let p = buf.readUInt32LE(eocdPos + 16);
  const out = [];
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error('中央目录签名错');
    const method = buf.readUInt16LE(p + 10);
    const csize = buf.readUInt32LE(p + 20);
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    const off = buf.readUInt32LE(p + 42);
    const name = buf.slice(p + 46, p + 46 + nameLen).toString('utf8');
    p += 46 + nameLen + extraLen + commentLen;
    const lnameLen = buf.readUInt16LE(off + 26), lextraLen = buf.readUInt16LE(off + 28);
    const dataStart = off + 30 + lnameLen + lextraLen;
    const data = buf.slice(dataStart, dataStart + csize);
    if (method !== 0) throw new Error('仅支持 store（method 0）');
    out.push({ name, data });
  }
  return out;
}

module.exports = {
  stripFrontmatter, titleFromMarkdown,
  imaTest, imaPushNote,
  parseNotionPageId, notionTest, notionPushNote, mdToNotionBlocks,
  crc32, zipStore, readZipStore,
  IMA_BASE, NOTION_BASE, NOTION_VERSION,
};
