// MCP 服务器（2026-11-29 功能②，借鉴 Captae agent.rs/mcp.rs 治理模型，clean-room 重写）
// 形态：Keepsake.exe --mcp 被 Claude Desktop/Cursor 以 stdio spawn；一行一条 JSON-RPC 2.0
// 治理规矩（照 Captae 蓝图）：
//   - settings.json mcpOn 总开关（默认关）；mcpTools 逐工具开关（对象：工具名→false 关）
//   - 只读工具先行（library_query / subs_list / tasks_status / export_paths）；唯一写操作
//     trigger_check 通过 mcp-trigger.json 请求文件转交主进程执行（吃站点错峰闸，AI 不可能绕开）
//   - 每次调用追加审计日志 userData/mcp-calls.jsonl（谁/调什么/参数/成败/耗时）
//   - cookie/凭据永不出现在任何返回（subs_list 输出剥离 url 之外的一切敏感字段）
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { StringDecoder } = require('string_decoder');

const PROTOCOL = '2025-06-18';
const SUPPORTED = ['2025-06-18', '2025-03-26', '2024-11-05'];

// ---- 工具定义（description 给 AI 看，固定英文；title 跟界面语言是渲染层的事，stdio 模式直接英文）----
const TOOLS = [
  { name: 'library_query', readOnly: true,
    description: 'Search the local media library (archived videos/images/articles). Returns groups with file paths, sizes, and full-text hits from transcribed subtitles. Call this before asking the user to download something that may already be archived.',
    inputSchema: { type: 'object', properties: { kw: { type: 'string', description: 'keyword: matches titles, uploader names and subtitle text' }, site: { type: 'string', description: 'filter by site, e.g. bilibili / youtube / twitter' }, limit: { type: 'number', description: 'max groups returned (default 20)' } } } },
  { name: 'subs_list', readOnly: true,
    description: 'List all subscriptions with their status (paused / failed / cooldown). Read-only. Never contains credentials.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'tasks_status', readOnly: true,
    description: 'Summary of the download queue: counts by state and the most recent tasks.',
    inputSchema: { type: 'object', properties: {} } },
  { name: 'export_paths', readOnly: true,
    description: 'List concrete file paths of one library group (one uploader/creator archive), for AI tools that read local files.',
    inputSchema: { type: 'object', properties: { key: { type: 'string', description: 'group key as returned by library_query' } }, required: ['key'] } },
  { name: 'trigger_check', readOnly: false,
    description: 'Ask Keepsake to run a subscription check now (subject to per-site rate-limit spacing). Requires the Keepsake app to be running; returns whether the request was accepted. This is the ONLY write tool.',
    inputSchema: { type: 'object', properties: { subId: { type: 'string', description: 'subscription id from subs_list; empty = check all' } } } },
];

function toolVisible(settings, name) {
  if (!settings.mcpOn) return false;
  const t = settings.mcpTools;
  if (t && typeof t === 'object' && t[name] === false) return false;
  return true;
}

// ---- 审计日志 ----
function audit(userData, entry) {
  try {
    const f = path.join(userData, 'mcp-calls.jsonl');
    try { if (fs.statSync(f).size > 1024 * 1024) { try { fs.unlinkSync(f + '.1'); } catch (e) {} fs.renameSync(f, f + '.1'); } } catch (e) {}
    fs.appendFileSync(f, JSON.stringify({ at: Date.now(), ...entry }) + '\n');
  } catch (e) {}
}

// ---- 数据读取（全部只读文件/模块，不碰引擎子进程）----
function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf-8')); } catch (e) { return null; }
}

function loadLibrary(userData) {
  const settings = readJsonSafe(path.join(userData, 'settings.json')) || {};
  const outDir = settings.outDir;
  if (!outDir || !fs.existsSync(outDir)) return null;
  const library = require('./library');
  const source = readJsonSafe(path.join(userData, 'source-index.json'));
  library.configure({ outDir, sourceGet: p => (source && source[p]) || null });
  return library;
}

