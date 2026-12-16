// P1 五条阻断测试（2026-12-12 v0.4.5 审查第一批）：
// ① 公众号 partial 待基线可推进：锚点建基线、后续新篇入队、恢复补中间篇、autoBackfill 不重复跑
// ② 引擎清单 pin：镜像伪造清单拒采信、签名优先、requireSig 不被 pin 替代、CI 生成 fail-closed
// ③ Mac 更新 arch：双架构选本机条目、单架构不一致/不明拒绝、arch 入签名
// ④ 多选可见集：组头全选只选可见、确认范围列明+隐藏项显形、网格选中态
// ⑤ 订阅↔归档组精确匹配：同名跨站/子串/双订阅歧义不自动认领，subId/handle 精确命中
'use strict';
const assert = require('assert');
const crypto = require('crypto');
const fs = require('fs');
const os = require('os');
const path = require('path');
const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
async function ok(name, fn) {
  try { await fn(); console.log('  PASS', name); pass++; }
  catch (e) { console.log('  FAIL', name, '::', e.message); fail++; }
}
const H = 'a'.repeat(64);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-p1v045-'));

(async () => {
  // ---------- ① 公众号 partial 待基线 ----------
  const subsFile = path.join(tmp, 'subs.json');
  fs.writeFileSync(subsFile, JSON.stringify([
    { id: 'w1', kind: 'weread', mpId: 'MP1', name: '新号', known: [], checked: 0, baselined: false, intervalMin: 30, autoBackfill: true },
    { id: 'w2', kind: 'weread', mpId: 'MP2', name: '存量卡住号', known: ['a1', 'b1'], checked: 4, baselined: false, baselinePending: true, intervalMin: 30 },
  ]));
  const subs = require('../app/lib/subs');
  subs.configure({ binDir: tmp, cookiePath: path.join(tmp, 'c.txt'), file: subsFile });
  const feed = id => ({ id, type: 'feed', text: id, url: 'https://mp.weixin.qq.com/s/' + id });
  const partial = (...ids) => { const a = ids.map(feed); a.partial = true; a.partialReason = '中间篇待补'; return a; };

  await ok('① partial 首检建锚点待基线（不下载、gap 显形），后续 partial 新篇入队不吞', async () => {
    const seen = [];
    subs.setWereadFetcher(async () => partial('a1'));
    let r = await subs.checkSub(subs.get('w1'), (s, it) => { seen.push(it.id); return true; });
    assert.strictEqual(r.baselined, false);
    assert.strictEqual(r.baselineGapPending, true);
    assert.deepStrictEqual(seen, [], '锚点篇是基线不下载');
    assert.strictEqual(subs.get('w1').baselineAnchorId, 'a1');
    // 第二轮 partial：新篇 b1 必须入队（旧实现被基线分支吞）
    subs.setWereadFetcher(async () => partial('b1'));
    r = await subs.checkSub(subs.get('w1'), (s, it) => { seen.push(it.id); return true; });
    assert.deepStrictEqual(seen, ['b1'], 'partial 期间新篇照常入队');
    assert.strictEqual(subs.get('w1').baselined, false, '仍待完整清单建基线');
    subs.markKnown('w1', ['b1']);
    // 第三轮 partial 同 cover：不重复入队
    r = await subs.checkSub(subs.get('w1'), (s, it) => { seen.push(it.id); return true; });
    assert.deepStrictEqual(seen, ['b1']);
  });
  await ok('① 接口恢复完整清单：锚点前中间篇补入队、锚点后历史只记 known、基线建成', async () => {
    const seen = [];
    // 完整窗：c1(新) mid1(中间) b1(已下) mid0(中间) a1(锚点) old1 old2(订阅前历史)
    subs.setWereadFetcher(async () => ['c1', 'mid1', 'b1', 'mid0', 'a1', 'old1', 'old2'].map(feed));
    const r = await subs.checkSub(subs.get('w1'), (s, it) => { seen.push(it.id); return true; });
    assert.deepStrictEqual(seen, ['c1', 'mid1', 'mid0'], '中间篇补齐、历史不下');
    assert.strictEqual(r.baselined, true);
    assert.ok(!r.baselineGapPending);
    const s = subs.get('w1');
    assert.ok(s.known.includes('old1') && s.known.includes('a1'), '历史进 known');
    assert.ok(!s.baselinePending && !s.baselineAnchorId, '待基线状态清除');
  });
  await ok('① 存量卡住订阅自愈：known 最早一条作锚点，恢复时补中间篇', async () => {
    const seen = [];
    subs.setWereadFetcher(async () => ['c1', 'mid1', 'b1', 'a1', 'old1'].map(feed));
    const r = await subs.checkSub(subs.get('w2'), (s, it) => { seen.push(it.id); return true; });
    assert.deepStrictEqual(seen, ['c1', 'mid1']);
    assert.strictEqual(r.baselined, true);
    subs.setWereadFetcher(null);
  });
  await ok('① autoBackfill 只在完整轮跑（partial 轮不重复回溯）', () => {
    const s = { autoBackfill: true };
    assert.strictEqual(subs.shouldRunAutoBackfill(s, { ok: true, partial: true }), false);
    assert.strictEqual(subs.shouldRunAutoBackfill(s, { ok: true }), true);
    assert.strictEqual(subs.shouldRunAutoBackfill({ autoBackfill: false }, { ok: true }), false);
    assert.strictEqual(subs.shouldRunAutoBackfill(s, { ok: false }), false);
    const main = require('./hermetic').readSrc('app/main.js');
    assert.ok(main.includes('subs.shouldRunAutoBackfill(real, r)'), 'main 回溯触发走闸');
    const html = require('./hermetic').readSrc(path.join(ROOT, 'app/index.html')) + require('./hermetic').readSrc(path.join(ROOT, 'app/ui.js')) + require('./hermetic').readSrc(path.join(ROOT, 'app/ui.css'))   ; // S5a
    assert.ok(html.includes('baselineGapPending') && html.includes('中间篇待补'), 'UI gap 显形');
  });

  // ---------- ② 引擎清单 pin ----------
  const mp = require('../app/lib/manifest_pin');
  const boot = require('../app/lib/engines_boot');
  const macManifest = { version: 'v1.32.22', x64: { asset: 'gallery-dl-macos-x64', sha256: H }, arm64: { asset: 'gallery-dl-macos-arm64', sha256: 'b'.repeat(64) } };
  const pins = { releaseTag: 'v0.4.5', manifests: { 'gallery-dl-mac.json': mp.manifestDigest('gallery-dl-mac.json', macManifest) } };
  await ok('② pin 一致采信、镜像伪造清单（哈希自洽）拒采信、无 pin 拒采信', async () => {
    assert.strictEqual(mp.verifyManifest('gallery-dl-mac.json', macManifest, { pins }).ok, true);
    const forged = JSON.parse(JSON.stringify(macManifest));
    forged.x64.sha256 = 'c'.repeat(64);   // 镜像换二进制并改清单哈希自洽
    const v = mp.verifyManifest('gallery-dl-mac.json', forged, { pins });
    assert.strictEqual(v.ok, false); assert.ok(/pin/.test(v.reason));
    assert.strictEqual(mp.verifyManifest('ffmpeg-mac.json', macManifest, { pins }).ok, false, '无 pin 未签名拒绝');
    // fetchManifestJson 全链：直连+镜像都给伪造清单 → 抛错不采信
    const url = 'https://github.com/guanyafei00/Keepsake/releases/download/v0.4.5/gallery-dl-mac.json';
    await assert.rejects(boot.fetchManifestJson(url, async () => ({ ok: true, json: async () => forged }), { pins }), /pin/);
    const j = await boot.fetchManifestJson(url, async () => ({ ok: true, json: async () => macManifest }), { pins });
    assert.strictEqual(j.version, 'v1.32.22');
  });
  await ok('② 签名优先于 pin；requireSig 时 pin 不替代签名；坏签名不回退 pin', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const updateSign = require('../app/lib/update_sign');
    const entries = { 'gallery-dl.exe': { version: '1', url: 'https://codeberg.org/x/gallery-dl.exe', sha256: H } };
    const signed = { version: '2026-12-12', issuedAt: Date.now(), expiresAt: Date.now() + 86400000, entries };
    signed.sig = crypto.sign(null, Buffer.from(updateSign.engineManifestCanonical(signed)), privateKey).toString('base64');
    // 无 pin 但签名有效 → 采信（签名清单不受 pin 约束）
    assert.strictEqual(mp.verifyManifest('engine-stable.json', signed, { pins: { manifests: {} }, publicKey }).ok, true);
    // requireSig + 只有 pin → 拒绝（requireSig 逻辑不破坏）
    const stablePins = { manifests: { 'engine-stable.json': mp.manifestDigest('engine-stable.json', { entries }) } };
    assert.strictEqual(mp.verifyManifest('engine-stable.json', { entries }, { pins: stablePins, requireSig: true }).ok, false);
    assert.strictEqual(mp.verifyManifest('engine-stable.json', { entries }, { pins: stablePins }).ok, true);
    // 带坏 sig 即使 pin 一致也拒绝
    const badSig = { entries, sig: Buffer.from('x'.repeat(64)).toString('base64') };
    assert.strictEqual(mp.verifyManifest('engine-stable.json', badSig, { pins: stablePins, publicKey }).ok, false);
  });
  await ok('② 随包 pin 文件与版本化基址；CI 生成脚本齐全才出货', () => {
    assert.ok(/^v\d+\.\d+\.\d+$/.test(mp.PINS.releaseTag), 'pin releaseTag 版本化');
    assert.strictEqual(mp.releaseBase(), 'https://github.com/guanyafei00/Keepsake/releases/download/' + mp.PINS.releaseTag);
    assert.ok(!mp.releaseBase().includes('latest'), '不走 latest');
    for (const n of ['bili-probe-win.json', 'whisper-win.json', 'engine-stable.json'])
      assert.ok(/^[0-9a-f]{64}$/.test(mp.PINS.manifests[n] || ''), n + ' 仓库 pin 已填');
    const gen = require('../_tools/gen_manifest_pins');
    const dir = path.join(tmp, 'mf'); fs.mkdirSync(dir);
    assert.throws(() => gen.generate({ tag: 'v0.4.5', dir, out: path.join(tmp, 'p.json') }), /缺失/, '清单不全 fail-closed');
    for (const n of gen.MANIFESTS) fs.writeFileSync(path.join(dir, n), JSON.stringify(macManifest));
    const out = gen.generate({ tag: 'v0.4.5', dir, out: path.join(tmp, 'p.json') });
    assert.strictEqual(Object.keys(out.manifests).length, 8);
    const rel = fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8');
    assert.strictEqual((rel.match(/gen_manifest_pins\.js/g) || []).length, 2, '双 build job 打包前生成 pin');
    const gal = fs.readFileSync(path.join(ROOT, '.github/workflows/gallery-dl-mac.yml'), 'utf8');
    assert.ok(!/^\s+schedule:/m.test(gal), '月度重建停用（不覆盖已发布 pin 资产）');
  });

  // ---------- ③ Mac 更新 arch ----------
  const updateSign = require('../app/lib/update_sign');
  await ok('③ 双架构清单按本机 arch 选条目，缺条目拒绝显形', () => {
    const j = { version: '0.4.6', builds: {
      arm64: { url: 'https://example.com/Keepsake-0.4.6-arm64.dmg', sha256: H },
      x64: { url: 'https://example.com/Keepsake-0.4.6-x64.dmg', sha256: 'b'.repeat(64) } } };
    assert.strictEqual(updateSign.selectUpdateBuild(j, 'arm64').sha256, H);
    assert.strictEqual(updateSign.selectUpdateBuild(j, 'x64').sha256, 'b'.repeat(64));
    const onlyArm = { version: '0.4.6', builds: { arm64: j.builds.arm64 } };
    const r = updateSign.selectUpdateBuild(onlyArm, 'x64');
    assert.strictEqual(r.ok, false); assert.ok(/x64/.test(r.reason));
    const swapped = { version: '0.4.6', builds: { x64: { url: 'https://example.com/Keepsake-0.4.6-arm64.dmg', sha256: H } } };
    assert.strictEqual(updateSign.selectUpdateBuild(swapped, 'x64').ok, false, '条目指错架构包拒绝');
  });
  await ok('③ 单架构清单 arch 不一致/不明拒绝，universal 与文件名推断放行', () => {
    const arm = { version: '0.4.6', arch: 'arm64', url: 'https://example.com/Keepsake-0.4.6-arm64.dmg', sha256: H };
    assert.strictEqual(updateSign.selectUpdateBuild(arm, 'arm64').ok, true);
    const r = updateSign.selectUpdateBuild(arm, 'x64');
    assert.strictEqual(r.ok, false); assert.ok(/不一致/.test(r.reason));
    const legacy = { version: '0.4.6', url: 'https://example.com/Keepsake-0.4.6-x64.dmg', sha256: H };
    assert.strictEqual(updateSign.selectUpdateBuild(legacy, 'x64').ok, true, '旧清单靠文件名推断');
    assert.strictEqual(updateSign.selectUpdateBuild(legacy, 'arm64').ok, false);
    const opaque = { version: '0.4.6', url: 'https://example.com/download?id=1', sha256: H };
    assert.strictEqual(updateSign.selectUpdateBuild(opaque, 'arm64').ok, false, '架构不明 fail-closed');
    const uni = { version: '0.4.6', arch: 'universal', url: 'https://example.com/Keepsake-0.4.6-universal.dmg', sha256: H };
    assert.strictEqual(updateSign.selectUpdateBuild(uni, 'x64').ok, true);
    assert.strictEqual(updateSign.selectUpdateBuild(legacy, null).ok, true, 'win 不做 arch 闸');
  });
  await ok('③ arch/builds 入签名（改 arch 验签失败），旧清单 canonical 不变', () => {
    const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519');
    const j = { version: '0.4.6', arch: 'arm64', url: 'https://example.com/Keepsake-0.4.6-arm64.dmg', sha256: H, notes: '', page: '' };
    j.sig = crypto.sign(null, Buffer.from(updateSign.canonical(j)), privateKey).toString('base64');
    assert.strictEqual(updateSign.verify(j, { publicKey }), true);
    assert.strictEqual(updateSign.verify({ ...j, arch: 'x64' }, { publicKey }), false, '篡改 arch 验签失败');
    const dual = { version: '0.4.6', notes: '', page: '', builds: { arm64: { url: j.url, sha256: H }, x64: { url: 'https://example.com/Keepsake-0.4.6-x64.dmg', sha256: 'b'.repeat(64) } } };
    dual.sig = crypto.sign(null, Buffer.from(updateSign.canonical(dual)), privateKey).toString('base64');
    assert.strictEqual(updateSign.verify(dual, { publicKey }), true);
    const tampered = JSON.parse(JSON.stringify(dual)); tampered.builds.x64.sha256 = H;
    assert.strictEqual(updateSign.verify(tampered, { publicKey }), false);
    const legacy = { version: '0.4.6', url: 'https://example.com/setup.exe', sha256: H, notes: 'n', page: 'p' };
    legacy.sig = crypto.sign(null, Buffer.from(`0.4.6|${legacy.url}|${H}|n|p`), privateKey).toString('base64');
    assert.strictEqual(updateSign.verify(legacy, { publicKey }), true, 'legacy canonical 兼容');
    const main = require('./hermetic').readSrc('app/main.js');
    assert.ok(main.includes("selectUpdateBuild(j, process.platform === 'darwin' ? process.arch : null)"), 'main 客户端 arch 闸');
    const signTool = fs.readFileSync(path.join(ROOT, '_tools/sign_mac_manifest.js'), 'utf8');
    assert.ok(signTool.includes('--arm64-url') && signTool.includes('--x64-url'), '生成侧双架构条目');
  });

  // ---------- ④⑤ 渲染层纯函数（从 index.html 抽取） ----------
  const html = require('./hermetic').readSrc(path.join(ROOT, 'app/index.html')) + require('./hermetic').readSrc(path.join(ROOT, 'app/ui.js')) + require('./hermetic').readSrc(path.join(ROOT, 'app/ui.css'))   ; // S5a
  const extractFn = (name, endMarker) => {
    const start = html.indexOf('function ' + name + '(');
    assert.ok(start >= 0, 'index.html 缺函数 ' + name);
    const end = html.indexOf(endMarker, start);
    assert.ok(end > start, name + ' 结束标记缺失');
    return html.slice(start, end);
  };
  await ok('④ 组头全选只选可见集（筛选/上限外不选）', () => {
    const fn = eval(extractFn('libVisibleSelectPaths', '\n}\nfunction libGroupSelectAll') + '\n}\nlibVisibleSelectPaths;');
    const visible = [
      { g: { uploader: '甲', site: 'bilibili' }, f: { path: '/a/1' } },
      { g: { uploader: '甲', site: 'bilibili' }, f: { path: '/a/2' } },
      { g: { uploader: '乙', site: 'x' }, f: { path: '/b/1' } },
    ];
    assert.deepStrictEqual(fn('甲', visible), ['/a/1', '/a/2']);
    assert.deepStrictEqual(fn('丙', visible), []);
    assert.ok(html.includes('libVisibleItems = shown'), '可见集锚点随渲染刷新');
    assert.ok(!html.includes('libraryItems().filter(it => (it.g.uploader'), '全选不再按全量选');
  });
  await ok('④ 删除确认范围列明构成 + 不可见项显形；网格选中态', () => {
    const fn = eval(extractFn('libSelScopeText', '\n}\nfunction clearLibSel') + '\n}\nlibSelScopeText;');
    const items = [
      { g: { uploader: '甲', site: 'bilibili' }, f: { path: '/a/1' } },
      { g: { uploader: '甲', site: 'bilibili' }, f: { path: '/a/2' } },
      { g: { uploader: '乙', site: 'x' }, f: { path: '/b/1' } },
    ];
    const text = fn(['/a/1', '/a/2', '/b/1'], items, ['/a/1', '/a/2']);
    assert.ok(text.includes('甲（bilibili） ×2') && text.includes('乙（x） ×1'), text);
    assert.ok(/1 项不在当前展示范围内/.test(text), '隐藏项显形: ' + text);   // 夜审计③ 文案含折叠口径
    assert.ok(html.includes("lib-card${libSelSet.has(f.path)?' sel':''}"), '网格卡 sel 类');
    assert.ok(html.includes('lib-card__sel') && html.includes('.lib-card.sel'), '网格复选框+选中样式');
    assert.ok(html.includes("closest('.ks-row, .lcard, .lib-card')"), '网格勾选同步选中态');
  });
  await ok('⑤ 精确匹配：subId/handle/同名唯一命中，跨站同名与子串不认领', () => {
    const src = extractFn('subSiteKeys', '\n}\n// 作者 handle') + '\n}\n'
      + extractFn('authorHandleFromUrl', '\n}\n// 精确匹配') + '\n}\n'
      + extractFn('matchGroupForSub', '\n}\nfunction findGroupForSub') + '\n}\nmatchGroupForSub;';
    const match = eval(src);
    const G = (site, uploader, files = []) => ({ site, uploader, key: site + '|' + uploader, fileCount: files.length, files });
    const groups = [
      G('bilibili', '同名作者', [{ src: { subId: 's-bili' } }]),
      G('twitter', '同名作者', [{ src: { url: 'https://x.com/someone/status/1' } }]),
      G('bilibili', '同名作者的粉丝'),
      G('youtube', '频道甲'),
    ];
    // subId 权威
    assert.strictEqual(match({ id: 's-bili', name: '改名了', kind: 'bilibili' }, groups, []).group.key, 'bilibili|同名作者');
    // 同名跨站：站点兼容消歧
    assert.strictEqual(match({ id: 's1', name: '同名作者', kind: 'x', url: 'https://x.com/someone' }, groups, []).group.key, 'twitter|同名作者');
    assert.strictEqual(match({ id: 's2', name: '同名作者', kind: 'bilibili', url: 'https://space.bilibili.com/123' }, groups, []).group.key, 'bilibili|同名作者');
    // 站点不明同名两组 → 歧义不自动匹配
    const amb = match({ id: 's3', name: '同名作者', kind: 'gdl', url: 'https://example.com/u' }, groups, []);
    assert.strictEqual(amb.group, null); assert.strictEqual(amb.ambiguous.length, 2);
    // 子串包含不再匹配
    assert.strictEqual(match({ id: 's4', name: '同名', kind: 'bilibili' }, groups, []).group, null);
    assert.strictEqual(match({ id: 's5', name: '同名作者的粉丝团', kind: 'bilibili' }, groups, []).group, null);
    // handle 精确（目录名≠订阅名也能认，handle 不一致排除）
    assert.strictEqual(match({ id: 's6', name: '显示名', kind: 'x', url: 'https://x.com/someone' }, groups, []).group.key, 'twitter|同名作者');
    assert.strictEqual(match({ id: 's7', name: '同名作者', kind: 'x', url: 'https://x.com/other' }, groups, []).group, null);
    // 双订阅同名同站 → 歧义
    const subA = { id: 'sA', name: '频道甲', kind: 'youtube' };
    const subB = { id: 'sB', name: '频道甲', kind: 'youtube' };
    assert.strictEqual(match(subA, groups, [subA]).group.key, 'youtube|频道甲');
    const rival = match(subA, groups, [subA, subB]);
    assert.strictEqual(rival.group, null); assert.strictEqual(rival.ambiguous.length, 1);
    assert.ok(!html.includes('gu.includes(nm)'), '模糊包含匹配已删除');
    assert.ok(html.includes('同名归档组 · 请选择'), '歧义显形选组');
  });

  console.log(`\n=== p1-v045: ${pass} PASS / ${fail} FAIL ===`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(2); });
