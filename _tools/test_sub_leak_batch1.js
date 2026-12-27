// 2026-12-11 v0.4.3 审查第一批「订阅漏下组」阻断测试（P1-3~9 + 同域 P2）
// 确定性离线：queue/subs/xhs/weread 纯逻辑 + main.js 静态契约（main 依赖 electron 不可直载）
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const APP = path.join(__dirname, '..', 'app');
let pass = 0, fail = 0;
const t = (name, cond) => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name); } };

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-leak1-'));
  try {
    // ---------- queue：P1-4 去重键 / 同 URL 串行 / P1-7 取消闸 / P1-5 对账 ----------
    const queueMod = require(path.join(APP, 'lib', 'queue'));
    fs.mkdirSync(path.join(tmp, 'out'), { recursive: true });   // V07-03：产品启动即 mkdir outDir（main.js），测试环境对齐不变式
    queueMod.configure({ binDir: tmp, cookiePath: path.join(tmp, 'cookies.txt'), outDir: path.join(tmp, 'out'), userDataDir: tmp, minFreeMB: 0 });
    const q = new queueMod.DownloadQueue(() => {});
    q.setGracefulStop(true);   // 不真跑任务，只测入队/状态机

    const U = 'https://example.com/user/alice';
    const a1 = q.add(U, { engine: 'gallery-dl', _range: '1-3', _subId: 's1', _knownIds: ['a.jpg'] });
    const a2 = q.add(U, { engine: 'gallery-dl', _range: '1-3', _subId: 's1', _knownIds: ['b.jpg'] });
    t('P1-4 同参 duplicate 合并记账', a2.duplicate === true && a2.id === a1.id
      && q.items.get(a1.id)._knownIds.includes('a.jpg') && q.items.get(a1.id)._knownIds.includes('b.jpg'));
    const a3 = q.add(U, { engine: 'gallery-dl', _range: '1-5', _subId: 's1', _knownIds: ['c.jpg'] });
    t('P1-4 异 range 不合并、各建任务', !a3.duplicate && a3.id !== a1.id
      && !q.items.get(a1.id)._knownIds.includes('c.jpg') && q.items.get(a3.id)._knownIds.includes('c.jpg'));
    const a4 = q.add(U, { engine: 'gallery-dl', _range: '1-3', _audio: true, _subId: 's1', _knownIds: ['d.jpg'] });
    t('P1-4 异 audio 不合并', !a4.duplicate && a4.id !== a1.id);
    const V = 'https://example.com/video/1';
    const v1 = q.add(V, { engine: 'yt-dlp', _playlistItems: '1-3' });
    const v2 = q.add(V, { engine: 'yt-dlp', _playlistItems: '4-6' });
    const v3 = q.add(V, { engine: 'direct' });
    t('P1-4 异 playlistItems/engine 不合并', !v2.duplicate && !v3.duplicate && v2.id !== v1.id && v3.id !== v1.id);

    // 同 URL 串行：A downloading 时同 URL 的 B 不得启动，异 URL 的 C 可启动
    const q2 = new queueMod.DownloadQueue(() => {});
    q2.setGracefulStop(true);
    const b1 = q2.add('https://example.com/same', { engine: 'unknown' });
    const b2 = q2.add('https://example.com/same', { engine: 'gallery-dl', _range: '1-2' });
    const b3 = q2.add('https://example.com/other', { engine: 'unknown' });
    q2.items.get(b1.id).status = 'downloading'; q2.items.get(b1.id)._wasActive = true; q2.active = 1;
    q2.stopNew = false; q2.tick();
    t('P1-4 同 URL 串行：B 被 A 挡住仍 queued', q2.items.get(b2.id).status === 'queued');
    t('P1-4 异 URL 不受挡（C 已启动并 error 收尾）', q2.items.get(b3.id).status === 'error');
    q2.items.get(b1.id).status = 'done'; q2.items.get(b1.id)._wasActive = false; q2.active = 0;
    q2.tick();
    t('P1-4 A 结束后 B 补位启动', q2.items.get(b2.id).status !== 'queued');

    // P1-7：探测阶段取消/忽略/删除后迟到回调不得落盘
    const dp = require(path.join(APP, 'lib', 'directprobe'));
    function probeTask(url) {
      const it = q.add(url, { engine: 'direct', title: 'orig' });
      const body = q.items.get(it.id);
      body.status = 'downloading'; body._wasActive = true;
      const seq = (body._runSeq = (body._runSeq || 0) + 1);
      return { body, seq };
    }
    const p1 = probeTask('https://www.kuaishou.com/short-video/aaa1');
    q.cancel(p1.body.id);
    t('P1-7 cancel 递增 _runSeq 作废本轮', p1.body._runSeq === p1.seq + 1 && !q._isLive(p1.body, p1.seq));
    q._runDirectDownload(p1.body, () => {}, p1.seq,
      { site: 'kuaishou', kind: 'video', url: 'https://example.com/v.mp4', title: 'SHOULD-NOT-LAND', uploader: 'x' },
      dp, () => {}, () => {});
    t('P1-7 取消后探测回调不启动下载（标题未被回填/无落盘）', p1.body.title === 'orig' && p1.body.status === 'canceled');
    const p2 = probeTask('https://www.kuaishou.com/short-video/aaa2');
    q.ignore(p2.body.id);
    t('P1-7 ignore 后 _isLive=false', p2.body.status === 'ignored' && !q._isLive(p2.body, p2.seq));
    const p3 = probeTask('https://www.kuaishou.com/short-video/aaa3');
    q.remove(p3.body.id);
    t('P1-7 remove 后 _isLive=false 且任务已删', !q.items.has(p3.body.id) && !q._isLive(p3.body, p3.seq));

    // P1-5 对账
    const rec = queueMod.reconcileKnownIds;
    t('P1-5 漂移全不命中 → 一条不记', rec(['a.jpg', 'b.jpg'], ['/out/c.jpg', '/out/d.jpg']).length === 0);
    t('P1-5 部分命中只记命中', JSON.stringify(rec(['a.jpg', 'b.jpg'], ['/out/b.jpg', '/out/c.jpg'])) === '["b.jpg"]');
    t('P1-5 windows 清洗/目录差异归一命中',
      rec(['twitter/user/123_标题: test.jpeg'], ['D:\\out\\twitter\\user\\123_标题_ test.jpg']).length === 1);
    t('P1-5 无产出记录不记 known（下轮重试，防漂移漏下）', rec(['a.jpg'], []).length === 0);

    // parseOutput：gdl 新下文件绝对路径行须捕获（对账前提）；🔴#5 修复后 fileCount 只计新下载（跳过行不计），_files 仍三条全收
    const fake = { engine: 'gallery-dl', status: 'downloading', _files: [], fileCount: 0, progress: 0, error: null };
    q.parseOutput(fake, '/tmp/out/alice/1.jpg\n# /tmp/out/alice/2.jpg\nD:\\Downloads\\alice\\3.mp4\nERROR boom\n');
    t('P1-5 gdl 产出行捕获（新下/跳过/win 路径）', fake._files.length === 3 && fake.fileCount === 2);

    // ---------- subs：P1-6 基线 / 知乎频率 / restoreIncrement ----------
    const subsFile = path.join(tmp, 'subs.json');
    fs.writeFileSync(subsFile, JSON.stringify([
      { id: 'empty-base', kind: 'weread', mpId: 'MP1', name: '空清单号', known: [], checked: 1, intervalMin: 30 },
      { id: 'fresh-sub', kind: 'weread', mpId: 'MP2', name: '新号', known: [], checked: 0, intervalMin: 30 },
      { id: 'zhihu1', kind: 'zhihu-user', url: 'https://www.zhihu.com/people/x', name: '知乎号', known: [], checked: 3, intervalMin: 30 },
    ]));
    const subs = require(path.join(APP, 'lib', 'subs'));
    subs.configure({ binDir: tmp, cookiePath: path.join(tmp, 'cookies.txt'), file: subsFile });
    t('P1-6 存量 checked>0 空 known 迁移 baselined=true', subs.get('empty-base').baselined === true);
    t('P1-6 存量 checked=0 仍待基线', subs.get('fresh-sub').baselined === false);
    let feedItems = [{ id: 'art1', type: 'feed', text: '首批', url: 'https://mp.weixin.qq.com/s/aaa1' }];
    subs.setWereadFetcher(async () => feedItems);
    const seen1 = [];
    await subs.checkSub(subs.get('empty-base'), (s, it) => { seen1.push(it.id); return true; });
    t('P1-6 空清单基线后首批走增量入队（不被吞）', seen1.length === 1 && seen1[0] === 'art1');
    const seen2 = [];
    await subs.checkSub(subs.get('fresh-sub'), (s, it) => { seen2.push(it.id); return true; });
    t('P1-6 新订阅首检仍建基线不入队', seen2.length === 0 && subs.get('fresh-sub').baselined === true
      && subs.get('fresh-sub').known.includes('art1'));
    feedItems = [{ id: 'art2', type: 'feed', text: '第二篇', url: 'https://mp.weixin.qq.com/s/aaa2' }, ...feedItems];
    const seen3 = [];
    await subs.checkSub(subs.get('fresh-sub'), (s, it) => { seen3.push(it.id); return true; });
    t('P1-6 基线后新内容增量入队', seen3.length === 1 && seen3[0] === 'art2');

    const up = subs.update('zhihu1', { intervalMin: 10 });
    t('P2 知乎频率下限：10 分钟档显形拒绝保持 30', up.ok === false && subs.get('zhihu1').intervalMin === 30);
    subs.update('zhihu1', { intervalMin: 60 });
    t('P2 知乎频率 60 档可设', subs.get('zhihu1').intervalMin === 60);

    const backup = require(path.join(APP, 'lib', 'backup'));
    const inc = backup.extractIncrement({ known: [], checked: 1, baselined: true });
    t('P1-6 迁移包带 baselined', inc && inc.baselined === true);

    // ---------- xhs：P1-9 stream 对象形态 ----------
    const xhs = require(path.join(APP, 'lib', 'xhs'));
    const media = { stream: { EF4: [], EF5: [{ masterUrl: 'https://v.example/low.mp4', videoBitrate: 500 }],
      EF6: [{ masterUrl: 'https://v.example/high.mp4', videoBitrate: 2000 }] } };
    t('P1-9 flatten stream 对象分组', xhs.flattenXhsStreams(media).length === 2
      && xhs.pickBestXhsStream(media).masterUrl.endsWith('high.mp4'));
    const state = { note: { currentNoteId: 'n1', noteDetailMap: { n1: { note: {
      title: '视频笔记', noteId: 'n1', user: { nickname: '作者' },
      video: { media },
      imageList: [{ urlDefault: 'https://img.example/cover.jpg' }],
    } } } } };
    const parsed = dp.parseXhsState(state, 'n1');
    t('P1-9 视频笔记不误判图组（stream 对象优先于封面）',
      parsed && parsed.kind === 'video' && parsed.url.endsWith('high.mp4'));
    const imgState = { note: { currentNoteId: 'n2', noteDetailMap: { n2: { note: {
      title: '图文', noteId: 'n2', user: { nickname: '作者' },
      imageList: [{ urlDefault: 'https://img.example/1.jpg' }],
    } } } } };
    t('P1-9 纯图文仍判图组', dp.parseXhsState(imgState, 'n2').kind === 'images');

    // ---------- weread：url null 过滤 ----------
    const weread = require(path.join(APP, 'lib', 'weread'));
    const fakeGet = async (url) => {
      if (url.includes('/api/mp/cover')) return { ok: true, data: { name: '某号', title: '最新', reviewId: 'MP_WXS_1_!bad' } };
      return { ok: true, data: { reviews: [{ subReviews: [
        { review: { reviewId: 'MP_WXS_1_TokenOk1', mpInfo: { title: '有链', originalId: 'TokenOk1' } } },
        { review: { reviewId: 'MP_WXS_1_!bad2', mpInfo: { title: '无链' } } },
      ] }] } };
    };
    const items = await weread.fetchForSub({ mpId: 'MP_WXS_1' }, 1, fakeGet);
    t('P2 公众号 url null 条目过滤（cover+articles）',
      items.length === 1 && items[0].url === 'https://mp.weixin.qq.com/s/TokenOk1' && items.mpName === '某号');

    // ---------- main.js 静态契约（P1-3/P1-8/P2 main 侧） ----------
    const mainSrc = fs.readFileSync(path.join(APP, 'main.js'), 'utf-8');
    const bfSrc = fs.readFileSync(path.join(APP, 'lib/ipc_backfill.js'), 'utf-8');   // S3 B1
    t('P1-3 快手增量入队传 engine direct', /const t3 = queue\.add\(url2, \{ engine: 'direct'/.test(mainSrc));
    t('P1-3 快手回溯入队传 engine direct', (mainSrc + bfSrc).includes("s.kind === 'kuaishou-user' ? 'direct'"));
    t('P1-8 转写/摘要 main 侧 Set + 写回本体',
      mainSrc.includes('_transcribeQueued') && mainSrc.includes('body._transcribed = true')
      && mainSrc.includes('_summaryQueued') && mainSrc.includes('body._summarized = true'));
    t('P1-5 onDone gdl range 对账后记 known', mainSrc.includes('knownIdsToMark(it, it._knownIds, outFiles)'));   // 第三批②记账口径收敛 queue.knownIdsToMark（容器仍走 reconcileKnownIds 对账）
    t('P2 重启恢复传 _playlistItems', mainSrc.includes('_playlistItems: raw._playlistItems'));
    const mainSrc2 = mainSrc + bfSrc;   // S3 B1：回溯段已迁模块
    t('P2 回溯跳过只认活跃任务',
      mainSrc2.includes("['queued', 'downloading', 'held'].includes(x.status)") && mainSrc2.includes("liveUrls.add(x._pageUrl || x.url)") && mainSrc2.includes('liveUrls.has(url)'));   // 第三批③身份键（含 _pageUrl）仍只认活跃任务（2026-12-19 改 Set O(1) 查重）
    t('P2 X/gdl 回溯 maxBackfill → range', (mainSrc2.match(/_range: real\.maxBackfill > 0 \? `1-\$\{real\.maxBackfill\}`/g) || []).length === 2);
    t('P2 feed 无链接返回 skip 记 known', mainSrc.includes("if (!url2) return 'skip';"));
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
  console.log(`\n${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FAIL 异常', e); process.exit(1); });
