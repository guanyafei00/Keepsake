// 出站 URL 安全闸（审查第二批 P1-2/P3）：媒体直链与封面拉取共用。
// 目标：只许公网 https（媒体直链 http 自动升 https 保 UX），内网/回环/链路本地/
// IPv4-mapped IPv6/DNS 解析到内网一律拒绝——页面数据（__INITIAL_STATE__ 等）可被污染，
// 直链 host 不能无条件信任。
const net = require('net');
const dns = require('dns');

// IPv4 是否非公网（私网/回环/链路本地/CGNAT/文档/基准/保留/组播/广播）
function isPrivateIPv4(ip) {
  const p = String(ip).split('.').map(Number);
  if (p.length !== 4 || p.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return true;   // 解析不了按危险处理
  const [a, b] = p;
  if (a === 0 || a === 10 || a === 127) return true;
  if (a === 100 && b >= 64 && b <= 127) return true;          // CGNAT 100.64/10
  if (a === 169 && b === 254) return true;                    // 链路本地（含云元数据 169.254.169.254）
  if (a === 172 && b >= 16 && b <= 31) return true;
  if (a === 192 && (b === 168 || b === 0 || b === 2)) return true;   // 私网 / 192.0.0/24 / TEST-NET-1
  if (a === 198 && (b === 51 || b === 18 || b === 19)) return true;   // TEST-NET-2 / 基准 198.18/15
  if (a === 203 && b === 0) return true;                       // TEST-NET-3 203.0.113/24（整段保守拒）
  if (a >= 224) return true;                                   // 组播+保留+广播
  return false;
}

// IPv6 展开为 8 组 16bit；非法返回 null。支持 :: 压缩与尾部 IPv4 点分。
function expandIPv6(ip) {
  let s = String(ip || '').trim().toLowerCase().replace(/^\[|\]$/g, '');
  const zone = s.indexOf('%');
  if (zone >= 0) s = s.slice(0, zone);                        // zone id 不改变地址归属判定
  const v4 = /(\d+\.\d+\.\d+\.\d+)$/.exec(s);
  if (v4) {
    if (!net.isIPv4(v4[1])) return null;
    const p = v4[1].split('.').map(Number);
    s = s.slice(0, v4.index) + ((p[0] << 8) | p[1]).toString(16) + ':' + ((p[2] << 8) | p[3]).toString(16);
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parse = part => part === '' ? [] : part.split(':').map(g => /^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN);
  let groups;
  if (halves.length === 2) {
    const l = parse(halves[0]), r = parse(halves[1]);
    if (l.length + r.length > 7) return null;
    groups = [...l, ...Array(8 - l.length - r.length).fill(0), ...r];
  } else {
    groups = parse(s);
    if (groups.length !== 8) return null;
  }
  if (groups.some(g => !Number.isInteger(g) || g < 0 || g > 0xffff)) return null;
  return groups;
}

function isPrivateIPv6(ip) {
  const g = expandIPv6(ip);
  if (!g) return true;
  const v4Of = () => [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255].join('.');
  // IPv4-mapped ::ffff:a.b.c.d 与 IPv4-compatible ::a.b.c.d（含 ::1/:: 本体走 v4 判定）
  if (g.slice(0, 5).every(x => x === 0) && (g[5] === 0xffff || g[5] === 0)) return isPrivateIPv4(v4Of());
  const v4OfGroups = (hi, lo) => [hi >> 8, hi & 255, lo >> 8, lo & 255].join('.');
  // P3 嵌入 IPv4 段判定：翻译/隧道前缀把 v4 藏进 v6，字面量看是公网 v6、
  // 实际落点是嵌入的 v4——嵌入私网必须拒（SSRF 绕过面）。
  // NAT64 well-known 64:ff9b::/96：末 32 位即目标 v4，按 v4 判定
  if (g[0] === 0x0064 && g[1] === 0xff9b && g.slice(2, 6).every(x => x === 0)) return isPrivateIPv4(v4Of());
  // NAT64 local-use 64:ff9b:1::/48（RFC 8215）：本地翻译段、嵌入位置随前缀
  // 长度变，整段非公网目的地，直接拒
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0x0001) return true;
  // 6to4 2002::/16：g[1..2] 即站点 v4，按 v4 判定
  if (g[0] === 0x2002) return isPrivateIPv4(v4OfGroups(g[1], g[2]));
  // Teredo 2001:0000::/32：g[2..3] 为服务器 v4，末 32 位为客户端外部 v4
  // 的按位取反（XOR ffffffff）——任一嵌入私网即拒
  if (g[0] === 0x2001 && g[1] === 0x0000)
    return isPrivateIPv4(v4OfGroups(g[2], g[3])) || isPrivateIPv4(v4OfGroups(g[6] ^ 0xffff, g[7] ^ 0xffff));
  if ((g[0] & 0xffc0) === 0xfe80) return true;                // fe80::/10 链路本地
  if ((g[0] & 0xfe00) === 0xfc00) return true;                // fc00::/7 ULA
  if ((g[0] & 0xff00) === 0xff00) return true;                // 组播
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;        // 文档段 2001:db8::/32
  if ((g[0] & 0xfff0) === 0x3ff0) return true;                // 文档段 3fff::/20（RFC 9637）
  if (g[0] === 0x5f00) return true;                           // SRv6 SIDs 5f00::/16，非公网目的地
  // IETF 特殊登记 2001::/23（Teredo 已在上方按嵌入 v4 判定）：基准 2001:2::/48、
  // AMT 2001:3::/32、AS112 2001:4:112::/48、ORCHIDv2 2001:20::/28 等整段非公网
  if (g[0] === 0x2001 && g[1] < 0x0200) return true;
  if (g[0] === 0x0100 && (g[1] & 0xffc0) === 0) return true;  // 100::/64 丢弃段（近似）
  // P3 特殊段未全覆盖收口：全局单播只有 2000::/3。段外一律非公网——含
  // fec0::/10 站点本地（已废弃）、::ffff:0:0/96 IPv4-translated（SIIT 嵌入 v4）、
  // 未分配保留段（4000::/3 等）。NAT64 well-known 已在上方按嵌入 v4 放行/拒绝。
  if ((g[0] & 0xe000) !== 0x2000) return true;
  return false;
}

// host（URL.hostname 形态，IPv6 带方括号）是否内网/本地名
function isPrivateHost(hostname) {
  let h = String(hostname || '').trim().toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!h) return true;
  if (h === 'localhost' || h.endsWith('.localhost') || h.endsWith('.local') || h.endsWith('.internal') || h.endsWith('.home.arpa')) return true;
  if (net.isIPv4(h)) return isPrivateIPv4(h);
  if (net.isIPv6(h)) return isPrivateIPv6(h);
  if (h.includes(':')) return true;                           // 形似 IPv6 却解析不了
  return false;
}

