// ===== 功能① D2：扩展 Service Worker（2026-11-30）=====
// 职责：右键菜单（页面/链接/图片/选区）→ POST {baseUrl}/add → badge 反馈。
// 通信对端是 Keepsake 回环桥（app/lib/bridge.js）：配对后存 { baseUrl, deviceKey } 于 chrome.storage.local。
// 端口自愈： Keepsake 桥端口冲突会 +1（最多 +20），配对响应和 /status 都带实际端口；
// 连不上时扫 7357..7377 做 /identity 身份挑战（不发凭据，HMAC 验明自家桥），找回来后写回存储。
'use strict';

const MENU_ROOT = 'ks-root';
const SCAN_PORTS = 20;   // 与 bridge.js PORT_TRIES 一致

// ---------- storage 快捷 ----------
const get = (keys) => chrome.storage.local.get(keys);
const set = (obj) => chrome.storage.local.set(obj);

// ---------- badge 反馈 ----------
function badge(text, color, ms) {
  try {
    chrome.action.setBadgeText({ text });
    chrome.action.setBadgeBackgroundColor({ color });
    if (ms) setTimeout(() => chrome.action.setBadgeText({ text: '' }), ms);
  } catch (e) {}
}

// ---------- 带 baseUrl + deviceKey 的 fetch ----------
async function apiFetch(path, { method = 'GET', body = null } = {}) {
  const { baseUrl, deviceKey } = await get(['baseUrl', 'deviceKey']);
  if (!baseUrl || !deviceKey) throw new Error('UNPAIRED');
  const headers = { 'Authorization': 'Bearer ' + deviceKey };
  if (body) headers['Content-Type'] = 'application/json';
  const res = await fetch(baseUrl + path, {
    method, headers,
    body: body ? JSON.stringify(body) : undefined,
    cache: 'no-store',
  });
  const json = await res.json().catch(() => null);
  return { code: res.status, json: json || {} };
}

// ---------- 端口自愈：身份挑战扫 7357..7377（3.1：绝不先发 deviceKey）----------
// 对每端口发随机 nonce 到 /identity（无凭据），服务端回 HMAC(deviceKey, nonce) 证明；
// 本地用 WebCrypto 算期望值比对，验明是自家桥后才写回 baseUrl 并发业务请求。
async function hmacHex(key, msg) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey('raw', enc.encode(key), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode(msg));
  return [...new Uint8Array(sig)].map(b => b.toString(16).padStart(2, '0')).join('');
}
async function rediscoverPort() {
  const { deviceKey } = await get(['deviceKey']);
  if (!deviceKey) return null;
  for (let i = 0; i <= SCAN_PORTS; i++) {
    const port = 7357 + i;
    const nonce = [...crypto.getRandomValues(new Uint8Array(16))].map(b => b.toString(16).padStart(2, '0')).join('');
    const expect = await hmacHex(deviceKey, 'keepsake-bridge-v2:' + port + ':' + self.location.origin + ':' + nonce);
    try {
      const res = await fetch('http://127.0.0.1:' + port + '/identity', {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ nonce }), cache: 'no-store',
      });
      const j = await res.json().catch(() => null);
      if (res.status === 200 && j && j.ok && j.app === 'keepsake-bridge'
          && Array.isArray(j.proofs) && j.proofs.some(p => p && p.proof === expect)) {
        const baseUrl = 'http://127.0.0.1:' + port;   // 只信扫描端口，不采信响应体 port（防中继）
        await set({ baseUrl });
        return baseUrl;
      }
    } catch (e) { /* 端口没开/占位进程，继续扫 */ }
  }
  return null;
}

// ---------- 推送一条 URL ----------
// 错误文案三态（D3）：未配对 / Keepsake 未运行或桥关闭（离线）/ 其他透传
const ERR_COPY = {
  UNPAIRED: '还没配对——点下方按钮去配对页，粘 Keepsake 设置页生成的配对码',
  OFFLINE: 'Keepsake 没连上——确认主程序在运行、设置页「浏览器插件桥」开关已打开',
};

async function pushHistory(entry) {
  try {
    const { ksHistory } = await get(['ksHistory']);
    const list = Array.isArray(ksHistory) ? ksHistory : [];
    list.unshift(entry);
    await set({ ksHistory: list.slice(0, 20) });
  } catch (e) {}
}

async function sendAdd(url, title) {
  if (!url || !/^https?:\/\//i.test(url)) return { ok: false, error: '这不是能保存的链接' };
  const { deviceKey } = await get(['deviceKey']);
  if (!deviceKey) {
    badge('✕', '#FF9500', 3500);   // 未配对用橙色：和离线区分开
    await pushHistory({ t: Date.now(), url, title: title || null, ok: false, err: ERR_COPY.UNPAIRED, kind: 'unpaired' });
    await set({ lastError: ERR_COPY.UNPAIRED });
    return { ok: false, error: ERR_COPY.UNPAIRED, kind: 'unpaired' };
  }
  try {
    const { code, json } = await apiFetch('/add', { method: 'POST', body: { url, title: title || null } });
    if (code === 200 && json.ok) {
      await pushHistory({ t: Date.now(), url, title: title || null, ok: true, eng: json.engine || null, dup: !!json.duplicate });
      await set({ lastError: null });
      return { ok: true, id: json.id };
    }
    // 明确的桥层错误（401/403/400）说明端口没漂，直接透传
    const err = json.error || ('HTTP ' + code);
    await pushHistory({ t: Date.now(), url, title: title || null, ok: false, err, kind: code === 401 ? 'unpaired' : 'bridge' });
    await set({ lastError: err });
    return { ok: false, error: err, kind: code === 401 ? 'unpaired' : 'bridge' };
  } catch (e) {
    // 网络层失败（桥没开 / 端口漂了 / Keepsake 没运行）→ 先试自愈
    const nb = await rediscoverPort().catch(() => null);
    if (nb) return sendAdd(url, title);   // 端口找回，重推一次
    badge('✕', '#FF3B30', 3500);
    await pushHistory({ t: Date.now(), url, title: title || null, ok: false, err: ERR_COPY.OFFLINE, kind: 'offline' });
    await set({ lastError: ERR_COPY.OFFLINE });
    return { ok: false, error: ERR_COPY.OFFLINE, kind: 'offline' };
  }
}

// ---------- 右键菜单 ----------
chrome.runtime.onInstalled.addListener(() => {
  chrome.contextMenus.removeAll(() => {
    chrome.contextMenus.create({ id: MENU_ROOT, title: '保存到 Keepsake', contexts: ['page', 'link', 'image', 'selection'] });
  });
});

chrome.contextMenus.onClicked.addListener(async (info, tab) => {
  // 四类上下文共用一个根菜单项，按 info 命中的字段分流
  let url = null, title = null;
  if (info.mediaType === 'image' && info.srcUrl) { url = info.srcUrl; }
  else if (info.linkUrl) { url = info.linkUrl; }
  else { url = info.pageUrl; title = (tab && tab.title) || null; }
  if (info.selectionText) { title = info.selectionText.slice(0, 80); url = url || info.pageUrl; }

  const r = await sendAdd(url, title);
  if (r.ok) { badge('✓', '#34C759', 2200); }
  else if (r.kind === 'offline') { /* badge/历史已在 sendAdd 里处理 */ }
  else if (r.kind !== 'unpaired') { badge('✕', '#FF3B30', 3500); }
});

// 工具栏点击交给 popup（manifest default_popup）；未配对/离线时 popup 内给引导文案