async function toolLibraryQuery(userData, a) {
  const lib = loadLibrary(userData);
  if (!lib) return { error: 'library unavailable: no download directory configured or it does not exist' };
  const r = await lib.scan();
  const kw = String(a.kw || '').toLowerCase();
  const site = String(a.site || '').toLowerCase();
  const limit = Math.max(1, Math.min(Number(a.limit) || 20, 100));
  let docs = null;
  if (kw) {
    const ti = require('./textindex');
    const idx = readJsonSafe(path.join(userData, 'text-index.json'));
    if (idx && idx.index) {
      // P3 夜审计持久化⑤：只读工具不得写盘——readOnly 配置不自愈落盘、
      // 不隔离损坏索引（旧实现 configure 触发 atomicWrite，与主进程抢
      // 固定 tmp 且违背 readOnlyHint 承诺）
      ti.configure({ file: path.join(userData, 'text-index.json'), readOnly: true });
      try { docs = ti.search(kw, 60); } catch (e) {}
    }
  }
  const hitPaths = docs ? new Set((docs.results || docs).map ? [].concat(docs.results || docs).map(d => d.path || d) : []) : null;
  const groups = (r.groups || [])
    .filter(g => !site || String(g.site).toLowerCase() === site)
    .filter(g => !kw || String(g.uploader || '').toLowerCase().includes(kw) || (g.files || []).some(f => String(f.name).toLowerCase().includes(kw)) || (hitPaths && (g.files || []).some(f => hitPaths.has(f.path))))
    .slice(0, limit)
    .map(g => ({ key: g.key, site: g.site, uploader: g.uploader, files: (g.files || []).length, totalSizeText: g.totalSizeText || null, sample: (g.files || []).slice(0, 5).map(f => ({ name: f.name, path: f.path, sizeText: f.sizeText })) }));
  return { groups, hitsFromSubtitles: docs ? [].concat(docs.results || docs).slice(0, 20).map(d => (d && d.path) || d) : undefined };
}

function toolSubsList(userData) {
  const subs = readJsonSafe(path.join(userData, 'subs.json')) || [];
  const now = Date.now();
  return { count: subs.length, subs: subs.map(s => ({
    id: s.id, name: s.name, kind: s.kind, url: s.url ? (() => { try { const u = new URL(s.url); return u.origin + u.pathname; } catch (e) { return null; } })() : null,
    paused: !!(s.userPaused || s.paused), failStreak: s.failStreak || 0,
    knownCount: (s.known || []).length, sourceDeleted: s.sourceDeleted || 0,
    lastCheck: s.lastCheck ? new Date(s.lastCheck).toISOString() : null,
    cooldownUntil: (s._observability && s._observability.cooldownUntil > now) ? new Date(s._observability.cooldownUntil).toISOString() : null,
  })) };
}

function toolTasksStatus(userData) {
  const tasks = readJsonSafe(path.join(userData, 'tasks.json'));
  const list = Array.isArray(tasks) ? tasks : (tasks && Array.isArray(tasks.tasks) ? tasks.tasks : (tasks && Array.isArray(tasks.items) ? tasks.items : []));
  const by = {};
  for (const t of list) by[t.status || 'unknown'] = (by[t.status || 'unknown'] || 0) + 1;
  return { total: list.length, byState: by, recent: list.slice(-10).reverse().map(t => ({ title: t.title || null, status: t.status, engine: t.engine || null })) };
}

async function toolExportPaths(userData, a) {
  const lib = loadLibrary(userData);
  if (!lib) return { error: 'library unavailable' };
  const r = await lib.scan();
  const g = (r.groups || []).find(x => x.key === a.key);
  if (!g) return { error: 'group not found: ' + a.key };
  return { key: g.key, uploader: g.uploader, site: g.site, paths: (g.files || []).map(f => f.path) };
}

