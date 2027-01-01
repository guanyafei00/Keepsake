// V09-01 移动只读/本地 Web 服务（默认关闭；Bearer token 认证；只读 API；路径白名单）
// 设计口径：
//   - 默认 mobileServerOn=false，设置页显式开启；绑定地址 mobileBind='loopback'（仅 127.0.0.1，默认）/ 'lan'（0.0.0.0，局域网）。
//   - 认证：mobileToken（settings 只存 sha256 哈希 + 创建时间）；请求带 Authorization: Bearer <t> 或 ?token=<t>。
//     开启服务时若无 token 自动生成（明文只在生成那一刻经 IPC 返回给设置页显示一次，之后不可取回，只能重置）。
//   - 只读：仅 GET（其余 405）；端点 /api/health（匿名只回 {ok:true}）/api/library /api/meta /api/text /api/media（全部需认证）。
//   - 路径安全：任何 path 参数 resolve 后必须落在下载目录（outDir）内，否则 403；/api/text 另有扩展名白名单（文本稿/字幕/笔记/归档）。
//   - /api/media 支持 HTTP Range（206 分段），供手机端播放器拖动进度。
// 照抄 bridge.js 的 start/stop/端口冲突重试/哈希落盘惯例。
'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_PORT = 9460;
const PORT_TRIES = 10;
const TEXT_MAX_BYTES = 2 * 1024 * 1024;     // /api/text 单次响应上限
const LIBRARY_MAX_FILES = 2000;             // /api/library 列表截断
const TEXT_EXT_OK = new Set(['.md', '.txt', '.srt', '.vtt', '.ass', '.ssa', '.lrc', '.json', '.csv', '.comments.md']);
// 只读端壳页（V09-02）：单文件自包含（无外部资源），匿名可取（壳内无任何数据，全部数据走鉴权 API）
const SHELL_PATH = path.join(__dirname, '..', 'static', 'mobile.html');
let _shellCache = null;
function shellHtml() {
  try {
    const st = fs.statSync(SHELL_PATH);
    if (!_shellCache || _shellCache.mtime !== st.mtimeMs) _shellCache = { buf: fs.readFileSync(SHELL_PATH), mtime: st.mtimeMs };
    return _shellCache.buf;
  } catch (e) { return null; }
}
const MEDIA_EXT = { '.mp4': 'video/mp4', '.webm': 'video/webm', '.mkv': 'video/x-matroska', '.m4a': 'audio/mp4', '.mp3': 'audio/mpeg', '.flac': 'audio/flac', '.wav': 'audio/wav', '.jpg': 'image/jpeg', '.jpeg': 'image/jpeg', '.png': 'image/png', '.webp': 'image/webp', '.gif': 'image/gif', '.cbz': 'application/zip', '.epub': 'application/epub+zip' };
// 魔数嗅探优先（扩展名可能不可信），与 main.js ksimg 口径一致
function sniffMime(head) {
  if (!head || head.length < 12) return '';
  if (head[0] === 0xFF && head[1] === 0xD8) return 'image/jpeg';
  if (head[0] === 0x89 && head[1] === 0x50 && head[2] === 0x4E && head[3] === 0x47) return 'image/png';
  if (head[8] === 0x57 && head[9] === 0x45 && head[10] === 0x42 && head[11] === 0x50) return 'image/webp';
  if (head[0] === 0x47 && head[1] === 0x49 && head[2] === 0x46) return 'image/gif';
  return '';
}

let _cfg = null;      // { getSettings, setSettings, log, outDirOf, libraryScan, version }
let _srv = null, _port = 0, _starting = null;
const sha256hex = v => crypto.createHash('sha256').update(String(v)).digest('hex');

function configure(c) { _cfg = c || _cfg; }
function cfgOk() { return !!(_cfg && _cfg.getSettings && _cfg.setSettings && _cfg.outDirOf); }

function reply(res, status, obj, extraHeaders) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, { 'Content-Type': 'application/json; charset=utf-8', 'Content-Length': body.length, ...(extraHeaders || {}) });
  res.end(body);
}

// token 匹配：constant-time 比较（防时序侧信道）
function tokenOk(provided, stored) {
  if (!provided || !stored || !stored.hash) return false;
  const a = Buffer.from(sha256hex(provided));
  const b = Buffer.from(String(stored.hash));
  return a.length === b.length && crypto.timingSafeEqual(a, b);
}
function extractToken(req, u) {
  const h = req.headers.authorization || '';
  const m = /^Bearer\s+(.+)$/i.exec(String(h).trim());
  if (m) return m[1].trim();
  return (u && u.searchParams.get('token')) || '';
}

async function resolveInside(rawPath) {
  const outDir = path.resolve(String(_cfg.outDirOf() || ''));
  if (!rawPath) return null;
  const real = path.resolve(String(rawPath));
  if (!real.toLowerCase().startsWith(outDir.toLowerCase() + path.sep)) return null;
  // 词法检查不够：outDir 内的符号链接/junction 可指向库外——realpath 后仍须落在 outDir 内
  // （请求方是网络客户端，路径参数不可信；库内正常文件不受影响）
  try {
    const [rp, ro] = await Promise.all([fs.promises.realpath(real), fs.promises.realpath(outDir)]);
    if (!rp.toLowerCase().startsWith(ro.toLowerCase() + path.sep)) return null;
  } catch (e) { /* 不存在：留给上层 stat 404，词法路径照常返回 */ }
  return real;
}

