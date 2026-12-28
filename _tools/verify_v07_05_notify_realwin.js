// 真窗验证：V07-05 通知卡（七渠道显隐/保存/回填/静音/新事件）
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const http = require('http');
const APP = 'C:\\Users\\GG\\.dsh\\keepsake-audit\\v060\\Keepsake-main\\app';
const UD = 'C:\\Users\\GG\\AppData\\Local\\Temp\\ks-v0705-ud';
const PORT = 9365;
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = url => new Promise((res, rej) => { http.get(url, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => { try { res(JSON.parse(b)); } catch (e) { rej(e); } }); }).on('error', rej); });
function cdpEval(wsUrl, expr, timeoutMs = 30000) {
  return new Promise((res, rej) => {
    const ws = new WebSocket(wsUrl);
    const t = setTimeout(() => { try { ws.close(); } catch (e) {} rej(new Error('eval timeout')); }, timeoutMs);
    ws.onopen = () => ws.send(JSON.stringify({ id: 1, method: 'Runtime.evaluate', params: { expression: expr, returnByValue: true, awaitPromise: true } }));
    ws.onmessage = ev => { const m = JSON.parse(ev.data); if (m.id !== 1) return; clearTimeout(t); ws.close();
      if (m.result && m.result.exceptionDetails) { console.log('EVAL ERROR:', JSON.stringify(m.result.exceptionDetails).slice(0, 300)); rej(new Error('eval exception')); return; }
      res(m.result && m.result.result ? m.result.result.value : m.result); };
    ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
  });
}
(async () => {
  fs.rmSync(UD, { recursive: true, force: true });
  fs.mkdirSync(UD, { recursive: true });
  fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({ autoUpdate: false }));
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const el = spawn(path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe'),
    ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD],
    { cwd: APP, stdio: 'ignore', env });
  let page = null;
  for (let i = 0; i < 40; i++) {
    await sleep(1000);
    try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); if (page) break; } catch (e) {}
  }
  const checks = [];
  try {
    if (!page) throw new Error('NO PAGE');
    const W = page.webSocketDebuggerUrl;
    await cdpEval(W, `(async () => {
      await new Promise(r => setTimeout(r, 3500));
      document.querySelectorAll('button').forEach(b => { const t = (b.textContent || '').trim(); if (t === '知道了' || t === '开始使用' || t.includes('跳过')) b.click(); });
      await new Promise(r => setTimeout(r, 800));
      _gotoSettingsCard('set-notify', false);
      await new Promise(r => setTimeout(r, 1200));
      return 'ok';
    })()`, 40000);
    // ① 渠道下拉 7 项
    const opts = JSON.parse(await cdpEval(W, `JSON.stringify([...document.querySelectorAll('#nrChannelSel option')].map(o => o.value))`, 20000));
    checks.push(['① 渠道下拉含 7 渠道', ['serverchan','pushplus','telegram','bark','dingtalk','smtp','webhook'].every(c => opts.includes(c))]);
    // ② smtp 渠道：邮箱字段行显示、token 行隐藏
    const smtpUi = JSON.parse(await cdpEval(W, `(async () => {
      $('nrChannelSel').value = 'smtp'; nrChannelUi();
      await new Promise(r => setTimeout(r, 200));
      return JSON.stringify({ mail: $('nrMailRow').style.display, tok: $('nrTokenRow').style.display, hook: $('nrWebhookRow').style.display });
    })()`, 20000));
    checks.push(['② smtp 渠道显隐（邮箱行显/token 行隐）', smtpUi.mail === '' && smtpUi.tok === 'none' && smtpUi.hook === 'none']);
    // ③ dingtalk 渠道：webhook 行显 + token 行显（加签密钥）
    const dtUi = JSON.parse(await cdpEval(W, `(async () => {
      $('nrChannelSel').value = 'dingtalk'; nrChannelUi();
      await new Promise(r => setTimeout(r, 200));
      return JSON.stringify({ tok: $('nrTokenRow').style.display, hook: $('nrWebhookRow').style.display, ph: $('nrTokenInput').placeholder });
    })()`, 20000));
    checks.push(['③ dingtalk 显隐（webhook 行显 + 加签提示）', dtUi.tok === '' && dtUi.hook === '' && /SEC/.test(dtUi.ph)]);
    // ④ 保存链路：填 smtp 配置 + 静音时段 + 事件开关 → 保存 → 设置回读
    const saveRes = JSON.parse(await cdpEval(W, `(async () => {
      $('nrEnableChk').checked = true;
      $('nrChannelSel').value = 'smtp';
      $('nrMailHost').value = '127.0.0.1'; $('nrMailPort').value = '2525'; $('nrMailSecure').checked = false;
      $('nrMailUser').value = 'ks@test.local'; $('nrMailPass').value = 'pw-secret'; $('nrMailTo').value = 'me@test.local';
      $('nrMailFrom').value = '';   // 复核修回归：from 留空 → IPC 端应回落 user=ks@test.local
      $('nrQuietFrom').value = '23:00'; $('nrQuietTo').value = '07:00';
      $('nrEvQuotaFull').checked = false;
      await saveNotifyRemote();
      await new Promise(r => setTimeout(r, 400));
      const s = await window.keepsake.settingsGet ? await window.keepsake.settingsGet() : null;
      return JSON.stringify({ s });
    })()`, 30000));
    const nr = saveRes.s && saveRes.s.notifyRemote || {};
    checks.push(['④ 保存后渠道/静音/事件落库', nr.channel === 'smtp' && nr.quietFrom === '23:00' && nr.quietTo === '07:00' && nr.events && nr.events.quotaFull === false && nr.events.diskDown !== false]);
    const nm = nr.mail || {};
    checks.push(['⑤ SMTP 字段落库且密码不回显', nm.host === '127.0.0.1' && nm.port === 2525 && nm.to === 'me@test.local' && nm.hasPass === true && !nm.pass]);
    checks.push(['⑤b from 留空回落 user（SMTP 凭据不再恒失败）', nm.from === 'ks@test.local' && nm.user === 'ks@test.local']);
    // ⑥ 重载回填（密码清空输入框、清除按钮显形）
    const back = JSON.parse(await cdpEval(W, `(async () => {
      await loadSettings();
      await new Promise(r => setTimeout(r, 500));
      return JSON.stringify({ host: $('nrMailHost').value, quiet: $('nrQuietFrom').value, passInput: $('nrMailPass').value, clearBtn: $('nrMailPassClearBtn').style.display });
    })()`, 30000));
    checks.push(['⑥ 重载回填 + 密码输入框留空 + 清除按钮显形', back.host === '127.0.0.1' && back.quiet === '23:00' && back.passInput === '' && back.clearBtn === '']);
    // ⑦ 掉盘/损坏事件复选框存在
    checks.push(['⑦ 新事件复选框（掉盘/配额/损坏）存在', await cdpEval(W, `!!$('nrEvDiskDown') && !!$('nrEvQuotaFull') && !!$('nrEvHealthBad')`) === true]);
  } catch (e) {
    console.log('HARNESS ERROR:', e.message);
    checks.push(['异常中断', false]);
  } finally {
    try { el.kill(); } catch (e) {}
    setTimeout(() => { try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {} }, 1500);
  }
  let pass = 0;
  console.log('\n===== V07-05 通知卡真窗验证 =====');
  for (const [name, ok] of checks) { console.log((ok ? 'PASS' : 'FAIL') + '  ' + name); if (ok) pass++; }
  console.log('===== ' + pass + '/' + checks.length + ' =====');
  process.exit(pass === checks.length ? 0 : 1);
})();