// 写操作经请求文件转交主进程（主进程轮询消费，见 main.js mcpTriggerPoll）
// P3 trigger 覆盖：旧实现单文件 mcp-trigger.json，消费轮询（30s）前连发两次
// trigger_check，后一次覆盖前一次，前一订阅的检查请求静默丢失却都回报
// accepted。改为队列目录 mcp-triggers/，每请求一个 nonce 文件，消费端按
// 时间序逐个取；队列上限 20，满了如实报错不覆盖。
const TRIGGER_DIR = 'mcp-triggers';
const TRIGGER_QUEUE_MAX = 20;
let _triggerSeq = 0;   // 同毫秒连发的进程内序号（文件名排序即入队序）
function triggerQueueFiles(userData) {
  const dir = path.join(userData, TRIGGER_DIR);
  let names = [];
  try { names = fs.readdirSync(dir).filter(n => /^(\d+-\d+-\d+-)?[0-9a-f]{32}\.json$/i.test(n)); } catch (e) {}
  return names.map(n => {
    const f = path.join(dir, n);
    let at = 0;
    try { at = Number(JSON.parse(fs.readFileSync(f, 'utf-8')).at) || 0; } catch (e) {}
    if (!at) { try { at = fs.statSync(f).mtimeMs; } catch (e) {} }
    return { f, at };
  }).sort((x, y) => (x.f < y.f ? -1 : x.f > y.f ? 1 : 0));   // 文件名时间序前缀即入队序
}
function toolTriggerCheck(userData, a) {
  const settings = readJsonSafe(path.join(userData, 'settings.json')) || {};
  if (!toolVisible(settings, 'trigger_check')) return { error: 'trigger_check disabled by user settings' };
  if (triggerQueueFiles(userData).length >= TRIGGER_QUEUE_MAX)
    return { error: 'trigger queue full (' + TRIGGER_QUEUE_MAX + ' pending); the Keepsake app may not be running' };
  const req = { subId: a.subId ? String(a.subId) : null, at: Date.now(), nonce: crypto.randomBytes(16).toString('hex') };
  const dir = path.join(userData, TRIGGER_DIR);
  fs.mkdirSync(dir, { recursive: true });
  const f = path.join(dir, String(req.at).padStart(15, '0') + '-' + String(++_triggerSeq).padStart(6, '0') + '-' + process.pid + '-' + req.nonce + '.json');   // 时间+序号前缀：同毫秒连发也按序消费
  const tmp = f + '.tmp-' + process.pid;
  fs.writeFileSync(tmp, JSON.stringify(req), { mode: 0o600 });
  fs.renameSync(tmp, f);
  try { fs.chmodSync(f, 0o600); } catch (e) {}
  return { accepted: 'queued', note: 'request queued; the Keepsake app re-validates switches/subscription and consumes requests in order (min 60s apart, checks respect per-site spacing). If nothing happens, the app is probably not running.' };
}

// 3.3 trigger 消费复核（主进程调用）：总开关/逐工具/subId 存在/nonce+时间戳（超 2 分钟丢弃）/
// nonce 重放/最小间隔 60s；无论成败都取走请求文件并审计。state 由主进程持有（newTriggerState）。
function newTriggerState() { return { seenNonces: new Set(), lastAt: 0 }; }
function consumeTrigger(userData, opts = {}) {
  const now = opts.now || Date.now();
  const state = opts.state || newTriggerState();
  // 队列目录取最旧一个；兼容旧版单文件 mcp-trigger.json（升级前残留请求）
  const queued = triggerQueueFiles(userData);
  const legacy = path.join(userData, 'mcp-trigger.json');
  const f = queued.length ? queued[0].f : (fs.existsSync(legacy) ? legacy : null);
  if (!f) return { ok: false, reason: 'no-request', empty: true };
  let req = null;
  try { req = JSON.parse(fs.readFileSync(f, 'utf-8')); } catch (e) {}
  // P3：最小间隔内不取走请求——旧实现间隔命中直接 deny 并删文件，排队中的
  // 第二个请求被当频繁触发丢弃。间隔未到保留文件，下轮轮询（30s）再消费；
  // 过期判定在间隔判定之前，超 2 分钟的仍按过期丢弃不无限保留。
  const reqAt = req && Number(req.at) || 0;
  if (reqAt && now - reqAt <= 2 * 60 * 1000 && state.lastAt && now - state.lastAt < 60 * 1000)
    return { ok: false, reason: '触发间隔未到，请求保留待下轮消费', empty: true, deferred: true };
  try { fs.unlinkSync(f); } catch (e) {}   // 先取走：坏请求也不留着反复消费
  const deny = (reason) => { audit(userData, { tool: 'trigger_check', status: 'denied', reason }); return { ok: false, reason }; };
  if (!req || typeof req !== 'object') return deny('请求格式错误');
  const settings = opts.settings || readJsonSafe(path.join(userData, 'settings.json')) || {};
  if (!settings.mcpOn) return deny('MCP 总开关已关闭，未执行');
  if (!toolVisible(settings, 'trigger_check')) return deny('trigger_check 已单独关闭，未执行');
  if (!req.nonce || !/^[0-9a-f]{16,128}$/i.test(String(req.nonce))) return deny('请求缺 nonce，未执行');
  if (state.seenNonces.has(req.nonce)) return deny('请求 nonce 重放，未执行');
  const at = Number(req.at) || 0;
  if (!at || now - at > 2 * 60 * 1000) return deny('请求已过期（超 2 分钟），未执行');
  if (at - now > 30 * 1000) return deny('请求时间戳在未来，未执行');
  if (state.lastAt && now - state.lastAt < 60 * 1000) return deny('触发过于频繁（最小间隔 60 秒），未执行');
  if (req.subId) {
    const subs = opts.subs || readJsonSafe(path.join(userData, 'subs.json')) || [];
    const list = Array.isArray(subs) ? subs : [];
    if (!list.some(x => String(x.id) === String(req.subId))) return deny('订阅不存在，未执行');
  }
  state.seenNonces.add(req.nonce);
  if (state.seenNonces.size > 500) state.seenNonces = new Set([...state.seenNonces].slice(-250));
  state.lastAt = now;
  audit(userData, { tool: 'trigger_check', status: 'accepted', subId: req.subId || null });
  return { ok: true, subId: req.subId || null, nonce: req.nonce };
}

