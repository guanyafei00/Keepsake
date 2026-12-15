#!/usr/bin/env node
// 2026-12-15 转写模型下载补齐回归：三通道（首启/引擎更新/软件更新）
// 之外的最后一处下载漏网——downloadModel 自动切源（hf-mirror ⇄ 官方）
// + 吃代理（configure/setFetchImpl 注入 session_fetch，与引擎通道同
// 注入点）+ 走代理跳本地 DNS 判定（fake-ip 不误杀）、直连保留 SSRF
// 每跳校验+钉 IP。全部假 transport/fetch，离线确定性。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const assert = require('assert');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const ROOT = path.join(__dirname, '..');
const asr = require(path.join(ROOT, 'app/lib/asr'));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-asrdl-'));
let pass = 0, fail = 0, seq = 0;
async function T(name, fn) {
  try { await fn(); pass++; console.log('PASS | ' + name); }
  catch (e) { fail++; console.log('FAIL | ' + name + ' - ' + (e && e.stack || e)); }
}
const sleep = ms => new Promise(r => setTimeout(r, ms));
const sha = b => crypto.createHash('sha256').update(b).digest('hex');
const payload = Buffer.alloc(64 * 1024);
for (let i = 0; i < payload.length; i++) payload[i] = (i * 31 + 7) % 251;
const wrongBytes = Buffer.alloc(payload.length, 0x5a);
// 模型目录的官方 sha 无法用假字节命中：临时把 tiny 的锚换成假载荷的
// sha（只在本进程），测完恢复——验的是「哈希锚判定+切源」逻辑本身。
const tiny = asr.MODELS.find(m => m.id === 'tiny');
const origSha = tiny.sha256, origSize = tiny.sizeMB;
tiny.sha256 = sha(payload); tiny.sizeMB = 1;

function setup() {
  const modelsDir = path.join(tmp, 'models-' + (++seq));
  fs.mkdirSync(modelsDir, { recursive: true });
  asr.configure({ binDir: tmp, modelsDir, enginesDir: tmp });
  asr.setMirror('mirror');
  asr.setFetchImpl(null);
  return modelsDir;
}
const partOf = dir => path.join(dir, 'ggml-tiny.bin.part');
const fileOf = dir => path.join(dir, 'ggml-tiny.bin');

// https.get 形态假 transport：handler(url) 返回
// {status,headers,chunks} | {error} | {hang:true} | {hangAfterChunk:true}
function fakeTransport(handler) {
  const calls = [];
  const transport = (url, opts, cb) => {
    calls.push(String(url));
    const req = new EventEmitter();
    let timer = null;
    req.setTimeout = (ms, fn) => { timer = setTimeout(fn, ms); };
    req.destroy = e => {
      if (timer) clearTimeout(timer);
      if (e) process.nextTick(() => req.emit('error', e));
    };
    const r = handler(String(url));
    if (r.error) { process.nextTick(() => req.emit('error', r.error)); return req; }
    if (r.hang) return req;   // 永不响应：靠 req.setTimeout 超时掐断
    process.nextTick(() => {
      let res;
      if (r.hangAfterChunk) {
        let sent = false;
        res = new Readable({ read() { if (!sent) { sent = true; this.push(payload.subarray(0, 1024)); } } });
        req.destroy = () => { res.destroy(); };
      } else {
        res = Readable.from(r.chunks || []);
      }
      res.statusCode = r.status || 200;
      res.headers = r.headers || {};
      cb(res);
    });
    return req;
  };
  transport.calls = calls;
  return transport;
}
const ok200 = () => ({ status: 200, headers: { 'content-length': String(payload.length) }, chunks: [payload] });

// fetch 形态假实现（session_fetch 返回的 Response 形态子集）
function fakeFetch(handler) {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url: String(url), init });
    const r = handler(String(url), init);
    if (r.error) throw r.error;
    const headers = r.headers || {};
    return {
      status: r.status || 200,
      headers: { get: k => (headers[String(k).toLowerCase()] != null ? headers[String(k).toLowerCase()] : null) },
      body: r.body !== undefined ? r.body : {
        cancel: async () => {},
        [Symbol.asyncIterator]: async function* () { for (const c of (r.chunks || [])) yield c; },
      },
    };
  };
  fetchImpl.calls = calls;
  return fetchImpl;
}
const fetchOk = () => ({ status: 200, headers: { 'content-length': String(payload.length) }, chunks: [payload] });

