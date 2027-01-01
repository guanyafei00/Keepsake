// V08-02 字幕工作台（先红后绿）：
//   ① 时间轴解析/格式化 ② 纯字幕与双语字幕解析/导出 ③ 拆分/合并 ④ 搜索替换 ⑤ 术语表
//   ⑥ 字符 diff ⑦ AI 润色/批量翻译（假翻译器，不走网络） ⑧ 草稿原子保存/恢复/过期/清理
//   ⑨ 导出 src/双语/txt（.bak 备份、无译文拒绝双语） ⑩ IPC/preload/UI 接线契约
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

const SAMPLE_PLAIN = [
  '1', '00:00:00,500 --> 00:00:03,000', '傍晚的时候，小镇的街道慢慢安静下来。', '',
  '2', '00:00:03,200 --> 00:00:06,400', '卖糖葫芦的老人收起摊子，', '推着小车走过石桥。', '',
  '3', '00:00:06,500 --> 00:00:09,000', '孩子们追着最后一点晚霞跑回家。', '',
].join('\n');

const SAMPLE_BI = [
  '1', '00:00:00,500 --> 00:00:03,000', '傍晚的时候，', 'In the evening,', '',
  '2', '00:00:03,200 --> 00:00:06,400', '小镇安静下来。', 'the town grew quiet.', '',
].join('\n');

