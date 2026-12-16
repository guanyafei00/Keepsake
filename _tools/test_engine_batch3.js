#!/usr/bin/env node
// 2026-12-11 v0.4.3 审查第三批「Windows 引擎组 + CI/打包」阻断测试
// 确定性离线：resolver/迁移/quickProbe 自愈/互斥锁/updateEngine mock + main/workflow 静态契约
// + 门禁脚本负例（变异副本必须变红，防假绿）。
'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const APP = path.join(ROOT, 'app');
let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); console.log('  PASS', name); pass++; }
  catch (e) { console.log('  FAIL', name, '::', e.message); fail++; }
}
const HM = require('./hermetic');
const read = p => require('./hermetic').readSrc(p);
const big = (dir, name, fill = 'x') => {
  const p = path.join(dir, name);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, Buffer.alloc(600 * 1024, fill));
  return p;
};

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-batch3-'));
  try {
    // ---------- P1-10 resolver 优先级 ----------
    const { createResolver } = require(path.join(APP, 'lib/engine_paths'));
    await ok('P1-10 pick：engines 优先、随包回退、都缺指向 engines 落点', () => {
      const eng = path.join(tmp, 'engines'), bun = path.join(tmp, 'bundled');
      fs.mkdirSync(eng); fs.mkdirSync(bun);
      big(bun, 'ffmpeg.exe'); big(bun, 'yt-dlp.exe');
      const r = createResolver({ enginesDir: eng, bundledDir: bun });
      assert.strictEqual(r.pick('ffmpeg.exe'), path.join(bun, 'ffmpeg.exe'), 'engines 缺→随包');
      big(eng, 'ffmpeg.exe');
      assert.strictEqual(r.pick('ffmpeg.exe'), path.join(eng, 'ffmpeg.exe'), 'engines 有→优先（升级不丢/自更新生效）');
      assert.strictEqual(r.pick('gallery-dl.exe'), path.join(eng, 'gallery-dl.exe'), '都缺→engines 落点');
      big(bun, path.join('whisper', 'whisper-cli.exe'));
      assert.strictEqual(r.pickRel(['whisper', 'whisper-cli.exe']), path.join(bun, 'whisper', 'whisper-cli.exe'));
      big(eng, path.join('whisper', 'whisper-cli.exe'));
      assert.strictEqual(r.pickRel(['whisper', 'whisper-cli.exe']), path.join(eng, 'whisper', 'whisper-cli.exe'));
    });

    // ---------- P1-10 旧安装目录引擎迁移 ----------
    const boot = require(path.join(APP, 'lib/engines_boot'));
    await ok('P1-10 migrateBundledEngines：五件套存量全搬（安装包不带引擎）、不覆盖、非 win 不动', () => {
      const from = path.join(tmp, 'install'), to = path.join(tmp, 'userData-engines');
      fs.mkdirSync(from);
      big(from, 'gallery-dl.exe'); big(from, 'ffmpeg.exe'); big(from, 'yt-dlp.exe'); big(from, 'bili-probe.exe');
      for (const f of boot.WIN_WHISPER_FILES) big(from, path.join('whisper', f));
      const moved = boot.migrateBundledEngines({ fromDir: from, toDir: to, platform: 'win32' });
      assert.deepStrictEqual(moved.sort(), ['bili-probe', 'ffmpeg', 'gallery-dl', 'whisper', 'yt-dlp']);
      assert.ok(fs.existsSync(path.join(to, 'gallery-dl.exe')) && fs.existsSync(path.join(to, 'ffmpeg.exe')));
      assert.ok(fs.existsSync(path.join(to, 'yt-dlp.exe')), 'yt-dlp 存量搬入免重下（新版不随包）');
      assert.ok(boot.WIN_WHISPER_FILES.every(f => fs.existsSync(path.join(to, 'whisper', f))), 'whisper exe+DLL 全集搬入');
      assert.ok(fs.existsSync(path.join(from, 'gallery-dl.exe')), '源不删（安装目录可能只读）');
      // 目标已有更新版不覆盖
      fs.writeFileSync(path.join(to, 'ffmpeg.exe'), Buffer.alloc(600 * 1024, 'n'));
      assert.deepStrictEqual(boot.migrateBundledEngines({ fromDir: from, toDir: to, platform: 'win32' }), []);
      assert.strictEqual(fs.readFileSync(path.join(to, 'ffmpeg.exe'))[0], 'n'.charCodeAt(0));
      assert.deepStrictEqual(boot.migrateBundledEngines({ fromDir: from, toDir: path.join(tmp, 'x'), platform: 'darwin' }), []);
    });

    // ---------- P2 Win 已存引擎 quickProbe 自愈 ----------
    await ok('P2 needEngines(win)：好引擎不重下、跑不动/过小判缺失（quickProbe 自愈）', async () => {
      const dir = path.join(tmp, 'win-engines'); fs.mkdirSync(dir);
      const script = (name, code) => {
        const p = path.join(dir, name);
        fs.mkdirSync(path.dirname(p), { recursive: true });
        fs.writeFileSync(p, HM.execFixture(code));   // hermetic：win32 用 node 可跑的 JS fixture
        if (!HM.isWin()) fs.chmodSync(p, 0o755);
      };
      script('gallery-dl.exe', 0); script('ffmpeg.exe', 0);
      script('yt-dlp.exe', 0); script('bili-probe.exe', 0);
      script(path.join('whisper', 'whisper-cli.exe'), 0);
      // P2 DLL 全集：好 whisper 须 exe+12 DLL+安装基线齐全（旧 fixture 只有 exe，
      // 正是「DLL 缺失不自愈」的 bug 形态）
      for (const f of boot.WIN_WHISPER_FILES.slice(1)) fs.writeFileSync(path.join(dir, 'whisper', f), Buffer.alloc(2048, f.length));
      boot._writeWhisperBaseline(dir, 'test', boot._whisperDiskFiles(dir));
      assert.deepStrictEqual(await boot._needEngines(dir, 'win32', HM.probeOpts(boot)), [], '五件好→fresh（已有不重复下载）');
      script('gallery-dl.exe', 1);
      assert.deepStrictEqual(await boot._needEngines(dir, 'win32', HM.probeOpts(boot)), ['gallery-dl'], '损坏→重装名单');
      fs.writeFileSync(path.join(dir, 'ffmpeg.exe'), 'tiny');
      assert.deepStrictEqual((await boot._needEngines(dir, 'win32', HM.probeOpts(boot))).sort(), ['ffmpeg', 'gallery-dl']);
    });

    // ---------- P2 per-engine 互斥锁 ----------
    const { withEngineLock, lockKey } = require(path.join(APP, 'lib/engine_lock'));
    await ok('P2 互斥锁：同引擎串行、异引擎并行、whisper-cli/whisper 同键、失败不堵队', async () => {
      assert.strictEqual(lockKey('gallery-dl.exe'), 'gallery-dl');
      assert.strictEqual(lockKey('whisper-cli.exe'), lockKey('whisper'));
      const order = [];
      const job = (k, id, ms, failIt) => withEngineLock(k, async () => {
        order.push(id + ':start');
        await new Promise(r => setTimeout(r, ms));
        order.push(id + ':end');
        if (failIt) throw new Error('boom');
        return id;
      });
      const p1 = job('gallery-dl.exe', 'a', 40, true).catch(e => e.message);
      const p2 = job('gallery-dl', 'b', 5);
      const p3 = job('ffmpeg.exe', 'c', 5);
      assert.deepStrictEqual(await Promise.all([p1, p2, p3]), ['boom', 'b', 'c']);
      assert.ok(order.indexOf('a:end') < order.indexOf('b:start'), '同引擎必须串行: ' + order.join(','));
      assert.ok(order.indexOf('c:start') < order.indexOf('a:end'), '异引擎应并行: ' + order.join(','));
    });

    // ---------- P2/P3 updateEngine mock ----------
    const au = require(path.join(APP, 'lib/autoupdate'));
    const content = Buffer.alloc(1_100_000, 'e');
    const sha = crypto.createHash('sha256').update(content).digest('hex');
    const url = 'https://codeberg.org/mikf/gallery-dl/releases/download/v1.32.22/gallery-dl.exe';
    const fakeDownload = counter => async (u, dest) => { counter.n++; fs.writeFileSync(dest, content); };
    // 2026-12-15 CI 红修复：gallery-dl.exe 自 9e3dce5 起会先直连拉 Codeberg 官方
    // SHA256SUMS 作锚——mock 必须注入 getTextImpl，否则 CI 真联网拿到真实哈希
    // 与 mock 内容对不上必红（本地沙箱 DNS 被 SSRF 闸拒、走 expectSha 兜底才假绿）。
    const fakeSums = async () => sha + '  gallery-dl.exe\n';
    await ok('P2 updateEngine 探测失败无 bak：删坏新 exe 恢复随包 fallback', async () => {
      const eng = path.join(tmp, 'au-eng'), bun = path.join(tmp, 'au-bun');
      fs.mkdirSync(eng); fs.mkdirSync(bun);
      big(bun, 'gallery-dl.exe', 'g');   // 随包好版
      au.configure({ binDir: eng, fallbackBinDir: bun });
      const counter = { n: 0 };
      const r = await au.updateEngine('gallery-dl.exe', url, null, sha, {
        downloadImpl: fakeDownload(counter),
        probeImpl: async () => ({ version: null, error: 'exit 1' }),
        sleepImpl: async () => {}, getTextImpl: fakeSums,
      });
      assert.strictEqual(r.removedBad, true);
      assert.strictEqual(r.rolledBack, false);
      assert.ok(!fs.existsSync(path.join(eng, 'gallery-dl.exe')), '坏 exe 已删，不遮蔽随包版');
      const resolver = createResolver({ enginesDir: eng, bundledDir: bun });
      assert.strictEqual(resolver.pick('gallery-dl.exe'), path.join(bun, 'gallery-dl.exe'));
    });
    await ok('P2 updateEngine 探测失败有 bak：回滚旧版', async () => {
      const eng = path.join(tmp, 'au-eng2'); fs.mkdirSync(eng);
      big(eng, 'gallery-dl.exe', 'o');
      au.configure({ binDir: eng, fallbackBinDir: null });
      const r = await au.updateEngine('gallery-dl.exe', url, null, sha, {
        downloadImpl: fakeDownload({ n: 0 }),
        probeImpl: async () => ({ version: null, error: 'exit 1' }),
        sleepImpl: async () => {}, getTextImpl: fakeSums,
      });
      assert.strictEqual(r.rolledBack, true);
      assert.strictEqual(fs.readFileSync(path.join(eng, 'gallery-dl.exe'))[0], 'o'.charCodeAt(0), '旧版已恢复');
    });
    await ok('P3 staged 版本一致：meta 不符重下、相符复用暂存', async () => {
      const eng = path.join(tmp, 'au-eng3'); fs.mkdirSync(eng);
      au.configure({ binDir: eng, fallbackBinDir: null });
      // 旧暂存：内容对但 meta 是别的 url（换通道场景）
      fs.writeFileSync(path.join(eng, 'gallery-dl.exe.new'), content);
      fs.writeFileSync(path.join(eng, 'gallery-dl.exe.new.json'), JSON.stringify({ url: url + '-dev', expectSha: sha, at: Date.now() }));
      const counter = { n: 0 };
      const r = await au.updateEngine('gallery-dl.exe', url, null, sha, {
        downloadImpl: fakeDownload(counter),
        probeImpl: async () => ({ version: '1.32.22', error: null }),
        sleepImpl: async () => {}, getTextImpl: fakeSums,
      });
      assert.strictEqual(counter.n, 1, 'meta 不符必须重下');
      assert.strictEqual(r.newVersion, '1.32.22');
      assert.ok(!fs.existsSync(path.join(eng, 'gallery-dl.exe.new.json')), 'meta 已消费清理');
      // meta 相符：跳过下载
      fs.writeFileSync(path.join(eng, 'gallery-dl.exe.new'), content);
      fs.writeFileSync(path.join(eng, 'gallery-dl.exe.new.json'), JSON.stringify({ url, expectSha: sha, at: Date.now() }));
      const counter2 = { n: 0 };
      await au.updateEngine('gallery-dl.exe', url, null, sha, {
        downloadImpl: fakeDownload(counter2),
        probeImpl: async () => ({ version: '1.32.22', error: null }),
        sleepImpl: async () => {}, getTextImpl: fakeSums,
      });
      assert.strictEqual(counter2.n, 0, 'meta 相符复用暂存');
    });
    await ok('P2 updateEngine 并发同引擎串行（下载不重叠）', async () => {
      const eng = path.join(tmp, 'au-eng4'); fs.mkdirSync(eng);
      au.configure({ binDir: eng, fallbackBinDir: null });
      let active = 0, maxActive = 0;
      const slowDownload = async (u, dest) => {
        active++; maxActive = Math.max(maxActive, active);
        await new Promise(r => setTimeout(r, 30));
        fs.writeFileSync(dest, content);
        active--;
      };
      const opts = { downloadImpl: slowDownload, probeImpl: async () => ({ version: '1.32.22', error: null }), sleepImpl: async () => {}, getTextImpl: fakeSums };
      await Promise.all([
        au.updateEngine('gallery-dl.exe', url, null, sha, opts),
        au.updateEngine('gallery-dl.exe', url, null, sha, opts),
      ]);
      assert.strictEqual(maxActive, 1, '同引擎下载不得重叠');
    });

    // ---------- P1-10 手动导入落点 ----------
    await ok('P1-10 installLocalEngine 落 destDir（engines）+ sha 回传', async () => {
      // 复审第二批 P2：导入先探测——源文件须是真能跑的二进制（脚本+填充过大小闸）
      const src = path.join(tmp, 'my-gallery-dl.exe');
      fs.writeFileSync(src, HM.execFixture(0)); if (!HM.isWin()) fs.chmodSync(src, 0o755);
      const destDir = path.join(tmp, 'import-engines');
      const r = await boot.installLocalEngine(Object.assign({ engine: 'gallery-dl', src, destDir, platform: 'win32' }, HM.probeOpts(boot)));
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.dest, path.join(destDir, 'gallery-dl.exe'));
      assert.ok(/^[0-9a-f]{64}$/.test(r.sha256));
    });

    // ---------- main 静态契约 ----------
    await ok('P1-10 main：ensureEngines/pickLocal 落 enginesDir，ffmpeg/yt-dlp 走 enginePick', () => {
      const main = read('app/main.js') + read('app/lib/ipc_cookie.js');   // S3 B5a
      assert.ok(/ensureEngines\(enginesDir,/.test(main), '首启下载落 userData/engines');
      assert.ok(!/ensureEngines\(binDir\(\)/.test(main), '不得再落安装目录');
      assert.ok(/installLocalEngine\(\{ engine, src: r\.filePaths\[0\], destDir: enginesDir \}\)/.test(main), '手动导入同落点');
      assert.ok(/enginePick\('ffmpeg'\)/.test(main) && /enginePick\('yt-dlp'\)/.test(main), 'ffmpeg/yt-dlp 解析走 pick');
      assert.ok(!/path\.join\(binDir\(\), exe\(/.test(main), 'main 不得直拼安装目录 spawn');
      assert.ok(/migrateBundledEngines\(\{ fromDir: binDir\(\), toDir: enginesDir \}\)/.test(main), 'boot 迁移旧引擎');
      assert.ok(/subs\.configure\(\{ binDir: binDir\(\), enginesDir,/.test(main));
      assert.ok(/identify\.setBinDir\(binDir\(\), enginesDir\)/.test(main));
      assert.ok(/runEngine\(enginesDir, binDir\(\)\)/.test(main), 'probe 双目录 pick');
    });
    await ok('第二批残留 enqueueXhsNote：direct payload 过 netguard 网络闸', () => {
      const main = read('app/main.js');
      const seg = main.slice(main.indexOf('async function enqueueXhsNote'), main.indexOf('function checkAllSubs'));
      assert.ok(/netguard\.normalizeMediaUrl\(meta\.videoUrl\)/.test(seg), 'videoUrl 过闸');
      assert.ok(/meta\.imageUrls\.map\(u => netguard\.normalizeMediaUrl\(u\)\)\.filter\(Boolean\)/.test(seg), 'imageUrls 过闸过滤');
      const netguard = require(path.join(APP, 'lib/netguard'));
      assert.strictEqual(netguard.normalizeMediaUrl('https://192.168.1.1/x.mp4'), null, '内网拒');
      assert.strictEqual(netguard.normalizeMediaUrl('http://cdn.example.com/x.mp4'), 'https://cdn.example.com/x.mp4', 'http 公网升 https');
    });

    // ---------- CI 静态契约 ----------
    await ok('CI：权限收窄/persist-credentials/并发/原子替换/校验/commit 断言/顶层 sums/分页守卫', () => {
      const gal = read('.github/workflows/gallery-dl-mac.yml');
      const rel = read('.github/workflows/release.yml');
      const tst = read('.github/workflows/test.yml');
      for (const [name, src] of [['gallery', gal], ['release', rel], ['test', tst]]) {
        const checkouts = (src.match(/actions\/checkout@/g) || []).length;
        const noPersist = (src.match(/persist-credentials: false/g) || []).length;
        assert.strictEqual(checkouts, noPersist, name + ' checkout 全 persist-credentials:false');
        assert.ok(/^permissions:\n  contents: read/m.test(src), name + ' 顶层只读');
      }
      assert.ok(/^ {4}concurrency:\n {6}group: gallery-dl-mac-assets/m.test(gal), 'mac 资产 job 级并发锁');
      assert.ok(!/^concurrency:/m.test(gal), '顶层 concurrency 已删（与 job 级同组自等待死锁）');
      const assets = read('.github/workflows/gallery-dl-mac-assets.yml');
      assert.ok(assets.indexOf('gh release upload') < assets.indexOf('-X DELETE'), '禁预删除（先上传后删 legacy）');
      assert.ok(/gh release download/.test(assets) && /manifest sha256 cross-check/.test(assets), '上传后回下载校验');
      assert.ok(/GALLERY_DL_COMMIT: '[0-9a-f]{40}'/.test(gal) && /WHISPER_COMMIT: '[0-9a-f]{40}'/.test(gal), '上游 commit pin');
      assert.ok(/--require-hashes/.test(gal), 'pip 哈希锁定');
      assert.ok(!/Get-ChildItem dist -Recurse/.test(rel), 'SHA256SUMS 不递归');
      assert.ok(/gh api --paginate[^\\n]*releases/.test(rel), 'publish 守卫分页');
      const req = read('.github/requirements/pyinstaller-macos.txt');
      for (const pkg of ['pip', 'pyinstaller', 'altgraph', 'macholib', 'packaging', 'pyinstaller-hooks-contrib', 'setuptools'])
        assert.ok(new RegExp('^' + pkg + '==', 'm').test(req), '哈希锁定含 ' + pkg);
    });

    // ---------- 门禁脚本负例（变异必须红）----------
    await ok('P3 门禁负例：check_workflows 变异（删 persist-credentials）变红', () => {
      const root = path.join(tmp, 'gate-wf');
      fs.mkdirSync(path.join(root, '_tools'), { recursive: true });
      fs.mkdirSync(path.join(root, '.github/workflows'), { recursive: true });
      fs.mkdirSync(path.join(root, '.github/requirements'), { recursive: true });
      fs.copyFileSync(path.join(ROOT, '_tools/check_workflows.js'), path.join(root, '_tools/check_workflows.js'));
      for (const f of ['gallery-dl-mac.yml', 'gallery-dl-mac-assets.yml', 'release.yml', 'test.yml'])
        fs.copyFileSync(path.join(ROOT, '.github/workflows', f), path.join(root, '.github/workflows', f));
      fs.copyFileSync(path.join(ROOT, '.github/requirements/pyinstaller-macos.txt'), path.join(root, '.github/requirements/pyinstaller-macos.txt'));
      const good = spawnSync(process.execPath, [path.join(root, '_tools/check_workflows.js')], { encoding: 'utf8' });
      assert.strictEqual(good.status, 0, '未变异应绿: ' + good.stderr);
      const relPath = path.join(root, '.github/workflows/release.yml');
      fs.writeFileSync(relPath, fs.readFileSync(relPath, 'utf8').replace('persist-credentials: false', 'persist-credentials: true'));
      const bad = spawnSync(process.execPath, [path.join(root, '_tools/check_workflows.js')], { encoding: 'utf8' });
      assert.strictEqual(bad.status, 1, '变异必须红');
      assert.ok(/persist-credentials/.test(bad.stderr + bad.stdout));
    });
    await ok('P3 门禁负例：check_test_registry 重复行/缺文件/子目录未登记变红', () => {
      const root = path.join(tmp, 'gate-reg');
      fs.mkdirSync(path.join(root, '_tools/sub'), { recursive: true });
      fs.mkdirSync(path.join(root, 'docs'), { recursive: true });
      fs.copyFileSync(path.join(ROOT, '_tools/check_test_registry.js'), path.join(root, '_tools/check_test_registry.js'));
      const row = p => `| \`${p}\` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |`;
      const must = ['_tools/test_gone_states.js', '_tools/test_backup_a3.js', '_tools/test_archive_manifest.js', '_tools/test_risk_tiers.js'];
      for (const m of must) fs.writeFileSync(path.join(root, m), '// x');
      const writeDoc = rows => fs.writeFileSync(path.join(root, 'docs/TESTING.md'), rows.map(row).join('\n'));
      writeDoc(must);
      let r = spawnSync(process.execPath, [path.join(root, '_tools/check_test_registry.js')], { encoding: 'utf8' });
      assert.strictEqual(r.status, 0, '基线应绿: ' + r.stderr);
      writeDoc([...must, must[0]]);
      r = spawnSync(process.execPath, [path.join(root, '_tools/check_test_registry.js')], { encoding: 'utf8' });
      assert.strictEqual(r.status, 1, '重复行必须红');
      writeDoc([...must, '_tools/test_ghost.js']);
      r = spawnSync(process.execPath, [path.join(root, '_tools/check_test_registry.js')], { encoding: 'utf8' });
      assert.strictEqual(r.status, 1, '登记指向缺文件必须红');
      writeDoc(must);
      fs.writeFileSync(path.join(root, '_tools/sub/test_hidden.js'), '// x');
      r = spawnSync(process.execPath, [path.join(root, '_tools/check_test_registry.js')], { encoding: 'utf8' });
      assert.strictEqual(r.status, 1, '子目录未登记测试必须红');
    });
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n=== engine batch3: ${pass} PASS / ${fail} FAIL ===`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('脚本异常:', e); process.exit(2); });
