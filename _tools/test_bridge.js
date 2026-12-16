// 功能① D1 测试：bridge.js 回环 HTTP 真服务端到端单测（纯 Node，零 electron 依赖）
// 覆盖：默认关 403 / 配对换 deviceKey / token 单次消费 / Bearer+origin 双闸 / add+status / 撤销 / 端口冲突递增 / 审计落盘
'use strict';
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');
const bridge = require('../app/lib/bridge');

let pass = 0, fail = 0;
function ok(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass++; console.log('  PASS', name); })
    .catch(e => { fail++; console.log('  FAIL', name, '--', e && e.message || e); });
}
function assert(c, m) { if (!c) throw new Error(m || 'assertion failed'); }

// 伪 settings 存储（内存）
const store = { bridgeOn: false };
const userData = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-bridge-test-'));
let added = [];
const cfg = {
  getSettings: () => store,
  setSettings: (p) => Object.assign(store, p),
  userData,
  onAdd: async ({ url, title }) => {
    if (/dup\.example/.test(url)) return { ok: true, duplicate: true, taskId: 't-dup', message: '这条已在队列里了，未重复添加' };
    if (/sub\.example/.test(url)) return { ok: false, error: '「某 UP」已在你的订阅里，新内容更新时会自动下载，不用手动收藏', kind: 'sub' };   // D4 订阅主页去重形态
    added.push({ url, title });
    return { ok: true, taskId: 't-' + added.length, engine: /gallery\.example/.test(url) ? 'gallery' : 'video' };   // D4：engine 回传供插件历史标注
  },
  statusFn: async () => ({ active: 2, doneToday: 5, port: 7357 }),
  onFocus: async () => { focusCalls++; return { ok: true }; },
};
let focusCalls = 0;

function req(method, p, { body, token, origin } = {}) {
  return new Promise((resolve, reject) => {
    const port = store.bridgePort || bridge.DEFAULT_PORT;
    const data = body ? JSON.stringify(body) : null;
    const r = http.request({
      host: '127.0.0.1', port, path: p, method,
      headers: Object.assign(
        data ? { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(data) } : {},
        token ? { Authorization: 'Bearer ' + token } : {},
        origin ? { Origin: origin } : {},
      ),
    }, res => {
      let buf = '';
      res.on('data', c => buf += c);
      res.on('end', () => { try { resolve({ code: res.statusCode, json: JSON.parse(buf) }); } catch (e) { resolve({ code: res.statusCode, raw: buf }); } });
    });
    r.on('error', reject);
    if (data) r.write(data);
    r.end();
  });
}

