#!/usr/bin/env node
// 真 Electron 回路验证（2026-12-15 P0）：本地 302+Range 服务器 +
// 本地需认证代理，验证 net.request 手动重定向封装在真实 Chromium
// 网络栈下：①manual 302 不抛 Redirect was cancelled（对照 session.fetch
// 旧路行为只记录不断言）②follow 逐跳 guard + Range 206 ③代理凭据经
// login 事件供给 ④错凭据 407 → onProxyFailure 切直连重试。
// integration 类：需 Electron 二进制（app/node_modules），不阻断发布；
// 无 DISPLAY 时自动 xvfb-run 包一层（Linux CI/沙箱）。
'use strict';
const path = require('path');
const fs = require('fs');
const os = require('os');
const ROOT = path.join(__dirname, '..');

if (!process.versions.electron) {
  // Node 侧：spawn Electron 跑本文件
  const { spawnSync } = require('child_process');
  let electronBin;
  try { electronBin = require(path.join(ROOT, 'app/node_modules/electron')); }
  catch (e) { console.log('SKIP | electron 二进制不可得: ' + e.message); process.exit(0); }
  const args = ['--no-sandbox', '--disable-gpu', '--disable-dev-shm-usage', __filename];
  const env = { ...process.env, HOME: fs.mkdtempSync(path.join(os.tmpdir(), 'ks-electron-home-')) };
  let res;
  if (process.platform === 'linux' && !process.env.DISPLAY) {
    res = spawnSync('xvfb-run', ['-a', electronBin, ...args], { stdio: 'inherit', timeout: 120000, env });
    if (res.error && res.error.code === 'ENOENT')
      res = spawnSync(electronBin, args, { stdio: 'inherit', timeout: 120000, env });
  } else {
    res = spawnSync(electronBin, args, { stdio: 'inherit', timeout: 120000, env });
  }
  process.exit(res.status == null ? 1 : res.status);
}

// ---- Electron 主进程侧 ----
const http = require('http');
const assert = require('assert');
const { app, session, net } = require('electron');
const sessionFetch = require(path.join(ROOT, 'app/lib/session_fetch'));
const netguard = require(path.join(ROOT, 'app/lib/netguard'));
app.disableHardwareAcceleration();
// Chromium 对 loopback 隐式 bypass 代理：407 用例用映射域名走代理、直连回退仍落本地服务器
app.commandLine.appendSwitch('host-resolver-rules', 'MAP example.test 127.0.0.1');
let pass = 0, fail = 0;
async function T(name, fn) {
  try { await fn(); pass++; console.log('PASS | ' + name); }
  catch (e) { fail++; console.log('FAIL | ' + name + ' - ' + (e && e.stack || e)); }
}

