// V08-03b 说话人分离 / 说话人标注改名 / 词级时间戳（单测，离线确定性；不启 FunASR、不碰真实用户目录）：
//   ① normalizeSpeakers 归一（默认名/排序/坏条目丢弃/上限 12/名称清洗截断）
//   ② parseTurns（插件 turns→cues：只收 SPK\\d+、丢弃非法区间、排序）
//   ③ assignSpkForRange/assignSpksForCues（重叠最大者/并列取小编号/无重叠取最近段/空 turns）
//   ④ setCueSpk/applyCueSpk（重叠裁剪 + 插入；清空标注；__new__ 分配新编号；上限报错）
//   ⑤ renameSpk（改名/清洗/空回默认/未知 id 无操作）
//   ⑥ 文件：saveSpeakers/loadSpeakers 原子读写；坏文件/v!=1 → null；speakersPathFor 路径
//   ⑦ probe（注入 runPython：ok/失败原因/30s 缓存/fresh 绕过/clearProbeCache）
//   ⑧ runDiarize（注入 runPython 写结果/KS_ERROR/非零退出/无文件/空 turns；buildPluginArgs）
//   ⑨ 插件脚本：findPlugin 用户目录优先；脚本存在含 KS_PROGRESS/KS_ERROR/funasr/paraformer-zh/cam++；py_compile 可过
//   ⑩ asr 词级产物：validateWordsFile；installTranscribeOutputs 装 .words.json（非法不阻断 srt/txt）；备份保留 3 份；cleanup 清 .words.json
//   ⑪ 接线契约：settings.diarizeOn 默认关 + PUBLIC_KEYS + backup SETTINGS_KEYS；main/ipc_subwork/preload/设置页/UI；
//      IPC 基线 215 含 5 新通道；diarize.js 零 electron 零联网；faster-whisper 插件 word_timestamps=True 并写 .words.json
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');
const src = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + ' :: ' + (e && e.message || e)); }
};

