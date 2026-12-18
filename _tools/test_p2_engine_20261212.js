// P2 引擎可用性组阻断测试（2026-12-12 v0.4.4 审查第四批）：
// ① 首启自家清单镜像回退 + 上游 SUMS 直连锚定（P1③ 修订） ② autoupdate 全阶段超时 ③ Win whisper DLL 全集自愈
// ④ 引擎更新防降级（显式强制除外并显形）
'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { EventEmitter } = require('events');
const { Readable } = require('stream');
const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); console.log('  PASS', name); pass++; }
  catch (e) { console.log('  FAIL', name, '::', e.message); fail++; }
}
const HM = require('./hermetic');
const read = p => require('./hermetic').readSrc(p);
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
const H = 'a'.repeat(64);
// P1② pin 注入：mock 清单按新信任模型带 pin 摘要（生产走随包 pin 文件）
const mp = require(path.join(APP, 'lib/manifest_pin'));
const pinsFor = (name, j) => ({ releaseTag: 'v0.4.5', manifests: { [name]: mp.manifestDigest(name, j) } });

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-p2engine-'));
  const boot = require(path.join(APP, 'lib/engines_boot'));
  const au = require(path.join(APP, 'lib/autoupdate'));
  try {
    // ---------- ① 清单/哈希镜像回退 ----------
    await ok('① mirrorCandidates：github 展开镜像、codeberg 只直连（gh镜像必403）、Pages 走 jsdelivr、其他直连', () => {
      const gh = boot._mirrorCandidates('https://github.com/guanyafei00/Keepsake/releases/latest/download/whisper-win.json');
      assert.strictEqual(gh[0], 'https://github.com/guanyafei00/Keepsake/releases/latest/download/whisper-win.json', '直连第一');
      assert.ok(gh.length >= 3 && gh.slice(1).every(u => u.endsWith(gh[0])), '镜像为前缀转发');
      const cb = boot._mirrorCandidates('https://codeberg.org/mikf/gallery-dl/releases/download/v1/SHA256SUMS');
      assert.deepStrictEqual(cb, ['https://codeberg.org/mikf/gallery-dl/releases/download/v1/SHA256SUMS']);
      const pg = boot._mirrorCandidates('https://guanyafei00.github.io/fetchie-rules/engine-stable.json');
      assert.ok(pg.includes('https://guanyafei00.github.io/fetchie-rules/engine-stable.json'), 'Pages 直连在候选');
      for (const h of ['cdn.jsdelivr.net','fastly.jsdelivr.net','gcore.jsdelivr.net','testingcf.jsdelivr.net'])
        assert.ok(pg.includes('https://'+h+'/gh/guanyafei00/fetchie-rules@main/engine-stable.json'), 'jsdelivr 多域名 '+h);
      assert.deepStrictEqual(boot._mirrorCandidates('https://www.gyan.dev/x.zip'), ['https://www.gyan.dev/x.zip']);
    });
    await ok('① fetchManifestJson：直连 403 → 镜像清单成功；直连挂死超时换镜像', async () => {
      const url = 'https://github.com/guanyafei00/Keepsake/releases/latest/download/whisper-win.json';
      const seen = [];
      const mockManifest = { version: '1.2.3', asset: 'whisper-cli.exe', sha256: H, files: [{ asset: 'whisper-cli.exe', sha256: H, size: 1 }] };
      const fetchImpl = async u => {
        seen.push(u);
        if (u === url) return { ok: false, status: 403 };
        return { ok: true, json: async () => mockManifest };
      };
      const j = await boot.fetchManifestJson(url, fetchImpl, { pins: pinsFor('whisper-win.json', mockManifest) });
      assert.strictEqual(j.version, '1.2.3');
      assert.strictEqual(seen[0], url, '先直连');
      assert.ok(seen.length >= 2, '直连失败后试镜像');
      // 直连挂死：靠 AbortController 超时切镜像，不堵死整链
      const hangManifest = { version: '9.9.9', asset: 'whisper-cli.exe', sha256: H, files: [{ asset: 'whisper-cli.exe', sha256: H, size: 1 }] };
      const hangFetch = (u, opts) => u === url
        ? new Promise((_, rej) => opts.signal.addEventListener('abort', () => rej(new Error('AbortError'))))
        : Promise.resolve({ ok: true, json: async () => hangManifest });
      const t0 = Date.now();
      const j2 = await boot.fetchManifestJson(url, hangFetch, { timeoutMs: 30, pins: pinsFor('whisper-win.json', hangManifest) });
      assert.strictEqual(j2.version, '9.9.9');
      assert.ok(Date.now() - t0 < 2000, '挂死候选须超时切源');
      // 全源失败如实抛错（fail-closed 不变）
      await assert.rejects(boot.fetchManifestJson(url, async () => ({ ok: false, status: 500 })), /直连\+镜像均不通/);
    });
    await ok('① fetchStableEntry：Pages 不通 → jsdelivr 镜像条目（仍过 allowlist/枚举闸）', async () => {
      const entry = { version: '1.0', sha256: H,
        url: 'https://github.com/guanyafei00/Keepsake/releases/download/v1/gallery-dl-macos-arm64' };
      const fetchImpl = async u => String(u).includes('jsdelivr')
        ? { ok: true, json: async () => ({ entries: { 'gallery-dl-macos-arm64': entry } }) }
        : { ok: false, status: 503 };
      const c = await boot.fetchStableEntry('gallery-dl-macos-arm64', fetchImpl, { pins: pinsFor('engine-stable.json', { entries: { 'gallery-dl-macos-arm64': entry } }) });
      assert.strictEqual(c.sha256, H);
      assert.strictEqual(c.asset, 'gallery-dl-macos-arm64');
    });
    await ok('① gdlTag/gdlExpected：上游元数据/SUMS 只许直连（P1③ 镜像不采信）；哈希格式闸', async () => {
      // 直连成功照常解析
      const tag = await boot._gdlTag(async u => {
        assert.ok(String(u).startsWith('https://codeberg.org/'), 'gdlTag 只打直连: ' + u);
        return { ok: true, json: async () => [{ tag_name: 'v9.9.9', assets: [{ name: 'gallery-dl.exe' }] }] };
      });
      assert.strictEqual(tag, 'v9.9.9');
      const expect = 'b'.repeat(64);
      const got = await boot._gdlExpected('9.9.9-test', async u => {
        assert.ok(String(u).startsWith('https://codeberg.org/'), 'SUMS 只打直连: ' + u);
        return { ok: true, text: async () => expect + '  gallery-dl.exe\n' };
      });
      assert.strictEqual(got, expect);
      // 直连不通：镜像即使能给 SUMS 也不采信（自洽投毒面），如实抛错走 pin 回落/fail-closed
      const seen = [];
      await assert.rejects(boot._gdlExpected('9.9.8-test', async u => {
        seen.push(u);
        return String(u).startsWith('https://codeberg.org/')
          ? { ok: false, status: 502 }
          : { ok: true, text: async () => expect + '  gallery-dl.exe\n' };
      }), /HTTP 502/);
      assert.ok(seen.every(u => String(u).startsWith('https://codeberg.org/')), '不得请求镜像 SUMS: ' + seen.join(','));
      await assert.rejects(boot._fetchTextDirect('https://github.com/yt-dlp/yt-dlp/releases/download/v1/SHA2-256SUMS',
        async u => String(u).startsWith('https://github.com/') ? { ok: false, status: 403 } : { ok: true, text: async () => 'sums' }),
        /HTTP 403/, 'yt-dlp SUMS 直连失败不回退镜像');
    });
    await ok('① autoupdate SUMS 直连 / 自家清单镜像回退（源契约，P1③）', () => {
      const src = read('app/lib/autoupdate.js');
      assert.ok(/opts\.getTextImpl \|\| getTextDirect/.test(src), 'SUMS 默认 getTextDirect 直连官方');
      assert.ok(!src.includes('getTextMirrored'), '镜像 SUMS 拉取已删除');
      assert.ok(/deps\.getJson \|\| getJsonMirrored/.test(src), 'mac 自家清单（pin 锚）默认镜像回退');
      // 2026-12-15 三通道统一：jsdelivr 镜像形态收进 download_source 注册表，
      // autoupdate 经 pagesCandidates 取候选（直连+CDN，mode 生效）
      assert.ok(src.includes('downloadSource.pagesCandidates(DEV_META_URL)'), 'dev 清单走统一镜像候选');
      const dsSrc = read('app/lib/download_source.js');
      assert.ok(dsSrc.includes('JSDELIVR_HOSTS') && dsSrc.includes('cdn.jsdelivr.net'), '注册表含 jsdelivr 多域名 CDN 镜像');
      const bootSrc = read('app/lib/engines_boot.js');
      assert.ok(bootSrc.includes('SUMS 只许直连'), 'boot SUMS 直连锚定');
      assert.ok(!bootSrc.includes('fetchTextMirrored'), 'boot 镜像 SUMS 拉取已删除');
    });

    // ---------- ② 全阶段超时 ----------
    const fakeReq = () => { const r = new EventEmitter(); r.destroy = () => {}; r.setTimeout = () => {}; return r; };
    await ok('② download 响应头挂死：超时 reject 不锁死（旧实现永不 settle）', async () => {
      const dest = path.join(tmp, 'dl-hang.bin');
      const t0 = Date.now();
      await assert.rejects(
        au.downloadPublic('https://example.com/engine.bin', dest, null,
          { transport: () => fakeReq(), headerTimeoutMs: 30, stallTimeoutMs: 5000, totalTimeoutMs: 5000 }),
        /响应头超时/);
      assert.ok(Date.now() - t0 < 2000);
      assert.ok(!fs.existsSync(dest) && !fs.existsSync(dest + '.part'), '无残骸');
    });
    await ok('② download 正文停滞：超时 reject 并清 .part；正常下载不受影响', async () => {
      const dest = path.join(tmp, 'dl-stall.bin');
      const stallTransport = (u, opts, cb) => {
        let sent = false;
        const res = new Readable({ read() { if (!sent) { sent = true; this.push(Buffer.alloc(100)); } } });
        res.statusCode = 200; res.headers = {};
        process.nextTick(() => cb(res));
        return fakeReq();
      };
      await assert.rejects(
        au.downloadPublic('https://example.com/engine.bin', dest, null,
          { transport: stallTransport, headerTimeoutMs: 5000, stallTimeoutMs: 30, totalTimeoutMs: 5000 }),
        /停滞/);
      assert.ok(!fs.existsSync(dest + '.part'), '停滞残骸已清');
      const okTransport = (u, opts, cb) => {
        const res = Readable.from([Buffer.alloc(2048, 'x')]);
        res.statusCode = 200; res.headers = { 'content-length': '2048' };
        process.nextTick(() => cb(res));
        return fakeReq();
      };
      const dest2 = path.join(tmp, 'dl-ok.bin');
      await au.downloadPublic('https://example.com/engine.bin', dest2, null, { transport: okTransport });
      assert.strictEqual(fs.statSync(dest2).size, 2048);
    });
    await ok('② getJson/getText 正文/响应头挂死：绝对期限 reject', async () => {
      const bodyHang = (u, opts, cb) => {
        const res = new EventEmitter();
        res.statusCode = 200; res.headers = {}; res.resume = () => {};
        process.nextTick(() => cb(res));
        return fakeReq();
      };
      await assert.rejects(au.getJsonPublic('https://example.com/a.json', { transport: bodyHang, timeoutMs: 30 }), /timeout/);
      await assert.rejects(au.getTextPublic('https://example.com/a.txt', 0, { transport: () => fakeReq(), timeoutMs: 30 }), /timeout/);
    });

    // ---------- ③ Win whisper DLL 全集自愈 ----------
    const mkWhisper = dir => {
      fs.mkdirSync(path.join(dir, 'whisper'), { recursive: true });
      const exe = path.join(dir, 'whisper', 'whisper-cli.exe');
      fs.writeFileSync(exe, HM.execFixture(0, 300 * 1024));   // hermetic：win32 用 node 可跑的 JS fixture
      if (!HM.isWin()) fs.chmodSync(exe, 0o755);
      for (const f of boot.WIN_WHISPER_FILES.slice(1))
        fs.writeFileSync(path.join(dir, 'whisper', f), Buffer.alloc(4096, f.length));
      boot._writeWhisperBaseline(dir, 'test', boot._whisperDiskFiles(dir));
    };
    await ok('③ DLL 全集校验：齐全+基线好；缺 DLL/混版/无基线判缺失（整套重下）', async () => {
      const dir = path.join(tmp, 'whisper-eng'); mkWhisper(dir);
      assert.strictEqual(await boot._engineMissing(dir, 'whisper', 'win32', HM.probeOpts(boot)), false, '全集+基线+探测过=好版');
      fs.unlinkSync(path.join(dir, 'whisper', 'ggml-cpu-haswell.dll'));
      assert.strictEqual(await boot._engineMissing(dir, 'whisper', 'win32', HM.probeOpts(boot)), true, '缺一个 CPU 变体 DLL 也判缺失（--help 探测看不见）');
      fs.writeFileSync(path.join(dir, 'whisper', 'ggml-cpu-haswell.dll'), Buffer.alloc(4096, 0x5a));
      assert.strictEqual(await boot._engineMissing(dir, 'whisper', 'win32', HM.probeOpts(boot)), true, '同尺寸混版 DLL 哈希不符判缺失');
      // 恢复原内容后删基线：存量无基线无法证明同版，判缺失重下一次建基线
      fs.writeFileSync(path.join(dir, 'whisper', 'ggml-cpu-haswell.dll'),
        Buffer.alloc(4096, 'ggml-cpu-haswell.dll'.length));
      assert.strictEqual(await boot._engineMissing(dir, 'whisper', 'win32', HM.probeOpts(boot)), false, '恢复原 DLL 后好版');
      fs.unlinkSync(path.join(dir, 'whisper', boot.WHISPER_BASELINE));
      assert.strictEqual(await boot._engineMissing(dir, 'whisper', 'win32', HM.probeOpts(boot)), true, '无基线判缺失');
      assert.strictEqual(await boot._engineMissing(dir, 'whisper', 'win32', Object.assign({ requireBaseline: false }, HM.probeOpts(boot))), false,
        '随包备用目录查法不要求基线（heal 回退不放弃）');
    });
    await ok('③ 杀软拦截防重下：账本哈希一致+探测失败=已装；哈希不符/无账本仍判缺失', async () => {
      const dir = path.join(tmp, 'bili-ledger'); fs.mkdirSync(dir);
      const buf = HM.execFixture(0, 600 * 1024);
      const exe = path.join(dir, 'bili-probe.exe');
      fs.writeFileSync(exe, buf);
      const failProbe = { probeImpl: async () => false };   // 模拟杀软拦截：装后探测 exit 1
      assert.strictEqual(await boot._engineMissing(dir, 'bili-probe', 'win32', failProbe), true, '无账本探测失败=缺失（旧语义保留）');
      boot.recordEngineVersion(dir, 'bili-probe', '2026.12.12', sha(buf));
      assert.strictEqual(await boot._engineMissing(dir, 'bili-probe', 'win32', failProbe), false, '账本哈希一致+探测被拦=已装（防重下死循环）');
      fs.writeFileSync(exe, HM.execFixture(0, 600 * 1024) + 'x');   // 内容变化（被隔离残留/换版）
      assert.strictEqual(await boot._engineMissing(dir, 'bili-probe', 'win32', failProbe), true, '实盘哈希与账本不符=缺失（走重下自愈）');
    });
    await ok('③ installWinReleaseEngine 写基线；迁移整套建基线', async () => {
      const contents = {};
      for (const f of boot.WIN_WHISPER_FILES)
        contents[f] = Buffer.alloc(f.endsWith('.exe') ? 300 * 1024 : 4096, f.length);
      const manifest = { version: '1.2.3', asset: 'whisper-cli.exe', sha256: sha(contents['whisper-cli.exe']),
        files: boot.WIN_WHISPER_FILES.map(asset => ({ asset, sha256: sha(contents[asset]), size: contents[asset].length })) };
      const fetchImpl = async url => {
        const name = String(url).split('/').pop();
        if (name === 'whisper-win.json') return { ok: true, json: async () => manifest };
        const buf = contents[name];
        return { ok: true, headers: { get: () => String(buf.length) },
          body: (async function* () { yield buf; })() };
      };
      const dir = path.join(tmp, 'whisper-dl'); fs.mkdirSync(dir);
      await boot._installWinReleaseEngine('whisper', dir, null, { fetchImpl, pins: pinsFor('whisper-win.json', manifest) });
      const base = JSON.parse(fs.readFileSync(path.join(dir, 'whisper', boot.WHISPER_BASELINE), 'utf8'));
      assert.strictEqual(base.version, '1.2.3');
      assert.strictEqual(base.files.length, 13);
      assert.strictEqual(boot._whisperSetOk(dir), true, '装后全集与基线自洽');
      // 迁移：安装目录整套搬入即建基线，不被无基线强制重下
      const from = path.join(tmp, 'mig-from'), to = path.join(tmp, 'mig-to');
      mkWhisper(from); fs.unlinkSync(path.join(from, 'whisper', boot.WHISPER_BASELINE));
      const moved = boot.migrateBundledEngines({ fromDir: from, toDir: to, platform: 'win32' });
      assert.deepStrictEqual(moved, ['whisper']);
      assert.strictEqual(boot._whisperSetOk(to), true, '迁移后基线在场且全集自洽');
    });

    // ---------- ④ 防降级 ----------
    await ok('④ isNewer：只认严格新版，本地缺失需装，不可比退回不等', () => {
      assert.strictEqual(au.isNewer('1.32.22', '1.32.21'), true);
      assert.strictEqual(au.isNewer('1.32.21', '1.32.22'), false, '旧版不是更新');
      assert.strictEqual(au.isNewer('v1.32.22', '1.32.22'), false, '同版不是更新');
      assert.strictEqual(au.isNewer('1.32.22', null), true);
      assert.strictEqual(au.isNewer('1.32.0', '1.33.0-dev'), false, 'dev 本地不被稳定版当更新');
      const src = read('app/lib/autoupdate.js');
      assert.ok(!/needUpdate: \w+ !==/.test(src), 'needUpdate 不再字符串不等');
    });
    const content = Buffer.alloc(1_100_000, 'e');
    const contentSha = sha(content);
    const gdlUrl = 'https://codeberg.org/mikf/gallery-dl/releases/download/v1.0.0/gallery-dl.exe';
    await ok('④ updateEngine 前置闸：目标低于本地未强制 → 拒绝且不下载；显式强制放行并显形', async () => {
      const eng = path.join(tmp, 'au-down'); fs.mkdirSync(eng);
      fs.writeFileSync(path.join(eng, 'gallery-dl.exe'), Buffer.alloc(600 * 1024, 'o'));
      au.configure({ binDir: eng, fallbackBinDir: null });
      let downloads = 0;
      const opts = { downloadImpl: async (u, dest) => { downloads++; fs.writeFileSync(dest, content); },
        probeImpl: async () => ({ version: '1.0.0', error: null }), sleepImpl: async () => {}, getTextImpl: async () => contentSha + '  gallery-dl.exe\n', // 9e3dce5 后 gallery-dl 先拉官方 SUMS，mock 注入防 CI 真联网
        targetVersion: '1.0.0', localVersion: '2.0.0' };
      await assert.rejects(au.updateEngine('gallery-dl.exe', gdlUrl, null, contentSha, opts), /拒绝降级.*2\.0\.0.*1\.0\.0/);
      assert.strictEqual(downloads, 0, '拒绝降级不得先下载');
      const r = await au.updateEngine('gallery-dl.exe', gdlUrl, null, contentSha, { ...opts, allowDowngrade: true });
      assert.strictEqual(r.downgraded, true, '显式回退结果显形');
      assert.strictEqual(r.fromVersion, '2.0.0');
      assert.strictEqual(r.newVersion, '1.0.0');
    });
    await ok('④ updateEngine 装后闸：目标未知但装后版本低于本地 → 回滚旧版', async () => {
      const eng = path.join(tmp, 'au-down2'); fs.mkdirSync(eng);
      fs.writeFileSync(path.join(eng, 'gallery-dl.exe'), Buffer.alloc(600 * 1024, 'o'));
      au.configure({ binDir: eng, fallbackBinDir: null });
      const versions = [{ version: '2.0.0', error: null }, { version: '1.0.0', error: null }];
      const r = await au.updateEngine('gallery-dl.exe', gdlUrl, null, contentSha, {
        downloadImpl: async (u, dest) => fs.writeFileSync(dest, content),
        probeImpl: async () => versions.shift(), sleepImpl: async () => {}, getTextImpl: async () => contentSha + '  gallery-dl.exe\n', // 9e3dce5 后 gallery-dl 先拉官方 SUMS，mock 注入防 CI 真联网
      });
      assert.strictEqual(r.downgradeBlocked, true);
      assert.strictEqual(r.rolledBack, true);
      assert.strictEqual(fs.readFileSync(path.join(eng, 'gallery-dl.exe'))[0], 'o'.charCodeAt(0), '旧版已恢复');
    });
    await ok('④ 显式强制链路：渲染确认 → preload → main → updateEngine，toast 显形（源契约）', () => {
      const html = read('app/index.html') + read('app/ui.js') + read('app/ui.css');   // S5a：index 拆分拼接
      const main = read('app/main.js'), preload = read('app/preload.js');
      assert.ok(/pick\.back/.test(html) && /confirm\('这是降级回退/.test(html), '回退须显式确认');
      assert.ok(/allowDowngrade = true/.test(html) && /r\.downgraded/.test(html) && /已回退到/.test(html), '强制标记+结果显形');
      assert.ok(/allowDowngrade: allowDowngrade === true/.test(preload), 'preload 只透传显式 true');
      assert.ok(/allowDowngrade: allowDowngrade === true/.test(main), 'main 只认显式 true');
      assert.ok(/targetVersion: src\.version/.test(main), 'main 传目标版本给双闸');
      assert.ok(!/allowDowngrade: true/.test(main), '自动更新永不强制降级');
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n=== p2-engine: ${pass} PASS / ${fail} FAIL ===`);
  process.exit(fail ? 1 : 0);
})();