async function handle(req, res) {
  const u = new URL(req.url, 'http://x');
  // health 探活放行 GET/HEAD（惯例；Node 对 HEAD 自动丢弃响应体）
  if (u.pathname === '/api/health' && (req.method === 'GET' || req.method === 'HEAD')) {
    return reply(res, 200, { ok: true, service: 'keepsake-mobile' });
  }
  if (req.method !== 'GET') return reply(res, 405, { ok: false, error: '只读服务仅支持 GET' });
  // 只读端壳页：匿名可取（壳内无数据；JS 全部走鉴权 API）
  if (u.pathname === '/' || u.pathname === '/index.html') {
    const sh = shellHtml();
    if (!sh) return reply(res, 500, { ok: false, error: '壳页缺失（static/mobile.html）' });
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8', 'Content-Length': sh.length, 'Cache-Control': 'no-cache' });
    return void res.end(sh);
  }
  const s = _cfg.getSettings();
  if (!tokenOk(extractToken(req, u), s.mobileToken)) {
    return reply(res, 401, { ok: false, error: 'unauthorized（缺少或无效的访问令牌）' });
  }
  try {
    if (u.pathname !== '/api/library' && u.pathname !== '/api/meta' && u.pathname !== '/api/text' && u.pathname !== '/api/media') {
      return reply(res, 404, { ok: false, error: 'unknown endpoint' });
    }
    if (u.pathname === '/api/library') {
      const r = _cfg.libraryScan ? await _cfg.libraryScan({}) : null;
      const groups = (r && r.groups || []).map(g => ({
        site: g.site, uploader: g.uploader,
        files: (g.files || []).slice(0, LIBRARY_MAX_FILES).map(f => ({ path: f.path, name: f.name, kind: f.kind, size: f.size, mtime: f.mtime })),
        truncated: (g.files || []).length > LIBRARY_MAX_FILES,
      }));
      return reply(res, 200, { ok: true, version: String(_cfg.version || ''), groups });
    }
    const p = u.searchParams.get('path');
    const inside = await resolveInside(p);
    if (!inside) return reply(res, 403, { ok: false, error: 'path 不在媒体库内或缺失' });
    if (u.pathname === '/api/meta') {
      let st = null;
      try { st = await fs.promises.stat(inside); } catch (e) { return reply(res, 404, { ok: false, error: '文件不存在' }); }
      return reply(res, 200, { ok: true, path: inside, size: st.size, mtimeMs: st.mtimeMs, isFile: st.isFile() });
    }
    if (u.pathname === '/api/text') {
      const ext = path.extname(inside).toLowerCase();
      const stemExt = path.extname(path.basename(inside, path.extname(inside))).toLowerCase();
      if (!TEXT_EXT_OK.has(ext) && !(stemExt && TEXT_EXT_OK.has(stemExt + ext))) {   // 兼容 .comments.md 双扩展
        return reply(res, 403, { ok: false, error: '该扩展名不允许读取（仅文本稿/字幕/笔记/归档类）' });
      }
      let st = null;
      try { st = await fs.promises.stat(inside); } catch (e) { return reply(res, 404, { ok: false, error: '文件不存在' }); }
      if (st.size > TEXT_MAX_BYTES) return reply(res, 413, { ok: false, error: '文本超过 ' + TEXT_MAX_BYTES + ' 字节上限' });
      const buf = await fs.promises.readFile(inside);
      const body = Buffer.from(buf);
      res.writeHead(200, { 'Content-Type': 'text/plain; charset=utf-8', 'Content-Length': body.length, 'Access-Control-Allow-Origin': '*' });
      return void res.end(body);
    }
    if (u.pathname === '/api/media') {
      let st = null;
      try { st = await fs.promises.stat(inside); } catch (e) { return reply(res, 404, { ok: false, error: '文件不存在' }); }
      if (!st.isFile()) return reply(res, 404, { ok: false, error: '不是文件' });
      const head = Buffer.alloc(16);
      const fh = await fs.promises.open(inside, 'r');
      await fh.read(head, 0, 16, 0).finally(() => fh.close());
      const ct = sniffMime(head) || MEDIA_EXT[path.extname(inside).toLowerCase()] || 'application/octet-stream';
      const m = /^bytes=(\d*)-(\d*)$/.exec(String(req.headers.range || '').trim());
      const CORS = { 'Access-Control-Allow-Origin': '*', 'Accept-Ranges': 'bytes', 'Cache-Control': 'no-cache' };
      if (m && (m[1] !== '' || m[2] !== '')) {
        let sPos, ePos;
        if (m[1] === '') { const n = parseInt(m[2], 10); if (!n) return reply(res, 416, { ok: false, error: 'Range 无效' }); sPos = Math.max(0, st.size - n); ePos = st.size - 1; }
        else { sPos = parseInt(m[1], 10); if (sPos >= st.size) return reply(res, 416, { ok: false, error: 'Range 起点越界' }); ePos = m[2] === '' ? st.size - 1 : Math.min(parseInt(m[2], 10), st.size - 1); }
        if (ePos < sPos) return reply(res, 416, { ok: false, error: 'Range 无效' });
        const len = ePos - sPos + 1;
        // 流式回传（createReadStream start/end）：bytes=0- 的「整文件区间」不再整块进内存
        res.writeHead(206, { 'Content-Type': ct, 'Content-Length': len, 'Content-Range': `bytes ${sPos}-${ePos}/${st.size}`, ...CORS });
        const rs = fs.createReadStream(inside, { start: sPos, end: ePos });
        rs.on('error', () => { try { res.destroy(); } catch (e2) {} });
        return void rs.pipe(res);
      }
      // 无 Range：全量流式（不 readFile——2GB 视频全量入内存会爆）
      res.writeHead(200, { 'Content-Type': ct, 'Content-Length': st.size, ...CORS });
      const rs = fs.createReadStream(inside);
      rs.on('error', () => { try { res.destroy(); } catch (e2) {} });
      return void rs.pipe(res);
    }
  } catch (e) {
    return reply(res, 500, { ok: false, error: String((e && e.message) || e).slice(0, 160) });
  }
}