(async () => {
  await T('首源连接错误自动切次源成功（hf-mirror→官方），文件完整无 .part', async () => {
    const dir = setup();
    const transport = fakeTransport(url => url.includes('hf-mirror')
      ? { error: new Error('connect ECONNREFUSED') } : ok200());
    const p = await asr.downloadModel('tiny', null, { transport });
    assert.strictEqual(p, fileOf(dir));
    assert.ok(fs.readFileSync(p).equals(payload));
    assert.ok(!fs.existsSync(partOf(dir)));
    assert.strictEqual(transport.calls.length, 2);
    assert.ok(transport.calls[0].includes('hf-mirror.com'));
    assert.ok(transport.calls[1].includes('huggingface.co'));
  });

  await T('首选源尊重 setMirror(hf)，HTTP 503 自动切回国内镜像', async () => {
    const dir = setup();
    asr.setMirror('hf');
    const transport = fakeTransport(url => url.includes('huggingface.co')
      ? { status: 503, chunks: [Buffer.from('busy')] } : ok200());
    await asr.downloadModel('tiny', null, { transport });
    assert.ok(fs.readFileSync(fileOf(dir)).equals(payload));
    assert.ok(transport.calls[0].includes('huggingface.co'));
    assert.ok(transport.calls[1].includes('hf-mirror.com'));
    assert.strictEqual(asr.getMirror(), 'hf', '自动切换不改写用户首选');
  });

  await T('两源都失败才报错，错误说清两源都试过', async () => {
    const dir = setup();
    const transport = fakeTransport(url => url.includes('hf-mirror')
      ? { status: 500, chunks: [] } : { error: new Error('socket hang up') });
    await assert.rejects(asr.downloadModel('tiny', null, { transport }), e => {
      assert.ok(/已自动尝试两个下载源/.test(e.message), e.message);
      assert.ok(/hf-mirror/.test(e.message) && /HTTP 500/.test(e.message), e.message);
      assert.ok(/HuggingFace/.test(e.message) && /socket hang up/.test(e.message), e.message);
      return true;
    });
    assert.strictEqual(transport.calls.length, 2);
    assert.ok(!fs.existsSync(fileOf(dir)) && !fs.existsSync(partOf(dir)));
  });

  await T('取消不触发切换：已取消结算、只发一源、.part 清理', async () => {
    const dir = setup();
    const transport = fakeTransport(() => ({ hangAfterChunk: true, headers: { 'content-length': String(payload.length) } }));
    const dl = asr.downloadModel('tiny', null, { transport });
    const assertion = assert.rejects(dl, e => e.message === '已取消');
    await sleep(50);
    assert.strictEqual(await asr.cancelDownload('tiny'), true);
    await assertion;
    await sleep(50);
    assert.strictEqual(transport.calls.length, 1, '取消后不得切源再发请求');
    assert.ok(!fs.existsSync(partOf(dir)) && !fs.existsSync(fileOf(dir)));
  });

  await T('SHA-256 校验失败切源（镜像投毒/坏字节不装），次源好字节成功', async () => {
    const dir = setup();
    const transport = fakeTransport(url => url.includes('hf-mirror')
      ? { status: 200, headers: { 'content-length': String(wrongBytes.length) }, chunks: [wrongBytes] } : ok200());
    await asr.downloadModel('tiny', null, { transport });
    assert.ok(fs.readFileSync(fileOf(dir)).equals(payload));
    assert.strictEqual(transport.calls.length, 2);
  });

  await T('下载不完整切源', async () => {
    const dir = setup();
    const transport = fakeTransport(url => url.includes('hf-mirror')
      ? { status: 200, headers: { 'content-length': String(payload.length * 2) }, chunks: [payload] } : ok200());
    await asr.downloadModel('tiny', null, { transport });
    assert.ok(fs.readFileSync(fileOf(dir)).equals(payload));
    assert.strictEqual(transport.calls.length, 2);
  });

  await T('大小超限切源重试一次；两源都超限停并清 .part', async () => {
    let dir = setup();
    let transport = fakeTransport(url => url.includes('hf-mirror')
      ? { status: 200, headers: { 'content-length': '999999999' }, chunks: [payload] } : ok200());
    await asr.downloadModel('tiny', null, { transport, maxBytes: 128 * 1024 });
    assert.ok(fs.readFileSync(fileOf(dir)).equals(payload));
    assert.strictEqual(transport.calls.length, 2);

    dir = setup();
    transport = fakeTransport(() => ({ status: 200, headers: {}, chunks: [Buffer.alloc(4096, 1), Buffer.alloc(4096, 2)] }));
    await assert.rejects(asr.downloadModel('tiny', null, { transport, maxBytes: 1024 }), e => {
      assert.ok(/大小上限/.test(e.message) && /已自动尝试两个下载源/.test(e.message), e.message);
      return true;
    });
    assert.strictEqual(transport.calls.length, 2, '两源都超限只试两源，不无限重试');
    await sleep(50);
    assert.ok(!fs.existsSync(partOf(dir)));
  });

  await T('超时切源（首源永不响应）', async () => {
    const dir = setup();
    const transport = fakeTransport(url => url.includes('hf-mirror') ? { hang: true } : ok200());
    await asr.downloadModel('tiny', null, { transport, timeoutMs: 30 });
    assert.ok(fs.readFileSync(fileOf(dir)).equals(payload));
    assert.strictEqual(transport.calls.length, 2);
  });

  await T('SSRF 闸拒绝不切源：重定向到内网只发一次请求', async () => {
    setup();
    const transport = fakeTransport(() => ({ status: 302, headers: { location: 'https://127.0.0.1/model.bin' }, chunks: [] }));
    await assert.rejects(asr.downloadModel('tiny', null, { transport }), /内网|拒绝/);
    assert.strictEqual(transport.calls.length, 1);
  });

  await T('直连保留 DNS 判定：解析到 fake-ip 198.18/15 被拒且不发请求', async () => {
    setup();
    const transport = fakeTransport(() => ok200());
    const lookupImpl = async () => [{ address: '198.18.1.1', family: 4 }];
    await assert.rejects(asr.downloadModel('tiny', null, { transport, lookupImpl }), /内网|拒绝/);
    assert.strictEqual(transport.calls.length, 0);
  });

  await T('注入 fetch（代理）路径：首源 500 切次源成功，走代理跳本地 DNS 判定', async () => {
    const dir = setup();
    let dnsCalls = 0;
    const lookupImpl = async () => { dnsCalls++; return [{ address: '198.18.1.1', family: 4 }]; };
    const fetchImpl = fakeFetch(url => url.includes('hf-mirror') ? { status: 500 } : fetchOk());
    asr.configure({ binDir: tmp, modelsDir: dir, enginesDir: tmp, fetchImpl });   // configure 注入 transport
    await asr.downloadModel('tiny', null, { lookupImpl });
    assert.ok(fs.readFileSync(fileOf(dir)).equals(payload));
    assert.strictEqual(fetchImpl.calls.length, 2);
    assert.strictEqual(dnsCalls, 0, '走代理时不得做本地 DNS 判定（fake-ip 误杀根源）');
    assert.ok(fetchImpl.calls[0].init.signal, '取消/超时靠 AbortSignal 掐连接');
    asr.setFetchImpl(null);
  });

  await T('configure 不传 fetchImpl 不重置已注入的代理 fetch（main 注入顺序）', async () => {
    const dir = setup();
    const fetchImpl = fakeFetch(() => fetchOk());
    asr.setFetchImpl(fetchImpl);
    asr.configure({ binDir: tmp, modelsDir: dir, enginesDir: tmp });   // 无 fetchImpl 键
    await asr.downloadModel('tiny', null, {});
    assert.strictEqual(fetchImpl.calls.length, 1);
    assert.ok(fs.readFileSync(fileOf(dir)).equals(payload));
    asr.setFetchImpl(null);
  });

  await T('注入 fetch 路径重定向到内网被字面量闸拒、不切源', async () => {
    setup();
    const fetchImpl = fakeFetch(() => ({ status: 302, headers: { location: 'https://127.0.0.1/model.bin' } }));
    await assert.rejects(asr.downloadModel('tiny', null, { fetchImpl }), /内网|拒绝/);
    assert.strictEqual(fetchImpl.calls.length, 1);
  });

  await T('注入 fetch 路径取消不切换（abort 掐正文）', async () => {
    const dir = setup();
    const fetchImpl = fakeFetch((url, init) => ({
      status: 200,
      headers: { 'content-length': String(payload.length) },
      body: {
        cancel: async () => {},
        [Symbol.asyncIterator]: async function* () {
          yield payload.subarray(0, 1024);
          await new Promise((_, rej) => init.signal.addEventListener('abort',
            () => rej(new Error('The operation was aborted')), { once: true }));
        },
      },
    }));
    const dl = asr.downloadModel('tiny', null, { fetchImpl });
    const assertion = assert.rejects(dl, e => e.message === '已取消');
    await sleep(50);
    assert.strictEqual(await asr.cancelDownload('tiny'), true);
    await assertion;
    await sleep(50);
    assert.strictEqual(fetchImpl.calls.length, 1, '取消后不得切源再发请求');
    assert.ok(!fs.existsSync(partOf(dir)) && !fs.existsSync(fileOf(dir)));
  });

  await T('注入 fetch 路径写盘背压 pause/resume（1.5GB 不整包缓冲内存）', async () => {
    const dir = setup();
    let pauses = 0, resumes = 0;
    const fetchImpl = fakeFetch(() => ({
      status: 200,
      headers: { 'content-length': String(payload.length) },
      body: {
        cancel: async () => {},
        pause: () => { pauses++; },
        resume: () => { resumes++; },
        [Symbol.asyncIterator]: async function* () { yield payload; },
      },
    }));
    await asr.downloadModel('tiny', null, { fetchImpl });
    assert.ok(fs.readFileSync(fileOf(dir)).equals(payload));
    assert.ok(pauses >= 1 && resumes >= 1, `pause=${pauses} resume=${resumes}`);
  });

  await T('main.js 接线：asr 与 enginesBoot/autoupdate 同一 session fetch 注入点', async () => {
    const main = fs.readFileSync(path.join(ROOT, 'app/main.js'), 'utf8');
    assert.ok(main.includes('asr.setFetchImpl(fetchImpl)'), 'applyEngineDownloadProxy 须注入 asr');
    assert.ok(main.includes('enginesBoot.setFetchImpl(fetchImpl)'));
    assert.ok(main.includes('autoupdate.setFetchImpl(fetchImpl)'));
  });

  tiny.sha256 = origSha; tiny.sizeMB = origSize;
  console.log(`----\nasr-model-dl: ${pass}/${pass + fail} 通过`);
  process.exit(fail ? 1 : 0);
})();