(async () => {
  const D = require('../app/lib/diarize');
  const ASR = require('../app/lib/asr');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-diar-test-'));

  await t('① normalizeSpeakers：默认名/排序/坏条目丢弃/名称清洗截断/上限 12/非法输入', async () => {
    const n = D.normalizeSpeakers({
      spks: ['SPK2', 'junk id over twenty four chars !!', 'SPK1'],
      names: { SPK1: '  Alice\u0007 ', SPK2: 'x'.repeat(99) },
      cues: [
        { start: 500, end: 1500, spk: 'SPK1' },
        { start: 0, end: 800, spk: 'SPK2' },
        { start: 900, end: 100, spk: 'SPK1' },      // end<start 丢弃
        { start: -1, end: 10, spk: 'SPK1' },        // 负数丢弃
        { start: 'abc', end: 10, spk: 'SPK1' },     // 非数字丢弃
        { start: 1, end: 2, spk: '' },              // 显式「未标注」段：保留（清除某句说话人写的就是它）
        { start: 2, end: 3, spk: 'SPK9' },          // 新 spk 自动补登记
        null,
      ],
    });
    assert.deepStrictEqual(n.spks, ['SPK1', 'SPK2', 'SPK9']);
    assert.strictEqual(n.names.SPK1, 'Alice');
    assert.strictEqual(n.names.SPK2.length, 30);
    assert.strictEqual(n.names.SPK9, '说话人10');
    assert.strictEqual(n.cues.length, 4);
    assert.deepStrictEqual(n.cues.map(c => c.spk), ['SPK2', '', 'SPK9', 'SPK1'], 'cues 按 start 排序：0-800 SPK2、1-2 未标注、2-3 SPK9、500-1500 SPK1');
    assert.strictEqual(n.v, 1);
    // 上限 12：第 13 个 spk 的 cue 被丢弃
    const many = { cues: [] };
    for (let i = 0; i < 15; i++) many.cues.push({ start: i * 10, end: i * 10 + 5, spk: 'SPK' + i });
    const nm = D.normalizeSpeakers(many);
    assert.strictEqual(nm.spks.length, 12);
    assert.strictEqual(nm.cues.length, 12);
    assert.strictEqual(D.normalizeSpeakers(null).spks.length, 0);
    assert.strictEqual(D.defaultSpkName('SPK0'), '说话人1');
    assert.strictEqual(D.defaultSpkName('X'), '说话人1');
  });

  await t('② parseTurns：只收 SPK\\d+ 合法 turns，排序，坏条目丢弃', async () => {
    const p = D.parseTurns({ v: 1, engine: 'funasr-campplus', turns: [[1200, 2000, 'SPK1'], [0, 500, 'SPK0'], [5, 2, 'SPK0'], [0, 100, 'BOB'], [0, 100], 'x', [100, 200, 'SPK2']] });
    assert.strictEqual(p.engine, 'funasr-campplus');
    assert.deepStrictEqual(p.turns, [
      { start: 0, end: 500, spk: 'SPK0' },
      { start: 100, end: 200, spk: 'SPK2' },
      { start: 1200, end: 2000, spk: 'SPK1' },
    ]);
    assert.deepStrictEqual(D.parseTurns(null).turns, []);
  });

  await t('③ assignSpkForRange：重叠最大者/无重叠取最近段/空 turns 返回空', async () => {
    const turns = [{ start: 0, end: 1000, spk: 'SPK0' }, { start: 1000, end: 2000, spk: 'SPK1' }];
    assert.strictEqual(D.assignSpkForRange(turns, 100, 900), 'SPK0');
    assert.strictEqual(D.assignSpkForRange(turns, 1100, 1900), 'SPK1');
    assert.strictEqual(D.assignSpkForRange(turns, 600, 1400), 'SPK0', '各占 400ms 并列取小编号 SPK0');
    assert.strictEqual(D.assignSpkForRange(turns, 900, 1300), 'SPK1', 'SPK1 重叠 300ms > SPK0 100ms');
    assert.strictEqual(D.assignSpkForRange(turns, 2500, 3000), 'SPK1', '无重叠取最近一段');
    assert.strictEqual(D.assignSpkForRange(turns, 0, 0), 'SPK0');
    assert.strictEqual(D.assignSpkForRange([], 0, 100), '');
    assert.deepStrictEqual(D.assignSpksForCues([{ start: 0, end: 500 }, { start: 1500, end: 1800 }], turns), ['SPK0', 'SPK1']);
    // 并列按数字编号（不是字典序）：SPK2 应胜过 SPK10
    const tie = [{ start: 0, end: 1000, spk: 'SPK10' }, { start: 0, end: 1000, spk: 'SPK2' }];
    assert.strictEqual(D.assignSpkForRange(tie, 0, 1000), 'SPK2', '并列按数字编号取小：SPK2 < SPK10');
    // 显式未标注段：空串 spk 段覆盖范围不被邻居吸走
    const withBlank = [{ start: 0, end: 500, spk: 'SPK0' }, { start: 500, end: 1000, spk: '' }, { start: 1000, end: 1500, spk: 'SPK1' }];
    assert.strictEqual(D.assignSpkForRange(withBlank, 500, 1000), '', '显式未标注段返回空');
    assert.strictEqual(D.assignSpkForRange(withBlank, 0, 500), 'SPK0');
    assert.strictEqual(D.assignSpkForRange(withBlank, 1000, 1500), 'SPK1');
  });

  await t('④ setCueSpk/applyCueSpk：重叠段裁剪+插入；清空标注；__new__ 分配新编号；上限报错', async () => {
    const base = D.normalizeSpeakers({ cues: [{ start: 0, end: 1000, spk: 'SPK0' }, { start: 1000, end: 2000, spk: 'SPK1' }] });
    // 覆盖中段：SPK0 被切成 0-400 与 800-1000，中间 400-800 标 SPK1
    const r1 = D.setCueSpk(base, { start: 400, end: 800 }, 'SPK1');
    assert.deepStrictEqual(r1.cues, [
      { start: 0, end: 400, spk: 'SPK0' },
      { start: 400, end: 800, spk: 'SPK1' },
      { start: 800, end: 1000, spk: 'SPK0' },
      { start: 1000, end: 2000, spk: 'SPK1' },
    ]);
    assert.deepStrictEqual(base.cues.length, 2, '不改入参');
    // 清空：写入显式「未标注」段（否则该句会回退到最近段，又显示回原来的说话人）
    const r2 = D.setCueSpk(base, { start: 200, end: 400 }, '');
    assert.deepStrictEqual(r2.cues, [
      { start: 0, end: 200, spk: 'SPK0' },
      { start: 200, end: 400, spk: '' },
      { start: 400, end: 1000, spk: 'SPK0' },
      { start: 1000, end: 2000, spk: 'SPK1' },
    ]);
    assert.strictEqual(D.assignSpkForRange(r2.cues, 200, 400), '', '清空后该句显示未标注（不会被邻居接走）');
    assert.strictEqual(D.assignSpkForRange(r2.cues, 0, 200), 'SPK0');
    // 清空整段覆盖的句：仍要留空标记；整句清除后不出现「最近段」顶替
    const whole = D.setCueSpk(D.normalizeSpeakers({ cues: [{ start: 0, end: 1000, spk: 'SPK0' }, { start: 1000, end: 2000, spk: 'SPK1' }] }), { start: 0, end: 1000 }, '');
    assert.strictEqual(D.assignSpkForRange(whole.cues, 0, 1000), '', '整句清空后保持未标注');
    assert.strictEqual(D.assignSpkForRange(whole.cues, 1000, 2000), 'SPK1');
    // 清空后再标回 SPK0：空标记被覆盖
    const back = D.setCueSpk(r2, { start: 200, end: 400 }, 'SPK0');
    assert.strictEqual(D.assignSpkForRange(back.cues, 200, 400), 'SPK0');
    // __new__：分配未占用最小编号 SPK2
    const r3 = D.applyCueSpk(base, { start: 500, end: 700 }, '__new__');
    assert.strictEqual(r3.ok, true);
    assert.deepStrictEqual(r3.speakers.spks, ['SPK0', 'SPK1', 'SPK2']);
    assert.strictEqual(r3.speakers.names.SPK2, '说话人3');
    assert.ok(r3.speakers.cues.some(c => c.start === 500 && c.end === 700 && c.spk === 'SPK2'));
    // 上限：12 个已满时 __new__ 报错
    const full = { cues: [] };
    for (let i = 0; i < 12; i++) full.cues.push({ start: i * 10, end: i * 10 + 5, spk: 'SPK' + i });
    const r4 = D.applyCueSpk(D.normalizeSpeakers(full), { start: 500, end: 600 }, '__new__');
    assert.strictEqual(r4.ok, false); assert.ok(/上限/.test(r4.reason));
    // 已有 spk 正常
    const r5 = D.applyCueSpk(base, { start: 900, end: 1100 }, 'SPK1');
    assert.strictEqual(r5.ok, true);
    assert.strictEqual(D.assignSpkForRange(r5.speakers.cues, 900, 1100), 'SPK1');
  });

  await t('⑤ renameSpk：改名成功/空回默认/未知 id 无操作/不存在的名字不变', async () => {
    const base = D.normalizeSpeakers({ cues: [{ start: 0, end: 100, spk: 'SPK0' }, { start: 100, end: 200, spk: 'SPK1' }] });
    const r1 = D.renameSpk(base, 'SPK0', ' 旁白\u0001 ');
    assert.strictEqual(r1.names.SPK0, '旁白'); assert.strictEqual(r1.names.SPK1, '说话人2');
    const r2 = D.renameSpk(base, 'SPK1', '   ');
    assert.strictEqual(r2.names.SPK1, '说话人2');
    const r3 = D.renameSpk(base, 'SPK9', 'nobody');
    assert.deepStrictEqual(r3.names, base.names);
    assert.strictEqual(D.renameSpk(base, 'SPK0', 'z'.repeat(50)).names.SPK0.length, 30);
  });

  await t('⑥ 文件：saveSpeakers/loadSpeakers 原子往返；坏文件/v!=1/null；speakersPathFor 派生', async () => {
    const dir = path.join(tmp, 'spk1'); fs.mkdirSync(dir, { recursive: true });
    const f = path.join(dir, 'dialog.speakers.json');
    const sv = D.saveSpeakers(f, { engine: 'funasr-campplus', cues: [{ start: 0, end: 500, spk: 'SPK0' }], names: { SPK0: '主持人' } });
    assert.strictEqual(sv.ok, true); assert.strictEqual(sv.speakers.names.SPK0, '主持人');
    assert.ok(sv.speakers.at > 0);
    const ld = D.loadSpeakers(f);
    assert.strictEqual(ld.names.SPK0, '主持人'); assert.strictEqual(ld.cues.length, 1); assert.strictEqual(ld.engine, 'funasr-campplus');
    assert.deepStrictEqual(fs.readdirSync(dir).filter(x => x.includes('.tmp-')), [], '无残留临时文件');
    fs.writeFileSync(path.join(dir, 'bad.speakers.json'), '{not json');
    assert.strictEqual(D.loadSpeakers(path.join(dir, 'bad.speakers.json')), null);
    fs.writeFileSync(path.join(dir, 'old.speakers.json'), JSON.stringify({ v: 2, cues: [] }));
    assert.strictEqual(D.loadSpeakers(path.join(dir, 'old.speakers.json')), null);
    assert.strictEqual(D.loadSpeakers(path.join(dir, 'nope.speakers.json')), null);
    // 路径派生：媒体文件 / srt 都落到同名 .speakers.json
    assert.strictEqual(D.speakersPathFor(path.join(dir, 'dialog.mp4')), path.join(dir, 'dialog.speakers.json'));
    assert.strictEqual(D.speakersPathFor(path.join(dir, 'dialog.srt')), path.join(dir, 'dialog.speakers.json'));
    assert.strictEqual(D.speakersPathFor(path.join(dir, 'a.b.mkv')), path.join(dir, 'a.b.speakers.json'));
  });

  await t('⑦ probe：注入 runPython — ok / 失败原因 / 30s 缓存命中不重跑 / fresh 绕过 / clearProbeCache', async () => {
    D.clearProbeCache();
    let calls = 0;
    const runOk = async () => { calls++; return { code: 0, stdout: 'ok\n', stderr: '' }; };
    const p1 = await D.probe({ pythonCmd: 'py-x', runPython: runOk });
    assert.deepStrictEqual(p1, { ok: true, reason: '', python: 'py-x' });
    assert.strictEqual(calls, 1);
    const p2 = await D.probe({ pythonCmd: 'py-x', runPython: runOk });
    assert.strictEqual(p2.ok, true); assert.strictEqual(calls, 1, '缓存命中原生不跑 python');
    await D.probe({ pythonCmd: 'py-x', runPython: runOk, fresh: true });
    assert.strictEqual(calls, 2, 'fresh 绕过缓存');
    D.clearProbeCache();
    const runBad = async () => { calls++; return { code: 1, stdout: '', stderr: 'ModuleNotFoundError: No module named funasr\n' }; };
    const p3 = await D.probe({ pythonCmd: 'py-x', runPython: runBad });
    assert.strictEqual(p3.ok, false);
    assert.ok(/funasr/.test(p3.reason), '失败原因提示 funasr：' + p3.reason);
    assert.ok(/ModuleNotFoundError/.test(p3.reason), '带 stderr 尾行：' + p3.reason);
    const p4 = await D.probe({ pythonCmd: 'py-y', runPython: async () => { throw new Error('spawn ENOENT'); } });
    assert.strictEqual(p4.ok, false); assert.ok(/Python 探测失败/.test(p4.reason));
    D.clearProbeCache();
  });

  await t('⑧ runDiarize：注入 runPython — 成功读 turns / KS_ERROR / 非零退出 / 无结果文件 / 空 turns / buildPluginArgs', async () => {
    const dir = path.join(tmp, 'diar'); fs.mkdirSync(dir, { recursive: true });
    const outBase = path.join(dir, 'o1');
    const args = D.buildPluginArgs({ pluginPath: 'C:/p.py', wavPath: 'C:/in.wav', srtPath: 'C:/in.srt', outBase, modelsDir: 'C:/m' });
    assert.deepStrictEqual(args, ['C:/p.py', '--input', 'C:/in.wav', '--output-base', outBase, '--srt', 'C:/in.srt', '--models-dir', 'C:/m']);
    const runWrites = async ({ args: a }) => {
      const ob = a[a.indexOf('--output-base') + 1];
      fs.writeFileSync(ob + '.speakers.json', JSON.stringify({ v: 1, engine: 'funasr-campplus', turns: [[0, 900, 'SPK0'], [900, 1600, 'SPK1']] }));
      return { code: 0, stdout: 'KS_PROGRESS 100\n', stderr: '' };
    };
    const r1 = await D.runDiarize({ pluginPath: 'p.py', wavPath: 'w.wav', outBase, runPython: runWrites });
    assert.strictEqual(r1.ok, true); assert.strictEqual(r1.engine, 'funasr-campplus');
    assert.strictEqual(r1.turns.length, 2); assert.strictEqual(r1.turns[1].spk, 'SPK1');
    const r2 = await D.runDiarize({ pluginPath: 'p.py', wavPath: 'w.wav', outBase, runPython: async () => ({ code: 2, stdout: 'KS_ERROR 未安装 FunASR\n', stderr: '' }) });
    assert.strictEqual(r2.ok, false); assert.ok(/未安装 FunASR/.test(r2.reason));
    const r3 = await D.runDiarize({ pluginPath: 'p.py', wavPath: 'w.wav', outBase, runPython: async () => ({ code: 1, stdout: '', stderr: 'Traceback\nValueError: boom\n' }) });
    assert.strictEqual(r3.ok, false); assert.ok(/ValueError: boom/.test(r3.reason));
    const ob2 = path.join(dir, 'o2');
    const r4 = await D.runDiarize({ pluginPath: 'p.py', wavPath: 'w.wav', outBase: ob2, runPython: async () => ({ code: 0, stdout: '', stderr: '' }) });
    assert.strictEqual(r4.ok, false); assert.ok(/未产出/.test(r4.reason));
    const r5 = await D.runDiarize({ pluginPath: 'p.py', wavPath: 'w.wav', outBase, runPython: async ({ args: a }) => {
      const ob = a[a.indexOf('--output-base') + 1];
      fs.writeFileSync(ob + '.speakers.json', JSON.stringify({ v: 1, turns: [] }));
      return { code: 0, stdout: '', stderr: '' };
    } });
    assert.strictEqual(r5.ok, false); assert.ok(/为空/.test(r5.reason));
  });

  await t('⑨ 插件：findPlugin 用户目录优先回退随包；脚本含协议/模型关键字且 py_compile 通过', async () => {
    const bundled = path.join(ROOT, 'app', 'resources', 'asr_plugins');
    const ud = path.join(tmp, 'uplug'); fs.mkdirSync(ud, { recursive: true });
    assert.strictEqual(D.findPlugin({ userPluginsDir: ud, bundledPluginsDir: bundled }), path.join(bundled, 'asr_plugin_diarize.py'));
    fs.writeFileSync(path.join(ud, 'asr_plugin_diarize.py'), '# override');
    assert.strictEqual(D.findPlugin({ userPluginsDir: ud, bundledPluginsDir: bundled }), path.join(ud, 'asr_plugin_diarize.py'));
    assert.strictEqual(D.findPlugin({ userPluginsDir: ud, bundledPluginsDir: path.join(tmp, 'none') }), path.join(ud, 'asr_plugin_diarize.py'));
    const empty = path.join(tmp, 'empty-pl'); fs.mkdirSync(empty, { recursive: true });
    assert.strictEqual(D.findPlugin({ userPluginsDir: null, bundledPluginsDir: empty }), null);
    const py = src('app/resources/asr_plugins/asr_plugin_diarize.py');
    for (const k of ['KS_PROGRESS', 'KS_ERROR', 'AutoModel', 'paraformer-zh', 'fsmn-vad', 'punc_model="ct-punc"', 'cam++', 'sentence_timestamp=True', 'MODELSCOPE_CACHE', '.speakers.json', '"turns"']) assert.ok(py.toLowerCase().includes(k.toLowerCase()), '插件脚本含 ' + k);
    const pc = spawnSync('python', ['-m', 'py_compile', path.join(bundled, 'asr_plugin_diarize.py')], { windowsHide: true });
    if (!pc.error) assert.strictEqual(pc.status, 0, '插件脚本语法可过 py_compile：' + String(pc.stderr || ''));
  });

  await t('⑩ 词级时间戳产物：validateWordsFile；安装管线装 srt/txt/.words.json；非法 words 不阻断；备份留 3 份；cleanup 清理', async () => {
    const d = path.join(tmp, 'asr-inst'); fs.mkdirSync(d, { recursive: true });
    const tmpBase = path.join(d, 'tmp-1');
    fs.writeFileSync(tmpBase + '.srt', '1\n00:00:00,000 --> 00:00:01,000\n你好\n');
    fs.writeFileSync(tmpBase + '.txt', '你好\n');
    fs.writeFileSync(tmpBase + '.words.json', JSON.stringify({ v: 1, engine: 'faster-whisper', words: [[0, 300, '你'], [300, 600, '好'], [0, 10, ''], [5, 1, 'bad']] }));
    assert.deepStrictEqual(ASR.validateWordsFile(tmpBase + '.words.json'), { ok: true, count: 2 }, '非法词条被跳过，只计合法');
    assert.strictEqual(ASR.validateWordsFile(path.join(d, 'nope.words.json')).ok, false);
    fs.writeFileSync(tmpBase + '.bad.json', JSON.stringify({ v: 2, words: [[0, 1, 'a']] }));
    assert.strictEqual(ASR.validateWordsFile(tmpBase + '.bad.json').ok, false);
    const base = path.join(d, 'media');
    const b1 = ASR.installTranscribeOutputs(tmpBase, base);
    assert.strictEqual(fs.existsSync(base + '.srt'), true);
    assert.strictEqual(fs.existsSync(base + '.words.json'), true);
    assert.strictEqual(b1.installed['words.json'], base + '.words.json');
    assert.strictEqual(b1.installed.srt, base + '.srt');
    assert.strictEqual(fs.existsSync(tmpBase + '.words.json'), false, '安装后临时产物移走');
    // 非法 words（v=2）不阻断：srt/txt 正常安装、旧 words 保持不动
    const oldWords = fs.readFileSync(base + '.words.json', 'utf8');
    const tb2 = path.join(d, 'tmp-2');
    fs.writeFileSync(tb2 + '.srt', '1\n00:00:00,000 --> 00:00:02,000\n新字幕\n');
    fs.writeFileSync(tb2 + '.txt', '新字幕\n');
    fs.writeFileSync(tb2 + '.words.json', JSON.stringify({ v: 99, words: [] }));
    const b2 = ASR.installTranscribeOutputs(tb2, base);
    assert.strictEqual(b2.installed.srt, base + '.srt');
    assert.strictEqual(b2.installed['words.json'], undefined, '非法 words 不安装');
    assert.ok(fs.readFileSync(base + '.srt', 'utf8').includes('新字幕'));
    assert.strictEqual(fs.readFileSync(base + '.words.json', 'utf8'), oldWords, '旧 words 不被坏产物覆盖');
    // 缺 .words.json（其他引擎）也不阻断
    const tb3 = path.join(d, 'tmp-3');
    fs.writeFileSync(tb3 + '.srt', '1\n00:00:00,000 --> 00:00:03,000\n第三版\n'); fs.writeFileSync(tb3 + '.txt', '第三版\n');
    const b3 = ASR.installTranscribeOutputs(tb3, base);
    assert.strictEqual(b3.installed.srt, base + '.srt'); assert.strictEqual(b3.installed['words.json'], undefined);
    // 备份最多 3 份（words/srt 各一套）
    for (let i = 4; i <= 6; i++) {
      const tb = path.join(d, 'tmp-x' + i);
      fs.writeFileSync(tb + '.srt', '1\n00:00:00,000 --> 00:00:0' + (i % 9) + ',000\nv' + i + '\n');
      fs.writeFileSync(tb + '.txt', 'v' + i + '\n');
      fs.writeFileSync(tb + '.words.json', JSON.stringify({ v: 1, words: [[0, 10 + i, 'v' + i]] }));
      await new Promise(r => setTimeout(r, 15));
      ASR.installTranscribeOutputs(tb, base);
    }
    const srts = fs.readdirSync(d).filter(f => f.startsWith('media.srt.bak-'));
    const wds = fs.readdirSync(d).filter(f => f.startsWith('media.words.json.bak-'));
    assert.ok(srts.length <= 3 && srts.length >= 1, 'srt 备份 ≤3：' + srts.length);
    assert.ok(wds.length <= 3 && wds.length >= 1, 'words 备份 ≤3：' + wds.length);
    // cleanupPartialOutputs 清 .words.json
    const tb7 = path.join(d, 'tmp-7');
    fs.writeFileSync(tb7 + '.srt', 'x'); fs.writeFileSync(tb7 + '.words.json', '{}');
    ASR.cleanupPartialOutputs(tb7);
    assert.strictEqual(fs.existsSync(tb7 + '.words.json'), false);
  });

  await t('⑪ 接线契约：settings.diarizeOn 默认关+白名单+备份；main/ipc_subwork/preload/设置页/UI；基线 215；diarize.js 零 electron 零联网', async () => {
    const st = src('app/lib/settings.js');
    assert.ok(/if \(data\.diarizeOn === undefined\) data\.diarizeOn = false; else data\.diarizeOn = !!data\.diarizeOn;/.test(st), 'configure 默认关 + 归一');
    assert.ok(/if \(p\.diarizeOn !== undefined\) p\.diarizeOn = !!p\.diarizeOn;/.test(st), 'set 归一');
    assert.ok(/'ocrOn', 'diarizeOn', 'ui'/.test(st), 'PUBLIC_KEYS 含 diarizeOn');
    assert.ok(src('app/lib/backup.js').includes("'diarizeOn'"), 'backup SETTINGS_KEYS 含 diarizeOn');

    const main = src('app/main.js');
    assert.ok(main.includes("require('./lib/diarize')"), 'main require diarize');
    assert.ok(/ipcMain\.handle\('settings:setDiarize'/.test(main), 'main 注册 settings:setDiarize');
    assert.ok(/ipcMain\.handle\('sub:diarize'/.test(main), 'main 注册 sub:diarize');
    assert.ok(/enqueueDiarize\(mediaPath\)/.test(main), '转写完成后自动排队说话人分离');
    assert.ok(/sub:speakersReady/.test(main), '分离完成推送 sub:speakersReady');
    assert.ok(/extractWavForPlugin/.test(main), '分离前 ffmpeg 提 wav');
    assert.ok(/prevNames/.test(main) && /loadSpeakers\(outFile\)/.test(main), '重新分离保留已有改名（prevNames 沿用旧 names）');
    assert.ok(/diarize\.probe\(\{ pythonCmd: asrEnginesMod\.pythonCommand\(\), fresh: true \}\)/.test(main), '设置开关探测走 fresh');
    assert.ok(/说话人分离只支持音视频文件/.test(main), 'sub:diarize 拒绝非音视频（如纯 srt）');
    assert.ok(/module\.exports\s*=\s*\{[^}]*extractWavForPlugin/.test(src('app/lib/asr.js')), 'asr 导出 extractWavForPlugin');

    const ipcSw = src('app/lib/ipc_subwork.js');
    for (const ch of ['sub:speakersGet', 'sub:speakersRename', 'sub:speakersSetCue']) assert.ok(ipcSw.includes("'" + ch + "'"), 'ipc_subwork 注册 ' + ch);
    assert.ok(/speakers:\s*diarize\.loadSpeakers\(/.test(ipcSw), 'sub:open 附带 speakers');
    assert.ok(/r\.words = r\.mediaPath \? subwork\.loadWords\(/.test(ipcSw), 'sub:open 附带 words（词级时间戳）');
    assert.ok(/说话人编号非法/.test(ipcSw), 'sub:speakersSetCue 只收 SPK<n>/空/__new__');

    const pre = src('app/preload.js');
    for (const k of ['subSpeakersGet', 'subSpeakersRename', 'subSpeakersSetCue', 'subDiarize', 'onSubSpeakersReady', 'settingsSetDiarize']) assert.ok(pre.includes(k + ':'), 'preload 暴露 ' + k);

    const html = src('app/index.html');
    assert.ok(/id="diarizeChk"[^>]*data-testid="setting-diarize"[^>]*onchange="saveDiarize\(this\.checked\)"/.test(html), '设置页说话人分离开关');
    const ui = src('app/ui.js');
    for (const fn of ['saveDiarize', 'swbSpkOf', 'swbRenderSpks', 'swbRenameSpk', 'swbSetCueSpk', 'swbDiarize']) assert.ok(ui.includes('function ' + fn) || ui.includes(fn + ' ='), 'UI 有 ' + fn);
    assert.ok(/_setChk\('diarizeChk', \.\.\.|_setChk\('diarizeChk', [^)]*diarizeOn/.test(ui), '设置页回填 diarizeChk');
    assert.ok(/swbSpkOf\(/.test(ui) && /onSubSpeakersReady\(/.test(ui), 'UI 使用 swbSpkOf 并监听分离完成');
    for (const fn of ['swbSpkRank', 'swbSpkLess', 'swbWordsOfCue', 'swbWordSeek', 'swbWordEdge', 'swbWordClick']) assert.ok(ui.includes('function ' + fn), 'UI 有 ' + fn + '（词级时间 + 统一并列排序）');
    assert.ok(/window\.confirm\('重新分离会覆盖当前的说话人分段/.test(ui), '重新分离前弹确认');
    assert.ok(/class="swb-words"/.test(ui) && /swbWordClick\(/.test(ui), '每句下渲染词块并绑定点击');
    const css = src('app/ui.css');
    assert.ok(/\.swb-words\{/.test(css) && /\.swb-word\{/.test(css), '词块样式存在');

    // 词级时间戳读取：subwork.wordsPathFor / loadWords
    const SW = require('../app/lib/subwork');
    const wdir = path.join(tmp, 'words'); fs.mkdirSync(wdir, { recursive: true });
    const media = path.join(wdir, 'dialog.mp4');
    assert.strictEqual(SW.wordsPathFor(media), path.join(wdir, 'dialog.words.json'));
    assert.strictEqual(SW.loadWords(media), null, '无文件返回 null');
    fs.writeFileSync(SW.wordsPathFor(media), JSON.stringify({ v: 1, engine: 'faster-whisper', words: [[300, 600, '傍晚'], [0, 300, '好的'], [5, 1, 'bad'], [1, 2, ''], [2, 3, 123], 'x'] }));
    const wl = SW.loadWords(media);
    assert.deepStrictEqual(wl, [{ start: 0, end: 300, word: '好的' }, { start: 2, end: 3, word: '123' }, { start: 300, end: 600, word: '傍晚' }], '只保留合法词条并按 start 排序（数字词转字符串）');
    fs.writeFileSync(SW.wordsPathFor(media), JSON.stringify({ v: 2, words: [[0, 1, 'a']] }));
    assert.strictEqual(SW.loadWords(media), null, 'v!=1 不认');
    fs.writeFileSync(SW.wordsPathFor(media), '{bad');
    assert.strictEqual(SW.loadWords(media), null, '坏 JSON 返回 null');
    // diarize.spkRank/spkSort 与 UI 同口径：空串最前、SPK 按数字
    assert.ok(D.spkRank('') < D.spkRank('SPK0'));
    assert.ok(D.spkSort('SPK2', 'SPK10') < 0);
    assert.ok(/function swbSpkRank\(id\)[\s\S]{0,200}function swbSpkLess\(a, b\)/.test(ui), 'UI 侧有同口径排序（swbSpkRank/swbSpkLess）');

    const base = src('_tools/ipc_channels_baseline.txt').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    for (const ch of ['settings:setDiarize', 'sub:diarize', 'sub:speakersGet', 'sub:speakersRename', 'sub:speakersSetCue']) assert.ok(base.includes(ch + "'"), '基线含 ' + ch);
    assert.strictEqual(base.length, 242, '基线总数 210 + 5（说话人分离 5 通道）+ 4（去重 4 通道）+ 1（模型目录）+ 8（阅读器）+ 评论 1 + 手机访问 4 + 同步 3）');

    const dj = src('app/lib/diarize.js');
    assert.ok(!/require\('electron'\)|require\('https?'\)|require\('net'\)|https?:\/\//.test(dj), 'diarize.js 零网络零 electron');
    const fw = src('app/resources/asr_plugins/asr_plugin_faster_whisper.py');
    assert.ok(/word_timestamps=True/.test(fw) && /\.words\.json/.test(fw), 'faster-whisper 插件开启词级时间并写 .words.json');
  });

  console.log('\n' + pass + '/' + (pass + fail) + ' 通过');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})();