// 媒体直链规范化：https 公网才放行；http 公网升 https（CDN 直链常见 http 形态，
// 升 https 保归档 UX，内网 http 不给升格机会直接拒）。非法返回 null。
function normalizeMediaUrl(url) {
  let u;
  try { u = new URL(String(url || '')); } catch (e) { return null; }
  if (u.protocol !== 'https:' && u.protocol !== 'http:') return null;
  if (u.username || u.password) return null;                  // 直链不该带 userinfo（伪造 host 经典手法）
  if (isPrivateHost(u.hostname)) return null;
  u.protocol = 'https:';
  return u.href;
}

// DNS 校验：host 解析出的全部地址必须公网；返回地址表供连接钉住（防校验后重绑定）。
// IP 字面量直接判定不查 DNS。lookupImpl 可注入（单测）。
// P3（夜审计·安全⑥）：DNS 无超时——解析器挂死/慢响应时调用方（直链下载、
// 封面、guardedFetchBuffer 的总 deadline）全被无限拖住，req 超时在连接
// 发出后才起算救不了。默认 8s 上限（opts.timeoutMs 可调，<=0 不设限仅供
// 特殊调用方）；超时抛错带 code=DNS_TIMEOUT，迟到结果丢弃不采信。
const DNS_TIMEOUT_MS = 8000;
async function resolvePublicHost(hostname, lookupImpl, opts = {}) {
  const h = String(hostname || '').replace(/^\[|\]$/g, '');
  if (isPrivateHost(h)) throw new Error('地址为内网/本地，已拒绝: ' + h);
  if (net.isIP(h)) return [{ address: h, family: net.isIPv6(h) ? 6 : 4 }];
  const lookup = lookupImpl || ((host, opts2) => dns.promises.lookup(host, opts2));
  const timeoutMs = opts.timeoutMs !== undefined ? Number(opts.timeoutMs) : DNS_TIMEOUT_MS;
  let addrs;
  if (timeoutMs > 0) {
    let timer = null;
    try {
      addrs = await Promise.race([
        Promise.resolve().then(() => lookup(h, { all: true, verbatim: true })),
        new Promise((_, reject) => {
          timer = setTimeout(() => {
            const e = new Error('DNS 解析超时（' + Math.round(timeoutMs / 1000) + 's）: ' + h);
            e.code = 'DNS_TIMEOUT';
            reject(e);
          }, timeoutMs);
          // 不 unref：超时保证须在空事件循环下也成立（迟到解析结果丢弃）
        }),
      ]);
    } finally { if (timer) clearTimeout(timer); }
  } else {
    addrs = await lookup(h, { all: true, verbatim: true });
  }
  const list = (Array.isArray(addrs) ? addrs : [addrs]).filter(a => a && a.address);
  if (!list.length) throw new Error('DNS 无解析结果: ' + h);
  for (const a of list) {
    const priv = net.isIPv6(a.address) ? isPrivateIPv6(a.address) : isPrivateIPv4(a.address);
    if (priv) throw new Error('域名解析到内网地址，已拒绝: ' + h);
  }
  return list;
}

