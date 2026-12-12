// P3 第六批 A 阻断测试（v0.4.5 审查 1-14）：订阅计数/探针预算/yt-dlp/
// 空清单/浮条/抖音沙箱/文章主动内容/whisper 哈希/探活缓存/.bad 清理/
// 死源竞速/架构守卫/dlOnce 流式/CI 打包产物。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { execFileSync } = require('child_process');
let pass = 0, fail = 0;
const T = (name, fn) => { try { fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const aT = async (name, fn) => { try { await fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const src = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf-8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-p3v045a-'));

(async () => {
  const subs = require('../app/lib/subs');
  await aT('① checkSub enqueued 只计真入队（skip/pending/false 不算，通知不谎报）', async () => {
    const d = path.join(tmp, 'subs'); fs.mkdirSync(d, { recursive: true });
    subs.configure({ binDir: d, cookiePath: path.join(d, 'c.txt'), file: path.join(d, 'subs.json') });
    const a = subs.add('https://www.xiaohongshu.com/user/profile/abc123').sub;
    const real = subs.get(a.id);
    real.baselined = true; real.checked = 1; real.known = ['old'];
    subs.setXhsFetcher(async () => ({ items: [
      { id: 'n1', type: 'normal', text: '真入队', url: 'https://www.xiaohongshu.com/explore/n1' },
      { id: 'n2', type: 'text', text: '纯文字', url: 'https://www.xiaohongshu.com/explore/n2' },
      { id: 'n3', type: 'normal', text: '关键词跳过', url: 'https://www.xiaohongshu.com/explore/n3' },
      { id: 'n4', type: 'normal', text: '观察/重复', url: 'https://www.xiaohongshu.com/explore/n4' },
    ], mpName: '作者' }));
    const verdict = { n1: true, n2: 'skip', n3: 'skip', n4: false };
    const r = await subs.checkSub(real, (s, it) => verdict[it.id]);
    assert.strictEqual(r.fresh, 4);
    assert.strictEqual(r.enqueued, 1, '只有真入队计数');
    assert.strictEqual(r.newCount, 1);
    assert.strictEqual(real.lastNew, 1);
    const main = src('app/main.js');
    assert.ok(main.includes('Number(r.enqueued) > 0'), '通知按 enqueued');
    assert.ok(!main.includes('发现 ${r.fresh} 条新内容，已自动入库'), '旧谎报文案已删');
    assert.ok(main.includes("return 'pending'"), 'gdl 合并段 pending 不预计数');
  });
  T('② bili-probe 重试睡眠不越调用方预算', () => {
    const py = execFileSync('python3', ['-c', `
import importlib.util, json
spec = importlib.util.spec_from_file_location('bp', ${JSON.stringify(path.join(__dirname, '..', 'app/tools/bili_probe.py'))})
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
print(json.dumps([m.retry_sleep(0, 115), m.retry_sleep(1, 60), m.retry_sleep(2, 20), m.retry_sleep(0, 1000)]))
`], { encoding: 'utf-8' });
    assert.deepStrictEqual(JSON.parse(py), [45, 35, null, 45]);
    assert.ok(src('app/lib/subs.js').includes('timeoutMs - 5000'), '调用方下发预算');
  });
  T('③ yt-dlp 无 id 条目不拼 undefined', () => {
    const items = subs.normalizeYtDlpItems([
      { id: 'abc12345678', title: '有 id', url: 'https://www.youtube.com/watch?v=abc12345678' },
      { title: '无 id 有链接', url: 'https://www.youtube.com/watch?v=xyz98765432' },
      { title: '合集无 id', url: 'https://www.bilibili.com/video/BV1xx411c7mD' },
      { title: '全无' }, { id: 'undefined', title: '假 id' }, null,
    ]);
    assert.strictEqual(items.length, 3);
    assert.strictEqual(items[1].id, 'xyz98765432');
    assert.strictEqual(items[2].id, 'BV1xx411c7mD');
    assert.strictEqual(subs.itemUrl({ kind: 'youtube' }, { id: undefined }), null);
    assert.strictEqual(subs.itemUrl({ kind: 'bili-collection' }, {}), null);
    assert.ok(!JSON.stringify(items).includes('undefined'));
  });
  T('④ 快手/知乎空清单：有证据才建基线、无证据不自动暂停（契约）', () => {
    assert.ok(src('app/lib/kuaishou.js').includes('emptyConfirmed: true'));
    assert.ok(src('app/lib/zhihu.js').includes('emptyConfirmed: true'));
    const main = src('app/main.js');
    assert.ok(main.includes('e.ksParseEmpty || e.zhihuParseEmpty'), 'parseEmpty 短路');
    assert.ok(main.includes('emptyUnconfirmed: true'));
  });
  T('⑤ 浮条 host transform 拒 + !important + top layer（契约+纯函数）', () => {
    const embed = require('../app/lib/embed_browser');
    const base = { btnRect: { width: 120, height: 36 }, hostRect: { width: 200, height: 56 },
      btnOffsetWidth: 120, btnOffsetHeight: 36, opacities: ['1'], innerWidth: 1280 };
    assert.strictEqual(embed.isSaneBarGeometry({ ...base, ancestorStyles: [{ transform: 'translateX(10px)' }] }), false, 'host transform 拒');
    assert.strictEqual(embed.isSaneBarGeometry({ ...base, ancestorStyles: [{ transform: 'none' }] }), true);
    const pre = src('app/lib/embed_preload.js');
    assert.ok(pre.includes("' !important'") && pre.includes("setAttribute('popover', 'manual')") && pre.includes('showPopover'));
  });
  await aT('⑥ 抖音捕获窗 sandbox + dyhook 无 require 仍可验 tag', async () => {
    assert.ok(src('app/lib/douyincapture.js').includes('sandbox: true'));
    assert.ok(!src('app/lib/dyhook.js').includes("require('crypto')"));
    const dc = require('../app/lib/douyincapture');
    const nonce = 'sandbox-nonce';
    const window = { location: { href: 'https://www.douyin.com/video/123' } };
    window.fetch = async url => ({ url: String(url), clone: () => ({ text: async () => '{"aweme_detail":{"aweme_id":"123"}}' }) });
    class FakeXHR { open() {} send() {} addEventListener() {} }
    const ctx = vm.createContext({ window, XMLHttpRequest: FakeXHR, URL, console, TextEncoder,
      process: { argv: ['electron', '--ks-dy-nonce=' + nonce] } });   // 无 require：沙箱环境
    vm.runInContext(src('app/lib/dyhook.js'), ctx);
    await window.fetch('https://www.douyin.com/aweme/v1/web/aweme/detail/?aweme_id=123');
    await new Promise(r => setTimeout(r, 20));
    assert.strictEqual(window.__ksDyHook.items.length, 1);
    assert.strictEqual(dc.verifyHookItem(window.__ksDyHook.items[0], nonce), true);
  });
  T('⑦ 文章主动内容清洗 + CSP + 原子写（契约）', () => {
    const art = require('../app/lib/article');
    const js = art._pageScripts.buildExtractJs(null, 'https://example.com/a');
    for (const k of ['form,base,link,meta,style', "'ping','formaction','action'", 'animateTransform'])
      assert.ok(js.includes(k), '清洗含 ' + k);
    const html = art._pageHtml('t', 'a', '', 'https://example.com/a', '<p>x</p>');
    assert.ok(html.includes("script-src 'none'") && html.includes("form-action 'none'") && html.includes("base-uri 'none'"));
    assert.ok(src('app/lib/article.js').includes("atomicWrite(path.join(dir, 'index.html')"), '正文原子写');
  });
  await aT('⑧ whisper 五模型官方哈希齐全 + 文件校验', async () => {
    const asr = require('../app/lib/asr');
    assert.strictEqual(asr.MODELS.length, 5);
    for (const m of asr.MODELS) assert.ok(/^[0-9a-f]{64}$/.test(m.sha256), m.id + ' 有哈希');
    assert.strictEqual(new Set(asr.MODELS.map(m => m.sha256)).size, 5, '哈希不重复');
    const f = path.join(tmp, 'model.bin'); fs.writeFileSync(f, 'not a model');
    assert.strictEqual(await asr.verifyModelFile('tiny', f), false, '坏模型验不过');
    assert.ok(src('app/lib/asr.js').includes('模型 SHA-256 校验失败'), '下载哈希闸');
  });
  await aT('⑨ 探活缓存：同指纹只探一次、文件变化重探', async () => {
    const boot = require('../app/lib/engines_boot');
    const d = path.join(tmp, 'eng'); fs.mkdirSync(d, { recursive: true });
    const exe = path.join(d, 'yt-dlp');
    fs.writeFileSync(exe, Buffer.alloc(600 * 1024, 'x')); fs.chmodSync(exe, 0o755);
    let probes = 0;
    const opts = { probeCache: new Map(), probeImpl: async () => { probes++; return true; } };
    assert.strictEqual(await boot._engineMissing(d, 'yt-dlp', 'linux', opts), false);
    assert.strictEqual(await boot._engineMissing(d, 'yt-dlp', 'linux', opts), false);
    assert.strictEqual(probes, 1, 'heal/need/复检共享一次探测');
    fs.appendFileSync(exe, 'y');
    assert.strictEqual(await boot._engineMissing(d, 'yt-dlp', 'linux', opts), false);
    assert.strictEqual(probes, 2, '指纹变化重探');
  });
  T('⑩ .bad/.bak 清理只留最近份数且范围受限', () => {
    const jf = require('../app/lib/jsonfile');
    const d = path.join(tmp, 'prune'); fs.mkdirSync(d, { recursive: true });
    const file = path.join(d, 'settings.json'); fs.writeFileSync(file, '{}');
    for (let i = 0; i < 6; i++) {
      const f = file + '.bad-' + (1000 + i); fs.writeFileSync(f, 'x');
      const t = new Date(Date.now() - (6 - i) * 1000); fs.utimesSync(f, t, t);
    }
    fs.writeFileSync(file + '.bak', '{}');
    assert.strictEqual(jf.pruneQuarantine(file), 3);
    assert.strictEqual(fs.readdirSync(d).filter(f => f.includes('.bad-')).length, 3);
    assert.ok(fs.existsSync(file + '.bak'), '.bak 恢复锚不动');
    const boot = require('../app/lib/engines_boot');
    for (let i = 0; i < 3; i++) fs.writeFileSync(path.join(d, 'yt-dlp.bad-' + (2000 + i)), 'x');
    assert.strictEqual(boot._pruneBadCopies(d), 2);
    assert.strictEqual(fs.readdirSync(d).filter(f => f.startsWith('yt-dlp.bad-')).length, 1);
  });
  await aT('⑪ 清单候选竞速：直连挂死镜像快速胜出', async () => {
    const boot = require('../app/lib/engines_boot');
    const t0 = Date.now();
    const v = await boot._raceCandidates(['direct', 'mirror'], cand => cand === 'direct'
      ? new Promise(r => setTimeout(() => r('direct'), 500))
      : Promise.resolve('mirror'), 20);
    assert.strictEqual(v, 'mirror');
    assert.ok(Date.now() - t0 < 300, '不等直连挂满');
    const v2 = await boot._raceCandidates(['bad', 'good'], cand => cand === 'bad'
      ? Promise.reject(new Error('pin fail')) : Promise.resolve('good'), 20);
    assert.strictEqual(v2, 'good', '校验失败候选不赢竞速');
  });
  T('⑫ Mac gallery-dl 旧 manifest 仅 x64（契约）', () => {
    assert.ok(src('app/lib/engines_boot.js').includes("ARCH_KEY === 'x64' && m && m.sha256"));
  });
  await aT('⑬ dlOnce 流式落盘 + 增量哈希 + 停滞超时', async () => {
    const boot = require('../app/lib/engines_boot');
    const crypto = require('crypto');
    const payload = Buffer.alloc(300 * 1024, 'z');
    const sha = crypto.createHash('sha256').update(payload).digest('hex');
    const dest = path.join(tmp, 'dl.bin');
    const fetchImpl = async () => ({ ok: true, headers: { get: () => String(payload.length) },
      body: (async function* () { yield payload.subarray(0, 100000); yield payload.subarray(100000); })() });
    await boot._dlOnce('https://example.com/x', dest, null, { fetchImpl, expectSha: sha });
    assert.ok(fs.readFileSync(dest).equals(payload));
    assert.ok(!fs.existsSync(dest + '.part'));
    // 停滞：首块后永不来数据，stallTimeoutMs 到期中止且不留 .part
    const dest2 = path.join(tmp, 'dl2.bin');
    const hangFetch = async (u, o) => ({ ok: true, headers: { get: () => '999999' },
      body: (async function* () {
        yield Buffer.alloc(1024, 'a');
        await new Promise((_, rej) => o.signal.addEventListener('abort', () => rej(new Error('abort'))));
      })() });
    await assert.rejects(boot._dlOnce('https://example.com/y', dest2, null,
      { fetchImpl: hangFetch, stallTimeoutMs: 50, minBytes: 1 }), /超时/);
    assert.ok(!fs.existsSync(dest2 + '.part'));
    // P3 夜审计引擎③后 fetchCandidate 在 4MB 上限内拼接小文本 body 合法；
    // dlOnce（百 MB 引擎包）段内仍须流式落盘、不得整包入内存
    const bootSrc = src('app/lib/engines_boot.js');
    const dlOnceSeg = bootSrc.slice(bootSrc.indexOf('async function dlOnce'), bootSrc.indexOf('// 多源下载'));
    assert.ok(dlOnceSeg.length > 100 && !dlOnceSeg.includes('Buffer.concat(chunks)'), 'dlOnce 整包入内存已删');
  });
  T('⑭ CI 打包产物验证接线（契约）', () => {
    assert.ok(src('.github/workflows/test.yml').includes('electron-builder --win --dir'));
    assert.ok(src('app/tools/e2e/smoke.js').includes('KEEPSAKE_E2E_EXE'));
    const rel = src('.github/workflows/release.yml');
    assert.ok(rel.includes('Packaged E2E smoke (win-unpacked)') && rel.includes('Verify dmg contents'));
  });

  console.log('----');
  console.log(`p3-v045-batch6a: ${pass} PASS / ${fail} FAIL`);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(2); });
