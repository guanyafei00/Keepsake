// V09-06 转写引擎上架 + 引擎级模型二级选框（先红后绿）
// 背景：V09-05 只做了 native 框架泛化，两个新引擎（Sherpa-ONNX / SenseVoice+Silero VAD）
// 并没有真的上架；而且模型选择是「全局单选」，只对 whisper-cpp 的 ggml 模型生效——
// 其他引擎的模型清单只存在于代码常量里，UI 上没有任何控件能选，转写时永远用写死的推荐模型。
// 本轮交付：
//   ① 两个新引擎真正上架（注册表可见 + 随包引擎脚本 + 模型清单）
//   ② 引擎级模型二级选框（状态 + 持久化 + 按引擎下载 + 转写真实生效）
// 离线确定性：不碰真网络；不依赖 ffmpeg（注入 makeWav）；模型下载用注入 fetch。
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const ROOT = path.join(__dirname, '..');

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + ' :: ' + (e && e.message || e)); }
};

(async () => {
  const E = require('../app/lib/asr_engines');
  const asr = require('../app/lib/asr');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-v0906-'));
  const enginesDir = path.join(tmp, 'engines');
  const pluginsDir = path.join(tmp, 'plugins');
  const modelsDir = path.join(tmp, 'models');
  fs.mkdirSync(enginesDir, { recursive: true });
  fs.mkdirSync(pluginsDir, { recursive: true });
  fs.mkdirSync(modelsDir, { recursive: true });

  const persisted = [];
  asr.configure({
    binDir: enginesDir, enginesDir, modelsDir,
    onPersist: patch => { persisted.push(patch); },
    userPluginsDir: pluginsDir,
    bundledPluginsDir: pluginsDir,
  });

  // ── ① 注册表含两个新引擎条目 ─────────────────────────────────────────
  await t('① 注册表含两个新引擎：sherpa-onnx 与 sherpa-sensevoice（kind=native，声明 runtime+plugin+模型清单）', async () => {
    const ids = E.ENGINES.map(e => e.id);
    assert.ok(ids.includes('sherpa-onnx'), '应有 sherpa-onnx 引擎，实际：' + ids.join(','));
    assert.ok(ids.includes('sherpa-sensevoice'), '应有 sherpa-sensevoice 引擎，实际：' + ids.join(','));
    for (const id of ['sherpa-onnx', 'sherpa-sensevoice']) {
      const e = E.engineById(id);
      assert.strictEqual(e.kind, 'native', id + ' 应为 native 类型');
      assert.ok(e.runtime && Array.isArray(e.runtime.rel) && e.runtime.rel.length, id + ' 应声明 runtime.rel');
      assert.ok(e.plugin, id + ' 应声明引擎脚本 plugin');
      assert.ok(e.label && e.desc, id + ' 应有 label 与 desc');
      assert.ok(Array.isArray(e.models) && e.models.length >= 1, id + ' 应有模型清单');
      assert.ok(e.models.every(m => m.id && m.label), id + ' 模型清单每项须有 id/label');
    }
    // 两个引擎的模型清单必须不同（一个是通用多模型，一个是 SenseVoice+Silero 组合）
    const a = E.engineById('sherpa-onnx').models.map(m => m.id);
    const b = E.engineById('sherpa-sensevoice').models.map(m => m.id);
    assert.notDeepStrictEqual(a, b, '两个引擎的模型清单不应相同');
  });

  // ── ② 模型清单可下载性：每个模型必须带下载信息 ───────────────────────
  await t('② 新引擎模型清单带可下载信息（files[] 每项含 sources + sha256 + size），不是只读的死文字', async () => {
    for (const id of ['sherpa-onnx', 'sherpa-sensevoice']) {
      for (const m of E.engineById(id).models) {
        assert.ok(Array.isArray(m.files) && m.files.length >= 1, id + '/' + m.id + ' 应有 files 文件清单');
        for (const f of m.files) {
          assert.ok(f.name, id + '/' + m.id + ' 文件项须有 name');
          assert.ok(Array.isArray(f.sources) && f.sources.length >= 1, id + '/' + m.id + '/' + f.name + ' 应有 sources 下载源');
          assert.ok(f.sources.every(s => /^https:\/\//.test(s)), id + '/' + m.id + '/' + f.name + ' 下载源须为 https');
          assert.ok(/^[0-9a-f]{64}$/.test(String(f.sha256 || '')), id + '/' + m.id + '/' + f.name + ' 应有 sha256（供应链 fail-closed）');
          assert.ok(Number(f.size) > 0, id + '/' + m.id + '/' + f.name + ' 应有字节数');
        }
        assert.ok(Number(m.sizeMB) > 0, id + '/' + m.id + ' 应有体积');
      }
    }
  });

  // ── ③ 引擎级模型二级选框：按引擎分组带当前选中 ──────────────────────
  await t('③ engineModelsView：按引擎分组，每个引擎带 models 清单与当前选中模型 selectedModelId', async () => {
    const by = asr.engineModelsView();
    assert.ok(by['sherpa-onnx'], '应有 sherpa-onnx 分组');
    assert.ok(by['sherpa-sensevoice'], '应有 sherpa-sensevoice 分组');
    for (const id of ['sherpa-onnx', 'sherpa-sensevoice']) {
      const g = by[id];
      assert.ok(Array.isArray(g.models) && g.models.length >= 1, id + ' 分组应带 models');
      assert.ok(g.models.every(m => m.id), id + ' 分组模型须有 id');
      assert.ok('selectedModelId' in g, id + ' 分组应带 selectedModelId（二级选框当前值）');
      assert.strictEqual(g.selectedModelId, asr.engineSelectedModel(id), id + ' selectedModelId 应与状态一致');
    }
    // 内置引擎分组不应受影响（旧口径 modelsByEngine 仍返回数组）
    const legacy = asr.modelsByEngine();
    assert.ok(Array.isArray(legacy['whisper-cpp']) && legacy['whisper-cpp'].every(m => 'downloaded' in m),
      '内置引擎分组仍应是数组且带下载态');
    assert.ok(by['whisper-cpp'].models.length >= 1, '内置引擎分组仍应有模型清单');
  });

  // ── ④ 选择模型并持久化 ───────────────────────────────────────────────
  await t('④ engineSelectedModel / setEngineModel：可按引擎选模型并持久化到 asrEngineModels', async () => {
    const before = persisted.length;
    const models = E.engineById('sherpa-onnx').models;
    const target = models.find(m => !m.rec) || models[0];
    const r = asr.setEngineModel('sherpa-onnx', target.id);
    assert.ok(r && r.ok, '设置应成功：' + JSON.stringify(r));
    assert.strictEqual(asr.engineSelectedModel('sherpa-onnx'), target.id, '选中模型应生效');
    const p = persisted.slice(before).find(x => x && x.asrEngineModels);
    assert.ok(p, '应持久化 asrEngineModels');
    assert.strictEqual(p.asrEngineModels['sherpa-onnx'], target.id, '持久化内容应为所选模型');

    // 非法模型必须拒绝且不改状态
    const r2 = asr.setEngineModel('sherpa-onnx', 'no-such-model');
    assert.ok(!r2 || r2.ok === false, '未知模型应拒绝');
    assert.strictEqual(asr.engineSelectedModel('sherpa-onnx'), target.id, '拒绝后状态不应改变');
    // 未知引擎应拒绝
    const r3 = asr.setEngineModel('no-such-engine', target.id);
    assert.ok(!r3 || r3.ok === false, '未知引擎应拒绝');
  });

  // ── ⑤ 未选模型时的默认口径 ───────────────────────────────────────────
  await t('⑤ 未显式选择时回落该引擎推荐模型；内置引擎回落既有默认模型口径不变', async () => {
    const eng = E.engineById('sherpa-sensevoice');
    const rec = eng.models.find(m => m.rec) || eng.models[0];
    // 清掉该引擎的显式选择
    asr.setEngineModel('sherpa-sensevoice', '');
    assert.strictEqual(asr.engineSelectedModel('sherpa-sensevoice'), rec.id, '未选时应回落推荐模型');
    // 内置引擎口径不变：仍走既有 anyModel()/activeModel
    assert.ok(asr.MODELS.some(m => m.id === 'small'), '内置模型表不变');
  });

  // ── ⑥ 按引擎下载模型 ─────────────────────────────────────────────────
  await t('⑥ downloadEngineModel：按引擎下载模型到 modelsDir/<engineId>/，逐文件校验 sha256，失败不落盘', async () => {
    const crypto = require('crypto');
    // 构造一个单文件模型（便于注入内容）
    const eng = E.engineById('sherpa-sensevoice');
    const m = eng.models[0];
    const good = Buffer.from('fake-sherpa-model-bytes');
    const realSha = crypto.createHash('sha256').update(good).digest('hex');
    const origFiles = m.files;
    m.files = [{ name: 'model.onnx', sources: ['https://example.com/model.onnx'], sha256: realSha, size: good.length }];

    const fakeFetch = async () => ({
      ok: true, status: 200,
      headers: { get: h => (String(h).toLowerCase() === 'content-length' ? String(good.length) : null) },
      arrayBuffer: async () => good.buffer.slice(good.byteOffset, good.byteOffset + good.byteLength),
    });
    try {
      const p = await asr.downloadEngineModel('sherpa-sensevoice', m.id, { fetchImpl: fakeFetch, timeoutMs: 5000 });
      assert.ok(p && fs.existsSync(p), '模型应落盘：' + JSON.stringify(p));
      const dest = path.join(modelsDir, 'sherpa-sensevoice', m.id, 'model.onnx');
      assert.ok(fs.existsSync(dest), '应落盘到 modelsDir/<engineId>/<modelId>/ 下');
      assert.strictEqual(fs.readFileSync(dest, 'utf8'), good.toString('utf8'), '落盘内容应与源一致');
      assert.ok(asr.engineModelDownloaded('sherpa-sensevoice', m.id), '应报告已下载');
    } finally { m.files = origFiles; }

    // 哈希不符必须失败且不留下半成品
    const bad = Buffer.from('tampered');
    const badFetch = async () => ({
      ok: true, status: 200,
      headers: { get: h => (String(h).toLowerCase() === 'content-length' ? String(bad.length) : null) },
      arrayBuffer: async () => bad.buffer.slice(bad.byteOffset, bad.byteOffset + bad.byteLength),
    });
    const dest2 = path.join(modelsDir, 'sherpa-sensevoice', 'bad-model', 'model.onnx');
    let threw = false;
    try { await asr.downloadEngineModel('sherpa-sensevoice', m.id, { fetchImpl: badFetch, timeoutMs: 5000 }); }
    catch (e) { threw = true; }
    assert.ok(threw, '哈希不符应抛错');
    assert.ok(!fs.existsSync(dest2), '哈希不符不得留下已落盘文件');
  });

  // ── ⑦ 未知引擎/未知模型下载必须拒绝 ─────────────────────────────────
  await t('⑦ downloadEngineModel：未知引擎/未知模型一律拒绝（不发起任何请求）', async () => {
    let called = 0;
    const spy = async () => { called++; throw new Error('不应被调用'); };
    let e1 = null, e2 = null;
    try { await asr.downloadEngineModel('no-such-engine', 'x', { fetchImpl: spy }); } catch (e) { e1 = e; }
    try { await asr.downloadEngineModel('sherpa-onnx', 'no-such-model', { fetchImpl: spy }); } catch (e) { e2 = e; }
    assert.ok(e1, '未知引擎应抛错');
    assert.ok(e2, '未知模型应抛错');
    assert.strictEqual(called, 0, '不应发出任何下载请求');
  });

  // ── ⑧ 转写真实使用「当前引擎选中的模型」 ────────────────────────────
  await t('⑧ 转写用当前引擎选中的模型（不是写死的推荐模型）', async () => {
    // 假引擎脚本：把收到的 --model 写进产物，便于断言引擎拿到的确实是所选模型
    const CLI = `#!/usr/bin/env node
'use strict';
const fs = require('fs');
function arg(n) { const i = process.argv.indexOf(n); return i >= 0 ? process.argv[i + 1] : ''; }
const outBase = arg('--output-base');
const model = arg('--model');
if (!outBase) { console.log('KS_ERROR 缺少 --output-base'); process.exit(2); }
if (!model || !fs.existsSync(model)) { console.log('KS_ERROR 模型不存在: ' + model); process.exit(3); }
console.log('KS_PROGRESS 50');
fs.writeFileSync(outBase + '.srt', '1\\n00:00:00,000 --> 00:00:01,000\\n' + model + '\\n');
fs.writeFileSync(outBase + '.txt', model + '\\n');
`;
    fs.writeFileSync(path.join(pluginsDir, 'fake_native_cli.js'), CLI);
    // 假运行时（native 引擎的就绪条件：引擎目录里有运行时文件）
    fs.mkdirSync(path.join(enginesDir, 'fake-rt'), { recursive: true });
    fs.writeFileSync(path.join(enginesDir, 'fake-rt', 'fake-rt-cli'), 'fake runtime');
    const mdir = path.join(modelsDir, 'test-native');
    fs.mkdirSync(mdir, { recursive: true });
    fs.writeFileSync(path.join(mdir, 'mA'), 'A');
    fs.writeFileSync(path.join(mdir, 'mB'), 'B');

    const reg = E.registerEngine({
      id: 'test-native', label: '测试原生引擎（假）', kind: 'native',
      runtime: { id: 'fake-rt', rel: ['fake-rt', 'fake-rt-cli'] },
      plugin: 'fake_native_cli.js', pipHint: '', desc: 'V09-06 测试用',
      device: { cpu: true, cuda: false, metal: false },
      models: [
        { id: 'mA', label: '模型 A', sizeMB: 1, rec: true, files: [{ name: 'mA', sources: ['https://example.com/a'], sha256: 'a'.repeat(64), size: 1 }] },
        { id: 'mB', label: '模型 B', sizeMB: 1, rec: false, files: [{ name: 'mB', sources: ['https://example.com/b'], sha256: 'b'.repeat(64), size: 1 }] },
      ],
    });
    assert.ok(reg.ok, '注册应成功');

    const mediaPath = path.join(tmp, 'sel.mp4');
    fs.writeFileSync(mediaPath, 'fake media');
    // 用既有测试缝注入 wav 提取（生产走 ffmpeg），不给生产代码加测试后门
    asr.configure({
      binDir: enginesDir, enginesDir, modelsDir,
      onPersist: patch => { persisted.push(patch); },
      userPluginsDir: pluginsDir, bundledPluginsDir: pluginsDir,
      makeWav: (m, wav) => { fs.writeFileSync(wav, 'RIFF fake wav'); },
    });

    // 选非推荐模型 mB，转写应拿到 mB
    asr.setEngineModel('test-native', 'mB');
    const r = await asr.transcribe(mediaPath, { engine: 'test-native', language: 'zh' });
    assert.ok(r && r.srt, '应产出字幕：' + JSON.stringify(r));
    const srtTxt = fs.readFileSync(mediaPath.replace(/\.[^.]+$/, '') + '.srt', 'utf8');
    assert.ok(srtTxt.includes('mB'), '引擎应收到所选模型 mB，实际：' + srtTxt);
    assert.ok(!srtTxt.includes('mA'), '不应使用写死的推荐模型 mA');

    E.unregisterEngine('test-native');
  });

  // ── ⑨ 新引擎就绪态给可行动原因 ──────────────────────────────────────
  await t('⑨ 新引擎未就绪时给可行动原因（不是空/未定义），且 enginesStatus 能列出', async () => {
    const st = asr.enginesStatus();
    assert.ok(st.engines.length >= 5, '总览应至少 5 个引擎，实际：' + st.engines.length);
    for (const id of ['sherpa-onnx', 'sherpa-sensevoice']) {
      const e = st.engines.find(x => x.id === id);
      assert.ok(e, '总览应含 ' + id);
      assert.strictEqual(e.kind, 'native');
      assert.ok(typeof e.reason === 'string' && e.reason.length > 0, id + ' 未就绪须给可行动原因');
      assert.ok(Array.isArray(e.models) && e.models.length >= 1, id + ' 总览应带模型清单');
    }
  });

  // ── ⑩ IPC 基线不变 ──────────────────────────────────────────────────
  await t('⑩ IPC 基线不变：仍为 242 条（V10-03 +1 settings:setPluginsBuiltinOnly）', async () => {
    const bl = fs.readFileSync(path.join(ROOT, '_tools', 'ipc_channels_baseline.txt'), 'utf8')
      .split('\n').map(s => s.trim()).filter(Boolean);
    assert.strictEqual(bl.length, 242, 'IPC 基线应仍为 242，实际：' + bl.length);
  });

  console.log(`\n${pass}/${pass + fail} 通过`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