// 已校验地址钉住：Node 连接时不再二次解析，DNS 重绑定窗口关闭（SNI/证书仍按 hostname）
function pinnedLookup(addrs) {
  return (hostname, o, cb) => {
    if (typeof o === 'function') { cb = o; o = {}; }
    if (o && o.all) return cb(null, addrs);
    const want = o && o.family ? addrs.find(a => a.family === o.family) : addrs[0];
    const pick = want || addrs[0];
    cb(null, pick.address, pick.family);
  };
}

// 引擎/更新/ASR 下载每跳闸（bug hunt P2 安全①③）：初始 URL 在 allowlist/
// pin 清单里不等于重定向安全——镜像/CDN 302 到内网（169.254.169.254、
// 127.0.0.1 管理口）旧实现直接跟随发 GET。现每跳（含首跳）严格校验：
// https-only（不做 http 升格，引擎源本就全 https）、拒 userinfo、拒内网/
// 本地字面量与本地名、DNS 全地址公网；返回 addrs 供 https.get 连接钉 IP。
// opts.skipDns：跳过本地 DNS 判定、只留协议/userinfo/字面量闸。两种
// 合法场景：①注入假 transport/fetchImpl 的单测（根本不连网）；
// ②生产走 Electron session/用户代理时（2026-12-15 P1）：连接由
// Chromium/代理建立、DNS 在代理侧或系统解析，本地预解析既钉不住 IP
// 又会误杀 fake-ip TUN 的 198.18/15 应答（198.18/15 在本地判定里是
// 基准保留段，TUN 却靠它拦截转发）。直连 Node https.get 路径仍做
// DNS 全校验+钉 IP，不传 skipDns。opts.lookupImpl 注入时照常做 DNS
// 判定（单测可验 DNS 解析到内网被拒）。
async function guardHttpsHop(url, opts = {}) {
  let u;
  try { u = new URL(String(url || '')); } catch (e) { throw new Error('地址无效，已拒绝: ' + String(url || '').slice(0, 120)); }
  if (u.protocol !== 'https:') throw new Error('只许 https 地址，已拒绝: ' + String(url || '').slice(0, 120));
  if (u.username || u.password) throw new Error('地址带 userinfo，已拒绝: ' + u.origin);
  if (isPrivateHost(u.hostname)) throw new Error('地址为内网/本地，已拒绝: ' + u.hostname);
  if (opts.skipDns && !opts.lookupImpl) return { url: u.href, addrs: null };
  const addrs = await resolvePublicHost(u.hostname, opts.lookupImpl,
    opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {});
  return { url: u.href, addrs };
}

