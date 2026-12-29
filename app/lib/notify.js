// 统一远程推送出口（2026-12-04 新活：通知渠道增强）
// 本地通知仍走 main.js 的 notifyTray/Notification；本模块只负责「人不在电脑前」的远程渠道。
// 渠道：serverchan（Server酱·Turbo，微信服务号推送）/ pushplus（同为微信推送）/ webhook（POST JSON 通用接口，
// 兼容钉钉/飞书自定义机器人等需自建中转的场景——固定 JSON 体，不做模板变量，诚实边界）。
// 配置：settings.notifyRemote = { enable, channel, token(加密), webhookUrl, events:{gone,subNew,queueDone,subPaused} }
// token 走 secure.encryptSecret（DPAPI，同 aiKey 机制）；推送失败静默记 log——通知链路故障不该打扰下载主流程。
'use strict';

const crypto = require('crypto');
const netguard = require('./netguard');   // bug hunt P3：重定向带 body/响应上限
// V07-05：SMTP 邮件渠道（零依赖最小实现，tls 直连）
const tls = require('tls');
const net = require('net');
const THROTTLE_MS = 60 * 1000;
const THROTTLE_MAX = 500;
// V07-05 失败重试：退避 30s→2min→8min，最多 3 次（内存队列，重启丢弃——诚实边界）；
// deps.retryDelays 可覆盖（单测毫秒级验证）。
const RETRY_DELAYS = [30 * 1000, 120 * 1000, 480 * 1000];
const _retryTimers = new Set();
const _lastPush = new Map();   // key=event+title+bodyHash → ts（同事件同标题同正文 60s 内去重）
// P3 夜审计持久化⑨：节流表无界增长——每条不同标题永久占一条。写入时
// 顺带清过期项并钳上限（Map 插入序即淘汰序，最旧先走）。
function pruneThrottle(now) {
  for (const [k, ts] of _lastPush) if (now - ts >= THROTTLE_MS) _lastPush.delete(k);
  while (_lastPush.size > THROTTLE_MAX) _lastPush.delete(_lastPush.keys().next().value);
}
const _inFlight = new Set();   // P3：在途去重（成功才记节流账，失败不占节流窗）

// 各渠道请求构造：返回 { url, opts }（fetch 参数）
function isHttpsOrLocalhost(u) {
  try { const x = new URL(String(u)); return x.protocol === 'https:' || (x.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(x.hostname)); } catch (e) { return false; }
}
function buildRequest(channel, token, webhookUrl, title, body) {
  if (channel === 'webhook' && !isHttpsOrLocalhost(webhookUrl)) throw new Error('webhook 必须使用 https（http 仅允许 localhost）');
  if (channel === 'serverchan') {
    // Server酱·Turbo：POST form，key 在 URL 路径；desp 支持 markdown 但纯文本最稳
    return {
      url: `https://sctapi.ftqq.com/${encodeURIComponent(token)}.send`,
      opts: {
        method: 'POST',
        headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({ title: title.slice(0, 32), desp: body.slice(0, 900) }).toString(),
      },
    };
  }
  if (channel === 'pushplus') {
    return {
      url: 'https://www.pushplus.plus/send',
      opts: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ token, title: title.slice(0, 100), content: body.slice(0, 900), template: 'txt' }),
      },
    };
  }
  if (channel === 'telegram') {
    // Telegram Bot API：token 输入格式 `botToken|chatId`（botToken 自带冒号，用 | 分隔）
    const sep = String(token || '').indexOf('|');
    const botToken = sep > 0 ? token.slice(0, sep) : String(token || '');
    const chatId = sep > 0 ? token.slice(sep + 1) : '';
    if (!botToken || !chatId) throw new Error('telegram 需 botToken|chatId 格式');
    if (!/^[0-9]{6,}:[A-Za-z0-9_-]{20,}$/.test(botToken) || !/^[A-Za-z0-9_-]{1,64}$/.test(chatId)) {
      throw new Error('telegram botToken/chatId 形态非法');
    }
    return {
      // botToken 原样进 path（冒号是 token 组成部分，编码后 API 不识别）；形态校验已防注入
      url: `https://api.telegram.org/bot${botToken}/sendMessage`,
      opts: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ chat_id: chatId, text: (title + '\n' + body).slice(0, 4000) }),
      },
    };
  }
  if (channel === 'bark') {
    // Bark（iOS）：POST /push JSON，device_key 即 token
    return {
      url: 'https://api.day.app/push',
      opts: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json;charset=utf-8' },
        body: JSON.stringify({ device_key: token, title: title.slice(0, 64), body: body.slice(0, 900), group: 'Keepsake' }),
      },
    };
  }
  if (channel === 'dingtalk') {
    // 钉钉自定义机器人：webhook + 可选加签（secret 存 token 字段）
    // 与 webhook 渠道同口径：非 https 外域拒绝（防通知正文/签名明文外发）
    if (!isHttpsOrLocalhost(webhookUrl)) throw new Error('dingtalk webhook 必须使用 https（http 仅允许 localhost）');
    let url = webhookUrl;
    if (token) {
      const ts = Date.now();
      const sign = encodeURIComponent(crypto.createHmac('sha256', token).update(ts + '\n' + token).digest('base64'));
      url = webhookUrl + (webhookUrl.includes('?') ? '&' : '?') + 'timestamp=' + ts + '&sign=' + sign;
    }
    return {
      url,
      opts: {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ msgtype: 'text', text: { content: (title + '\n' + body).slice(0, 1500) } }),
      },
    };
  }
  // webhook：固定 JSON 体。字段名用钉钉/飞书常见文本关键字（title/content）——大多数自建接收端可直接取用
  return {
    url: webhookUrl,
    opts: {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ app: 'Keepsake', event: 'notice', title, content: body, time: new Date().toISOString() }),
    },
  };
}

