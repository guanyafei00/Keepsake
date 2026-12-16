// Electron session 网络 fetch 形态封装（2026-12-15 P0 修复）：
// 旧实现用 session.fetch(url,{redirect:'manual'})——Chromium fetch 在
// manual 模式下遇 302 直接抛 "Redirect was cancelled"，而引擎下载的
// GitHub/Codeberg 资产恒 302 到 CDN，首启下载全灭。改走 net.request
// ({session, redirect:'manual'})：
// - manual 模式：redirect 事件捕获状态码/响应头后不 followRedirect
//   （Electron 要求 followRedirect 必须同步调用，异步 SSRF guard 做不
//   了），请求随即被 Chromium 取消，我们合成 3xx Response 返回上层
//   netguard.fetchManualRedirect，由它逐跳 guardHttpsHop 后再发下一跳。
// - follow 模式（默认）：本模块内逐跳发新请求，每跳前 await guardHop
//   （主进程注入 guardHttpsHop skipDns 版：走 session/代理时本地 DNS
//   判定会误杀 fake-ip 198.18/15，只留协议/字面量闸）。
// 代理凭据：proxyRules 只放 scheme://host:port（带 userinfo 原样传入
// Chromium 会静默直连），凭据在 ClientRequest 'login' 事件里按
// authInfo.isProxy+host/port 匹配后回调（Session 本身无 login 事件，
// net.request 的 login 才是正确接线点）。407/代理认证失败触发
// onProxyFailure（主进程切直连+日志显形）后对幂等请求重试一次。
'use strict';

const REDIRECT_STATUSES = [301, 302, 303, 307, 308];

// 用户代理设置（http://user:pass@host:port / socks5://…）→
// { proxyRules: 'scheme://host:port'|null, credentials: [{host,port,username,password}], invalid }
// 无代理返回 proxyRules=null（调用方走 mode:'system'）；格式无法解析
// 返回 invalid=true（调用方日志显形后回退系统代理，绝不静默直连冒充）。
function parseProxyForSession(proxy) {
  const p = String(proxy || '').trim();
  if (!p) return { proxyRules: null, credentials: [], invalid: false };
  let u;
  try { u = new URL(p); } catch (e) { return { proxyRules: null, credentials: [], invalid: true }; }
  const schemeMap = { 'http:': 'http', 'https:': 'https', 'socks5:': 'socks5', 'socks5h:': 'socks5', 'socks4:': 'socks4', 'socks:': 'socks5' };
  const scheme = schemeMap[u.protocol.toLowerCase()];
  if (!scheme || !u.hostname) return { proxyRules: null, credentials: [], invalid: true };
  const defaultPort = scheme === 'https' ? 443 : scheme === 'http' ? 80 : 1080;
  const port = u.port ? Number(u.port) : defaultPort;
  const host = u.hostname.includes(':') && !u.hostname.startsWith('[') ? '[' + u.hostname + ']' : u.hostname;
  const credentials = [];
  if (u.username || u.password) {
    let username = u.username, password = u.password;
    try { username = decodeURIComponent(username); } catch (e) {}
    try { password = decodeURIComponent(password); } catch (e) {}
    credentials.push({ host: u.hostname.toLowerCase(), port, username, password });
  }
  return { proxyRules: scheme + '://' + host + ':' + port, credentials, invalid: false };
}

function isProxyAuthFailure(status, err) {
  if (status === 407) return true;
  const m = String((err && (err.code + ' ' + err.message)) || err || '');
  return /ERR_PROXY_AUTH|ERR_TUNNEL_CONNECTION_FAILED|proxy.*auth|407/i.test(m);
}

function normalizeHeaders(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
    headers.forEach((v, k) => { out[k] = v; });   // Headers 实例
    return out;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) if (pair && pair.length >= 2) out[String(pair[0])] = String(pair[1]);
    return out;
  }
  for (const k of Object.keys(headers)) {
    if (headers[k] !== undefined && headers[k] !== null) out[k] = String(headers[k]);
  }
  return out;
}