async function dispatch(userData, name, args) {
  switch (name) {
    case 'library_query': return await toolLibraryQuery(userData, args || {});
    case 'subs_list': return toolSubsList(userData);
    case 'tasks_status': return toolTasksStatus(userData);
    case 'export_paths': return await toolExportPaths(userData, args || {});
    case 'trigger_check': return toolTriggerCheck(userData, args || {});
    default: return { error: 'unknown tool: ' + name };
  }
}

// ---- stdio JSON-RPC 主循环 ----
// IO 层不走 process.stdin/stdout（Windows Electron GUI 进程的 stdio 管道 write 可能静默丢失，实测）——
// 直写 fd 1 / fs.read(0) 异步循环，与 GUI 子系统无关，stdio spawn 语义下可靠
const MAX_LINE_BYTES = 1024 * 1024;
// StringDecoder 防多字节字符被分片截断；超长行整行丢弃（防内存撑爆），后续行照常
function createLineDecoder(maxBytes = MAX_LINE_BYTES) {
  const dec = new StringDecoder('utf8');
  let buf = '';
  let discarding = false;
  return {
    push(chunk) {
      buf += dec.write(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      const out = [];
      let idx;
      while ((idx = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, idx);
        buf = buf.slice(idx + 1);
        if (discarding) { discarding = false; continue; }
        if (Buffer.byteLength(line) > maxBytes) continue;
        out.push(line);
      }
      if (Buffer.byteLength(buf) > maxBytes) { buf = ''; discarding = true; }
      return out;
    },
  };
}
async function runStdio({ userData, clientName = 'unknown' }) {
  const sendRaw = s => { try { fs.writeSync(1, s); } catch (e) {} };
  const send = obj => sendRaw(JSON.stringify(obj) + '\n');
  const reply = (id, result) => send({ jsonrpc: '2.0', id, result });
  const replyErr = (id, code, message) => send({ jsonrpc: '2.0', id, error: { code, message } });

  const decoder = createLineDecoder(MAX_LINE_BYTES);
  let queue = Promise.resolve();   // 串行队列：响应顺序与请求一致，不并发跑工具
  let closed = false;
  let resolveDone = null;
  const done = new Promise(r => { resolveDone = r; });
  const handleLine = async line => {
    line = line.trim();
    if (!line) return;
    let msg;
    try { msg = JSON.parse(line); } catch (e) { return; }
    if (msg.id === undefined) return;   // notification：忽略
    const { id, method, params } = msg;
    try {
      if (method === 'initialize') {
        reply(id, { protocolVersion: SUPPORTED.includes(params && params.protocolVersion) ? params.protocolVersion : PROTOCOL, capabilities: { tools: { listChanged: false } }, serverInfo: { name: 'keepsake', version: '1.0.0' } });
      } else if (method === 'tools/list') {
        const settings2 = readJsonSafe(path.join(userData, 'settings.json')) || {};
        reply(id, { tools: TOOLS.filter(t => toolVisible(settings2, t.name)).map(t => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, annotations: { readOnlyHint: t.readOnly, destructiveHint: false } })) });
      } else if (method === 'tools/call') {
        const t0 = Date.now();
        const settings2 = readJsonSafe(path.join(userData, 'settings.json')) || {};
        const name = params && params.name;
        const tool = TOOLS.find(x => x.name === name);
        if (!tool) return replyErr(id, -32602, 'unknown tool: ' + name);
        if (!toolVisible(settings2, name)) {
          audit(userData, { client: clientName, tool: name, status: 'denied' });
          return replyErr(id, -32603, 'tool disabled by user settings');
        }
        let out;
        try { out = await dispatch(userData, name, (params && params.arguments) || {}); }
        catch (err) { out = { error: err.message }; }
        audit(userData, { client: clientName, tool: name, argKeys: params && params.arguments ? Object.keys(params.arguments) : [], status: out && out.error ? 'error' : 'ok', ms: Date.now() - t0 });
        reply(id, { content: [{ type: 'text', text: JSON.stringify(out, null, 2) }] });
      } else if (method === 'ping') {
        reply(id, {});
      } else {
        replyErr(id, -32601, 'method not found: ' + method);
      }
    } catch (err) {
      replyErr(id, -32603, err.message);
    }
  };
  const buf = Buffer.alloc(65536);
  const pump = () => {
    fs.read(0, buf, 0, buf.length, null, (err, n) => {
      if (closed) return;
      if (err || n === 0) { closed = true; resolveDone(); return; }
      for (const line of decoder.push(buf.subarray(0, n))) {
        queue = queue.then(() => handleLine(line)).catch(() => {});
      }
      pump();
    });
  };
  pump();
  return done;
}

