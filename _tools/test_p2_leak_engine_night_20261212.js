#!/usr/bin/env node
// P2 阻断测试（2026-12-12 夜审计漏下/风控组 7 条 + 引擎可用性组 2 条）：
// ① gdl/X 自动回溯失败退避、完成/取消证据落 sub（任务淘汰不复活）
// ② 增量窗口断档检测+锚点限定补回溯  ③ 窗口型抓取器截断不误判删帖
// ④ direct 载荷/infoJson 过期重试现取、重启保留重探身份
// ⑤ 检查轮次合并无界积压  ⑥ weread 拉满 5 页不假完成
// ⑦ 失败订阅吃 intervalMin  ⑧ 引擎锁/spawn 超时排空  ⑨ Mac ditto staging 真回滚
'use strict';
const assert = require('assert');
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
const read = p => fs.readFileSync(path.join(ROOT, p), 'utf8');

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-p2leak-'));
  try {
    const subs = require(path.join(APP, 'lib/subs'));
    const queueMod = require(path.join(APP, 'lib/queue'));
    const now = Date.now();

    // ---------- ① 自动回溯退避 + 证据持久化 ----------
    await ok('① 失败记退避：decision=wait 不每轮重跑整页', () => {
      const sub = { id: 's1', kind: 'x', autoBackfill: true };
      assert.strictEqual(subs.recordBackfillOutcome(sub, 'error', now, '429'), 'wait');
      assert.strictEqual(sub.backfillFailStreak, 1);
      assert.ok(sub.backfillNextAt > now, '退避到期时刻已记');
      assert.strictEqual(subs.autoBackfillDecision(sub, [], now + 1000), 'wait', '退避中不 run（旧实现每轮整页重跑）');
      assert.strictEqual(subs.autoBackfillDecision(sub, [], sub.backfillNextAt + 1), 'run', '到期才重试');
    });
    await ok('① 连续失败 5 次停自动回溯并显形', () => {
      const sub = { id: 's1', kind: 'gdl', autoBackfill: true };
      let act;
      for (let i = 0; i < 5; i++) act = subs.recordBackfillOutcome(sub, 'partial', now + i, 'boom');
      assert.strictEqual(act, 'clear-failed');
      assert.strictEqual(sub.autoBackfill, false);
      assert.ok(sub.backfillFailedAt, '失败显形时刻已记');
    });
    await ok('① done/canceled 证据落 sub：任务被淘汰后不复活', () => {
      const done = { id: 's2', kind: 'x', autoBackfill: true };
      subs.recordBackfillOutcome(done, 'done', now);
      assert.strictEqual(done.autoBackfill, false);
      assert.strictEqual(subs.autoBackfillDecision(done, [], now), 'none', '队列无任务（已淘汰）也不复活');
      const canceled = { id: 's3', kind: 'gdl', autoBackfill: true };
      subs.recordBackfillOutcome(canceled, 'canceled', now);
      assert.strictEqual(subs.autoBackfillDecision(canceled, [], now), 'none');
      assert.ok(canceled.backfillCanceledAt);
    });
    queueMod.configure({ binDir: tmp, cookiePath: path.join(tmp, 'cookies.txt'), outDir: tmp, userDataDir: tmp });
    await ok('① queue 取消/忽略触发 onTerminal 终态钩子', () => {
      const q = new queueMod.DownloadQueue(() => {});
      const seen = [];
      q.onTerminal = it => seen.push(it.status);
      const t = q.add('https://example.com/a', { engine: 'gallery-dl', _subId: 's1', _backfill: true, _backfillAuto: true });
      q.cancel(t.id);
      assert.deepStrictEqual(seen, ['canceled']);
      const t2 = q.add('https://example.com/b', { engine: 'gallery-dl', _subId: 's1', _backfill: true, _backfillAuto: true });
      q.ignore(t2.id);
      assert.ok(seen.includes('ignored'), 'ignore 也落终态证据: ' + seen.join(','));
    });

    // ---------- ② 断档检测 ----------
    await ok('② detectWindowGap：整窗 fresh 拉满才报，有重叠/基线/latestN 不报', () => {
      const items = Array.from({ length: 20 }, (_, i) => ({ id: 'n' + i }));
      const sub = { kind: 'x', baselined: true, known: ['old1'] };
      assert.strictEqual(subs.detectWindowGap(sub, items, 20), true, 'x 窗口 20 整窗 fresh=疑似断档');
      assert.strictEqual(subs.detectWindowGap(sub, items, 19), false, '有重叠连续性已证明');
      assert.strictEqual(subs.detectWindowGap({ ...sub, baselined: false }, items, 20), false, '基线轮不报');
      assert.strictEqual(subs.detectWindowGap({ ...sub, latestN: 5 }, items, 20), false, '用户只要最新 N 不报');
      assert.strictEqual(subs.detectWindowGap(sub, items.slice(0, 5), 5), false, '窗口未拉满不报');
      const wf = items.slice(0, 3); wf.windowFull = true;
      assert.strictEqual(subs.detectWindowGap({ ...sub, kind: 'weread' }, wf, 3), true, 'weread 页拉满+整窗 fresh 报');
      const partial = items.slice(); partial.partial = true;
      assert.strictEqual(subs.detectWindowGap(sub, partial, 20), false, 'partial 轮不报（另有待补显形）');
    });

    // subs 集成：weread 断档 + 锚点补回溯 + ⑥ 拉满
    const subsFile = path.join(tmp, 'subs.json');
    fs.writeFileSync(subsFile, JSON.stringify([{
      id: 'w1', kind: 'weread', name: '公众号', url: 'https://mp.weixin.qq.com/x', mpId: 'MP1',
      known: ['old-head', 'old2'], doneIds: [], baselined: true, checked: 5, lastCheck: now - 86400e3,
      windowHeadId: 'old-head', intervalMin: 30,
    }]));
    subs.configure({ binDir: tmp, cookiePath: path.join(tmp, 'cookies.txt'), file: subsFile, enginesDir: tmp });
    await ok('② checkSub 断档落 gapPending+锚点，warning 显形', async () => {
      const freshItems = Array.from({ length: 20 }, (_, i) => ({ id: 'new' + i, type: 'feed', text: 't' + i, url: 'https://mp.weixin.qq.com/s/tok' + i }));
      freshItems.windowFull = true;
      subs.setWereadFetcher(async () => freshItems);
      const sub = subs.get('w1');
      const r = await subs.checkSub(sub, () => true);
      assert.strictEqual(r.gapPending, true);
      assert.strictEqual(sub.gapAnchorId, 'old-head', '锚点=上轮窗口头部');
      assert.ok(/断档/.test(r.warning || ''), 'warning 显形: ' + r.warning);
    });
    await ok('② backfill untilId 只补锚点之前，不拉锚点后历史', async () => {
      const list = ['new0', 'gap1', 'gap2', 'old-head', 'hist1', 'hist2']
        .map(id => ({ id, type: 'feed', text: id, url: 'https://mp.weixin.qq.com/s/' + id }));
      subs.setWereadFetcher(async () => list);
      const got = [];
      const r = await subs.backfill('w1', async (s, it) => got.push(it.id), { untilId: 'old-head' });
      assert.deepStrictEqual(got, ['new0', 'gap1', 'gap2'], '锚点及更早历史不入队');
      assert.strictEqual(r.anchorFound, true);
      assert.strictEqual(r.partial, false);
    });
    await ok('② 锚点不在回溯清单标 partial 未证补齐', async () => {
      const list = [{ id: 'a1', type: 'feed', text: 'a', url: 'https://mp.weixin.qq.com/s/a1' }];
      subs.setWereadFetcher(async () => list);
      const r = await subs.backfill('w1', async () => {}, { untilId: 'gone-anchor' });
      assert.strictEqual(r.partial, true);
      assert.strictEqual(r.anchorFound, false);
    });
    await ok('⑥ weread 回溯拉满 5 页标 partial+windowCapped 不假完成', async () => {
      const list = Array.from({ length: 100 }, (_, i) => ({ id: 'h' + i, type: 'feed', text: 'h', url: 'https://mp.weixin.qq.com/s/h' + i }));
      list.windowFull = true;
      subs.setWereadFetcher(async () => list);
      const r = await subs.backfill('w1', async () => {});
      assert.strictEqual(r.partial, true, '拉满未证拉完不得当完整');
      assert.strictEqual(r.windowCapped, true);
      assert.ok(/5 页/.test(r.partialReason || ''));
    });
    await ok('⑥ weread fetchForSub 末页有内容标 windowFull，空页不标', async () => {
      const weread = require(path.join(APP, 'lib/weread'));
      const cover = { ok: true, data: { name: '号', title: '最新', reviewId: 'MP1_tokenaaa1' } };
      const page = n => ({ ok: true, data: { reviews: Array.from({ length: n }, (_, i) => ({ reviewId: 'MP1_tok' + Math.random().toString(36).slice(2, 8) + i })) } });
      let calls = 0;
      const full = await weread.fetchForSub({ mpId: 'MP1' }, 5, async () => (++calls === 1 ? cover : page(20)));
      assert.strictEqual(full.windowFull, true, '5 页拉满 windowFull');
      assert.ok(!full.partial, '拉满不是接口失败 partial（由 subs 回溯口径判）');
      calls = 0;
      const done = await weread.fetchForSub({ mpId: 'MP1' }, 5, async () => (++calls === 1 ? cover : page(0)));
      assert.ok(!done.windowFull, '空页=历史到头不标');
    });

    // ---------- ③ 窗口截断不误判删帖 ----------
    await ok('③ judgeGone 窗口收缩冻结尾部证据，中间缺席照常候选', () => {
      const lastSeen = Array.from({ length: 30 }, (_, i) => 'id' + i);
      const sub = { kind: 'xhs-user', known: lastSeen.slice(), lastSeen, goneSeen: {}, intervalMin: 30 };
      const shrunk = lastSeen.slice(0, 20).map(id => ({ id }));
      shrunk.windowVariable = true;
      const j1 = subs.judgeGone(sub, shrunk, now);
      assert.strictEqual(j1.shrinkFrozen, 10, '收缩 10 条尾部缺席冻结');
      assert.deepStrictEqual(Object.keys(j1.gs), [], '不累加删帖证据（旧实现 3 轮误报确认）');
      const plain = lastSeen.slice(0, 20).map(id => ({ id }));
      const j2 = subs.judgeGone(sub, plain, now);
      assert.ok(Object.keys(j2.gs).length > 0, '非窗口型收缩照常候选（小作者删尾不掩盖）');
      const middle = lastSeen.filter(id => id !== 'id5').map(id => ({ id }));
      middle.windowVariable = true;
      const j3 = subs.judgeGone(sub, middle, now);
      assert.ok(j3.gs.id5, '窗口型中间缺席仍是删帖候选');
    });
    await ok('③ 三抓取器标 partial + subs 透传 windowVariable', () => {
      for (const f of ['xhs', 'kuaishou', 'zhihu']) {
        const src = read('app/lib/' + f + '.js');
        assert.ok(/partial/.test(src) && /夜审计漏下③/.test(src), f + ' 截断标 partial');
      }
      const src = read('app/lib/subs.js');
      assert.strictEqual((src.match(/items\.windowVariable = true/g) || []).length, 3, '三 kind 都标 windowVariable');
    });

    // ---------- ④ 载荷过期/重探身份 ----------
    await ok('④ queue.add 载荷页面身份落 _pageUrl，快照不落载荷/infoJson', () => {
      const q = new queueMod.DownloadQueue(() => {});
      const t = q.add('https://cdn.example.com/v.mp4?sig=old', {
        engine: 'direct', title: 't',
        _directPayload: { site: 'xiaohongshu', kind: 'video', directUrl: 'https://cdn.example.com/v.mp4?sig=old', noteUrl: 'https://www.xiaohongshu.com/explore/abc' },
      });
      assert.strictEqual(t._pageUrl, 'https://www.xiaohongshu.com/explore/abc');
      assert.ok(t._directPayloadAt > 0 && t._directFingerprint, '时效戳+指纹已记');
      t._infoJson = '/tmp/dy-info.json'; t._infoPlaylist = true;
      const snap = q.snapshot().find(x => x.id === t.id);
      assert.ok(!('_directPayload' in snap) && !('_infoJson' in snap) && !('_infoPlaylist' in snap),
        '带时效载荷/infoJson 不落盘');
      assert.strictEqual(snap._pageUrl, t._pageUrl, '页面身份落盘');
      assert.strictEqual(snap._directFingerprint, t._directFingerprint, '指纹落盘（重启去重口径）');
    });
    await ok('④ 重试丢过期载荷/infoJson 并拨回 direct 重探', () => {
      const q = new queueMod.DownloadQueue(() => {});
      const t = q.add('https://www.douyin.com/video/123', { engine: 'direct', title: 'dy' });
      t.status = 'error'; t.engine = 'yt-dlp'; t._infoJson = '/tmp/old-info.json'; t._infoPlaylist = true;
      assert.strictEqual(q.retryEx(t.id).ok, true);
      assert.strictEqual(t._infoJson, null, '旧 infoJson 不复用');
      assert.strictEqual(t.engine, 'direct', '拨回 direct 重新捕获');
      const t2 = q.add('https://cdn.example.com/a.mp4', {
        engine: 'direct', title: 'xhs', _pageUrl: 'https://www.xiaohongshu.com/explore/xyz',
        _directPayload: { kind: 'video', directUrl: 'https://cdn.example.com/a.mp4', noteUrl: 'https://www.xiaohongshu.com/explore/xyz' },
      });
      t2.status = 'error';
      q.retryEx(t2.id);
      assert.strictEqual(t2._directPayload, null, '有页面身份时重试丢旧签名链走现取');
    });
    await ok('④ runDirect 载荷时效闸 + main 恢复透传指纹（源码断言）', () => {
      const qsrc = read('app/lib/queue.js');
      assert.ok(/DIRECT_PAYLOAD_TTL_MS/.test(qsrc), '载荷 TTL 闸存在');
      assert.ok(/dp\.probe\(it\._pageUrl \|\| it\.url/.test(qsrc), '探测走页面身份');
      const msrc = read('app/main.js');
      assert.ok(/_directFingerprint: raw\._directFingerprint/.test(msrc), '重启恢复透传指纹');
      assert.ok(/queue\.add\(raw\.url,/.test(msrc), '恢复不拿页面 URL 顶替任务 url');
    });

    // ---------- ⑤ 轮次合并 ----------
    await ok('⑤ 定时轮撞运行轮次丢弃，手动全轮/单查合并', async () => {
      const { createCheckCoalescer } = require(path.join(APP, 'lib/check_coalesce'));
      let runs = 0;
      let release;
      const gate = new Promise(r => { release = r; });
      const c = createCheckCoalescer(async (onlyId) => { runs++; await gate; return [{ id: onlyId || 'full', runs }]; });
      const p1 = c.schedule(null, { fromTimer: true });
      const pTimer2 = c.schedule(null, { fromTimer: true });
      assert.deepStrictEqual(await pTimer2, [], '定时 tick 丢弃不积压');
      const pManual = c.schedule(null, {});
      const pManual2 = c.schedule(null, {});
      assert.strictEqual(pManual, pManual2, '手动全轮合并同一 Promise');
      const pSingle = c.schedule('s9', {});
      const pSingle2 = c.schedule('s9', {});
      assert.strictEqual(pSingle, pSingle2, '同 id 单查合并');
      assert.deepStrictEqual(c._state().queued, ['sub:s9'], '手动全轮合并进运行轮，队列只剩单查');
      release();
      await p1; await pManual; await pSingle;
      assert.strictEqual(runs, 2, '总共只跑 2 轮（旧实现 6 轮积压）');
    });

    // ---------- ⑦ intervalMin ----------
    await ok('⑦ intervalDue 失败/尝试时刻起算间隔', () => {
      const sub = { intervalMin: 60, lastCheck: now - 2 * 3600e3, lastFailAt: now - 10 * 60e3 };
      assert.strictEqual(subs.intervalDue(sub, now, 10), false, '10 分钟前失败过，60 分钟档未到期（旧实现每轮重试）');
      assert.strictEqual(subs.intervalDue({ ...sub, lastFailAt: now - 61 * 60e3 }, now, 10), true);
      assert.strictEqual(subs.intervalDue({ intervalMin: 60, lastCheck: 0, lastAttemptAt: now - 5 * 60e3 }, now, 10), false,
        '登录失效跳过也算尝试');
      assert.strictEqual(subs.intervalDue({ intervalMin: 0, lastFailAt: now }, now, 10), true, '跟随全局档恒到期');
      assert.strictEqual(subs.intervalDue({ intervalMin: 10, lastFailAt: now }, now, 10), true);
    });

    // ---------- ⑧ 锁/spawn 超时 ----------
    await ok('⑧ runSpawn 超时杀进程、管道排空限长', async () => {
      const { runSpawn } = require(path.join(APP, 'lib/spawn_timeout'));
      const hang = await runSpawn(process.execPath, ['-e', 'setTimeout(()=>{},60000)'], { timeoutMs: 300 });
      assert.strictEqual(hang.timedOut, true, '挂死子进程超时终止');
      const flood = await runSpawn(process.execPath,
        ['-e', 'process.stderr.write("x".repeat(500000)); process.stdout.write("OK")'], { timeoutMs: 10000, maxOut: 4096 });
      assert.strictEqual(flood.code, 0, 'stderr 洪水排空不阻塞');
      assert.ok(flood.err.length <= 4096 && flood.out === 'OK');
      const missing = await runSpawn('ks-no-such-cmd-xyz', [], { timeoutMs: 3000 });
      assert.ok(missing.error && missing.code === null, 'spawn 失败如实返回不挂');
    });
    await ok('⑧ 引擎锁等锁超时拒绝且不并发放行后来者', async () => {
      const { withEngineLock } = require(path.join(APP, 'lib/engine_lock'));
      let release;
      const gate = new Promise(r => { release = r; });
      const order = [];
      const pHold = withEngineLock('yt-dlp', async () => { order.push('hold-start'); await gate; order.push('hold-end'); });
      await new Promise(r => setTimeout(r, 20));
      await assert.rejects(
        withEngineLock('yt-dlp.exe', async () => { order.push('waiter-ran'); }, { timeoutMs: 100 }),
        /ENGINE_LOCK_TIMEOUT|占用/, '等锁超时拒绝');
      const pNext = withEngineLock('yt-dlp', async () => { order.push('next-ran'); }, { timeoutMs: 5000 });
      await new Promise(r => setTimeout(r, 50));
      assert.deepStrictEqual(order, ['hold-start'], '超时放弃者不放行后来者与持锁方并发');
      release();
      await pHold; await pNext;
      assert.deepStrictEqual(order, ['hold-start', 'hold-end', 'next-ran']);
    });
    await ok('⑧ winExpand/macHarden/autoupdate 走 runSpawn（源码断言）', () => {
      const boot = read('app/lib/engines_boot.js');
      assert.ok(/spawnImpl\('powershell\.exe'/.test(boot), 'winExpand 自管spawn体积轮询+超时杀');
      assert.ok(/runSpawn\('xattr'/.test(boot) && /runSpawn\('codesign'/.test(boot), 'macHarden 超时排空');
      const au = read('app/lib/autoupdate.js');
      assert.ok(/runSpawn\('xattr'/.test(au) && /runSpawn\('codesign'/.test(au), 'autoupdate 加固超时排空');
    });

    // ---------- ⑨ Mac ditto staging ----------
    await ok('⑨ ditto 中途失败旧 bundle 原样不动、无半成品', async () => {
      const { installMacBundle } = require(path.join(APP, 'lib/mac_update'));
      const dir = fs.mkdtempSync(path.join(tmp, 'mac-'));
      const bundle = path.join(dir, 'Keepsake.app');
      fs.mkdirSync(path.join(bundle, 'Contents', 'MacOS'), { recursive: true });
      fs.writeFileSync(path.join(bundle, 'Contents', 'Info.plist'), 'old');
      fs.writeFileSync(path.join(bundle, 'Contents', 'MacOS', 'Keepsake'), 'old-bin');
      const failRun = async (cmd, args) => {
        // 模拟 ditto 拷一半失败：staging 里留半成品后抛错
        fs.mkdirSync(path.join(args[1], 'Contents'), { recursive: true });
        fs.writeFileSync(path.join(args[1], 'Contents', 'partial'), 'half');
        throw new Error('ditto exit 1（磁盘满）');
      };
      const r = await installMacBundle({ srcApp: '/mnt/Keepsake.app', bundle, run: failRun, now: () => 111 });
      assert.strictEqual(r.ok, false);
      assert.strictEqual(r.rolledBack, true);
      assert.strictEqual(fs.readFileSync(path.join(bundle, 'Contents', 'Info.plist'), 'utf8'), 'old',
        '旧 bundle 未被半成品顶替（旧实现谎报已回滚）');
      assert.ok(!fs.existsSync(path.join(dir, 'Keepsake.app.new-111')), 'staging 半成品已清理');
      assert.ok(!fs.existsSync(path.join(dir, 'Keepsake.app.old-111')), '旧版未被 rename 走');
    });
    await ok('⑨ ditto 成功 staging 校验后替换，.old 保留', async () => {
      const { installMacBundle } = require(path.join(APP, 'lib/mac_update'));
      const dir = fs.mkdtempSync(path.join(tmp, 'mac2-'));
      const bundle = path.join(dir, 'Keepsake.app');
      fs.mkdirSync(path.join(bundle, 'Contents', 'MacOS'), { recursive: true });
      fs.writeFileSync(path.join(bundle, 'Contents', 'Info.plist'), 'old');
      fs.writeFileSync(path.join(bundle, 'Contents', 'MacOS', 'Keepsake'), 'old-bin');
      const okRun = async (cmd, args) => {
        fs.mkdirSync(path.join(args[1], 'Contents', 'MacOS'), { recursive: true });
        fs.writeFileSync(path.join(args[1], 'Contents', 'Info.plist'), 'new');
        fs.writeFileSync(path.join(args[1], 'Contents', 'MacOS', 'Keepsake'), 'new-bin');
      };
      const r = await installMacBundle({ srcApp: '/mnt/Keepsake.app', bundle, run: okRun, now: () => 222 });
      assert.strictEqual(r.ok, true);
      assert.strictEqual(fs.readFileSync(path.join(bundle, 'Contents', 'Info.plist'), 'utf8'), 'new');
      assert.strictEqual(fs.readFileSync(path.join(r.bak, 'Contents', 'Info.plist'), 'utf8'), 'old', '.old 旧版保留');
      // 结构残缺的 ditto 成功也拒绝替换
      const badRun = async (cmd, args) => { fs.mkdirSync(args[1], { recursive: true }); };
      const r2 = await installMacBundle({ srcApp: '/mnt/Keepsake.app', bundle, run: badRun, now: () => 333 });
      assert.strictEqual(r2.ok, false);
      assert.strictEqual(fs.readFileSync(path.join(bundle, 'Contents', 'Info.plist'), 'utf8'), 'new', '残缺新版不替换现版');
    });
  } finally {
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  }
  console.log(`----\np2-leak-engine-night: ${pass} pass / ${fail} fail`);
  process.exit(fail ? 1 : 0);
})();
