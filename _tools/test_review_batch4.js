// 审查第四批 8 条阻断测试：CI 并发死锁/公众号回溯完成判定/迁移包 proxy
// 恒空/导入敏感披露+updateUrl https/direct payload 指纹去重/jsonfile
// degraded 显形与恢复/引擎迁移完成标记+5s 探测/NAT64·6to4·Teredo 嵌入段。
// 确定性离线。
'use strict';
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const read = p => require('./hermetic').readSrc(p);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-review4-'));
let pass = 0;
function ok(name, fn) { fn(); pass++; console.log('PASS', name); }
async function aok(name, fn) { await fn(); pass++; console.log('PASS', name); }
const big = p => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(600 * 1024, 'x')); };

(async () => {
  // ---------- 1 P1 concurrency 死锁 ----------
  ok('P1 gallery-dl-mac 只留 job 级 concurrency、check_workflows 断言同组死锁', () => {
    const gal = read('.github/workflows/gallery-dl-mac.yml');
    assert.ok(!/^concurrency:/m.test(gal), '顶层 concurrency 已删');
    assert.ok(/^ {4}concurrency:\n {6}group: gallery-dl-mac-assets-/m.test(gal), 'job 级按 tag 分组保留');
    const chk = read('_tools/check_workflows.js');
    assert.ok(/顶层与 job 层 concurrency 组名相同/.test(chk), '门禁含同组断言');
    // 负例：把顶层同组块加回去，门禁必须红
    const root = path.join(tmp, 'gate-conc');
    fs.mkdirSync(path.join(root, '_tools'), { recursive: true });
    fs.mkdirSync(path.join(root, '.github/workflows'), { recursive: true });
    fs.mkdirSync(path.join(root, '.github/requirements'), { recursive: true });
    fs.copyFileSync(path.join(ROOT, '_tools/check_workflows.js'), path.join(root, '_tools/check_workflows.js'));
    for (const f of ['gallery-dl-mac.yml', 'gallery-dl-mac-assets.yml', 'release.yml', 'test.yml'])
      fs.copyFileSync(path.join(ROOT, '.github/workflows', f), path.join(root, '.github/workflows', f));
    fs.copyFileSync(path.join(ROOT, '.github/requirements/pyinstaller-macos.txt'), path.join(root, '.github/requirements/pyinstaller-macos.txt'));
    const good = spawnSync(process.execPath, [path.join(root, '_tools/check_workflows.js')], { encoding: 'utf8' });
    assert.strictEqual(good.status, 0, '未变异应绿: ' + good.stderr);
    const galPath = path.join(root, '.github/workflows/gallery-dl-mac.yml');
    const mutated = fs.readFileSync(galPath, 'utf8').replace('\njobs:',
      "\nconcurrency:\n  group: gallery-dl-mac-assets-${{ inputs.release_tag || 'latest' }}\n  cancel-in-progress: false\n\njobs:");
    fs.writeFileSync(galPath, mutated);
    const bad = spawnSync(process.execPath, [path.join(root, '_tools/check_workflows.js')], { encoding: 'utf8' });
    assert.strictEqual(bad.status, 1, '顶层+job 同组变异必须红');
    assert.ok(/concurrency/.test(bad.stderr + bad.stdout), '红因指向 concurrency');
  });

  // ---------- 2 P2 公众号回溯完成判定 ----------
  ok('P2 parsePublishPage 空 rawList 按末页 ok、main reachedEnd 显式标志', () => {
    const mp = require('../app/lib/mpadmin');
    const empty = mp.parsePublishPage({ base_resp: { ret: 0 }, publish_page: JSON.stringify({ total_count: 42, publish_list: [] }) });
    assert.strictEqual(empty.ok, true, '空列表+total>0 是末页不是 parse 错');
    assert.deepStrictEqual(empty.items, []);
    assert.strictEqual(empty.total, 42);
    assert.strictEqual(empty.rawCount, 0);
    // 有原始条目却解析不出仍判形态异常（防改版误标完成不回退）
    const badShape = mp.parsePublishPage({ base_resp: { ret: 0 }, publish_page: JSON.stringify({ total_count: 1, publish_list: [{ publish_info: '{"foo":1}' }] }) });
    assert.strictEqual(badShape.ok, false, '非空列表解析为空仍中止');
    const main = read('app/main.js') + read('app/lib/ipc_backfill.js') + read('app/lib/ipc_settings.js');   // S3 B1
    assert.ok(/reachedEnd: false/.test(main), 'st 带 reachedEnd 标志');
    assert.ok((main.match(/st\.reachedEnd = true; break;/g) || []).length >= 3, '空页/total 到顶/短页 break 均置位');
    assert.ok(/const finished = !st\.paused && !st\.pageOffset && \(st\.reachedEnd \|\|/.test(main), 'finished 以 reachedEnd 为据');
  });

  // ---------- 3 P2 迁移包 proxy 恒空 ----------
  ok('P2 collect 读内存明文 proxy 再 strip 凭据、无明文时 warning 明示', () => {
    const backup = require('../app/lib/backup');
    const dir = path.join(tmp, 'backup-proxy'); fs.mkdirSync(dir, { recursive: true });
    const sf = path.join(dir, 'settings.json'), suf = path.join(dir, 'subs.json');
    fs.writeFileSync(sf, JSON.stringify({ proxy: 'enc:v1:deadbeef', outDir: '/tmp/x' }));
    fs.writeFileSync(suf, '[]');
    const withLive = backup.collect({ settingsFile: sf, subsFile: suf, liveSettings: { proxy: 'http://user:pass@127.0.0.1:7890', outDir: '/tmp/x' } });
    assert.strictEqual(withLive.ok, true);
    assert.ok(withLive.bundle.settings.proxy.includes('127.0.0.1:7890'), 'proxy 地址随包（不再恒空）: ' + withLive.bundle.settings.proxy);
    assert.ok(!withLive.bundle.settings.proxy.includes('pass'), '凭据已 strip 不随包');
    assert.ok(/代理账号密码不随包/.test(withLive.warning || ''), '凭据剥除 warning 明示');
    const noLive = backup.collect({ settingsFile: sf, subsFile: suf });
    assert.strictEqual(noLive.bundle.settings.proxy, '', '无内存明文时密文不随包');
    assert.ok(/proxy 为空/.test(noLive.warning || ''), 'proxy 丢弃 warning 明示不静默');
    assert.ok(/liveSettings: settings\.get\(\)/.test(read('app/main.js')), 'main 导出传内存明文');
  });

  // ---------- 4 P2 导入披露 + updateUrl https ----------
  await aok('P2 敏感设置预览新旧值、updateUrl 非 https 拒绝导入', async () => {
    const backup = require('../app/lib/backup');
    const pv = backup.sensitiveImportPreview(
      { proxy: 'http://u:p@10.0.0.2:8080', updateUrl: 'https://evil.example/u.json', bridgeOn: true, mcpOn: true, autoStart: true, clipboardWatch: true, cookieBrowser: 'chrome', outDir: '/x' },
      { proxy: 'http://127.0.0.1:7890', updateUrl: '', bridgeOn: false, mcpOn: false, autoStart: false, clipboardWatch: false, cookieBrowser: '' });
    assert.deepStrictEqual(pv.map(x => x.key), ['proxy', 'updateUrl', 'bridgeOn', 'mcpOn', 'autoStart', 'clipboardWatch', 'cookieBrowser'], '七项全披露');
    const proxyLine = pv.find(x => x.key === 'proxy');
    assert.ok(proxyLine.to.includes('10.0.0.2:8080') && !proxyLine.to.includes(':p@'), 'proxy 新值露地址不露凭据');
    assert.strictEqual(pv.find(x => x.key === 'bridgeOn').from, '关');
    assert.strictEqual(pv.find(x => x.key === 'bridgeOn').to, '开');
    assert.strictEqual(backup.sensitiveImportPreview({}, { bridgeOn: true }).length, 0, '包内未带不披露');
    assert.ok(/sensitiveImportPreview\(bs, settings\.get\(\)\)/.test(read('app/main.js')), '确认框接预览');

    let applied = null;
    const out = await backup.apply(
      { app: 'Keepsake', bundleVersion: 2, settings: { updateUrl: 'http://evil.example/u.json' }, subs: [] },
      { settingsSetter: async patch => { applied = patch; return {}; }, subsAdd: () => ({ ok: true }), subsUrls: [] });
    assert.ok(!applied || applied.updateUrl === undefined, 'http updateUrl 不落盘');
    assert.ok(out.errors.some(e => /updateUrl: 非 https/.test(e)), '拒绝显形');
    let applied2 = null;
    await backup.apply(
      { app: 'Keepsake', bundleVersion: 2, settings: { updateUrl: 'http://localhost:8080/u.json' }, subs: [] },
      { settingsSetter: async patch => { applied2 = patch; return {}; }, subsAdd: () => ({ ok: true }), subsUrls: [] });
    assert.strictEqual(applied2.updateUrl, 'http://localhost:8080/u.json', 'localhost http 例外放行');
    // settings 层写入校验：坏值保留旧值、存量坏值洗空
    const settings = require('../app/lib/settings');
    const sdir = path.join(tmp, 'settings-url'); fs.mkdirSync(sdir, { recursive: true });
    const sfile = path.join(sdir, 'settings.json');
    fs.writeFileSync(sfile, JSON.stringify({ updateUrl: 'http://evil.example/u.json' }));
    settings.configure({ file: sfile, defaultOutDir: sdir });
    assert.strictEqual(settings.get().updateUrl, '', '存量 http updateUrl 洗空回预置源');
    settings.set({ updateUrl: 'https://example.com/u.json' });
    settings.set({ updateUrl: 'http://evil.example/u.json' });
    assert.strictEqual(settings.get().updateUrl, 'https://example.com/u.json', '写入坏值保留旧值');
  });

  // ---------- 5 P2 direct payload 指纹 ----------
  ok('P2 sameDownloadIntent 纳入 payload 指纹、不同载荷各建任务', () => {
    const q = require('../app/lib/queue');
    const p1 = { site: 'xiaohongshu', kind: 'images', directUrls: ['https://cdn.example/a.jpg', 'https://cdn.example/b.jpg'] };
    const p1Reordered = { kind: 'images', directUrls: ['https://cdn.example/a.jpg', 'https://cdn.example/b.jpg'], site: 'xiaohongshu' };
    const p2 = { site: 'xiaohongshu', kind: 'images', directUrls: ['https://cdn.example/a.jpg', 'https://cdn.example/c.jpg'] };
    assert.strictEqual(q.directPayloadFingerprint(p1), q.directPayloadFingerprint(p1Reordered), '键序无关');
    assert.notStrictEqual(q.directPayloadFingerprint(p1), q.directPayloadFingerprint(p2), '载荷不同指纹不同');
    assert.strictEqual(q.sameDownloadIntent({ engine: 'direct', _directPayload: p1 }, { engine: 'direct', _directPayload: p1Reordered }), true, '同载荷去重');
    assert.strictEqual(q.sameDownloadIntent({ engine: 'direct', _directPayload: p1 }, { engine: 'direct', _directPayload: p2 }), false, '异载荷不同意图');
    assert.strictEqual(q.sameDownloadIntent({ engine: 'direct', _directPayload: p1 }, { engine: 'direct' }), false, '有载荷 vs 无载荷不同意图');
    assert.strictEqual(q.sameDownloadIntent({ engine: 'direct', _directFingerprint: q.directPayloadFingerprint(p1) }, { engine: 'direct', _directPayload: p2 }), false, '恢复任务靠落盘指纹比对');
    const queue = new q.DownloadQueue(() => {});
    const url = 'https://cdn.example/a.jpg';
    const t1 = queue.add(url, { engine: 'direct', _directPayload: p1 });
    const t2 = queue.add(url, { engine: 'direct', _directPayload: p2 });
    assert.ok(t1.id !== t2.id && !t2.duplicate, '同 URL 异载荷各建任务');
    const t3 = queue.add(url, { engine: 'direct', _directPayload: p1Reordered });
    assert.strictEqual(t3.duplicate, true, '同载荷仍 duplicate');
    const snap = queue.snapshot().find(x => x.id === t1.id);
    assert.strictEqual(snap._directPayload, undefined, '载荷本体不入快照');
    assert.strictEqual(snap._directFingerprint, q.directPayloadFingerprint(p1), '指纹随快照落盘');
  });

  // ---------- 6 P2 degraded 显形与恢复 ----------
  ok('P2 degraded 注册表显形、恢复 .bak 另存 .bad、重启前写保护保持', () => {
    const jf = require('../app/lib/jsonfile');
    // 陈旧 .bak 场景：主损坏、bak 陈旧 → degraded；恢复走 .bak 并保留现场
    const f = path.join(tmp, 'deg-stale.json');
    fs.writeFileSync(f, '{corrupt');
    fs.writeFileSync(f + '.bak', JSON.stringify({ old: true }));
    const past = new Date(Date.now() - 86400000);
    fs.utimesSync(f + '.bak', past, past);
    const r = jf.readJsonEx(f, { fresh: true });
    assert.strictEqual(r.staleBak, true);
    assert.ok(jf.isDegraded(f), 'degraded 阻止保存');
    const listed = jf.degradedFiles().find(x => x.file === path.resolve(f));
    assert.ok(listed && /陈旧/.test(listed.reason) && listed.state === 'blocked', '注册表显形原因+状态');
    assert.throws(() => jf.atomicWrite(f, '{}'), /只读保护/, '恢复前保存被拒');
    const rec = jf.recoverDegraded(f);
    assert.strictEqual(rec.ok, true, '恢复成功: ' + JSON.stringify(rec));
    assert.strictEqual(rec.action, 'restored-bak');
    assert.strictEqual(rec.needRestart, true);
    assert.deepStrictEqual(JSON.parse(fs.readFileSync(f, 'utf8')), { old: true }, '主文件恢复为 .bak 内容');
    assert.ok(fs.existsSync(f + '.bak'), '.bak 保留');
    assert.throws(() => jf.atomicWrite(f, '{"fresh":true}'), /只读保护/, '重启前写保护保持，fallback 不覆盖恢复数据');
    const after = jf.degradedFiles().find(x => x.file === path.resolve(f));
    assert.strictEqual(after.state, 'recovered-pending-restart', '状态显形待重启');
    assert.strictEqual(jf.recoverDegraded(f).ok, true, '重复恢复幂等');

    // IO 错误场景（目录当文件）：恢复不了如实报错、保持 blocked
    const dirAsFile = path.join(tmp, 'deg-dir'); fs.mkdirSync(dirAsFile);
    const r2 = jf.readJsonEx(dirAsFile, {});
    assert.ok(r2.error && jf.isDegraded(dirAsFile), 'IO 错误进 degraded');
    const rec2 = jf.recoverDegraded(dirAsFile);
    assert.strictEqual(rec2.ok, false, '主+bak 均不可读恢复失败');
    assert.ok(/只读保护保持/.test(rec2.reason), '失败原因明示');
    assert.strictEqual(jf.degradedFiles().find(x => x.file === path.resolve(dirAsFile)).state, 'blocked');

    // UI 透传链：settings DTO → 横幅 → IPC 处置入口
    assert.ok(/degradedFiles/.test(read('app/lib/settings.js')), 'publicGet 透传 degradedFiles');
    assert.ok(/degradedBanner/.test(read('app/index.html') + read('app/ui.js')) && /recoverDegradedUi/.test(read('app/index.html') + read('app/ui.js')), '设置页横幅+处置按钮');
    assert.ok(/settings:recoverDegraded/.test(read('app/main.js') + read('app/lib/ipc_settings.js')) && /recoverDegraded/.test(read('app/preload.js')), 'IPC 恢复入口接通');
  });

  // ---------- 7 P3 引擎迁移标记 + 5s ----------
  ok('P3 迁移完成标记跳过同步探测、指纹变化重查、探测 timeout 5s', () => {
    const eb = require('../app/lib/engines_boot');
    assert.ok(/timeout: 5000/.test(read('app/lib/engines_boot.js')), '同步探测 timeout 降 5s');
    assert.ok(!/timeout: 30000/.test(read('app/lib/engines_boot.js')), '无 30s 同步探测残留');
    const from = path.join(tmp, 'mig7-from'), to = path.join(tmp, 'mig7-to');
    big(path.join(from, 'gallery-dl.exe')); big(path.join(to, 'gallery-dl.exe'));
    let probes = 0;
    const probe = () => { probes++; return '1.32.0'; };
    let moved = eb.migrateBundledEngines({ fromDir: from, toDir: to, platform: 'win32', probeVersion: probe });
    assert.deepStrictEqual(moved, [], '等版不覆盖');
    assert.ok(probes > 0, '首轮真探测');
    assert.ok(fs.existsSync(path.join(to, eb.MIGRATE_MARKER)), '完成标记落盘');
    probes = 0;
    moved = eb.migrateBundledEngines({ fromDir: from, toDir: to, platform: 'win32', probeVersion: probe });
    assert.deepStrictEqual(moved, []);
    assert.strictEqual(probes, 0, '指纹未变跳过同步探测');
    const t = new Date(Date.now() + 60000);
    fs.utimesSync(path.join(from, 'gallery-dl.exe'), t, t);   // 模拟安装目录换新版
    moved = eb.migrateBundledEngines({ fromDir: from, toDir: to, platform: 'win32', probeVersion: () => { probes++; return '1.33.0'; } });
    assert.ok(probes > 0, '指纹变化重查');
  });

  // ---------- 8 P3 NAT64/6to4/Teredo ----------
  ok('P3 isPrivateIPv6 判定 NAT64/6to4/Teredo 嵌入段', () => {
    const ng = require('../app/lib/netguard');
    // NAT64 well-known 64:ff9b::/96 嵌入私网拒、公网放行
    assert.strictEqual(ng.isPrivateIPv6('64:ff9b::a9fe:a9fe'), true, 'NAT64 嵌入 169.254.169.254 拒');
    assert.strictEqual(ng.isPrivateIPv6('64:ff9b::c0a8:101'), true, 'NAT64 嵌入 192.168.1.1 拒');
    assert.strictEqual(ng.isPrivateIPv6('64:ff9b::808:808'), false, 'NAT64 嵌入 8.8.8.8 放行');
    assert.strictEqual(ng.isPrivateIPv6('64:ff9b:1::808:808'), true, 'NAT64 local-use 整段拒');
    // 6to4 2002::/16
    assert.strictEqual(ng.isPrivateIPv6('2002:a9fe:a9fe::1'), true, '6to4 嵌入 169.254.169.254 拒');
    assert.strictEqual(ng.isPrivateIPv6('2002:7f00:1::1'), true, '6to4 嵌入 127.0.0.1 拒');
    assert.strictEqual(ng.isPrivateIPv6('2002:808:808::1'), false, '6to4 嵌入 8.8.8.8 放行');
    // Teredo 2001:0000::/32：服务器段 + 客户端取反段
    assert.strictEqual(ng.isPrivateIPv6('2001:0:a9fe:a9fe:0:0:0:0'), true, 'Teredo 服务器 169.254.169.254 拒');
    // 客户端 127.0.0.1 取反 = 0x80fffffe → 80ff:fffe
    assert.strictEqual(ng.isPrivateIPv6('2001:0:808:808:0:0:80ff:fffe'), true, 'Teredo 客户端取反 127.0.0.1 拒');
    // 客户端 8.8.8.8 取反 = 0xf7f7f7f7
    assert.strictEqual(ng.isPrivateIPv6('2001:0:808:808:0:0:f7f7:f7f7'), false, 'Teredo 双公网放行');
    // 既有判定不回退
    assert.strictEqual(ng.isPrivateIPv6('::ffff:192.168.1.1'), true, 'mapped 私网仍拒');
    assert.strictEqual(ng.isPrivateIPv6('2606:4700:4700::1111'), false, '公网 v6 仍放行');
    assert.strictEqual(ng.normalizeMediaUrl('https://[64:ff9b::a9fe:a9fe]/x.mp4'), null, '直链闸同口径拒 NAT64 元数据地址');
  });

  console.log(`\nreview-batch4: ${pass} 组全过`);
})().catch(e => { console.error(e); process.exit(1); });
