// V08-06 自动标签 / 结构化笔记 / AI 用量（先红后绿）：
//   ① autotag 纯逻辑：规则标签（站点/类型/关键词≤2）、标签合并去重截断、原文锚点化（[mm:ss]/[¶n]）、
//      提示词构造（标题/来源/自定义 Prompt 在前；超预算按行截断且只保留已装入行锚点）
//   ② parseStructOutput：代码块/杂文容忍、严格 JSON、标签清洗（去#/≤12字/≤8个）、要点/实体别名、
//      引用校验（只留有效锚点，无效计数丢弃 → 引用可溯源）、空/坏输出拒绝
//   ③ toMarkdown + 状态归一（坏字段清洗、attempts 保底）
//   ④ ai_usage：记录成功/失败/token、持久化读回、今日/累计、单价估算成本、坏文件回退空账本、重置
//   ⑤ ai.js：TASKS.autoStruct、本地 localhost 无 Key 就绪、run 回报 usage（OpenAI usage / Ollama 字段 /
//      缺省粗估 est / 请求失败计入失败）、无 Key 本地不发 Authorization
//   ⑥ tags.js 自动标签：source 列迁移、setAutoTags 只替自动来源、手动标签/手动指派不被覆盖、同名复用、
//      手动 assign 升级为 manual、clearAutoTags、prune 清理孤儿自动标签、旧库 ALTER 迁移无损
//   ⑦ ipc_autotag 处理器：状态/运行（AI 成功+引用校验+全文索引 prune:false）/手动标签保留/重建替换自动标签/
//      失败保留旧产物可重试/无 AI 仅规则标签/无文本源仅规则标签/文章 [¶n]/越界与不存在拒绝；
//      settings:setAutoTagCfg 钳制与落盘；旧键白名单一致
//   ⑧ 接线契约：IPC 基线 233、preload、main 钩子与三处自动触发、HTML/UI/CSS 标识符、备份键、零 electron
// 离线确定性：临时目录 + 假 fetchImpl，不碰真实用户目录与网络。
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const Module = require('module');
const ROOT = path.join(__dirname, '..');
const src = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + ' :: ' + (e && e.message || e)); }
};
const mkResp = payload => ({ ok: true, status: 200, text: async () => JSON.stringify(payload), json: async () => payload });

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-autotag-'));
  const A = require('../app/lib/autotag');
  const U = require('../app/lib/ai_usage');
  const AI = require('../app/lib/ai');

  // ---------- ① autotag 纯逻辑 ----------
  await t('① ruleTags：站点/类型/关键词（≤2 个，固定顺序）离线规则标签；无特征返回空', async () => {
    assert.deepStrictEqual(A.ruleTags({ site: 'bilibili', kind: 'video', name: 'Python 教程 面试.mp4', text: '' }), ['B站', '视频', '教程', '面试']);
    assert.deepStrictEqual(A.ruleTags({ site: 'youtube', kind: 'article', name: 'foo', text: '这是一篇关于播客和访谈的内容' }), ['YouTube', '文章', '访谈', '播客']);
    assert.deepStrictEqual(A.ruleTags({ site: '', kind: '', name: 'abc', text: 'nothing here' }), []);
    // 标签名去 # / 截 12 字
    assert.deepStrictEqual(A.ruleTags({ site: '', kind: 'video', name: '#AI# 教程', text: '' }), ['视频', '教程', 'AI']);
    // 合并去重 + 上限 12
    const merged = A.mergeTags(['B站', '视频'], ['#视频', 'AI', '教程', 'AI', '前端', '后端', '设计', '音乐', '电影', '播客', '访谈', '课程', '演讲']);
    assert.strictEqual(merged.length, 12);
    assert.strictEqual(merged[0], 'B站');
    assert.ok(merged.includes('AI') && merged.includes('教程'));
    assert.strictEqual(new Set(merged).size, 12);
    for (const x of merged) assert.ok(x.length <= 12 && !x.startsWith('#'));
  });

  await t('① formatSource/buildPayload：转写稿 [mm:ss]（同秒去重）/正文 [¶n] 分段；自定义 Prompt 与超预算截断只留有效锚点', async () => {
    const fs1 = A.formatSource({ cues: [{ start: 0, src: '你好' }, { start: 0, src: '重复秒' }, { start: 5000, src: '世界' }] });
    assert.strictEqual(fs1.kind, 'transcript');
    assert.deepStrictEqual(fs1.refs, ['[00:00]', '[00:05]']);
    assert.strictEqual(fs1.text, '[00:00] 你好\n[00:05] 世界');
    const fp = A.formatSource({ text: '第一段内容\n\n第二段内容' });
    assert.strictEqual(fp.kind, 'plain');
    assert.deepStrictEqual(fp.refs, ['[¶1]', '[¶2]']);
    assert.ok(fp.text.startsWith('[¶1] 第一段内容'));
    const longTxt = '字'.repeat(500);
    const fl = A.formatSource({ text: longTxt });
    assert.deepStrictEqual(fl.refs, ['[¶1]', '[¶2]', '[¶3]']);

    const p = A.buildPayload({
      title: '标题T', site: 'bilibili', uploader: 'UP主',
      cues: [{ start: 0, src: '第一句' }, { start: 5000, src: '第二句' }, { start: 10000, src: '第三句' }],
      customPrompt: '只保留可执行步骤',
    });
    assert.strictEqual(p.hasSource, true);
    assert.strictEqual(p.sourceKind, 'transcript');
    assert.strictEqual(p.truncated, false);
    assert.deepStrictEqual(p.validRefs, ['[00:00]', '[00:05]', '[00:10]']);
    assert.ok(p.user.includes('标题：标题T') && p.user.includes('来源：bilibili') && p.user.includes('作者：UP主'));
    assert.ok(p.user.includes('用户自定义要求（优先遵守，但仍须输出规定 JSON 结构）：只保留可执行步骤'));
    assert.ok(p.user.includes('带时间戳转写稿'));
    // 超预算：300 句长文本 → 截断，且有效锚点只覆盖装入的行
    const many = [];
    for (let i = 0; i < 300; i++) many.push({ start: i * 5000, src: '这是第' + (i + 1) + '句比较长的字幕内容用于测试截断行为' });
    const pt = A.buildPayload({ title: '长视频', cues: many, maxChars: 2000 });
    assert.strictEqual(pt.truncated, true);
    assert.ok(pt.keptLines < 300 && pt.keptLines > 0);
    assert.strictEqual(pt.validRefs.length, pt.keptLines);
    assert.strictEqual(pt.validRefs[pt.validRefs.length - 1], '[' + require('../app/lib/outline').formatTime((pt.keptLines - 1) * 5000) + ']');
    // 超过 2000 字的自定义 Prompt 被截断
    const pc = A.buildPayload({ title: 'x', text: 'abc', customPrompt: '呀'.repeat(3000) });
    assert.ok(pc.user.length < 6000);
  });

  // ---------- ② parseStructOutput ----------
  await t('② parseStructOutput：代码块容忍、标签清洗、要点/实体别名、无效引用计数丢弃（可溯源）、坏/空输出拒绝', async () => {
    const valid = new Set(['[00:00]', '[00:05]', '[00:10]', '[¶2]']);
    const raw = '分析如下：\n```json\n' + JSON.stringify({
      tags: ['#AI', ' 教程 ', 'AI', '一个特别特别特别特别长的标签名超过十二个字呢'],
      summary: ' 摘要内容 ',
      points: [
        { text: '要点一', refs: ['[00:05]', '[59:59]'] },
        { content: '要点二', citations: ['00:10'] },
        '纯字符串要点',
      ],
      entities: [
        { name: '人物A', kind: '人物', refs: ['[00:00]'] },
        { name: '产品B', refs: ['[99:99]'] },
        '事件C',
      ],
    }) + '\n```\n以上。';
    const r = A.parseStructOutput(raw, valid);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.tags[0], 'AI');
    assert.ok(r.tags.includes('教程'));
    assert.ok(r.tags.length <= 8);
    for (const tg of r.tags) assert.ok(tg.length <= 12 && !tg.startsWith('#'), '标签清洗: ' + tg);
    assert.strictEqual(r.summary, '摘要内容');
    assert.strictEqual(r.points.length, 3);
    assert.deepStrictEqual(r.points[0], { text: '要点一', refs: ['[00:05]'] });
    assert.deepStrictEqual(r.points[1], { text: '要点二', refs: ['[00:10]'] });
    assert.deepStrictEqual(r.points[2], { text: '纯字符串要点', refs: [] });
    assert.strictEqual(r.entities.length, 3);
    assert.deepStrictEqual(r.entities[0], { name: '人物A', kind: '人物', refs: ['[00:00]'] });
    assert.deepStrictEqual(r.entities[1], { name: '产品B', kind: '其他', refs: [] });
    assert.deepStrictEqual(r.entities[2], { name: '事件C', kind: '其他', refs: [] });
    assert.strictEqual(r.droppedRefs, 2);   // [59:59] + [99:99]
    assert.strictEqual(r.stats.refs, 3); // 要点 2 条 + 实体 1 条 [00:00]
    assert.strictEqual(r.stats.unrefPoints, 1);
    // 段落号引用有效
    const r2 = A.parseStructOutput('{"points":[{"text":"段落要点","refs":["¶2"]}]}', new Set(['[¶2]']));
    assert.strictEqual(r2.ok, true);
    assert.deepStrictEqual(r2.points[0].refs, ['[¶2]']);
    // 禁用 / 不存在的引用全被丢弃
    const r3 = A.parseStructOutput('{"points":[{"text":"p","refs":["[01:00]","[¶9]","乱写"]}]}', valid);
    assert.strictEqual(r3.ok, true);
    assert.deepStrictEqual(r3.points[0].refs, []);
    assert.strictEqual(r3.droppedRefs, 3);
    // 尾逗号容忍
    const r4 = A.parseStructOutput('{"tags":["a",],"points":[]}', valid);
    assert.strictEqual(r4.ok, true);
    assert.deepStrictEqual(r4.tags, ['a']);
    // 拒绝
    assert.strictEqual(A.parseStructOutput('完全不是 JSON', valid).ok, false);
    assert.strictEqual(A.parseStructOutput('{}', valid).ok, false);
    assert.strictEqual(A.parseStructOutput('[1,2,3]', valid).ok, false);
    assert.ok(/JSON/.test(A.parseStructOutput('xxx', valid).reason));
  });

  // ---------- ③ Markdown + 状态 ----------
  await t('③ toMarkdown / normState：标题/摘要/要点/实体/引用/标签渲染；坏状态清洗', async () => {
    const md = A.toMarkdown({
      at: Date.UTC(2027, 0, 1, 2, 3), model: 'm1', summary: '摘要S', tags: ['AI', '教程'],
      points: [{ text: '要点一', refs: ['[00:05]'] }, { text: '无引用要点', refs: [] }],
      entities: [{ name: '人物A', kind: '人物', refs: ['[00:00]'] }],
    }, { title: '演示标题', uploader: 'UP', site: 'bilibili' });
    assert.ok(md.includes('# 演示标题 · AI 结构化笔记'));
    assert.ok(md.includes('模型：m1') && md.includes('AI 标签：AI、教程') && md.includes('作者：UP'));
    assert.ok(md.includes('## 摘要') && md.includes('摘要S'));
    assert.ok(md.includes('- 要点一 [00:05]'));
    assert.ok(md.includes('- 无引用要点'));
    assert.ok(md.includes('- **人物A**（人物） [00:00]'));
    const st = A.normState({ entries: {
      k1: { status: 'weird', at: 'bad', tags: 'nope', refs: -5, attempts: '3', error: 123, model: null },
      k2: { status: 'error', tags: ['#a', '', 'b'], at: 123, attempts: 1 },
      '': { status: 'ok' }, bad: null,
    } });
    assert.strictEqual(st.v, 1);
    assert.strictEqual(Object.keys(st.entries).length, 2);
    assert.strictEqual(st.entries.k1.status, 'ok');
    assert.strictEqual(st.entries.k1.at, 0);
    assert.deepStrictEqual(st.entries.k1.tags, []);
    assert.strictEqual(st.entries.k1.refs, 0);
    assert.strictEqual(st.entries.k1.attempts, 3);
    assert.strictEqual(st.entries.k2.status, 'error');
    assert.strictEqual(st.entries.k2.at, 123);
    assert.deepStrictEqual(st.entries.k2.tags, ['a', 'b']);
    assert.deepStrictEqual(A.normState(null), { v: 1, entries: {} });
  });

  // ---------- ④ ai_usage ----------
  await t('④ ai_usage：记录成功/失败与 token、持久化读回、今日/累计、单价估算成本、坏文件回退空账本、重置', async () => {
    const uf = path.join(tmp, 'usage.json');
    U.configure({ file: uf, now: () => Date.UTC(2027, 0, 1, 4, 0) });
    let s0 = U.summary({ priceIn: 2, priceOut: 8 });
    assert.strictEqual(s0.totals.calls, 0);
    assert.strictEqual(s0.priced, true);
    const r1 = U.record({ task: 'autoStruct', model: 'm1', ok: true, promptTokens: 100, completionTokens: 50, ms: 10 });
    assert.strictEqual(r1.ok, true);
    U.record({ task: 'autoStruct', model: 'm1', ok: false, promptTokens: 20, completionTokens: 0, error: 'HTTP 500', ms: 5 });
    let s1 = U.summary({ priceIn: 2, priceOut: 8 });
    assert.strictEqual(s1.totals.calls, 2);
    assert.strictEqual(s1.totals.ok, 1);
    assert.strictEqual(s1.totals.fail, 1);
    assert.strictEqual(s1.totals.promptTokens, 120);
    assert.strictEqual(s1.totals.completionTokens, 50);
    assert.ok(Math.abs(s1.totals.cost - (120 * 2 + 50 * 8) / 1e6) < 1e-9, '成本估算 ' + s1.totals.cost);
    assert.strictEqual(s1.today.calls, 2);
    assert.strictEqual(s1.recent.length, 2);
    assert.strictEqual(s1.recent[0].error, 'HTTP 500');
    // 持久化：重新 configure 读回
    U.configure({ file: uf, now: () => Date.UTC(2027, 0, 1, 4, 0) });
    let s2 = U.summary({ priceIn: 0, priceOut: 0 });
    assert.strictEqual(s2.totals.calls, 2);
    assert.strictEqual(s2.priced, false);
    assert.strictEqual(s2.totals.cost, 0);
    // 非当天：today 清零
    let s3 = U.summary({ now: Date.UTC(2027, 0, 2, 4, 0) });
    assert.strictEqual(s3.today.calls, 0);
    assert.strictEqual(s3.totals.calls, 2);
    // 坏文件回退空账本
    const badF = path.join(tmp, 'usage-bad.json');
    fs.writeFileSync(badF, '{not json', 'utf8');
    U.configure({ file: badF });
    assert.strictEqual(U.summary().totals.calls, 0);
    assert.strictEqual(U.record({ task: 's', ok: true }).ok, true);
    assert.strictEqual(U.summary().totals.calls, 1);
    assert.deepStrictEqual(U.reset(), { ok: true });
    assert.strictEqual(U.summary().totals.calls, 0);
    assert.strictEqual(U.estimateTokens('12345678'), 2);
    assert.strictEqual(U.estimateCost({ promptTokens: 1e6, completionTokens: 1e6 }, 1, 2), 3);
  });

  // ---------- ⑤ ai.js ----------
  await t('⑤ ai：TASKS.autoStruct；localhost 无 Key 就绪/云端无 Key 不就绪；run 回报 usage（OpenAI/Ollama/粗估/失败）与本地不发 Authorization', async () => {
    assert.ok(AI.TASKS && AI.TASKS.autoStruct && typeof AI.TASKS.autoStruct.sys === 'string');
    assert.ok(/JSON/.test(AI.TASKS.autoStruct.sys) && /refs/.test(AI.TASKS.autoStruct.sys));
    assert.ok(/\[mm:ss\]/.test(AI.TASKS.autoStruct.sys) && /\[¶n\]/.test(AI.TASKS.autoStruct.sys));
    AI.configure({ url: 'https://api.example.com/v1', key: '', model: 'm' });
    assert.strictEqual(AI.ready(), false, '云端无 Key 不就绪');
    AI.configure({ url: 'https://api.example.com/v1', key: 'k', model: 'm' });
    assert.strictEqual(AI.ready(), true);
    AI.configure({ url: 'http://127.0.0.1:11434/v1', key: '', model: '' });
    assert.strictEqual(AI.ready(), false, '本地无模型不就绪');
    AI.configure({ url: 'http://127.0.0.1:11434/v1', key: '', model: 'qwen2.5' });
    assert.strictEqual(AI.ready(), true, '本地 Ollama 无 Key 就绪');

    const calls = [];
    const cap = [];
    AI.configure({ url: 'https://api.example.com/v1', key: 'k', model: 'mock-m', onUsage: x => calls.push(x) });
    const okFetch = async (url, init) => {
      cap.push({ url, init });
      return mkResp({ choices: [{ message: { content: '{"tags":["AI"]}' } }], usage: { prompt_tokens: 123, completion_tokens: 45 } });
    };
    const out = await AI.run('autoStruct', '文稿内容', { fetchImpl: okFetch });
    assert.strictEqual(out, '{"tags":["AI"]}');
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].task, 'autoStruct');
    assert.strictEqual(calls[0].model, 'mock-m');
    assert.strictEqual(calls[0].ok, true);
    assert.strictEqual(calls[0].promptTokens, 123);
    assert.strictEqual(calls[0].completionTokens, 45);
    assert.strictEqual(calls[0].est, false);
    const body = JSON.parse(cap[0].init.body);
    assert.strictEqual(body.messages[0].role, 'system');
    assert.strictEqual(body.messages[1].content, '文稿内容');
    assert.strictEqual(cap[0].init.headers.Authorization, 'Bearer k');
    // Ollama 字段名兜底
    calls.length = 0;
    await AI.run('autoStruct', 'x', { fetchImpl: async () => mkResp({ choices: [{ message: { content: 'ok' } }], usage: { prompt_eval_count: 7, eval_count: 3 } }) });
    assert.strictEqual(calls[0].promptTokens, 7);
    assert.strictEqual(calls[0].completionTokens, 3);
    assert.strictEqual(calls[0].est, false);
    // 无 usage → 粗估 est
    calls.length = 0;
    await AI.run('summary', '这是一段测试文字内容', { fetchImpl: async () => mkResp({ choices: [{ message: { content: '摘要结果' } }] }) });
    assert.strictEqual(calls[0].ok, true);
    assert.strictEqual(calls[0].est, true);
    assert.ok(calls[0].promptTokens > 0 && calls[0].completionTokens > 0);
    // 请求失败计入失败
    calls.length = 0;
    await assert.rejects(AI.run('summary', 'x', { timeoutMs: 2000, fetchImpl: async () => ({ ok: false, status: 500, text: async () => 'boom' }) }), /AI 接口 500/);
    assert.strictEqual(calls.length, 1);
    assert.strictEqual(calls[0].ok, false);
    assert.ok(/500/.test(calls[0].error));
    // 本地无 Key 不发 Authorization
    AI.configure({ url: 'http://127.0.0.1:11434/v1', key: '', model: 'qwen2.5', onUsage: () => {} });
    let localHdr = null;
    await AI.run('autoStruct', 'x', { fetchImpl: async (url, init) => { localHdr = init.headers; return mkResp({ choices: [{ message: { content: 'ok' } }] }); } });
    assert.strictEqual(localHdr.Authorization, undefined);
  });

  // ---------- ⑥ tags.js 自动标签 ----------
  const tags = require('../app/lib/tags');
  await t('⑥ tags 自动标签：手动标签/手动指派不被覆盖；重建只替换 auto；同名复用；手动 assign 升级 manual；clearAutoTags/prune；旧库 ALTER 迁移无损', async () => {
    const dbFile = path.join(tmp, 'tags.db');
    tags.configure({ dbPath: dbFile });
    const kA = 'D:/dl/a.mp4';
    let r = tags.createTag('我的手动标签', '#123456');
    assert.ok(r.ok);
    const manualId = r.id;
    assert.ok(tags.assign(manualId, kA, true).ok);
    // 自动标签
    let sr = tags.setAutoTags(kA, ['B站', '视频', 'AI']);
    assert.ok(sr.ok);
    let list = tags.listTags();
    const manualRow = list.find(x => x.id === manualId);
    assert.ok(manualRow && manualRow.source === 'manual' && manualRow.name === '我的手动标签');
    assert.ok(list.some(x => x.name === 'B站' && x.source === 'auto'));
    let ids = tags.tagsOf(kA);
    assert.ok(ids.includes(manualId) && ids.length === 4);
    // 重建：替换自动标签、清孤儿自动标签
    sr = tags.setAutoTags(kA, ['B站', '新标签']);
    assert.ok(sr.ok);
    list = tags.listTags();
    ids = tags.tagsOf(kA);
    assert.ok(ids.includes(manualId), '手动指派保留');
    assert.ok(list.find(x => x.id === manualId && x.name === '我的手动标签' && x.source === 'manual' && x.color === '#123456'), '手动标签元数据未改');
    assert.ok(list.some(x => x.name === 'B站' && x.source === 'auto'));
    assert.ok(list.some(x => x.name === '新标签' && x.source === 'auto'));
    assert.ok(!list.some(x => x.name === 'AI' || x.name === '视频'), '无引用自动标签已清');
    // 自动同名复用已有手动标签：不新建、不降级来源
    sr = tags.setAutoTags(kA, ['我的手动标签', '新标签']);
    assert.ok(sr.ok);
    list = tags.listTags();
    assert.strictEqual(list.filter(x => x.name === '我的手动标签').length, 1);
    assert.strictEqual(list.find(x => x.name === '我的手动标签').source, 'manual');
    // 手动 assign 升级自动标签为 manual：之后 clearAutoTags 不删它
    const kB = 'D:/dl/b.mp4';
    tags.setAutoTags(kB, ['自动变手动']);
    const autoTagId = tags.listTags().find(x => x.name === '自动变手动').id;
    assert.ok(tags.assign(autoTagId, kB, true).ok);
    assert.strictEqual(tags.listTags().find(x => x.id === autoTagId).source, 'manual');
    assert.ok(tags.clearAutoTags(kB).ok);
    assert.ok(tags.tagsOf(kB).includes(autoTagId), '手动化后的标签不被 clearAutoTags 清掉');
    tags.assign(autoTagId, kB, false);
    // clearAutoTags 保留手动指派
    tags.setAutoTags(kA, ['临时']);
    assert.ok(tags.clearAutoTags(kA).ok);
    const afterClear = tags.tagsOf(kA);
    assert.ok(afterClear.includes(manualId));
    // 自动标签可通过 query 检索（标签筛选）
    tags.setAutoTags(kA, ['可筛选']);
    const autoId = tags.listTags().find(x => x.name === '可筛选').id;
    assert.deepStrictEqual(tags.query({ tagIds: [autoId] }), [kA]);
    // applyMutation 入口
    const mr = tags.applyMutation(tags, 'setAutoTags', { key: kA, names: ['通过mutate'] });
    assert.ok(mr.ok && mr.data.entryTags[kA] && mr.data.tags.some(x => x.name === '通过mutate' && x.source === 'auto'));
    // prune：无效键行清除 + 孤儿自动标签清理
    const pr = tags.prune(['D:/dl/other.mp4']);
    assert.ok(pr.ok);
    assert.strictEqual(tags.tagsOf(kA).length, 0);
    assert.ok(tags.listTags().some(x => x.id === manualId), '手动标签本身不被 prune 删');
    // 旧库迁移：旧 tags/entry_tags 无 source 列 → open 自动 ALTER，旧行默认 manual
    let sst = null;
    try { sst = require('../app/lib/sqlite_store'); } catch (e) {}
    if (sst && sst.sqliteAvailable && sst.sqliteAvailable()) {
      const oldDb = path.join(tmp, 'tags-old.db');
      const db = sst.openDb(oldDb);
      db.exec("CREATE TABLE tags (id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT NOT NULL UNIQUE, color TEXT NOT NULL DEFAULT '', created INTEGER NOT NULL); CREATE TABLE entry_tags (tag_id INTEGER NOT NULL, entry_key TEXT NOT NULL, PRIMARY KEY (tag_id, entry_key));");
      db.prepare('INSERT INTO tags (name, color, created) VALUES (?, ?, ?)').run('老标签', '', 1);
      db.prepare('INSERT INTO entry_tags (tag_id, entry_key) VALUES (1, ?)').run('D:/dl/old.mp4');
      try { db.close(); } catch (e) {}
      tags.configure({ dbPath: oldDb });
      const d = tags.data();
      assert.strictEqual(d.tags.length, 1);
      assert.strictEqual(d.tags[0].name, '老标签');
      assert.strictEqual(d.tags[0].source, 'manual');
      assert.deepStrictEqual(d.entryTags['D:/dl/old.mp4'], [1]);
      // 迁移后自动标签仍只动 auto 行
      tags.setAutoTags('D:/dl/old.mp4', ['新自动']);
      assert.strictEqual(tags.tagsOf('D:/dl/old.mp4').length, 2);
      assert.ok(tags.listTags().find(x => x.name === '老标签').source === 'manual');
    }
  });

  // ---------- ⑦ ipc_autotag + settings ----------
  const outline = require('../app/lib/outline');
  const ipcAutotag = require('../app/lib/ipc_autotag');
  const settings = require('../app/lib/settings');
  const DL = path.join(tmp, 'dl');
  const UD = path.join(tmp, 'ud');
  fs.mkdirSync(DL, { recursive: true });
  fs.mkdirSync(UD, { recursive: true });
  const inside = p => {
    if (!p) return null;
    const abs = path.resolve(String(p));
    const root = path.resolve(DL);
    if (abs !== root && !abs.startsWith(root + path.sep)) return null;
    return abs;
  };
  const stripExt = p => String(p).replace(/\.[^./\\]+$/, '');
  const aiTextSource = p => {
    try { if (fs.statSync(p).isDirectory()) { const f = path.join(p, 'article.md'); return fs.existsSync(f) ? f : null; } } catch (e) {}
    const base = stripExt(p);
    const cands = [base + '.txt', base + '.srt', base + '.md', path.join(path.dirname(p), 'note.md')];
    return cands.find(c => { try { return fs.statSync(c).isFile(); } catch (e) { return false; } }) || null;
  };
  const mkSrt = lines => lines.map((t, i) => (i + 1) + '\n00:00:' + String(i * 5).padStart(2, '0') + ',000 --> 00:00:0' + (i * 5 + 1) + ',000\n' + t + '\n').join('\n');

  await t('⑦ ipc_autotag：AI 成功生成笔记/引用校验/标签合并/全文索引 prune:false/用量记账；重建保留手动标签；失败保留旧产物可重试；无 AI/无文本源仅规则标签；文章 [¶n]；越界拒绝', async () => {
    settings.configure({ file: path.join(tmp, 'settings.json'), defaultOutDir: DL });
    tags.configure({ dbPath: path.join(tmp, 'tags-ipc.db') });
    U.configure({ file: path.join(tmp, 'usage-ipc.json') });
    // 素材
    const v1 = path.join(DL, 'v1.mp4');
    fs.writeFileSync(v1, Buffer.alloc(64, 1));
    fs.writeFileSync(path.join(DL, 'v1.srt'), mkSrt(['第一句话', '第二句话']), 'utf8');
    fs.writeFileSync(path.join(DL, 'v1.txt'), '第一句话\n第二句话', 'utf8');
    const artDir = path.join(DL, 'art');
    fs.mkdirSync(artDir, { recursive: true });
    fs.writeFileSync(path.join(artDir, 'article.md'), '第一段正文内容。\n\n第二段正文内容。', 'utf8');
    const v2 = path.join(DL, 'v2.mp3');
    fs.writeFileSync(v2, Buffer.alloc(16, 1));
    fs.writeFileSync(path.join(DL, 'v2.srt'), mkSrt(['只有一句']), 'utf8');
    const pic = path.join(DL, 'pic.png');
    fs.writeFileSync(pic, Buffer.alloc(16, 2));
    const outside = path.join(tmp, 'outside.txt');
    fs.writeFileSync(outside, 'secret', 'utf8');

    let mockMode = 'ok';
    let mockRaw = JSON.stringify({
      tags: ['#AI', '教程'],
      summary: '第一版摘要',
      points: [{ text: '要点一', refs: ['[00:05]', '[99:99]'] }],
      entities: [{ name: '人物A', kind: '人物', refs: ['[00:00]'] }],
    });
    const mockFetch = async () => {
      if (mockMode === 'fail') return { ok: false, status: 500, text: async () => 'mock 500' };
      return mkResp({ choices: [{ message: { content: mockRaw } }], usage: { prompt_tokens: 200, completion_tokens: 100 } });
    };
    const tiCalls = [];
    ipcAutotag.configure(() => ({
      userData: UD,
      insideOutDir: inside,
      stripFileExt: stripExt,
      aiTextSource,
      settings,
      textindex: { reindex: (entries, opts) => tiCalls.push({ entries, opts }) },
      _engineFetchImpl: mockFetch,
      log: { warn() {}, info() {} },
      ensureTags: () => {},
    }));
    const h = {};
    ipcAutotag.registerIpc({ handle: (n, fn) => { h[n] = fn; } });
    assert.ok(typeof h['autotag:status'] === 'function' && typeof h['autotag:run'] === 'function');
    AI.configure({ url: 'https://mock.local/v1', key: 'k', model: 'mock-m', onUsage: rec => U.record(rec) });

    // 手动标签先打上（要验证全程不被覆盖）
    const mr = tags.createTag('手动保留', '#abcdef');
    tags.assign(mr.id, v1, true);

    // 运行 1：AI 成功
    let st0 = h['autotag:status']({}, {});
    assert.strictEqual(st0.ok, true);
    assert.strictEqual(st0.enabled, false);
    assert.strictEqual(st0.usage.totals.calls, 0);
    let rr = await h['autotag:run']({}, { items: [{ path: v1, title: 'V1 标题', uploader: 'UP主', site: 'bilibili', kind: 'video' }] });
    assert.strictEqual(rr.ok, true);
    assert.strictEqual(rr.done, 1);
    assert.strictEqual(rr.okCount, 1);
    let res = rr.results[0];
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.ai, true);
    assert.deepStrictEqual(res.tags, ['B站', '视频', 'AI', '教程']);
    assert.strictEqual(res.refs, 2); // 要点 1 条 + 实体 1 条有效引用
    assert.strictEqual(res.droppedRefs, 1);
    // 产物落盘
    const sj = JSON.parse(fs.readFileSync(path.join(DL, 'v1.struct.json'), 'utf8'));
    assert.strictEqual(sj.summary, '第一版摘要');
    assert.deepStrictEqual(sj.points[0].refs, ['[00:05]']);
    assert.strictEqual(sj.droppedRefs, 1);
    assert.strictEqual(sj.model, 'mock-m');
    assert.strictEqual(sj.sourceKind, 'transcript');
    const smd = fs.readFileSync(path.join(DL, 'v1.struct.md'), 'utf8');
    assert.ok(smd.includes('第一版摘要') && smd.includes('[00:05]') && smd.includes('要点一'));
    // 自动标签 + 手动标签共存
    let myIds = tags.tagsOf(v1);
    assert.ok(myIds.includes(mr.id));
    const list1 = tags.listTags();
    assert.ok(list1.find(x => x.id === mr.id && x.source === 'manual' && x.color === '#abcdef').source === 'manual');
    for (const nm of ['B站', '视频', 'AI', '教程']) assert.ok(list1.some(x => x.name === nm && x.source === 'auto'), '自动标签 ' + nm);
    // 全文索引同步：prune:false + 路径是 struct.md
    assert.strictEqual(tiCalls.length, 1);
    assert.strictEqual(tiCalls[0].opts.prune, false);
    assert.ok(tiCalls[0].entries[0].key.endsWith('v1.struct.md'));
    assert.ok(/AI 结构化笔记/.test(tiCalls[0].entries[0].title));
    // 用量：200/100 记账
    let st1 = h['autotag:status']({}, { path: v1 });
    assert.strictEqual(st1.entries.length, 1);
    assert.strictEqual(st1.entries[0].status, 'ok');
    assert.strictEqual(st1.entries[0].ai, true);
    assert.strictEqual(st1.entries[0].refs, 2);
    assert.strictEqual(st1.entries[0].droppedRefs, 1);
    assert.ok(st1.note && st1.note.summary === '第一版摘要');
    assert.strictEqual(st1.usage.totals.calls, 1);
    assert.strictEqual(st1.usage.totals.promptTokens, 200);
    assert.strictEqual(st1.usage.totals.completionTokens, 100);
    assert.strictEqual(st1.usage.today.calls, 1);
    assert.strictEqual(st1.summary.total, 1);

    // 运行 2（重建）：AI 返回新标签/新摘要 → 自动标签替换，手动标签不变
    mockRaw = JSON.stringify({ tags: ['新标签A'], summary: '第二版摘要', points: [{ text: '新要点', refs: ['[00:00]'] }] });
    rr = await h['autotag:run']({}, { paths: [v1], meta: { title: 'V1 标题', site: 'bilibili', kind: 'video' } });
    res = rr.results[0];
    assert.strictEqual(res.ok, true);
    assert.deepStrictEqual(res.tags, ['B站', '视频', '新标签A']);
    const list2 = tags.listTags();
    assert.ok(list2.find(x => x.id === mr.id && x.name === '手动保留' && x.source === 'manual'), '重建不覆盖手动标签');
    assert.ok(tags.tagsOf(v1).includes(mr.id), '重建不删手动指派');
    assert.ok(!list2.some(x => x.name === 'AI' || x.name === '教程'), '旧自动标签无引用已清');
    assert.ok(JSON.parse(fs.readFileSync(path.join(DL, 'v1.struct.json'), 'utf8')).summary === '第二版摘要');

    // 运行 3：AI 失败 → 保留旧笔记与旧自动标签，状态 error 可重试
    mockMode = 'fail';
    rr = await h['autotag:run']({}, { items: [{ path: v1, title: 'V1 标题', site: 'bilibili', kind: 'video' }] });
    res = rr.results[0];
    assert.strictEqual(res.ok, false);
    assert.ok(/500/.test(res.reason));
    const stErr = h['autotag:status']({}, { path: v1 });
    assert.strictEqual(stErr.entries[0].status, 'error');
    assert.ok(/500/.test(stErr.entries[0].error));
    assert.strictEqual(stErr.entries[0].attempts, 3);
    assert.ok(stErr.note && stErr.note.summary === '第二版摘要', '失败保留旧结构化笔记');
    assert.deepStrictEqual(stErr.entries[0].tags, ['B站', '视频', '新标签A'], '失败保留旧自动标签');
    assert.ok(stErr.usage.totals.fail >= 1);
    assert.ok(tags.tagsOf(v1).includes(mr.id));
    // 重试成功
    mockMode = 'ok';
    mockRaw = JSON.stringify({ tags: ['重试标签'], summary: '重试成功摘要', points: [{ text: '重试要点', refs: ['[00:05]'] }] });
    rr = await h['autotag:run']({}, { items: [{ path: v1, title: 'V1 标题', site: 'bilibili', kind: 'video' }] });
    res = rr.results[0];
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.refs, 1);
    const stOk2 = h['autotag:status']({}, { path: v1 });
    assert.strictEqual(stOk2.entries[0].status, 'ok');
    assert.strictEqual(stOk2.entries[0].attempts, 4);
    assert.strictEqual(stOk2.entries[0].error, '');
    assert.strictEqual(stOk2.note.summary, '重试成功摘要');
    assert.ok(tags.tagsOf(v1).includes(mr.id));

    // 无文本源：仅规则标签
    rr = await h['autotag:run']({}, { items: [{ path: pic, kind: 'image' }] });
    res = rr.results[0];
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.ai, false);
    assert.ok(/无文本源/.test(res.note));
    assert.ok(res.tags.includes('图片'));
    assert.ok(!fs.existsSync(path.join(DL, 'pic.struct.json')));

    // 无 AI：仅规则标签
    AI.configure({ url: '', key: '', model: '' });
    const tCalls0 = U.summary().totals.calls;
    rr = await h['autotag:run']({}, { items: [{ path: v2, kind: 'audio' }] });
    res = rr.results[0];
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.ai, false);
    assert.ok(/未配置 AI/.test(res.note));
    assert.ok(res.tags.includes('音频'));
    assert.ok(!fs.existsSync(path.join(DL, 'v2.struct.json')));
    assert.strictEqual(U.summary().totals.calls, tCalls0, '未配 AI 不应产生调用记账');

    // 文章目录：正文 [¶n] 引用
    AI.configure({ url: 'https://mock.local/v1', key: 'k', model: 'mock-m' });
    // 2027-01-01 自查回归：文本源存在但全空白 → 不发 AI 调用、仅规则标签（避免白花费用）
    const vBlank = path.join(DL, 'blank.mp4');
    fs.writeFileSync(vBlank, Buffer.alloc(16, 3));
    fs.writeFileSync(path.join(DL, 'blank.txt'), '  \n\t  ', 'utf8');
    const callsBeforeBlank = U.summary().totals.calls;
    rr = await h['autotag:run']({}, { items: [{ path: vBlank, kind: 'video', site: 'bilibili' }] });
    res = rr.results[0];
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.ai, false);
    assert.ok(/文本源为空/.test(res.note));
    assert.ok(res.tags.includes('视频'));
    assert.strictEqual(U.summary().totals.calls, callsBeforeBlank, '空白文本源不应调用 AI');
    assert.ok(!fs.existsSync(path.join(DL, 'blank.struct.json')));
    mockRaw = JSON.stringify({ tags: ['文章标签'], summary: '文章摘要', points: [{ text: '段落要点', refs: ['[¶2]', '[¶9]'] }] });
    rr = await h['autotag:run']({}, { items: [{ path: artDir, title: '文章A', site: 'weixin', kind: 'article' }] });
    res = rr.results[0];
    assert.strictEqual(res.ok, true);
    assert.strictEqual(res.refs, 1);
    assert.strictEqual(res.droppedRefs, 1);
    const aj = JSON.parse(fs.readFileSync(path.join(artDir, 'article.struct.json'), 'utf8'));
    assert.strictEqual(aj.sourceKind, 'plain');
    assert.deepStrictEqual(aj.points[0].refs, ['[¶2]']);
    assert.ok(fs.existsSync(path.join(artDir, 'article.struct.md')));
    const stA = h['autotag:status']({}, { path: artDir });
    assert.ok(stA.note && stA.note.summary === '文章摘要');

    // 越界 / 不存在 / 空请求
    rr = await h['autotag:run']({}, { items: [{ path: outside }] });
    assert.strictEqual(rr.results[0].ok, false);
    assert.ok(/下载目录/.test(rr.results[0].reason));
    rr = await h['autotag:run']({}, { items: [{ path: path.join(DL, 'nope.mp4') }] });
    assert.strictEqual(rr.results[0].ok, false);
    assert.ok(/不存在/.test(rr.results[0].reason));
    rr = await h['autotag:run']({}, { items: [] });
    assert.strictEqual(rr.ok, false);
    // 越界路径即使界外存在同名 .struct.json 也不得读取返回
    fs.writeFileSync(path.join(tmp, 'outside.struct.json'), JSON.stringify({ summary: '界外不该被读到' }));
    const stBad = h['autotag:status']({}, { path: outside });
    assert.strictEqual(stBad.ok, true);
    assert.strictEqual(stBad.entries.length, 0);
    assert.strictEqual(stBad.note, null);
  });

  await t('⑦ settings:setAutoTagCfg：开关/Prompt/单价一次保存并钳制；PUBLIC_KEYS 与 backup 白名单一致', async () => {
    settings.configure({ file: path.join(tmp, 'settings-ipc.json'), defaultOutDir: DL });
    const origLoad = Module._load;
    Module._load = function (req) {
      if (req === 'electron') return { app: { isPackaged: false, getPath: () => UD, setLoginItemSettings() {}, getLoginItemSettings() { return {}; } }, shell: {}, BrowserWindow: function () {} };
      return origLoad.apply(this, arguments);
    };
    let ipcSettings;
    try { ipcSettings = require('../app/lib/ipc_settings'); } finally { Module._load = origLoad; }
    const h2 = {};
    ipcSettings.configure(() => ({
      win: null, dialog: { showOpenDialog: async () => ({ canceled: true }), showMessageBox: async () => ({ response: 0 }) }, userData: UD,
      settingsSaveResult: (r, extra) => (r && r._saveOk === false) ? { ok: false, reason: '保存失败' } : { ok: true, ...(extra || {}) },
      settingsDto: () => settings.publicGet(), applyClipboardWatch() {}, toastMsg() {},
      queue: { tick() {} }, _engineProxyReady: Promise.resolve(), _engineFetchImpl: async () => {},
      STORE_DRIVER: 'sqlite', applyEngineDownloadProxy: async () => {}, asr: require('../app/lib/asr'),
      asrModelsDirNow: () => path.join(UD, 'asr-models'),
    }));
    ipcSettings.registerIpc({ handle: (n, fn) => { h2[n] = fn; } });
    assert.ok(typeof h2['settings:setAutoTagCfg'] === 'function');
    let r = h2['settings:setAutoTagCfg']({}, { on: true, prompt: '  只保留可执行步骤  ', priceIn: '1.5', priceOut: -3 });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.autoTagOn, true);
    assert.strictEqual(r.autoTagPrompt, '只保留可执行步骤');
    assert.strictEqual(r.aiPriceIn, 1.5);
    assert.strictEqual(r.aiPriceOut, 0);
    assert.strictEqual(settings.get().autoTagOn, true);
    const pub = settings.publicGet();
    assert.strictEqual(pub.autoTagOn, true);
    assert.strictEqual(pub.autoTagPrompt, '只保留可执行步骤');
    assert.strictEqual(pub.aiPriceIn, 1.5);
    // 长 Prompt 截 2000 / 控制字符去掉
    r = h2['settings:setAutoTagCfg']({}, { prompt: 'a\u0001' + '字'.repeat(2100) });
    assert.ok(r.autoTagPrompt.length <= 2000 && !/[\u0000-\u001f]/.test(r.autoTagPrompt));
    // 白名单一致性
    for (const k of ['autoTagOn', 'autoTagPrompt', 'aiPriceIn', 'aiPriceOut']) {
      assert.ok(settings.PUBLIC_KEYS.includes(k), 'PUBLIC_KEYS 含 ' + k);
    }
    const backup = require('../app/lib/backup');
    assert.ok(settings.PUBLIC_KEYS.every(k => backup.SETTINGS_KEYS.includes(k)), 'backup SETTINGS_KEYS 覆盖 PUBLIC_KEYS');
    for (const k of ['autoTagOn', 'autoTagPrompt', 'aiPriceIn', 'aiPriceOut']) assert.ok(backup.SETTINGS_KEYS.includes(k));
    assert.ok(!backup.NO_MIGRATE_KEYS.includes('autoTagOn'));
    // 备份导入钳制：字符串价格被剔除/坏 Prompt 非串被剔除
    const bundle = { app: 'Keepsake', bundleVersion: 3, settings: { autoTagOn: 1, autoTagPrompt: { evil: true }, aiPriceIn: 'abc', aiPriceOut: 5 } };
    const ap = await backup.apply(bundle, { settingsSetter: p => { settings.set(p); return { ok: true }; } });
    assert.ok(ap.ok);
    assert.strictEqual(settings.get().autoTagOn, true);
    assert.strictEqual(typeof settings.get().autoTagPrompt, 'string');
    assert.strictEqual(settings.get().aiPriceOut, 5);
  });

  // ---------- ⑧ 接线契约 ----------
  await t('⑧ 接线契约：IPC 基线 233、preload、main 钩子/自动触发/索引、HTML/UI/CSS、ai/backup/ipc_settings、零 electron', async () => {
    const base = src('_tools/ipc_channels_baseline.txt').split(/\r?\n/).filter(Boolean);
    assert.strictEqual(base.length, 241, '基线 233（230 + V08-06 3 通道）+ 评论 1 + 手机访问 4 + 同步 3）');
    for (const ch of ['settings:setAutoTagCfg', 'autotag:status', 'autotag:run']) assert.ok(base.includes(" " + ch + "'"), '基线含 ' + ch);
    const pre = src('app/preload.js');
    assert.ok(/settingsSetAutoTagCfg:\s*\(cfg\)\s*=>\s*ipcRenderer\.invoke\('settings:setAutoTagCfg'/.test(pre), 'preload settingsSetAutoTagCfg');
    assert.ok(/autotagStatus:\s*\(p\)\s*=>\s*ipcRenderer\.invoke\('autotag:status'/.test(pre), 'preload autotagStatus');
    assert.ok(/autotagRun:\s*\(items, opts\)\s*=>\s*ipcRenderer\.invoke\('autotag:run'/.test(pre), 'preload autotagRun');
    const main = src('app/main.js');
    assert.ok(/require\('\.\/lib\/ipc_autotag'\)/.test(main) && /autotagMod\.registerIpc\(ipcMain\)/.test(main), 'main 注册 autotag IPC');
    assert.ok(/require\('\.\/lib\/ai_usage'\)/.test(main) && /aiUsage\.configure\(\{ file: path\.join\(userData, 'ai-usage\.json'\) \}\)/.test(main), 'main 配置 AI 用量账本');
    assert.ok(/ai\.configure\(\{ onUsage: rec => aiUsage\.record\(rec\) \}\)/.test(main), 'main 接 ai 用量回调');
    assert.ok(/autotagMod\.configure\(\(\) => \(\{ userData, insideOutDir, stripFileExt, aiTextSource, settings, textindex/.test(main), 'main 配置 autotag ctx');
    const trig = (main.match(/maybeAutoTag\(/g) || []).length;
    assert.ok(trig >= 3, 'main 自动触发点 ≥3（定义+下载完成+转写完成/跳过分支），实为 ' + trig);
    assert.ok(/if \(autoSc\.autoTagOn && !t\._autoTagged && !_autoTagItemQueued\.has\(_postKey\(t\)\)\)/.test(main), '下载完成自动触发（含去重 Set 检查）');
    assert.ok(/st\.entries\[insideOutDir\(mediaPath\) \|\| mediaPath\]/.test(main), 'maybeAutoTag 状态键与 runOne 同口径');
    assert.ok(/\.struct\.md/.test(main) && /_stSeen/.test(main), 'main 全量索引含 struct.md 防 prune 误摘');
    assert.ok(/autoTagOn/.test(src('app/lib/settings.js')) && /autoTagOn/.test(src('app/lib/backup.js')));
    assert.ok(/ipcMain\.handle\('settings:setAutoTagCfg'/.test(src('app/lib/ipc_settings.js')), 'ipc_settings 处理器');
    assert.ok(/ipcMain\.handle\('autotag:status'/.test(src('app/lib/ipc_autotag.js')) && /ipcMain\.handle\('autotag:run'/.test(src('app/lib/ipc_autotag.js')));
    assert.ok(/module\.exports = \{[\s\S]*?setAutoTags[\s\S]*?clearAutoTags[\s\S]*?\};/.test(src('app/lib/tags.js')), 'tags 导出 setAutoTags/clearAutoTags');
    const html = src('app/index.html');
    for (const id of ['autoTagChk', 'autoTagPromptBox', 'autoTagSaveBtn', 'autoTagRebuildAllBtn', 'useOllamaBtn', 'aiUsageStat', 'aiPriceIn', 'aiPriceOut'])
      assert.ok(new RegExp('id="' + id + '"').test(html), 'HTML 含 #' + id);
    assert.ok(/id="setAutoTagCard"/.test(html), 'HTML 自动标签卡');
    const ui = src('app/ui.js');
    for (const fn of ['useLocalOllama', 'refreshAiUsage', 'saveAiPricing', 'saveAutoTagCfg', 'rebuildAllAutoTags', 'drawerAutoTagLoad', 'drawerAutoTagPaint', 'autoTagRefBtn', 'drawerAutoTagRun', 'openAutoTagRef'])
      assert.ok(new RegExp('function ' + fn + '\\b').test(ui), 'ui.js 含 ' + fn);
    assert.ok(/window\.keepsake\.settingsSetAutoTagCfg/.test(ui) && /window\.keepsake\.autotagStatus/.test(ui) && /window\.keepsake\.autotagRun/.test(ui), 'ui 调新 API');
    assert.ok(/drawerAutoTagLoad\(\);/.test(ui), '打开抽屉加载自动标签状态');
    assert.ok(/id="dAutoTagBox"/.test(ui), '抽屉含自动标签容器');
    assert.ok(/refreshAiUsage\(\)/.test(ui), '设置回填刷新用量');
    const css = src('app/ui.css');
    for (const cls of ['.at-box{', '.at-stat{', '.at-tags{', '.at-tag{', '.at-ops{', '.at-note{', '.at-points{', '.at-ref{', '.at-retry{', '.at-err{'])
      assert.ok(css.includes(cls), 'CSS 含 ' + cls);
    for (const f of ['app/lib/autotag.js', 'app/lib/ai_usage.js', 'app/lib/ipc_autotag.js']) {
      const s2 = src(f);
      assert.ok(!/require\(['"]electron['"]\)/.test(s2), f + ' 零 electron');
      assert.ok(!/require\(['"](http|https|net)['"]\)/.test(s2), f + ' 零网络模块');
    }
    assert.ok(/autoStruct:\s*\{/.test(src('app/lib/ai.js')), 'ai.TASKS.autoStruct');
    assert.ok(/_reportUsage\(/.test(src('app/lib/ai.js')), 'ai.run 回报用量');
  });

  // ---------- ⑨ 自查修复回归（2027-01-01）----------
  await t('⑨ 自查回归：规则标签 ASCII 词边界、多锚点字符串拆分、points 字符串按行、状态原型键忽略、无 Key 不发 Authorization、保存失败回滚开关', async () => {
    // 规则标签：'ai' 不再命中 main / email / detail 等英文词；真实 AI 词仍命中
    assert.deepStrictEqual(A.ruleTags({ kind: 'video', name: 'main.mp4', text: 'email detail daily' }), ['视频']);
    assert.ok(A.ruleTags({ kind: 'video', name: 'AI 工具', text: '' }).includes('AI'));
    assert.ok(A.ruleTags({ kind: 'video', name: 'Design 教程', text: '' }).includes('design'));
    // 多锚点字符串
    const r = A.parseStructOutput(JSON.stringify({ points: [{ text: 'p1', refs: '[00:05][00:12]' }, { text: 'p2', refs: '[00:05], [00:20]' }] }), new Set(['[00:05]', '[00:12]', '[00:20]']));
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.points[0].refs, ['[00:05]', '[00:12]']);
    assert.deepStrictEqual(r.points[1].refs, ['[00:05]', '[00:20]']);
    assert.strictEqual(r.droppedRefs, 0);
    const rBad = A.parseStructOutput(JSON.stringify({ points: [{ text: 'p', refs: '[00:05][09:99]' }] }), new Set(['[00:05]']));
    assert.deepStrictEqual(rBad.points[0].refs, ['[00:05]']);
    assert.strictEqual(rBad.droppedRefs, 1);
    // points 字符串按行拆（旧实现按空白切成碎片）
    const r2 = A.parseStructOutput(JSON.stringify({ points: '1. 第一点\n2. 第二点' }), new Set());
    assert.strictEqual(r2.ok, true);
    assert.deepStrictEqual(r2.points.map(p => p.text), ['第一点', '第二点']);
    // 状态文件原型键忽略
    const stP = A.normState(JSON.parse('{"entries":{"__proto__":{"status":"ok"},"constructor":{"status":"ok"},"prototype":{"status":"ok"},"legit":{"status":"ok"}}}'));
    assert.strictEqual(Object.keys(stP.entries).length, 1);
    assert.ok(stP.entries.legit);
    assert.strictEqual(({}).status, undefined);
    // fetchModels 本地无 Key 不发 Authorization
    let gotHeaders = null;
    const fm = await AI.fetchModels('http://127.0.0.1:9/v1', '', {
      timeoutMs: 2000,
      fetchImpl: async (u2, o2) => { gotHeaders = o2.headers || {}; return mkResp({ data: [{ id: 'local-m' }] }); },
    });
    assert.deepStrictEqual(fm, ['local-m']);
    assert.ok(gotHeaders && !('Authorization' in gotHeaders), '本地无 Key 不应发送 Authorization');
    let gotAuth = null;
    await AI.fetchModels('http://127.0.0.1:9/v1', ' sk-test ', {
      timeoutMs: 2000,
      fetchImpl: async (u2, o2) => { gotAuth = o2.headers || {}; return mkResp({ data: [{ id: 'm' }] }); },
    });
    assert.strictEqual(gotAuth.Authorization, 'Bearer sk-test');
    // UI 保存失败回滚开关
    const uiSrc = src('app/ui.js');
    assert.ok(/if \(saveFailed\(r\)\) \{ if \(chk\) chk\.checked = !on; return r; \}/.test(uiSrc), 'saveAutoTagCfg 失败回滚复选框');
  });

  console.log(`\n${pass}/${pass + fail} 通过`);
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