// fetch 手动重定向（bug hunt P2 安全① / P3 Notify·AI 重定向带 body）：
// 全局 fetch 默认自动跟随——引擎下载 302 到内网照跟；POST 的 body 与
// Authorization 在 307/308 下被原样带到跳转目标（pushplus token 在 body、
// AI 请求体含用户文稿）。现统一 manual 逐跳：
// - opts.guard=true（引擎/清单下载）：每跳 guardHttpsHop 全校验（走
//   session/代理时 skipDns 只留字面量闸，见 guardHttpsHop）；跨域跳转放行（GitHub
//   →objects.githubusercontent.com 是正常形态），但跨域剥 Authorization/
//   Cookie 头。
// - opts.sameOriginOnly=true（Notify/AI，用户自配端点可为 localhost
//   http，不做公网闸）：只跟同源跳转，跨域 3xx 原样返回由调用方判失败，
//   body/token 绝不离源。303（及 POST 的 301/302）按 fetch 语义转 GET
//   并丢 body。
// 返回最终 Response；跳转超限抛错。
function plainHeaders(headers) {
  const out = {};
  if (!headers) return out;
  if (typeof headers.forEach === 'function' && typeof headers.get === 'function') {
    headers.forEach((v, k) => { out[k] = v; });
    return out;
  }
  if (Array.isArray(headers)) {
    for (const pair of headers) if (pair && pair.length >= 2) out[String(pair[0])] = String(pair[1]);
    return out;
  }
  return { ...headers };
}
async function fetchManualRedirect(fetchImpl, url, init = {}, opts = {}) {
  const maxRedirects = opts.maxRedirects != null ? opts.maxRedirects : 5;
  let current = String(url || '');
  let curInit = { ...init, headers: plainHeaders(init.headers), redirect: 'manual' };
  for (let hop = 0; ; hop++) {
    if (opts.guard) {
      const g = await guardHttpsHop(current, {
        skipDns: !!opts.skipDns, lookupImpl: opts.lookupImpl, timeoutMs: opts.dnsTimeoutMs,
      });
      current = g.url;
    }
    const res = await fetchImpl(current, curInit);
    const status = res && res.status;
    const loc = res && res.headers && typeof res.headers.get === 'function'
      ? res.headers.get('location') : null;
    if (![301, 302, 303, 307, 308].includes(status) || !loc) return res;
    let next;
    try { next = new URL(loc, current); } catch (e) { return res; }
    if (hop >= maxRedirects) {
      try { if (res.body && res.body.cancel) res.body.cancel().catch(() => {}); } catch (e) {}
      throw new Error('重定向次数过多（>' + maxRedirects + '）');
    }
    if (opts.sameOriginOnly && next.origin !== new URL(current).origin) return res;
    try { if (res.body && res.body.cancel) res.body.cancel().catch(() => {}); } catch (e) {}
    const headers = { ...(curInit.headers || {}) };
    if (next.origin !== new URL(current).origin) {
      for (const k of Object.keys(headers)) {
        if (/^(authorization|cookie)$/i.test(k)) delete headers[k];
      }
    }
    const method = String(curInit.method || 'GET').toUpperCase();
    if (status === 303 || ((status === 301 || status === 302) && method === 'POST')) {
      curInit = { ...curInit, method: 'GET', headers };
      delete curInit.body;
      for (const k of Object.keys(headers)) {
        if (/^content-(type|length)$/i.test(k)) delete headers[k];
      }
    } else {
      curInit = { ...curInit, headers };
    }
    current = next.href;
  }
}

