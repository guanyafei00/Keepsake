// 复审第三批 P3 阻断测试（15 条）：登录快照竞态/剪贴板权限/引擎迁移比版本/
// 陈旧 .bak/探活假阴性/CI 并发与资产交换/去重意图/取消等进程死透/observe
// 去重计数/textindex 自愈/导出体积/cleanUrl 变体/addUrls 清空/secretErrors
// 展示/导入 ui partial + library 深度标记与 UI 提示。确定性离线。
'use strict';
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const ROOT = path.join(__dirname, '..');
const HM = require('./hermetic');
const read = p => require('./hermetic').readSrc(p);
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-reaudit3-'));
let pass = 0;
function ok(name, fn) { fn(); pass++; console.log('PASS', name); }
async function aok(name, fn) { await fn(); pass++; console.log('PASS', name); }
const big = p => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, Buffer.alloc(600 * 1024, 'x')); };

(async () => {
  // ---------- 1 B站登录快照竞态 ----------
  const login = require('../app/lib/login');
  ok('P3 登录快照：仅续期不误报、快照闸防竞态', () => {
    const snap = login.sessSnapshot([{ name: 'SESSDATA', value: 'old', expirationDate: 100 }, { name: 'DedeUserID', value: '1', expirationDate: 100 }]);
    assert.strictEqual(login.sessChanged(snap, [{ name: 'SESSDATA', value: 'old', expirationDate: 999 }, { name: 'DedeUserID', value: '1', expirationDate: 999 }]), false, '仅过期时刻续期不算新登录');
    assert.strictEqual(login.sessChanged(snap, [{ name: 'SESSDATA', value: 'new', expirationDate: 100 }]), true, '新凭证值触发');
    assert.ok(read('app/lib/login.js').includes('if (!snapshotReady) return;'), '轮询等快照落定');
  });

  // ---------- 2 权限全拒误伤剪贴板 ----------
  const guard = require('../app/lib/session_guard');
  ok('P3 权限闸：放行剪贴板写、仍拒读与其余权限', () => {
    assert.strictEqual(guard.isAllowedPermission('clipboard-sanitized-write', 'https://www.douyin.com/video/1'), true, '受控站 origin 放行');
    assert.strictEqual(guard.isAllowedPermission('clipboard-sanitized-write', 'https://evil.example/'), false, 'P3 第六批：外部 origin 拒');
    assert.strictEqual(guard.isAllowedPermission('clipboard-sanitized-write'), false, 'P3 第六批：无 origin 拒');
    assert.strictEqual(guard.isAllowedPermission('clipboard-read'), false);
    assert.strictEqual(guard.isAllowedPermission('media'), false);
    assert.strictEqual(guard.isAllowedPermission('geolocation'), false);
    let reqHandler, checkHandler;
    guard.denySessionPermissions({
      setPermissionRequestHandler: fn => { reqHandler = fn; },
      setPermissionCheckHandler: fn => { checkHandler = fn; },
    });
    let granted = null; reqHandler(null, 'clipboard-sanitized-write', v => { granted = v; }, { requestingUrl: 'https://www.xiaohongshu.com/explore/1' });
    assert.strictEqual(granted, true, 'request 放行受控站复制');
    reqHandler(null, 'clipboard-read', v => { granted = v; });
    assert.strictEqual(granted, false, 'request 拒剪贴板读');
    assert.strictEqual(checkHandler(null, 'clipboard-sanitized-write', 'https://www.douyin.com'), true);
    assert.strictEqual(checkHandler(null, 'notifications'), false);
    assert.ok(read('app/main.js').includes("_clipWriteOk"), '主窗 file:// origin 口径');
  });

  // ---------- 3 引擎迁移比版本 ----------
  const eb = require('../app/lib/engines_boot');
  ok('P3 引擎迁移比版本：源新才替换、源旧/等版/探不到不覆盖', () => {
    const from = path.join(tmp, 'mig-from'), to = path.join(tmp, 'mig-to');
    big(path.join(from, 'gallery-dl.exe')); big(path.join(to, 'gallery-dl.exe'));
    fs.writeFileSync(path.join(to, 'gallery-dl.exe'), Buffer.alloc(600 * 1024, 'n'));
    const probe = (versions) => (p) => versions[p.includes('mig-from') ? 'src' : 'dest'];
    let moved = eb.migrateBundledEngines({ fromDir: from, toDir: to, platform: 'win32', probeVersion: probe({ src: '1.30.0', dest: '1.32.0' }) });
    assert.deepStrictEqual(moved, [], '源旧不覆盖新版');
    assert.strictEqual(fs.readFileSync(path.join(to, 'gallery-dl.exe'))[0], 'n'.charCodeAt(0));
    // P3 完成标记：指纹未变跳过探测——版本变化必伴随文件变化，模拟重装新版（改 mtime）后才重查
    let touchN = 0; const touchSrc = () => { const t = new Date(Date.now() + (++touchN) * 60000); fs.utimesSync(path.join(from, 'gallery-dl.exe'), t, t); };
    touchSrc();
    moved = eb.migrateBundledEngines({ fromDir: from, toDir: to, platform: 'win32', probeVersion: probe({ src: '1.33.0', dest: '1.32.0' }) });
    assert.deepStrictEqual(moved, ['gallery-dl'], '源新替换旧版');
    touchSrc();
    moved = eb.migrateBundledEngines({ fromDir: from, toDir: to, platform: 'win32', probeVersion: () => null });
    assert.deepStrictEqual(moved, [], '版本探不到保守不覆盖');
  });

  // ---------- 4 陈旧 .bak 复活 ----------
  const jsonfile = require('../app/lib/jsonfile');
  ok('P3 陈旧 .bak 不复活：明显旧于主文件拒绝恢复、上一代正常恢复', () => {
    const f = path.join(tmp, 'stale.json');
    fs.writeFileSync(f, '{corrupt');
    fs.writeFileSync(f + '.bak', JSON.stringify({ old: true }));
    const past = new Date(Date.now() - 86400000);
    fs.utimesSync(f + '.bak', past, past);   // .bak 一天前，主文件刚改写
    const r = jsonfile.readJsonEx(f, { fresh: true });
    assert.strictEqual(r.recovered, false, '陈旧 bak 不恢复');
    assert.strictEqual(r.staleBak, true);
    assert.deepStrictEqual(r.value, { fresh: true });
    assert.ok(fs.existsSync(f + '.bak'), 'bak 保留待人工找回');
    assert.ok(jsonfile.isDegraded(f), 'degraded 阻止保存覆盖现场');
    // 上一代 bak（mtime 与主文件接近）正常恢复
    const f2 = path.join(tmp, 'gen.json');
    jsonfile.atomicWrite(f2, JSON.stringify({ v: 1 }));
    jsonfile.atomicWrite(f2, JSON.stringify({ v: 2 }));
    fs.writeFileSync(f2, '{corrupt');
    const r2 = jsonfile.readJsonEx(f2, {});
    assert.strictEqual(r2.recovered, true, '上一代 bak 恢复');
    assert.deepStrictEqual(r2.value, { v: 1 });
  });

  // ---------- 5 引擎探活假阴性 ----------
  await aok('P3 探活假阴性重试：首探失败二探成功不判缺失、明确不可执行不重试', async () => {
    const dir = path.join(tmp, 'probe'); fs.mkdirSync(dir, { recursive: true });
    // hermetic：win32 spawn 无 shell，.sh 不可执行——fixture 用 node JS（语义一致）
    const flaky = path.join(dir, 'flaky');
    const marker = path.join(dir, 'ran-once');
    if (HM.isWin()) {
      fs.writeFileSync(flaky, "const fs = require('fs'); if (fs.existsSync(" + JSON.stringify(marker) + ")) process.exit(0); fs.writeFileSync(" + JSON.stringify(marker) + ", '1'); process.exit(1);\n");
    } else {
      fs.writeFileSync(flaky, '#!/bin/sh\nif [ -f "' + marker + '" ]; then exit 0; fi\ntouch "' + marker + '"\nexit 1\n');
      fs.chmodSync(flaky, 0o755);
    }
    assert.strictEqual(await HM.quickProbeX(eb, flaky, ['--version'], 5000), true, '瞬时失败重试后成功');
    assert.strictEqual(await eb._quickProbe(path.join(dir, 'nope'), ['--version'], 5000), false, 'ENOENT 判坏');
    const bad = path.join(dir, 'bad');
    if (HM.isWin()) fs.writeFileSync(bad, 'process.exit(1);\n');
    else { fs.writeFileSync(bad, '#!/bin/sh\nexit 1\n'); fs.chmodSync(bad, 0o755); }
    assert.strictEqual(await HM.quickProbeX(eb, bad, ['--version'], 5000), false, '两次都失败判坏');
  });

  // ---------- 6 CI 并发与资产交换 ----------
  ok('P3 CI：并发按 tag 分组、资产暂存改名交换、manifest 最后', () => {
    const gal = read('.github/workflows/gallery-dl-mac.yml');
    assert.ok(gal.includes("group: gallery-dl-mac-assets-${{ inputs.release_tag || 'latest' }}"), '发布 run 专属组不被定时/手动取消');
    assert.ok(/cancel-in-progress: false/.test(gal));
    const assets = read('.github/workflows/gallery-dl-mac-assets.yml');
    assert.ok(assets.includes('.new-$GITHUB_RUN_ID') && assets.includes('-X PATCH'), '暂存上传+改名交换');
    assert.ok(!/gh release upload "\$TAG" \\\n\s+dist\//.test(assets), '不再 clobber 直传正式名');
    assert.ok(assets.indexOf('swap_assets gallery-dl-macos-x64') < assets.indexOf('swap_assets gallery-dl-mac.json'), '二进制先、manifest 后');
  });

  // ---------- 7 sameDownloadIntent ----------
  const q = require('../app/lib/queue');
  ok('P3 去重意图：转写标记区分、引擎变异不误判', () => {
    const it = { engine: 'yt-dlp', _intentEngine: 'gallery-dl', _transcribe: true };
    assert.strictEqual(q.sameDownloadIntent(it, { engine: 'gallery-dl', _transcribe: true }), true, '变异后仍认入队引擎');
    assert.strictEqual(q.sameDownloadIntent(it, { engine: 'gallery-dl', _transcribe: false }), false, '转写不同是不同意图');
    assert.strictEqual(q.sameDownloadIntent({ engine: 'yt-dlp' }, { engine: 'yt-dlp' }), true, '存量无 _intentEngine 回落');
  });

  // ---------- 8 取消后等旧进程死透 ----------
  await aok('P3 取消后同 URL 等旧进程退出才启动', async () => {
    const { EventEmitter } = require('events');
    const queue = new q.DownloadQueue(() => {});
    const child = new EventEmitter(); child.exitCode = null; child.pid = 0;
    const it = { id: 'x1', url: 'https://example.com/a', status: 'downloading', _child: child, _wasActive: true };
    queue.items.set(it.id, it); queue.order.push(it.id); queue.active = 1;
    queue.cancel(it.id);
    assert.strictEqual(queue._hasDying(it.url), true, '取消登记 dying');
    // 同 URL 新任务入队不得立即启动（tick 被 dying 闸挡住）
    const it2 = queue.add(it.url, { engine: 'unknown-engine-xyz' });
    assert.strictEqual(it2.status, 'queued', '旧进程未死透新任务排队等待');
    child.exitCode = 0; child.emit('close', 0);
    assert.strictEqual(queue._hasDying(it.url), false, '旧进程退出释放占位');
    assert.notStrictEqual(it2.status, 'queued', '释放后 tick 补位启动（未知引擎落 error）');
  });

  // ---------- 9 observe 去重计数 ----------
  const subs = require('../app/lib/subs');
  ok('P3 observe 按 id 去重计数、逐轮不虚增、新观察期重置', () => {
    const d = path.join(tmp, 'subs'); fs.mkdirSync(d, { recursive: true });
    subs.configure({ binDir: d, cookiePath: path.join(d, 'c.txt'), file: path.join(d, 'subs.json') });
    const a = subs.add('https://example.com/o/feed').sub;
    subs.setObserve(a.id, {});
    subs.recordObserveFresh(a.id, ['n1', 'n2', 'n3']);
    subs.recordObserveFresh(a.id, ['n1', 'n2', 'n3']);   // 下一轮同一批
    assert.strictEqual(subs.get(a.id).observeFreshCount, 3, '同批三轮不虚增');
    subs.recordObserveFresh(a.id, ['n3', 'n4']);
    assert.strictEqual(subs.get(a.id).observeFreshCount, 4, '只计新增');
    subs.approveObserve(a.id);
    assert.deepStrictEqual(subs.get(a.id).observeSeenIds, [], '批准后清 seen');
    subs.setObserve(a.id, {});
    subs.recordObserveFresh(a.id, ['n1']);
    assert.strictEqual(subs.get(a.id).observeFreshCount, 1, '新观察期重新计数');
  });

  // ---------- 10 textindex 自愈 ----------
  ok('P3 textindex 清洗后不一致自愈：幽灵引用剔除、无索引 doc 重建', () => {
    const ti = require('../app/lib/textindex');
    const dir = path.join(tmp, 'ti'); fs.mkdirSync(dir, { recursive: true });
    const docFile = path.join(dir, 'a.txt');
    fs.writeFileSync(docFile, 'hello world content here');
    const st = fs.statSync(docFile);
    const idxFile = path.join(dir, 'text-index.json');
    fs.writeFileSync(idxFile, JSON.stringify({
      version: 1,
      docs: { [docFile]: { mtime: st.mtimeMs, title: 'a', tokens: 3 } },
      index: { hello: ['/ghost/path.txt'], world: 'not-array' },
    }));
    ti.configure({ file: idxFile });
    assert.deepStrictEqual(ti.search('hello'), [], '幽灵引用不返回');
    assert.strictEqual(ti.stats().docs, 0, '无索引引用的 doc 摘除待重建');
    const r = ti.reindex([{ path: docFile }]);
    assert.strictEqual(r.indexed, 1, '摘除后 reindex 真重建（mtime 未变也不跳过）');
    assert.strictEqual(ti.search('hello').length, 1, '重建后可搜');
  });

  // ---------- 11/12/15a backup ----------
  const backup = require('../app/lib/backup');
  ok('P3 导出体积按 pretty 口径、cleanUrl 变体脱敏', () => {
    const dir = path.join(tmp, 'bk'); fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'settings.json'), JSON.stringify({ outDir: '/x' }));
    fs.writeFileSync(path.join(dir, 'subs.json'), JSON.stringify([{ url: 'https://example.com/feed', name: 's', known: Array.from({ length: 100 }, (_, i) => 'k' + i) }]));
    const c = backup.collect({ settingsFile: path.join(dir, 'settings.json'), subsFile: path.join(dir, 'subs.json') });
    assert.strictEqual(c.ok, true);
    assert.strictEqual(c.bundleBytes, Buffer.byteLength(backup.serializeBundle(c.bundle), 'utf8'), '体积=实际落盘 pretty 字节');
    assert.ok(c.bundleBytes > Buffer.byteLength(JSON.stringify(c.bundle), 'utf8'), 'pretty 大于紧凑');
    const cleaned = backup.cleanUrl('https://x.com/p?author=me&keynote=1&signal=2&accessToken=a&api-key=b&x-api-key=c&auth_token=d&csrf_token=e&clientSecret=f&private_key=g&sessionToken=h&user_token=i&id=42');
    for (const bad of ['accessToken', 'api-key', 'x-api-key', 'auth_token', 'csrf_token', 'clientSecret', 'private_key', 'sessionToken', 'user_token'])
      assert.ok(!cleaned.includes(bad), bad + ' 已脱敏');
    for (const keep of ['author=me', 'keynote=1', 'signal=2', 'id=42'])
      assert.ok(cleaned.includes(keep), keep + ' 内容参数保留');
  });
  await aok('P3 导入 partial ui 只透传提供字段、不填默认覆盖本机', async () => {
    let patch = null;
    const r = await backup.apply(
      { app: 'Keepsake', bundleVersion: 2, settings: { ui: { theme: 'dark' } }, subs: [] },
      { settingsSetter: p => { patch = p; return { _saveOk: true }; }, subsAdd: () => ({ ok: true }), subsUrls: [] });
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(patch.ui, { theme: 'dark' }, '只带 theme，不补 accent/开关默认值');
    patch = null;
    await backup.apply(
      { app: 'Keepsake', bundleVersion: 2, settings: { ui: { theme: 'bogus' } }, subs: [] },
      { settingsSetter: p => { patch = p; return { _saveOk: true }; }, subsAdd: () => ({ ok: true }), subsUrls: [] });
    assert.strictEqual(patch, null, '全无合法 ui 字段不下发设置');
  });

  // ---------- 13/14 渲染层静态契约 ----------
  ok('P3 addUrls 重查节点清空、secretErrors 设置页展示', () => {
    const html = read('app/index.html')+ read('app/ui.js') + read('app/ui.css')   ; // S5a：index 拆分拼接
    assert.ok(html.includes('const cur = $(srcId) || srcEl;'), '清空时按 id 重查当前节点');
    assert.ok(html.includes('id="secretErrorsBanner"'), '设置页横幅容器');
    assert.ok(html.includes('s.secretErrors') && html.includes('密钥解密失败'), 'loadSettings 展示字段名');
  });

  // ---------- 15b library 深度标记 + UI ----------
  await aok('P3 library 深度/上限区分标记、空深目录不误标、UI 提示', async () => {
    const lib = require('../app/lib/library');
    const base = path.join(tmp, 'libdeep');
    fs.mkdirSync(path.join(base, 'a', 'b'), { recursive: true });
    fs.writeFileSync(path.join(base, 'a', 'b', 'v.mp4'), 'x');
    fs.mkdirSync(path.join(base, 'empty', 'deep'), { recursive: true });
    // 深度达限且有媒体 → truncatedBy=depth
    let out = [], ctx = { files: 0, depth: 0, maxFiles: 50000, maxDepth: 1, incomplete: false, errors: 0 };
    await lib._walk(base, base, out, ctx);
    assert.strictEqual(ctx.incomplete, true);
    assert.strictEqual(ctx.truncatedBy, 'depth', '深度截断区分标记');
    // 空深目录不误标
    out = []; ctx = { files: 0, depth: 0, maxFiles: 50000, maxDepth: 1, incomplete: false, errors: 0 };
    await lib._walk(path.join(base, 'empty'), path.join(base, 'empty'), out, ctx);
    assert.strictEqual(ctx.incomplete, false, '空深目录不误标 incomplete');
    // 上限截断 → files
    out = []; ctx = { files: 5, depth: 0, maxFiles: 5, maxDepth: 12, incomplete: false, errors: 0 };
    await lib._walk(base, base, out, ctx);
    assert.strictEqual(ctx.truncatedBy, 'files', '上限截断区分标记');
    const html = read('app/index.html')+ read('app/ui.js') + read('app/ui.css')   ; // S5a：index 拆分拼接
    assert.ok(html.includes('扫描不完整') && html.includes('libData.truncatedBy'), 'UI 提示扫描不完整及原因');
  });

  console.log('----\nreaudit batch3: ' + pass + ' passed');
})().catch(e => { console.error(e); process.exit(1); });
