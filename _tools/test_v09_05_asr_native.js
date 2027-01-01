// V09-05 ASR 引擎框架泛化（先红后绿）：原生（native）引擎类型 + 按引擎分模型清单
// 背景：V09-05 只做框架泛化，不引入任何真实二进制/真实模型——用一个「假原生引擎」
// （假运行时文件 + 假引擎脚本）把 native 路径从注册、探测、命令拼装一路跑到出字幕。
// 离线确定性：不碰真网络；不依赖 ffmpeg（注入 makeWav）；不依赖真 sherpa 运行时。
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const ROOT = path.join(__dirname, '..');

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + ' :: ' + (e && e.message || e)); }
};

// 假原生引擎描述（仅测试用；生产环境不存在此引擎）
const FAKE_NATIVE = {
  id: 'test-native',
  label: '测试原生引擎（假）',
  kind: 'native',
  runtime: { id: 'fake-rt', rel: ['fake-rt', 'fake-rt-cli'], bin: 'fake-rt-cli' },
  plugin: 'fake_native_cli.js',
  pipHint: '',
  desc: 'V09-05 测试用原生引擎（假运行时 + 假脚本）',
  device: { cpu: true, cuda: false, metal: false },
  models: [{ id: 'fake-model', label: 'Fake 模型 · 约 10MB', sizeMB: 10, rec: true }],
};

// 假引擎脚本：吃 --input/--output-base/--model 等参数，写 srt/txt 并报进度
// （协议与 python 插件完全一致：KS_PROGRESS / KS_ERROR）
const FAKE_CLI = `#!/usr/bin/env node
'use strict';
const fs = require('fs');
function arg(n) { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : ''; }
const outBase = arg('--output-base');
const model = arg('--model');
const input = arg('--input');
if (!outBase) { console.log('KS_ERROR 缺少 --output-base'); process.exit(2); }
if (!model || !fs.existsSync(model)) { console.log('KS_ERROR 模型不存在: ' + model); process.exit(3); }
if (!input || !fs.existsSync(input)) { console.log('KS_ERROR 输入不存在: ' + input); process.exit(4); }
console.log('KS_PROGRESS 30');
console.log('KS_PROGRESS 100');
fs.writeFileSync(outBase + '.srt', '1\\n00:00:00,000 --> 00:00:01,000\\n测试字幕\\n');
fs.writeFileSync(outBase + '.txt', '测试字幕\\n');
`;