// 响应正文限读（bug hunt P3 多处响应无大小上限）：流式计数超限即掐断，
// 返回 { text, truncated }；无流式 body 的假 Response 回落 text() 后按
// 字节复核截断。调用方按 truncated 判失败或降级，绝不整包入内存。
async function readBodyCapped(res, maxBytes) {
  const cap = maxBytes > 0 ? maxBytes : 1024 * 1024;
  if (res && res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let size = 0, truncated = false;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
      size += buf.length;
      if (size > cap) {
        truncated = true;
        chunks.push(buf.subarray(0, buf.length - (size - cap)));
        try { await reader.cancel(); } catch (e) {}
        break;
      }
      chunks.push(buf);
    }
    return { text: Buffer.concat(chunks).toString('utf8'), truncated };
  }
  if (res && res.body && typeof res.body[Symbol.asyncIterator] === 'function') {
    const chunks = [];
    let size = 0, truncated = false;
    for await (const c of res.body) {
      const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
      size += buf.length;
      if (size > cap) {
        truncated = true;
        chunks.push(buf.subarray(0, buf.length - (size - cap)));
        try { if (res.body.cancel) await res.body.cancel(); } catch (e) {}
        break;
      }
      chunks.push(buf);
    }
    return { text: Buffer.concat(chunks).toString('utf8'), truncated };
  }
  let text = res && typeof res.text === 'function' ? await res.text() : '';
  if (!text && res && typeof res.json === 'function') {
    // 无流式 body 的假 Response 兼容（真实 Response 有 body reader 走上方）
    try { text = JSON.stringify(await res.json()) || ''; } catch (e) { text = ''; }
  }
  if (Buffer.byteLength(text, 'utf8') > cap) {
    return { text: Buffer.from(text, 'utf8').subarray(0, cap).toString('utf8'), truncated: true };
  }
  return { text, truncated: false };
}

// 直链下载每跳闸（复审 P1）：与封面同款逐跳校验下沉到下载本身——
// normalizeMediaUrl（https-only/http 公网升 https/userinfo 拒/内网字面量拒）
// + resolvePublicHost（DNS 全地址公网）+ 连接钉住已校验 IP。重定向由调用方
// 跟随、每跳重新调用本函数，故 302 到内网/DNS 重绑定都在连接前被拒。
// 返回 req（调用方挂 error/timeout/destroy）；校验失败抛错且不发任何请求。
async function guardedMediaGet(url, opts = {}, onResponse) {
  const normalized = normalizeMediaUrl(url);
  if (!normalized) throw new Error('媒体直链未通过安全校验（非 https 公网地址），已拒绝下载');
  const u = new URL(normalized);
  const addrs = await resolvePublicHost(u.hostname, opts.lookupImpl);
  const getImpl = opts.getImpl || require('https').get;
  return getImpl(normalized, { headers: opts.headers || {}, lookup: pinnedLookup(addrs) }, onResponse);
}

// 公网 https URL 全校验（规范化 + DNS 全地址公网）：Chromium 页面加载等无法钉 IP
// 的场景用它做加载前预检，返回规范化 URL（http 公网升 https）；不合格抛错。
async function assertPublicHttpsUrl(url, lookupImpl) {
  const normalized = normalizeMediaUrl(url);
  if (!normalized) throw new Error('地址未通过安全校验（非 https 公网地址），已拒绝: ' + String(url || '').slice(0, 120));
  await resolvePublicHost(new URL(normalized).hostname, lookupImpl);
  return normalized;
}

