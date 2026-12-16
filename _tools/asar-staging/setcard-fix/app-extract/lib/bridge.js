// ===== 功能① D1：浏览器插件回环 HTTP 通信层（2026-11-30，设计方案评审版 §3.1）=====
// 治理口径与 MCP 一致（不共用代码路径）：默认关（settings.bridgeOn）+ 仅回环 + Bearer deviceKey +
// origin 白名单（配对时登记）+ 每次调用审计 userData/bridge-calls.jsonl。
// 端点：
//   POST /pair    {token}        → 一次性配对码换长期 deviceKey（请求 origin 登记进白名单）
//   POST /add     {url, title?}  → 推 URL 进队列（main 注入 onAdd，复用 queue.add + identify 管线）
//   GET  /status                 → 只读：活跃数 / 今日完成数（popup 展示）
// 端口 127.0.0.1:7357 起步，冲突自动 +1（最多 +20），实际端口写 settings.bridgePort 供扩展配对下发。
// 注意：扩展 SW fetch 带 Authorization 头会触发 CORS 预检——OPTIONS 必须放行并回 CORS 头。
'use strict';
const http = require('http');
const crypto = require('crypto');
const fs = require('fs');
const path = require('path');

const DEFAULT_PORT = 7357;
const PORT_TRIES = 20;
const MAX_BODY = 64 * 1024;
const PAIR_TOKEN_TTL = 10 * 60 * 1000;   // 一次性配对码有效期 10 分钟

let _cfg = null;   // { getSettings, setSettings, onAdd, statusFn, userData, log }
let _srv = null;   // http.Server 单例
let _port = 0;     // 实际监听端口（冲突递增后写回 settings.bridgePort）

function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; }
}

function audit(entry) {
  if (!_cfg || !_cfg.userData) return;
  try {
    fs.appendFileSync(path.join(_cfg.userData, 'bridge-calls.jsonl'), JSON.stringify(Object.assign({ at: Date.now() }, entry)) + '\n');
  } catch (e) {}
}

