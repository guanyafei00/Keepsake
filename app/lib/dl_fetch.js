// 下载字节（引擎/模型/运行时共用）：优先注入 fetch（生产走 session fetch，吃用户/系统代理；
// 单测可注入假 fetch），否则 https.get 直连（逐跳 SSRF 校验 + 钉 IP）。
// 与 asr.js 的模型下载同口径：只取 https、guard 逐跳校验、代理路径 skipDns（fake-ip 不误杀）。
'use strict';
const https = require('https');
const netguard = require('./netguard');

async function fetchBytes(url, opts = {}) {
  const fetchImpl = opts.fetchImpl || null;
  const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : 120 * 1000;
  if (fetchImpl) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => { try { ctrl.abort(); } catch (e) {} }, timeoutMs);
    try {
      const res = await netguard.fetchManualRedirect(
        (u, init) => fetchImpl(u, Object.assign({}, init, { signal: ctrl.signal })),
        url, { headers: { 'User-Agent': 'Keepsake/0.1' } },
        { guard: true, skipDns: true, maxRedirects: 5 });
      if (!res || res.status !== 200) throw new Error('下载失败 HTTP ' + (res && res.status));
      const ab = await res.arrayBuffer();
      return Buffer.from(ab);
    } finally { clearTimeout(timer); }
  }
  // https.get 直连：逐跳 SSRF 校验 + 钉 IP，并跟随重定向（npm registry 会 302 到 CDN）
  const depth = opts.maxRedirects != null ? opts.maxRedirects : 5;
  const get = (startUrl, left) => netguard.guardHttpsHop(startUrl, { skipDns: !!opts.transport, lookupImpl: opts.lookupImpl })
    .then(g => new Promise((resolve, reject) => {
      const reqOpts = {};
      if (g.addrs) reqOpts.lookup = netguard.pinnedLookup(g.addrs);
      const transport = opts.transport || https.get;
      let req;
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
      req.on('error', reject);
      if (req.setTimeout) req.setTimeout(timeoutMs, () => { try { req.destroy(new Error('下载超时（网络不稳）')); } catch (e) { reject(new Error('下载超时（网络不稳）')); } });
    }));
  return get(url, depth);
}

module.exports = { fetchBytes };
