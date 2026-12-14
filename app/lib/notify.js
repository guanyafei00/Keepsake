// 统一远程推送出口（2026-12-04 新活：通知渠道增强）
// 本地通知仍走 main.js 的 notifyTray/Notification；本模块只负责「人不在电脑前」的远程渠道。
// 渠道：serverchan（Server酱·Turbo，微信服务号推送）/ pushplus（同为微信推送）/ webhook（POST JSON 通用接口，
// 兼容钉钉/飞书自定义机器人等需自建中转的场景——固定 JSON 体，不做模板变量，诚实边界）。
// 配置：settings.notifyRemote = { enable, channel, token(加密), webhookUrl, events:{gone,subNew,queueDone,subPaused} }
// token 走 secure.encryptSecret（DPAPI，同 aiKey 机制）；推送失败静默记 log——通知链路故障不该打扰下载主流程。
'use strict';

const crypto = require('crypto');
const netguard = require('./netguard');   // bug hunt P3：重定向带 body/响应上限
const THROTTLE_MS = 60 * 1000;
const THROTTLE_MAX = 500;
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

// 推送一条远程通知。返回 { ok, reason? }；配置不完整/事件关闭/节流命中 → { ok:false, skipped:true }
async function pushEvent(event, title, body, deps) {
  const { settings, secure, log } = deps;
  const cfg = (settings.get().notifyRemote) || {};
  if (!cfg.enable) return { ok: false, skipped: true, reason: '远程推送未开启' };
  const ev = cfg.events || {};
  if (ev[event] === false) return { ok: false, skipped: true, reason: '事件已关闭: ' + event };
  const channel = cfg.channel || 'serverchan';
  const token = cfg.token ? (secure ? secure.decryptSecret(cfg.token) : cfg.token) : '';
  if (channel === 'webhook' ? !cfg.webhookUrl : !token) {
    return { ok: false, skipped: true, reason: '渠道凭据未配置: ' + channel };
  }
  // P3 夜审计持久化⑨：节流键曾不含正文——同标题不同正文（如不同订阅
  // 删帖详情）60s 内第二条被误吞。键含正文哈希，同文重复才去重。
  const key = event + '|' + title + '|' + crypto.createHash('sha256').update(String(body || '')).digest('hex').slice(0, 16);
  const now = Date.now();
  if (now - (_lastPush.get(key) || 0) < THROTTLE_MS) return { ok: false, skipped: true, reason: '节流中' };
  if (_inFlight.has(key)) return { ok: false, skipped: true, reason: '同通知推送中' };
  // P3 推送节流记账：旧实现发送前就记账，构造/网络/渠道失败也占满 60s
  // 节流窗，失败后同事件重试被节流吞掉。现成功才记账，失败立即放行重试；
  // 在途集合防并发重复推。
  _inFlight.add(key);
  let req;
  try { req = buildRequest(channel, token, cfg.webhookUrl || '', title, body); }
  catch (e) { _inFlight.delete(key); return { ok: false, reason: '请求构造失败: ' + e.message }; }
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
      if (log) log.warn('notify', `远程推送失败(${channel}): http=${res.status} ${text.slice(0, 120)}`);
      return { ok: false, reason: `${channel} 返回 http=${res.status}` };
    }
    _lastPush.set(key, Date.now());   // 成功才记节流账
    pruneThrottle(Date.now());
    return { ok: true };
  } catch (e) {
    if (log) log.warn('notify', `远程推送异常(${channel}): ${String(e.message || e).slice(0, 120)}`);
    return { ok: false, reason: String(e.message || e).slice(0, 120) };
  } finally {
    clearTimeout(timer);
    _inFlight.delete(key);
  }
}

// 测试推送（设置页按钮）：发一条固定文案，配置问题当场暴露
async function testPush(deps) {
  return pushEvent('test', 'Keepsake 测试推送 ✓', '收到这条说明推送链路配置成功。触发事件与渠道可在设置页调整。', { ...deps, settings: { get: () => ({ ...deps.settings.get(), notifyRemote: { ...(deps.settings.get().notifyRemote || {}), enable: true, events: {} } }) } });
}

function resetThrottle() { _lastPush.clear(); _inFlight.clear(); }   // 单测用

module.exports = { pushEvent, testPush, buildRequest, resetThrottle, isHttpsOrLocalhost, _throttleSize: () => _lastPush.size, THROTTLE_MAX };
