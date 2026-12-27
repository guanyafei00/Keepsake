// P1 三条阻断测试（2026-12-12 v0.4.4 审查第一批）：
// ① 忽略 gdl/X 容器型任务不毒化订阅（主页 URL 不进黑名单、存量毒化自愈、条目级仍拦截）
// ② 公众号 articles 不可用 → cover-only 标 partial 显形、不推进基线、中间篇下轮可补
// ③ 迁移包 sourceManifest 尊重「不含来源索引」且导出前清洗敏感参数
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
const T = (name, fn) => { try { fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const aT = async (name, fn) => { try { await fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-p1-'));
const HOME = 'https://x.com/someuser';

(async () => {
  // ---------- ① queue 容器型忽略 ----------
  const { DownloadQueue, configure, isContainerTask } = require('../app/lib/queue');
  const strategy = require('../app/lib/strategy');
  // 存量毒化：旧版已把订阅主页写进黑名单
  fs.writeFileSync(path.join(tmp, 'ignored-urls.json'), JSON.stringify([{ url: HOME, title: '旧毒化', at: 1 }]));
  fs.mkdirSync(path.join(tmp, 'out'), { recursive: true });   // V07-03：产品启动即 mkdir outDir（main.js），测试环境对齐不变式，否则掉盘保护会 hold 任务
  configure({ cookiePath: path.join(tmp, 'cookies.txt'), outDir: path.join(tmp, 'out'), maxConcurrent: 1 });
  strategy.configure({ stateFile: path.join(tmp, 'site-state.json') });
  const q = new DownloadQueue(() => {});
  q.setGracefulStop(true);   // 只验入队/忽略语义，不真跑引擎
  const ignoredBatches = [];
  q.onIgnore = it => ignoredBatches.push(it._knownIds || null);

  T('isContainerTask 判别：range/回溯全量=容器，条目级=非容器', () => {
    assert.strictEqual(isContainerTask({ engine: 'gallery-dl', _range: '1-3', _subId: 's1', _knownIds: ['a'] }), true);
    assert.strictEqual(isContainerTask({ engine: 'gallery-dl', _range: null, _subId: 's1' }), true, 'gdl 回溯全量');
    assert.strictEqual(isContainerTask({ engine: 'gallery-dl', _subId: 's1', _knownIds: ['a'] }), false, '条目级');
    assert.strictEqual(isContainerTask({ engine: 'yt-dlp', _playlistItems: '1-3' }), true);
    assert.strictEqual(isContainerTask({ engine: 'gallery-dl' }), false, '手动单帖');
  });

  let rangeTask;
  T('存量毒化自愈：主页在黑名单时 range 任务照常入队（不落 ignored）', () => {
    rangeTask = q.add(HOME, { engine: 'gallery-dl', _range: '1-2', _subId: 's1', _knownIds: ['p1', 'p2'], title: '[订阅] 新内容 #1-2' });
    assert.strictEqual(rangeTask.status, 'queued');
  });
  T('忽略 range 任务：不写黑名单 + 清存量毒化 + onIgnore 带本批条目 id', () => {
    assert.strictEqual(q.ignore(rangeTask.id), true);
    assert.strictEqual(q.items.get(rangeTask.id).status, 'ignored');
    assert.ok(!q.ignoredList().some(it => it.url === HOME), '主页不得在黑名单');
    assert.deepStrictEqual(ignoredBatches[ignoredBatches.length - 1], ['p1', 'p2'], '本批 id 交 main 记 known 防重推');
  });
  T('忽略后后续更新照常入队（订阅未毒化）', () => {
    const next = q.add(HOME, { engine: 'gallery-dl', _range: '1-1', _subId: 's1', _knownIds: ['p3'], title: '[订阅] 新内容 #1' });
    assert.strictEqual(next.status, 'queued');
    const backfill = q.add(HOME, { engine: 'gallery-dl', _range: null, _subId: 's1', title: '[订阅回溯] 全量' });
    assert.strictEqual(backfill.status, 'queued', '回溯全量同样不被拦');
  });
  T('条目级忽略语义不变：进黑名单且同链再入队被拦截', () => {
    const item = q.add('https://x.com/someuser/status/123', { engine: 'gallery-dl', _subId: 's1', _knownIds: ['p9'] });
    assert.strictEqual(q.ignore(item.id), true);
    assert.ok(q.ignoredList().some(it => it.url.includes('/status/123')));
    const again = q.add('https://x.com/someuser/status/123', { engine: 'gallery-dl', _subId: 's1', _knownIds: ['p9'] });
    assert.strictEqual(again.status, 'ignored');
  });

  // ---------- ② weread partial ----------
  const weread = require('../app/lib/weread');
  const cover = { ok: true, data: { name: '某号', title: '最新篇', reviewId: 'MP_WXS_1_tokenNew1' } };
  await aT('fetchForSub：articles -2041 → 只剩 cover 且标 partial+原因', async () => {
    const items = await weread.fetchForSub({ mpId: 'MP_WXS_1' }, 1, async url =>
      url.includes('/api/mp/cover') ? cover : { ok: false, errCode: -2041, reason: '风控' });
    assert.strictEqual(items.length, 1);
    assert.strictEqual(items.partial, true);
    assert.ok(/中间篇/.test(items.partialReason || ''));
  });
  await aT('fetchForSub：articles 成功 → 叠加中间篇且不标 partial', async () => {
    const articles = { ok: true, data: { reviews: [{ subReviews: [
      { review: { reviewId: 'MP_WXS_1_tokenNew1', mpInfo: { title: '最新篇', originalId: 'tokenNew1' } } },
      { review: { reviewId: 'MP_WXS_1_tokenMid1', mpInfo: { title: '中间篇', originalId: 'tokenMid1' } } },
    ] }] } };
    const items = await weread.fetchForSub({ mpId: 'MP_WXS_1' }, 1, async url =>
      url.includes('/api/mp/cover') ? cover : articles);
    assert.strictEqual(items.length, 2);
    assert.ok(!items.partial);
  });

  // subs 层：partial 不推进基线 / 增量中间篇下轮可补 / warning 显形
  const subsFile = path.join(tmp, 'subs.json');
  fs.writeFileSync(subsFile, JSON.stringify([
    { id: 'w-new', kind: 'weread', mpId: 'MP1', name: '新号', known: [], checked: 0, baselined: false, intervalMin: 30 },
    { id: 'w-old', kind: 'weread', mpId: 'MP2', name: '老号', known: ['old1'], checked: 5, baselined: true, intervalMin: 30 },
  ]));
  const subs = require('../app/lib/subs');
  subs.configure({ binDir: tmp, cookiePath: path.join(tmp, 'c.txt'), file: subsFile });
  const feed = (id) => ({ id, type: 'feed', text: id, url: 'https://mp.weixin.qq.com/s/' + id });
  await aT('checkSub：cover-only partial 首检不建基线（baselinePending）+ warning 显形', async () => {
    const items = [feed('new1')]; items.partial = true; items.partialReason = '公众号文章列表接口暂不可用，本轮仅检查到最新一篇，中间篇将在接口恢复后补查';
    subs.setWereadFetcher(async () => items);
    const seen = [];
    const r = await subs.checkSub(subs.get('w-new'), (s, it) => { seen.push(it.id); return true; });
    assert.strictEqual(r.partial, true);
    assert.ok(/中间篇/.test(r.warning || ''), 'warning 显形: ' + r.warning);
    assert.strictEqual(subs.get('w-new').baselined, false, 'cover 单条不得当完整清单推进基线');
    assert.strictEqual(subs.get('w-new').baselinePending, true);
    assert.deepStrictEqual(seen, [], '基线未建不下载');
  });
  await aT('checkSub：已基线订阅 partial 轮最新篇照常入队，中间篇下轮完整清单补上', async () => {
    const partialItems = [feed('new2')]; partialItems.partial = true; partialItems.partialReason = '中间篇待补';
    subs.setWereadFetcher(async () => partialItems);
    const seen = [];
    let r = await subs.checkSub(subs.get('w-old'), (s, it) => { seen.push(it.id); return true; });
    assert.strictEqual(r.partial, true);
    assert.deepStrictEqual(seen, ['new2'], '最新篇不因 partial 被吞');
    subs.markKnown('w-old', ['new2']);   // 模拟下载成功落账
    // articles 恢复：中间篇 mid1 出现在完整清单，未记 known → fresh 补入队
    subs.setWereadFetcher(async () => [feed('new2'), feed('mid1'), feed('old1')]);
    r = await subs.checkSub(subs.get('w-old'), (s, it) => { seen.push(it.id); return true; });
    assert.ok(!r.partial);
    assert.deepStrictEqual(seen, ['new2', 'mid1'], '中间篇下轮可补');
  });
  await aT('backfill：partial 清单透传 partial（main 据此不清 autoBackfill）', async () => {
    const items = [feed('new2')]; items.partial = true;
    subs.setWereadFetcher(async () => items);
    const r = await subs.backfill('w-old', async () => {});
    assert.strictEqual(r.partial, true);
    subs.setWereadFetcher(null);
  });

  // ---------- ③ backup sourceManifest ----------
  const backup = require('../app/lib/backup');
  const dirtyManifest = {
    'https://www.xiaohongshu.com/explore/abc?xsec_token=SECRET1&foo=bar#frag': {
      archiveId: 'https://www.xiaohongshu.com/explore/abc?xsec_token=SECRET1&foo=bar#frag',
      url: 'https://user:pass@www.xiaohongshu.com/explore/abc?xsec_token=SECRET1&sign=SIG&foo=bar#token=FRAG',
      via: 'sub', subId: 's1', title: '笔记', capturedAt: 1700000000000, expectedFiles: 2, actualFiles: 1,
      files: [{ rp: 'a/1.jpg', size: 10, verifiedAt: 1700000000000, sha256: null },
              { rp: '/abs/evil.jpg', size: 1 }, { rp: '../escape.jpg', size: 1 }],
      junkField: 'drop-me',
    },
    bad: { url: 'javascript:alert(1)', files: [] },
  };
  T('buildBundle：manifest 导出清洗（敏感参数/fragment/凭据/绝对路径/未知字段全剥）', () => {
    const b = backup.buildBundle({ settings: {}, subs: [], sourceManifest: dirtyManifest, includeSourceIndex: true });
    const text = JSON.stringify(b);
    for (const leak of ['SECRET1', 'SIG', 'FRAG', 'user:pass', 'evil.jpg', 'escape.jpg', 'junkField', 'javascript:'])
      assert.ok(!text.includes(leak), '不得泄漏: ' + leak);
    const recs = Object.values(b.sourceManifest);
    assert.strictEqual(recs.length, 1);
    assert.ok(recs[0].url.includes('foo=bar'), '内容参数保留');
    assert.deepStrictEqual(recs[0].files.map(f => f.rp), ['a/1.jpg']);
    assert.ok(b.includes.includes('sourceManifest'));
  });
  T('buildBundle：「不含来源索引」时 manifest 一并关掉', () => {
    const b = backup.buildBundle({ settings: {}, subs: [], sourceIndex: { k: { url: 'https://e.com/1' } }, sourceManifest: dirtyManifest, includeSourceIndex: false });
    assert.ok(!('sourceManifest' in b) && !('sourceIndex' in b));
    assert.ok(!b.includes.includes('sourceManifest'));
  });
  T('collect：includeSourceIndex=false 不导 manifest；true 时清洗后计数', () => {
    fs.writeFileSync(path.join(tmp, 'settings.json'), '{}');
    fs.writeFileSync(path.join(tmp, 'subs2.json'), '[]');
    fs.writeFileSync(path.join(tmp, 'manifest.json'), JSON.stringify(dirtyManifest));
    const base = { settingsFile: path.join(tmp, 'settings.json'), subsFile: path.join(tmp, 'subs2.json'), manifestFile: path.join(tmp, 'manifest.json') };
    const off = backup.collect({ ...base, includeSourceIndex: false });
    assert.ok(off.ok && !off.bundle.sourceManifest && off.counts.sourceManifest === 0);
    const on = backup.collect({ ...base, includeSourceIndex: true });
    assert.ok(on.ok && on.bundle.sourceManifest && on.counts.sourceManifest === 1);
    assert.ok(!JSON.stringify(on.bundle).includes('SECRET1'));
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(fail ? `\n${fail} FAIL` : `\nall ${pass} PASS`);
  process.exit(fail ? 1 : 0);
})();