function headersGetter(raw) {
  const map = new Map();
  for (const k of Object.keys(raw || {})) {
    const v = raw[k];
    map.set(k.toLowerCase(), Array.isArray(v) ? v.join(', ') : String(v));
  }
  return { get: name => (map.has(String(name).toLowerCase()) ? map.get(String(name).toLowerCase()) : null) };
}

function abortError() {
  const e = new Error('The operation was aborted');
  e.name = 'AbortError';
  return e;
}

// 把 Electron IncomingMessage（纯 EventEmitter）包成 fetch Response 形态：
// body 为 async iterable 且带 cancel()/getReader()，另有 text/json/arrayBuffer。
// 数据在 response 事件后立即开始缓冲进队列，消费者晚一拍迭代不丢字节；
// cancel() 中止底层请求释放连接（竞速落选/重定向丢弃/超限掐断都走它）。
function wrapResponse(req, res, url, onDone) {
  const queue = [];
  // 消费游标共享（fetch body 单次消费语义）：chunk 一经交付立即把队列
  // 槽位清零释放引用——旧实现各迭代器自带下标、队列永不释放，大文件
  // （模型 1.5GB）整包滞留内存直到响应对象被 GC。head 推进过半时
  // splice 压缩，避免槽位数组本身无界增长。
  let head = 0;
  const waiters = [];
  let ended = false, failure = null, cancelled = false;
  const wake = () => { while (waiters.length) waiters.shift()(); };
  const take = () => {
    if (head >= queue.length) return null;
    const v = queue[head];
    queue[head++] = null;   // 释放已消费 chunk 引用
    if (head >= 1024 && head * 2 >= queue.length) { queue.splice(0, head); head = 0; }
    return v;
  };
  res.on('data', chunk => { if (!cancelled) { queue.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)); wake(); } });
  res.on('end', () => { ended = true; wake(); if (onDone) onDone(); });
  res.on('error', e => { failure = failure || e; ended = true; wake(); if (onDone) onDone(); });
  res.on('aborted', () => { failure = failure || abortError(); ended = true; wake(); if (onDone) onDone(); });
  const body = {
    // 背压透传（2026-12-15 模型下载 1.5GB 补齐）：队列本身无界，消费
    // 者写盘跟不上时 pause 停数据事件、drain 后 resume，防快源+慢盘
    // 把整包缓冲进内存。旧消费者不调用，行为不变；res 无 pause 时 no-op。
    pause: () => { try { if (res.pause) res.pause(); } catch (e) {} },
    resume: () => { try { if (res.resume) res.resume(); } catch (e) {} },
    cancel: async () => {
      if (cancelled) return;
      cancelled = true;
      ended = true;
      queue.length = 0;
      head = 0;
      wake();
      try { req.abort(); } catch (e) {}
      if (onDone) onDone();
    },
    getReader() {
      const self = this;
      return {
        read: async () => {
          for (;;) {
            const v = take();
            if (v !== null) return { done: false, value: v };
            if (cancelled || ended) {
              if (failure && !cancelled) throw failure;
              return { done: true, value: undefined };
            }
            await new Promise(r => { waiters.push(r); });
          }
        },
        cancel: () => self.cancel(),
        releaseLock() {},
      };
    },
    [Symbol.asyncIterator]() {
      return {
        next: async () => {
          for (;;) {
            const v = take();
            if (v !== null) return { done: false, value: v };
            if (cancelled || ended) {
              if (failure && !cancelled) throw failure;
              return { done: true, value: undefined };
            }
            await new Promise(r => { waiters.push(r); });
          }
        },
        return: async () => { await body.cancel(); return { done: true, value: undefined }; },
      };
    },
  };
  let consumed = null;
  const readAll = async () => {
    if (!consumed) {
      consumed = (async () => {
        const chunks = [];
        for await (const c of body) chunks.push(c);
        return Buffer.concat(chunks);
      })();
    }
    return consumed;
  };
  return {
    ok: res.statusCode >= 200 && res.statusCode < 300,
    status: res.statusCode,
    statusText: res.statusMessage || '',
    url,
    headers: headersGetter(res.headers),
    body,
    text: async () => (await readAll()).toString('utf8'),
    json: async () => JSON.parse((await readAll()).toString('utf8')),
    arrayBuffer: async () => {
      const b = await readAll();
      return b.buffer.slice(b.byteOffset, b.byteOffset + b.byteLength);
    },
  };
}

