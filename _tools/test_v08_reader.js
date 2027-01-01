// V08-05 阅读器（先红后绿）：
//   ① outline 基础：notesPathFor/formatTime/normalizeNotes/空笔记
//   ② generateOutline：30 分钟 300 句 → 8–15 段（目标 12）；覆盖连续；短素材 2 段；空/单句；
//      长停顿/句末标点切块；过多合并、不足拆分、maxSegments 上限
//   ③ notes.json 原子保存/读取/坏文件/版本不符
//   ④ 高亮：upsert/更新/不存在/空文本拒绝/非法时间/颜色白名单/排序/删除/搜索/导出 Markdown/上限
//   ⑤ Side 问答上下文：问题在前、超预算截断按词命中+邻句、无命中取前 40 句、大纲片段、parseCitations、appendQa FIFO
//   ⑥ ipc_reader：9 条通道 handler（open/list/genOutline/hlSave/hlDel/ask/exportHl/saveNotes/shot）
//      + 越界拒绝 + AI 未配提示 + 注入 ffmpegRun + 注入 textindex（高亮自动同步全文索引）
//   ⑦ 接线契约：IPC 基线 233、preload、main 注册、ai.TASKS.readerAsk/readerOutline、独立阅读页 UI 函数/容器、CSS 类、textindex.removeDoc 导出、outline 零 electron
//   ⑧ V08-05 续：AI 写大纲标题摘要（开关/回退/解析）+ reader:list 文档列表 + 带点文件名 notes 路径不串号 + 草稿同步
// 离线确定性：临时目录，不碰真实用户目录与网络。
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const ROOT = path.join(__dirname, '..');
const src = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + ' :: ' + (e && e.message || e)); }
};
function makeCues(n, stepMs = 6000, durMs = 5000) {
  const out = [];
  for (let i = 0; i < n; i++) out.push({ start: i * stepMs, end: i * stepMs + durMs, src: '第' + (i + 1) + '句字幕内容，讲的是第' + (i + 1) + '件事。', dst: '' });
  return out;
}

