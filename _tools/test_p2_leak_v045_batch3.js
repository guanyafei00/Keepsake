// P2 阻断测试（2026-12-12 v0.4.5 审查第三批：订阅/队列漏下组七条）
// ① 删帖判定 fresh 位移掩盖 ② partial 单条 known 永不记账 ③ 小红书去重键签名直链
// ④ B站 title/text 字段错位 ⑤ 通用回溯不查已处置+autoBackfill 入队即完成
// ⑥ 队列输出无行缓冲 ⑦ 确定性失败无尝试上限
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
let pass = 0, fail = 0;
const T = (name, fn) => { try { fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const aT = async (name, fn) => { try { await fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const src = rel => fs.readFileSync(path.join(__dirname, '..', rel), 'utf-8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-leak3-'));
const NOW = 1700000000000;
const itemsOf = ids => ids.map(id => ({ id }));

(async () => {
  const subs = require('../app/lib/subs');
  const queueMod = require('../app/lib/queue');

  // ---------- ① 删帖判定位置模型 ----------
  T('① 中间条目被删+同轮新帖：不再被 fresh 抵扣掩盖', () => {
    const sub = { kind: 'bilibili', known: ['a', 'b', 'c', 'd', 'e'], lastSeen: ['a', 'b', 'c', 'd', 'e'], goneSeen: {}, intervalMin: 10 };
    // d 被删、f 新帖入窗：旧实现 missing=[d] fresh=1 → 候选抵成空集
    const r = subs.judgeGone(sub, itemsOf(['f', 'a', 'b', 'c', 'e']), NOW);
    assert.strictEqual(r.suspected.d.n, 1, 'd 必须进疑似账本');
  });
  T('① 纯位移挤出尾部仍不误判；尾部删+新帖不可区分时冻结', () => {
    const sub = { kind: 'bilibili', known: ['a', 'b', 'c', 'd', 'e'], lastSeen: ['a', 'b', 'c', 'd', 'e'], goneSeen: {}, intervalMin: 10 };
    const r = subs.judgeGone(sub, itemsOf(['f', 'a', 'b', 'c', 'd']), NOW);
    assert.deepStrictEqual(r.suspected, {}, 'e 被 f 挤出不得计缺席');
  });
  T('① 尾部两条删+新帖+旧条目拉入：至少一条进账不全掩盖', () => {
    const sub = { kind: 'bilibili', known: ['a', 'b', 'c', 'd', 'e', 'g'], lastSeen: ['a', 'b', 'c', 'd', 'e'], goneSeen: {}, intervalMin: 10 };
    // d,e 删，f 新帖，g（已知旧条目）被拉入尾部
    const r = subs.judgeGone(sub, itemsOf(['f', 'a', 'b', 'c', 'g']), NOW);
    assert.ok(r.suspected.d && r.suspected.e, 'd/e 都应进账（拉入证据扣回位移额度）');
  });
  T('① 小作者删最老条目清单变短：不拿窗口收缩抵扣', () => {
    const sub = { kind: 'bilibili', known: ['a', 'b', 'c'], lastSeen: ['a', 'b', 'c'], goneSeen: {}, intervalMin: 10 };
    const r = subs.judgeGone(sub, itemsOf(['a', 'b']), NOW);
    assert.strictEqual(r.suspected.c.n, 1);
  });

  // ---------- ② partial 单条记账 ----------
  T('② partial/error 单条有产出即记账（文件名与 id 对不上也记）', () => {
    const it = { status: 'partial', engine: 'direct', url: 'https://www.xiaohongshu.com/explore/n1', _pageUrl: 'https://www.xiaohongshu.com/explore/n1' };
    assert.deepStrictEqual(queueMod.knownIdsToMark(it, ['n1'], ['/dl/xhs/作者/标题命名/01.jpg']), ['n1']);
    assert.deepStrictEqual(queueMod.knownIdsToMark({ ...it, status: 'error' }, ['n1'], ['/dl/a.jpg']), ['n1']);
    assert.deepStrictEqual(queueMod.knownIdsToMark(it, ['n1'], []), [], '无产出不记账');
  });
  T('② 容器/range 多条维持对账，漂移不记错', () => {
    const it = { status: 'partial', engine: 'gallery-dl', _range: '1-3', url: 'https://example.com/u', _producedIds: [] };
    assert.deepStrictEqual(queueMod.knownIdsToMark(it, ['a/1.jpg', 'a/2.jpg'], ['/dl/a/1.jpg']), ['a/1.jpg']);
    const single = { status: 'partial', engine: 'gallery-dl', _range: '2', url: 'https://example.com/u', _producedIds: [] };
    assert.deepStrictEqual(queueMod.knownIdsToMark(single, ['a/2.jpg'], ['/dl/a/9.jpg']), [], 'range 单条漂移产出不得冒认');
  });

  // ---------- ③ 小红书身份去重 ----------
  T('③ 同笔记签名直链不同也 duplicate，不并发双下', () => {
    const q = new queueMod.DownloadQueue(() => {});
    q.setGracefulStop(true);   // 不真跑下载，只验入队去重
    const page = 'https://www.xiaohongshu.com/explore/note1?xsec_token=abc';
    const p1 = { kind: 'images', directUrls: ['https://cdn.example/1.jpg?sign=AAA'], noteUrl: page };
    const p2 = { kind: 'images', directUrls: ['https://cdn.example/1.jpg?sign=BBB'], noteUrl: page };
    const t1 = q.add(page, { engine: 'direct', title: 'n', _directPayload: p1, _pageUrl: page, _subId: 's1', _knownIds: ['note1'] });
    const t2 = q.add(page, { engine: 'direct', title: 'n', _directPayload: p2, _pageUrl: page, _subId: 's1', _knownIds: ['note1'] });
    assert.ok(!t1.duplicate);
    assert.strictEqual(t2.duplicate, true, '签名不同不得绕过去重');
    assert.strictEqual([...q.items.values()].filter(x => x._pageUrl === page).length, 1);
    // 旧形态：url 是签名直链、_pageUrl 相同，同样去重
    const t3 = q.add('https://cdn.example/1.jpg?sign=CCC', { engine: 'direct', title: 'n', _directPayload: p2, _pageUrl: page, _subId: 's1', _knownIds: ['note1'] });
    assert.strictEqual(t3.duplicate, true);
  });
  T('③ xsec_token 轮换页面 URL 不同：knownId 相同仍 duplicate', () => {
    const q = new queueMod.DownloadQueue(() => {});
    q.setGracefulStop(true);
    const u1 = 'https://www.xiaohongshu.com/explore/note9?xsec_token=OLD';
    const u2 = 'https://www.xiaohongshu.com/explore/note9?xsec_token=NEW';
    q.add(u1, { engine: 'direct', title: 'n', _pageUrl: u1, _subId: 's1', _knownIds: ['note9'] });
    const t = q.add(u2, { engine: 'direct', title: 'n', _pageUrl: u2, _subId: 's1', _knownIds: ['note9'] });
    assert.strictEqual(t.duplicate, true);
  });
  T('③ main 小红书任务 url 用笔记页不用签名直链（源码契约）', () => {
    const main = src('app/main.js');
    assert.ok(main.includes('queue.add(noteUrl, { engine: \'direct\''), 'enqueueXhsNote 以 noteUrl 入队');
    assert.ok(!main.includes('queue.add(first,'), '不得再以签名直链入队');
  });

  // ---------- ④ B站字段 ----------
  T('④ normalizeBiliItems：旧探针只有 title 也补 text', () => {
    const items = subs.normalizeBiliItems([{ id: 'BV1', type: 'video', title: '含关键词的标题' }, { id: 'o1', type: 'opus', title: '图文' }]);
    assert.strictEqual(items[0].text, '含关键词的标题');
    assert.strictEqual(items[1].text, '图文');
  });
  T('④ bili_probe.py parse_items 出 text 全文（真跑 python）', () => {
    const py = [
      'import importlib.util, json',
      'spec = importlib.util.spec_from_file_location("bp", ' + JSON.stringify(path.join(__dirname, '..', 'app/tools/bili_probe.py')) + ')',
      'bp = importlib.util.module_from_spec(spec); spec.loader.exec_module(bp)',
      'data = {"items": [',
      ' {"id_str": "1", "modules": {"module_dynamic": {"major": {"archive": {"bvid": "BVx", "title": "视频标题关键词"}}}}},',
      ' {"id_str": "2", "modules": {"module_dynamic": {"richtext": {"nodes": [{"type": "RICH_TEXT_NODE_TYPE_TEXT", "text": "x"*40 + "尾部关键词"}]}, "major": {"opus": {"pictures": [{}]}}}}},',
      ']}',
      'print(json.dumps(bp.parse_items(data), ensure_ascii=False))',
    ].join('\n');
    const out = execFileSync('python3', ['-c', py], { encoding: 'utf-8' });
    const items = JSON.parse(out.trim());
    assert.strictEqual(items[0].text, '视频标题关键词');
    assert.ok(items[1].text.endsWith('尾部关键词'), 'opus text 须全文（关键词在 30 字后也要匹配）');
    assert.strictEqual(items[1].title.length, 30, 'title 保留截断展示名');
  });

  // ---------- ⑤⑦ 状态层 ----------
  const d = path.join(tmp, 'subs'); fs.mkdirSync(d, { recursive: true });
  subs.configure({ binDir: d, cookiePath: path.join(d, 'c.txt'), file: path.join(d, 'subs.json') });
  const w = subs.addWeread({ mpId: 'mp-leak3', url: 'https://mp.weixin.qq.com/s/x', name: '测试号' }).sub;
  const real = subs.get(w.id);
  real.baselined = true; real.checked = 1;
  real.known = ['old1', 'old2'];
  subs.save();

  T('⑦ 失败尝试账：退避递增、上限耗尽、force 绕过、成功清账', () => {
    subs.recordItemFailures(real.id, ['f1'], 'HTTP 404', NOW);
    let gate = subs.itemRetryGate(real, 'f1', NOW + 10 * 60000, false);
    assert.strictEqual(gate.ok, false); assert.strictEqual(gate.backoff, true);
    assert.strictEqual(subs.itemRetryGate(real, 'f1', NOW + 31 * 60000, false).ok, true, '退避到期可重试');
    for (let i = 0; i < 4; i++) subs.recordItemFailures(real.id, ['f1'], 'HTTP 404', NOW + i);
    gate = subs.itemRetryGate(real, 'f1', NOW + 999 * 86400000, false);
    assert.strictEqual(gate.ok, false); assert.strictEqual(gate.exhausted, true, '达上限自动通道停推');
    assert.strictEqual(subs.itemRetryGate(real, 'f1', NOW, true).ok, true, '手动 force 可重试');
    const listed = subs.list().find(x => x.id === real.id);
    assert.strictEqual(listed.failedCount, 1); assert.strictEqual(listed.failedExhausted, 1, '订阅卡显形数据');
    subs.markKnown(real.id, ['f1']);
    assert.strictEqual(subs.itemRetryGate(real, 'f1', NOW, false).ok, true, '成功落账清失败账');
    assert.ok((real.doneIds || []).includes('f1'), 'markKnown 同步记 doneIds');
  });

  await aT('⑦ checkSub：耗尽条目不入队不记 known、显形计数；force 入队', async () => {
    subs.recordItemFailures(real.id, ['new1'], 'gone', NOW);
    for (let i = 0; i < 4; i++) subs.recordItemFailures(real.id, ['new1'], 'gone', NOW);
    subs.setWereadFetcher(async () => [{ id: 'new1', type: 'feed', text: '新文', url: 'https://mp.weixin.qq.com/s/new1' }]);
    let enqueued = [];
    const r = await subs.checkSub(real, (s, it) => { enqueued.push(it.id); return true; });
    assert.deepStrictEqual(enqueued, [], '耗尽条目自动检查不得入队');
    assert.strictEqual(r.failSkipped, 1);
    assert.ok(/多次下载失败/.test(r.warning || ''), 'warning 显形');
    assert.ok(!real.known.includes('new1'), '不记 known（不永久放弃）');
    const r2 = await subs.checkSub(real, (s, it) => { enqueued.push(it.id); return true; }, { forceRetry: true });
    assert.deepStrictEqual(enqueued, ['new1'], '手动单查 force 入队');
    subs.setWereadFetcher(null);
    delete real.failAttempts.new1; subs.save();
  });

  await aT('⑤ backfill：跳过 doneIds 与失败耗尽，基线 known 照常回溯', async () => {
    subs.markKnown(real.id, ['old1']);   // old1 已处置；old2 仅基线 known
    subs.recordItemFailures(real.id, ['bad1'], '404', NOW);
    for (let i = 0; i < 4; i++) subs.recordItemFailures(real.id, ['bad1'], '404', NOW);
    subs.setWereadFetcher(async () => [
      { id: 'old1', type: 'feed', text: 'a', url: 'https://mp.weixin.qq.com/s/old1' },
      { id: 'old2', type: 'feed', text: 'b', url: 'https://mp.weixin.qq.com/s/old2' },
      { id: 'bad1', type: 'feed', text: 'c', url: 'https://mp.weixin.qq.com/s/bad1' },
    ]);
    const got = [];
    const r = await subs.backfill(real.id, async (s, it) => { got.push(it.id); });
    assert.deepStrictEqual(got, ['old2'], '只回溯未处置条目');
    assert.strictEqual(r.skippedDone, 1); assert.strictEqual(r.skippedFailed, 1);
    const got2 = [];
    await subs.backfill(real.id, async (s, it) => { got2.push(it.id); }, { force: true });
    assert.deepStrictEqual(got2.sort(), ['bad1', 'old2'], '手动回溯 force 重试失败条目、仍跳已处置');
    subs.setWereadFetcher(null);
  });

  T('⑤ autoBackfillDecision：活跃 wait / 取消停 / 整页完成清 / 否则 run', () => {
    const sub = { id: 's9', kind: 'bilibili', autoBackfill: true };
    assert.strictEqual(subs.autoBackfillDecision(sub, []), 'run');
    assert.strictEqual(subs.autoBackfillDecision(sub, [{ _subId: 's9', _backfillAuto: true, status: 'downloading' }]), 'wait');
    assert.strictEqual(subs.autoBackfillDecision(sub, [{ _subId: 's9', _backfillAuto: true, status: 'canceled' }]), 'clear-canceled');
    assert.strictEqual(subs.autoBackfillDecision({ ...sub, kind: 'x' }, [{ _subId: 's9', _backfillAuto: true, status: 'done' }]), 'clear-done');
    assert.strictEqual(subs.autoBackfillDecision(sub, [{ _subId: 's9', _backfillAuto: true, status: 'done' }]), 'run', '逐条型 done 后再跑一轮零新增才清');
    assert.strictEqual(subs.autoBackfillDecision({ ...sub, autoBackfill: false }, []), 'none');
    assert.strictEqual(subs.autoBackfillDecision({ ...sub, failAttempts: { x: { n: 1, nextAt: Date.now() + 3600000 } } }, []), 'wait', '退避未到期不重拉清单');
    assert.strictEqual(subs.autoBackfillDecision({ ...sub, failAttempts: { x: { n: 5, nextAt: null } } }, []), 'run', '已耗尽跑确认轮清标记');
    const main = src('app/main.js') + src('app/lib/ipc_backfill.js');   // S3 B1：回溯段已迁模块
    assert.ok(main.includes('autoBackfillDecision(real,'), 'main 接线判定');
    assert.ok(main.includes('!(r2.added > 0) && !(r2.pendingActive > 0)'), '零新增才清标记（入队即完成已废）');
    assert.ok(main.includes('_knownIds: [it.id], _backfill: true'), '回溯任务带记账 id');
  });

  // ---------- ⑥ 行缓冲 ----------
  T('⑥ chunk 分片截断 filepath 行：缓冲拼完整才记账', () => {
    const q = new queueMod.DownloadQueue(() => {});
    const it = { engine: 'gallery-dl', status: 'downloading', title: 't', _files: [], _knownIds: ['a/完整文件名.jpg'], fileCount: 0, progress: 0 };
    q.parseOutput(it, '/dl/a/完整文件', 'out');
    assert.deepStrictEqual(it._files, [], '半行不得记账');
    q.parseOutput(it, '名.jpg\n', 'out');
    assert.deepStrictEqual(it._files, ['/dl/a/完整文件名.jpg']);
    assert.deepStrictEqual(it._producedIds, ['a/完整文件名.jpg']);
  });
  T('⑥ stdout/stderr 交错不串行；flush 冲刷无换行末行', () => {
    const q = new queueMod.DownloadQueue(() => {});
    const it = { engine: 'yt-dlp', status: 'downloading', title: 'https://x', _files: [], progress: 0 };
    q.parseOutput(it, '[download] 42.', 'out');
    q.parseOutput(it, 'ERROR: something\n', 'err');
    q.parseOutput(it, '5%\n', 'out');
    assert.strictEqual(it.progress, 42.5);
    assert.strictEqual(it.error, 'ERROR: something');
    q.parseOutput(it, '/dl/final.mp4', 'out');   // 无换行末行
    assert.ok(!it._files.includes('/dl/final.mp4'));
    q.flushOutput(it);
    assert.ok(it._files.includes('/dl/final.mp4'), 'close 冲刷后末行入账');
  });

  // ---------- ⑦ main 接线契约 ----------
  T('⑦ onTerminal 记失败尝试、held 不计（源码契约）', () => {
    const main = src('app/main.js');
    assert.ok(main.includes('queue.onTerminal = it =>'), 'main 接线 onTerminal');
    assert.ok(main.includes('subs.recordItemFailures(subId, failed, it.error)'));
    const q = src('app/lib/queue.js');
    assert.ok(q.includes("['done', 'partial', 'error'].includes(status) && this.onTerminal"), 'held 不触发终态回调');
    const html = src('app/index.html')+ src('app/ui.js') + src('app/ui.css')   ; // S5a：index 拆分拼接
    assert.ok(html.includes('failedCount'), '订阅卡失败徽章显形');
  });

  console.log(`\n=== 结果：${pass} PASS / ${fail} FAIL ===`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error(e); process.exit(1); });
