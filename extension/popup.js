// ===== 功能① D3：popup 状态页（2026-11-30）=====
// 三态：未配对（橙）/ 离线·桥关闭（红）/ 正常（绿 + 统计）；历史 = background 记录的最近 20 条保存结果。
// 「查看队列」POST /focus 唤起 Keepsake 主窗；「配对/设置」开配对页。
'use strict';

const $ = (id) => document.getElementById(id);
const get = (k) => chrome.storage.local.get(k);
const setP = (o) => chrome.storage.local.set(o);

const fmtTime = (t) => {
  const d = new Date(t);
  const now = new Date();
  const hm = d.getHours().toString().padStart(2, '0') + ':' + d.getMinutes().toString().padStart(2, '0');
  return d.toDateString() === now.toDateString() ? hm : (d.getMonth() + 1) + '/' + d.getDate() + ' ' + hm;
};
const shortUrl = (u) => { try { const x = new URL(u); return x.hostname.replace(/^www\./, '') + (x.pathname.length > 1 ? x.pathname.slice(0, 22) : ''); } catch (e) { return u.slice(0, 30); } };
// 内容类型中文标签（identify 引擎分类回传，D4）
const ENG_LABEL = { video: '视频', gallery: '图集', article: '文章', direct: '直链', hls: '直播流', generic: '文件' };

async function api(path, opts = {}) {
  const { baseUrl, deviceKey } = await get(['baseUrl', 'deviceKey']);
  if (!baseUrl || !deviceKey) return { code: 0, json: {}, unpaired: true };
  const res = await fetch(baseUrl + path, Object.assign({
    headers: { 'Authorization': 'Bearer ' + deviceKey }, cache: 'no-store',
  }, opts));
  const json = await res.json().catch(() => null);
  return { code: res.status, json: json || {} };
}

async function render() {
  const { deviceKey, lastError, ksHistory } = await get(['deviceKey', 'lastError', 'ksHistory']);
  const dot = $('dot'), txt = $('stateTxt'), alertEl = $('alert'), box = $('statBox');

  // 历史区（有 deviceKey 与否都展示——未配对点过右键也有失败记录）
  const list = Array.isArray(ksHistory) ? ksHistory : [];
  const hl = $('histList');
  if (!list.length) { hl.className = 'empty'; hl.textContent = '还没有保存记录'; }
  else {
    hl.className = '';
    hl.innerHTML = list.slice(0, 8).map((h) => {
      const ico = h.ok ? '<span style="color:var(--ok)">✓</span>' : '<span style="color:var(--err)">✕</span>';
      const main = h.ok ? shortUrl(h.url || '') : (h.err || '失败');
      const cls = h.ok ? 't' : 'e';
      return `<div class="hitem"><span class="hico">${ico}</span><div class="htxt"><div class="${cls}" title="${h.ok ? '' : String(h.err || '').replace(/"/g, '&quot;')}">${main}</div><div class="time">${fmtTime(h.t)}${h.ok ? ' · ' + (ENG_LABEL[h.eng] || '内容') + (h.dup ? ' · 重复未入队' : '') + ' · ' + shortUrl(h.url || '') : ''}</div></div></div>`;
    }).join('');
  }

  if (!deviceKey) {
    dot.className = 'dot warn';
    txt.textContent = '未配对';
    alertEl.className = 'alert warn';
    alertEl.innerHTML = '先到 Keepsake 设置页生成配对码，再点下方按钮去配对页完成配对。<br><button id="alertBtn">去配对</button>';
    $('alertBtn').onclick = () => chrome.runtime.openOptionsPage();
    box.style.display = 'none';
    $('btnPair').textContent = '去配对';
    return;
  }
  $('btnPair').textContent = '配对 / 设置';
  try {
    const { code, json } = await api('/status');
    if (code === 200 && json.ok) {
      dot.className = 'dot on';
      txt.textContent = 'Keepsake 已连接';
      alertEl.className = 'alert';
      $('stActive').textContent = json.active ?? 0;
      $('stDone').textContent = json.doneToday ?? 0;
      box.style.display = '';
      if (Number.isFinite(json.port)) {
        const nb = 'http://127.0.0.1:' + json.port;
        const { baseUrl } = await get(['baseUrl']);
        if (nb !== baseUrl) await setP({ baseUrl: nb });   // 端口漂移自愈
      }
    } else if (code === 401 || code === 403) {
      dot.className = 'dot warn';
      txt.textContent = '凭据失效';
      alertEl.className = 'alert warn';
      alertEl.innerHTML = ((json && json.error) || '凭据失效') + '<br>到 Keepsake 设置页重新配对即可。<br><button id="alertBtn">去配对</button>';
      $('alertBtn').onclick = () => chrome.runtime.openOptionsPage();
      box.style.display = 'none';
    } else {
      throw new Error('offline');
    }
  } catch (e) {
    dot.className = 'dot off';
    txt.textContent = '未连接';
    alertEl.className = 'alert err';
    alertEl.textContent = lastError || 'Keepsake 没连上——确认主程序在运行、设置页「浏览器插件桥」开关已打开。';
    box.style.display = 'none';
  }
}

$('btnRefresh').addEventListener('click', render);
$('btnPair').addEventListener('click', () => chrome.runtime.openOptionsPage());
$('btnOpen').addEventListener('click', async () => {
  try {
    const { code, json } = await api('/focus', { method: 'POST', body: '{}' });
    if (!(code === 200 && json.ok)) chrome.runtime.openOptionsPage();
    window.close();
  } catch (e) { chrome.runtime.openOptionsPage(); }
});
render();
