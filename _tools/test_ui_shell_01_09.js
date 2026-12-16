// 壳层+01-09 未复刻补齐 evals（2026-12-14，纯 Node 离线）
// 覆盖：yt-dlp 速度/ETA 解析、忽略日期、转写队列 ETA/暂停/取消待转、
//       文稿正文 IPC 守卫、红点/档案总量/批量粘贴/错误专属动作等 UI 接线契约。
// 真机待验：真实 yt-dlp 进度行速度形态、文稿正文大文件截断呈现、批量粘贴逐条报数。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { DownloadQueue, configure } = require('../app/lib/queue');
const strategy = require('../app/lib/strategy');
const asr = require('../app/lib/asr');

let passed = 0, fail = 0;
function test(name, fn) {
  return Promise.resolve().then(fn).then(() => { passed++; console.log('  PASS ' + name); })
    .catch(e => { fail++; process.exitCode = 1; console.error('  FAIL ' + name + ' :: ' + (e && e.message)); });
}
const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf-8');
const main = fs.readFileSync(path.join(__dirname, '../app/main.js'), 'utf-8');
const preload = fs.readFileSync(path.join(__dirname, '../app/preload.js'), 'utf-8');

(async () => {
  console.log('== 壳层+01-09 evals ==');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-ui0109-'));
  configure({ cookiePath: path.join(tmp, 'cookies.txt'), outDir: path.join(tmp, 'out'), maxConcurrent: 1 });
  strategy.configure({ stateFile: path.join(tmp, 'site-state.json') });
  const q = new DownloadQueue(() => {});

  await test('yt-dlp 进度行解析速度与 ETA', () => {
    const it = { engine: 'yt-dlp', progress: 0, _files: [], _lineBufs: { out: '', err: '' } };
    q.parseOutput(it, '[download]  45.2% of  100.00MiB at    3.21MiB/s ETA 00:17\n', 'out');
    assert.strictEqual(it.progress, 45.2);
    assert.strictEqual(it.speed, '3.21MiB/s');
    assert.strictEqual(it.eta, '00:17');
  });

  await test('忽略落 ignoredAt 且名单带日期', () => {
    const a = q.add('https://example.com/x1', { engine: 'gallery-dl', title: 'X1' });
    assert.strictEqual(q.ignore(a.id), true);
    assert.ok(q.items.get(a.id).ignoredAt > 0);
    assert.ok(q.ignoredList().some(x => x.at > 0));
  });

  await test('转写队列 ETA/暂停/取消待转', async () => {
    let release;
    const gate = new Promise(r => { release = r; });
    const tq = asr.createTranscribeQueue(async (item, setProgress) => {
      if (item.mediaPath === 'a.mp4') { setProgress(50); await gate; }
      return { ok: 1 };
    });
    const p1 = tq.enqueue('a.mp4', 'manual').promise;
    const p2 = tq.enqueue('b.mp4', 'manual');
    await new Promise(r => setTimeout(r, 30));
    const st = tq.state();
    assert.ok(st.current && st.current.startedAt > 0, 'current.startedAt');
    assert.ok(st.current.etaSec != null && st.current.etaSec >= 0, 'etaSec 给出');
    assert.strictEqual(tq.cancel(p2.id), true, '待转可取消');
    assert.strictEqual(tq.cancel(st.current.id), false, '正在转不可取消（诚实）');
    assert.strictEqual(tq.setPaused(true), true);
    assert.strictEqual(tq.state().paused, true);
    release();
    await p1; await p2.promise;
  });

  await test('文稿正文 IPC：守卫+截断+preload', () => {
    assert.ok(main.includes("ipcMain.handle('archive:readText'"));
    assert.ok(main.includes('insideOutDir(String(filePath'));
    assert.ok(main.includes('truncated: st.size > CAP'));
    assert.ok(preload.includes('archiveReadText'));
    assert.ok(html.includes('rvDrawerTextBody'));
  });

  await test('壳层：红点接线/档案总量/管道明细', () => {
    assert.ok(html.includes('function refreshGuardDot()'));
    assert.ok(html.includes("dot.style.display = n ? '' : 'none'"));
    assert.ok(html.includes('<span class="side-cnt" id="l-fileAll"'));
    assert.ok(html.includes('管道运行中'));
  });

  await test('02/03：meta 分支/暂停占位/菜单五项/逐文件徽章', () => {
    assert.ok(html.includes('SUB_CONTENT_LABEL'));
    assert.ok(html.includes('已暂停：不自动检查'));
    assert.ok(html.includes('还没有归档内容">查看归档</button>'));
    assert.ok(html.includes('转写待处理'));
    assert.ok(html.includes('疑似消失 · 本地保留'));
    assert.ok(html.includes('近 7 天新增'));
  });

  await test('04/05/06：批量粘贴/主页二选一/并发真值/段折叠/错误专属动作', () => {
    assert.ok(html.includes('function openBatchPaste()'));
    assert.ok(html.includes('无法识别：'));
    assert.ok(html.includes('建订阅并回溯'));
    assert.ok(html.includes('只下载这一条'));
    assert.ok(!html.includes('回溯并发 1 ·'));
    assert.ok(html.includes('function toggleTaskSec'));
    // 2026-12-15：任务详情在任务页最上方（队列列表之前），队列内部滚动防整页截断
    const detailAt = html.indexOf('<div id="taskDetail">');
    const queueAt = html.indexOf('<div class="inset-group" id="rvQueueRows">');
    assert.ok(detailAt > 0 && queueAt > detailAt, '任务详情须在队列列表之前');
    assert.ok(html.includes('#page-tasks > #rvQueueRows { flex:1; min-height:180px; overflow-y:auto;'), '队列内部滚动');
    assert.ok(html.includes('点下方任务行切换详情') && !html.includes('点上方任务行切换详情'), '详情提示方向与新位置一致');
    for (const label of ['打开站点验证', '查看本地副本', '检查代理', '重新粘贴', '等待冷却', '去登录'])
      assert.ok(html.includes(label), label);
  });

  await test('07/08/09：标亮/徽章/相对日期/组件行/ETA 真接线', () => {
    assert.ok(html.includes('function markKw('));
    assert.ok(html.includes('<mark>'));
    assert.ok(html.includes('内容有编辑'));
    assert.ok(html.includes('function relDateTxt('));
    assert.ok(html.includes('AI 摘要'));
    assert.ok(html.includes('预计还需约'));
    assert.ok(html.includes('暂停队列'));
    assert.ok(!html.includes(`onclick="switchPage('tasks')">暂停 · 取消</button>`), '假按钮已撤');
  });

  console.log(`== 壳层+01-09 evals：${passed} PASS / ${fail} FAIL ==`);
  if (fail) process.exit(1);
})();
