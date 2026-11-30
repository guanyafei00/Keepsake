// ===== 功能① D2：扩展 Service Worker（2026-11-30）=====
// 职责：右键菜单（页面/链接/图片/选区）→ POST {baseUrl}/add → badge 反馈。
// 通信对端是 Keepsake 回环桥（app/lib/bridge.js）：配对后存 { baseUrl, deviceKey } 于 chrome.storage.local。
// 端口自愈： Keepsake 桥端口冲突会 +1（最多 +20），配对响应和 /status 都带实际端口；
// 连不上时扫 7357..7377 的 /status（带凭据，只有自家桥认识），找回来后写回存储。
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

// ---------- 端口自愈：扫 7357..7377 的 /status ----------
async function rediscoverPort() {
  const { deviceKey } = await get(['deviceKey']);
  if (!deviceKey) return null;
  for (let i = 0; i <= SCAN_PORTS; i++) {
    const url = 'http://127.0.0.1:' + (7357 + i) + '/status';
    try {
      const res = await fetch(url, { headers: { 'Authorization': 'Bearer ' + deviceKey }, cache: 'no-store' });
      const j = await res.json().catch(() => null);
      if (res.status === 200 && j && j.ok && Number.isFinite(j.port)) {
        const baseUrl = 'http://127.0.0.1:' + j.port;
        await set({ baseUrl });
        return baseUrl;
      }
    } catch (e) { /* 端口没开，继续扫 */ }
  }
  return null;
}

// ---------- 推送一条 URL ----------
async function sendAdd(url, title) {
  if (!url || !/^https?:\/\//i.test(url)) return { ok: false, error: '这不是能保存的链接' };
  try {
    const { code, json } = await apiFetch('/add', { method: 'POST', body: { url, title: title || null } });
    if (code === 200 && json.ok) return { ok: true, id: json.id };
    // 明确的桥层错误（401/403/400）说明端口没漂，直接透传
    return { ok: false, error: json.error || ('HTTP ' + code) };
  } catch (e) {
    // 网络层失败（桥没开 / 端口漂了 / Keepsake 没运行）→ 先试自愈
    const nb = await rediscoverPort().catch(() => null);
    if (nb) return sendAdd(url, title);   // 端口找回，重推一次
    throw new Error('OFFLINE');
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

  try {
    const r = await sendAdd(url, title);
    if (r.ok) { badge('✓', '#34C759', 2200); await set({ lastError: null }); }
    else { badge('✕', '#FF3B30', 3500); await set({ lastError: r.error }); }
  } catch (e) {
    if (e.message === 'OFFLINE') {
      badge('✕', '#FF3B30', 3500);
      await set({ lastError: 'Keepsake 没连上——确认主程序在运行、设置页已开启浏览器插件桥' });
      if (tab && tab.id) chrome.tabs.sendMessage(tab.id, { type: 'ks-toast', text: 'Keepsake 没连上——确认主程序在运行并已开启插件桥' }).catch(() => {});
    } else {
      badge('✕', '#FF3B30', 3500);
      await set({ lastError: String(e.message || e) });
    }
  }
});

// ---------- 工具栏点击：未配对/没连上 → 打开配对页；已配对 → 打开配对页看状态 ----------
chrome.action.onClicked.addListener(async (tab) => {
  const { deviceKey } = await get(['deviceKey']);
  let online = false;
  if (deviceKey) {
    try { const { code, json } = await apiFetch('/status'); online = code === 200 && json.ok; } catch (e) {
      const nb = await rediscoverPort().catch(() => null);
      online = !!nb;
    }
  }
  if (!online) await set({ lastError: deviceKey ? 'Keepsake 没连上——确认主程序在运行、桥已开启' : '还没配对——打开 Keepsake 设置页生成配对码' });
  chrome.runtime.openOptionsPage();
});