// 通用受闸拉取（v0.4.5 审查第二批：文章图片 / RSS feed 共用）：每跳（含首跳与
// 每次重定向）normalizeMediaUrl（https-only、http 公网升 https、userinfo/内网
// 字面量拒）+ resolvePublicHost（DNS 全地址公网）+ 连接钉住已校验 IP；
// 流式大小上限（超限即掐断，不整包入内存后再判）+ 总超时 + 重定向上限。
// 成功返回 { buffer, contentType, finalUrl, status }；失败抛错并带 code
// （SSRF / REDIRECTS / TOO_LARGE / TIMEOUT / HTTP + status）供调用方映射人话。
async function guardedFetchBuffer(url, opts = {}) {
  const maxBytes = opts.maxBytes > 0 ? opts.maxBytes : 20 * 1024 * 1024;
  const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : 30000;
  const maxRedirects = opts.maxRedirects != null ? opts.maxRedirects : 6;
  const deadline = Date.now() + timeoutMs;
  let current = String(url || '');
  for (let hop = 0; ; hop++) {
    if (hop > maxRedirects) {
      const e = new Error('重定向次数过多（>' + maxRedirects + '）'); e.code = 'REDIRECTS'; throw e;
    }
    const normalized = normalizeMediaUrl(current);
    if (!normalized) {
      const e = new Error('地址未通过安全校验（非 https 公网地址），已拒绝: ' + current.slice(0, 120));
      e.code = 'SSRF'; throw e;
    }
    let addrs;
    try {
      // P3 安全⑥：DNS 阶段同样吃总 deadline，不许解析挂死越过总超时
      addrs = await resolvePublicHost(new URL(normalized).hostname, opts.lookupImpl,
        { timeoutMs: Math.max(1, Math.min(DNS_TIMEOUT_MS, deadline - Date.now())) });
    } catch (err) { err.code = err.code || 'SSRF'; throw err; }
    const remain = deadline - Date.now();
    if (remain <= 0) { const e = new Error('拉取超时 ' + Math.round(timeoutMs / 1000) + 's'); e.code = 'TIMEOUT'; throw e; }
    const getImpl = opts.getImpl || require('https').get;
    const res = await new Promise((resolve, reject) => {
      let req;
      const timer = setTimeout(() => {
        const e = new Error('拉取超时 ' + Math.round(timeoutMs / 1000) + 's'); e.code = 'TIMEOUT';
        try { req.destroy(e); } catch (_) { reject(e); }
      }, remain);
      try {
        req = getImpl(normalized, { headers: opts.headers || {}, lookup: pinnedLookup(addrs) }, r => {
          clearTimeout(timer);
          resolve({ req, res: r });
        });
      } catch (e) { clearTimeout(timer); reject(e); return; }
      req.on('error', e => { clearTimeout(timer); reject(e); });
      if (req.setTimeout) req.setTimeout(remain, () => {
        const e = new Error('拉取超时 ' + Math.round(timeoutMs / 1000) + 's'); e.code = 'TIMEOUT';
        req.destroy(e);
      });
    });
    const { req, res: r } = res;
    if ([301, 302, 303, 307, 308].includes(r.statusCode) && r.headers.location) {
      r.resume();
      try { current = new URL(r.headers.location, normalized).href; }
      catch (e) { const err = new Error('重定向地址无效'); err.code = 'SSRF'; throw err; }
      continue;   // 下一跳重新全校验（302 到内网/DNS 重绑定在连接前拒）
    }
    if (r.statusCode !== 200) {
      r.resume();
      const e = new Error('HTTP ' + r.statusCode); e.code = 'HTTP'; e.status = r.statusCode; throw e;
    }
    const declared = parseInt(r.headers['content-length'] || '0', 10) || 0;
    if (declared > maxBytes) {
      r.resume(); try { req.destroy(); } catch (e) {}
      const e = new Error('响应过大（>' + Math.round(maxBytes / 1024 / 1024) + 'MB），已中止'); e.code = 'TOO_LARGE'; throw e;
    }
    const buffer = await new Promise((resolve, reject) => {
      const chunks = [];
      let size = 0, settled = false;
      const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
      const timer = setTimeout(() => {
        const e = new Error('拉取超时 ' + Math.round(timeoutMs / 1000) + 's'); e.code = 'TIMEOUT';
        try { req.destroy(e); } catch (_) {}
        done(reject, e);
      }, Math.max(1, deadline - Date.now()));
      r.on('data', c => {
        size += c.length;
        if (size > maxBytes) {
          const e = new Error('响应过大（>' + Math.round(maxBytes / 1024 / 1024) + 'MB），已中止'); e.code = 'TOO_LARGE';
          try { req.destroy(e); } catch (_) {}
          done(reject, e);
          return;
        }
        chunks.push(c);
      });
      r.on('error', e => done(reject, e));
      r.on('end', () => done(resolve, Buffer.concat(chunks)));
    });
    return {
      buffer,
      contentType: String(r.headers['content-type'] || '').split(';')[0].trim().toLowerCase(),
      finalUrl: normalized,
      status: r.statusCode,
    };
  }
}

