// 通知渠道增强单测（2026-12-04）：渠道请求构造 + 事件开关/节流/凭据缺失分发逻辑
'use strict';
const assert = require('assert');
const notify = require('../app/lib/notify');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ✓', name); }
  catch (e) { fail++; console.log('  ✗', name, '—', e.message); }
}

console.log('== buildRequest 三渠道 ==');
t('serverchan：URL 带 key，POST form，title/desp 字段', () => {
  const r = notify.buildRequest('serverchan', 'SCT123', '', '标题', '正文');
  assert.ok(r.url.startsWith('https://sctapi.ftqq.com/SCT123.send'), r.url);
  assert.strictEqual(r.opts.method, 'POST');
  assert.ok(r.opts.headers['Content-Type'].includes('x-www-form-urlencoded'));
  assert.ok(r.opts.body.includes('title='), r.opts.body);
});
t('pushplus：POST JSON，template=txt', () => {
  const r = notify.buildRequest('pushplus', 'ppToken', '', '标题', '正文');
  assert.strictEqual(r.url, 'https://www.pushplus.plus/send');
  const b = JSON.parse(r.opts.body);
  assert.strictEqual(b.token, 'ppToken'); assert.strictEqual(b.template, 'txt');
});
t('webhook：POST JSON 到自定义 URL，带 title/content', () => {
  const r = notify.buildRequest('webhook', '', 'https://hook.example/x', '标题', '正文');
  assert.strictEqual(r.url, 'https://hook.example/x');
  const b = JSON.parse(r.opts.body);
  assert.strictEqual(b.title, '标题'); assert.strictEqual(b.content, '正文');
});

console.log('== pushEvent 分发逻辑（mock fetch）==');
const logLines = [];
const deps = (cfg, fetchImpl) => ({
  settings: { get: () => ({ notifyRemote: cfg }) },
  secure: null,
  log: { warn: (m, s) => logLines.push(m + ' ' + s) },
  __fetch: fetchImpl,
});
// 注：notify.js 内部用全局 fetch——这里通过给 settings 配置+替换全局 fetch 测试
function withFetch(impl, fn) {
  const orig = global.fetch; global.fetch = impl;
  return Promise.resolve(fn()).finally(() => { global.fetch = orig; });
}

(async () => {
  // ① 未开启 → skipped
  let r = await notify.pushEvent('gone', 'T', 'B', deps({ enable: false }));
  assert.strictEqual(r.skipped, true);
  console.log('  ✓ 未开启时 skipped');
  pass++;

  // ② 事件关闭 → skipped
  r = await notify.pushEvent('gone', 'T', 'B', deps({ enable: true, channel: 'serverchan', token: 'K', events: { gone: false } }));
  assert.strictEqual(r.skipped, true);
  console.log('  ✓ 事件级关闭 skipped');
  pass++;

  // ③ 凭据缺失 → skipped
  r = await notify.pushEvent('gone', 'T', 'B', deps({ enable: true, channel: 'serverchan', token: '' }));
  assert.strictEqual(r.skipped, true);
  console.log('  ✓ 凭据缺失 skipped');
  pass++;

  await withFetch(async () => ({ ok: true, status: 200, text: async () => '{"code":0}' }), async () => {
    notify.resetThrottle();
    // ④ serverchan 成功（code:0）
    r = await notify.pushEvent('gone', 'T1', 'B', deps({ enable: true, channel: 'serverchan', token: 'K', events: {} }));
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    console.log('  ✓ serverchan code:0 → ok');
    pass++;

    // ⑤ 节流：同事件同标题 60s 内第二次 → skipped
    r = await notify.pushEvent('gone', 'T1', 'B', deps({ enable: true, channel: 'serverchan', token: 'K', events: {} }));
    assert.strictEqual(r.skipped, true);
    console.log('  ✓ 60s 节流 skipped');
    pass++;

    // ⑥ 不同标题不节流
    r = await notify.pushEvent('gone', 'T2', 'B', deps({ enable: true, channel: 'serverchan', token: 'K', events: {} }));
    assert.strictEqual(r.ok, true);
    console.log('  ✓ 不同标题不节流');
    pass++;
  });

  await withFetch(async () => ({ ok: true, status: 200, text: async () => '{"code":200}' }), async () => {
    notify.resetThrottle();
    // ⑦ pushplus 成功（code:200）
    r = await notify.pushEvent('subNew', 'T3', 'B', deps({ enable: true, channel: 'pushplus', token: 'PP', events: {} }));
    assert.strictEqual(r.ok, true);
    console.log('  ✓ pushplus code:200 → ok');
    pass++;
  });

  await withFetch(async () => ({ ok: false, status: 400, text: async () => '{"code":101}' }), async () => {
    notify.resetThrottle();
    // ⑧ serverchan code!=0 → 失败并 log.warn
    logLines.length = 0;
    r = await notify.pushEvent('queueDone', 'T4', 'B', deps({ enable: true, channel: 'serverchan', token: 'K', events: {} }));
    assert.strictEqual(r.ok, false);
    assert.ok(logLines.some(l => l.includes('远程推送失败')), '应有 log.warn');
    console.log('  ✓ serverchan code:101 → 失败+log.warn');
    pass++;
  });

  await withFetch(async () => ({ ok: true, status: 200, text: async () => 'pong' }), async () => {
    notify.resetThrottle();
    // ⑨ webhook 非 JSON 但 2xx → ok（只看 HTTP 状态）
    r = await notify.pushEvent('subPaused', 'T5', 'B', deps({ enable: true, channel: 'webhook', webhookUrl: 'https://h/x', events: {} }));
    assert.strictEqual(r.ok, true);
    console.log('  ✓ webhook 2xx → ok');
    pass++;
  });

  // ⑩ token 密文：有 secure 时解密后用（mock secure）
  {
    notify.resetThrottle();
    let seenUrl = '';
    const orig = global.fetch;
    global.fetch = async (url) => { seenUrl = url; return { ok: true, status: 200, text: async () => '{"code":0}' }; };
    try {
      r = await notify.pushEvent('gone', 'T6', 'B', {
        settings: { get: () => ({ notifyRemote: { enable: true, channel: 'serverchan', token: 'ENC(xxx)', events: {} } }) },
        secure: { decryptSecret: (s) => 'DECRYPTED' }, log: { warn: () => {} },
      });
      assert.ok(seenUrl.includes('DECRYPTED'), seenUrl);
      assert.strictEqual(r.ok, true);
      console.log('  ✓ token 密文经 secure.decryptSecret 解密');
      pass++;
    } finally { global.fetch = orig; }
  }

  console.log(`== 结果：${pass} PASS / ${fail} FAIL ==`);
  process.exit(fail ? 1 : 0);
})();