// ---- C6 页化（2026-12-02 主理人拍板）：审计日志读取/归组纯函数（主进程 IPC 消费，可单测）----
// 全量读有上限：>maxBytes 掐头保留尾部（防 jsonl 长期增长撑爆渲染层），掐头产生的半行丢弃
function readLogSlice(f, maxBytes = 5 * 1024 * 1024) {
  const fs = require('fs');
  let txt = '', truncated = false;
  try {
    const st = fs.statSync(f);
    if (st.size > maxBytes) {
      const fd = fs.openSync(f, 'r');
      const buf = Buffer.alloc(maxBytes);
      fs.readSync(fd, buf, 0, buf.length, st.size - maxBytes);
      fs.closeSync(fd);
      txt = buf.toString('utf8');
      txt = txt.slice(txt.indexOf('\n') + 1);   // 掐掉开头半行
      truncated = true;
    } else txt = fs.readFileSync(f, 'utf8');
  } catch (e) { /* 文件不存在 = AI 还没调用过 */ }
  const calls = txt.split('\n').filter(Boolean)
    .map(l => { try { return JSON.parse(l); } catch (e) { return null; } })
    .filter(Boolean).reverse();   // 最新在前
  return { calls, truncated };
}
// 按本地日期（YYYY-MM-DD）归组；组间按最新出现顺序排列，组内保持「最新在前」
function groupByDay(calls) {
  const groups = [];
  const byDay = new Map();
  for (const c of calls) {
    const d = new Date(c.at);
    const day = `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
    if (!byDay.has(day)) { byDay.set(day, { day, calls: [] }); groups.push(byDay.get(day)); }
    byDay.get(day).calls.push(c);
  }
  return groups;
}

module.exports = { TOOLS, toolVisible, runStdio, dispatch, readLogSlice, groupByDay, consumeTrigger, newTriggerState, createLineDecoder, MAX_LINE_BYTES, triggerQueueFiles, TRIGGER_QUEUE_MAX };
