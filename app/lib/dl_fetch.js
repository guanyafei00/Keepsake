// 下载字节（引擎/模型/运行时共用）：优先注入 fetch（生产走 session fetch，吃用户/系统代理；
// 单测可注入假 fetch），否则 https.get 直连（逐跳 SSRF 校验 + 钉 IP）。
// 与 asr.js 的模型下载同口径：只取 https、guard 逐跳校验、代理路径 skipDns（fake-ip 不误杀）。
'use strict';
const https = require('https');
const netguard = require('./netguard');

async function fetchBytes(url, opts = {}) {
  const fetchImpl = opts.fetchImpl || null;
  const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : 120 * 1000;
  // V09-07：外部中止信号（取消引擎模型/运行时下载用）。与内部超时信号共用一个控制器：
  // 外部 abort 时立即中断请求，且 fetch 路径要把 signal 透传给注入的 fetchImpl。
  const extSignal = opts.signal || null;
  if (fetchImpl) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, timeoutMs);
    const onExtAbort = () => { try { ctrl.abort(); } catch (e) {} };
    if (extSignal) {
      if (extSignal.aborted) { try { ctrl.abort(); } catch (e) {} }
      else if (typeof extSignal.addEventListener === 'function') extSignal.addEventListener('abort', onExtAbort, { once: true });
    }
    try {
      const res = await netguard.fetchManualRedirect(
        (u, init) => fetchImpl(u, Object.assign({}, init, { signal: ctrl.signal })),
        url, { headers: { 'User-Agent': 'Keepsake/0.1' } },
        { guard: true, skipDns: true, maxRedirects: 5 });
      if (!res || res.status !== 200) throw new Error('下载失败 HTTP ' + (res && res.status));
      const ab = await res.arrayBuffer();
      return Buffer.from(ab);
    } finally {
      clearTimeout(timer);
      if (extSignal && typeof extSignal.removeEventListener === 'function') extSignal.removeEventListener('abort', onExtAbort);
    }
  }
  // https.get 直连：逐跳 SSRF 校验 + 钉 IP，并跟随重定向（npm registry 会 302 到 CDN）
  const depth = opts.maxRedirects != null ? opts.maxRedirects : 5;
  const get = (startUrl, left) => netguard.guardHttpsHop(startUrl, { skipDns: !!opts.transport, lookupImpl: opts.lookupImpl })
    .then(g => new Promise((resolve, reject) => {
      if (extSignal && extSignal.aborted) return reject(new Error('已取消'));
      const reqOpts = {};
      if (g.addrs) reqOpts.lookup = netguard.pinnedLookup(g.addrs);
      const transport = opts.transport || https.get;
      let req;
      const onAbort = () => { try { if (req) req.destroy(new Error('已取消')); } catch (e) {} };
      try {
        req = transport(g.url, reqOpts, res => {
          if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && left > 0) {
            res.resume();
            let next;
            try { next = new URL(res.headers.location, g.url).href; } catch (e) { return reject(new Error('重定向地址无效')); }
            return resolve(get(next, left - 1));
          }
          if (res.statusCode !== 200) { res.resume(); return reject(new Error('下载失败 HTTP ' + res.statusCode)); }
          const chunks = [];
          res.on('data', c => chunks.push(c));
          res.on('error', reject);
          res.on('end', () => resolve(Buffer.concat(chunks)));
        });
      } catch (e) { return reject(e); }
      if (extSignal && typeof extSignal.addEventListener === 'function') extSignal.addEventListener('abort', onAbort, { once: true });
      req.on('error', reject);
      if (req.setTimeout) req.setTimeout(timeoutMs, () => { try { req.destroy(new Error('下载超时（网络不稳）')); } catch (e) { reject(new Error('下载超时（网络不稳）')); } });
    }));
  return get(url, depth);
}

module.exports = { fetchBytes };
