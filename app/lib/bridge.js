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
const DEVICE_KEY_TTL = 180 * 24 * 3600 * 1000;   // bug hunt P3：deviceKey 绝对有效期 180 天（旧实现永不过期，泄漏即永久通行证）
// 设备到期时刻：显式 expiresAt 优先，存量设备按 createdAt+TTL 推导；
// 两者皆无的畸形记录视为已过期（须重新配对）
function deviceExpiresAt(d) {
  if (d && Number(d.expiresAt) > 0) return Number(d.expiresAt);
  if (d && Number(d.createdAt) > 0) return Number(d.createdAt) + DEVICE_KEY_TTL;
  return 0;
}
function deviceExpired(d, now = Date.now()) { return now > deviceExpiresAt(d); }

let _cfg = null;   // { getSettings, setSettings, onAdd, statusFn, userData, log, secretCodec? }
// 3.1 加密存储：deviceKey 只存 secure.encryptSecret 密文（safeStorage）；测试可注入 secretCodec
function codec() {
  if (_cfg && _cfg.secretCodec) return _cfg.secretCodec;
  const secure = require('./secure');
  return { encrypt: (v) => secure.encryptSecret(v), decrypt: (v) => secure.decryptSecret(v) };
}
const sha256hex = v => crypto.createHash('sha256').update(String(v)).digest('hex');
// 配对失败限速（origin+IP）：10 分钟内 5 次失败 → 429 锁定至窗口过期
const _pairFails = new Map();
function pairRateLimited(key) {
  const now = Date.now();
  const arr = (_pairFails.get(key) || []).filter(t => now - t < 10 * 60 * 1000);
  _pairFails.set(key, arr);
  return arr.length >= 5;
}
function pairFail(key) {
  const arr = _pairFails.get(key) || []; arr.push(Date.now()); _pairFails.set(key, arr);
  if (_pairFails.size > 1000) {   // 防键无界增长（旧键含可伪造 origin 时尤其）
    const now = Date.now();
    for (const [k, v] of _pairFails) if (!v.some(t => now - t < 10 * 60 * 1000)) _pairFails.delete(k);
  }
}
// 多设备表：settings.bridgeDevices=[{id,origin,keyEnc,createdAt,lastSeenAt}]；旧 bridgeDeviceKey/bridgeOrigins 迁移
function devices() {
  const st = _cfg.getSettings();
  const list = Array.isArray(st.bridgeDevices) ? st.bridgeDevices.filter(d => d && d.id && d.keyEnc) : [];
  return list;
}
function migrateLegacy() {
  const st = _cfg.getSettings();
  if (st.bridgeDeviceKey && !String(st.bridgeDeviceKey).startsWith('enc:v1:')) {
    const origins = Array.isArray(st.bridgeOrigins) && st.bridgeOrigins.length ? st.bridgeOrigins : [null];
    const list = devices().concat(origins.map(o => ({ id: crypto.randomBytes(8).toString('hex'), origin: o, keyEnc: codec().encrypt(st.bridgeDeviceKey), createdAt: Date.now(), lastSeenAt: 0 })));
    _cfg.setSettings({ bridgeDevices: list, bridgeDeviceKey: null, bridgeOrigins: origins.filter(Boolean) });
  } else if (st.bridgeDeviceKey) {
    // 已是密文的旧单 key：同样收进设备表
    const origins = Array.isArray(st.bridgeOrigins) && st.bridgeOrigins.length ? st.bridgeOrigins : [null];
    const list = devices().concat(origins.map(o => ({ id: crypto.randomBytes(8).toString('hex'), origin: o, keyEnc: st.bridgeDeviceKey, createdAt: Date.now(), lastSeenAt: 0 })));
    _cfg.setSettings({ bridgeDevices: list, bridgeDeviceKey: null });
  }
  // 旧配对 token 明文 {value} → 只存哈希
  const tok = _cfg.getSettings().bridgePairToken;
  if (tok && tok.value) _cfg.setSettings({ bridgePairToken: { hash: sha256hex(tok.value), at: tok.at || Date.now() } });
}
let _srv = null;   // http.Server 单例
let _port = 0;     // 实际监听端口（冲突递增后写回 settings.bridgePort）

function readJsonSafe(p) {
  try { return JSON.parse(fs.readFileSync(p, 'utf8')); } catch (e) { return null; }
}

function audit(entry) {
  if (!_cfg || !_cfg.userData) return;
  try {
    const f = path.join(_cfg.userData, 'bridge-calls.jsonl');
    try { if (fs.statSync(f).size > 1024 * 1024) { try { fs.unlinkSync(f + '.1'); } catch (e) {} fs.renameSync(f, f + '.1'); } } catch (e) {}
    fs.appendFile(f, JSON.stringify(Object.assign({ at: Date.now() }, entry)) + '\n', () => {});   // 异步审计，不阻塞主进程
  } catch (e) {}
}