app.whenReady().then(async () => {
  const payload = Buffer.alloc(1024 * 1024);
  for (let i = 0; i < payload.length; i++) payload[i] = i % 251;
  const server = http.createServer((req, res) => {
    if (req.url === '/redir') {
      res.writeHead(302, { Location: '/file' });
      return res.end();
    }
    if (req.url === '/file') {
      const m = /bytes=(\d+)-(\d+)/.exec(req.headers.range || '');
      if (m) {
        const start = +m[1], end = Math.min(+m[2], payload.length - 1);
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${payload.length}`,
          'Content-Length': String(end - start + 1),
        });
        return res.end(payload.subarray(start, end + 1));
      }
      res.writeHead(200, { 'Content-Length': String(payload.length) });
      return res.end(payload);
    }
    res.writeHead(404); res.end();
  });
  await new Promise(r => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const base = 'http://127.0.0.1:' + port;

  // 需认证的本地 HTTP 代理：无/错 Proxy-Authorization 回 407，对了直接供数
  const proxy = http.createServer((req, res) => {
    const auth = req.headers['proxy-authorization'] || '';
    const want = 'Basic ' + Buffer.from('user:pass').toString('base64');
    if (auth !== want) {
      res.writeHead(407, { 'Proxy-Authenticate': 'Basic realm="proxy"' });
      return res.end('auth required');
    }
    res.writeHead(200, { 'Content-Length': '8' });
    res.end('proxied!');
  });
  await new Promise(r => proxy.listen(0, '127.0.0.1', r));
  const proxyPort = proxy.address().port;

  try {
    const ses = session.fromPartition('engine-download-test');
    await ses.setProxy({ mode: 'direct' });
    const fetchImpl = sessionFetch.createSessionFetch({
      netImpl: net, session: ses,
      guardHop: async u => {   // 测试回路放行 http loopback，生产 guardHttpsHop 拒之
        const url = new URL(u);
        assert.strictEqual(url.hostname, '127.0.0.1');
        return { url: u };
      },
    });

    await T('真 Electron manual 302：合成 3xx 不抛 Redirect was cancelled', async () => {
      const res = await fetchImpl(base + '/redir', { redirect: 'manual' });
      assert.strictEqual(res.status, 302);
      assert.ok(String(res.headers.get('location')).endsWith('/file'));
      await res.body.cancel();
      // 对照旧路 session.fetch manual（只记录行为，证明 P0 根因）
      try {
        const old = await ses.fetch(base + '/redir', { redirect: 'manual', cache: 'no-store' });
        console.log('INFO | session.fetch manual 旧路返回 status=' + old.status + ' type=' + old.type);
        try { if (old.body) await old.body.cancel(); } catch (e) {}
      } catch (e) {
        console.log('INFO | session.fetch manual 旧路抛错: ' + String(e && e.message));
      }
    });

    await T('真 Electron follow 302 + Range 206 逐跳 guard', async () => {
      const res = await fetchImpl(base + '/redir', { headers: { Range: 'bytes=0-1023' } });
      assert.strictEqual(res.status, 206);
      assert.strictEqual(res.headers.get('content-range'), 'bytes 0-1023/' + payload.length);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.strictEqual(buf.length, 1024);
      assert.ok(buf.equals(payload.subarray(0, 1024)));
    });

    await T('真 Electron fetchManualRedirect+sessionFetch 全链（boot 实际路径）', async () => {
      const res = await netguard.fetchManualRedirect(fetchImpl, base + '/redir',
        { headers: { Range: 'bytes=100-199' } }, { guard: false });
      assert.strictEqual(res.status, 206);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.ok(buf.equals(payload.subarray(100, 200)));
    });

    await T('真 Electron 代理凭据 login 供给 + proxyRules 无凭据', async () => {
      const parsed = sessionFetch.parseProxyForSession('http://user:pass@127.0.0.1:' + proxyPort);
      assert.strictEqual(parsed.proxyRules, 'http://127.0.0.1:' + proxyPort);
      await ses.setProxy({ proxyRules: parsed.proxyRules, proxyBypassRules: '<local>' });
      if (ses.closeAllConnections) await ses.closeAllConnections().catch(() => {});
      const pf = sessionFetch.createSessionFetch({ netImpl: net, session: ses, credentials: parsed.credentials });
      const res = await pf('http://example.invalid/hello');
      assert.strictEqual(res.status, 200);
      assert.strictEqual(await res.text(), 'proxied!');
    });

    await T('真 Electron 错凭据 407 → onProxyFailure 切直连重试', async () => {
      const parsed = sessionFetch.parseProxyForSession('http://user:wrong@127.0.0.1:' + proxyPort);
      // 不带 <local> bypass：目标是 127.0.0.1 本地服务器，带 bypass 会绕过代理测不到 407
      await ses.setProxy({ proxyRules: parsed.proxyRules });
      if (ses.clearAuthCache) await ses.clearAuthCache();   // 清上个用例缓存的正确凭据
      if (ses.closeAllConnections) await ses.closeAllConnections().catch(() => {});
      let failures = 0;
      const pf = sessionFetch.createSessionFetch({
        netImpl: net, session: ses, credentials: parsed.credentials,
        onProxyFailure: async () => {
          failures++;
          await ses.setProxy({ mode: 'direct' });
          if (ses.closeAllConnections) await ses.closeAllConnections().catch(() => {});
        },
      });
      const res = await pf('http://example.test:' + port + '/file');
      assert.strictEqual(failures, 1, '407 触发回退');
      assert.strictEqual(res.status, 200);
      const buf = Buffer.from(await res.arrayBuffer());
      assert.strictEqual(buf.length, payload.length, '直连重试拿到全文');
    });
  } finally {
    server.close();
    proxy.close();
  }
  console.log('----');
  console.log(`electron-session-fetch: ${pass} PASS / ${fail} FAIL`);
  app.exit(fail ? 1 : 0);
}).catch(e => { console.error(e); app.exit(2); });