(async () => {
  const E = require('../app/lib/asr_engines');
  const asr = require('../app/lib/asr');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-v0905-'));
  const enginesDir = path.join(tmp, 'engines');
  const pluginsDir = path.join(tmp, 'plugins');
  const modelsDir = path.join(tmp, 'models');
  fs.mkdirSync(path.join(enginesDir, 'fake-rt'), { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(path.join(modelsDir, 'test-native'), { recursive: true });
  fs.writeFileSync(path.join(enginesDir, 'fake-rt', 'fake-rt-cli'), 'fake runtime');
  fs.writeFileSync(path.join(pluginsDir, 'fake_native_cli.js'), FAKE_CLI);
  fs.writeFileSync(path.join(modelsDir, 'test-native', 'fake-model'), 'fake model bytes');
  const mediaPath = path.join(tmp, 'talk.mp4');
  fs.writeFileSync(mediaPath, 'fake media');

  // ① 注册表默认形态：三个原有内置引擎不变（V09-06 又上架了两个原生引擎，但内置三个必须原样在前）
  await t('① 原有三个内置引擎不变且在前；kind 白名单含 native', async () => {
    const ids = E.ENGINES.map(e => e.id);
    assert.deepStrictEqual(ids.slice(0, 3), ['whisper-cpp', 'faster-whisper', 'sensevoice'],
      '原有三个内置引擎应原样保留（V09-06 新增的原生引擎只能追加在其后）');
    assert.ok(Array.isArray(E.KINDS) && E.KINDS.includes('native'), 'KINDS 白名单必须含 native');
    assert.ok(E.KINDS.includes('bundled') && E.KINDS.includes('python'));
  });

  // ② 注册原生引擎
  await t('② registerEngine：注入 kind:native 成功并可查；unregisterEngine 可移除', async () => {
    const r = E.registerEngine(FAKE_NATIVE);
    assert.ok(r && r.ok, '注册应成功：' + JSON.stringify(r));
    assert.strictEqual(E.isEngineId('test-native'), true);
    assert.strictEqual(E.engineById('test-native').kind, 'native');
    assert.ok(E.unregisterEngine('test-native'), '应可移除');
    assert.strictEqual(E.isEngineId('test-native'), false);
    assert.strictEqual(E.unregisterEngine('whisper-cpp'), false, '内置引擎不允许移除');
  });

  // ③ 注册校验：非法 kind / 非法 id / 缺字段一律拒绝且不污染注册表
  await t('③ registerEngine 校验：非法 kind/id/缺 runtime 一律拒绝且注册表不受污染', async () => {
    const before = E.ENGINES.length;
    assert.strictEqual(E.registerEngine(Object.assign({}, FAKE_NATIVE, { id: 'bad-kind', kind: 'weird' })).ok, false);
    assert.strictEqual(E.registerEngine(Object.assign({}, FAKE_NATIVE, { id: 'Bad Id!' })).ok, false);
    assert.strictEqual(E.registerEngine(Object.assign({}, FAKE_NATIVE, { id: 'no-rt', runtime: null })).ok, false);
    assert.strictEqual(E.registerEngine(Object.assign({}, FAKE_NATIVE, { id: 'no-desc', desc: '' })).ok, false);
    assert.strictEqual(E.ENGINES.length, before, '被拒注册不得改变注册表');
    // 已存在同 id 时不得覆盖（内置引擎与已注册引擎都不许被悄悄改写）
    assert.strictEqual(E.registerEngine(FAKE_NATIVE).ok, true, '首次注册应成功');
    assert.strictEqual(E.registerEngine(Object.assign({}, FAKE_NATIVE, { label: '偷改的名字' })).ok, false, '同 id 不得覆盖已有引擎');
    assert.strictEqual(E.engineById('test-native').label, FAKE_NATIVE.label, '被拒覆盖后描述不得被改');
    E.unregisterEngine('test-native');
    assert.strictEqual(E.ENGINES.length, before, '移除后注册表复原');
  });

  // ④ buildRun 对 python 引擎与 buildPythonRun 完全一致（零回归）
  await t('④ buildRun 对 python 引擎与 buildPythonRun 同形（cmd/args 一致，kind=python）', async () => {
    const o = { engineId: 'faster-whisper', python: 'python', pluginPath: 'C:/p.py', inputPath: 'C:/a.wav', outBase: 'C:/tmp/x', model: 'small', language: 'zh', device: 'cpu', modelsDir: 'C:/m' };
    const legacy = E.buildPythonRun(o);
    const run = E.buildRun(o);
    assert.ok(run, 'buildRun 应返回命令');
    assert.strictEqual(run.kind, 'python');
    assert.strictEqual(run.cmd, legacy.cmd);
    assert.deepStrictEqual(run.args, legacy.args, 'python 参数拼装不得变');
    assert.strictEqual(E.buildRun({ engineId: 'whisper-cpp' }), null, '内置引擎不是插件引擎');
    assert.strictEqual(E.buildRun({ engineId: 'nope' }), null);
  });

  // ⑤ buildRun 对原生引擎：脚本首参 + 六项参数齐全 + --model 传路径语义
  await t('⑤ buildRun 对 native 引擎：脚本为首参、参数齐全、--model 传模型路径', async () => {
    E.registerEngine(FAKE_NATIVE);
    const run = E.buildRun({
      engineId: 'test-native', nodeBin: 'NODEBIN', scriptPath: 'C:/scripts/fake_native_cli.js',
      inputPath: 'C:/a.wav', outBase: 'C:/tmp/x', modelPath: 'C:/models/test-native/fake-model',
      language: 'zh', device: 'cpu', modelsDir: 'C:/models/test-native',
    });
    assert.ok(run, 'native 应能构造命令');
    assert.strictEqual(run.kind, 'native');
    assert.strictEqual(run.cmd, 'NODEBIN', 'native 用解释器跑引擎脚本');
    assert.strictEqual(run.args[0], 'C:/scripts/fake_native_cli.js', '脚本作为首参');
    for (const flag of ['--input', '--output-base', '--model', '--language', '--device', '--models-dir']) {
      assert.ok(run.args.includes(flag), '缺参数 ' + flag);
    }
    const mi = run.args.indexOf('--model');
    assert.strictEqual(run.args[mi + 1], 'C:/models/test-native/fake-model', 'native 的 --model 必须是模型文件路径');
    assert.ok(run.env && run.env.ELECTRON_RUN_AS_NODE === '1', '需带 ELECTRON_RUN_AS_NODE（Electron 自带 node，无需系统装 Node）');
    E.unregisterEngine('test-native');
  });

  // ⑥ nativeProbe：运行时缺失 / 脚本缺失 / 齐备
  await t('⑥ nativeProbe：运行时缺失与脚本缺失各给可行动原因，齐备则就绪', async () => {
    E.registerEngine(FAKE_NATIVE);
    const missingRt = E.nativeProbe('test-native', {
      resolveRuntime: () => '',
      exists: () => false,
      findScript: () => 'C:/s/fake_native_cli.js',
    });
    assert.strictEqual(missingRt.ready, false);
    assert.ok(/运行时/.test(missingRt.reason || ''), '运行时缺失原因需说清：' + missingRt.reason);
    const missingScript = E.nativeProbe('test-native', {
      resolveRuntime: () => 'C:/rt/fake-rt-cli',
      exists: () => true,
      findScript: () => null,
    });
    assert.strictEqual(missingScript.ready, false);
    assert.ok(/脚本/.test(missingScript.reason || ''), '脚本缺失原因需说清：' + missingScript.reason);
    const ok = E.nativeProbe('test-native', {
      resolveRuntime: () => 'C:/rt/fake-rt-cli',
      exists: () => true,
      findScript: () => 'C:/s/fake_native_cli.js',
    });
    assert.strictEqual(ok.ready, true, '齐备应就绪：' + ok.reason);
    assert.strictEqual(E.nativeProbe('whisper-cpp', {}).ready, false, '非 native 引擎不该走 native 探测');
    E.unregisterEngine('test-native');
  });

  // ⑦ asr.probeEngine 对原生引擎走 native 分支（真实文件判定）
  await t('⑦ asr.probeEngine：原生引擎按运行时文件+脚本真实判定就绪', async () => {
    E.registerEngine(FAKE_NATIVE);
    asr.configure({ binDir: tmp, modelsDir, enginesDir, bundledPluginsDir: pluginsDir, userPluginsDir: null, makeWav: () => {}, onPersist: () => {} });
    const pr = asr.probeEngine('test-native');
    assert.strictEqual(pr.ready, true, '应判定就绪：' + pr.reason);
    assert.ok(pr.script, '就绪结果应带回脚本路径');
    // 运行时被删 → 未就绪，且原因可行动
    fs.unlinkSync(path.join(enginesDir, 'fake-rt', 'fake-rt-cli'));
    const pr2 = asr.probeEngine('test-native');
    assert.strictEqual(pr2.ready, false);
    assert.ok(/运行时/.test(pr2.reason || ''), '应说明运行时缺失：' + pr2.reason);
    fs.writeFileSync(path.join(enginesDir, 'fake-rt', 'fake-rt-cli'), 'fake runtime');
    E.unregisterEngine('test-native');
  });

  // ⑧ 模型清单按引擎分组
  await t('⑧ modelsByEngine：按引擎分组；内置引擎带下载态，其他引擎带自己的清单', async () => {
    const byEng = asr.modelsByEngine();
    assert.ok(byEng && typeof byEng === 'object', '应返回按引擎分组的对象');
    assert.ok(byEng['whisper-cpp'], '内置引擎应有清单');
    assert.ok(byEng['whisper-cpp'].every(m => 'downloaded' in m), '内置引擎模型带下载态');
    E.registerEngine(FAKE_NATIVE);
    const byEng2 = asr.modelsByEngine();
    assert.ok(byEng2['test-native'], '新引擎应有清单');
    assert.strictEqual(byEng2['test-native'][0].id, 'fake-model');
    assert.strictEqual(byEng2['test-native'][0].rec, true);
    E.unregisterEngine('test-native');
  });

  // ⑨ enginesStatus：原生引擎出现在总览里，带 kind/模型清单/就绪态
  await t('⑨ enginesStatus：原生引擎出现在总览，带 kind、模型清单与就绪态', async () => {
    E.registerEngine(FAKE_NATIVE);
    asr.configure({ binDir: tmp, modelsDir, enginesDir, bundledPluginsDir: pluginsDir, makeWav: () => {}, onPersist: () => {} });
    const st = asr.enginesStatus({ fresh: true });
    const item = (st.engines || []).find(e => e.id === 'test-native');
    assert.ok(item, '总览里应有原生引擎');
    assert.strictEqual(item.kind, 'native');
    assert.ok(Array.isArray(item.models) && item.models.length === 1, '原生引擎应带模型清单');
    assert.strictEqual(item.ready, true);
    E.unregisterEngine('test-native');
  });

  // ⑩ 原生引擎端到端：真跑一次并产出字幕（走真实生产链路：ffmpeg 替代为注入 wav）
  await t('⑩ 原生引擎端到端：真跑引擎脚本产出字幕（KS_PROGRESS 协议复用）', async () => {
    E.registerEngine(FAKE_NATIVE);
    asr.configure({
      binDir: tmp, modelsDir, enginesDir, bundledPluginsDir: pluginsDir,
      makeWav: (m, wav) => { fs.writeFileSync(wav, 'RIFF fake wav'); },
      onPersist: () => {},
    });
    const r = await asr.transcribe(mediaPath, { engine: 'test-native', language: 'zh' });
    assert.ok(r && r.srt, '应产出字幕：' + JSON.stringify(r));
    const base = mediaPath.replace(/\.[^.]+$/, '');
    assert.ok(fs.existsSync(base + '.srt'), '字幕文件应落盘');
    assert.ok(fs.readFileSync(base + '.srt', 'utf8').includes('测试字幕'), '字幕内容应为引擎脚本产出');
    assert.strictEqual(r.engine, 'test-native');
    E.unregisterEngine('test-native');
  });

  // ⑪ 回归：内置引擎与 python 插件引擎行为不变
  await t('⑪ 回归：内置引擎仍为默认；python 引擎探测与模型清单不变', async () => {
    assert.strictEqual(E.DEFAULT_ENGINE, 'whisper-cpp');
    const legacy = E.buildPythonRun({ engineId: 'sensevoice', python: 'python', pluginPath: 'p.py', inputPath: 'i', outBase: 'o', model: 'sensevoice-small', language: 'auto', device: 'cpu', modelsDir: 'm' });
    assert.deepStrictEqual(legacy.args, ['p.py', '--input', 'i', '--output-base', 'o', '--model', 'sensevoice-small', '--language', 'auto', '--device', 'cpu', '--models-dir', 'm']);
    const sv = E.engineById('sensevoice');
    assert.strictEqual(sv.kind, 'python');
    assert.strictEqual(sv.models.length, 1);
    const fw = E.engineById('faster-whisper');
    assert.ok(fw.models.length >= 2 && fw.models.every(m => m.id && m.label && m.sizeMB > 0));
  });

  console.log(`\n${pass}/${pass + fail} 通过`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