(async () => {
  const ORIGIN = 'chrome-extension://abcdefghijklmno';
  // hermetic：Windows 排除端口范围（Hyper-V 动态保留）可能吞 DEFAULT_PORT，
  // 套件自选空闲端口做 base，「+1 遇占换口」契约由专门用例覆盖。
  store.bridgePort = await new Promise(res => {
    const s = http.createServer();
    s.listen(0, '127.0.0.1', () => { const p = s.address().port; s.close(() => res(p)); });
  });
  await ok('服务起得来（bridgeOn=false 不影响监听，闸在 handle 层）', async () => {
    bridge.configure(cfg);
    const r = await bridge.start();
    assert(r.ok && r.port === store.bridgePort, JSON.stringify(r) + ' 期望 ' + store.bridgePort);
  });
  await ok('默认关：/add /status /pair 全部 403', async () => {
    const r1 = await req('POST', '/add', { body: { url: 'https://example.com/v' }, origin: ORIGIN, token: 'x' });
    assert(r1.code === 403 && /disabled/.test(r1.json.error), JSON.stringify(r1));
    const r2 = await req('GET', '/status', { origin: ORIGIN, token: 'x' });
    assert(r2.code === 403, 'status 未拒');
  });

  await ok('开启后：/pair 错 token 403（origin 不登记）', async () => {
    store.bridgeOn = true;
    const r = await req('POST', '/pair', { body: { token: 'wrong' }, origin: ORIGIN });
    assert(r.code === 403, JSON.stringify(r));
    assert(!store.bridgeDeviceKey, '不该发 key');
  });

  await ok('CORS 预检 OPTIONS 放行（扩展 SW 带 Authorization 必走预检）', async () => {
    const r = await new Promise((resolve, reject) => {
      const rq = http.request({ host: '127.0.0.1', port: store.bridgePort, path: '/add', method: 'OPTIONS', headers: { Origin: ORIGIN, 'Access-Control-Request-Method': 'POST', 'Access-Control-Request-Headers': 'authorization' } }, res => {
        let b = ''; res.on('data', c => b += c); res.on('end', () => resolve({ code: res.statusCode, aco: res.headers['access-control-allow-origin'], ach: res.headers['access-control-allow-headers'] }));
      });
      rq.on('error', reject); rq.end();
    });
    assert(r.code === 204 && r.aco === ORIGIN && /authorization/i.test(r.ach || ''), JSON.stringify(r));
  });

  let deviceKey = '';
  await ok('配对：正确一次性 token → deviceKey + baseUrl，origin 登记，token 立即作废', async () => {
    const t = bridge.newPairToken();
    assert(t.token && t.ttlMin === 10, 'token 生成异常');
    const r = await req('POST', '/pair', { body: { token: t.token }, origin: ORIGIN });
    assert(r.code === 200 && r.json.ok && /^[0-9a-f]{64}$/.test(r.json.deviceKey), JSON.stringify(r));
    assert(/127\.0\.0\.1:\d+/.test(r.json.baseUrl), 'baseUrl 缺');
    deviceKey = r.json.deviceKey;
    assert(Array.isArray(store.bridgeDevices) && store.bridgeDevices.length===1, '多设备表未存'); assert(store.bridgeDevices[0].origin===ORIGIN,'origin 未绑定');
    assert(!store.bridgePairToken, 'token 未消费');
    const r2 = await req('POST', '/pair', { body: { token: t.token }, origin: ORIGIN });
    assert(r2.code === 403, 'token 复用未拒');
  });

  await ok('鉴权：无 Bearer 401 / 错 key 401 / 正确 key 但未登记 origin 403', async () => {
    const r1 = await req('POST', '/add', { body: { url: 'https://a.example/v' }, origin: ORIGIN });
    assert(r1.code === 401, JSON.stringify(r1));
    const r2 = await req('POST', '/add', { body: { url: 'https://a.example/v' }, origin: ORIGIN, token: 'f'.repeat(64) });
    assert(r2.code === 401, '错 key 未拒');
    const r3 = await req('POST', '/add', { body: { url: 'https://a.example/v' }, origin: 'chrome-extension://evil', token: deviceKey });
    assert(r3.code === 403, '陌生 origin 未拒');
  });

  await ok('MOZ origin 未登记同拒；/add 正常路径入队 + 重复检测 + 非法 URL 400', async () => {
    const r0 = await req('POST', '/add', { body: { url: 'https://b.example/v' }, origin: 'moz-extension://zzz', token: deviceKey });
    assert(r0.code === 403, 'moz 未登记未拒');
    const r1 = await req('POST', '/add', { body: { url: 'https://a.example/v', title: '页面标题' }, origin: ORIGIN, token: deviceKey });
    assert(r1.code === 200 && r1.json.ok && r1.json.taskId === 't-1' && r1.json.engine === 'video', JSON.stringify(r1));
    assert(added.length === 1 && added[0].title === '页面标题', 'onAdd 参数不对');
    const r2 = await req('POST', '/add', { body: { url: 'https://dup.example/v' }, origin: ORIGIN, token: deviceKey });
    assert(r2.code === 200 && r2.json.duplicate === true, '重复未标记');
    const r2b = await req('POST', '/add', { body: { url: 'https://sub.example/user' }, origin: ORIGIN, token: deviceKey });
    assert(r2b.code === 200 && r2b.json.ok === false && r2b.json.kind === 'sub', JSON.stringify(r2b));   // D4：订阅去重错误透传（语义失败非网关失败）
    const r3 = await req('POST', '/add', { body: { url: 'not-a-url' }, origin: ORIGIN, token: deviceKey });
    assert(r3.code === 400, '非法 URL 未拒');
    const r4 = await req('POST', '/add', { body: {}, origin: ORIGIN, token: deviceKey });
    assert(r4.code === 400, '空 body 未拒');
  });

  await ok('/status 只读统计（含 port）', async () => {
    const r = await req('GET', '/status', { origin: ORIGIN, token: deviceKey });
    assert(r.code === 200 && r.json.ok && r.json.active === 2 && r.json.doneToday === 5 && r.json.port === 7357, JSON.stringify(r.json));
  });
  await ok('/focus 唤起回调（同闸：错 origin 拒 / 正确 origin 调 onFocus）', async () => {
    const bad = await req('POST', '/focus', { body: {}, origin: 'chrome-extension://other', token: deviceKey });
    assert(bad.code === 403, 'focus 未拦未登记 origin');
    const r = await req('POST', '/focus', { body: {}, origin: ORIGIN, token: deviceKey });
    assert(r.code === 200 && r.json.ok === true, JSON.stringify(r));
    assert(focusCalls === 1, 'onFocus 未被调');
  });

  await ok('审计落盘：bridge-calls.jsonl 有记录（端点/origin/状态）', async () => {
    const f = path.join(userData, 'bridge-calls.jsonl');
    assert(fs.existsSync(f), '审计文件不存在');
    const lines = fs.readFileSync(f, 'utf8').trim().split('\n').map(l => JSON.parse(l));
    const pair = lines.find(l => l.ep === '/pair' && l.status === 'ok');
    assert(pair && pair.origin === ORIGIN, '配对审计缺 origin');
  });

  await ok('撤销：deviceKey 清空 → /add 立即 401', async () => {
    bridge.revoke();
    assert(!(store.bridgeDevices||[]).length, '撤销未清干净');
    const r = await req('POST', '/add', { body: { url: 'https://a.example/v' }, origin: ORIGIN, token: deviceKey });
    assert(r.code === 401, '撤销后未拒');
  });

  await ok('再关：所有端点回 403', async () => {
    store.bridgeOn = false;
    const r = await req('GET', '/status', { origin: ORIGIN, token: deviceKey });
    assert(r.code === 403, '关闭后未拒');
  });

  await ok('端口冲突自动 +1：占住 base 端口，start 落到 +1', async () => {
    await bridge.stop();   // 先停掉常驻服务，重新以占用后的 base 起监听
    const blocker = http.createServer(() => {});
    await new Promise(res => blocker.listen(0, '127.0.0.1', res));
    const occupied = blocker.address().port;
    store.bridgeOn = true;
    store.bridgePort = occupied;
    const r = await bridge.start();
    assert(r.ok && r.port === occupied + 1, JSON.stringify(r) + ' 期望 ' + (occupied + 1));
    assert(store.bridgePort === occupied + 1, '实际端口未写回 settings');
    blocker.close();
  });

  await ok('收尾：stop 后 running=false', async () => {
    const r = await bridge.stop();
    assert(r.ok && bridge.state().running === false, 'stop 未生效');
  });

  console.log(`\n${pass ? '全部' : ''}${pass + fail} 项断言完成（pass ${pass} / fail ${fail}）`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('脚本异常:', e); process.exit(2); });
