// V08-01 ASR 适配器框架（先红后绿）：多引擎注册/GPU 探测/CPU 回退/模型目录/python 插件协议/切换持久化
// 离线确定性：不碰真网络；python 探测用注入 runPython；端到端转写用真实 python 跑 stub 插件脚本。
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + ' :: ' + (e && e.message || e)); }
};

(async () => {
  const E = require('../app/lib/asr_engines');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-asr-eng-'));

  // ① 引擎注册表
  await t('① 引擎注册表：三引擎，内置 whisper-cpp 默认，python 引擎带模块/pip 提示/模型目录', async () => {
    assert.ok(Array.isArray(E.ENGINES) && E.ENGINES.length === 3);
    assert.deepStrictEqual(E.ENGINES.map(e => e.id), ['whisper-cpp', 'faster-whisper', 'sensevoice']);
    assert.strictEqual(E.DEFAULT_ENGINE, 'whisper-cpp');
    assert.strictEqual(E.isEngineId('faster-whisper'), true);
    assert.strictEqual(E.isEngineId('sensevoice'), true);
    assert.strictEqual(E.isEngineId('nope'), false);
    assert.strictEqual(E.isEngineId(''), false);
    assert.strictEqual(E.isEngineId(undefined), false);
    for (const e of E.ENGINES) assert.ok(e.label && e.desc && e.kind && e.device, e.id + ' 描述齐备');
    const w = E.engineById('whisper-cpp'); assert.strictEqual(w.kind, 'bundled'); assert.strictEqual(w.device.cuda, false);
    const fw = E.engineById('faster-whisper');
    assert.strictEqual(fw.kind, 'python'); assert.strictEqual(fw.module, 'faster_whisper');
    assert.ok(fw.pipHint.includes('pip install faster-whisper'));
    assert.ok(fw.models.length >= 2 && fw.models.every(m => m.id && m.label && m.sizeMB > 0));
    assert.ok(fw.device.cuda && fw.device.cpu);
    const sv = E.engineById('sensevoice');
    assert.strictEqual(sv.kind, 'python'); assert.strictEqual(sv.module, 'funasr');
    assert.ok(sv.pipHint.includes('pip install'));
    assert.ok(sv.models.length >= 1 && sv.device.cuda);
    assert.strictEqual(E.engineById('nope'), null);
  });

  // ② GPU 探测
  await t('② detectGpu：nvidia-smi 输出解析→cuda；无输出→none；Apple Silicon→metal；darwin x64→none', async () => {
    let called = null;
    const g1 = E.detectGpu({ platform: 'win32', arch: 'x64', runCmd: (cmd, args) => { called = { cmd, args }; return 'NVIDIA GeForce RTX 3060 Laptop GPU, 6144\n'; } });
    assert.deepStrictEqual(g1, { backend: 'cuda', name: 'NVIDIA GeForce RTX 3060 Laptop GPU', vramMB: 6144 });
    assert.strictEqual(called.cmd, 'nvidia-smi');
    const g2 = E.detectGpu({ platform: 'linux', arch: 'x64', runCmd: () => null });
    assert.deepStrictEqual(g2, { backend: 'none', name: '', vramMB: 0 });
    const g3 = E.detectGpu({ platform: 'darwin', arch: 'arm64', runCmd: () => null, totalmemMB: 24576 });
    assert.strictEqual(g3.backend, 'metal'); assert.ok(/Apple/.test(g3.name)); assert.strictEqual(g3.vramMB, 24576);
    const g4 = E.detectGpu({ platform: 'darwin', arch: 'x64', runCmd: () => null });
    assert.strictEqual(g4.backend, 'none');
    const g5 = E.detectGpu({ platform: 'win32', arch: 'x64', runCmd: () => 'NVIDIA A100, 81920\nNVIDIA A100, 81920\n' });
    assert.strictEqual(g5.backend, 'cuda'); assert.strictEqual(g5.name, 'NVIDIA A100'); assert.strictEqual(g5.vramMB, 81920);
    const g6 = E.detectGpu({ platform: 'win32', arch: 'x64', runCmd: () => 'garbage-not-csv' });
    assert.strictEqual(g6.backend, 'none');
  });

  // ③ resolveDevice
  await t('③ resolveDevice：支持的后端启用；显式 GPU 不可用回退 CPU 并说明；whisper-cpp 恒 CPU', async () => {
    const cuda = { backend: 'cuda', name: 'RTX', vramMB: 6144 };
    assert.deepStrictEqual(E.resolveDevice('faster-whisper', cuda, 'auto'), { device: 'cuda', fallback: false, reason: '' });
    const r1 = E.resolveDevice('faster-whisper', { backend: 'none', name: '', vramMB: 0 }, 'gpu');
    assert.strictEqual(r1.device, 'cpu'); assert.strictEqual(r1.fallback, true); assert.ok(/回退|CPU/.test(r1.reason));
    const r2 = E.resolveDevice('whisper-cpp', cuda, 'auto');
    assert.strictEqual(r2.device, 'cpu'); assert.strictEqual(r2.fallback, false); assert.ok(/CPU/.test(r2.reason));
    const r3 = E.resolveDevice('faster-whisper', cuda, 'cpu');
    assert.strictEqual(r3.device, 'cpu'); assert.strictEqual(r3.fallback, false);
    const r4 = E.resolveDevice('sensevoice', cuda, 'auto'); assert.strictEqual(r4.device, 'cuda');
    const r5 = E.resolveDevice('no-such', cuda, 'auto');
    assert.strictEqual(r5.device, 'cpu'); assert.strictEqual(r5.fallback, true);
    const r6 = E.resolveDevice('faster-whisper', { backend: 'metal', name: 'Apple', vramMB: 16384 }, 'auto');
    assert.strictEqual(r6.device, 'cpu'); assert.strictEqual(r6.fallback, false); assert.ok(/不支持/.test(r6.reason));   // metal 不在该引擎能力内
  });

  // ④ buildPythonRun
  await t('④ buildPythonRun 参数拼装：input/output-base/model/language/device/models-dir；非 python 引擎返回 null', async () => {
    const run = E.buildPythonRun({ engineId: 'faster-whisper', python: 'python', pluginPath: 'C:/p.py', inputPath: 'C:/a.wav', outBase: 'C:/tmp/x', model: 'small', language: 'zh', device: 'cpu', modelsDir: 'C:/m' });
    assert.strictEqual(run.cmd, 'python');
    assert.deepStrictEqual(run.args, ['C:/p.py', '--input', 'C:/a.wav', '--output-base', 'C:/tmp/x', '--model', 'small', '--language', 'zh', '--device', 'cpu', '--models-dir', 'C:/m']);
    const r2 = E.buildPythonRun({ engineId: 'faster-whisper', python: 'python', pluginPath: 'p.py', inputPath: 'i.wav', outBase: 'o', model: '', language: '', device: '', modelsDir: '' });
    assert.ok(r2.args.includes('auto')); assert.ok(r2.args.includes('cpu'));
    assert.strictEqual(E.buildPythonRun({ engineId: 'whisper-cpp', python: 'python', pluginPath: 'p.py', inputPath: 'i', outBase: 'o' }), null);
    assert.strictEqual(E.buildPythonRun({ engineId: 'nope', python: 'python', pluginPath: 'p.py', inputPath: 'i', outBase: 'o' }), null);
  });

  // ⑤ parsePluginLine
  await t('⑤ parsePluginLine：KS_PROGRESS 0-100 / 越界与非数字忽略 / KS_ERROR 透出消息', async () => {
    assert.deepStrictEqual(E.parsePluginLine('KS_PROGRESS 42'), { type: 'progress', pct: 42 });
    assert.deepStrictEqual(E.parsePluginLine('KS_PROGRESS 100'), { type: 'progress', pct: 100 });
    assert.deepStrictEqual(E.parsePluginLine('KS_PROGRESS 0'), { type: 'progress', pct: 0 });
    assert.strictEqual(E.parsePluginLine('KS_PROGRESS 150'), null);
    assert.strictEqual(E.parsePluginLine('KS_PROGRESS abc'), null);
    assert.deepStrictEqual(E.parsePluginLine('KS_ERROR 模型下载失败: timeout'), { type: 'error', message: '模型下载失败: timeout' });
    assert.strictEqual(E.parsePluginLine('some log line'), null);
    assert.strictEqual(E.parsePluginLine(''), null);
    assert.strictEqual(E.parsePluginLine(null), null);
  });

  // ⑥ 插件脚本存在 & python 语法可编译 + findPlugin 优先级
  await t('⑥ 插件脚本随包存在且 python 语法可编译（faster_whisper / sensevoice）；findPlugin 用户目录优先回退随包', async () => {
    const dir = path.join(ROOT, 'app', 'resources', 'asr_plugins');
    for (const f of ['asr_plugin_faster_whisper.py', 'asr_plugin_sensevoice.py']) {
      const p = path.join(dir, f);
      assert.ok(fs.existsSync(p), '存在 ' + f);
      assert.ok(fs.readFileSync(p, 'utf8').includes('KS_PROGRESS'), f + ' 实现进度协议');
      const r = spawnSync('python', ['-m', 'py_compile', p], { encoding: 'utf8' });
      assert.strictEqual(r.status, 0, f + ' py_compile 失败: ' + (r.stderr || ''));
    }
    const updir = path.join(tmp, 'plugins');
    fs.mkdirSync(updir, { recursive: true });
    fs.writeFileSync(path.join(updir, 'asr_plugin_faster_whisper.py'), '# stub');
    assert.strictEqual(E.findPlugin('asr_plugin_faster_whisper.py', { userPluginsDir: updir, bundledPluginsDir: dir }), path.join(updir, 'asr_plugin_faster_whisper.py'));
    assert.strictEqual(E.findPlugin('asr_plugin_sensevoice.py', { userPluginsDir: updir, bundledPluginsDir: dir }), path.join(dir, 'asr_plugin_sensevoice.py'));
    assert.strictEqual(E.findPlugin('nope.py', { userPluginsDir: updir, bundledPluginsDir: dir }), null);
  });

  // ⑦ pythonProbe
  await t('⑦ pythonProbe：缺 Python / 缺依赖（给 pip 安装提示）/ 依赖齐全 → ready', async () => {
    const noPy = E.pythonProbe('faster-whisper', { pythonCmd: 'python', runPython: () => null });
    assert.strictEqual(noPy.ready, false); assert.ok(/Python/i.test(noPy.reason));
    const noMod = E.pythonProbe('faster-whisper', { pythonCmd: 'python', runPython: (cmd, args) => ({ ok: !String((args || []).join(' ')).includes('import'), stdout: '', stderr: 'ModuleNotFoundError: No module named faster_whisper' }) });
    assert.strictEqual(noMod.ready, false); assert.ok(noMod.reason.includes('pip install faster-whisper'));
    const calls = [];
    const ok = E.pythonProbe('sensevoice', { pythonCmd: 'python', runPython: (cmd, args) => { calls.push(cmd + ' ' + args.join(' ')); return { ok: true, stdout: '', stderr: '' }; } });
    assert.strictEqual(ok.ready, true); assert.strictEqual(ok.reason, '');
    assert.ok(calls.some(c => c.includes('import funasr')));
    assert.strictEqual(E.pythonProbe('whisper-cpp', {}).ready, false);
    assert.strictEqual(E.pythonProbe('nope', {}).ready, false);
  });

  // ⑧ 组装 stub 插件环境 + asr.configure
  const updir = path.join(tmp, 'plugins');
  const modelsDir = path.join(tmp, 'models');
  const enginesDir = path.join(tmp, 'engines');
  fs.mkdirSync(updir, { recursive: true });
  fs.mkdirSync(path.join(enginesDir, 'whisper'), { recursive: true });
  fs.writeFileSync(path.join(enginesDir, 'whisper', process.platform === 'win32' ? 'whisper-cli.exe' : 'whisper-cli'), 'stub');
  const STUB = `import os, sys
args = sys.argv[1:]
def opt(name, dflt=''):
    return args[args.index(name) + 1] if name in args else dflt
base = opt('--output-base')
mode = opt('--mode')
if mode == 'fail':
    sys.stdout.write('KS_ERROR 插件转写炸了\\n'); sys.stdout.flush()
    sys.exit(3)
open(base + '.srt', 'w', encoding='utf-8').write('1\\n00:00:00,000 --> 00:00:02,000\\nstub 字幕 ' + opt('--model') + ' ' + opt('--device') + '\\n')
open(base + '.txt', 'w', encoding='utf-8').write('stub 字幕\\n')
for i in (10, 55, 100):
    sys.stdout.write('KS_PROGRESS %d\\n' % i); sys.stdout.flush()
`;
  const pluginFile = path.join(updir, 'asr_plugin_faster_whisper.py');
  fs.writeFileSync(pluginFile, STUB);

  const asr = require('../app/lib/asr');
  let persisted = [];
  let pyOk = true;
  const wavCalls = [];
  asr.configure({
    binDir: path.join(tmp, 'bin'), enginesDir, modelsDir: modelsDir,
    onPersist: patch => persisted.push(patch),
    pythonCmd: 'python', userPluginsDir: updir,
    runPython: (cmd, args) => (pyOk || (Array.isArray(args) && args[0] === '--version')) ? { ok: true, stdout: '', stderr: '' } : { ok: false, stdout: '', stderr: 'ModuleNotFoundError: No module named faster_whisper' },
    makeWav: (mediaPath, wav) => { wavCalls.push(wav); fs.writeFileSync(wav, 'RIFF0000WAVEfmt '); },
  });

  // ⑧ enginesStatus：三引擎状态、激活引擎、GPU 信息、设备回退说明
  await t('⑧ enginesStatus：三引擎（内置就绪 / python 就绪）+ active 默认 whisper-cpp + 设备字段齐备', async () => {
    const st = asr.enginesStatus();
    assert.strictEqual(st.active, 'whisper-cpp');
    assert.strictEqual(st.engines.length, 3);
    const w = st.engines.find(e => e.id === 'whisper-cpp');
    assert.strictEqual(w.ready, true); assert.strictEqual(w.device, 'cpu'); assert.ok(w.models.length >= 5);
    const fw = st.engines.find(e => e.id === 'faster-whisper');
    assert.strictEqual(fw.ready, true); assert.ok(fw.models.length >= 2); assert.ok(['cpu', 'cuda'].includes(fw.device));
    const sv = st.engines.find(e => e.id === 'sensevoice');
    assert.strictEqual(sv.ready, true);
    assert.ok(st.gpu && typeof st.gpu.backend === 'string');
  });

  // ⑨ 引擎切换 + 持久化 + 不可用拒绝
  await t('⑨ setActiveEngine：可用→切换并持久化 asrEngine；不可用→拒绝且保持原引擎；未知→拒绝', async () => {
    persisted = [];
    const r1 = asr.setActiveEngine('faster-whisper');
    assert.deepStrictEqual(r1, { ok: true, engine: 'faster-whisper' });
    assert.strictEqual(asr.getActiveEngine(), 'faster-whisper');
    assert.ok(persisted.some(p => p && p.asrEngine === 'faster-whisper'));
    const rbad = asr.setActiveEngine('nope');
    assert.strictEqual(rbad.ok, false); assert.ok(rbad.reason);
    pyOk = false;
    persisted = [];
    try {
      const r2 = asr.setActiveEngine('sensevoice');
      assert.strictEqual(r2.ok, false); assert.ok(/pip install/.test(r2.reason || ''), '拒绝原因给出 pip 安装提示');
      assert.strictEqual(asr.getActiveEngine(), 'faster-whisper', '切换失败不改当前引擎');
      assert.strictEqual(persisted.length, 0, '切换失败不写设置');
    } finally { pyOk = true; }
  });

  // ⑩ 端到端：激活 python 引擎后 transcribe 走插件协议
  await t('⑩ 插件引擎转写端到端：stub 插件→进度/产物安装/备份旧字幕/返回 engine+device', async () => {
    const media = path.join(tmp, 'clip.mp4');
    fs.writeFileSync(media, 'fake-media');
    fs.writeFileSync(path.join(tmp, 'clip.srt'), '1\n00:00:00,000 --> 00:00:01,000\n旧字幕\n');   // 旧字幕应被备份
    const prog = [];
    const phases = [];
    const r = await asr.transcribe(media, { modelId: 'small', language: 'zh', onProgress: p => prog.push(p), onPhase: p => phases.push(p) });
    assert.strictEqual(r.engine, 'faster-whisper');
    assert.strictEqual(r.model, 'small');
    assert.ok(r.srt && fs.readFileSync(r.srt, 'utf8').includes('-->'));
    assert.ok(/stub 字幕 small cpu/.test(fs.readFileSync(r.srt, 'utf8')), '模型/设备参数透传给插件: ' + fs.readFileSync(r.srt, 'utf8'));
    assert.ok(r.txt && fs.existsSync(r.txt));
    assert.ok(prog.includes(55) && prog[prog.length - 1] === 100, '进度来自插件协议: ' + JSON.stringify(prog));
    assert.ok(phases.includes('ffmpeg') && phases.includes('whisper'));
    const baks = fs.readdirSync(tmp).filter(f => f.startsWith('clip.srt.bak-'));
    assert.strictEqual(baks.length, 1, '覆盖前备份旧字幕');
    assert.ok(wavCalls.length === 1 && !fs.existsSync(wavCalls[0]), '临时 wav 用后清理');
  });

  // ⑪ 插件失败：透出 KS_ERROR，不覆盖旧字幕、不留临时产物
  await t('⑪ 插件失败：错误消息透出（KS_ERROR）+ 旧字幕原样不动 + 临时产物清理', async () => {
    const bad = path.join(tmp, 'bad.mp4');
    fs.writeFileSync(bad, 'fake-media');
    const oldSrt = '1\n00:00:00,000 --> 00:00:03,000\n旧字幕不许动\n';
    fs.writeFileSync(path.join(tmp, 'bad.srt'), oldSrt);
    fs.writeFileSync(pluginFile, STUB.replace("mode = opt('--mode')", "mode = 'fail'"));
    try {
      await assert.rejects(() => asr.transcribe(bad, { modelId: 'small' }), e => /插件转写炸了/.test(e.message) && /faster-whisper/.test(e.message));
      assert.strictEqual(fs.readFileSync(path.join(tmp, 'bad.srt'), 'utf8'), oldSrt, '旧字幕不许覆盖');
      const leftovers = fs.readdirSync(path.join(tmp, 'models')).filter(f => f.startsWith('tmp-asr-'));
      assert.strictEqual(leftovers.length, 0, '临时产物清理干净: ' + JSON.stringify(leftovers));
      assert.strictEqual(fs.readdirSync(path.join(tmp, 'models')).filter(f => /^tmp-\d/.test(f)).length, 0, '临时 wav 清理干净');
    } finally {
      fs.writeFileSync(pluginFile, STUB);
    }
  });

  // ⑫ settings 归一化 + UI 契约
  await t('⑫ settings.asrEngine 归一化（非法不落盘）+ UI 契约（#asrEngineList 容器 / switchAsrEngine onclick 带引号）', async () => {
    const settings = require('../app/lib/settings');
    const sf = path.join(tmp, 'settings.json');
    settings.configure({ file: sf, defaultOutDir: path.join(tmp, 'dl') });
    settings.set({ asrEngine: 'bogus-engine' });
    assert.notStrictEqual(settings.get().asrEngine, 'bogus-engine', '非法引擎名不落盘');
    settings.set({ asrEngine: 'faster-whisper' });
    assert.strictEqual(settings.get().asrEngine, 'faster-whisper');
    const html = fs.readFileSync(path.join(ROOT, 'app', 'index.html'), 'utf8');
    const ui = fs.readFileSync(path.join(ROOT, 'app', 'ui.js'), 'utf8');
    assert.ok(html.includes('id="asrEngineList"'), 'index.html 引擎卡片容器');
    assert.ok(/async function switchAsrEngine\(/.test(ui), 'ui.js 定义 switchAsrEngine');
    assert.ok(/onclick="switchAsrEngine\('\$\{escAttr\(e\.id\)\}'\)"/.test(ui), 'switchAsrEngine onclick 单引号包裹 escAttr');
    const pre = fs.readFileSync(path.join(ROOT, 'app', 'preload.js'), 'utf8');
    assert.ok(pre.includes("asrEngines: () => ipcRenderer.invoke('asr:engines')"));
    assert.ok(pre.includes("asrSetEngine: (id) => ipcRenderer.invoke('asr:setEngine', { id })"));
  });

  console.log(`\n${pass}/${pass + fail} 通过`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
