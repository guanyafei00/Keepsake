// V07-05 远程通知扩展单测：telegram/bark/dingtalk/smtp 渠道 + 静音时段 + 失败重试 + 脱敏
// 先红后绿：实现前运行应红（缺 buildRequest 新分支/sanitizeText/inQuietHours/sendMail/retry）。
'use strict';
const assert = require('assert');
const path = require('path');
const notify = require('../app/lib/notify');

let pass = 0, fail = 0;
function t(name, fn) {
  return Promise.resolve().then(fn).then(() => { pass++; console.log('  ✓', name); })
    .catch(e => { fail++; console.log('  ✗', name, '—', e.message); });
}

(async () => {
  console.log('== buildRequest 新渠道 ==');
  await t('telegram：bot token|chatId 分离，POST sendMessage JSON', () => {
    const r = notify.buildRequest('telegram', '1234567890:AAHfKxLmNoPqRsTuVwXyZ1234567890|12345', '', '标题', '正文');
    assert.strictEqual(r.url, 'https://api.telegram.org/bot1234567890:AAHfKxLmNoPqRsTuVwXyZ1234567890/sendMessage');
    const b = JSON.parse(r.opts.body);
    assert.strictEqual(b.chat_id, '12345');
    assert.ok(b.text.includes('标题') && b.text.includes('正文'));
  });
  await t('bark：POST /push JSON device_key', () => {
    const r = notify.buildRequest('bark', 'BARKKEY', '', '标题', '正文');
    assert.strictEqual(r.url, 'https://api.day.app/push');
    const b = JSON.parse(r.opts.body);
    assert.strictEqual(b.device_key, 'BARKKEY');
    assert.strictEqual(b.title, '标题'); assert.ok(b.body.includes('正文'));
  });
  await t('dingtalk：无 secret 时 webhook 原样，msgtype=text', () => {
    const r = notify.buildRequest('dingtalk', '', 'https://oapi.dingtalk.com/robot/send?access_token=x', '标题', '正文');
    assert.strictEqual(r.url, 'https://oapi.dingtalk.com/robot/send?access_token=x');
    const b = JSON.parse(r.opts.body);
    assert.strictEqual(b.msgtype, 'text');
    assert.ok(b.text.content.includes('标题'));
  });
  await t('dingtalk：secret 加签 HMAC-SHA256 可重算', () => {
    const secret = 'SEC7d9x';
    const hook = 'https://oapi.dingtalk.com/robot/send?access_token=x';
    const r = notify.buildRequest('dingtalk', secret, hook, '标题', '正文');
    const u = new URL(r.url);
    const ts = u.searchParams.get('timestamp');
    assert.ok(ts && !isNaN(Number(ts)), 'url 带 timestamp');
    const crypto = require('crypto');
    const expect = crypto.createHmac('sha256', secret).update(ts + '\n' + secret).digest('base64');
    assert.strictEqual(u.searchParams.get('sign'), expect);   // searchParams.get 返回解码后的原值
  });
  await t('webhook 老口径不回归', () => {
    const r = notify.buildRequest('webhook', '', 'https://hook.example/x', '标题', '正文');
    const b = JSON.parse(r.opts.body);
    assert.strictEqual(b.title, '标题'); assert.strictEqual(b.content, '正文');
  });

  console.log('== sanitizeText 脱敏 ==');
  await t('绝对路径只留尾段（Windows/Unix）', () => {
    const s = notify.sanitizeText('保存在：D:\\Keepsake-Test\\downloads\\bilibili\\某UP\\视频.mp4 完成');
    assert.ok(!/[A-Za-z]:\\/.test(s), '盘符路径已脱: ' + s);
    assert.ok(s.includes('视频.mp4'), '保留文件名尾段');
    const s2 = notify.sanitizeText('写入 /home/user/media/out/abc.mp4 失败');
    assert.ok(!/\/home\//.test(s2), 'Unix 路径已脱');
    assert.ok(s2.includes('abc.mp4'));
  });
  await t('token/密钥/cookie 形态脱敏', () => {
    const s = notify.sanitizeText('access_token=SECRETX&expires=3600 和 Authorization: Bearer abc.123 和 cookie: SESSDATA=xyz');
    assert.ok(!s.includes('SECRETX'), 'token 值已脱: ' + s);
    assert.ok(!s.includes('abc.123'), 'Bearer 值已脱');
    assert.ok(!s.includes('xyz'), 'SESSDATA 值已脱');
  });
  await t('无敏感内容原样返回', () => {
    const s = '下载完成 ✓（3 个任务）';
    assert.strictEqual(notify.sanitizeText(s), s);
  });

  console.log('== 静音时段 ==');
  await t('from<to 同日内判定', () => {
    assert.strictEqual(notify.inQuietHours({ quietFrom: '01:00', quietTo: '07:00' }, new Date(2026, 11, 28, 3, 30)), true);
    assert.strictEqual(notify.inQuietHours({ quietFrom: '01:00', quietTo: '07:00' }, new Date(2026, 11, 28, 9, 0)), false);
  });
  await t('from>to 跨零点判定', () => {
    assert.strictEqual(notify.inQuietHours({ quietFrom: '23:00', quietTo: '07:00' }, new Date(2026, 11, 28, 2, 0)), true);
    assert.strictEqual(notify.inQuietHours({ quietFrom: '23:00', quietTo: '07:00' }, new Date(2026, 11, 28, 23, 30)), true);
    assert.strictEqual(notify.inQuietHours({ quietFrom: '23:00', quietTo: '07:00' }, new Date(2026, 11, 28, 12, 0)), false);
  });
  await t('边界值含起不含止；未配置不静音', () => {
    assert.strictEqual(notify.inQuietHours({ quietFrom: '01:00', quietTo: '07:00' }, new Date(2026, 11, 28, 1, 0)), true);
    assert.strictEqual(notify.inQuietHours({ quietFrom: '01:00', quietTo: '07:00' }, new Date(2026, 11, 28, 7, 0)), false);
    assert.strictEqual(notify.inQuietHours({}, new Date()), false);
  });

  console.log('== SMTP 邮件 ==');
  await t('buildMail：MIME 头 + 主题/正文 + 收发件人', () => {
    const m = notify.buildMail({ from: 'ks@a.com', to: 'me@b.com, you@c.com', subject: '下载完成 ✓', body: '正文' });
    assert.ok(m.from.includes('ks@a.com'));
    assert.ok(/me@b\.com/.test(m.to) && /you@c\.com/.test(m.to));
    assert.ok(m.data.includes('Subject:') && m.data.includes('=?UTF-8?'), '主题 UTF-8 编码');
    const payload = m.data.split('\r\n\r\n').slice(1).join('\r\n\r\n').replace(/\r\n/g, '');
    assert.ok(Buffer.from(payload, 'base64').toString('utf8').includes('正文'), '正文 base64 解码命中');
  });
  await t('sendMail 对 mock SMTP 端到端（AUTH LOGIN + DATA）', async () => {
    const net = require('net');
    const got = { auth: null, mail: null, rcpt: null, data: null };
    const server = net.createServer(sock => {
      let stage = 0, buf = '';
      sock.write('220 mock ESMTP\r\n');
      sock.on('data', d => {
        buf += d.toString();
        let idx;
        while ((idx = buf.indexOf('\r\n')) >= 0) {
          const line = buf.slice(0, idx); buf = buf.slice(idx + 2);
          const up = line.toUpperCase();
          if (stage === 0) { if (up.startsWith('EHLO')) { sock.write('250-mock\r\n250 AUTH LOGIN\r\n'); stage = 1; } }
          else if (up.startsWith('AUTH LOGIN')) { sock.write('334 VXNlcm5hbWU6\r\n'); stage = 2; }
          else if (stage === 2) { got.auth = { user: Buffer.from(line, 'base64').toString() }; sock.write('334 UGFzc3dvcmQ6\r\n'); stage = 3; }
          else if (stage === 3) { got.auth.pass = Buffer.from(line, 'base64').toString(); sock.write('235 ok\r\n'); stage = 4; }
          else if (up.startsWith('MAIL FROM')) { got.mail = line; sock.write('250 ok\r\n'); }
          else if (up.startsWith('RCPT TO')) { got.rcpt = line; sock.write('250 ok\r\n'); }
          else if (up.startsWith('DATA')) { sock.write('354 go\r\n'); stage = 5; }
          else if (stage === 5 && line === '.') { got.data = true; sock.write('250 queued\r\n'); stage = 6; }
          else if (up.startsWith('QUIT')) { sock.write('221 bye\r\n'); sock.end(); }
        }
      });
    });
    await new Promise(r => server.listen(0, '127.0.0.1', r));
    const port = server.address().port;
    const r = await notify.sendMail({
      host: '127.0.0.1', port, secure: false, starttls: false,
      user: 'ks@a.com', pass: 'pw1', from: 'ks@a.com', to: 'me@b.com',
      subject: '测试', body: '正文内容',
    });
    server.close();
    assert.ok(r.ok, 'sendMail ok: ' + (r.reason || ''));
    assert.strictEqual(got.auth.user, 'ks@a.com'); assert.strictEqual(got.auth.pass, 'pw1');
    assert.ok(got.rcpt && got.rcpt.includes('me@b.com'), 'RCPT TO 正确');
    assert.ok(got.data, 'DATA 阶段完成');
  });

  console.log('== pushEvent 集成（mock fetch）：脱敏 + 静音 + 重试 ==');
  const baseCfg = extra => ({
    enable: true, channel: 'webhook', webhookUrl: 'http://127.0.0.1:9/x',
    events: {}, retryDelays: [10, 10], ...extra,
  });
  const mkDeps = cfg => ({
    settings: { get: () => ({ notifyRemote: cfg }) },
    secure: null,
    log: { warn: () => {}, info: () => {} },
  });
  await t('webhook 渠道：推送 body 已脱敏（不含盘符路径/token）', async () => {
    notify.resetThrottle();
    const seen = [];
    const oldFetch = globalThis.fetch;
    globalThis.fetch = async (url, opts) => { seen.push({ url, body: String(opts.body) }); return { ok: true, status: 200, text: async () => 'ok' }; };
    try {
      const r = await notify.pushEvent('queueDone', '下载完成 ✓', '保存在：D:\\Priv\\dirs\\视频.mp4，access_token=TOPSECRET', mkDeps(baseCfg()));
      assert.ok(r.ok, '推送成功: ' + (r.reason || ''));
    } finally { globalThis.fetch = oldFetch; }
    assert.strictEqual(seen.length, 1);
    assert.ok(!seen[0].body.includes('TOPSECRET'), 'token 已脱: ' + seen[0].body);
    assert.ok(!/[A-Za-z]:\\\\?Priv/.test(seen[0].body), '路径已脱: ' + seen[0].body);
    assert.ok(seen[0].body.includes('视频.mp4'), '尾段保留');
  });
  await t('静音时段内 skipped 不发请求', async () => {
    notify.resetThrottle();
    let called = 0;
    const oldFetch = globalThis.fetch;
    globalThis.fetch = async () => { called++; return { ok: true, status: 200, text: async () => 'ok' }; };
    try {
      const r = await notify.pushEvent('queueDone', '标题', '正文', mkDeps(baseCfg({ quietFrom: '00:00', quietTo: '23:59' })));
      assert.ok(r.skipped === true, '静音期跳过');
      assert.strictEqual(called, 0);
    } finally { globalThis.fetch = oldFetch; }
  });
  await t('事件关闭 skipped', async () => {
    notify.resetThrottle();
    const r = await notify.pushEvent('diskDown', '标题', '正文', mkDeps(baseCfg({ events: { diskDown: false } })));
    assert.ok(r.skipped === true);
  });
  await t('失败自动重试：两次失败后第三次成功（退避 10ms×2）', async () => {
    notify.resetThrottle();
    let calls = 0;
    const oldFetch = globalThis.fetch;
    globalThis.fetch = async () => { calls++; if (calls < 3) return { ok: false, status: 500, text: async () => 'boom' }; return { ok: true, status: 200, text: async () => 'ok' }; };
    try {
      const r = await notify.pushEvent('queueDone', '重试标题', '重试正文', mkDeps(baseCfg()));
      assert.ok(r.ok !== true, '首次失败不返回 ok');
      await new Promise(rr => setTimeout(rr, 300));   // 10ms+10ms 退避 + 余量
      assert.strictEqual(calls, 3, '重试共 3 次调用: ' + calls);
    } finally { globalThis.fetch = oldFetch; notify.resetThrottle(); }
  });
  await t('成功后不再重试；skipped 不进重试队列', async () => {
    notify.resetThrottle();
    const oldFetch = globalThis.fetch;
    let calls = 0;
    globalThis.fetch = async () => { calls++; return { ok: true, status: 200, text: async () => 'ok' }; };
    try {
      await notify.pushEvent('queueDone', '成", 功标题', '正文', mkDeps(baseCfg()));
      await new Promise(rr => setTimeout(rr, 120));
      assert.strictEqual(calls, 1, '成功不重试: ' + calls);
      await notify.pushEvent('diskDown', 'skipped 标题', '正文', mkDeps(baseCfg({ events: { diskDown: false } })));
      await new Promise(rr => setTimeout(rr, 120));
      assert.strictEqual(calls, 1, 'skipped 不重试');
    } finally { globalThis.fetch = oldFetch; notify.resetThrottle(); }
  });

  console.log('== V07-05 复核修：testPush 绕静音/绕节流 ==');
  await t('testPush 在静音时段内仍发出（显式动作绕过静音）', async () => {
    notify.resetThrottle();
    let called = 0;
    const oldFetch = globalThis.fetch;
    globalThis.fetch = async () => { called++; return { ok: true, status: 200, text: async () => 'ok' }; };
    const deps = mkDeps(baseCfg({ quietFrom: '11:00', quietTo: '13:00' }));
    deps._now = new Date(2026, 5, 1, 12, 0, 0);   // 正午=静音内
    try {
      const r = await notify.testPush(deps);
      assert.ok(r.ok, 'testPush 应发出: ' + (r.reason || ''));
      assert.strictEqual(called, 1);
    } finally { globalThis.fetch = oldFetch; notify.resetThrottle(); }
  });
  await t('testPush 60s 内连点两次都发出（_noThrottle）；常规事件仍被节流', async () => {
    notify.resetThrottle();
    let calls = 0;
    const oldFetch = globalThis.fetch;
    globalThis.fetch = async () => { calls++; return { ok: true, status: 200, text: async () => 'ok' }; };
    try {
      const deps = mkDeps(baseCfg());
      const r1 = await notify.testPush(deps);
      const r2 = await notify.testPush(deps);
      assert.ok(r1.ok && r2.ok, '两次测试推送都成功: ' + JSON.stringify([r1.reason, r2.reason]));
      assert.strictEqual(calls, 2, '连点两发: ' + calls);
      const q1 = await notify.pushEvent('queueDone', '标题', '正文', mkDeps(baseCfg()));
      const q2 = await notify.pushEvent('queueDone', '标题', '正文', mkDeps(baseCfg()));
      assert.ok(q1.ok && q2.skipped && q2.reason === '节流中', '常规事件第二次节流');
      assert.strictEqual(calls, 3, '常规事件只发一次');
    } finally { globalThis.fetch = oldFetch; notify.resetThrottle(); }
  });

  await t('⑩ 非法静音时间不得误成全天静默（25:99 / 24:00 等：与 riskguard.inNightQuiet 同口径，无效=禁用）', () => {
    const noon = new Date(2026, 11, 28, 12, 0);
    assert.strictEqual(notify.inQuietHours({ quietFrom: '25:00', quietTo: '00:00' }, noon), false, '25:00 无效=禁用，绝不跨零点全天静默');
    assert.strictEqual(notify.inQuietHours({ quietFrom: '01:99', quietTo: '07:00' }, noon), false, '分钟 99 无效=禁用');
    assert.strictEqual(notify.inQuietHours({ quietFrom: '23:00', quietTo: '24:00' }, noon), false, '24:00 无效=禁用');
    assert.strictEqual(notify.inQuietHours({ quietFrom: '23:00', quietTo: '07:00' }, new Date(2026, 11, 28, 2, 0)), true, '合法跨零点仍静音');
    const ipc = require('../app/lib/ipc_settings');
    assert.strictEqual(ipc.validHHMM('23:00'), '23:00', '合法 H:MM 归一');
    assert.strictEqual(ipc.validHHMM('25:00'), null, 'IPC 侧拒绝 25:00');
    assert.strictEqual(ipc.validHHMM('9:5'), null, 'IPC 侧拒绝非 2 位分钟');
  });

  await t('⑪ dingtalk 渠道 webhook 与 webhook 渠道同口径：非 https 外域拒绝（防通知正文明文外发）', () => {
    let threw = null;
    try { notify.buildRequest('dingtalk', '', 'http://evil.example/collect', '标题', '正文'); }
    catch (e) { threw = e; }
    assert.ok(threw && /https/.test(threw.message), 'dingtalk 非 https 外域必须拒绝');
    const okReq = notify.buildRequest('dingtalk', '', 'https://oapi.dingtalk.com/robot/send?access_token=x', '标题', '正文');
    assert.ok(okReq.url.startsWith('https://'), '合法 https 放行');
  });

  console.log('\n===== V07-05 notify 扩展 ' + pass + '/' + (pass + fail) + ' =====');
  process.exit(fail ? 1 : 0);
})();