/** 生成新访问令牌（明文只返回一次；settings 只存哈希）。 */
function renewToken() {
  if (!cfgOk()) return { ok: false, reason: 'mobile server 未配置' };
  const token = crypto.randomBytes(24).toString('base64url');
  const sr = _cfg.setSettings({ mobileToken: { hash: sha256hex(token), at: Date.now() } });
  if (sr && sr._saveOk === false) return { ok: false, reason: '令牌保存失败：' + (sr._saveError || '磁盘写入失败') };
  return { ok: true, token };
}

function start() {
  if (_starting) return _starting;
  _starting = new Promise((resolve) => {
    if (_srv) return resolve({ ok: true, port: _port, reused: true });
    if (!cfgOk()) return resolve({ ok: false, reason: 'mobile server 未配置（configure 缺回调）' });
    const s = _cfg.getSettings();
    if (!s.mobileServerOn) return resolve({ ok: false, reason: '未开启（默认关闭，设置页开启后生效）' });
    // 不自动生成令牌：自动生成的明文用户看不到（settings 只存哈希），等于无法认证。
    // 必须经设置页 renewToken（明文显示一次）后才能开启。
    if (!s.mobileToken || !s.mobileToken.hash) return resolve({ ok: false, reason: '还没有访问令牌——请先在设置页点「生成新令牌」再开启' });
    const bind = s.mobileBind === 'lan' ? '0.0.0.0' : '127.0.0.1';
    let port = Number(s.mobilePort) || DEFAULT_PORT;
    let tries = 0;
    const tryListen = () => {
      const srv = http.createServer((req, res) => {
        handle(req, res).catch(e => { try { reply(res, 500, { ok: false, error: String((e && e.message) || e).slice(0, 120) }); } catch (e2) {} });
      });
      srv.timeout = 20000;
      srv.on('error', (e) => {
        if (e && e.code === 'EADDRINUSE' && tries < PORT_TRIES) { tries++; port++; setTimeout(tryListen, 50); }
        else resolve({ ok: false, reason: '端口监听失败: ' + String((e && e.code) || e) });
      });
      srv.listen(port, bind, () => {
        _srv = srv; _port = port;
        try { _cfg.setSettings({ mobilePort: port }); } catch (e) {}
        if (_cfg.log) { try { _cfg.log('mobile', '移动只读服务已监听 ' + bind + ':' + port); } catch (e2) {} }
        resolve({ ok: true, port, bind });
      });
    };
    tryListen();
  }).finally(() => { _starting = null; });
  return _starting;
}

async function stop() {
  // 竞态防护：start 还在监听途中就收到 stop（用户快速开关切换 / setBind 重启）——
  // 必须等 start 落定后再关，否则 listen 回调稍后把 _srv 设回去，留下幽灵服务
  if (_starting) { try { await _starting; } catch (e) {} }
  return new Promise((resolve) => {
    if (!_srv) return resolve({ ok: true });
    const srv = _srv; _srv = null; _port = 0;
    srv.close(() => resolve({ ok: true }));
    setTimeout(() => { try { srv.closeAllConnections && srv.closeAllConnections(); } catch (e) {} resolve({ ok: true }); }, 500).unref();
  });
}

function state() {
  const s = _cfg ? _cfg.getSettings() : {};
  return {
    on: !!s.mobileServerOn,
    running: !!_srv,
    port: _port || Number(s.mobilePort) || DEFAULT_PORT,
    bind: s.mobileBind === 'lan' ? 'lan' : 'loopback',
    hasToken: !!(s.mobileToken && s.mobileToken.hash),
    tokenAt: (s.mobileToken && s.mobileToken.at) || 0,
  };
}

module.exports = { configure, start, stop, state, renewToken, tokenOk, resolveInside, sniffMime, TEXT_EXT_OK };
