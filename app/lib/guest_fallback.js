'use strict';
// 游客态失败回落分类器（subs 清单 + queue 本体共用同一口径，2026-12-16）。
// 保号原则：游客失败后立刻带登录态重打，只对「登录能解决」的原因成立
// （私密/年龄门/会员/需登录/403 登录墙）；限流/验证码/拦截时带登录态
// 重打等于把账号送进风控面，网络/404/引擎缺失时登录也解决不了——
// 一律不回落、不坐实 auth。未知错误默认不回落（白名单制）。
const fs = require('fs');

// 硬拒绝类：即便 duplicate 升级置了强制登录重试标志也不立即带登录态
// 重打（风控面）。其余 no 类（网络/404/未知）在强制标志下可回落。
const HARD_NO = [
  /\b(412|429)\b/, /-352\b/, /rate.?limit/i, /too many requests/i,
  /请求过于频繁|频控/, /precondition failed/i,
  /captcha/i, /验证码|人机验证|滑块/, /confirm you'?re not a bot/i, /not a bot/i,
  /\bblocked\b/i, /风控|拦截|账号异常|访问受限|temporarily blocked/i,
];
const NO_FALLBACK = [
  /\b404\b/, /not found/i, /不存在|已删除|已下架|deleted|removed by|gone/i,
  /enoent/i, /spawn .*?(enoent|not found)/i, /引擎尚未就绪|下载引擎|no such file/i,
  /timeout|timed out|etimedout|econnreset|econnrefused|enotfound|eai_again|network|网络|socket|unable to (download|connect|fetch)/i,
  /http error 5\d\d/i, /\b50[0-9]\b.*(server|gateway)/i,
  /unsupported url/i, /no video formats/i, /无法解析|未取得媒体直链/,
];
const AUTH_FALLBACK = [
  /private/i, /私密|仅自己可见|仅好友可见|不公开/,
  /age.?restrict|confirm your age|sign in to confirm your age|年龄限制|未成年/i,
  /members?.?only|join this channel|会员专享|大会员|充电专属|付费会员|premium only/i,
  /login required|sign in|log in|please login|需登录|请登录|登录后|登录才能|未登录/i,
  /needs?_auth|authentication required|unauthorized|\b401\b/i,
  // 403 登录墙：裸 403/forbidden 视为登录墙（blocked/captcha 已在
  // HARD_NO 先行拦截，不会走到这里）
  /\b403\b/, /forbidden/i,
];
// 返回 'auth'（可回落）| 'hard-no'（风控类，强制标志也不回落）| 'no'
function classifyGuestFailure(msg) {
  const s = String((msg && msg.message) || msg || '');
  if (!s) return 'no';
  if (HARD_NO.some(re => re.test(s))) return 'hard-no';
  if (AUTH_FALLBACK.some(re => re.test(s))) return 'auth';
  if (NO_FALLBACK.some(re => re.test(s))) return 'no';
  return 'no';   // 未知默认不回落：登录态不是万能重试
}
function guestFallbackAllowed(msg, opts = {}) {
  const c = classifyGuestFailure(msg);
  if (c === 'auth') return true;
  // duplicate 升级的强制登录重试：未知/网络类也回落一次（后来者已
  // 明示要登录态），但风控硬拒绝类仍不立即带登录态重打。
  return !!opts.forceAuth && c !== 'hard-no';
}

// ===== hasAuth 按站点判 =====
// cookie 文件存在 ≠ 有该站登录态：解析 Netscape cookies.txt 域名列，
// 只认目标 host 的后缀匹配（.bilibili.com 覆盖 space.bilibili.com）。
// 浏览器直读无法廉价预判站点，视为有（引擎自选）；Pixiv OAuth 只算
// pixiv.net。解析结果按 mtime+size 缓存，避免每任务重读文件。
const _cookieDomainCache = new Map();   // path -> {mtimeMs,size,domains:Set}
function cookieDomains(cookiePath) {
  if (!cookiePath) return null;
  try {
    const st = fs.statSync(cookiePath);
    if (!st.isFile() || st.size === 0) return null;
    const hit = _cookieDomainCache.get(cookiePath);
    if (hit && hit.mtimeMs === st.mtimeMs && hit.size === st.size) return hit.domains;
    const domains = new Set();
    for (const line of fs.readFileSync(cookiePath, 'utf8').split(/\r?\n/)) {
      const t = line.trim();
      if (!t) continue;
      const body = t.startsWith('#HttpOnly_') ? t.slice('#HttpOnly_'.length)
        : t.startsWith('#') ? null : t;
      if (!body) continue;
      const domain = (body.split('\t')[0] || '').trim().replace(/^\./, '').toLowerCase();
      if (domain && domain.includes('.')) domains.add(domain);
    }
    _cookieDomainCache.set(cookiePath, { mtimeMs: st.mtimeMs, size: st.size, domains });
    return domains;
  } catch (e) { return null; }
}
// YouTube 登录 cookie 可能只落在 google.com 域；yt-dlp 同样会带。
const HOST_ALIASES = [
  { host: /(^|\.)youtube\.com$/, domains: ['youtube.com', 'google.com'] },
  { host: /(^|\.)youtu\.be$/, domains: ['youtube.com', 'google.com'] },
  { host: /(^|\.)bilibili\.com$/, domains: ['bilibili.com'] },
];
function hostOf(url) {
  try { return new URL(String(url || '')).hostname.toLowerCase(); } catch (e) { return ''; }
}
function hasAuthForUrl(url, opts = {}) {
  const host = hostOf(url);
  if (opts.cookieBrowser) return true;   // 浏览器登录态无法按站预判，引擎自选
  if (host && /(^|\.)pixiv\.net$/.test(host)) {
    // Pixiv 只认 OAuth token 配置，cookie 对它无效
    if (opts.pixivCfgPath) { try { if (fs.existsSync(opts.pixivCfgPath)) return true; } catch (e) {} }
    if (opts.pixivAuthPath) {
      try { if (JSON.parse(fs.readFileSync(opts.pixivAuthPath, 'utf8')).refresh_token) return true; } catch (e) {}
    }
    // 无 token 时仍看 cookie 域名（gallery-dl 部分 pixiv 形态吃 cookie）
  }
  const domains = cookieDomains(opts.cookiePath);
  if (!domains || !domains.size) return false;
  if (!host) return domains.size > 0;   // 无目标 URL 时退化为「有任一登录态」
  const alias = HOST_ALIASES.find(a => a.host.test(host));
  const want = alias ? alias.domains : [host];
  for (const d of domains) {
    for (const w of want) {
      if (w === d || w.endsWith('.' + d) || d.endsWith('.' + w)) return true;
    }
  }
  return false;
}
module.exports = { classifyGuestFailure, guestFallbackAllowed, hasAuthForUrl, cookieDomains };