(async () => {
  const O = require('../app/lib/outline');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-reader-'));

  // ① 基础
  await t('① notesPathFor/formatTime/normalizeNotes：同名 .notes.json；mm:ss 与 h:mm:ss；坏字段清洗、颜色白名单、id 去重、按时间排序、qa 上限', async () => {
    assert.strictEqual(O.notesPathFor('D:/dl/foo.mp4'), 'D:/dl/foo.notes.json');
    assert.strictEqual(O.notesPathFor('D:\\dl\\foo.zh.srt'), 'D:\\dl\\foo.zh.notes.json');
    assert.strictEqual(O.notesPathFor('D:/dl/a.b.mp4'), 'D:/dl/a.b.notes.json');
    assert.strictEqual(O.formatTime(0), '00:00');
    assert.strictEqual(O.formatTime(5000), '00:05');
    assert.strictEqual(O.formatTime(754000), '12:34');
    assert.strictEqual(O.formatTime(3723000), '1:02:03');
    assert.strictEqual(O.formatTime(-10), '00:00');
    const n0 = O.normalizeNotes(null);
    assert.deepStrictEqual(n0, { v: 1, at: 0, outline: null, highlights: [], qa: [] });
    const raw = {
      v: 1, at: 123,
      outline: { at: 1, durationMs: 999999, segments: [
        { startMs: 10000, endMs: 20000, title: '后段', summary: 's', shot: '' },
        { startMs: 0, endMs: 10000, title: '', summary: 'x'.repeat(900), shot: '' },
        { startMs: -1, endMs: 5, title: 'bad', summary: '', shot: '' },
        { startMs: 5, endMs: 2, title: 'bad2', summary: '', shot: '' },
      ] },
      highlights: [
        { id: 'b', startMs: 9000, endMs: 10000, text: '后', note: '', color: 'purple' },
        { id: 'a', startMs: 1000, endMs: 2000, text: '前', note: '注', color: 'green' },
        { id: 'a', startMs: 3000, endMs: 4000, text: '重复 id', note: '', color: 'blue' },
        { id: '', startMs: 4500, endMs: 5000, text: '', note: '', color: 'yellow' },
        { startMs: -5, endMs: 9, text: 'neg', note: '' },
      ],
      qa: Array.from({ length: 40 }, (_, i) => ({ q: 'q' + i, a: 'a' + i, at: i })),
    };
    const n = O.normalizeNotes(raw);
    assert.strictEqual(n.outline.segments.length, 2, '非法段剔除');
    assert.strictEqual(n.outline.segments[0].startMs, 0);
    assert.strictEqual(n.outline.segments[0].title, '第 1 段', '空标题给默认');
    assert.ok(n.outline.segments[0].summary.length <= 400);
    assert.strictEqual(n.outline.segments[1].title, '后段');
    assert.strictEqual(n.highlights.length, 3, '空文本剔除、neg 剔除');
    assert.strictEqual(n.highlights[0].startMs, 1000, '按开始时间排序');
    assert.strictEqual(n.highlights.find(h => h.text === '后').color, 'yellow', '未知颜色回黄');
    assert.strictEqual(n.highlights.find(h => h.text === '前').color, 'green');
    const ids = n.highlights.map(h => h.id);
    assert.strictEqual(new Set(ids).size, ids.length, 'id 不重复');
    assert.ok(ids.every(id => /^[\w-]+$/.test(id)), 'id 合法');
    assert.strictEqual(n.qa.length, O.MAX_QA, 'qa 上限 30');
  });

  // ② 时间戳大纲
  await t('② generateOutline：30 分钟 300 句 → 8–15 段；段首尾衔接且覆盖全片；每段标题/摘要非空；空输入/单句/短素材/maxSegments 边界', async () => {
    const cues = makeCues(300);
    const o = O.generateOutline(cues, { now: 111 });
    assert.strictEqual(o.at, 111);
    assert.ok(o.segments.length >= 8 && o.segments.length <= 15, '接受 8–15 段，实际 ' + o.segments.length);
    assert.strictEqual(o.segments.length, 12, '30 分钟按 2.5 分钟/段 → 12 段');
    assert.strictEqual(o.segments[0].startMs, 0);
    assert.strictEqual(o.segments[o.segments.length - 1].endMs, cues[cues.length - 1].end);
    for (let i = 0; i < o.segments.length; i++) {
      const s = o.segments[i];
      assert.ok(s.endMs > s.startMs, '段时长 > 0');
      assert.ok(s.title && s.title.length <= 25, '标题非空且截断：' + s.title);
      assert.ok(s.summary && s.summary.length <= 81, '摘要有');
      if (i > 0) assert.ok(s.startMs >= o.segments[i - 1].endMs, '段不重叠且按时间递增');
    }
    assert.strictEqual(O.generateOutline([], {}).segments.length, 0);
    const one = O.generateOutline([{ start: 0, end: 4000, src: '只有一句。' }], {});
    assert.strictEqual(one.segments.length, 1);
    assert.strictEqual(one.segments[0].title, '只有一句。');
    const short = O.generateOutline(makeCues(50, 6000, 5000), {});   // 5 分钟 → 2 段
    assert.strictEqual(short.segments.length, 2);
    const capped = O.generateOutline(makeCues(300), { maxSegments: 8 });
    assert.strictEqual(capped.segments.length, 8);
    const capped1 = O.generateOutline(makeCues(30), { maxSegments: 1 });
    assert.strictEqual(capped1.segments.length, 1);
    // 长停顿切块：短素材目标段数由时长决定（19s → 1 段，maxSegments 只是上限不强制撑满）
    const gapCues = [{ start: 0, end: 1000, src: '甲。' }, { start: 6000, end: 7000, src: '乙。' }, { start: 12000, end: 13000, src: '丙。' }, { start: 18000, end: 19000, src: '丁。' }];
    const go = O.generateOutline(gapCues, { durationMs: 19000, maxSegments: 2 });
    assert.strictEqual(go.segments.length, 1);
    assert.strictEqual(go.segments[0].startMs, 0);
    assert.strictEqual(go.segments[0].endMs, 19000);
    // 同样 4 句但声明 10 分钟时长、上限 2 段：停顿时切出 4 块 → 合并到 2 段且不重叠
    const go2 = O.generateOutline(gapCues, { durationMs: 600000, maxSegments: 2 });
    assert.strictEqual(go2.segments.length, 2);
    assert.ok(go2.segments[1].startMs >= go2.segments[0].endMs);
    // 过滤空 src、去重排序
    const messy = O.generateOutline([{ start: 5000, end: 6000, src: '后。' }, { start: 0, end: 1000, src: '   ' }, { start: 0, end: 2000, src: '前。' }], { durationMs: 6000, maxSegments: 2 });
    assert.ok(messy.segments.every(s => s.startMs === 0 || s.startMs === 5000));
    assert.strictEqual(messy.durationMs, 6000);
  });

  // ③ notes.json 读写
  await t('③ saveNotes/loadNotes：原子写盘、往返一致、坏文件/非 v1 → null、notesPathFor 同目录', async () => {
    const f = path.join(tmp, 'a.notes.json');
    assert.strictEqual(O.loadNotes(f), null, '不存在 → null');
    assert.strictEqual(O.saveNotes(f, { highlights: [{ startMs: 0, endMs: 1000, text: 'hi' }] }).ok, true);
    const back = O.loadNotes(f);
    assert.strictEqual(back.v, 1);
    assert.ok(back.at > 0);
    assert.strictEqual(back.highlights.length, 1);
    assert.ok(!fs.readdirSync(tmp).some(n => /\.tmp-/.test(n)), '无临时文件残留');
    fs.writeFileSync(path.join(tmp, 'bad.notes.json'), '{oops');
    assert.strictEqual(O.loadNotes(path.join(tmp, 'bad.notes.json')), null);
    fs.writeFileSync(path.join(tmp, 'v2.notes.json'), JSON.stringify({ v: 2, highlights: [] }));
    assert.strictEqual(O.loadNotes(path.join(tmp, 'v2.notes.json')), null);
  });

  // ④ 高亮
  await t('④ 高亮：upsert 新增/更新/不存在/空文本/非法时间；颜色白名单；删除；搜索（正文与批注、大小写）；导出 Markdown；上限 2000', async () => {
    let notes = O.emptyNotes();
    const r1 = O.upsertHighlight(notes, { startMs: 1000, endMs: 3000, text: '第一处重点', note: '这里重要', color: 'green' });
    assert.strictEqual(r1.ok, true);
    assert.ok(r1.highlight.id);
    assert.strictEqual(r1.notes.highlights.length, 1);
    const r2 = O.upsertHighlight(r1.notes, { startMs: 5000, endMs: 7000, text: '第二处', color: 'nope' });
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.notes.highlights.length, 2);
    assert.strictEqual(r2.highlight.color, 'yellow', '非法颜色回默认黄');
    const r3 = O.upsertHighlight(r2.notes, { id: r1.highlight.id, startMs: 1000, endMs: 3500, text: '改后的重点', note: '', color: 'blue' });
    assert.strictEqual(r3.ok, true);
    assert.strictEqual(r3.notes.highlights.length, 2, '带 id 更新不新增');
    assert.strictEqual(r3.notes.highlights.find(h => h.id === r1.highlight.id).text, '改后的重点');
    assert.strictEqual(O.upsertHighlight(notes, { id: 'missing-id', startMs: 0, endMs: 10, text: 'x' }).ok, false);
    assert.strictEqual(O.upsertHighlight(notes, { startMs: 0, endMs: 10, text: '  ', note: '' }).ok, false, '空文本+空批注拒绝');
    assert.strictEqual(O.upsertHighlight(notes, { startMs: 0, endMs: 10, note: '只有批注' }).ok, true, '只有批注可保存');
    assert.strictEqual(O.upsertHighlight(notes, { startMs: 20, endMs: 10, text: 'x' }).ok, false, '结束早于开始拒绝');
    assert.strictEqual(O.upsertHighlight(notes, { startMs: -1, endMs: 10, text: 'x' }).ok, false);
    // 搜索
    const all = O.searchHighlights(r3.notes, '');
    assert.strictEqual(all.length, 2);
    assert.strictEqual(O.searchHighlights(r3.notes, '第二').length, 1);
    assert.strictEqual(O.searchHighlights(r2.notes, '这里重要').length, 1, '批注字段可搜');
    // 更新后 r1 批注已清空、正文已改 → 搜「重要」不中
    assert.strictEqual(O.searchHighlights(r3.notes, '重要').length, 0);
    // 导出
    assert.strictEqual(O.exportHighlightsMd(O.emptyNotes()), '');
    const md = O.exportHighlightsMd(r3.notes, { title: '测试视频' });
    assert.ok(md.startsWith('# 高亮与批注 · 测试视频'));
    assert.ok(md.includes('- **[00:01 – 00:03]** 改后的重点'));
    assert.ok(md.includes('- **[00:05 – 00:07]** 第二处'));
    const withNote = O.exportHighlightsMd(O.upsertHighlight(notes, { startMs: 0, endMs: 2000, text: '句一', note: '我的批注' }).notes, {});
    assert.ok(withNote.includes('  - 批注：我的批注'));
    // 删除
    const del = O.removeHighlight(r3.notes, r2.highlight.id);
    assert.strictEqual(del.ok, true);
    assert.strictEqual(del.notes.highlights.length, 1);
    assert.strictEqual(O.removeHighlight(del.notes, 'nope').ok, false);
    // 上限
    const full = O.emptyNotes();
    for (let i = 0; i < O.MAX_HIGHLIGHTS; i++) full.highlights.push({ id: 'x' + i, startMs: i, endMs: i + 1, text: 't' + i, note: '', color: 'yellow', at: 0 });
    const over = O.upsertHighlight(full, { startMs: 1, endMs: 2, text: '再来一条' });
    assert.strictEqual(over.ok, false);
    assert.ok(/上限/.test(over.reason));
  });

  // ⑤ Side 问答
  await t('⑤ buildAskPrompt：问题永远在最前；短视频字幕全量纳入；长字幕超预算按词命中+邻句裁剪且不超预算；大纲片段进入；parseCitations 去重/非法跳过；appendQa FIFO 30', async () => {
    const cues = makeCues(10, 6000, 5000);
    const p = O.buildAskPrompt({ question: '讲了什么？', cues, outline: { segments: [{ startMs: 0, endMs: 30000, title: '第一段' }] } });
    assert.ok(p.startsWith('问题：讲了什么？\n\n'), '问题在最前');
    assert.ok(p.includes('视频大纲（仅供参考）：\n1. [00:00] 第一段'));
    assert.ok(p.includes('[00:00] 第1句字幕内容'));
    assert.ok(p.includes('[00:54] 第10句字幕内容'));
    // 长素材：2500 句，问特定词
    const long = [];
    for (let i = 0; i < 2500; i++) long.push({ start: i * 2000, end: i * 2000 + 1500, src: '填充内容第' + i + '条，闲聊一些无关的事情。' });
    long[1800].src = '这里专门提到了独特的量子纠缠实验结论。';
    long[1820].src = '量子纠缠的后续验证在另一段。';
    const prompt = O.buildAskPrompt({ question: '量子纠缠实验的结论是什么？', cues: long, maxChars: 6000 });
    assert.ok(prompt.startsWith('问题：量子纠缠实验的结论是什么？\n\n'));
    assert.ok(prompt.includes('量子纠缠实验结论') || prompt.includes('量子纠缠实验'), '命中句保留');
    assert.ok(prompt.includes('量子纠缠的后续验证'), '邻句一并保留');
    assert.ok(prompt.length <= 6000 + 120, '总长受预算控制：' + prompt.length);
    assert.ok(!prompt.includes('[00:00] 填充内容第0条'), '开头无关句被裁掉');
    // 无命中 → 取前 40 句
    const p2 = O.buildAskPrompt({ question: 'zzzzqqqq', cues: long, maxChars: 3000 });
    assert.ok(p2.includes('填充内容第0条'));
    assert.ok(!p2.includes('填充内容第1200条'));
    // 引用解析
    const cits = O.parseCitations('结论在 [12:34]，另外 [1:02:03] 也提到；重复 [12:34]；非法 [12:99] 与 [99:99:99]。');
    assert.deepStrictEqual(cits, [{ label: '12:34', startMs: 754000 }, { label: '1:02:03', startMs: 3723000 }]);
    assert.strictEqual(O.parseCitations('没有引用').length, 0);
    // questionTerms
    const terms = O.questionTerms('AI 字幕 翻译 srtPolish');
    assert.ok(terms.includes('ai') && terms.includes('srtpolish') && terms.includes('字幕'));
    // appendQa FIFO
    let n = O.emptyNotes();
    for (let i = 0; i < 35; i++) n = O.appendQa(n, '问题' + i, '回答' + i);
    assert.strictEqual(n.qa.length, O.MAX_QA);
    assert.strictEqual(n.qa[0].q, '问题5');
    assert.strictEqual(n.qa[n.qa.length - 1].q, '问题34');
    assert.strictEqual(O.appendQa(n, '', 'x').qa.length, O.MAX_QA, '空问题不追加');
  });

  // ⑥ ipc_reader handler
  await t('⑥ ipc_reader：8 通道——open→notes；genOutline 落盘；hlSave/hlDel→.notes.json + 自动写 .highlights.md 同步索引；exportHl；ask 注入 aiRun 捕获 prompt/引用/落 qa；未配 AI 明确提示；saveNotes 全量保存；shot 注入 ffmpegRun；越界/坏输入拒绝', async () => {
    const R = require('../app/lib/ipc_reader');
    const ai = require('../app/lib/ai');
    const outDir = path.join(tmp, 'out');
    const ud = path.join(tmp, 'ud');
    fs.mkdirSync(outDir, { recursive: true });
    fs.mkdirSync(ud, { recursive: true });
    const media = path.join(outDir, '测试视频.mp4');
    fs.writeFileSync(media, Buffer.from('fake-mp4'));
    const cues = makeCues(300);
    // 写一个 300 句的 srt
    const srt = path.join(outDir, '测试视频.srt');
    const pad = (n, w) => String(n).padStart(w, '0');
    const fmt = ms => pad(Math.floor(ms / 3600000), 2) + ':' + pad(Math.floor(ms % 3600000 / 60000), 2) + ':' + pad(Math.floor(ms % 60000 / 1000), 2) + ',' + pad(ms % 1000, 3);
    fs.writeFileSync(srt, cues.map((c, i) => (i + 1) + '\n' + fmt(c.start) + ' --> ' + fmt(c.end) + '\n' + c.src + '\n').join('\n'), 'utf8');
    const insideOutDir = p => { try { const r = path.resolve(String(p || '')); return (r === path.resolve(outDir) || r.startsWith(path.resolve(outDir) + path.sep)) ? r : null; } catch (e) { return null; } };
    const handlers = {};
    const ipcMain = { handle: (ch, fn) => { handlers[ch] = fn; } };
    const aiCalls = [];
    const idxCalls = [];
    const fakeTextindex = {
      reindex: (entries, opts) => { idxCalls.push({ op: 'reindex', entries, opts }); return { indexed: 1, skipped: 0, removed: 0 }; },
      removeDoc: p => { idxCalls.push({ op: 'removeDoc', p }); },
    };
    let aiReadyFlag = true;
    R.configure(() => ({
      userData: ud, insideOutDir, _engineFetchImpl: null, textindex: fakeTextindex,
      aiRun: async (task, prompt) => { aiCalls.push({ task, prompt }); return '结论见 [00:05]，另见 [12:34]。'; },
      ffmpegRun: (ff, args) => { const out = args[args.length - 1]; fs.writeFileSync(out, Buffer.from('PNG')); return { status: 0, stderr: '' }; },
      enginePick: () => 'C:/fake/ffmpeg.exe',
    }));
    R.registerIpc(ipcMain);
    const chans = ['reader:open', 'reader:saveNotes', 'reader:genOutline', 'reader:hlSave', 'reader:hlDel', 'reader:ask', 'reader:shot', 'reader:exportHl', 'reader:list'];
    for (const c of chans) assert.strictEqual(typeof handlers[c], 'function', '注册 ' + c);
    assert.strictEqual(Object.keys(handlers).length, 9);

    const open = handlers['reader:open']({}, { filePath: srt });
    assert.strictEqual(open.ok, true, JSON.stringify(open));
    assert.strictEqual(open.cues.length, 300);
    assert.strictEqual(open.mediaPath, media);
    assert.strictEqual(open.notesFile, path.join(outDir, '测试视频.notes.json'));
    assert.strictEqual(open.notes.highlights.length, 0);
    assert.ok(!handlers['reader:open']({}, { filePath: path.join(tmp, 'x.srt') }).ok, '越界拒绝');

    const gen = await handlers['reader:genOutline']({}, { filePath: srt, cues });
    assert.strictEqual(gen.ok, true, JSON.stringify(gen));
    assert.ok(gen.outline.segments.length >= 8 && gen.outline.segments.length <= 15, '段数 8–15：' + gen.outline.segments.length);
    assert.ok(fs.existsSync(open.notesFile), '落盘 .notes.json');
    assert.strictEqual(JSON.parse(fs.readFileSync(open.notesFile, 'utf8')).outline.segments.length, gen.outline.segments.length);

    const hl = handlers['reader:hlSave']({}, { filePath: srt, highlight: { startMs: 1000, endMs: 3000, text: '重点句', note: '批注内容', color: 'green' } });
    assert.strictEqual(hl.ok, true, JSON.stringify(hl));
    assert.strictEqual(hl.notes.highlights.length, 1);
    assert.strictEqual(hl.notes.outline.segments.length, gen.outline.segments.length, '保存高亮不清掉大纲');
    const mdPath = path.join(outDir, '测试视频.highlights.md');
    assert.ok(fs.existsSync(mdPath), '自动写 .highlights.md');
    assert.ok(fs.readFileSync(mdPath, 'utf8').includes('重点句'));
    assert.ok(idxCalls.some(c => c.op === 'reindex' && c.opts && c.opts.prune === false && c.entries[0].key === mdPath), '高亮同步全文索引（prune:false）');
    const diskNotes = JSON.parse(fs.readFileSync(open.notesFile, 'utf8'));
    assert.strictEqual(diskNotes.highlights.length, 1);
    assert.strictEqual(diskNotes.highlights[0].note, '批注内容');

    const ex = handlers['reader:exportHl']({}, { filePath: srt });
    assert.strictEqual(ex.ok, true);
    assert.strictEqual(ex.path, mdPath);
    assert.ok(ex.count === 1 && fs.readFileSync(ex.path, 'utf8').includes('批注内容'));

    const ask = await handlers['reader:ask']({}, { filePath: srt, question: '关键结论是什么？', cues });
    assert.strictEqual(ask.ok, true, JSON.stringify(ask));
    assert.strictEqual(aiCalls.length, 1);
    assert.strictEqual(aiCalls[0].task, 'readerAsk');
    assert.ok(aiCalls[0].prompt.startsWith('问题：关键结论是什么？\n\n'), '问题在前');
    assert.deepStrictEqual(ask.citations, [{ label: '00:05', startMs: 5000 }, { label: '12:34', startMs: 754000 }]);
    assert.strictEqual(ask.notes.qa.length, 1);
    assert.strictEqual(JSON.parse(fs.readFileSync(open.notesFile, 'utf8')).qa.length, 1, 'qa 落盘');
    const askEmpty = await handlers['reader:ask']({}, { filePath: srt, question: '  ' });
    assert.strictEqual(askEmpty.ok, false);

    const del = handlers['reader:hlDel']({}, { filePath: srt, id: hl.highlight.id });
    assert.strictEqual(del.ok, true);
    assert.strictEqual(del.notes.highlights.length, 0);
    assert.ok(!fs.existsSync(mdPath), '无高亮后清理 .highlights.md');
    assert.ok(idxCalls.some(c => c.op === 'removeDoc' && c.p === mdPath), '摘除索引条目');
    assert.strictEqual(handlers['reader:exportHl']({}, { filePath: srt }).ok, false, '无高亮导出拒绝');

    // 全量保存
    const saved = handlers['reader:saveNotes']({}, { filePath: srt, notes: Object.assign({}, gen.notes, { outline: Object.assign({}, gen.outline, { segments: gen.outline.segments.map((s, i) => i === 0 ? Object.assign({}, s, { shot: 'x.png' }) : s) }) }) });
    assert.strictEqual(saved.ok, true);
    assert.strictEqual(JSON.parse(fs.readFileSync(open.notesFile, 'utf8')).outline.segments[0].shot, 'x.png');

    // 截图：文件不存在的原因、时间钳制、ffmpeg 失败原因
    const shot = handlers['reader:shot']({}, { filePath: srt, ms: 5000 });
    assert.strictEqual(shot.ok, true, JSON.stringify(shot));
    assert.strictEqual(shot.path, path.join(outDir, '测试视频.shots', 'shot-00-05.png'));
    assert.ok(fs.existsSync(shot.path));
    const shotDir = path.join(outDir, '测试视频.shots');
    assert.ok(shotDir.startsWith(outDir));
    // srt 无同名媒体 → 拒绝
    const srt2 = path.join(outDir, 'pure.srt');
    fs.writeFileSync(srt2, '1\n00:00:00,000 --> 00:00:01,000\nhello\n');
    const shotNoMedia = handlers['reader:shot']({}, { filePath: srt2, ms: 1000 });
    assert.strictEqual(shotNoMedia.ok, false);
    // ffmpeg 失败
    R.configure(() => ({
      userData: ud, insideOutDir, textindex: fakeTextindex,
      ffmpegRun: () => ({ status: 1, stderr: 'boom' }), enginePick: () => 'ffmpeg',
    }));
    const shotFail = handlers['reader:shot']({}, { filePath: srt, ms: 1000 });
    assert.strictEqual(shotFail.ok, false);
    assert.ok(/截图失败|ffmpeg/.test(shotFail.reason));
    // 未配 AI（无 aiRun 且 ai 不 ready）→ 明确提示
    try { ai.configure({ url: '', key: '', model: '' }); } catch (e) {}
    R.configure(() => ({ userData: ud, insideOutDir, textindex: fakeTextindex }));
    const noAi = await handlers['reader:ask']({}, { filePath: srt, question: '问题' });
    assert.strictEqual(noAi.ok, false);
    assert.ok(/配置 AI/.test(noAi.reason), '提示配置 AI：' + noAi.reason);
    // textindex 缺省/抛错也不影响保存
    R.configure(() => ({ userData: ud, insideOutDir, textindex: { reindex: () => { throw new Error('idx boom'); }, removeDoc: () => {} } }));
    const hl2 = handlers['reader:hlSave']({}, { filePath: srt, highlight: { startMs: 0, endMs: 500, text: '索引挂了也要保存' } });
    assert.strictEqual(hl2.ok, true);
  });

  // ⑧ V08-05 续：AI 写大纲 + reader:list + 带点文件名 notes + textindex.removeDoc
  await t('⑧ AI 写大纲标题摘要 + reader:list + 带点文件名 notes 路径不串号 + 草稿同步', async () => {
    // AI 提示词/解析（纯函数）
    const segs = [{ startMs: 0, endMs: 6000, title: '旧1', summary: '旧摘要1' }, { startMs: 6000, endMs: 12000, title: '旧2', summary: '旧摘要2' }];
    const p2 = O.buildOutlineAiPrompt(segs, makeCues(2));
    assert.ok(/分段文本/.test(p2) && /1\. \[00:00–00:06\] 第1句字幕内容/.test(p2) && /2\. \[00:06–00:12\] 第2句/.test(p2), 'prompt 含分段带时间码文本');
    assert.ok(/只输出严格 JSON/.test(p2));
    const pa = O.parseOutlineAi('```json\n{"items":[{"i":1,"title":"开场","summary":"引出主题"},{"i":2,"title":"展开","summary":"解释细节"}]}\n```', segs);
    assert.strictEqual(pa.applied, 2);
    assert.strictEqual(pa.segments[0].title, '开场'); assert.strictEqual(pa.segments[1].summary, '解释细节');
    assert.strictEqual(segs[0].title, '旧1', '不原地改入参');
    const paBad = O.parseOutlineAi('抱歉我不能', segs);
    assert.strictEqual(paBad.applied, 0);
    const paArr = O.parseOutlineAi('[{"index":0,"title":"零基"}]', segs);
    assert.strictEqual(paArr.segments[0].title, '零基', '0 基 index 兼容');
    const paShort = O.parseOutlineAi('{"items":[{"i":9,"title":"越界"},{"i":1,"title":"  "}]}', segs);
    assert.strictEqual(paShort.applied, 0, '越界/空标题不计');

    // IPC：AI 开关 + reader:list + 带点文件名
    const R = require('../app/lib/ipc_reader');
    const outDir = path.join(tmp, 'out2'); const ud = path.join(tmp, 'ud2');
    fs.mkdirSync(path.join(outDir, 'sub'), { recursive: true }); fs.mkdirSync(ud, { recursive: true });
    const pad = (n, w) => String(n).padStart(w, '0');
    const fmt = ms => pad(Math.floor(ms / 3600000), 2) + ':' + pad(Math.floor(ms % 3600000 / 60000), 2) + ':' + pad(Math.floor(ms % 60000 / 1000), 2) + ',' + pad(ms % 1000, 3);
    const writeSrt = fp => fs.writeFileSync(fp, makeCues(4).map((c, i) => (i + 1) + '\n' + fmt(c.start) + ' --> ' + fmt(c.end) + '\n' + c.src + '\n').join('\n'), 'utf8');
    const dotted = path.join(outDir, 'my.lecture.2024.srt');
    writeSrt(dotted);
    fs.writeFileSync(path.join(outDir, 'my.lecture.2024.mp4'), Buffer.from('fake'));
    writeSrt(path.join(outDir, 'plain.srt'));
    fs.writeFileSync(path.join(outDir, 'plain.wav'), Buffer.from('fake'));
    writeSrt(path.join(outDir, 'sub', 'nested.srt'));
    fs.mkdirSync(path.join(outDir, 'sub', 'nested.shots'), { recursive: true });
    const insideOutDir = p => { try { const r = path.resolve(String(p || '')); return (r === path.resolve(outDir) || r.startsWith(path.resolve(outDir) + path.sep)) ? r : null; } catch (e) { return null; } };
    const handlers = {}; const ipcMain = { handle: (ch, fn) => { handlers[ch] = fn; } };
    const aiCalls = [];
    let st = { readerAiOutline: false };
    const reset = (extra) => R.configure(() => Object.assign({ userData: ud, insideOutDir, outDir: () => outDir, settings: { get: () => st }, textindex: { reindex: () => {}, removeDoc: () => {} } }, extra || {}));
    reset({ aiRun: async (task, prompt) => { aiCalls.push({ task, prompt }); return '{"items":[{"i":1,"title":"AI标题一","summary":"AI摘要一"}]}'; } });
    R.registerIpc(ipcMain);
    // 带点文件名 notes 路径不再被剥两次
    const od = handlers['reader:open']({}, { filePath: dotted });
    assert.strictEqual(od.ok, true, JSON.stringify(od));
    assert.strictEqual(od.notesFile, path.join(outDir, 'my.lecture.2024.notes.json'), '带点文件名不串号：' + od.notesFile);
    // 开关关：不调 AI，规则式
    const g0 = await handlers['reader:genOutline']({}, { filePath: dotted });
    assert.strictEqual(g0.ok, true); assert.strictEqual(g0.ai, false); assert.strictEqual(aiCalls.length, 0);
    assert.ok(!g0.outline.ai);
    // 开关开 + AI 就绪：用 AI 标题摘要并落盘标记
    st = { readerAiOutline: true };
    const g1 = await handlers['reader:genOutline']({}, { filePath: dotted });
    assert.strictEqual(g1.ok, true, JSON.stringify(g1)); assert.strictEqual(g1.ai, true); assert.strictEqual(aiCalls.length, 1);
    assert.strictEqual(aiCalls[0].task, 'readerOutline');
    assert.strictEqual(g1.outline.segments[0].title, 'AI标题一');
    assert.strictEqual(g1.outline.ai, true);
    const onDisk = JSON.parse(fs.readFileSync(od.notesFile, 'utf8'));
    assert.strictEqual(onDisk.outline.ai, true, 'notes.json 保留 ai 标记');
    assert.strictEqual(onDisk.outline.segments[0].title, 'AI标题一');
    // 开关开但未配 AI → 回退规则式 + 提示
    reset({ aiRun: undefined });
    const g2 = await handlers['reader:genOutline']({}, { filePath: dotted });
    assert.strictEqual(g2.ok, true); assert.strictEqual(g2.ai, false);
    assert.ok(/配置 AI/.test(g2.aiNote), '未配 AI 提示：' + g2.aiNote);
    // 开关开但 AI 抛错 → 回退规则式 + 提示
    reset({ aiRun: async () => { throw new Error('net down'); } });
    const g3 = await handlers['reader:genOutline']({}, { filePath: dotted });
    assert.strictEqual(g3.ok, true); assert.strictEqual(g3.ai, false);
    assert.ok(/回退规则式/.test(g3.aiNote) && /net down/.test(g3.aiNote));
    // AI 返回垃圾 → 回退规则式 + 提示
    reset({ aiRun: async () => '不是 JSON' });
    const g4 = await handlers['reader:genOutline']({}, { filePath: dotted });
    assert.strictEqual(g4.ok, true); assert.strictEqual(g4.ai, false);
    assert.ok(/无法解析/.test(g4.aiNote));
    // reader:list：列出 3 个文档（嵌套/带点/纯文本），带媒体标记与笔记计数；kw 过滤；shots 目录不进
    reset({});
    const ls = handlers['reader:list']({}, {});
    assert.strictEqual(ls.ok, true, JSON.stringify(ls));
    const titles = ls.items.map(x => x.title).sort();
    assert.deepStrictEqual(titles, ['my.lecture.2024', 'nested', 'plain']);
    const itD = ls.items.find(x => x.title === 'my.lecture.2024');
    assert.ok(itD.mediaPath.endsWith('my.lecture.2024.mp4') && itD.hasNotes === true && itD.segCount >= 1, '列表带笔记与大纲段数');
    assert.ok(ls.items.find(x => x.title === 'plain').mediaPath.endsWith('plain.wav'));
    assert.ok(!ls.items.some(x => /shots/.test(x.srtPath)));
    const lsKw = handlers['reader:list']({}, { kw: 'lec' });
    assert.strictEqual(lsKw.items.length, 1);
    assert.ok(/my\.lecture\.2024/.test(lsKw.items[0].title));
    const lsKw2 = handlers['reader:list']({}, { kw: 'NEST' });
    assert.strictEqual(lsKw2.items.length, 1);
    assert.ok(/nested/.test(lsKw2.items[0].title));
    // 无 outDir → 明确拒绝
    R.configure(() => ({ userData: ud, insideOutDir, settings: { get: () => st } }));
    assert.strictEqual(handlers['reader:list']({}, {}).ok, false);
  });

  // ⑨ V08-05 续：存档文章并入独立阅读页（article.md → list/open/hl/ask/export，无时间轴禁用大纲与截图）
  await t('⑨ 存档文章并入阅读页：parseArticleMd/buildArticleAskPrompt + 文章列表/打开/高亮/导出/问答 + 禁用大纲截图', async () => {
    const RA = require('../app/lib/reader_article');
    const R = require('../app/lib/ipc_reader');
    const outDir = path.join(tmp, 'art'); const ud = path.join(tmp, 'artud');
    const artDir = path.join(outDir, '公众号文章');
    fs.mkdirSync(path.join(artDir, 'assets'), { recursive: true }); fs.mkdirSync(ud, { recursive: true });
    const md = '# 文章标题\n\n> 作者甲 · 2026-01-01\n> 原文：https://example.com/a\n\n第一段正文内容。\n\n![配图](assets/pic.png)\n\n## 小标题\n\n第二段正文内容，包含重点。\n';
    fs.writeFileSync(path.join(artDir, 'article.md'), md, 'utf8');
    fs.writeFileSync(path.join(artDir, 'meta.json'), JSON.stringify({ title: '存档文章标题', author: '作者甲', publishTime: '2026-01-01', url: 'https://example.com/a' }), 'utf8');
    fs.writeFileSync(path.join(artDir, 'index.html'), '<html></html>', 'utf8');
    fs.writeFileSync(path.join(artDir, 'assets', 'pic.png'), Buffer.from('PNG'), 'utf8');
    const parsed = RA.parseArticleMd(md, artDir);
    assert.strictEqual(parsed.title, '文章标题');
    assert.ok(parsed.blocks.length >= 4, '拆出标题/段落/图片/小标题');
    const img = parsed.blocks.find(b => b.kind === 'img');
    assert.ok(img && img.src === path.join(artDir, 'assets', 'pic.png'), '本地图片解析到 assets 内');
    const bad = RA.parseArticleMd('# T\n\n![逃逸](../secret.png)\n\n![伪协议](javascript:alert(1))\n\n正文。\n', artDir);
    assert.ok(!bad.blocks.some(b => b.kind === 'img' && /secret|javascript/.test(b.src || '')), '拒绝目录外图片与伪协议');
    const ap = RA.buildArticleAskPrompt({ question: '重点是什么？', md, maxChars: 60 });
    assert.ok(ap.startsWith('问题：重点是什么？\n\n'), '文章问答问题在前');
    assert.ok(ap.length < 260, '文章超长截断');

    const insideOutDir = p => { try { const r = path.resolve(String(p || '')); return (r === path.resolve(outDir) || r.startsWith(path.resolve(outDir) + path.sep)) ? r : null; } catch (e) { return null; } };
    const handlers = {}; const aiCalls = []; const idxCalls = [];
    R.configure(() => ({
      userData: ud, insideOutDir, outDir: () => outDir,
      settings: { get: () => ({ readerAiOutline: false }) },
      textindex: { reindex: (e, o) => idxCalls.push({ e, o }), removeDoc: p => idxCalls.push({ rm: p }) },
      aiRun: async (task, prompt) => { aiCalls.push({ task, prompt }); return '这篇讲的是第一段正文内容。'; },
    }));
    R.registerIpc(ipcMainLocal(handlers));
    function ipcMainLocal(h) { return { handle: (ch, fn) => { h[ch] = fn; } }; }

    const ls = handlers['reader:list']({}, {});
    assert.strictEqual(ls.ok, true, JSON.stringify(ls));
    const artIt = ls.items.find(x => x.title === '存档文章标题');
    assert.ok(artIt && artIt.kind === 'article' && artIt.srtPath === path.join(artDir, 'article.md'), '文章进列表');
    const openDir = handlers['reader:open']({}, { filePath: artDir });
    assert.strictEqual(openDir.ok, true, JSON.stringify(openDir));
    assert.strictEqual(openDir.kind, 'article');
    assert.strictEqual(openDir.title, '存档文章标题');
    assert.strictEqual(openDir.notesFile, path.join(artDir, 'article.notes.json'));
    assert.ok(openDir.article && openDir.article.blocks.length >= 4 && Array.isArray(openDir.cues) && openDir.cues.length === 0);
    const openMd = handlers['reader:open']({}, { filePath: path.join(artDir, 'article.md') });
    assert.strictEqual(openMd.ok, true);
    assert.strictEqual(openMd.kind, 'article');
    assert.strictEqual(handlers['reader:open']({}, { filePath: path.join(tmp, 'outside', 'article.md') }).ok, false, '越界文章拒绝');

    const hl = handlers['reader:hlSave']({}, { filePath: artDir, highlight: { para: 3, startMs: 0, endMs: 0, text: '第一段正文内容。', note: '写出来', color: 'blue' } });
    assert.strictEqual(hl.ok, true, JSON.stringify(hl));
    assert.strictEqual(hl.notes.highlights[0].para, 3, '段落号保留');
    const artMdPath = path.join(artDir, 'article.highlights.md');
    assert.ok(fs.existsSync(artMdPath) && /第 4 段/.test(fs.readFileSync(artMdPath, 'utf8')) && !/00:00/.test(fs.readFileSync(artMdPath, 'utf8')), '文章高亮导出用段落号而非时间码');
    assert.ok(idxCalls.some(c => c.o && c.o.prune === false && c.e[0].key === artMdPath), '文章高亮同步全文索引');
    const ex = handlers['reader:exportHl']({}, { filePath: artDir });
    assert.strictEqual(ex.ok, true);
    assert.strictEqual(ex.count, 1);
    const ask = await handlers['reader:ask']({}, { filePath: artDir, question: '重点是什么？' });
    assert.strictEqual(ask.ok, true, JSON.stringify(ask));
    assert.strictEqual(aiCalls.length, 1);
    assert.strictEqual(aiCalls[0].task, 'readerAsk');
    assert.ok(aiCalls[0].prompt.startsWith('问题：重点是什么？\n\n') && /第一段正文内容/.test(aiCalls[0].prompt), '文章问答走正文 prompt');
    assert.strictEqual(ask.notes.qa.length, 1);
    assert.strictEqual((await handlers['reader:genOutline']({}, { filePath: artDir })).ok, false, '文章无时间轴，禁用大纲');
    assert.strictEqual(handlers['reader:shot']({}, { filePath: artDir, ms: 0 }).ok, false, '文章禁用截图');
    const ui = src('app/ui.js');
    assert.ok(/function rdrRenderArticleBody\b/.test(ui), '阅读页渲染文章正文');
    assert.ok(/async function openArticle\(p\)\s*\{[\s\S]{0,200}return rdrOpenDoc\(p\);/.test(ui), '档案文章阅读入口统一走阅读页');
  });

  // ⑦ 接线契约
  await t('⑦ 接线契约：IPC 基线 233（+8 reader:*）；ipc_reader 无 electron 顶层依赖；main require/configure/register；preload 8 接口；ai.readerAsk；UI 函数/onclick/容器；CSS 类；outline 零 electron', async () => {
    const base = src('_tools/ipc_channels_baseline.txt').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    assert.strictEqual(base.length, 241, '基线 220 + V08-05 阅读器 8 通道 + 评论 1 + 手机访问 4 + 同步 3');
    for (const c of ['reader:open', 'reader:saveNotes', 'reader:genOutline', 'reader:hlSave', 'reader:hlDel', 'reader:ask', 'reader:shot', 'reader:exportHl', 'reader:list', 'settings:setReaderAiOutline'])
      assert.ok(base.includes(c + "'"), '基线含 ' + c);
    const ipc = src('app/lib/ipc_reader.js');
    for (const c of ['reader:open', 'reader:saveNotes', 'reader:genOutline', 'reader:hlSave', 'reader:hlDel', 'reader:ask', 'reader:shot', 'reader:exportHl', 'reader:list'])
      assert.ok(new RegExp("ipcMain\\.handle\\('" + c.replace(':', '\\:') + "'").test(ipc), 'ipc_reader 注册 ' + c);
    assert.ok(!/require\(['"]electron['"]\)/.test(ipc), 'ipc_reader 不依赖 electron（单测可直调）');
    const outline = src('app/lib/outline.js');
    assert.ok(!/require\(['"]electron['"]\)/.test(outline), 'outline 零 electron');
    assert.ok(!/require\(['"](http|https|net)['"]\)/.test(outline), 'outline 零网络');
    const main = src('app/main.js');
    assert.ok(/require\('\.\/lib\/ipc_reader'\)/.test(main), 'main require ipc_reader');
    assert.ok(/readerMod\.configure\(\(\) => \(\{[\s\S]*?\}\)\)/.test(main), 'main configure readerMod');
    assert.ok(/readerMod\.registerIpc\(ipcMain\)/.test(main), 'main 注册 readerMod IPC');
    assert.ok(/ipc_reader[\s\S]{0,400}textindex/.test(main) || /readerMod\.configure[\s\S]{0,400}textindex[\s\S]{0,400}\)\)/.test(main), 'main 给 readerMod 传 textindex');
    const pre = src('app/preload.js');
    for (const [fn, ch] of [['readerOpen', 'reader:open'], ['readerSaveNotes', 'reader:saveNotes'], ['readerGenOutline', 'reader:genOutline'], ['readerHlSave', 'reader:hlSave'], ['readerHlDel', 'reader:hlDel'], ['readerAsk', 'reader:ask'], ['readerShot', 'reader:shot'], ['readerExportHl', 'reader:exportHl'], ['readerList', 'reader:list'], ['settingsSetReaderAiOutline', 'settings:setReaderAiOutline']]) {
      assert.ok(new RegExp('\\b' + fn + ':').test(pre), 'preload 暴露 ' + fn);
      assert.ok(pre.includes("'" + ch + "'"), 'preload 调 ' + ch);
    }
    const ai = src('app/lib/ai.js');
    assert.ok(/readerAsk:\s*\{/.test(ai), 'ai.TASKS.readerAsk');
    assert.ok(/readerOutline:\s*\{/.test(ai), 'ai.TASKS.readerOutline');
    assert.ok(/JSON/.test(ai.slice(ai.indexOf('readerOutline:'), ai.indexOf('readerOutline:') + 500)), 'readerOutline 要求只回 JSON');
    assert.ok(/sys:[^\n]*时间戳/.test(ai.slice(ai.indexOf('readerAsk:'), ai.indexOf('readerAsk:') + 600)), 'readerAsk 提示要求引用时间戳');
    const ui = src('app/ui.js');
    for (const fn of ['rdrOpenDoc', 'rdrBackToList', 'renderReaderPage', 'renderReaderList', 'rdrListLoad', 'rdrListSearch', 'rdrRenderBody', 'rdrRenderArticleBody', 'rdrHighlightPara', 'rdrRenderTab', 'rdrSetTab', 'rdrToggle', 'rdrGenOutline', 'rdrSeekMs', 'rdrHlCue', 'rdrHlPara', 'rdrHlSync', 'rdrHlSave', 'rdrHlDel', 'rdrExportHl', 'rdrAsk', 'rdrShot', 'swbOpenReader', 'openReaderFor', 'saveReaderAiOutline', 'rdrBuildParas'])
      assert.ok(new RegExp('(?:async )?function ' + fn + '\\b').test(ui), 'UI 定义 ' + fn);
    for (const api of ['readerOpen', 'readerGenOutline', 'readerHlSave', 'readerHlDel', 'readerAsk', 'readerExportHl', 'readerShot', 'readerList', 'settingsSetReaderAiOutline'])
      assert.ok(ui.includes('window.keepsake.' + api), 'UI 调 ' + api);
    const idx = src('app/index.html');
    assert.ok(/id="subwb"/.test(idx), '工作台容器仍在');
    assert.ok(/id="page-reader"/.test(idx), '独立阅读页容器 #page-reader');
    assert.ok(/data-testid="nav-reader"/.test(idx), '侧栏「阅读」入口');
    assert.ok(/id="readerAiOutlineChk"/.test(idx), '设置页 AI 写大纲开关');
    assert.ok(/id="rdrBody"/.test(ui) && /id="rdrPlayer"/.test(ui), '阅读页正文容器与播放器');
    assert.ok(!/id="swbRdr"/.test(ui), '工作台内嵌阅读器已移除');
    assert.ok(/swbOpenReader\(\)/.test(ui) && /openReaderFor/.test(ui), '工作台/抽屉可达阅读页');
    const mainSrc = src('app/main.js');
    assert.ok(/\.highlights\.md/.test(mainSrc) && /_hlSeen/.test(mainSrc), 'main 全量索引含高亮 md，防 prune 误摘');
    const ti = src('app/lib/textindex.js');
    assert.ok(/module\.exports = \{[^\n]*\bremoveDoc\b/.test(ti), 'textindex 导出 removeDoc');
    const css = src('app/ui.css');
    for (const cls of ['.rdr-page{', '.rdr-tabs', '.rdr-p{', '.rdr-p.on', '.rdr-doc-item', '.rdr-seg', '.rdr-hl', '.rdr-qa', '.rdr-cite', '.rdr-shot', '.rdr-art-head', '.rdr-art-img', '.rdr-art-b-h2', '.rdr-hl-flash'])
      assert.ok(css.includes(cls), 'CSS 含 ' + cls);
    const raSrc = src('app/lib/reader_article.js');
    assert.ok(!/require\(['"]electron['"]\)/.test(raSrc) && !/require\(['"](http|https|net)['"]\)/.test(raSrc), 'reader_article 零 electron/网络');
  });

  console.log(`\n${pass}/${pass + fail} 通过`);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
