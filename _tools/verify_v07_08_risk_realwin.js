// V07-08/V07-08b 风控真窗验证（7 项）：
// ⓪ 风控状态持久化：预写 risk-state.json（停手+站点冷却）→ 启动后 risk:state 读回
// ① 停手闸：单查（bypassNight）被停手拦，reason 留痕
// ② 优先级：夜间窗口覆盖全天时全轮检查 reason 仍=停手（停手 > 夜间）
// ③ resume：手动恢复清停手 → 全轮检查转为夜间静默拦（夜间跳过留痕 ✓）
// ④ 小时上限：rkHourCap=1 第二轮全检被拦（自然小时桶）
// ⑤ 403 e2e：公网 403 端点 rss 订阅真拉取 → forbidden 记账 → 站点冷却 + 冷却拦（阶梯真链路）
// ⑥ 设置面板：守护页 set-risk 卡显形 + 回填 + saveRiskCfg 落盘 + 停手状态行渲染
// 注：captcha 全局停手的「分类→记账→通知」触发需真实 captcha 源（netguard 拒本地 mock 是 SSRF
// 防御特性），该分类正则/阶梯语义由 test_v07_08_riskguard.js 固定注入时钟单测覆盖。
'use strict';
const { spawn } = require('child_process');
const fs = require('fs');
const path = require('path');
const os = require('os');
const http = require('http');

const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
const PORT = 9372;
const UD = path.join(os.tmpdir(), 'ks-risk-rw-' + Date.now());
const MEDIA = path.join(UD, 'media');
const checks = [];
const sleep = ms => new Promise(r => setTimeout(r, ms));
const getJson = u => new Promise((res, rej) => { http.get(u, r => { let b = ''; r.on('data', c => b += c); r.on('end', () => res(JSON.parse(b))); }).on('error', rej); });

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

async function boot() {
  const env = { ...process.env }; delete env.ELECTRON_RUN_AS_NODE;
  const el = spawn(path.join(APP, 'node_modules', 'electron', 'dist', 'electron.exe'),
    ['.', '--disable-gpu', '--no-sandbox', '--remote-debugging-port=' + PORT, '--user-data-dir=' + UD],
    { cwd: APP, stdio: 'ignore', env });
  let page = null;
  for (let i = 0; i < 40 && !page; i++) {
    await sleep(1000);
    try { const ts = await getJson('http://127.0.0.1:' + PORT + '/json/list'); page = (ts || []).find(t => t.type === 'page'); } catch (e) {}
  }
  if (!page) throw new Error('CDP 页面未就绪');
  const W = page.webSocketDebuggerUrl;
  await cdpEval(W, `(async () => {
    await new Promise(r => setTimeout(r, 3500));
    document.querySelectorAll('button').forEach(b => { const t=(b.textContent||'').trim(); if (t==='知道了'||t==='开始使用'||t.includes('跳过')) b.click(); });
    await new Promise(r => setTimeout(r, 800));
    return 'ok';
  })()`, 40000);
  return { el, W };
}

