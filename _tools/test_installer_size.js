#!/usr/bin/env node
// 安装包体积优化阻断测试：mac 分架构 dmg / Win 引擎首启下载 / compression maximum。
// 确定性离线：package.json 与 workflow 静态断言 + manifest 解析负例 + mock fetch 下载全链。
'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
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
const mp = require(path.join(APP, 'lib/manifest_pin'));   // P1② mock 清单 pin 注入
const pinsFor = (name, j) => ({ releaseTag: 'v0.4.5', manifests: { [name]: mp.manifestDigest(name, j) } });

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-size-'));
  try {
    const pkg = JSON.parse(read('app/package.json'));
    const boot = require(path.join(APP, 'lib/engines_boot'));
    const au = require(path.join(APP, 'lib/autoupdate'));

    await ok('打包配置：mac 分架构 [x64,arm64] 非 universal、compression maximum、win 无随包引擎', () => {
      assert.deepStrictEqual(pkg.build.mac.target[0].arch, ['x64', 'arm64']);
      assert.strictEqual(pkg.build.compression, 'maximum');
      const extra = pkg.build.win.extraResources || [];
      assert.ok(!extra.some(e => /resources[\\/]bin/.test(e.from) || /^bin[\\/]/.test(e.to)),
        'win extraResources 不得含引擎: ' + JSON.stringify(extra));
      const check = read('_tools/check_asar.js');
      assert.ok(check.includes('win extraResources 含随包引擎') && check.includes('mac target arch'),
        'check_asar 配置闸须锁分架构与无随包引擎（防回潮）');
    });

    await ok('needEngines(win) 五件套：空目录全缺、已有好引擎不重复下载、whisper 468KB 本体不误判', async () => {
      assert.deepStrictEqual(boot._platformEngines('win32'),
        ['yt-dlp', 'ffmpeg', 'gallery-dl', 'bili-probe', 'whisper']);
      assert.deepStrictEqual(boot._platformEngines('darwin'), boot._platformEngines('win32'));
      const dir = path.join(tmp, 'engines'); fs.mkdirSync(dir);
      assert.deepStrictEqual((await boot._needEngines(dir, 'win32', HM.probeOpts(boot))).sort(),
        ['bili-probe', 'ffmpeg', 'gallery-dl', 'whisper', 'yt-dlp'], '空目录五件全缺');
      const script = (name, kb) => {
        const p = path.join(dir, name);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, HM.execFixture(0, kb * 1024));   // hermetic：win32 用 node 可跑的 JS fixture
        if (!HM.isWin()) fs.chmodSync(p, 0o755);
      };
      script('yt-dlp.exe', 600); script('ffmpeg.exe', 600);
      script('gallery-dl.exe', 600); script('bili-probe.exe', 600);
      script(path.join('whisper', 'whisper-cli.exe'), 300);   // 真实本体 468KB < 512KB 旧闸
      for (const f of boot.WIN_WHISPER_FILES.slice(1)) fs.writeFileSync(path.join(dir, 'whisper', f), Buffer.alloc(2048, f.length));
      boot._writeWhisperBaseline(dir, 'test', boot._whisperDiskFiles(dir));   // P2 DLL 全集+基线才算好版
      assert.deepStrictEqual(await boot._needEngines(dir, 'win32', HM.probeOpts(boot)), [], '五件好→不重复下载');
    });

    await ok('parseWinEngineManifest：合法全集过，缺 DLL/多文件/坏哈希/缺 version/主哈希不一致全拒', () => {
      const bili = boot.parseWinEngineManifest('bili-probe',
        { version: '1', asset: 'bili-probe.exe', sha256: H });
      assert.strictEqual(bili.files.length, 1);
      const files = boot.WIN_WHISPER_FILES.map(asset => ({ asset, sha256: H, size: 1 }));
      const wh = boot.parseWinEngineManifest('whisper',
        { version: '1', asset: 'whisper-cli.exe', sha256: H, files });
      assert.strictEqual(wh.files.length, 13);
      const bad = [
        () => boot.parseWinEngineManifest('whisper', { version: '1', files: files.slice(1) }),
        () => boot.parseWinEngineManifest('whisper', { version: '1', files: [...files, { asset: 'evil.dll', sha256: H }] }),
        () => boot.parseWinEngineManifest('bili-probe', { version: '1', asset: 'bili-probe.exe', sha256: 'xyz' }),
        () => boot.parseWinEngineManifest('bili-probe', { asset: 'bili-probe.exe', sha256: H }),
        () => boot.parseWinEngineManifest('whisper', { version: '1', asset: 'whisper-cli.exe', sha256: 'b'.repeat(64), files }),
        () => boot.parseWinEngineManifest('ffmpeg', { version: '1', asset: 'ffmpeg.exe', sha256: H }),
        () => boot.parseWinEngineManifest('bili-probe', { version: '1', files: [{ asset: '../bili-probe.exe', sha256: H }] }),
      ];
      for (const fn of bad) assert.throws(fn, /拒绝/);
    });

    await ok('ENGINE_ALLOW win 资产：bili-probe.exe/whisper 全集放行，枚举外/错平台拒绝', () => {
      const B = 'https://github.com/guanyafei00/Keepsake/releases/latest/download/';
      assert.ok(au.validateEngineUrl('bili-probe.exe', B + 'bili-probe.exe', 'stable'));
      for (const f of boot.WIN_WHISPER_FILES)
        assert.ok(au.validateEngineUrl('whisper-cli.exe', B + f, 'stable'), f);
      assert.ok(au.validateEngineUrl('whisper-cli.exe',
        'https://github.com/guanyafei00/Keepsake/releases/download/v1.0.0/ggml.dll', 'stable'));
      assert.ok(!au.validateEngineUrl('whisper-cli.exe', B + 'evil.dll', 'stable'));
      assert.ok(!au.validateEngineUrl('bili-probe.exe', B + 'bili-probe-macos-x64', 'stable'));
      assert.ok(!au.validateEngineUrl('bili-probe.exe', 'https://example.com/bili-probe.exe', 'stable'));
    });

    await ok('gen_win_engine_manifests：产资产+manifest 哈希自洽、枚举与 boot 一致、源被换即红', () => {
      const gen = require(path.join(ROOT, '_tools/gen_win_engine_manifests'));
      assert.deepStrictEqual(gen.WHISPER_FILES, boot.WIN_WHISPER_FILES, 'CI 与客户端枚举不得漂移');
      const out = path.join(tmp, 'dist');
      const written = gen.generate(out);
      assert.ok(written.includes('bili-probe.exe') && written.includes('whisper-cli.exe')
        && written.includes('bili-probe-win.json') && written.includes('whisper-win.json'));
      for (const e of ['bili-probe', 'whisper']) {
        const m = JSON.parse(fs.readFileSync(path.join(out, e + '-win.json'), 'utf8'));
        const parsed = boot.parseWinEngineManifest(e, m);
        for (const f of parsed.files)
          assert.strictEqual(sha(fs.readFileSync(path.join(out, f.asset))), f.sha256, f.asset);
      }
      // 负例：假源目录登记后篡改文件，生成必须抛错
      const fake = path.join(tmp, 'fake'); fs.mkdirSync(path.join(fake, 'bin', 'whisper'), { recursive: true });
      const pinned = {};
      const put = rel => { const c = Buffer.from(rel); fs.writeFileSync(path.join(fake, 'bin', rel), c); pinned[rel] = sha(c); };
      put('bili-probe.exe'); for (const f of gen.WHISPER_FILES) put('whisper/' + f);
      fs.writeFileSync(path.join(fake, 'bin-manifest.json'), JSON.stringify({ files: pinned }));
      gen.generate(path.join(tmp, 'fake-out'), { binDir: path.join(fake, 'bin'), version: '9.9.9' });
      fs.writeFileSync(path.join(fake, 'bin', 'bili-probe.exe'), 'tampered');
      assert.throws(() => gen.generate(path.join(tmp, 'fake-out2'),
        { binDir: path.join(fake, 'bin'), version: '9.9.9' }), /哈希.*不符/);
    });

    await ok('installWinReleaseEngine(mock)：manifest→DLL 先落 exe 最后落、哈希不符拒装', async () => {
      const contents = {};
      for (const f of boot.WIN_WHISPER_FILES)
        contents[f] = Buffer.alloc(f.endsWith('.exe') ? 300 * 1024 : 2048, f.length);
      const manifest = {
        version: '1.2.3', asset: 'whisper-cli.exe', sha256: sha(contents['whisper-cli.exe']),
        files: boot.WIN_WHISPER_FILES.map(asset => ({ asset, sha256: sha(contents[asset]), size: contents[asset].length })),
      };
      const order = [];
      const fetchImpl = async url => {
        const name = String(url).split('/').pop(); order.push(name);
        if (name === 'whisper-win.json') return { ok: true, json: async () => manifest };
        const buf = contents[name];
        if (!buf) return { ok: false, status: 404 };
        return {
          ok: true,
          headers: { get: () => String(buf.length) },
          body: (async function* () { yield buf; })(),
        };
      };
      const dir = path.join(tmp, 'win-dl'); fs.mkdirSync(dir);
      const label = await boot._installWinReleaseEngine('whisper', dir, null, { fetchImpl, pins: pinsFor('whisper-win.json', manifest) });
      assert.strictEqual(label, 'whisper-win(1.2.3)');
      for (const f of boot.WIN_WHISPER_FILES)
        assert.ok(fs.existsSync(path.join(dir, 'whisper', f)), f + ' 落 engines/whisper/');
      assert.strictEqual(order[0], 'whisper-win.json');
      assert.strictEqual(order[order.length - 1], 'whisper-cli.exe', 'exe 最后落盘');
      // 哈希不符：manifest 哈希与资产内容对不上 → 拒装且 exe 不落盘
      const badManifest = JSON.parse(JSON.stringify(manifest));
      badManifest.files = badManifest.files.map(f => ({ ...f, sha256: H }));
      badManifest.sha256 = H;
      const badFetch = async url => String(url).endsWith('whisper-win.json')
        ? { ok: true, json: async () => badManifest } : fetchImpl(url);
      const dir2 = path.join(tmp, 'win-dl-bad'); fs.mkdirSync(dir2);
      await assert.rejects(boot._installWinReleaseEngine('whisper', dir2, null, { fetchImpl: badFetch, pins: pinsFor('whisper-win.json', badManifest) }),
        /sha256 校验失败/);
      assert.ok(!fs.existsSync(path.join(dir2, 'whisper', 'whisper-cli.exe')));
    });

    await ok('release.yml：双 dmg 断言、win 引擎资产生成与上传/publish glob、SHA256SUMS 排除引擎 exe', () => {
      const y = read('.github/workflows/release.yml');
      assert.ok(y.includes('ls *-x64.dmg *-arm64.dmg'), 'mac 双 dmg 齐全断言');
      // x64 后缀靠显式 artifactName（默认命名剥默认架构后缀，v0.4.4 build-mac 首跑挂在此）
      const pkg = JSON.parse(read('app/package.json'));
      assert.strictEqual(pkg.build.dmg && pkg.build.dmg.artifactName,
        '${productName}-${version}-${arch}.${ext}', 'dmg artifactName 须显式带 ${arch}');
      // win 安装包默认名带空格（Keepsake Setup x.y.z.exe），GitHub 上传改点号名，
      // SHA256SUMS 原名对不上（v0.5.0 实发中招）——artifactName 须显式无空格
      assert.strictEqual(pkg.build.nsis && pkg.build.nsis.artifactName,
        '${productName}-Setup-${version}.${ext}', 'nsis artifactName 须显式无空格');
      assert.ok(y.includes('gen_win_engine_manifests.js app/dist'), 'win 引擎资产生成步骤');
      assert.strictEqual((y.match(/^\s+(app\/dist|dist-all)\/\*\.dll$/gm) || []).length, 2, 'upload+publish 均含 dll glob');
      assert.strictEqual((y.match(/^\s+(app\/dist|dist-all)\/\*-win\.json$/gm) || []).length, 2, 'upload+publish 均含 manifest glob');
      assert.ok(y.includes("notin 'bili-probe.exe', 'whisper-cli.exe'"), 'SHA256SUMS 只含安装包');
      assert.ok(!y.includes('universal dmg'), 'universal 文案清除');
    });

    await ok('文档与离线显形：README 选架构+五件套首启、矩阵 win 首启、失败 toast 逐引擎报', () => {
      const readme = read('README.md');
      assert.ok(readme.includes('Keepsake-x.y.z-arm64.dmg') && readme.includes('Keepsake-x.y.z-x64.dmg'));
      assert.ok(readme.includes('关于本机') && readme.includes('Apple Silicon') && readme.includes('Intel'));
      assert.ok(readme.includes('五件套') && !readme.includes('universal.dmg'));
      const matrix = read('docs/PLATFORM_MATRIX.md');
      assert.ok(!matrix.includes('随包分发') && matrix.includes('-arm64.dmg'));
      const main = read('app/main.js');
      assert.ok(main.includes('组件联网下载失败'), '离线首启失败 toast 存在');
      const filterLine = main.split('\n').find(l => l.includes("!['ok', 'installed'"));
      assert.ok(filterLine && !/yt-dlp|bili-probe|whisper/.test(filterLine),
        '失败显形过滤不得吞掉新引擎错误: ' + filterLine);
      const bootSrc = read('app/lib/engines_boot.js');
      assert.ok(bootSrc.includes("isWin ? 'yt-dlp.exe' : 'yt-dlp_macos'"), 'yt-dlp 资产名平台参数化');
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`----\ninstaller-size: ${pass} pass, ${fail} fail`);
  process.exit(fail ? 1 : 0);
})();