(async () => {
  const S = require('../app/lib/subwork');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-subwb-'));

  // ① 时间轴解析/格式化
  await t('① 时间轴：parseTimeMs/fmtTimeMs 往返、容错、parseTimeRange 剥位置参数', async () => {
    assert.strictEqual(S.parseTimeMs('00:00:01,500'), 1500);
    assert.strictEqual(S.parseTimeMs('01:02:03,004'), 3723004);
    assert.strictEqual(S.parseTimeMs('00:00:01.5'), 1500);
    assert.strictEqual(S.parseTimeMs('02:03,250'), 123250, '缺小时位按 mm:ss');
    assert.strictEqual(S.parseTimeMs('bad'), null);
    assert.strictEqual(S.parseTimeMs(''), null);
    assert.strictEqual(S.fmtTimeMs(3723004), '01:02:03,004');
    assert.strictEqual(S.fmtTimeMs(0), '00:00:00,000');
    assert.strictEqual(S.fmtTimeMs(-5), '00:00:00,000', '负数钳到 0');
    for (const v of [0, 999, 61500, 3723004, 36000000]) assert.strictEqual(S.parseTimeMs(S.fmtTimeMs(v)), v, '往返 ' + v);
    const r = S.parseTimeRange('00:00:01,000 --> 00:00:02,500 align:start position:0%');
    assert.deepStrictEqual(r, { startMs: 1000, endMs: 2500 });
    assert.strictEqual(S.parseTimeRange('nope'), null);
    assert.strictEqual(S.parseTimeRange('00:00:02,000 --> 00:00:01,000'), null, '结束早于开始应拒绝');
  });

  // ② 解析/导出
  await t('② parseCuesFromSrt/cuesToSrt：纯字幕多行正文整段保留；双语拆 src/dst；导出重新编号且往返稳定', async () => {
    const cues = S.parseCuesFromSrt(SAMPLE_PLAIN, { bilingual: false });
    assert.strictEqual(cues.length, 3);
    assert.deepStrictEqual(cues[0], { start: 500, end: 3000, src: '傍晚的时候，小镇的街道慢慢安静下来。', dst: '' });
    assert.strictEqual(cues[1].src, '卖糖葫芦的老人收起摊子，\n推着小车走过石桥。', '纯字幕多行正文不得被当成译文');
    assert.strictEqual(cues[1].dst, '');
    const bi = S.parseCuesFromSrt(SAMPLE_BI, { bilingual: true });
    assert.strictEqual(bi[0].src, '傍晚的时候，'); assert.strictEqual(bi[0].dst, 'In the evening,');
    assert.strictEqual(bi[1].dst, 'the town grew quiet.');
    // 导出：序号从 1 连续编号、时间轴原样回写
    const out = S.cuesToSrt([{ start: 0, end: 1500, src: 'a', dst: '' }, { start: 2000, end: 4200, src: 'b', dst: '乙' }], 'src');
    assert.strictEqual(out, '1\n00:00:00,000 --> 00:00:01,500\na\n\n2\n00:00:02,000 --> 00:00:04,200\nb\n');
    const outBi = S.cuesToSrt([{ start: 0, end: 1500, src: 'a', dst: '甲' }, { start: 2000, end: 4200, src: 'b', dst: '' }], 'bilingual');
    assert.ok(outBi.includes('a\n甲\n'), '双语含原文+译文两行');
    assert.ok(outBi.includes('2\n00:00:02,000 --> 00:00:04,200\nb\n'), '无译文的句子只写原文行');
    // 往返：导出再解析文本一致
    const again = S.parseCuesFromSrt(S.cuesToSrt(cues, 'src'), { bilingual: false });
    assert.deepStrictEqual(again, cues);
    // 无有效块
    assert.strictEqual(S.parseCuesFromSrt('garbage\nno timeline', {}).length, 0);
  });

  // ③ 拆分 / 合并
  await t('③ splitCue 按光标位置按比例切时间、拒绝非法位置与过短时长；mergeNext 合并文本与时间轴（CJK 不加空格/英文加空格）', async () => {
    const cues = S.parseCuesFromSrt(SAMPLE_PLAIN, {});
    const c0 = cues[0];   // 500–3000 (2500ms), 23 chars
    const r = S.splitCue(cues, 0, 5);   // "傍晚的时候，" 6 chars → cut at 5 → "傍晚的时候" + "，小镇..."
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.cues.length, 4);
    const left = r.cues[0], right = r.cues[1];
    assert.strictEqual(left.src, '傍晚的时候'); assert.strictEqual(right.src, '，小镇的街道慢慢安静下来。');
    assert.strictEqual(left.start, 500); assert.strictEqual(right.end, 3000);
    assert.strictEqual(left.end, right.start, '时间轴连续');
    assert.strictEqual(left.end, 500 + Math.round((3000 - 500) * 5 / c0.src.length), '按字符比例切分');
    assert.ok(r.cues[2].src === cues[1].src, '后续句子保持');
    for (const bad of [0, -1, c0.src.length, c0.src.length + 3, 1.5]) {
      const rb = S.splitCue(cues, 0, bad);
      assert.strictEqual(rb.ok, false, '非法拆分位置拒绝: ' + bad);
    }
    assert.strictEqual(S.splitCue(cues, 99, 3).ok, false, '越界下标拒绝');
    // 纯空白切分拒绝（切出空串）
    const rw = S.splitCue([{ start: 0, end: 2000, src: ' a', dst: '' }], 0, 1);
    assert.strictEqual(rw.ok, false, '切出空片段拒绝');
    // 过短时长拒绝：1000ms 的两半 < 200ms? 1000/2=500 可以；改 300ms 拆两半=150 < 200 拒绝
    const rs = S.splitCue([{ start: 0, end: 300, src: 'ab', dst: '' }], 0, 1);
    assert.strictEqual(rs.ok, false, '过短时长拒绝');
    // 双语拆分：dst 同步按比例切
    const rb2 = S.splitCue([{ start: 0, end: 2000, src: '你好世界', dst: 'hello world' }], 0, 2);
    assert.strictEqual(rb2.ok, true);
    assert.strictEqual(rb2.cues[0].src, '你好'); assert.strictEqual(rb2.cues[1].src, '世界');
    assert.strictEqual(rb2.cues[0].dst, 'hello'); assert.strictEqual(rb2.cues[1].dst, 'world');

    const m = S.mergeNext(cues, 0);
    assert.strictEqual(m.ok, true);
    assert.strictEqual(m.cues.length, 2);
    assert.strictEqual(m.cues[0].src, '傍晚的时候，小镇的街道慢慢安静下来。卖糖葫芦的老人收起摊子，\n推着小车走过石桥。', '两句合并（CJK 不加空格）');
    assert.strictEqual(m.cues[0].start, 500); assert.strictEqual(m.cues[0].end, 6400, '结束时间取后句');
    assert.strictEqual(m.cues[1].src, cues[2].src);
    assert.strictEqual(S.mergeNext(cues, 2).ok, false, '最后一句无下句可并');
    const mEn = S.mergeNext([{ start: 0, end: 1000, src: 'hello', dst: '' }, { start: 1000, end: 2000, src: 'world', dst: '' }], 0);
    assert.strictEqual(mEn.cues[0].src, 'hello world', '英文之间补空格');
  });

  // ④ 搜索替换
  await t('④ searchReplace：普通/正则/区分大小写/仅译文 scope、替换计数、非法正则拒绝、$ 字面替换', async () => {
    const cues = [
      { start: 0, end: 1000, src: 'Hello World', dst: '你好，世界' },
      { start: 1000, end: 2000, src: 'hello again', dst: '再来一次' },
    ];
    const p = S.searchReplace(cues, { query: 'hello', replacement: 'hi' });
    assert.strictEqual(p.ok, true); assert.strictEqual(p.count, 2);
    assert.strictEqual(p.cues[0].src, 'hi World'); assert.strictEqual(p.cues[1].src, 'hi again');
    assert.strictEqual(cues[0].src, 'Hello World', '不修改原数组');
    const cs = S.searchReplace(cues, { query: 'hello', replacement: 'hi', caseSensitive: true });
    assert.strictEqual(cs.count, 1); assert.strictEqual(cs.cues[0].src, 'Hello World'); assert.strictEqual(cs.cues[1].src, 'hi again');
    const reg = S.searchReplace(cues, { query: '世界', replacement: '地球', scope: 'dst' });
    assert.strictEqual(reg.count, 1); assert.strictEqual(reg.cues[0].dst, '你好，地球'); assert.strictEqual(reg.cues[1].dst, '再来一次');
    const reg2 = S.searchReplace([{ start: 0, end: 1, src: 'a1 b22', dst: '' }], { query: '(\\d+)', replacement: '[$1]', regex: true, scope: 'src' });
    assert.strictEqual(reg2.cues[0].src, 'a[1] b[22]');
    assert.strictEqual(S.searchReplace(cues, { query: '', replacement: 'x' }).ok, false, '空查询拒绝');
    assert.strictEqual(S.searchReplace(cues, { query: '(', replacement: 'x', regex: true }).ok, false, '非法正则拒绝');
    const dollar = S.searchReplace([{ start: 0, end: 1, src: 'price', dst: '' }], { query: 'price', replacement: '$&$1' });
    assert.strictEqual(dollar.cues[0].src, '$&$1', '替换文本按字面量，不当正则模板');
  });

  // ⑤ 术语表
  await t('⑤ 术语表：validateGlossary 校验/去重/上限；applyGlossary 按原词长优先替换、英文不区分大小写、中文可命中', async () => {
    const v = S.validateGlossary([
      { from: ' NLP ', to: ' 自然语言处理 ' }, { from: '', to: 'x' }, { from: 'AI', to: '人工智能' }, { from: 'AI', to: '人工智能2' },
      { from: 'x'.repeat(51), to: 'y' }, null,
    ]);
    assert.strictEqual(v.ok, true);
    assert.deepStrictEqual(v.terms, [{ from: 'NLP', to: '自然语言处理' }, { from: 'AI', to: '人工智能' }], '去空/去重保留首个/超长丢弃');
    assert.strictEqual(S.validateGlossary('no').ok, false);
    const many = Array.from({ length: 201 }, (_, i) => ({ from: 't' + i, to: 'x' }));
    assert.strictEqual(S.validateGlossary(many).ok, false, '超过 200 条拒绝');

    const cues = [{ start: 0, end: 1000, src: '用 NLP 和 nlp 以及 AI 来做', dst: 'Use NLP and AI' }];
    const g = S.applyGlossary(cues, [{ from: 'NLP', to: '自然语言处理' }, { from: 'AI', to: '人工智能' }], 'src');
    assert.strictEqual(g.ok, true);
    assert.strictEqual(g.cues[0].src, '用 自然语言处理 和 自然语言处理 以及 人工智能 来做');
    assert.strictEqual(g.cues[0].dst, 'Use NLP and AI', 'scope=src 不动译文');
    assert.strictEqual(g.count, 3);
    const gb = S.applyGlossary(cues, [{ from: 'NLP', to: 'NLP技术' }, { from: 'AI', to: 'AI技术' }], 'dst');
    assert.strictEqual(gb.cues[0].dst, 'Use NLP技术 and AI技术');
    // 长词优先，避免短词先吃掉长词
    const gl = S.applyGlossary([{ start: 0, end: 1, src: '人工智能芯片', dst: '' }], [{ from: '人工', to: 'X' }, { from: '人工智能', to: 'AI' }], 'src');
    assert.strictEqual(gl.cues[0].src, 'AI芯片', '长词优先');
    // 替换内容不被二次替换（术语 A→B, B→C 不能连锁）
    const loop = S.applyGlossary([{ start: 0, end: 1, src: 'A', dst: '' }], [{ from: 'A', to: 'B' }, { from: 'B', to: 'C' }], 'src');
    assert.strictEqual(loop.cues[0].src, 'B', '不做连锁替换');
  });

  // ⑥ diff
  await t('⑥ diffChars：相同前缀/中段替换/纯新增/相同文本；片段拼回等于原文/改后', async () => {
    const d1 = S.diffChars('你好世界', '你好世界');
    assert.deepStrictEqual(d1, [{ op: 'eq', text: '你好世界' }]);
    const d2 = S.diffChars('卖糖葫芦的老人', '卖糖葫芦的大爷');
    assert.strictEqual(d2.filter(x => x.op === 'eq' || x.op === 'add').map(x => x.text).join(''), '卖糖葫芦的大爷');
    assert.strictEqual(d2.filter(x => x.op === 'eq' || x.op === 'del').map(x => x.text).join(''), '卖糖葫芦的老人');
    const d3 = S.diffChars('abc', '');
    assert.deepStrictEqual(d3, [{ op: 'del', text: 'abc' }]);
    const d4 = S.diffChars('', 'xyz');
    assert.deepStrictEqual(d4, [{ op: 'add', text: 'xyz' }]);
    for (const [a, b] of [['hello', 'hallo!'], ['今天天气很好', '今天天气不错啊'], ['a'.repeat(50), 'a'.repeat(20) + 'b'.repeat(20) + 'a'.repeat(10)]]) {
      const d = S.diffChars(a, b);
      assert.strictEqual(d.filter(x => x.op === 'eq' || x.op === 'add').map(x => x.text).join(''), b, 'eq+add=b');
      assert.strictEqual(d.filter(x => x.op === 'eq' || x.op === 'del').map(x => x.text).join(''), a, 'eq+del=a');
    }
  });

  // ⑦ AI 润色 / 批量翻译
  await t('⑦ polishCues 假翻译器：只回请求句、返回 diff、漏句记 failed；translateMissing 只填空译文、已译不动', async () => {
    const cues = [
      { start: 0, end: 1000, src: '今天天汽很好', dst: '' },
      { start: 1000, end: 2000, src: '我们出去玩', dst: 'Let us go out' },
      { start: 2000, end: 3000, src: '好的', dst: '' },
    ];
    let seenPrompt = null;
    const tr = async (prompt) => { seenPrompt = prompt; return '1|今天天气很好\n2|我们出去玩吧'; };
    const pol = await S.polishCues(cues, { ids: [0, 1], translator: tr, glossary: [{ from: '出去', to: '外出' }] });
    assert.strictEqual(pol.ok, true);
    assert.strictEqual(pol.items.length, 2);
    assert.strictEqual(pol.items[0].before, '今天天汽很好'); assert.strictEqual(pol.items[0].after, '今天天气很好');
    assert.ok(pol.items[0].diff.some(x => x.op === 'del') && pol.items[0].diff.some(x => x.op === 'add'));
    assert.strictEqual(pol.items[1].after, '我们出去玩吧');
    assert.ok(/今天天汽很好/.test(seenPrompt) && /术语/.test(seenPrompt) && /出去→外出/.test(seenPrompt), 'prompt 含文本与术语提示');
    assert.ok(!seenPrompt.includes('3|'), '未请求的句子不进 prompt');

    const pMissing = await S.polishCues(cues, { ids: [0, 2], translator: async () => '1|今天天气很好' });
    assert.strictEqual(pMissing.items.length, 1); assert.strictEqual(pMissing.failed, 1, '漏句记 failed');
    const pEmpty = await S.polishCues(cues, { ids: [], translator: tr });
    assert.strictEqual(pEmpty.ok, false, '无待润色句拒绝');

    const replies = ['1|今天天气很好', '2|好的'];
    let tSeen = null;
    const tr2 = async (prompt) => { tSeen = prompt; return replies.join('\n'); };
    const m = await S.translateMissing(cues, { translator: tr2 });
    assert.strictEqual(m.ok, true);
    assert.strictEqual(m.translated, 2);
    assert.strictEqual(m.cues[0].dst, '今天天气很好');
    assert.strictEqual(m.cues[1].dst, 'Let us go out', '已有译文不变');
    assert.strictEqual(m.cues[2].dst, '好的');
    assert.ok(!/我们出去玩/.test(tSeen), '已有译文的句子不送翻译');
    const m2 = await S.translateMissing([{ start: 0, end: 1, src: 'a', dst: '已有' }], { translator: tr2 });
    assert.strictEqual(m2.ok, false, '没有待翻译句拒绝');
  });

  // ⑧ 草稿
  await t('⑧ 草稿：saveDraft 原子写/loadDraft 读回/clearDraft 清掉；非法 cues 拒绝；跨 srtPath 不串', async () => {
    const ud = path.join(tmp, 'ud1');
    const srtA = path.join(tmp, 'a.srt'), srtB = path.join(tmp, 'b.srt');
    fs.writeFileSync(srtA, SAMPLE_PLAIN); fs.writeFileSync(srtB, SAMPLE_PLAIN);
    const cues = S.parseCuesFromSrt(SAMPLE_PLAIN, {});
    assert.strictEqual(S.loadDraft(ud, srtA), null, '无草稿返回 null');
    const sv = S.saveDraft(ud, srtA, cues);
    assert.strictEqual(sv.ok, true);
    assert.ok(sv.savedAt > 0);
    const ld = S.loadDraft(ud, srtA);
    assert.deepStrictEqual(ld.cues, cues); assert.strictEqual(ld.savedAt, sv.savedAt);
    assert.strictEqual(S.loadDraft(ud, srtB), null, '不同字幕路径草稿互不串');
    // 目录里不残留 tmp 文件
    const files = fs.readdirSync(path.join(ud, 'subwork'));
    assert.ok(!files.some(f => /\.tmp-/.test(f)), '原子写后无临时文件残留: ' + files.join(','));
    assert.strictEqual(S.saveDraft(ud, srtA, [{ start: 10, end: 5, src: 'x', dst: '' }]).ok, false, 'start>end 拒绝');
    assert.strictEqual(S.saveDraft(ud, srtA, 'nope').ok, false, '非数组拒绝');
    assert.strictEqual(S.saveDraft(ud, srtA, [{ start: 0, end: 1, src: 'x'.repeat(5000), dst: '' }]).ok, false, '超长文本拒绝');
    const cl = S.clearDraft(ud, srtA);
    assert.strictEqual(cl.ok, true);
    assert.strictEqual(S.loadDraft(ud, srtA), null, '清理后读不到');
    assert.strictEqual(S.clearDraft(ud, srtA).ok, true, '重复清理幂等');
  });

  // ⑨ 打开 + 导出
  await t('⑨ resolveOpen 媒体→字幕/双语/草稿恢复/过期草稿；exportWorkbook 写回 .srt（.bak 备份）/双语 .zh.srt/txt 并清草稿', async () => {
    const ud = path.join(tmp, 'ud2');
    const dir = path.join(tmp, 'media'); fs.mkdirSync(dir, { recursive: true });
    const media = path.join(dir, 'vid.mp4'); fs.writeFileSync(media, 'fake-media');
    // 无字幕
    assert.strictEqual(S.resolveOpen({ filePath: media, userData: ud }).ok, false, '无字幕给出原因');
    // 纯字幕
    const srtPath = path.join(dir, 'vid.srt'); fs.writeFileSync(srtPath, SAMPLE_PLAIN);
    const op = S.resolveOpen({ filePath: media, userData: ud });
    assert.strictEqual(op.ok, true);
    assert.strictEqual(op.srtPath, srtPath); assert.strictEqual(op.mediaPath, media);
    assert.strictEqual(op.bilingual, false); assert.strictEqual(op.cues.length, 3); assert.strictEqual(op.recovered, false);
    // 草稿恢复（savedAt 晚于 srt 修改时间）
    const edited = op.cues.map((c, i) => i === 0 ? { ...c, src: '改过的第一句。' } : c);
    await new Promise(r => setTimeout(r, 20));
    const sv = S.saveDraft(ud, srtPath, edited);
    const op2 = S.resolveOpen({ filePath: media, userData: ud });
    assert.strictEqual(op2.recovered, true, '有草稿应恢复');
    assert.strictEqual(op2.cues[0].src, '改过的第一句。');
    assert.strictEqual(op2.savedAt, sv.savedAt);
    // 外部改了字幕（mtime 晚于草稿）→ 草稿过期忽略
    await new Promise(r => setTimeout(r, 20));
    fs.writeFileSync(srtPath, SAMPLE_PLAIN);
    const op3 = S.resolveOpen({ filePath: media, userData: ud });
    assert.strictEqual(op3.recovered, false, '过期草稿不覆盖磁盘字幕');
    assert.strictEqual(op3.staleDraft, true);
    assert.strictEqual(op3.cues[0].src, '傍晚的时候，小镇的街道慢慢安静下来。');
    assert.strictEqual(fs.existsSync(S.draftFile(ud, srtPath)), false, '过期草稿打开时自动清理（不残留反复提示）');

    // 导出双语：无译文拒绝
    const exBad = S.exportWorkbook({ srtPath, cues: op3.cues, mode: 'bilingual', userData: ud });
    assert.strictEqual(exBad.ok, false, '无译文导出双语应拒绝');
    const withDst = op3.cues.map((c, i) => ({ ...c, dst: '译文' + (i + 1) }));
    const exBi = S.exportWorkbook({ srtPath, cues: withDst, mode: 'bilingual', userData: ud });
    assert.strictEqual(exBi.ok, true);
    const biFile = path.join(dir, 'vid.zh.srt');
    assert.strictEqual(exBi.files[0], biFile);
    const biTxt = fs.readFileSync(biFile, 'utf8');
    assert.ok(biTxt.includes('傍晚的时候，小镇的街道慢慢安静下来。\n译文1\n'));
    assert.ok(biTxt.includes('\n2\n00:00:03,200 --> 00:00:06,400\n'), '序号与时间轴写出');
    // 导出回写源字幕：备份 .bak 且草稿清掉
    const edited2 = withDst.map((c, i) => i === 0 ? { ...c, src: '新第一句' } : c);
    S.saveDraft(ud, srtPath, edited2);
    const exSrc = S.exportWorkbook({ srtPath, cues: edited2, mode: 'src', userData: ud });
    assert.strictEqual(exSrc.ok, true);
    assert.ok(fs.existsSync(srtPath + '.bak'), '回写前备份 .bak');
    assert.strictEqual(fs.readFileSync(srtPath + '.bak', 'utf8'), SAMPLE_PLAIN, '备份保留原稿');
    assert.ok(fs.readFileSync(srtPath, 'utf8').includes('新第一句'), '源字幕已更新');
    assert.strictEqual(S.loadDraft(ud, srtPath), null, '导出后草稿清理');
    // 导出 txt
    const exTxt = S.exportWorkbook({ srtPath, cues: edited2, mode: 'txt', userData: ud });
    assert.strictEqual(exTxt.ok, true);
    assert.strictEqual(exTxt.files[0], path.join(dir, 'vid.txt'));
    assert.ok(fs.readFileSync(path.join(dir, 'vid.txt'), 'utf8').includes('新第一句'));
    // 非法 mode
    assert.strictEqual(S.exportWorkbook({ srtPath, cues: edited2, mode: 'zip', userData: ud }).ok, false);

    // 双语字幕文件直接打开：拆 src/dst
    const biOpen = S.resolveOpen({ filePath: biFile, userData: ud });
    assert.strictEqual(biOpen.ok, true);
    assert.strictEqual(biOpen.bilingual, true);
    assert.strictEqual(biOpen.cues[0].src, '傍晚的时候，小镇的街道慢慢安静下来。');
    assert.strictEqual(biOpen.cues[0].dst, '译文1');
    assert.strictEqual(biOpen.mediaPath, media, '能从 <base>.zh.srt 反推媒体');
    // 语言后缀官方字幕：<base>.en.srt → 导出双语路径仍是 <base>.zh.srt
    const enSrt = path.join(dir, 'vid2.en.srt'); fs.writeFileSync(enSrt, SAMPLE_PLAIN);
    fs.writeFileSync(path.join(dir, 'vid2.mp4'), 'x');
    assert.strictEqual(S.bilingualPath(enSrt), path.join(dir, 'vid2.zh.srt'));
    assert.strictEqual(S.bilingualPath(srtPath), path.join(dir, 'vid.zh.srt'));
    assert.strictEqual(S.bilingualPath(biFile), biFile, '已是双语名导出路径就是自身');
  });

  // ⑪ V08-02b 自查修复回归：命名捕获组 $N 越界不串到 offset；UI 单句试听自动停 + 竞态守卫
  await t('⑪ 回归：正则命名捕获组 $3 越界保留原文（不串成 offset）；UI 含试听自动停与 AI 返回守卫', async () => {
    const cues = [{ start: 0, end: 1000, src: 'a-b', dst: '' }];
    const r = S.searchReplace(cues, { query: '(?<x>a)-(?<y>b)', replacement: '[$1|$2|$3]', regex: true });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.cues[0].src, '[a|b|$3]', '数字捕获组越界应保留 $3，不能吃进 offset');
    const r2 = S.searchReplace([{ start: 0, end: 1, src: 'a-b', dst: '' }], { query: '(a)-(b)', replacement: '$2+$1', regex: true });
    assert.strictEqual(r2.cues[0].src, 'b+a', '普通数字捕获组仍正常');
    const ui = src('app/ui.js');
    assert.ok(/function swbArmStop\(/.test(ui) && /function swbClearStop\(/.test(ui), 'UI 有试听自动停的定时器与清理');
    assert.ok(/w\.stopAt = end > start \? end : null/.test(ui), 'swbPlay 记录句尾时间');
    assert.ok(/if \(_swb !== w\) return;/.test(ui), 'AI 异步返回后有会话守卫（关闭/重开不串）');
    for (const fn of ['swbPolish', 'swbTranslate', 'swbSaveGlossary']) {
      const seg = ui.slice(ui.indexOf('function ' + fn), ui.indexOf('function ' + fn) + 2600);
      assert.ok(/if \(_swb !== w\) return;/.test(seg), fn + ' 等待返回后守卫会话');
    }
    assert.ok(/w\.editSeq !== seq0/.test(ui), '润色期间被编辑 → 建议作废');
    assert.ok(/!String\(c\.dst \|\| ''\)\.trim\(\) && !s\.dst/.test(ui), '翻译只合并到仍未译且原文未变的句');
    assert.ok(/w\.lastPushAt = force \? 0 : now/.test(ui), '结构操作切断打字撤销合并');
  });

  // ⑩ 接线契约
  await t('⑩ 契约：8 个 sub:* 通道入基线（201→209）；ipc_subwork 注册与导出；preload 暴露 8 接口；ai.srtPolish 任务存在；UI 工作台函数与 onclick 引号合法', async () => {
    const base = src('_tools/ipc_channels_baseline.txt').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    const chans = ['sub:open', 'sub:saveDraft', 'sub:export', 'sub:discardDraft', 'sub:glossaryGet', 'sub:glossarySet', 'sub:aiPolish', 'sub:aiTranslate'];
    for (const c of chans) assert.ok(base.includes(c + "'"), '基线含 ' + c);
    assert.strictEqual(base.length, 241, '基线总数 220 + 阅读器 8 通道 + 评论 1 + 手机访问 4 + 同步 3）');
    const ipc = src('app/lib/ipc_subwork.js');
    for (const c of chans) assert.ok(new RegExp("ipcMain\\.handle\\('" + c.replace(':', '\\:') + "'").test(ipc), 'ipc_subwork 注册 ' + c);
    const main = src('app/main.js');
    assert.ok(/require\('\.\/lib\/ipc_subwork'\)/.test(main), 'main require ipc_subwork');
    assert.ok(/subworkMod\.configure\(\(\) => \(\{[\s\S]*?\}\)\)/.test(main), 'main configure subworkMod');
    assert.ok(/subworkMod\.registerIpc\(ipcMain\)/.test(main), 'main 注册 subworkMod IPC');
    const pre = src('app/preload.js');
    for (const fn of ['subOpen', 'subSaveDraft', 'subExport', 'subDiscardDraft', 'subGlossaryGet', 'subGlossarySet', 'subAiPolish', 'subAiTranslate'])
      assert.ok(new RegExp('\\b' + fn + ':').test(pre), 'preload 暴露 ' + fn);
    const ai = src('app/lib/ai.js');
    assert.ok(/srtPolish:\s*\{/.test(ai), 'ai.js 有 srtPolish 润色任务提示');
    const ui = src('app/ui.js');
    assert.ok(/function openSubWorkbench\(/.test(ui), 'UI openSubWorkbench');
    for (const fn of ['swbSaveNow', 'swbUndo', 'swbRedo', 'swbSplit', 'swbMerge', 'swbReplaceAll', 'swbApplyGlossary', 'swbPolish', 'swbTranslate', 'swbExport'])
      assert.ok(new RegExp('function ' + fn + '\\b|(?:async )?function ' + fn + '\\b').test(ui), 'UI 定义 ' + fn);
    assert.ok(/'subWorkbench'/.test(ui) && /function subWorkbench\(/.test(ui), '抽屉有字幕工作台入口（fn 名 + 全局函数）');
    const html = src('app/index.html');
    assert.ok(html.includes('id="subwb"'), 'index.html 含字幕工作台浮层容器');
  });

  console.log(`\n${pass}/${pass + fail} 通过`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