// 合成 3xx 响应（manual 模式 redirect 事件）：无正文，headers 带 location
// 等原始响应头，供 fetchManualRedirect 逐跳 guard 后发下一跳。
function syntheticRedirect(status, responseHeaders, url) {
  const raw = {};
  for (const k of Object.keys(responseHeaders || {})) {
    const v = responseHeaders[k];
    raw[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
  }
  const body = {
    pause: () => {},
    resume: () => {},
    cancel: async () => {},
    getReader: () => ({ read: async () => ({ done: true, value: undefined }), cancel: async () => {}, releaseLock() {} }),
    [Symbol.asyncIterator]: async function* () {},
  };
  return {
    ok: false,
    status,
    statusText: '',
    url,
    headers: headersGetter(raw),
    body,
    text: async () => '',
    json: async () => { throw new Error('redirect response has no body'); },
    arrayBuffer: async () => new ArrayBuffer(0),
  };
}

// createSessionFetch({ netImpl, session, credentials, guardHop,
//                      maxRedirects, onProxyFailure })
// 返回 fetch(url, init) 形态函数。init 支持 method/headers/body(string|
// Buffer|Uint8Array)/signal/redirect('manual'|'follow')/cache。
function createSessionFetch(opts = {}) {
  const netImpl = opts.netImpl;
  if (!netImpl || typeof netImpl.request !== 'function') throw new Error('createSessionFetch 需要 netImpl.request');
  const ses = opts.session || null;
  const credentials = Array.isArray(opts.credentials) ? opts.credentials : [];
  const guardHop = typeof opts.guardHop === 'function' ? opts.guardHop : null;
  const maxRedirects = opts.maxRedirects != null ? opts.maxRedirects : 10;
  const onProxyFailure = typeof opts.onProxyFailure === 'function' ? opts.onProxyFailure : null;

  // 单跳请求：manual 重定向，redirect 事件合成 3xx 返回（不 follow）。
  function singleHop(url, init) {
    return new Promise((resolve, reject) => {
      if (init.signal && init.signal.aborted) return reject(abortError());
      let req;
      try {
        req = netImpl.request({
          method: init.method || 'GET',
          url,
          session: ses || undefined,
          redirect: 'manual',
          cache: init.cache || 'no-store',
          headers: normalizeHeaders(init.headers),
        });
      } catch (e) { return reject(e); }
      let settled = false;
      let loginSupplied = false;
      const onAbort = () => { try { req.abort(); } catch (e) {} finish(reject, abortError()); };
      const cleanup = () => {
        if (init.signal && init.signal.removeEventListener) init.signal.removeEventListener('abort', onAbort);
      };
      // keepSignal：响应头到达后正文阶段仍须响应 abort（停滞超时/竞速落选
      // 靠它掐连接），监听器等正文 end/error/cancel 时由 wrapResponse 摘除。
      const finish = (fn, v, keepSignal) => {
        if (!settled) { settled = true; if (!keepSignal) cleanup(); fn(v); }
      };
      if (init.signal && init.signal.addEventListener) init.signal.addEventListener('abort', onAbort, { once: true });
      req.on('login', (authInfo, callback) => {
        // 只给代理供凭据（源站 401 绝不漏代理密码）；同一请求只供一次，
        // 供过还问=凭据被拒，空回调取消请求走 407/认证错误回退链。
        if (!authInfo || !authInfo.isProxy || loginSupplied) return callback();
        // 严格 host/port 匹配：删单凭据兜底——代理链/重定向把 login 问到
        // 别的 host:port 时，兜底会把用户代理密码漏给陌生代理。host 归一
        // （大小写/IPv6 方括号/尾随点）后逐字比，port 数值比。
        const normHost = h => String(h || '').trim().toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
        const host = normHost(authInfo.host);
        const cred = credentials.find(c => normHost(c.host) === host
          && Number(c.port) === Number(authInfo.port));
        if (!cred) return callback();
        loginSupplied = true;
        callback(cred.username, cred.password);
      });
      req.on('redirect', (statusCode, method, redirectUrl, responseHeaders) => {
        // 不调用 followRedirect（须同步、异步 guard 不可能）：Chromium
        // 取消本请求，我们把 3xx 合成 Response 交上层逐跳 guard。
        const headers = { ...(responseHeaders || {}) };
        if (!Object.keys(headers).some(k => k.toLowerCase() === 'location') && redirectUrl)
          headers.location = [redirectUrl];
        finish(resolve, syntheticRedirect(statusCode, headers, url));
      });
      req.on('response', res => {
        finish(resolve, wrapResponse(req, res, url, cleanup), true);
      });
      req.on('error', e => finish(reject, e));
      req.on('abort', () => finish(reject, abortError()));
      // 注：真 Electron 里 'close' 在 response 前即触发（实测），不能用它判失败
      try {
        if (init.body !== undefined && init.body !== null) {
          if (typeof init.body === 'string' || Buffer.isBuffer(init.body) || init.body instanceof Uint8Array)
            req.write(Buffer.isBuffer(init.body) ? init.body : Buffer.from(init.body));
          else throw new Error('session fetch 只支持 string/Buffer 请求体');
        }
        req.end();
      } catch (e) { finish(reject, e); }
    });
  }

  async function fetchOnce(url, init, retriedProxy) {
    const manual = init.redirect === 'manual';
    let current = String(url);
    let curInit = { ...init };
    for (let hop = 0; ; hop++) {
      if (!manual && guardHop) {
        const g = await guardHop(current);
        if (g && g.url) current = g.url;
      }
      let res;
      try {
        res = await singleHop(current, curInit);
      } catch (e) {
        if (!retriedProxy && onProxyFailure && isProxyAuthFailure(0, e)
            && /^(GET|HEAD)$/i.test(curInit.method || 'GET')) {
          await onProxyFailure({ status: 0, error: e, url: current });
          return fetchOnce(url, init, true);
        }
        throw e;
      }
      if (res.status === 407 && !retriedProxy && onProxyFailure
          && /^(GET|HEAD)$/i.test(curInit.method || 'GET')) {
        try { if (res.body && res.body.cancel) await res.body.cancel(); } catch (e) {}
        await onProxyFailure({ status: 407, url: current });
        return fetchOnce(url, init, true);
      }
      if (manual || !REDIRECT_STATUSES.includes(res.status)) return res;
      const loc = res.headers.get('location');
      if (!loc) return res;
      let next;
      try { next = new URL(loc, current); } catch (e) { return res; }
      if (hop >= maxRedirects) {
        try { if (res.body && res.body.cancel) await res.body.cancel(); } catch (e) {}
        throw new Error('重定向次数过多（>' + maxRedirects + '）');
      }
      try { if (res.body && res.body.cancel) await res.body.cancel(); } catch (e) {}
      const headers = normalizeHeaders(curInit.headers);
      if (next.origin !== new URL(current).origin) {
        for (const k of Object.keys(headers)) if (/^(authorization|cookie)$/i.test(k)) delete headers[k];
      }
      const method = String(curInit.method || 'GET').toUpperCase();
      if (res.status === 303 || ((res.status === 301 || res.status === 302) && method === 'POST')) {
        curInit = { ...curInit, method: 'GET', headers };
        delete curInit.body;
        for (const k of Object.keys(headers)) if (/^content-(type|length)$/i.test(k)) delete headers[k];
      } else {
        curInit = { ...curInit, headers };
      }
      current = next.href;
    }
  }

  return function sessionFetch(url, init = {}) {
    return fetchOnce(url, init || {}, false);
  };
}

module.exports = { parseProxyForSession, createSessionFetch, isProxyAuthFailure };