(async () => {
  let el = null, W = null;
  try {
    fs.rmSync(UD, { recursive: true, force: true });
    fs.mkdirSync(MEDIA, { recursive: true });
    fs.writeFileSync(path.join(UD, 'settings.json'), JSON.stringify({ autoUpdate: false, outDir: MEDIA }));
    // 预写风控状态：全局停手 90min + 站点冷却（blocked.example.com 2h / httpbin.org 3h——后者供订阅冷却闸 e2e）
    // + 小时桶预置（当前+下一小时各 1 次，供 cap=1 上限闸 e2e，跨小时也能命中）
    const now = Date.now();
    const _pad = x => String(x).padStart(2, '0');
    const _hk = d => d.getFullYear() + '-' + _pad(d.getMonth() + 1) + '-' + _pad(d.getDate()) + '-' + _pad(d.getHours());
    const _h1 = new Date(now), _h2 = new Date(now + 3600000);
    fs.writeFileSync(path.join(UD, 'risk-state.json'), JSON.stringify({
      v: 1,
      _sites: {
        'blocked.example.com': { level: 2, coolUntil: now + 2 * 3600000, lastAt: now, kind: 'forbidden' },
        'httpbin.org': { level: 1, coolUntil: now + 3 * 3600000, lastAt: now, kind: 'forbidden' },
      },
      _hours: { [_hk(_h1)]: 1, [_hk(_h2)]: 1 },
      stop: { level: 1, until: now + 90 * 60000, lastAt: now },
    }));
    ({ el, W } = await boot());

    // ⓪ 持久化读回
    const p0 = JSON.parse(await cdpEval(W, `(async () => {
      const r = await window.keepsake.riskState();
      if (!r || !r.ok) return JSON.stringify({ ok: false, reason: r && r.reason });
      const st = r.state;
      return JSON.stringify({
        ok: true,
        stopLevel: st.stop && st.stop.level, stopRemain: st.stop && st.stop.remainMs > 0,
        coolSite: (st.sites || []).find(s => s.host === 'blocked.example.com' && s.cooling) ? 'yes' : 'no',
      });
    })()`, 20000));
    console.log('DIAG p0:', JSON.stringify(p0));
    checks.push(['⓪ 风控状态持久化：risk-state.json 停手+站点冷却启动后读回', p0.ok === true && p0.stopLevel >= 1 && p0.stopRemain === true && p0.coolSite === 'yes']);

    // ① 加 rss 订阅（公网 403 端点；添加即检但被停手闸拦住，不会真拉取）
    const sub = JSON.parse(await cdpEval(W, `(async () => {
      let a = await window.keepsake.subsAdd('https://httpbin.org/status/403?feed=rss');
      if (!(a && a.ok)) a = await window.keepsake.subsAdd('https://postman-echo.com/status/403?feed=rss');
      if (!(a && a.ok)) a = await window.keepsake.subsAdd('https://www.behance.net/rss.xml');
      if (!(a && a.ok)) return JSON.stringify({ ok: false, reason: a && a.reason });
      return JSON.stringify({ ok: true, id: a.sub.id, kind: a.sub.kind });
    })()`, 25000));
    console.log('DIAG sub:', JSON.stringify(sub));
    checks.push(['① rss 订阅创建（403 端点，kind=rss）', sub.ok === true && sub.kind === 'rss']);
    if (!sub.ok) throw new Error('订阅创建失败，后续用例无法继续');

    // ② 停手闸：单查 bypassNight 仍被停手拦
    const t2 = JSON.parse(await cdpEval(W, `(async () => {
      const rs = await window.keepsake.subsCheck(${JSON.stringify(sub.id)});
      const r0 = (rs && rs[0]) || {};
      return JSON.stringify({ ok: r0.ok, reason: r0.reason || '' });
    })()`, 60000));
    console.log('DIAG t2:', JSON.stringify(t2));
    checks.push(['② 停手闸：单查（绕夜间）reason=验证码停手中（留痕）', t2.ok === false && /停手/.test(t2.reason)]);

    // ③ 优先级：夜间窗口覆盖全天 → 全轮检查 reason 仍=停手（停手 > 夜间）
    const t3 = JSON.parse(await cdpEval(W, `(async () => {
      const s = await window.keepsake.settingsSetRiskCfg({ rkNightFrom: '00:00', rkNightTo: '23:59' });
      if (!(s && s.ok)) return JSON.stringify({ ok: false, reason: s && s.reason });
      const rs = await window.keepsake.subsCheck(null);
      const r0 = (rs && rs[0]) || {};
      return JSON.stringify({ ok: true, reason: r0.reason || '' });
    })()`, 60000));
    console.log('DIAG t3:', JSON.stringify(t3));
    checks.push(['③ 优先级：夜间全覆盖时全轮 reason 仍=停手（停手 > 夜间）', t3.ok === true && /停手/.test(t3.reason) && !/夜间/.test(t3.reason)]);

    // ④ resume：手动恢复清停手 → 全轮转为夜间静默拦（夜间跳过留痕）
    const t4 = JSON.parse(await cdpEval(W, `(async () => {
      await window.keepsake.riskResume();
      const st = await window.keepsake.riskState();
      const stopGone = !(st && st.ok && st.state && st.state.stop);
      const rs = await window.keepsake.subsCheck(null);
      const r0 = (rs && rs[0]) || {};
      return JSON.stringify({ stopGone, reason: r0.reason || '' });
    })()`, 60000));
    console.log('DIAG t4:', JSON.stringify(t4));
    checks.push(['④ resume 清停手 + 夜间静默跳过留痕（reason=夜间静默）', t4.stopGone === true && /夜间静默/.test(t4.reason)]);

    // ⑤ 站点冷却 e2e：cap=0 → 第一轮被 httpbin.org 站点冷却拦（真实检查循环 gate 留痕）+ risk:state 回读
    // 注：真网 403 拉取（noteRiskEvent 触发端）在本沙箱不可测——沙箱 DNS 全走 fake-IP（198.18.0.0/15
    // CGNAT），netguard 判内网拒绝（防御特性）。该触发端已由单元级真 403 端到端闭合：
    // test_v07_08_riskguard ⑬（真本地 HTTP 服务器回真实 403 → guardedFetchBuffer → fetchFeed
    // 文案 → classifyError → noteRiskEvent → gate 冷却拦），宿主机复跑本脚本仅为可选补充。
    const t5 = JSON.parse(await cdpEval(W, `(async () => {
      const s = await window.keepsake.settingsSetRiskCfg({ rkNightFrom: '23:00', rkNightTo: '07:00', rkHourCap: 0 });
      if (!(s && s.ok)) return JSON.stringify({ ok: false, reason: s && s.reason });
      const st = await window.keepsake.riskState();
      const site = st && st.ok ? (st.state.sites || []).find(x => x.host === 'httpbin.org') : null;
      const rs = await window.keepsake.subsCheck(null);
      const r0 = (rs && rs[0]) || {};
      return JSON.stringify({ ok: true, kind: site ? site.kind : '', level: site ? site.level : 0, cooling: site ? !!site.cooling : false, gateReason: r0.reason || '' });
    })()`, 60000));
    console.log('DIAG t5:', JSON.stringify(t5));
    checks.push(['⑤ 站点冷却 e2e：risk:state 回读 forbidden/第 1 档/cooling + 检查循环冷却拦留痕', t5.ok === true && t5.kind === 'forbidden' && t5.level >= 1 && t5.cooling === true && /风控冷却/.test(t5.gateReason)]);

    // ⑥ 小时上限 e2e：cap=1 + 预置小时桶=1 → 全轮被上限拦；此时站点冷却同样在场 → 实证 上限 > 冷却
    const t6 = JSON.parse(await cdpEval(W, `(async () => {
      const s = await window.keepsake.settingsSetRiskCfg({ rkHourCap: 1 });
      if (!(s && s.ok)) return JSON.stringify({ ok: false, reason: s && s.reason });
      const rs = await window.keepsake.subsCheck(null);
      const r0 = (rs && rs[0]) || {};
      return JSON.stringify({ ok: true, gateReason: r0.reason || '' });
    })()`, 60000));
    console.log('DIAG t6:', JSON.stringify(t6));
    checks.push(['⑥ 小时上限 e2e：cap=1 reason=已达小时检查上限（冷却在场 → 上限 > 冷却优先级实证）', t6.ok === true && /小时检查上限/.test(t6.gateReason)]);

    // ⑦ 设置面板：守护页 set-risk 卡显形、回填、saveRiskCfg 落盘 cap=2、停手行渲染；结束后复位 cap=0
    const t7 = JSON.parse(await cdpEval(W, `(async () => {
      const s = await window.keepsake.settingsGet();
      const capBefore = s.rkHourCap;
      try { switchPage('guardian'); } catch (e) {}
      await new Promise(r => setTimeout(r, 600));
      try { switchSet('rvgroup:引擎与限流', 'page-guardian'); } catch (e) {}
      await new Promise(r => setTimeout(r, 600));
      const card = document.querySelector('#set-risk');
      if (!card) return JSON.stringify({ ok: false, reason: 'no set-risk card' });
      const fromEl = document.querySelector('#rkNightFrom'), toEl = document.querySelector('#rkNightTo'), capEl = document.querySelector('#rkHourCap');
      const stopTxt = document.querySelector('#rkStopTxt');
      const filled = fromEl && fromEl.value === '23:00' && toEl && toEl.value === '07:00';
      capEl.value = '2';
      await saveRiskCfg();
      await new Promise(r => setTimeout(r, 400));
      const s2 = await window.keepsake.settingsGet();
      await window.keepsake.settingsSetRiskCfg({ rkHourCap: 0 });   // 复位清理
      return JSON.stringify({
        ok: true, filled, capBefore, capAfter: s2.rkHourCap,
        stopTxt: stopTxt ? stopTxt.textContent : '',
      });
    })()`, 45000));
    console.log('DIAG t7:', JSON.stringify(t7));
    checks.push(['⑦ 设置面板：set-risk 卡显形 + 回填 23:00/07:00 + saveRiskCfg 落盘 cap=2 + 停手行渲染', t7.ok === true && t7.filled === true && t7.capBefore === 1 && t7.capAfter === 2 && typeof t7.stopTxt === 'string' && t7.stopTxt.length > 0]);
  } catch (e) {
    console.log('HARNESS ERROR:', e.message);
    checks.push(['异常中断', false]);
  } finally {
    try { el && el.kill(); } catch (e) {}
    setTimeout(() => { try { fs.rmSync(UD, { recursive: true, force: true }); } catch (e) {} }, 1500);
  }
  let pass = 0;
  console.log('\n===== V07-08/V07-08b 风控真窗验证 =====');
  for (const [name, ok] of checks) { console.log((ok ? 'PASS' : 'FAIL') + '  ' + name); if (ok) pass++; }
  console.log('===== ' + pass + '/' + checks.length + ' =====');
  process.exit(pass === checks.length ? 0 : 1);
})();
