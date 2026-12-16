// P3 第六批阻断测试（2026-12-12 v0.4.4 审查 25 条）：
// 订阅：pending 定时器单例/观察计数/失败双计/删帖续期/mpadmin 锚点
// 安全：截获发起方/剪贴板 origin/netguard IPv6/信任条真实域名
// 引擎：装后探测重试/heal 锁/whisper 整套导入/CI swap 回滚/release E2E 门禁
// 渲染：单字搜索/索引指纹/暂停+删帖文案/抽屉删除与重试/确认卡恢复链接
// 持久化：MCP trigger 队列/AI 超时/迁移状态/队列保存重试/推送记账/SRT 行号
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
let pass = 0, fail = 0;
const T = (name, fn) => { try { fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const aT = async (name, fn) => { try { await fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const src = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf-8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-p3b6-'));

(async () => {
  const subs = require('../app/lib/subs');
  // 订阅 1/3 源码契约（main 不可单测导入）
  T('pending 回溯定时器单例 + 失败类型只记一处', () => {
    const main = src('app/main.js') + src('app/lib/ipc_backfill.js');   // S3 B1
    assert.ok(main.includes('if (!_pendingBackfillTimer) _pendingBackfillTimer = setTimeout'), '定时器单例');
    assert.strictEqual((main.match(/strategy\.recordFailType\(/g) || []).length, 0, 'main 不再二次 recordFailType');
    assert.ok(main.includes('strategy.reportCheckFailure(real.url'), '统一走 reportCheckFailure');
  });
  T('删帖观察期：位移解释条目冻结不续期', () => {
    const NOW = Date.now();
    // lastSeen a,b,c；本轮 fresh d 挤出 c（missing=[c]，fresh=1 → c 位移解释）
    const sub = { kind: 'bilibili', known: ['a', 'b', 'c'], lastSeen: ['a', 'b', 'c'], intervalMin: 10,
      goneSeen: { c: { n: 2, t: NOW - 10 * 60000, firstMissingAt: NOW - 3 * 3600000, lastMissingAt: NOW - 10 * 60000 } } };
    const r = subs.judgeGone(sub, [{ id: 'd' }, { id: 'a' }, { id: 'b' }], NOW);
    assert.deepStrictEqual(r.gone, [], '位移滑出不得续成确认删除');
    assert.strictEqual(r.gs.c.n, 2, '冻结不计数');
    assert.strictEqual(r.gs.c.lastMissingAt, NOW - 10 * 60000, '冻结不续期');
    // 届满后清除
    const r2 = subs.judgeGone({ ...sub, goneSeen: r.gs }, [{ id: 'd' }, { id: 'a' }, { id: 'b' }], NOW + 31 * 60000);
    assert.strictEqual(r2.gs.c, undefined, '观察期届满清除');
  });
  T('观察档计数：过期重开清账 + 只计待批准（源码契约）', () => {
    const d = path.join(tmp, 'subs'); fs.mkdirSync(d, { recursive: true });
    subs.configure({ binDir: d, cookiePath: path.join(d, 'c.txt'), file: path.join(d, 'subs.json') });
    const a = subs.add('https://example.com/o2/feed').sub;
    subs.setObserve(a.id, { until: Date.now() - 1000 });
    subs.recordObserveFresh(a.id, ['x1', 'x2']);
    subs.setObserve(a.id, {});   // 已过期旧期重开
    assert.strictEqual(subs.get(a.id).observeFreshCount, 0, '旧期计数不带入');
    assert.ok(src('app/lib/subs.js').includes('recordObserveFresh(sub.id, observePendingIds)'), '只计待批准条目');
  });
  T('mpadmin 锚点校正平移、锚点丢失整页重扫不跳篇', () => {
    const mp = require('../app/lib/mpadmin');
    const page1 = [{ aid: '1' }, { aid: '2' }, { aid: '3' }, { aid: '4' }];
    const anchor = mp.itemAnchorKey(page1[1]);
    const shifted = [{ aid: '0' }, ...page1];   // 暂停期新篇发布，整页后移一位
    assert.strictEqual(mp.anchorOffset(shifted, 2, anchor), 3, '锚点后才是未扫区');
    assert.strictEqual(mp.anchorOffset(page1, 2, 'aid:gone'), 0, '锚点丢失重扫不跳篇');
    assert.strictEqual(mp.anchorOffset(page1, 0, anchor), 0, '未截断不校正');
    assert.ok(src('app/lib/ipc_backfill.js').includes('mpBackfillPageAnchor'), '锚点随断点持久化');
  });

  // 安全
  T('媒体截获校验发起方（窗口/frame 白名单/referrer）', () => {
    const eb = require('../app/lib/embed_browser');
    assert.strictEqual(eb.isTrustedCapture({ webContentsId: 7, frame: { url: 'https://www.douyin.com/video/1' } }, 7, 'douyin'), true);
    assert.strictEqual(eb.isTrustedCapture({ webContentsId: 9, frame: { url: 'https://www.douyin.com/video/1' } }, 7, 'douyin'), false, '异窗拒绝');
    assert.strictEqual(eb.isTrustedCapture({ webContentsId: 7, frame: { url: 'https://ads.example/x' } }, 7, 'douyin'), false, '广告子框架拒绝');
    assert.strictEqual(eb.isTrustedCapture({ webContentsId: 7, referrer: 'https://www.xiaohongshu.com/explore/1' }, 7, 'xhs'), true);
    assert.strictEqual(eb.isTrustedCapture({ webContentsId: 7 }, 7, 'douyin'), false, '无发起方信息拒绝');
  });
  T('剪贴板写 origin 限制 + 信任条真实域名', () => {
    const guard = require('../app/lib/session_guard');
    assert.strictEqual(guard.isAllowedPermission('clipboard-sanitized-write', 'https://www.zhihu.com/q/1'), true);
    assert.strictEqual(guard.isAllowedPermission('clipboard-sanitized-write', 'https://evil.example/'), false);
    assert.strictEqual(guard.isAllowedPermission('clipboard-sanitized-write', 'http://www.douyin.com/'), false, 'http 拒');
    assert.ok(src('app/lib/embed_preload.js').includes('hostName.textContent = location.hostname'), '信任条显示真实 hostname');
    assert.ok(!src('app/lib/embed_preload.js').includes("textContent = 'douyin.com'"), '不再写死域名');
  });
  T('netguard IPv6 特殊段全覆盖', () => {
    const ng = require('../app/lib/netguard');
    for (const ip of ['fec0::1', '::ffff:0:7f00:1', '3fff::1', '5f00::1', '2001:2::1', '2001:20::1', '4000::1', '2001:db8::1'])
      assert.strictEqual(ng.isPrivateIPv6(ip), true, ip + ' 应拒');
    for (const ip of ['2606:4700:4700::1111', '2400:3200::1', '2001:4860:4860::8888', '64:ff9b::808:808'])
      assert.strictEqual(ng.isPrivateIPv6(ip), false, ip + ' 应放行');
  });

  // 引擎
  await aT('装后探测假阴性重试后不回滚', async () => {
    const au = require('../app/lib/autoupdate');
    const crypto = require('crypto');
    const eng = path.join(tmp, 'au-retry'); fs.mkdirSync(eng);
    fs.writeFileSync(path.join(eng, 'gallery-dl.exe'), Buffer.alloc(600 * 1024, 'o'));
    au.configure({ binDir: eng, fallbackBinDir: null });
    const content = Buffer.alloc(1_100_000, 'e');
    const sha = crypto.createHash('sha256').update(content).digest('hex');
    const probes = [{ version: null, error: 'exit 1' }, { version: null, error: 'timeout' }, { version: '1.0.0', error: null }];
    const r = await au.updateEngine('gallery-dl.exe',
      'https://codeberg.org/mikf/gallery-dl/releases/download/v1.0.0/gallery-dl.exe', null, sha, {
        downloadImpl: async (u, dest) => fs.writeFileSync(dest, content),
        probeImpl: async () => probes.shift(), sleepImpl: async () => {}, localVersion: '0.9.0',
        getTextImpl: async () => sha + '  gallery-dl.exe\n', // 9e3dce5 后 gallery-dl 先拉官方 SUMS，mock 注入防 CI 真联网
      });
    assert.strictEqual(r.newVersion, '1.0.0', '重试探到版本不回滚');
    assert.strictEqual(fs.readFileSync(path.join(eng, 'gallery-dl.exe'))[0], 'e'.charCodeAt(0));
  });
  T('healBadCopies 锁内隔离（源码契约）', () => {
    const s = src('app/lib/engines_boot.js');
    assert.ok(/ALL_ENGINES\.map\(n => withEngineLock\(n/.test(s), '每引擎锁内 heal');
  });
  await aT('whisper 手动导入整套 DLL 一并落盘；缺 DLL 明示', async () => {
    const boot = require('../app/lib/engines_boot');
    const srcDir = path.join(tmp, 'whisper-src'); fs.mkdirSync(srcDir, { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'whisper-cli.exe'), Buffer.alloc(300 * 1024, 'w'));
    for (const f of boot.WIN_WHISPER_FILES.filter(x => x !== 'whisper-cli.exe'))
      fs.writeFileSync(path.join(srcDir, f), Buffer.alloc(2048, 'd'));
    const destDir = path.join(tmp, 'whisper-dest');
    const r = await boot.installLocalEngine({ engine: 'whisper-cli.exe', src: path.join(srcDir, 'whisper-cli.exe'),
      destDir, platform: 'win32', probeImpl: async () => true });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.whisperSetComplete, true);
    for (const f of boot.WIN_WHISPER_FILES)
      assert.ok(fs.existsSync(path.join(destDir, 'whisper', f)), f + ' 已落盘');
    // 缺 DLL：探测失败时给出整套目录指引
    const lone = path.join(tmp, 'whisper-lone'); fs.mkdirSync(lone, { recursive: true });
    fs.writeFileSync(path.join(lone, 'whisper-cli.exe'), Buffer.alloc(300 * 1024, 'w'));
    const r2 = await boot.installLocalEngine({ engine: 'whisper-cli.exe', src: path.join(lone, 'whisper-cli.exe'),
      destDir: path.join(tmp, 'whisper-dest2'), platform: 'win32', probeImpl: async () => false });
    assert.strictEqual(r2.ok, false);
    assert.ok(/缺少依赖 DLL/.test(r2.reason), '缺 DLL 明示: ' + r2.reason);
  });
  T('CI swap 回滚 + release E2E 门禁（源码契约）', () => {
    const mac = src('.github/workflows/gallery-dl-mac-assets.yml');
    assert.ok(mac.includes('rollback_swap()'), 'swap 整组回滚');
    assert.ok(mac.includes('整组成功才删旧资产'), '旧资产延迟删除');
    const rel = src('.github/workflows/release.yml');
    assert.ok(/^ {2}e2e-smoke:/m.test(rel), 'release 含 e2e-smoke job');
    assert.strictEqual((rel.match(/needs: \[test, e2e-smoke\]/g) || []).length, 2, 'win 构建+mac 引擎 needs E2E（第五批④ mac-engines 前置）');
    assert.strictEqual((rel.match(/needs: \[test, e2e-smoke, mac-engines\]/g) || []).length, 1, 'build-mac 与 mac-engines 串行（双 mac job 并行排队超时，v0.5.3 实锤）');
  });

  // 渲染
  T('单字搜索命中 + 索引指纹（size/标题变更重索引）', () => {
    const ti = require('../app/lib/textindex');
    const dir = path.join(tmp, 'ti2'); fs.mkdirSync(dir, { recursive: true });
    const doc = path.join(dir, 'v.mp4'); const txt = path.join(dir, 'v.txt');
    fs.writeFileSync(txt, '小猫在星空下奔跑的故事');
    ti.configure({ file: path.join(dir, 'idx.json') });
    let r = ti.reindex([{ path: doc, title: '猫片', up: '甲' }]);
    assert.strictEqual(r.indexed, 1);
    assert.strictEqual(ti.search('猫').length, 1, '单字命中');
    assert.strictEqual(ti.search('狗').length, 0, '单字无命中为空');
    // 同 mtime 改内容（size 变）→ 重索引
    const st = fs.statSync(txt);
    fs.writeFileSync(txt, '小狗在草原上奔跑的长长故事呀');
    fs.utimesSync(txt, st.atime, st.mtime);
    r = ti.reindex([{ path: doc, title: '猫片', up: '甲' }]);
    assert.strictEqual(r.indexed, 1, '同 mtime size 变重索引');
    assert.strictEqual(ti.search('狗').length, 1);
    // 标题变更 → 重索引
    r = ti.reindex([{ path: doc, title: '狗片', up: '甲' }]);
    assert.strictEqual(r.indexed, 1, '标题变更重索引');
    r = ti.reindex([{ path: doc, title: '狗片', up: '甲' }]);
    assert.strictEqual(r.skipped, 1, '指纹未变跳过');
  });
  T('暂停+删帖文案/抽屉/确认卡（源码契约）', () => {
    const html = src('app/index.html')+ src('app/ui.js') + src('app/ui.css')   ; // S5a：index 拆分拼接
    assert.ok(html.includes('paused = ui.paused'), '按钮按正交 paused 判');
    assert.ok(html.includes("subStatusFilter === 'paused' && ui.paused"), '暂停筛选含暂停+删帖');
    assert.ok(html.includes('_drawerRetryN >= 40'), '抽屉重试上限');
    assert.ok(html.includes('if (isLibDrawerOpen()) closeLibDrawer();   // P3：抽屉里删文件'), '删除关闭抽屉');
    assert.ok(html.includes('el.value = _confirm.url'), '确认卡取消恢复链接');
  });

  // 持久化
  await aT('MCP trigger 队列不覆盖、间隔内保留、顺序消费', async () => {
    const mcp = require('../app/lib/mcp');
    const ud = path.join(tmp, 'mcp'); fs.mkdirSync(ud, { recursive: true });
    fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ mcpOn: true }));
    fs.writeFileSync(path.join(ud, 'subs.json'), JSON.stringify([{ id: 's1' }, { id: 's2' }]));
    await mcp.dispatch(ud, 'trigger_check', { subId: 's1' });
    await mcp.dispatch(ud, 'trigger_check', { subId: 's2' });
    assert.strictEqual(mcp.triggerQueueFiles(ud).length, 2, '两次 trigger 都入队不覆盖');
    const state = mcp.newTriggerState();
    const r1 = mcp.consumeTrigger(ud, { state });
    assert.strictEqual(r1.ok, true); assert.strictEqual(r1.subId, 's1', '先入先出');
    const r2 = mcp.consumeTrigger(ud, { state });
    assert.strictEqual(r2.deferred, true, '间隔内保留不丢弃');
    assert.strictEqual(mcp.triggerQueueFiles(ud).length, 1, '文件仍在队列');
    const r3 = mcp.consumeTrigger(ud, { state, now: Date.now() + 61000 });
    assert.strictEqual(r3.ok, true); assert.strictEqual(r3.subId, 's2', '间隔到后消费第二个');
  });
  await aT('AI 请求超时显形', async () => {
    const ai = require('../app/lib/ai');
    ai.configure({ url: 'https://ai.example/v1', key: 'k', model: 'm' });
    const hang = (url, opts) => new Promise((_, rej) => {
      opts.signal.addEventListener('abort', () => { const e = new Error('aborted'); e.name = 'AbortError'; rej(e); });
    });
    await assert.rejects(ai.run('summary', 'text', { timeoutMs: 30, fetchImpl: hang }), /请求超时/);
    await assert.rejects(ai.fetchModels('https://ai.example/v1', 'k', { timeoutMs: 30, fetchImpl: hang }), /请求超时|拉取失败/);
  });
  T('迁移状态：kw/观察档/计数下限/settings 新键随包恢复', async () => {
    const backup = require('../app/lib/backup');
    const inc = backup.extractIncrement({ kw: ['猫', '狗'], autoBackfill: true, paused: true,
      observe: true, observeUntil: Date.now() + 3600000, observeSince: Date.now() - 1000,
      observeSeenIds: ['n1'], observeFreshCount: 1, goneCountFloor: 7, goneEventsDropped: 3 });
    assert.deepStrictEqual(inc.kw, ['猫', '狗']);
    assert.strictEqual(inc.autoBackfill, true);
    assert.strictEqual(inc.goneCountFloor, 7);
    assert.ok(backup.SETTINGS_KEYS.includes('appAutoUpdate') && backup.SETTINGS_KEYS.includes('asrModel'));
    const d = path.join(tmp, 'subs2'); fs.mkdirSync(d, { recursive: true });
    subs.configure({ binDir: d, cookiePath: path.join(d, 'c.txt'), file: path.join(d, 'subs.json') });
    const a = subs.add('https://example.com/mig/feed').sub;
    const rr = subs.restoreIncrement(a.id, inc);
    assert.strictEqual(rr.ok, true);
    const got = subs.get(a.id);
    assert.deepStrictEqual(got.kw, ['猫', '狗']);
    assert.strictEqual(got.observe, true);
    assert.strictEqual(got.observeFreshCount, 1);
    assert.strictEqual(got.goneCountFloor, 7);
    assert.strictEqual(got.paused, true);
  });
  await aT('队列保存失败退避重试后落盘', async () => {
    const store = require('../app/lib/store');
    const ud = path.join(tmp, 'store'); fs.mkdirSync(ud, { recursive: true });
    store.configure({ userData: ud });
    // tasks.json 占位为目录 → atomicWrite 必失败
    fs.mkdirSync(path.join(ud, 'tasks.json'));
    const r = store.save([{ id: 't1', url: 'https://example.com/a', status: 'queued' }]);
    assert.strictEqual(r.ok, true, '防抖受理');
    const f1 = store.flushNow();
    assert.strictEqual(f1.ok, false, '首次落盘失败显形');
    fs.rmdirSync(path.join(ud, 'tasks.json'));   // 故障恢复
    await new Promise(res => setTimeout(res, 5600));   // 等 5s 退避重试
    const saved = JSON.parse(fs.readFileSync(path.join(ud, 'tasks.json'), 'utf-8'));
    assert.strictEqual(saved[0].id, 't1', '重试自动落盘');
    assert.strictEqual(store.lastSaveError(), null);
  });
  await aT('推送失败不占节流窗、成功才记账', async () => {
    const notify = require('../app/lib/notify');
    notify.resetThrottle();
    const deps = { settings: { get: () => ({ notifyRemote: { enable: true, channel: 'webhook', webhookUrl: 'https://hook.example/x', events: {} } }) },
      secure: null, log: null };
    const realFetch = global.fetch;
    let calls = 0;
    global.fetch = async () => { calls++; return calls === 1
      ? { ok: false, status: 500, text: async () => 'err' }
      : { ok: true, status: 200, text: async () => 'ok' }; };
    try {
      const r1 = await notify.pushEvent('gone', '标题', '正文', deps);
      assert.strictEqual(r1.ok, false);
      const r2 = await notify.pushEvent('gone', '标题', '正文', deps);
      assert.strictEqual(r2.ok, true, '失败后同事件可立即重试');
      const r3 = await notify.pushEvent('gone', '标题', '正文', deps);
      assert.strictEqual(r3.skipped, true, '成功后节流生效');
      assert.strictEqual(calls, 2);
    } finally { global.fetch = realFetch; notify.resetThrottle(); }
  });
  await aT('SRT 漏译行号为原行号（含分块偏移）', async () => {
    const srt = require('../app/lib/srt');
    const blocks = Array.from({ length: 10 }, (_, i) => ({ idx: i + 1, time: '00:00:0' + i + ',000 --> 00:00:0' + i + ',900', text: ['line' + (i + 1)] }));
    const hints = [];
    const translator = async (prompt, hint) => {
      hints.push(hint || '');
      return prompt.split('\n').filter(l => !/^(5|9)\|/.test(l)).map(l => l.split('|')[0] + '|译').join('\n');
    };
    await assert.rejects(srt.translateChunk(blocks, translator, undefined, 40),
      /漏译 2 条（第 45、49 行）/, '全局行号正确');
    assert.ok(hints.some(h => /漏译了第 5、9 条/.test(h)), '重试提示行号正确: ' + hints.join(' / '));
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(`----\nP3 第六批: ${pass}/${pass + fail} 通过`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FAIL:', e); process.exit(1); });