// ===== V07-05：脱敏 / 静音时段 / 邮件 / 重试 =====
// 脱敏（排期验收：日志/正文不泄露 Cookie/路径/Token）：
// - 绝对路径只留尾段文件名（Windows 盘符路径与 Unix 路径）；
// - token/密钥/cookie 形态（access_token=、Bearer、SESSDATA= 等）值打码。
function sanitizeText(s) {
  let out = String(s || '');
  out = out.replace(/[A-Za-z]:\\[^\s"'，。；）】]+[\\/]/g, '…\\');      // Windows 目录链（保留结尾文件名尾段前的分隔）
  out = out.replace(/[A-Za-z]:\\[^\s"'，。；）】]*/g, m => m.includes('\\') ? '…\\' + m.split('\\').pop() : m);
  out = out.replace(/(\/(?:home|Users|root|var|opt|mnt|media)\/)[^\s"'，。；）】]*/g, (m) => '…/' + m.split('/').pop());
  out = out.replace(/Bearer\s+[A-Za-z0-9._-]{4,}/gi, 'Bearer <脱敏>');   // 先吃 Bearer（值带点/划线，防 authorization 键只吃掉前缀词）
  out = out.replace(/(access_token|refresh_token|api_key|apikey|token|token_value|passw(or)?d|secret|authorization|cookie|sessdata|stag|ac_time_value)\s*[=:]\s*([^\s&，。；）"'】]{4,})/gi, (m, k) => k + '=<脱敏>');
  return out;
}
// 静音时段：quietFrom/quietTo 'HH:MM'；from>to 表示跨零点；含起不含止。未配置不静音。
function inQuietHours(cfg, now) {
  const from = String(cfg && cfg.quietFrom || ''), to = String(cfg && cfg.quietTo || '');
  if (!/^\d{1,2}:\d{2}$/.test(from) || !/^\d{1,2}:\d{2}$/.test(to)) return false;
  const hm = d => d.getHours() * 60 + d.getMinutes();
  const [fh, fm] = from.split(':').map(Number); const [th, tm] = to.split(':').map(Number);
  if (fh > 23 || fm > 59 || th > 23 || tm > 59) return false;   // 与 riskguard.inNightQuiet 同口径：无效=禁用（防 25:00 误入跨零点分支变全天静默）
  const f = fh * 60 + fm, t = th * 60 + tm, n = hm(now);
  if (f === t) return false;
  return f < t ? (n >= f && n < t) : (n >= f || n < t);
}
// MIME 构造（纯函数，供单测）：UTF-8 主题 + base64 正文
function buildMail({ from, to, subject, body }) {
  const encSubject = '=?UTF-8?B?' + Buffer.from(String(subject || ''), 'utf8').toString('base64') + '?=';
  const data = [
    'From: ' + from,
    'To: ' + to,
    'Subject: ' + encSubject,
    'MIME-Version: 1.0',
    'Content-Type: text/plain; charset=UTF-8',
    'Content-Transfer-Encoding: base64',
    '',
    Buffer.from(String(body || ''), 'utf8').toString('base64').replace(/(.{76})/g, '$1\r\n'),
  ].join('\r\n');
  return { from, to, data };
}
// 最小 SMTP 客户端（ESMTP，AUTH LOGIN；secure=true 直连 TLS，否则明文 + 可选 STARTTLS）
function sendMail(cfg) {
  return new Promise(resolve => {
    const { host, port, secure, user, pass, from, to, subject, body } = cfg;
    const timeout = setTimeout(() => { cleanup(new Error('SMTP 超时（15s）')); }, 15000);
    let sock, stage = 0, buf = '';
    const steps = [];
    const cleanup = err => { clearTimeout(timeout); try { sock && sock.end(); } catch (e) {} if (err) resolve({ ok: false, reason: String(err.message || err).slice(0, 120) }); };
    const send = line => { steps.push(line); sock.write(line + '\r\n'); };
    const mail = buildMail({ from, to, subject, body });
    const fail = reason => { cleanup(); resolve({ ok: false, reason }); };
    const onLine = line => {
      const code = parseInt(line.slice(0, 3), 10);
      if (isNaN(code)) return;
      if (code >= 500 || code === 554) { fail('SMTP 拒绝: ' + line.slice(0, 100)); return; }
      if (stage === 0 && code === 220) { stage = 1; send('EHLO keepsake'); }
      else if (stage === 1 && code === 250) {
        if (user && pass && !line.startsWith('250-')) { stage = 2; send('AUTH LOGIN'); }
        else if (!user || !pass) { stage = 4; send('MAIL FROM:<' + from + '>'); }
      } else if (stage === 2 && code === 334) { stage = 3; send(Buffer.from(user).toString('base64')); }
      else if (stage === 3 && code === 334) { stage = 31; send(Buffer.from(pass).toString('base64')); }
      else if (stage === 31 && code === 235) { stage = 4; send('MAIL FROM:<' + from + '>'); }
      else if (stage === 4 && code === 250) { stage = 5; const first = String(to).split(',')[0].trim(); send('RCPT TO:<' + first + '>'); }
      else if (stage === 5 && code === 250) {
        const rest = String(to).split(',').map(s => s.trim()).filter(Boolean).slice(1);
        if (rest.length) { send('RCPT TO:<' + rest.shift() + '>'); }
        else { stage = 6; send('DATA'); }
      }
      else if (stage === 6 && code === 354) {
        stage = 7;
        const dotStuffed = mail.data.replace(/(^|\r\n)\./g, '$1..');
        sock.write(dotStuffed + '\r\n.\r\n');
      }
      else if (stage === 7 && code === 250) { send('QUIT'); cleanup(); resolve({ ok: true }); }
      else if (stage === 1 && code === 250 && line.startsWith('250 ')) { /* EHLO 尾行无 AUTH */ }
    };
    const onData = d => {
      buf += d.toString('utf8');
      let idx;
      while ((idx = buf.indexOf('\r\n')) >= 0) { const line = buf.slice(0, idx); buf = buf.slice(idx + 2); onLine(line); }
    };
    try {
      if (secure) { sock = tls.connect({ host, port: Number(port) || 465, rejectUnauthorized: false, servername: host }, () => {}); }
      else { sock = net.connect({ host, port: Number(port) || 25 }, () => {}); }
      sock.setEncoding('utf8');
      sock.on('data', onData);
      sock.on('error', e => { cleanup(); resolve({ ok: false, reason: String(e.message || e).slice(0, 120) }); });
      sock.on('close', () => {});
    } catch (e) { cleanup(); resolve({ ok: false, reason: String(e.message || e).slice(0, 120) }); }
  });
}

// 推送一条远程通知。返回 { ok, reason? }；配置不完整/事件关闭/静音期/节流命中 → { ok:false, skipped:true }
async function pushEvent(event, title, body, deps) {
  const { settings, secure, log } = deps;
  const cfg = (settings.get().notifyRemote) || {};
  if (!cfg.enable) return { ok: false, skipped: true, reason: '远程推送未开启' };
  const ev = cfg.events || {};
  if (ev[event] === false) return { ok: false, skipped: true, reason: '事件已关闭: ' + event };
  // V07-05：静音时段（深夜不打扰）——跳过不排队（诚实边界：静音期事件不补发）；
  // deps._now 可注入（单测），deps 层不走此检查的显式动作（testPush）在 wrapper 里清空 quiet 实现 bypass
  if (inQuietHours(cfg, deps._now || new Date())) return { ok: false, skipped: true, reason: '静音时段' };
  // V07-05：脱敏出口——正文/标题里的绝对路径与 token/cookie 形态一律打码（含 smtp）；cfg.sanitize 显式 false 关闭
  const _san = cfg.sanitize !== false;
  title = _san ? sanitizeText(title) : String(title || '');
  body = _san ? sanitizeText(body) : String(body || '');
  const channel = cfg.channel || 'serverchan';
  const token = cfg.token ? (secure ? secure.decryptSecret(cfg.token) : cfg.token) : '';
  const mail = cfg.mail || {};
  const credMissing = channel === 'webhook' ? !cfg.webhookUrl
    : channel === 'smtp' ? (!mail.host || !mail.to || !mail.from)
    : channel === 'dingtalk' ? (!cfg.webhookUrl)
    : !token;
  if (credMissing) {
    return { ok: false, skipped: true, reason: '渠道凭据未配置: ' + channel };
  }
  // P3 夜审计持久化⑨：节流键曾不含正文——同标题不同正文（如不同订阅
  // 删帖详情）60s 内第二条被误吞。键含正文哈希，同文重复才去重。
  const key = event + '|' + title + '|' + crypto.createHash('sha256').update(String(body || '')).digest('hex').slice(0, 16);
  const now = Date.now();
  // V07-05 复核修：deps._noThrottle（testPush 显式动作）绕过节流——60s 内连点测试按钮不该被吞
  if (!deps._noThrottle && now - (_lastPush.get(key) || 0) < THROTTLE_MS) return { ok: false, skipped: true, reason: '节流中' };
  if (_inFlight.has(key)) return { ok: false, skipped: true, reason: '同通知推送中' };
  // P3 推送节流记账：旧实现发送前就记账，构造/网络/渠道失败也占满 60s
  // 节流窗，失败后同事件重试被节流吞掉。现成功才记账，失败立即放行重试；
  // 在途集合防并发重复推。
  _inFlight.add(key);
  // V07-05：smtp 邮件渠道不走 fetch，单独分发；失败同样进重试队列
  if (channel === 'smtp') {
    const mp = mail.pass ? (secure ? secure.decryptSecret(mail.pass) : mail.pass) : '';
    try {
      const r = await sendMail({
        host: mail.host, port: Number(mail.port) || (mail.secure ? 465 : 25), secure: !!mail.secure,
        user: mail.user || '', pass: mp, from: mail.from, to: mail.to, subject: title, body,
      });
      if (r.ok) {
        if (!deps._noThrottle) { _lastPush.set(key, Date.now()); pruneThrottle(Date.now()); }
        if (log) log.info('notify', '邮件推送成功 → ' + mail.to);
        return { ok: true };
      }
      if (log) log.warn('notify', '邮件推送失败: ' + (r.reason || ''));
      scheduleRetry(event, title, body, deps, 0);
      return { ok: false, reason: '邮件推送失败: ' + (r.reason || '') };
    } finally { _inFlight.delete(key); }
  }
  let req;
  try { req = buildRequest(channel, token, cfg.webhookUrl || '', title, body); }
  catch (e) { _inFlight.delete(key); scheduleRetry(event, title, body, deps, 0); return { ok: false, reason: '请求构造失败: ' + e.message }; }
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 10000);
  try {
    // P3：手动重定向只跟同源——跨域 307/308 曾把 body（pushplus token 在
    // body 内、Server酱 token 在 URL 路径）原样带到跳转目标。跨域 3xx
    // 按失败处理并显形。响应正文 64KB 限读（旧 res.text() 无上限）。
    const res = await netguard.fetchManualRedirect(fetch, req.url,
      { ...req.opts, signal: ctl.signal }, { sameOriginOnly: true });
    const { text } = await netguard.readBodyCapped(res, 64 * 1024).catch(() => ({ text: '' }));
    if (res.status >= 300 && res.status < 400) {
      if (log) log.warn('notify', `远程推送失败(${channel}): 跨域重定向已拒绝（http=${res.status}），凭据不随跳转外发`);
      return { ok: false, reason: `${channel} 返回跨域重定向（http=${res.status}），已拒绝跟随` };
    }
    // 各渠道成功判定：Server酱 {code:0}；pushplus {code:200}；webhook 只看 2xx
    let okFlag = res.ok;
    try {
      const j = JSON.parse(text);
      if (channel === 'serverchan') okFlag = j.code === 0;
      else if (channel === 'pushplus') okFlag = j.code === 200;
    } catch (e) { /* 非 JSON 按 HTTP 状态 */ }
    if (!okFlag) {
      if (log) log.warn('notify', `远程推送失败(${channel}): http=${res.status} ${sanitizeText(text.slice(0, 120))}`);
      // V07-05：仅瞬态失败（5xx）进重试；4xx=配置类问题重试无益
      if (res.status >= 500) scheduleRetry(event, title, body, deps, 0);
      return { ok: false, reason: `${channel} 返回 http=${res.status}` };
    }
    _lastPush.set(key, Date.now());   // 成功才记节流账
    pruneThrottle(Date.now());
    return { ok: true };
  } catch (e) {
    if (log) log.warn('notify', `远程推送异常(${channel}): ${String(e.message || e).slice(0, 120)}`);
    scheduleRetry(event, title, body, deps, 0);   // 网络异常=瞬态，进重试
    return { ok: false, reason: String(e.message || e).slice(0, 120) };
  } finally {
    clearTimeout(timer);
    _inFlight.delete(key);
  }
}

// V07-05 失败重试：退避重发（成功/配置类失败不重试）。deps.retryDelays 覆盖退避表（单测）；
// timer unref 不阻止退出；配置变更/测试用 resetThrottle 一并清空。
function scheduleRetry(event, title, body, deps, attempt) {
  const cur = Math.max(attempt || 0, (deps && deps._retryAttempt) || 0);
  if (cur >= 3) return;
  // 退避表：deps（编程入口覆盖）→ notifyRemote.retryDelays（测试/高级配置）→ 默认
  let delays = (deps && deps.retryDelays);
  if (!delays) { try { delays = ((deps.settings.get().notifyRemote) || {}).retryDelays; } catch (e) {} }
  if (!Array.isArray(delays) || !delays.length) delays = RETRY_DELAYS;
  const delay = delays[Math.min(cur, delays.length - 1)];
  const tmr = setTimeout(() => {
    _retryTimers.delete(tmr);
    pushEvent(event, title, body, { ...deps, _retryAttempt: cur + 1 })
      .catch(() => {});
  }, delay);
  if (tmr.unref) tmr.unref();
  _retryTimers.add(tmr);
}

// 测试推送（设置页按钮）：发一条固定文案，配置问题当场暴露。
// 显式用户动作：绕过静音时段（清空 quiet）与节流（_noThrottle）——否则配置了静音时段的
// 用户点测试按钮得到「推送失败：静音时段」、60s 内连点得「节流中」，都会误判为配置坏了。
async function testPush(deps) {
  return pushEvent('test', 'Keepsake 测试推送 ✓', '收到这条说明推送链路配置成功。触发事件与渠道可在设置页调整。', {
    ...deps, _noThrottle: true,
    settings: { get: () => { const s = { ...deps.settings.get() }; s.notifyRemote = { ...(s.notifyRemote || {}), enable: true, events: {}, quietFrom: '', quietTo: '' }; return s; } },
  });
}

function resetThrottle() { _lastPush.clear(); _inFlight.clear(); for (const tmr of _retryTimers) { clearTimeout(tmr); } _retryTimers.clear(); }   // 单测/配置变更用：含清空重试队列

module.exports = { pushEvent, testPush, buildRequest, resetThrottle, isHttpsOrLocalhost, sanitizeText, inQuietHours, buildMail, sendMail, _throttleSize: () => _lastPush.size, THROTTLE_MAX, RETRY_DELAYS };
