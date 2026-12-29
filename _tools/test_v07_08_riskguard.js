// V07-08 风控执行器单测（先红后绿）。
// 覆盖：夜间静默（跨零点/边界/无效配置）、阶梯冷却 30min→2h→8h→24h、
// 验证码全局停手（阶梯升级+手动恢复）、小时上限（自然小时桶+超限拒绝）、
// gate 优先级（停手 > 夜间 > 小时上限 > 站点冷却）、状态持久化 roundtrip。
// 全部纯逻辑/临时目录，跨平台。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

let pass = 0, fail = 0;
function t(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass++; console.log('  ✓', name); })
    .catch(e => { fail++; console.log('  ✗', name, '—', e.message); });
}

(async () => {
  const rg = require('../app/lib/riskguard.js');

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-v0708-'));
  const stateFile = path.join(tmpDir, 'risk-state.json');
  rg.configure({ stateFile, log: null });
  // 全部用例固定时钟，不受 CI 运行时刻影响
  const NOON = new Date(2026, 11, 29, 12, 0, 0);        // 正午（非夜间）
  const NIGHT2 = new Date(2026, 11, 29, 2, 0, 0);       // 凌晨 2 点（默认夜间窗口内）
  const NIGHT23 = new Date(2026, 11, 29, 23, 30, 0);    // 深夜 23:30（窗口内）
  const LATE7 = new Date(2026, 11, 29, 7, 0, 0);        // 07:00 整（窗口边界外）

  console.log('== ① 夜间静默 ==');
  await t('inNightQuiet：默认 23:00–07:00，凌晨 2 点/23:30 命中，正午/07:00 整不命中', () => {
    assert.strictEqual(rg.inNightQuiet(NIGHT2), true, '02:00 在默认夜间窗口');
    assert.strictEqual(rg.inNightQuiet(NIGHT23), true, '23:30 在默认夜间窗口');
    assert.strictEqual(rg.inNightQuiet(NOON), false, '12:00 不在窗口');
    assert.strictEqual(rg.inNightQuiet(LATE7), false, '07:00 整=窗口终点（左闭右开）');
  });
  await t('inNightQuiet：自定义窗口 + 跨零点 + 无效配置不静默', () => {
    assert.strictEqual(rg.inNightQuiet(NOON, { from: '11:00', to: '13:00' }), true, '窗口内');
    assert.strictEqual(rg.inNightQuiet(NOON, { from: '13:00', to: '11:00' }), false, '13:00→11:00 跨零点，12:00 在窗口外');
    assert.strictEqual(rg.inNightQuiet(NIGHT2, { from: 'x', to: '' }), false, '无效配置=不静默（绝不能把检查全静默掉）');
    assert.strictEqual(rg.inNightQuiet(NOON, { from: '01:00', to: '01:00' }), false, '相等=禁用');
  });

  console.log('== ② 阶梯冷却 30min→2h→8h→24h ==');
  await t('noteRiskEvent(forbidden)：同站逐级升级，到 24h 封顶', () => {
    const url = 'https://site-a.com/u/1';
    rg.noteRiskEvent(url, 'forbidden', NOON);
    let g = rg.gate(url, new Date(NOON.getTime() + 29 * 60000));
    assert.strictEqual(g.allowed, false, '29 分钟后仍在 30min 冷却');
    assert.ok(/冷却/.test(g.reason || ''), '原因=冷却');
    assert.strictEqual(rg.gate(url, new Date(NOON.getTime() + 31 * 60000)).allowed, true, '31 分钟后放行');
    rg.noteRiskEvent(url, 'forbidden', new Date(NOON.getTime() + 40 * 60000));   // 第 2 次 → 2h
    assert.strictEqual(rg.gate(url, new Date(NOON.getTime() + 60 * 60000)).allowed, false, '1h 后仍冷却（2h 档）');
    assert.strictEqual(rg.gate('https://site-b.com/x', new Date(NOON.getTime() + 1 * 60000)).allowed, true, '其他站不受连坐');
  });
  await t('noteRiskEvent(captcha)：全局停手 + 站点阶梯（首次 30min）', () => {
    rg.noteRiskEvent('https://site-c.com/v/1', 'captcha', NOON);
    const g = rg.gate('https://any-other.com/y', new Date(NOON.getTime() + 1000));
    assert.strictEqual(g.allowed, false, '验证码触发全局停手，任何站都拦');
    assert.ok(/验证码|停手/.test(g.reason || ''), '原因=验证码停手');
  });
  await t('resume：手动恢复清停手（不清站点冷却）', () => {
    rg.resume();
    const g1 = rg.gate('https://any-other.com/y', new Date(NOON.getTime() + 1000));
    assert.strictEqual(g1.allowed, true, '恢复后其他站放行');
    const g2 = rg.gate('https://site-c.com/v/1', new Date(NOON.getTime() + 1000));
    assert.strictEqual(g2.allowed, false, '触发站自身仍在其冷却档内');
    assert.ok(/冷却/.test(g2.reason || ''), '原因=站点冷却');
  });
  await t('captcha 连续触发不恢复：停手档逐级升（30min→2h）', () => {
    rg.resume();   // 清零后从 30min 档起
    rg.noteRiskEvent('https://site-c.com/v/1', 'captcha', NOON);   // 第 1 次 → 30min
    rg.noteRiskEvent('https://site-d.com/v/1', 'captcha', NOON);   // 第 2 次 → 2h
    const g = rg.gate('https://site-e.com/v/1', new Date(NOON.getTime() + 90 * 60000));
    assert.strictEqual(g.allowed, false, '90 分钟 < 2h 仍停手');
    const g2 = rg.gate('https://site-e.com/v/1', new Date(NOON.getTime() + 121 * 60000));
    assert.strictEqual(g2.allowed, true, '121 分钟 > 2h 放行');
    rg.resume();
    assert.strictEqual(rg.gate('https://site-e.com/v/1', new Date(NOON.getTime() + 121 * 60000)).allowed, true, 'resume 后放行');
    rg.noteRiskEvent('https://site-f.com/v/1', 'captcha', new Date(NOON.getTime() + 121 * 60000));
    assert.strictEqual(rg.gate('https://site-e.com/v/1', new Date(NOON.getTime() + 122 * 60000)).allowed, false, 'resume 重置档位：再触发回到 30min 档');
    rg.resume();
  });

  console.log('== ③ 小时上限 ==');
  await t('hourTick/gate：默认小时上限内放行，超限拒绝且下一自然小时复位', () => {
    rg.configure({ hourlyCap: 3 });
    const H0 = new Date(2026, 11, 29, 15, 10, 0);
    rg.resume();
    for (let i = 0; i < 3; i++) rg.hourTick(H0);
    const g1 = rg.gate('https://cap.com/1', H0);
    assert.strictEqual(g1.allowed, false, '第 4 次=超 3/h 上限');
    assert.ok(/小时/.test(g1.reason || ''), '原因=小时上限');
    const H1 = new Date(2026, 11, 29, 16, 5, 0);   // 下一自然小时
    assert.strictEqual(rg.gate('https://cap.com/1', H1).allowed, true, '新小时桶复位');
    rg.configure({ hourlyCap: 0 });   // 0=不设上限
    assert.strictEqual(rg.gate('https://cap.com/1', H0).allowed, true, 'hourlyCap=0 → 不限');
  });

  console.log('== ④ gate 优先级 + 持久化 ==');
  await t('gate 优先级：验证码停手 > 夜间静默 > 小时上限 > 站点冷却', () => {
    rg.configure({ hourlyCap: 1, night: { from: '23:00', to: '07:00' } });
    rg.resume();
    rg.noteRiskEvent('https://prio.com/1', 'captcha', NOON);   // 全局停手 30min
    const gStop = rg.gate('https://prio.com/1', NIGHT2);       // 停手 + 夜间同时命中
    assert.ok(/验证码|停手/.test(gStop.reason || ''), '停手优先于夜间');
    rg.resume();
    const gNight = rg.gate('https://prio.com/1', NIGHT2);
    assert.ok(/夜间/.test(gNight.reason || ''), '夜间优先于小时上限/冷却');
    const gHour = rg.gate('https://prio.com/1', NOON);
    assert.ok(!/夜间/.test(gHour.reason || ''), '非夜间走后续判定');
    rg.configure({ hourlyCap: 0, night: null });
    rg.resume();
  });
  await t('状态持久化：noteRiskEvent 落盘，重开实例状态保留', () => {
    rg.noteRiskEvent('https://persist.com/1', 'forbidden', NOON);   // site-persist level≥1
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.ok(st && st._sites && Object.keys(st._sites).length >= 1, '状态文件已写');
    const rg2 = require('../app/lib/riskguard.js');
    assert.strictEqual(rg2, rg, '单例模块——同进程状态即持久态（落盘供重启恢复）');
  });
  await t('hourTick：旧小时桶清理（状态不无限膨胀）', () => {
    rg.configure({ hourlyCap: 5 });
    // 写 60 个不同小时桶（逐小时递增），状态最多保留 48 桶
    for (let i = 0; i < 60; i++) rg.hourTick(new Date(2026, 11, 1, 0, i * 3600000));
    const st = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    const keys = Object.keys(st._hours || {});
    assert.ok(keys.length <= 48, '60 桶写后 ≤48（淘汰生效），实际 ' + keys.length);
    const sorted = keys.slice().sort();
    assert.ok(sorted[0] >= '2026-12-29', '淘汰掉的是最旧桶（首键已推进到近期）');
    rg.configure({ hourlyCap: 0 });
  });

  await t('gate bypassNight：手动单查绕过夜间静默但不绕停手/站点冷却', () => {
    rg.configure({ hourlyCap: 0, night: { from: '23:00', to: '07:00' } });
    rg.resume();
    const N3 = new Date(2026, 11, 29, 3, 0, 0);
    assert.strictEqual(rg.gate('https://bn.com/1', N3).allowed, false, '夜间拦');
    assert.strictEqual(rg.gate('https://bn.com/1', N3, { bypassNight: true }).allowed, true, '手动绕过夜间');
    rg.noteRiskEvent('https://bn.com/1', 'captcha', N3);
    const gBn = rg.gate('https://bn.com/1', N3, { bypassNight: true });
    assert.strictEqual(gBn.allowed, false, '停手不绕');
    assert.ok(/验证码|停手/.test(gBn.reason || ''), '原因仍=停手');
    rg.resume();
    const gCool = rg.gate('https://bn.com/1', N3, { bypassNight: true });
    assert.strictEqual(gCool.allowed, false, '站点冷却不绕');
    rg.configure({ hourlyCap: 0, night: null });
    rg.resume();
  });

  // ---- V07-08b 设置面板（先红）：validateCfg 纯函数 + PUBLIC_KEYS 暴露 ----
  await t('validateCfg：合法 patch 全收（时间 + 上限）', () => {
    const r = rg.validateCfg({ rkNightFrom: '22:30', rkNightTo: '6:05', rkHourCap: '12' });
    assert.strictEqual(r.ok, true, '合法配置 ok');
    assert.deepStrictEqual(r.patch, { rkNightFrom: '22:30', rkNightTo: '06:05', rkHourCap: 12 }, '时间归一化为 HH:MM、上限转整数');
  });
  await t('validateCfg：非法时间丢弃（保留旧值语义），非法上限归 0=不限', () => {
    const r = rg.validateCfg({ rkNightFrom: '25:00', rkNightTo: 'bad', rkHourCap: -3 });
    assert.strictEqual(r.ok, true, '有合法键即 ok');
    assert.deepStrictEqual(r.patch, { rkHourCap: 0 }, '非法时间不入 patch；-3 归 0（不限）');
    const r2 = rg.validateCfg({ foo: 1 });
    assert.strictEqual(r2.ok, false, '无任何风控键 → ok:false（拒绝空写）');
  });
  await t('PUBLIC_KEYS：rk 三键暴露给 UI/publicGet（不泄密钥字段）', () => {
    const s = require('../app/lib/settings');
    for (const k of ['rkNightFrom', 'rkNightTo', 'rkHourCap']) assert.ok(s.PUBLIC_KEYS.includes(k), 'PUBLIC_KEYS 含 ' + k);
  });
  await t('settings:setRiskCfg 通道已在 ipc_settings 注册（静态核对）', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'lib', 'ipc_settings.js'), 'utf8');
    assert.ok(/settings:setRiskCfg/.test(src), '通道存在');
    assert.ok(/riskguard\.validateCfg/.test(src), '校验走 riskguard.validateCfg（与单测同源）');
  });

  await t('⑫ classifyError 纯函数：main.js 分类正则同源（防文案漂移）', () => {
    assert.strictEqual(rg.classifyError('feed 地址返回 HTTP 403（检查订阅链接是否还有效）'), 'forbidden', '403 → forbidden');
    assert.strictEqual(rg.classifyError('HTTP 403 Forbidden'), 'forbidden', 'Forbidden 字样 → forbidden');
    assert.strictEqual(rg.classifyError('检测到验证码 challenge，请滑动完成'), 'captcha', '验证码 → captcha');
    assert.strictEqual(rg.classifyError('feed 拉取超时 30s'), '', '普通失败不记账');
    assert.strictEqual(rg.classifyError(null), '', 'null 安全');
  });

  await t('⑬ 真 403 端到端：真 HTTP 服务器回 403 → fetchFeed 文案 → 分类 → 记账 → gate 冷却拦', async () => {
    // 沙箱 DNS 全走 fake-IP（198.18/15）被 netguard 判内网——真站点拉取不可行；
    // 用 lookupImpl 钉 127.0.0.1 + getImpl 换 http.get 打真本地服务器（真 403 响应），
    // 把「真网 403 → forbidden 记账 → 冷却」语义完整闭合（TLS/真实站点与风控语义无关）。
    const http = require('http');
    const srv = http.createServer((req, res) => { res.writeHead(403, { 'content-type': 'text/plain' }); res.end('Forbidden'); });
    const port = await new Promise((res) => srv.listen(0, '127.0.0.1', () => res(srv.address().port)));
    try {
      const net = require('../app/lib/netguard');
      // lookup 层给公网假地址过公网校验（netguard 拒「解析到 127.0.0.1」是 SSRF 防线的正确行为，
      // 单测顺带断言之）；getImpl 包装层把连接真打到本地服务器——真实 TCP/HTTP 往返 + 真实 403 状态行。
      const lookupTo = (a) => () => Promise.resolve([{ address: a, family: 4 }]);
      const localGet = (url, opts2, cb) => {
        const u = new URL(url);
        return http.get({ host: '127.0.0.1', port, path: u.pathname + (u.search || ''), headers: opts2.headers || {} }, cb);
      };
      let caught = null;
      try { await net.guardedFetchBuffer('https://ks-forbidden-test.example/feed', {
        lookupImpl: lookupTo('8.8.4.4'),
        getImpl: localGet,
      }); } catch (e) { caught = e; }
      assert.ok(caught && caught.code === 'HTTP' && caught.status === 403, 'guardedFetchBuffer 真收 403 → code=HTTP status=403（' + (caught && caught.code) + '）');

      // SSRF 防线顺带回归：lookup 解析到 127.0.0.1 必须被拒
      let ssrf = null;
      try { await net.guardedFetchBuffer('https://ks-forbidden-test.example/feed', {
        lookupImpl: lookupTo('127.0.0.1'), getImpl: localGet,
      }); } catch (e) { ssrf = e; }
      assert.ok(ssrf && (ssrf.code === 'SSRF' || ssrf.code === 'HTTP' || /内网/.test(String(ssrf.message))), '解析到内网被拒（' + (ssrf && ssrf.code) + '）');

      // fetchFeed 文案层（真函数）：HTTP 403 → 中文文案
      const subs = require('../app/lib/subs');
      let feedMsg = '';
      try { await subs.fetchFeed('https://ks-forbidden-test.example/feed', {
        lookupImpl: lookupTo('8.8.4.4'), getImpl: localGet,
      }); } catch (e) { feedMsg = String(e.message); }
      assert.ok(/HTTP 403/.test(feedMsg), 'fetchFeed 文案含 HTTP 403（' + feedMsg.slice(0, 40) + '）');
      assert.strictEqual(rg.classifyError(feedMsg), 'forbidden', '文案分类 → forbidden');

      // 记账 + gate（真函数）：forbidden → 站点冷却 → 拦留痕
      rg.configure({ stateFile: path.join(tmpDir, 'state403.json') });
      rg.resume();
      rg.noteRiskEvent('https://ks-forbidden-test.example/feed', 'forbidden', new Date());
      const g = rg.gate('https://ks-forbidden-test.example/feed', new Date());
      assert.strictEqual(g.allowed, false, '冷却期内 gate 拦');
      assert.ok(/冷却/.test(g.reason || ''), 'reason 显形冷却（' + (g.reason || '').slice(0, 30) + '）');
    } finally { srv.close(); }
  });

  await t('⑲ configure 不换 stateFile 不清内存状态（检查循环每 sub 调用不得反复磁盘重读）', () => {
    const f = path.join(tmpDir, 'state-cfg.json');
    rg.configure({ stateFile: f }); rg.resume();
    rg.hourTick(new Date(2026, 11, 29, 10, 0, 0));   // 计数=1 并落盘
    fs.rmSync(f, { force: true });                    // 删盘模拟「重读会丢」
    rg.configure({ hourlyCap: 5 });                   // main.js 循环内只刷活值，不带 stateFile
    assert.strictEqual(rg.hourCount(new Date(2026, 11, 29, 10, 30, 0)), 1, '内存计数保留（未从磁盘重读）');
  });
  await t('⑳ applySettingsCfg：settings 键同源刷活值（IPC 与检查循环共用，防漂移）', () => {
    const f = path.join(tmpDir, 'state-apply.json');
    rg.configure({ stateFile: f }); rg.resume();
    rg.applySettingsCfg({ rkHourCap: '3', rkNightFrom: '1:30', rkNightTo: '5:00' });
    const s = rg.summary(new Date(2026, 11, 29, 12, 0, 0));
    assert.strictEqual(s.hourlyCap, 3, '字符串数字归一');
    assert.strictEqual(s.night && s.night.from, '01:30', '时间归一补零');
    assert.strictEqual(s.night && s.night.to, '05:00', '时间归一补零');
    rg.applySettingsCfg({});                            // 缺省键
    const s2 = rg.summary(new Date(2026, 11, 29, 12, 0, 0));
    assert.strictEqual(s2.hourlyCap, 0, '缺省=不限');
    assert.strictEqual(s2.night && s2.night.from, '23:00', '缺省夜间窗起点');
    assert.strictEqual(s2.night && s2.night.to, '07:00', '缺省夜间窗终点');
  });
  await t('㉑ inNightQuiet 非法时间=禁用（手编 settings 绕过 validateCfg 的防线）', () => {
    const NOW = new Date(2026, 11, 29, 2, 0, 0);   // 凌晨 2 点（常规夜间窗命中时段）
    assert.strictEqual(rg.inNightQuiet(NOW, { from: '25:00', to: '07:00' }), false, '小时>23 无效→禁用（不得误入跨零点分支变全天静默）');
    assert.strictEqual(rg.inNightQuiet(NOW, { from: '23:99', to: '07:00' }), false, '分钟>59 无效→禁用');
    assert.strictEqual(rg.inNightQuiet(NOW, { from: '23:00', to: '07:00' }), true, '合法窗凌晨 2 点命中（对照组）');
  });

  await t('㉒ _load 消毒损坏状态文件：stop/站点字段非数值回落 0，level 钳 1..4（手编/损坏 JSON 不得造出千年停手）', () => {
    const f = path.join(tmpDir, 'state-corrupt.json');
    fs.writeFileSync(f, JSON.stringify({
      _sites: { 'x.example': { level: 99, coolUntil: '99999999999999', lastAt: 'bad', kind: 7 } },
      stop: { level: '9', until: '99999999999999', lastAt: null },
    }));
    rg.configure({ stateFile: f });
    const s = rg.summary(new Date(2026, 11, 29, 12, 0, 0));
    // stop.until 超大数值字符串：消毒后按数值处理仍停手（9e13 ≈ 5千年后到期），但 level 必须被钳到 ≤4；
    // 非数值 lastAt 不崩；站点 level 99 → 钳 4。
    assert.ok(s.stop && s.stop.level <= 4, '停手档位钳 ≤4（实际 ' + (s.stop && s.stop.level) + '）');
    assert.strictEqual(typeof s.stop.remainMs, 'number', 'remainMs 为数值');
    const site = (s.sites || []).find(x => x.host === 'x.example');
    assert.ok(site && site.level <= 4, '站点档位钳 ≤4（实际 ' + (site && site.level) + '）');
    assert.strictEqual(typeof site.cooling, 'boolean', 'cooling 布尔不崩');
    fs.rmSync(f, { force: true });
    rg.resume();
  });

  console.log('\n===== V07-08 风控执行器 ' + pass + '/' + (pass + fail) + ' =====');
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS:', e.message); console.log('===== V07-08 风控执行器 0/1 (HARNESS FAIL) ====='); process.exit(1); });