// 常量时间比较（deviceKey 校验；长度不等直接 false，timingSafeEqual 只在等长时可用）
function safeEq(a, b) {
  const ba = Buffer.from(String(a || '')), bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length || !ba.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function corsHeaders(origin) {
  return {
    'Access-Control-Allow-Origin': origin || '*',
    'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
    'Access-Control-Allow-Headers': 'authorization, content-type',
    'Access-Control-Max-Age': '86400',
  };
}

function reply(res, code, obj, origin) {
  const body = JSON.stringify(obj);
  res.writeHead(code, Object.assign({ 'Content-Type': 'application/json; charset=utf-8' }, corsHeaders(origin)));
  res.end(body);
}

function readBody(req) {
  return new Promise((resolve) => {
    let size = 0; const chunks = [];
    req.on('data', c => {
      size += c.length;
      if (size > MAX_BODY) { resolve(null); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => {
      try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8'))); } catch (e) { resolve(null); }
    });
    req.on('error', () => resolve(null));
  });
}

function bearerOf(req) {
  const m = /^Bearer\s+(.+)$/i.exec(String(req.headers.authorization || ''));
  return m ? m[1].trim() : null;
}

// origin 白名单判定：只认 chrome-extension:// / moz-extension:// 且已在配对时登记
function originAllowed(origin, origins) {
  if (!origin || !/^(chrome|moz)-extension:\/\//i.test(origin)) return false;
  return (origins || []).some(o => o === origin);
}

function deviceKeyValid(key) {
  const s = _cfg.getSettings();
  return !!s.bridgeDeviceKey && safeEq(key, s.bridgeDeviceKey);
}

async function handle(req, res) {
  const t0 = Date.now();
  const origin = String(req.headers.origin || '') || null;
  const urlPath = String(req.url || '').split('?')[0];
  const settings = _cfg.getSettings();
  const done = (code, obj) => { audit({ ep: urlPath, origin, status: code === 200 && obj && obj.ok !== false ? 'ok' : 'denied', ms: Date.now() - t0 }); reply(res, code, obj, origin); };

  if (req.method === 'OPTIONS') {   // CORS 预检：一律放行（真正门槛在下面的四闸）
    res.writeHead(204, corsHeaders(origin));
    return res.end();
  }
  if (!settings.bridgeOn) return done(403, { ok: false, error: 'bridge disabled（Keepsake 设置页未开启）' });

  // ---- POST /pair：一次性配对码 → deviceKey ----
  if (req.method === 'POST' && urlPath === '/pair') {
    const body = await readBody(req);
    const st = _cfg.getSettings();
    const tok = st.bridgePairToken;
    if (!tok || !body || !safeEq(String(body.token || ''), tok.value)) {
      audit({ ep: '/pair', origin, status: 'bad-token', ms: Date.now() - t0 });
      return reply(res, 403, { ok: false, error: '配对码无效或已过期——到 Keepsake 设置页重新生成' }, origin);
    }
    if (Date.now() - tok.at > PAIR_TOKEN_TTL) {
      _cfg.setSettings({ bridgePairToken: null });
      audit({ ep: '/pair', origin, status: 'expired', ms: Date.now() - t0 });
      return reply(res, 403, { ok: false, error: '配对码已过期（10 分钟有效）——到 Keepsake 设置页重新生成' }, origin);
    }
    const deviceKey = crypto.randomBytes(32).toString('hex');
    const origins = Array.from(new Set([].concat(st.bridgeOrigins || [], origin ? [origin] : [])));
    _cfg.setSettings({ bridgeDeviceKey: deviceKey, bridgeOrigins: origins, bridgePairToken: null, bridgePort: _port });
    const done2 = { ok: true, deviceKey, baseUrl: 'http://127.0.0.1:' + _port };
    audit({ ep: '/pair', origin, status: 'ok', ms: Date.now() - t0 });
    return reply(res, 200, done2, origin);
  }

  // ---- 其余端点：deviceKey + origin 双闸 ----
  const key = bearerOf(req);
  if (!key || !deviceKeyValid(key)) return done(401, { ok: false, error: '未配对或凭据失效——打开 Keepsake 设置页重新配对' });
  if (!originAllowed(origin, settings.bridgeOrigins)) return done(403, { ok: false, error: '来源未登记——浏览器插件需重新配对' });

  if (req.method === 'POST' && urlPath === '/add') {
    const body = await readBody(req);
    const u = body && String(body.url || '').trim();
    if (!u || !/^https?:\/\//i.test(u)) return done(400, { ok: false, error: '缺少有效 URL' });
    try {
      const out = await _cfg.onAdd({ url: u, title: (body && body.title) || null, origin });
      audit({ ep: '/add', origin, status: out && out.ok ? 'ok' : 'error', ms: Date.now() - t0 });
      return done(200, out);
    } catch (e) {
      return done(500, { ok: false, error: String(e && e.message || e).slice(0, 120) });
    }
  }

  if (req.method === 'POST' && urlPath === '/focus') {
    // 插件 popup「查看队列」：唤起主窗到前台（restore+show+focus），无窗口副作用、不写业务数据
    try {
      const out = _cfg.onFocus ? await _cfg.onFocus() : { ok: false, error: '未配置 onFocus' };
      audit({ ep: '/focus', origin, status: out && out.ok ? 'ok' : 'error', ms: Date.now() - t0 });
      return done(200, out);
    } catch (e) {
      return done(500, { ok: false, error: String(e && e.message || e).slice(0, 120) });
    }
  }

  if (req.method === 'GET' && urlPath === '/status') {
    try {
      const st = await _cfg.statusFn();
      return done(200, Object.assign({ ok: true }, st));
    } catch (e) {
      return done(500, { ok: false, error: String(e && e.message || e).slice(0, 120) });
    }
  }

  return done(404, { ok: false, error: 'unknown endpoint' });
}

/** 启动回环 HTTP 服务（已开着就复用）。端口冲突自动 +1，实际端口写回 settings.bridgePort。 */
function start() {
  return new Promise((resolve) => {
    if (_srv) return resolve({ ok: true, port: _port, reused: true });
    if (!_cfg || !_cfg.getSettings || !_cfg.setSettings || !_cfg.onAdd || !_cfg.statusFn || !_cfg.userData) {
      return resolve({ ok: false, reason: 'bridge 未配置（configure 缺回调）' });
    }
    const base = Number(_cfg.getSettings().bridgePort) || DEFAULT_PORT;
    let port = base;
    let tries = 0;
    const tryListen = () => {
      const srv = http.createServer((req, res) => {
        handle(req, res).catch(e => { try { reply(res, 500, { ok: false, error: String(e && e.message || e).slice(0, 120) }); } catch (e2) {} });
      });
      srv.timeout = 15000;
      srv.on('error', (e) => {
        if (e && e.code === 'EADDRINUSE' && tries < PORT_TRIES) { tries++; port = base + tries; setTimeout(tryListen, 50); }
        else resolve({ ok: false, reason: '端口监听失败: ' + String(e && e.code || e) });
      });
      srv.listen(port, '127.0.0.1', () => {
        _srv = srv; _port = port;
        try { _cfg.setSettings({ bridgePort: port }); } catch (e) {}
        if (_cfg.log) { try { _cfg.log('bridge', '回环桥已监听 127.0.0.1:' + port); } catch (e) {} }
        resolve({ ok: true, port });
      });
    };
    tryListen();
  });
}

function stop() {
  return new Promise((resolve) => {
    if (!_srv) return resolve({ ok: true });
    const srv = _srv; _srv = null; _port = 0;
    srv.close(() => resolve({ ok: true }));
    setTimeout(() => { try { srv.closeAllConnections && srv.closeAllConnections(); } catch (e) {} resolve({ ok: true }); }, 500).unref();
  });
}

/** 设置页展示用状态（绝不外发 deviceKey 明文）。 */
function state() {
  const s = _cfg ? _cfg.getSettings() : {};
  return {
    on: !!s.bridgeOn,
    running: !!_srv,
    port: _port || Number(s.bridgePort) || DEFAULT_PORT,
    paired: !!s.bridgeDeviceKey,
    origins: s.bridgeOrigins || [],
    hasPairToken: !!s.bridgePairToken && (Date.now() - s.bridgePairToken.at <= PAIR_TOKEN_TTL),
  };
}

/** 生成一次性配对码（10 分钟有效，单次消费）。 */
function newPairToken() {
  const token = crypto.randomBytes(8).toString('hex');
  _cfg.setSettings({ bridgePairToken: { value: token, at: Date.now() } });
  return { ok: true, token, ttlMin: PAIR_TOKEN_TTL / 60000 };
}

/** 撤销：deviceKey 与 origin 白名单全部清空，已配对浏览器立即失效。 */
function revoke() {
  _cfg.setSettings({ bridgeDeviceKey: null, bridgeOrigins: [] });
  audit({ ep: '/revoke', origin: null, status: 'ok' });
  return { ok: true };
}

function configure(cfg) { _cfg = cfg; }

module.exports = { configure, start, stop, state, newPairToken, revoke, DEFAULT_PORT };
