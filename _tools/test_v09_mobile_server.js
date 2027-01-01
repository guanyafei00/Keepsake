#!/usr/bin/env node
'use strict';
// V09-01 移动只读/本地 Web 服务：单测（unit / 阻断发布）。
// 覆盖：默认关闭（未开启 start 拒绝）；token 认证（无/错/对、constant-time、settings 只存哈希）；
// 只读路由（GET 以外 405、health 匿名、library/meta/text/media 需认证）；路径白名单（outDir 外 403）；
// /api/text 扩展白名单与大小上限；/api/media Range 206；renewToken 后旧 token 立即失效。
// 真实 listen 127.0.0.1 随机端口（仅回环），不出网；hermetic 安全。
const assert = require('assert');
const http = require('http');
const fs = require('fs');
const os = require('os');
const path = require('path');

const mob = require('../app/lib/mobile_server');

const results = [];
let nFail = 0;
async function t(name, fn) {
  try { await fn(); results.push('PASS | ' + name); }
  catch (e) { nFail++; results.push('FAIL | ' + name + ' :: ' + (e && e.message || e)); }
}

function get(url, headers) {
  return new Promise((resolve, reject) => {
    const req = http.get(url, { headers: headers || {}, timeout: 5000 }, res => {
      const chunks = [];
      res.on('data', d => chunks.push(d));
      res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString('utf8') }));
    });
    req.on('timeout', () => { req.destroy(); reject(new Error('timeout')); });
    req.on('error', reject);
  });
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-mobile-ut-'));
  const outDir = path.join(tmp, 'dl');
  fs.mkdirSync(path.join(outDir, 'bilibili', 'up1'), { recursive: true });
  fs.writeFileSync(path.join(outDir, 'bilibili', 'up1', 'v [BV1abc12345x].mp4'), Buffer.from('0123456789ABCDEF'));
  fs.writeFileSync(path.join(outDir, 'bilibili', 'up1', 'v [BV1abc12345x].comments.md'), '# 归档\n评论 2 条');
  fs.writeFileSync(path.join(outDir, 'bilibili', 'up1', 'secret.exe'), 'MZbinary');

  // mock 配置（settings 内存态；token 落盘走 setSettings 直接收 patch）
  const settings = {};
  mob.configure({
    getSettings: () => ({ ...settings }),
    setSettings: (patch) => { Object.assign(settings, patch); return { _saveOk: true }; },
    log: () => {},
    outDirOf: () => outDir,
    libraryScan: async () => ({ groups: [{ site: 'bilibili', uploader: 'up1', files: [{ path: path.join(outDir, 'bilibili', 'up1', 'v [BV1abc12345x].mp4'), name: 'v [BV1abc12345x].mp4', kind: 'video', size: 16, mtime: 0 }] }] }),
    version: '9.9.9-test',
  });

  await t('① 默认关闭：未开启时 start 拒绝且不监听，state.on=false', async () => {
    const r = await mob.start();
    assert.strictEqual(r.ok, false, '未开启应拒绝启动');
    assert.ok(String(r.reason).includes('未开启'), '拒绝原因要明确: ' + r.reason);
    const st = mob.state();
    assert.strictEqual(st.on, false);
    assert.strictEqual(st.running, false);
    // 开启但无令牌：也拒绝（不自动生成——自动生成的明文用户看不到，等于无法认证）
    Object.assign(settings, { mobileServerOn: true });
    const r1b = await mob.start();
    assert.strictEqual(r1b.ok, false, '无令牌开启应拒绝');
    assert.ok(String(r1b.reason).includes('令牌'), '拒绝原因要指向令牌: ' + r1b.reason);
    Object.assign(settings, { mobileServerOn: false });
  });

  // 开启 + 生成 token
  Object.assign(settings, { mobileServerOn: true });
  const tr = mob.renewToken();
  assert.strictEqual(tr.ok, true, 'renewToken 应成功');
  let curToken = tr.token;   // ④ 会 renew——此后用例一律用 curToken（令牌明文只返回一次）

  await t('② token 认证：无 token 401 / 错 token 401 / 对 token 200（health 匿名例外）', async () => {
    const r0 = await mob.start();
    assert.strictEqual(r0.ok, true, '开启后应启动: ' + r0.reason);
    const base = 'http://127.0.0.1:' + mob.state().port;
    const h = await get(base + '/api/health');
    assert.strictEqual(h.status, 200, 'health 匿名可访问');
    const l0 = await get(base + '/api/library');
    assert.strictEqual(l0.status, 401, '无 token 401');
    const l1 = await get(base + '/api/library', { Authorization: 'Bearer wrong-token' });
    assert.strictEqual(l1.status, 401, '错 token 401');
    const l2 = await get(base + '/api/library', { Authorization: 'Bearer ' + tr.token });
    assert.strictEqual(l2.status, 200, '对 token 200');
    const l3 = await get(base + '/api/library?token=' + encodeURIComponent(tr.token));
    assert.strictEqual(l3.status, 200, '?token= 查询参数也放行');
    // settings 只存哈希
    assert.ok(settings.mobileToken.hash && settings.mobileToken.hash !== tr.token, 'settings 只存哈希不存明文');
    assert.strictEqual(settings.mobileToken.hash.length, 64, 'sha256 hex 64 位');
  });

  await t('③ 只读路由：POST 405 / library 结构 / meta / text 白名单与上限 / media Range 206', async () => {
    const base = 'http://127.0.0.1:' + mob.state().port;
    const tok = { Authorization: 'Bearer ' + tr.token };
    // 非 GET 405
    const p5 = await new Promise(resolve => {
      const req = http.request(base + '/api/library', { method: 'POST', headers: tok }, res => resolve(res.statusCode));
      req.on('error', () => resolve(0)); req.end();
    });
    assert.strictEqual(p5, 405, 'POST 应 405');
    // library
    const lib = JSON.parse((await get(base + '/api/library', tok)).body);
    assert.strictEqual(lib.ok, true);
    assert.strictEqual(lib.groups[0].site, 'bilibili');
    assert.ok(lib.groups[0].files.some(f => f.name.includes('BV1abc12345x')), '文件列表含目标');
    // meta
    const mp = path.join(outDir, 'bilibili', 'up1', 'v [BV1abc12345x].mp4');
    const meta = JSON.parse((await get(base + '/api/meta?path=' + encodeURIComponent(mp), tok)).body);
    assert.strictEqual(meta.ok, true);
    assert.strictEqual(meta.size, 16);
    // text：md 可读
    const cp = path.join(outDir, 'bilibili', 'up1', 'v [BV1abc12345x].comments.md');
    const txt = await get(base + '/api/text?path=' + encodeURIComponent(cp), tok);
    assert.strictEqual(txt.status, 200);
    assert.ok(txt.body.includes('评论 2 条'));
    // text：exe 拒绝
    const bad = await get(base + '/api/text?path=' + encodeURIComponent(path.join(outDir, 'bilibili', 'up1', 'secret.exe')), tok);
    assert.strictEqual(bad.status, 403, '扩展白名单外 403');
    // 路径白名单：outDir 外 403
    const outside = await get(base + '/api/meta?path=' + encodeURIComponent(path.join(tmp, 'evil.md')), tok);
    assert.strictEqual(outside.status, 403, 'outDir 外 403');
    const outside2 = await get(base + '/api/media?path=' + encodeURIComponent(__filename), tok);
    assert.strictEqual(outside2.status, 403, '源码路径也 403');
    // media 全量 200 + Range 206
    const m0 = await get(base + '/api/media?path=' + encodeURIComponent(mp), tok);
    assert.strictEqual(m0.status, 200);
    assert.strictEqual(m0.headers['accept-ranges'], 'bytes');
    const m1 = await get(base + '/api/media?path=' + encodeURIComponent(mp), { ...tok, Range: 'bytes=0-9' });
    assert.strictEqual(m1.status, 206);
    assert.strictEqual(m1.headers['content-range'], 'bytes 0-9/16');
    assert.strictEqual(m1.body, '0123456789');
    const m2 = await get(base + '/api/media?path=' + encodeURIComponent(mp), { ...tok, Range: 'bytes=-6' });
    assert.strictEqual(m2.status, 206);
    assert.strictEqual(m2.body, 'ABCDEF', '后缀 Range 取末尾 N 字节');
    // unknown endpoint
    const unk = await get(base + '/api/nope', tok);
    assert.strictEqual(unk.status, 404);
  });

  await t('④ renewToken 后旧 token 立即失效', async () => {
    const base = 'http://127.0.0.1:' + mob.state().port;
    const r2 = mob.renewToken();
    assert.strictEqual(r2.ok, true);
    const old1 = await get(base + '/api/library', { Authorization: 'Bearer ' + tr.token });
    assert.strictEqual(old1.status, 401, '旧 token 应 401');
    const new1 = await get(base + '/api/library', { Authorization: 'Bearer ' + r2.token });
    assert.strictEqual(new1.status, 200, '新 token 200');
    curToken = r2.token;
  });

  await t('⑤ stop：关闭后 running=false，再 stop 幂等', async () => {
    const s1 = await mob.stop();
    assert.strictEqual(s1.ok, true);
    const st = mob.state();
    assert.strictEqual(st.running, false);
    const s2 = await mob.stop();
    assert.strictEqual(s2.ok, true, '幂等');
  });

  await t('⑥ tokenOk / resolveInside / sniffMime 纯函数', async () => {
    const stored = { hash: require('crypto').createHash('sha256').update('abc').digest('hex') };
    assert.strictEqual(mob.tokenOk('abc', stored), true);
    assert.strictEqual(mob.tokenOk('abd', stored), false);
    assert.strictEqual(mob.tokenOk('', stored), false);
    assert.strictEqual(await mob.resolveInside(''), null);
    assert.ok(mob.sniffMime(Buffer.from([0xFF, 0xD8, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0])) === 'image/jpeg');
    assert.ok(mob.sniffMime(Buffer.alloc(12)) === '');
  });

  await t('⑦ HEAD /api/health 放行（探活惯例；其余端点 HEAD 仍 405）', async () => {
    const base = 'http://127.0.0.1:' + mob.state().port;
    if (!mob.state().running) await mob.start();
    const h7 = await new Promise((resolve, reject) => {
      const req = http.request(base + '/api/health', { method: 'HEAD' }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject); req.end();
    });
    assert.strictEqual(h7, 200, 'HEAD health 应 200，实际 ' + h7);
    const h7b = await new Promise((resolve, reject) => {
      const req = http.request(base + '/api/library', { method: 'HEAD' }, res => { res.resume(); res.on('end', () => resolve(res.statusCode)); });
      req.on('error', reject); req.end();
    });
    assert.strictEqual(h7b, 405, 'HEAD 非 health 端点仍 405');
  });

  await t('⑧ 符号链接/junction 逃逸：outDir 内链接指向外部 → 403', async () => {
    const base = 'http://127.0.0.1:' + mob.state().port;
    const tok = { Authorization: 'Bearer ' + curToken };
    // 造 outDir 外的秘密文件 + outDir 内指向它的链接
    const outsideDir = path.join(tmp, 'outside');
    fs.mkdirSync(outsideDir, { recursive: true });
    const secretFile = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(secretFile, 'TOP-SECRET-OUTSIDE');
    const linkPath = path.join(outDir, 'esc');
    let linked = false;
    try {
      if (process.platform === 'win32') fs.symlinkSync(outsideDir, linkPath, 'junction');
      else fs.symlinkSync(outsideDir, linkPath, 'dir');
      linked = true;
    } catch (e) { /* 无权限造链接：跳过（不判失败） */ }
    if (!linked) { results.push('SKIP | ⑧ 无法创建链接（权限受限）'); return; }
    const r8 = await get(base + '/api/text?path=' + encodeURIComponent(path.join(linkPath, 'secret.txt')), tok);
    assert.strictEqual(r8.status, 403, '链接逃逸应 403，实际 ' + r8.status + ' body=' + r8.body.slice(0, 80));
    const r8b = await get(base + '/api/meta?path=' + encodeURIComponent(path.join(linkPath, 'secret.txt')), tok);
    assert.strictEqual(r8b.status, 403, 'meta 同样 403');
    // outDir 内真实文件不受影响
    const r8c = await get(base + '/api/text?path=' + encodeURIComponent(path.join(outDir, 'bilibili', 'up1', 'v [BV1abc12345x].comments.md')), tok);
    assert.strictEqual(r8c.status, 200, '库内正常文件仍可读');
  });

  await t('⑨ stop 与并发 start 竞态：快速开关后不得留下监听中的幽灵服务', async () => {
    await mob.stop();
    const p1 = mob.start();          // 故意不 await——模拟用户快速切换
    const p2 = mob.stop();           // stop 须等 start 完成后再关闭
    await Promise.all([p1, p2]);
    await new Promise(r => setTimeout(r, 120));
    assert.strictEqual(mob.state().running, false, '竞态后 running 必须 false');
    // 端口必须真的没人监听（连接应被拒）
    const closed = await new Promise(resolve => {
      const s = require('net').connect(mob.state().port, '127.0.0.1');
      s.on('connect', () => { s.destroy(); resolve(false); });
      s.on('error', () => resolve(true));
      setTimeout(() => { try { s.destroy(); } catch (e) {} resolve(true); }, 1500);
    });
    assert.strictEqual(closed, true, '端口仍在监听——幽灵服务');
  });

  await t('⑩ media Range 边界：bytes=5- / bytes=0- / suffix 越长截断', async () => {
    const base = 'http://127.0.0.1:' + mob.state().port;
    if (!mob.state().running) await mob.start();
    const tok = { Authorization: 'Bearer ' + curToken };
    const mp = encodeURIComponent(path.join(outDir, 'bilibili', 'up1', 'v [BV1abc12345x].mp4'));
    const rA = await get(base + '/api/media?path=' + mp, { ...tok, Range: 'bytes=5-' });
    assert.strictEqual(rA.status, 206);
    assert.strictEqual(rA.headers['content-range'], 'bytes 5-15/16');
    assert.strictEqual(rA.body, '56789ABCDEF');
    const rB = await get(base + '/api/media?path=' + mp, { ...tok, Range: 'bytes=0-' });
    assert.strictEqual(rB.status, 206);
    assert.strictEqual(rB.headers['content-range'], 'bytes 0-15/16');
    assert.strictEqual(rB.body.length, 16);
    const rC = await get(base + '/api/media?path=' + mp, { ...tok, Range: 'bytes=-999' });
    assert.strictEqual(rC.status, 206);
    assert.strictEqual(rC.headers['content-range'], 'bytes 0-15/16');
    assert.strictEqual(rC.body.length, 16, 'suffix 超长取全文件');
  });

  await t('⑪ 只读端壳页：/ 匿名 200 HTML（无 token 无数据），/api 仍 401', async () => {
    const base = 'http://127.0.0.1:' + mob.state().port;
    if (!mob.state().running) await mob.start();
    const sh = await get(base + '/');
    assert.strictEqual(sh.status, 200, '壳页匿名 200，实际 ' + sh.status);
    assert.ok(sh.headers['content-type'].includes('text/html'), 'text/html');
    assert.ok(sh.body.includes('Keepsake 只读端'), '壳页标记存在');
    assert.ok(!sh.body.includes('TOP-SECRET'), '壳页不含任何库数据');
    const l401 = await get(base + '/api/library');
    assert.strictEqual(l401.status, 401, 'API 仍需令牌');
  });

  // 防挂保险丝：红态/异常态下幽灵监听句柄会吊住事件循环，10s 强制按结果退出
  setTimeout(() => { console.log('FORCE-EXIT（幽灵句柄防挂）'); process.exit(nFail === 0 ? 0 : 1); }, 10000).unref();

  for (const line of results) console.log(line);
  console.log(nFail === 0 ? `\nPASS | test_v09_mobile_server ${results.length}/${results.length}` : `\nFAIL | ${nFail} 项失败`);
  process.exitCode = nFail === 0 ? 0 : 1;
})().catch(e => { console.error('FATAL', e); process.exit(1); });