// 常量时间比较（deviceKey 校验；长度不等直接 false，timingSafeEqual 只在等长时可用）
function safeEq(a, b) {
  const ba = Buffer.from(String(a || '')), bb = Buffer.from(String(b || ''));
  if (ba.length !== bb.length || !ba.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function corsHeaders(origin) {
  const allow = origin && /^(chrome|moz)-extension:\/\//i.test(origin) ? origin : 'null';
  return {
    'Access-Control-Allow-Origin': allow,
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

function deviceForKey(key, origin) {
  migrateLegacy();
  for (const d of devices()) {
    let plain = '';
    try { plain = codec().decrypt(d.keyEnc); } catch (e) { continue; }
    if (plain && safeEq(key, plain)) {
      if (!d.origin || !origin || d.origin !== origin) return { device: d, originMismatch: true };   // null-origin 旧设备不再复活，须重新配对
      if (deviceExpired(d)) return { device: d, expired: true };   // P3：deviceKey 到期，须重新配对
      return { device: d };
    }
  }
  return null;
}

async function handle(req, res) {
  const t0 = Date.now();
  const origin = String(req.headers.origin || '') || null;
  const urlPath = String(req.url || '').split('?')[0];
  const settings = _cfg.getSettings();
  const done = (code, obj) => { audit({ ep: urlPath, origin, status: code === 200 && obj && obj.ok !== false ? 'ok' : 'denied', ms: Date.now() - t0 }); reply(res, code, obj, origin); };

  if (req.method === 'OPTIONS') {
    if (!origin || !/^(chrome|moz)-extension:\/\//i.test(origin)) { res.writeHead(403, corsHeaders(origin)); return res.end(); }
    res.writeHead(204, corsHeaders(origin));
    return res.end();
  }
  if (!settings.bridgeOn) return done(403, { ok: false, error: 'bridge disabled（Keepsake 设置页未开启）' });

  // ---- POST /identity：无凭据身份挑战（扩展端口自愈先验明正身，绝不先发 deviceKey）----
  // 服务端用各设备 key 对 nonce 做 HMAC，扩展本地算期望值比对；proof 不泄露 key。
  if (req.method === 'POST' && urlPath === '/identity') {
    const idKey = 'identity|' + (req.socket && req.socket.remoteAddress || '');   // P3：限速键不含可伪造的 Origin 头（轮换 origin 曾绕过限速）
    if (pairRateLimited(idKey)) return done(429, { ok: false, error: '请求过频' });
    const body = await readBody(req);
    const nonce = body && String(body.nonce || '');
    if (!/^[0-9a-f]{16,128}$/i.test(nonce)) { pairFail(idKey); return done(400, { ok: false, error: 'nonce 格式错误' }); }
    migrateLegacy();
    const proofs = [];
    for (const d of devices().filter(x => x.origin && origin && x.origin === origin && !deviceExpired(x))) {
      try {
        const plain = codec().decrypt(d.keyEnc);
        if (plain) proofs.push({ deviceId: d.id, proof: crypto.createHmac('sha256', plain).update('keepsake-bridge-v2:' + _port + ':' + (origin || '') + ':' + nonce).digest('hex') });
      } catch (e) {}
    }
    if (!proofs.length) pairFail(idKey);   // 限速只计失败/无 proof，合法扩展自愈不被锁
    return done(200, { ok: true, app: 'keepsake-bridge', port: _port, proofs });
  }

  // ---- POST /pair：一次性配对码 → deviceKey ----
  if (req.method === 'POST' && urlPath === '/pair') {
    const rateKey = 'pair|' + (req.socket && req.socket.remoteAddress || '');   // P3：同上，Origin 可任意伪造轮换
    if (pairRateLimited(rateKey)) {
      audit({ ep: '/pair', origin, status: 'rate-limited', ms: Date.now() - t0 });
      return reply(res, 429, { ok: false, error: '配对失败次数过多，请 10 分钟后再试' }, origin);
    }
    if (!origin || !/^(chrome|moz)-extension:\/\//i.test(origin)) return done(403, { ok: false, error: '配对只接受浏览器扩展来源' });
    const body = await readBody(req);
    migrateLegacy();
    const st = _cfg.getSettings();
    const tok = st.bridgePairToken;
    const givenHash = body && body.token ? sha256hex(String(body.token)) : '';
    if (!tok || !tok.hash || !safeEq(givenHash, tok.hash)) {
      pairFail(rateKey);
      audit({ ep: '/pair', origin, status: 'bad-token', ms: Date.now() - t0 });
      return reply(res, 403, { ok: false, error: '配对码无效或已过期——到 Keepsake 设置页重新生成' }, origin);
    }
    if (Date.now() - tok.at > PAIR_TOKEN_TTL) {
      _cfg.setSettings({ bridgePairToken: null });
      audit({ ep: '/pair', origin, status: 'expired', ms: Date.now() - t0 });
      return reply(res, 403, { ok: false, error: '配对码已过期（10 分钟有效）——到 Keepsake 设置页重新生成' }, origin);
    }
    _pairFails.delete(rateKey);
    const deviceKey = crypto.randomBytes(32).toString('hex');
    const device = { id: crypto.randomBytes(8).toString('hex'), origin, keyEnc: codec().encrypt(deviceKey), createdAt: Date.now(), expiresAt: Date.now() + DEVICE_KEY_TTL, lastSeenAt: Date.now() };
    // 多设备：新配对追加设备表，不顶掉其他浏览器；同 origin 旧设备替换
    const list = devices().filter(d => d.origin !== origin).concat([device]);
    const origins = Array.from(new Set(list.map(d => d.origin).filter(Boolean)));
    _cfg.setSettings({ bridgeDevices: list, bridgeDeviceKey: null, bridgeOrigins: origins, bridgePairToken: null, bridgePort: _port });
    audit({ ep: '/pair', origin, status: 'ok', ms: Date.now() - t0 });
    return reply(res, 200, { ok: true, deviceKey, deviceId: device.id, baseUrl: 'http://127.0.0.1:' + _port }, origin);
  }

  // ---- 其余端点：deviceKey + origin 双闸 ----
  const key = bearerOf(req);
  const auth = key ? deviceForKey(key, origin) : null;
  if (!auth) return done(401, { ok: false, error: '未配对或凭据失效——打开 Keepsake 设置页重新配对' });
  if (auth.expired) return done(401, { ok: false, error: '浏览器插件凭据已过期（180 天有效期）——打开 Keepsake 设置页重新配对' });
  if (auth.originMismatch || !originAllowed(origin, _cfg.getSettings().bridgeOrigins)) return done(403, { ok: false, error: '来源未登记——浏览器插件需重新配对' });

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
let _starting = null;
function start() {
  if (_starting) return _starting;
  _starting = new Promise((resolve) => {
    if (_srv) return resolve({ ok: true, port: _port, reused: true });
    if (!_cfg || !_cfg.getSettings || !_cfg.setSettings || !_cfg.onAdd || !_cfg.statusFn || !_cfg.userData) {
      return resolve({ ok: false, reason: 'bridge 未配置（configure 缺回调）' });
    }
    try { migrateLegacy(); } catch (e) {}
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
  }).finally(() => { _starting = null; });
  return _starting;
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
  if (_cfg) { try { migrateLegacy(); } catch (e) {} }
  const s = _cfg ? _cfg.getSettings() : {};
  const list = _cfg ? devices() : [];
  return {
    on: !!s.bridgeOn,
    running: !!_srv,
    port: _port || Number(s.bridgePort) || DEFAULT_PORT,
    paired: list.length > 0,
    devices: list.map(d => ({ id: d.id, origin: d.origin, createdAt: d.createdAt || 0, expiresAt: deviceExpiresAt(d), expired: deviceExpired(d), lastSeenAt: d.lastSeenAt || 0 })),
    origins: s.bridgeOrigins || [],
    hasPairToken: !!s.bridgePairToken && (Date.now() - s.bridgePairToken.at <= PAIR_TOKEN_TTL),
  };
}

/** 生成一次性配对码（10 分钟有效，单次消费）。 */
function newPairToken() {
  const token = crypto.randomBytes(16).toString('hex');
  const _sr = _cfg.setSettings({ bridgePairToken: { hash: sha256hex(token), at: Date.now() } });   // 只存哈希
  // P2 第四批①：哈希没落盘就把配对码给用户=配对必失败还无从排查
  if (_sr && _sr._saveOk === false) return { ok: false, reason: '配对码保存失败：' + (_sr._saveError || '磁盘写入失败') + '——检查磁盘空间与权限后重试' };
  return { ok: true, token, ttlMin: PAIR_TOKEN_TTL / 60000 };
}

/** 撤销：deviceKey 与 origin 白名单全部清空，已配对浏览器立即失效。 */
function revoke(deviceId) {
  let _sr;
  if (deviceId) {
    const list = devices().filter(d => d.id !== deviceId);
    _sr = _cfg.setSettings({ bridgeDevices: list, bridgeDeviceKey: null, bridgeOrigins: Array.from(new Set(list.map(d => d.origin).filter(Boolean))) });
  } else {
    _sr = _cfg.setSettings({ bridgeDevices: [], bridgeDeviceKey: null, bridgeOrigins: [], bridgePairToken: null });
  }
  // P2 第四批①：撤销没落盘=重启后已配对凭据复活，绝不谎报已撤销
  if (_sr && _sr._saveOk === false) { audit({ ep: '/revoke', origin: null, status: 'save-fail' }); return { ok: false, reason: '撤销保存失败：' + (_sr._saveError || '磁盘写入失败') + '——凭据可能在重启后恢复，请检查磁盘后重试撤销' }; }
  audit({ ep: '/revoke', origin: null, status: 'ok' });
  return { ok: true };
}

function configure(cfg) { _cfg = cfg; }

module.exports = { configure, start, stop, state, newPairToken, revoke, DEFAULT_PORT, DEVICE_KEY_TTL, _deviceExpiresAt: deviceExpiresAt, _deviceExpired: deviceExpired };
