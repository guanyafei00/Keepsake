// ===== 功能① D2：配对页逻辑（2026-11-30）=====
// 流程：Keepsake 设置页生成一次性配对码 → 这里粘码 → POST {baseUrl}/pair（origin 自动登记进桥白名单）
// → 存 { deviceKey, baseUrl } 到 chrome.storage.local。凭据只落本机扩展存储，不出本机。
'use strict';

const $ = (id) => document.getElementById(id);
const get = (k) => chrome.storage.local.get(k);
const setP = (o) => chrome.storage.local.set(o);

function msg(kind, text) {
  const el = $('msg');
  el.className = 'msg ' + kind;
  el.textContent = text;
}

async function checkStatus() {
  const { baseUrl, deviceKey } = await get(['baseUrl', 'deviceKey']);
  const dot = $('dot'), txt = $('stateTxt'), box = $('statBox');
  if (!deviceKey) {
    dot.className = 'dot off';
    txt.textContent = '未配对——按下面步骤完成配对';
    return;
  }
  try {
    const res = await fetch(baseUrl + '/status', { headers: { 'Authorization': 'Bearer ' + deviceKey }, cache: 'no-store' });
    const j = await res.json().catch(() => null);
    if (res.status === 200 && j && j.ok) {
      dot.className = 'dot on';
      txt.textContent = '已配对，Keepsake 连接正常（端口 ' + j.port + '）';
      $('stActive').textContent = j.active ?? '—';
      $('stDone').textContent = j.doneToday ?? '—';
      box.style.display = '';
      // /status 自带实际端口：本地存的 baseUrl 若漂了就自愈
      if (Number.isFinite(j.port)) {
        const nb = 'http://127.0.0.1:' + j.port;
        if (nb !== baseUrl) await setP({ baseUrl: nb });
      }
      return;
    }
    dot.className = 'dot off';
    txt.textContent = '已配对，但 Keepsake 拒绝了连接：' + ((j && j.error) || ('HTTP ' + res.status));
  } catch (e) {
    dot.className = 'dot off';
    txt.textContent = '已配对，但连不上 Keepsake——确认主程序在运行、设置页桥开关已打开';
  }
}

async function doPair() {
  const token = $('token').value.trim();
  const port = Number($('port').value) || 7357;
  if (!/^[0-9a-f]{8,64}$/i.test(token)) { msg('err', '配对码格式不对——回到 Keepsake 设置页重新生成并整段复制'); return; }
  $('btnPair').disabled = true;
  msg('', '');
  try {
    const res = await fetch('http://127.0.0.1:' + port + '/pair', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ token }),
      cache: 'no-store',
    });
    const j = await res.json().catch(() => null);
    if (res.status === 200 && j && j.ok && j.deviceKey) {
      await setP({ deviceKey: j.deviceKey, baseUrl: j.baseUrl || ('http://127.0.0.1:' + port), lastError: null });
      $('token').value = '';
      msg('ok', '配对成功！现在可以在网页上右键「保存到 Keepsake」了。');
      await refresh();
    } else {
      msg('err', (j && j.error) || ('配对失败（HTTP ' + res.status + '）'));
    }
  } catch (e) {
    msg('err', '连不上 127.0.0.1:' + port + '——确认 Keepsake 在运行、桥开关已打开、端口与设置卡一致');
  } finally {
    $('btnPair').disabled = false;
  }
}

async function reset() {
  await chrome.storage.local.remove(['deviceKey', 'baseUrl', 'lastError']);
  await refresh();
  msg('ok', '已解除配对。Keepsake 侧的白名单可在设置页点「撤销已配对的浏览器」一并清掉。');
}

async function refresh() {
  const { deviceKey } = await get(['deviceKey']);
  $('btnReset').style.display = deviceKey ? '' : 'none';
  $('btnPair').textContent = deviceKey ? '重新配对（覆盖旧凭据）' : '配对';
  await checkStatus();
}

$('btnPair').addEventListener('click', doPair);
$('btnReset').addEventListener('click', reset);
$('btnCheck').addEventListener('click', checkStatus);
$('token').addEventListener('keydown', (e) => { if (e.key === 'Enter') doPair(); });
refresh();