// 封面拉取转 dataURL：逐跳校验（协议/host/DNS）+ 连接钉住已校验 IP（custom lookup），
// 总超时（P2：跨重定向/DNS/读体的单一 deadline，旧实现每跳重置 5s socket 超时，
// 6 跳慢重定向可拖 35s+）+ 2MB 上限 + 重定向 ≤6 + 只收 image/*。失败抛错，调用方降级无图。
async function fetchPublicImageDataUrl(url, opts = {}, redirects = 0) {
  if (redirects > 6) throw new Error('封面重定向次数过多');
  const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : 10000;
  const deadline = opts._deadline || (Date.now() + timeoutMs);
  const remain = () => deadline - Date.now();
  if (remain() <= 0) { const e = new Error('封面拉取总超时'); e.code = 'TIMEOUT'; throw e; }
  const u = new URL(String(url));
  if (u.protocol !== 'http:' && u.protocol !== 'https:') throw new Error('封面协议非法');
  if (u.username || u.password) throw new Error('封面地址带 userinfo，已拒绝');
  const addrs = await resolvePublicHost(u.hostname, opts.lookupImpl,
    { timeoutMs: Math.max(1, Math.min(DNS_TIMEOUT_MS, remain())) });
  if (remain() <= 0) { const e = new Error('封面拉取总超时'); e.code = 'TIMEOUT'; throw e; }
  const mod = u.protocol === 'https:' ? require('https') : require('http');
  const getImpl = opts.getImpl || mod.get.bind(mod);
  return new Promise((resolve, reject) => {
    const lookup = pinnedLookup(addrs);
    let req, settled = false;
    const done = (fn, v) => { if (!settled) { settled = true; clearTimeout(timer); fn(v); } };
    const timer = setTimeout(() => {
      const e = new Error('封面拉取总超时'); e.code = 'TIMEOUT';
      try { req && req.destroy(e); } catch (_) {}
      done(reject, e);
    }, Math.max(1, remain()));
    try {
      req = getImpl(u.href, {
        headers: { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/130.0.0.0 Safari/537.36' },
        lookup,
      }, res => {
        if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
          res.resume();
          const next = new URL(res.headers.location, u.href).href;
          // 每跳重新全校验，且共用同一总 deadline（不重置时钟）
          fetchPublicImageDataUrl(next, { ...opts, _deadline: deadline }, redirects + 1)
            .then(v => done(resolve, v), e => done(reject, e));
          return;
        }
        if (res.statusCode !== 200) { res.resume(); return done(reject, new Error('HTTP ' + res.statusCode)); }
        const chunks = [];
        let size = 0;
        res.on('data', c => {
          size += c.length;
          if (size > 2 * 1024 * 1024) { try { req.destroy(new Error('封面过大')); } catch (_) {} done(reject, new Error('封面过大')); return; }
          chunks.push(c);
        });
        res.on('error', e => done(reject, e));
        res.on('end', () => {
          const ct = String(res.headers['content-type'] || '').split(';')[0].trim().toLowerCase();
          if (ct && !/^image\//i.test(ct)) return done(reject, new Error('封面响应非图片: ' + ct));
          done(resolve, 'data:' + (ct || 'image/jpeg') + ';base64,' + Buffer.concat(chunks).toString('base64'));
        });
      });
    } catch (e) { return done(reject, e); }
    req.on('error', e => done(reject, e));
    if (req.setTimeout) req.setTimeout(Math.max(1, remain()), () => req.destroy(new Error('封面拉取总超时')));
  });
}

module.exports = { isPrivateIPv4, isPrivateIPv6, expandIPv6, isPrivateHost, normalizeMediaUrl, resolvePublicHost, fetchPublicImageDataUrl, guardedMediaGet, pinnedLookup, assertPublicHttpsUrl, guardedFetchBuffer, guardHttpsHop, fetchManualRedirect, readBodyCapped, DNS_TIMEOUT_MS };
