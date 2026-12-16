// P2 阻断测试（2026-12-12 v0.4.5 审查第五批：引擎/CI 四条）
// ① bili-probe/whisper/Win ffmpeg 无更新通道装上即冻结
// ② 防降级 highestSeen 检查时落盘，坏版撤回后挡修复版
// ③ 更新清单 legacy canonical 无过期可重放
// ④ publish 先建 draft、mac 资产后挂，提前发布资产不全
'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
let pass = 0, fail = 0;
const T = (name, fn) => { try { fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.stack.split('\n').slice(0, 3).join(' @ ')); } };
const aT = async (name, fn) => { try { await fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.stack.split('\n').slice(0, 3).join(' @ ')); } };
const src = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf-8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-batch5-'));
const sha = buf => crypto.createHash('sha256').update(buf).digest('hex');
const big = tag => Buffer.alloc(300 * 1024, tag);   // 过 dlOnce minBytes

(async () => {
  const au = require('../app/lib/autoupdate');
  const boot = require('../app/lib/engines_boot');
  const manifestPin = require('../app/lib/manifest_pin');
  const updateSign = require('../app/lib/update_sign');

  // ---------- ① 清单解析（pin 锚定、签名优先模型不变） ----------
  const biliBytes = big(0x62);
  const biliManifest = { version: '0.4.6', engineVersion: '2027.01.01', asset: 'bili-probe.exe',
    sha256: sha(biliBytes), size: biliBytes.length,
    files: [{ asset: 'bili-probe.exe', sha256: sha(biliBytes), size: biliBytes.length }] };
  const pinsFor = (name, m) => ({ releaseTag: 'v0.4.5', manifests: { [name]: manifestPin.manifestDigest(name, m) } });

  await aT('① win bili-probe 清单：pin 一致采信，engineVersion 为版本口径', async () => {
    const r = await au._latestWinReleaseEngine('bili-probe', {
      pins: pinsFor('bili-probe-win.json', biliManifest),
      getJson: async () => biliManifest,
    });
    assert.strictEqual(r.version, '2027.01.01');
    assert.strictEqual(r.releaseVersion, '0.4.6');
    assert.strictEqual(r.files.length, 1);
    assert.ok(r.url.endsWith('/v0.4.5/bili-probe.exe'), '走 pin releaseTag 不走 latest: ' + r.url);
  });
  await aT('① win 清单被镜像篡改（pin 不一致）拒绝采信', async () => {
    const evil = { ...biliManifest, sha256: sha(big(0x65)), files: [{ asset: 'bili-probe.exe', sha256: sha(big(0x65)), size: 1 }] };
    await assert.rejects(() => au._latestWinReleaseEngine('bili-probe', {
      pins: pinsFor('bili-probe-win.json', biliManifest), getJson: async () => evil,
    }), /pin/);
  });
  await aT('① win whisper 清单全集不齐拒绝（防单换 exe 混版）', async () => {
    const m = { version: '0.4.6', asset: 'whisper-cli.exe', sha256: sha(big(1)),
      files: [{ asset: 'whisper-cli.exe', sha256: sha(big(1)), size: 1 }] };
    await assert.rejects(() => au._latestWinReleaseEngine('whisper', {
      pins: pinsFor('whisper-win.json', m), getJson: async () => m,
    }), /全集不齐/);
  });
  await aT('① mac bili/whisper 清单：per-arch 条目 + pin 闸', async () => {
    const arch = au._archKey();
    const m = { version: '2027.01.01', [arch]: { asset: 'bili-probe-macos-' + arch, sha256: sha(biliBytes) } };
    const r = await au._latestMacEngine('bili-probe', {
      pins: pinsFor('bili-probe-mac.json', m), getJson: async () => m,
    });
    assert.strictEqual(r.version, '2027.01.01');
    assert.ok(r.url.endsWith('/bili-probe-macos-' + arch));
    await assert.rejects(() => au._latestMacEngine('bili-probe', {
      pins: pinsFor('bili-probe-mac.json', m),
      getJson: async () => ({ ...m, [arch]: { asset: 'bili-probe-macos-' + arch, sha256: sha(big(9)) } }),
      stable: async () => ({}),
    }), /pin|不一致/);
  });
  await aT('① Win ffmpeg：stable 条目优先，无条目回落随包 pin', async () => {
    const entry = { version: '9.2', url: 'https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.2-essentials_build.zip',
      sha256: sha(big(2)), exeSha256: sha(big(3)) };
    const r1 = await au._latestFfmpegWin({ stable: async () => ({ 'ffmpeg.exe': entry }) });
    assert.strictEqual(r1.version, '9.2'); assert.strictEqual(r1.zip, true);
    const r2 = await au._latestFfmpegWin({ stable: async () => ({}) });
    assert.strictEqual(r2.version, au.FFMPEG_WIN_PIN.version);
    assert.strictEqual(r2.exeSha256, au.FFMPEG_WIN_PIN.exeSha256);
    assert.strictEqual(boot.FFMPEG_WIN_PIN, au.FFMPEG_WIN_PIN, 'boot 与更新通道共用同一 pin 锚');
  });
  T('① pin 摘要：exeSha256/engineVersion 条件入锚，存量摘要不变', () => {
    const plain = { 'ffmpeg.exe': { version: '9.1', url: 'https://www.gyan.dev/x.zip', sha256: sha(big(1)) } };
    const withExe = { 'ffmpeg.exe': { ...plain['ffmpeg.exe'], exeSha256: sha(big(2)) } };
    assert.notStrictEqual(manifestPin.manifestDigest('engine-stable.json', plain),
      manifestPin.manifestDigest('engine-stable.json', withExe), 'exeSha256 必须入 pin');
    const m1 = { version: '0.4.6', files: biliManifest.files };
    const m2 = { ...m1, engineVersion: '2027.01.01' };
    assert.notStrictEqual(manifestPin.manifestDigest('bili-probe-win.json', m1),
      manifestPin.manifestDigest('bili-probe-win.json', m2), 'engineVersion 必须入 pin');
  });
  T('① whisper 全集枚举三处一致（autoupdate/engines_boot/资产断言）', () => {
    const { WHISPER_WIN } = require('./check_release_assets');
    assert.deepStrictEqual(au.WIN_WHISPER_FILES, boot.WIN_WHISPER_FILES);
    assert.deepStrictEqual(au.WIN_WHISPER_FILES, WHISPER_WIN);
  });

  // ---------- ① 身份判定（哈希同一性/版本比较） ----------
  const binDir = path.join(tmp, 'engines');
  fs.mkdirSync(path.join(binDir, 'whisper'), { recursive: true });
  au.configure({ binDir, fallbackBinDir: null });
  await aT('① 身份：哈希与清单一致 → upToDate 不提供更新', async () => {
    fs.writeFileSync(path.join(binDir, 'bili-probe.exe'), biliBytes);
    const e = await au._extraEngineEntry('bili-probe.exe', 'bili-probe', Promise.resolve({
      version: '2027.01.01', hasEngineVersion: true,
      url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.4.5/bili-probe.exe',
      sha256: sha(biliBytes), files: biliManifest.files.map(f => ({ ...f, url: 'x' })),
    }));
    assert.strictEqual(e.upToDate, true);
    assert.strictEqual(e.needUpdate, false);
  });
  await aT('① 身份：哈希不同且清单更新 → needUpdate；清单更旧只作回退', async () => {
    boot.recordEngineVersion(binDir, 'whisper', '0.4.5', sha(big(1)));
    fs.writeFileSync(path.join(binDir, 'whisper', 'whisper-cli.exe'), big(1));
    const mk = v => au._extraEngineEntry('whisper-cli.exe', 'whisper', Promise.resolve({
      version: v, url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.4.6/whisper-cli.exe',
      sha256: sha(big(2)), files: au.WIN_WHISPER_FILES.map(a => ({ asset: a, url: 'x', sha256: sha(big(2)) })),
    }));
    assert.strictEqual((await mk('0.4.6')).needUpdate, true, '新版须提供更新');
    const older = await mk('0.4.4');
    assert.strictEqual(older.needUpdate, false, '更旧清单不自动提供更新（仅回退选项）');
    assert.strictEqual(older.upToDate, false);
  });

  // ---------- ① 安装：整套换装/失败保留旧版/回滚 ----------
  const fetchServing = map => async url => {
    const name = String(url).split('/').pop();
    const buf = map[name];
    if (!buf) return { ok: false, status: 404, headers: { get: () => null }, body: (async function* () {})() };
    return { ok: true, status: 200, headers: { get: () => String(buf.length) },
      body: (async function* () { yield buf; })() };
  };
  await aT('① 安装 bili-probe 成功：换装+安装记录落盘', async () => {
    const dir = path.join(tmp, 'inst1'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'bili-probe.exe'), big(0x61));
    const r = await boot.updateManifestEngine('bili-probe.exe',
      { version: '2027.01.01', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.4.6/bili-probe.exe',
        sha256: sha(biliBytes), files: [{ asset: 'bili-probe.exe', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.4.6/bili-probe.exe', sha256: sha(biliBytes) }] },
      dir, null, { platform: 'win32', fetchImpl: fetchServing({ 'bili-probe.exe': biliBytes }), probeImpl: async () => true });
    assert.strictEqual(r.newVersion, '2027.01.01');
    assert.strictEqual(sha(fs.readFileSync(path.join(dir, 'bili-probe.exe'))), sha(biliBytes));
    assert.strictEqual(au._readEngineVersions(dir)['bili-probe'].version, '2027.01.01');
  });
  await aT('① 安装哈希不符：拒绝且旧版原样保留', async () => {
    const dir = path.join(tmp, 'inst2'); fs.mkdirSync(dir, { recursive: true });
    const old = big(0x61); fs.writeFileSync(path.join(dir, 'bili-probe.exe'), old);
    await assert.rejects(() => boot.updateManifestEngine('bili-probe.exe',
      { version: '2027.01.01', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.4.6/bili-probe.exe',
        sha256: sha(biliBytes) },
      dir, null, { platform: 'win32', fetchImpl: fetchServing({ 'bili-probe.exe': big(0x66) }), probeImpl: async () => true }),
      /sha256/);
    assert.strictEqual(sha(fs.readFileSync(path.join(dir, 'bili-probe.exe'))), sha(old), '旧版必须保留');
  });
  await aT('① 装后探测失败：回滚旧版并显形', async () => {
    const dir = path.join(tmp, 'inst3'); fs.mkdirSync(dir, { recursive: true });
    const old = big(0x61); fs.writeFileSync(path.join(dir, 'bili-probe.exe'), old);
    const r = await boot.updateManifestEngine('bili-probe.exe',
      { version: '2027.01.01', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.4.6/bili-probe.exe',
        sha256: sha(biliBytes) },
      dir, null, { platform: 'win32', fetchImpl: fetchServing({ 'bili-probe.exe': biliBytes }), probeImpl: async () => false });
    assert.strictEqual(r.rolledBack, true);
    assert.ok(r.probeError);
    assert.strictEqual(sha(fs.readFileSync(path.join(dir, 'bili-probe.exe'))), sha(old), '探测失败必须回滚旧版');
  });
  await aT('① whisper 整套换装：DLL 全集+基线同版更新', async () => {
    const dir = path.join(tmp, 'inst4'); fs.mkdirSync(path.join(dir, 'whisper'), { recursive: true });
    const serve = {}, files = [];
    for (const a of au.WIN_WHISPER_FILES) {
      fs.writeFileSync(path.join(dir, 'whisper', a), big(0x61));
      serve[a] = big(0x62);
      files.push({ asset: a, url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.4.6/' + a, sha256: sha(serve[a]) });
    }
    const r = await boot.updateManifestEngine('whisper-cli.exe',
      { version: '0.4.6', url: files[0].url, sha256: files[0].sha256, files },
      dir, null, { platform: 'win32', fetchImpl: fetchServing(serve), probeImpl: async () => true });
    assert.strictEqual(r.newVersion, '0.4.6');
    for (const a of au.WIN_WHISPER_FILES)
      assert.strictEqual(sha(fs.readFileSync(path.join(dir, 'whisper', a))), sha(serve[a]), a + ' 须整套更新');
    assert.strictEqual(boot._whisperSetOk(dir), true, '基线须与新全集一致');
  });
  await aT('① Win ffmpeg zip 通道：zip 哈希+解压 exe 哈希双闸', async () => {
    const dir = path.join(tmp, 'inst5'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'ffmpeg.exe'), big(0x61));
    const zipBytes = big(0x7a), exeBytes = big(0x62);
    const r = await boot.updateManifestEngine('ffmpeg.exe',
      { version: '9.2', url: 'https://www.gyan.dev/ffmpeg/builds/packages/ffmpeg-9.2-essentials_build.zip',
        sha256: sha(zipBytes), exeSha256: sha(exeBytes), zip: true },
      dir, null, { platform: 'win32', fetchImpl: fetchServing({ 'ffmpeg-9.2-essentials_build.zip': zipBytes }),
        expandImpl: async (zip, staging, opts) => {
          assert.strictEqual(opts.exeSha256, sha(exeBytes), 'exe 哈希须传给解压校验');
          fs.writeFileSync(path.join(staging, 'ffmpeg.exe'), exeBytes);
        },
        probeImpl: async () => true });
    assert.strictEqual(r.newVersion, '9.2');
    assert.strictEqual(sha(fs.readFileSync(path.join(dir, 'ffmpeg.exe'))), sha(exeBytes));
  });
  await aT('① 防降级：目标更旧未确认直接拒绝且不下载', async () => {
    let fetched = false;
    await assert.rejects(() => boot.updateManifestEngine('bili-probe.exe',
      { version: '2026.01.01', url: 'https://github.com/guanyafei00/Keepsake/releases/download/v0.4.6/bili-probe.exe', sha256: sha(biliBytes) },
      path.join(tmp, 'inst6'), null,
      { platform: 'win32', localVersion: '2027.01.01', fetchImpl: async () => { fetched = true; throw new Error('x'); } }),
      /拒绝降级/);
    assert.strictEqual(fetched, false);
  });
  T('① checkAll/main/UI 接线：五引擎条目+分发+upToDate', () => {
    const auSrc = src('app/lib/autoupdate.js'), main = src('app/main.js'), idx = src('app/index.html')+ src('app/ui.js') + src('app/ui.css')   ; // S5a：index 拆分拼接
    for (const k of ["extraEngineEntry('bili-probe'", "extraEngineEntry('whisper'",
      "extraEngineEntry('bili-probe.exe'", "extraEngineEntry('whisper-cli.exe'", "extraEngineEntry('ffmpeg.exe'"])
      assert.ok(auSrc.includes(k), 'checkAll 缺条目: ' + k);
    assert.ok(main.includes('applyEngineUpdateTrusted') && main.includes('updateManifestEngine'), 'main 未分发清单引擎');
    assert.ok(idx.includes('u.upToDate'), 'UI 未尊重 upToDate');
  });

  // ---------- ② highestSeen ----------
  T('② 坏版仅检查未安装：修复版不被挡（对账回退）', () => {
    // 存量毒化：highestSeen=0.5.0（坏版，检查时落盘）、当前 0.4.5、修复版 0.4.6
    const ar = updateSign.checkAntiRollback({ version: '0.4.6' }, { currentVersion: '0.4.5', highestSeen: '0.5.0' });
    assert.strictEqual(ar.ok, true, '修复版不得被未安装的 highestSeen 挡住');
    assert.strictEqual(ar.highestSeen, null, '毒化 highestSeen 须对账清除');
    assert.strictEqual(updateSign.reconcileHighestSeen({ currentVersion: '0.5.0', highestSeen: '0.5.0' }), '0.5.0',
      '已实际装上的版本保留');
  });
  T('② 已安装版本防降级仍在；recordInstalledHighest 单调', () => {
    assert.strictEqual(updateSign.checkAntiRollback({ version: '0.4.6' },
      { currentVersion: '0.5.0', highestSeen: '0.5.0' }).ok, false);
    assert.strictEqual(updateSign.recordInstalledHighest({ installedVersion: '0.5.0', highestSeen: '0.4.5' }), '0.5.0');
    assert.strictEqual(updateSign.recordInstalledHighest({ installedVersion: '0.4.6', highestSeen: '0.5.0' }), '0.5.0');
  });
  T('② main：检查路径不落盘新版本，落盘只在安装提交点', () => {
    const main = src('app/main.js');
    const checkSeg = main.slice(main.indexOf('async function appCheckUpdate'), main.indexOf('function toastMsg'));
    assert.ok(!checkSeg.includes('persistInstalledHighest'), '检查路径不得落盘 highestSeen');
    assert.ok(checkSeg.includes('ar.highestSeen !== highestSeen'), '检查路径须对账自愈毒化文件');
    assert.ok((main.match(/persistInstalledHighest\(mu\.version\)/g) || []).length >= 2,
      'mac/win 安装提交点均须落盘');
  });

  // ---------- ③ legacy 清单 ----------
  const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
  const sign = j => { j.sig = crypto.sign(null, Buffer.from(updateSign.canonical(j)), privateKey).toString('base64'); return j; };
  const H = sha(big(1));
  T('③ legacy 无日期清单：兼容期内放行、sunset 后拒绝并显形迁移路径', () => {
    const legacy = sign({ version: '0.4.6', url: 'https://example.com/setup.exe', sha256: H, notes: 'n', page: 'p' });
    assert.strictEqual(updateSign.verify(legacy, { publicKey, now: updateSign.LEGACY_SUNSET - 1000 }), true);
    const after = updateSign.verifyDetailed(legacy, { publicKey, now: updateSign.LEGACY_SUNSET + 1000 });
    assert.strictEqual(after.ok, false);
    assert.strictEqual(after.legacy, true);
    assert.ok(/重签/.test(after.reason), '拒绝原因须显形迁移路径: ' + after.reason);
  });
  T('③ 带日期清单：有效期内放行，过期/残缺/超长有效期拒绝', () => {
    const now = Date.now();
    const okJ = sign({ version: '0.4.6', url: 'https://example.com/setup.exe', sha256: H,
      issuedAt: now, expiresAt: now + 180 * 86400000 });
    assert.strictEqual(updateSign.verify(okJ, { publicKey, now }), true);
    assert.strictEqual(updateSign.verify(okJ, { publicKey, now: now + 181 * 86400000 }), false, '过期须拒绝');
    const half = sign({ version: '0.4.6', url: 'https://example.com/setup.exe', sha256: H, issuedAt: now });
    assert.strictEqual(updateSign.verify(half, { publicKey, now }), false, '日期残缺须拒绝');
    const forever = sign({ version: '0.4.6', url: 'https://example.com/setup.exe', sha256: H,
      issuedAt: now, expiresAt: now + 10 * 365 * 86400000 });
    assert.strictEqual(updateSign.verify(forever, { publicKey, now }), false, '近乎永久有效须拒绝');
    // 篡改 expiresAt 延长有效期 → 签名失效
    assert.strictEqual(updateSign.verify({ ...okJ, expiresAt: now + 360 * 86400000 }, { publicKey, now }), false);
  });
  T('③ 生成侧切带过期格式（sign_update/sign_mac/check_release）', () => {
    const keyFile = path.join(tmp, 'private.pem');
    fs.writeFileSync(keyFile, privateKey.export({ type: 'pkcs8', format: 'pem' }));
    const { signManifest } = require('../tools/sign_update');
    const j = signManifest('0.4.6', 'https://example.com/setup.exe', H, keyFile, 'notes', 'page');
    assert.ok(j.issuedAt && j.expiresAt > j.issuedAt, 'sign_update 须产出 issuedAt/expiresAt');
    assert.strictEqual(updateSign.verify(j, { publicKey }), true, '新格式清单须过客户端验签');
    assert.ok(src('_tools/sign_mac_manifest.js').includes('issuedAt'), 'sign_mac 须带日期入签');
    assert.ok(src('_tools/check_release.js').includes('legacy 格式'), '发布预检须拒绝 legacy 清单');
  });

  // ---------- ④ publish 资产齐全 ----------
  T('④ 资产全集断言：齐全放行，缺件/0 字节拒绝', () => {
    const { checkReleaseAssets, MAC_BINARIES, MANIFESTS, WHISPER_WIN } = require('./check_release_assets');
    const dir = path.join(tmp, 'assets'); fs.mkdirSync(dir, { recursive: true });
    const all = [...MAC_BINARIES, ...MANIFESTS, ...WHISPER_WIN, 'bili-probe.exe',
      'SHA256SUMS.txt', 'SHA256SUMS-mac.txt', 'Keepsake-0.4.6-x64.dmg', 'Keepsake-0.4.6-arm64.dmg',
      'Keepsake-Setup-0.4.6.exe',
      'Keepsake-Extension-' + JSON.parse(src('extension/manifest.json')).version + '.zip'];
    for (const n of all) fs.writeFileSync(path.join(dir, n), 'x');
    // SUMS 双向校验（资产→条目+哈希一致）：条目须含安装包+插件 zip/双 dmg 且哈希为真
    const sumLine = n => require('crypto').createHash('sha256').update(fs.readFileSync(path.join(dir, n))).digest('hex') + '  ' + n + '\n';
    const writeSums = () => {
      fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'),
        sumLine('Keepsake-Setup-0.4.6.exe') + sumLine('Keepsake-Extension-' + JSON.parse(src('extension/manifest.json')).version + '.zip'));
      fs.writeFileSync(path.join(dir, 'SHA256SUMS-mac.txt'),
        sumLine('Keepsake-0.4.6-x64.dmg') + sumLine('Keepsake-0.4.6-arm64.dmg'));
    };
    writeSums();
    assert.strictEqual(checkReleaseAssets(dir).ok, true);
    // v0.5.0 回归：SHA 条目空格名与实际资产点号名不符 → 拒绝
    fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'), 'a'.repeat(64) + '  Keepsake Setup 0.4.6.exe\n');
    assert.strictEqual(checkReleaseAssets(dir).ok, false, 'SHA 条目与资产名不符须拒绝');
    writeSums();
    // 资产名含空格（GitHub 上传会改名）→ 拒绝
    fs.writeFileSync(path.join(dir, 'Keepsake Setup 0.4.6.exe'), 'x');
    assert.strictEqual(checkReleaseAssets(dir).ok, false, '资产名含空格须拒绝');
    fs.unlinkSync(path.join(dir, 'Keepsake Setup 0.4.6.exe'));
    assert.strictEqual(checkReleaseAssets(dir).ok, true);
    fs.unlinkSync(path.join(dir, 'whisper-macos-arm64'));
    const miss = checkReleaseAssets(dir);
    assert.strictEqual(miss.ok, false);
    assert.ok(miss.missing.includes('whisper-macos-arm64'));
    fs.writeFileSync(path.join(dir, 'whisper-macos-arm64'), '');
    assert.strictEqual(checkReleaseAssets(dir).ok, false, '0 字节资产视为缺失');
  });
  T('④ workflow：publish needs 全部资产 job，mac 引擎只产 artifact', () => {
    const rel = src('.github/workflows/release.yml');
    const gal = src('.github/workflows/gallery-dl-mac.yml');
    assert.ok(/needs:\s*\[build-win, build-mac, mac-engines\]/.test(rel), 'publish 须 needs mac-engines');
    assert.ok(!/mac-engines:[\s\S]{0,300}needs:\s*publish/.test(rel), 'mac-engines 不得后挂资产');
    assert.ok(!rel.includes('artifact_only'), 'mac-engines 不再传 artifact_only（构建恒 artifact）');
    assert.ok(rel.includes('check_release_assets.js dist-all'), '建 draft 前须资产断言');
    assert.ok(!/contents:\s*write/.test(gal), '构建 workflow 全程只读（v0.4.6 startup failure 防回归）');
    assert.ok(!gal.includes('gh release upload'), '挂 Release 步骤不得留在被调用的构建 workflow');
    assert.ok(gal.includes('dist-mac-engines'), 'artifact 模式须上传 dist-mac-engines');
  });

  console.log(`----\nbatch5: ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})();
