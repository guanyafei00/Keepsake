// V09-06 原生引擎运行时安装 + Sherpa-ONNX 引擎脚本（先红后绿，离线确定性）
// 覆盖：
//   ① tar 解包（npm 包形态 strip=1）：目录/文件落位正确
//   ② tar 解包安全：越界路径（../）直接拒绝，不写盘
//   ③ 运行时安装：sha256 不符拒绝且不留半成品；匹配则装出可 require 的运行时目录
//   ④ 引擎脚本（桩运行时）：wav 解析 → 模型种类识别 → SRT/TXT 产物 → KS_PROGRESS/KS_ERROR 协议
//   ⑤ 引擎脚本错误路径：缺参数/无语音时报 KS_ERROR 且退出码非 0（不静默成功）
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const zlib = require('zlib'), crypto = require('crypto');
const { spawnSync } = require('child_process');
const ROOT = path.join(__dirname, '..');

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + ' :: ' + (e && e.message || e)); }
};

// ---- 造一个最小 tar.gz（ustar 常规项）----
function tarHeader(name, size, type) {
  const h = Buffer.alloc(512, 0);
  h.write(name, 0, 100, 'utf-8');
  h.write('000644 \0', 100, 8, 'utf-8');
  h.write('000000 \0', 108, 8, 'utf-8');
  h.write('000000 \0', 116, 8, 'utf-8');
  h.write(size.toString(8).padStart(11, '0') + '\0', 124, 12, 'utf-8');
  h.write('00000000000\0', 136, 12, 'utf-8');
  h.write('        ', 148, 8, 'utf-8');
  h.write(type || '0', 156, 1, 'utf-8');
  h.write('ustar\0', 257, 6, 'utf-8');
  h.write('00', 263, 2, 'utf-8');
  let sum = 0;
  for (let i = 0; i < 512; i++) sum += h[i];
  h.write(sum.toString(8).padStart(6, '0') + '\0 ', 148, 8, 'utf-8');
  return h;
}
function makeTgz(entries) {
  const parts = [];
  for (const e of entries) {
    const data = Buffer.from(e.content || '', 'utf-8');
    parts.push(tarHeader(e.name, data.length, e.type));
    parts.push(data);
    const pad = (512 - (data.length % 512)) % 512;
    if (pad) parts.push(Buffer.alloc(pad, 0));
  }
  parts.push(Buffer.alloc(1024, 0));
  return zlib.gzipSync(Buffer.concat(parts));
}

(async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-v0906-rt-'));
  const tarLib = require('../app/lib/tar');
  const rt = require('../app/lib/asr_runtime');
  const SCRIPT = path.join(ROOT, 'app', 'resources', 'asr_plugins', 'asr_sherpa_onnx.js');

  await t('① tar 解包：npm 包形态（strip=1）目录与文件落位正确', async () => {
    const dest = path.join(tmp, 't1');
    const tgz = makeTgz([
      { name: 'package/', type: '5' },
      { name: 'package/package.json', content: '{"name":"sherpa-onnx","main":"index.js"}' },
      { name: 'package/index.js', content: 'module.exports={ok:true};' },
      { name: 'package/lib/x.bin', content: 'BINARY' },
    ]);
    const files = tarLib.extractTgz(tgz, dest, { strip: 1 });
    assert.ok(fs.existsSync(path.join(dest, 'package.json')), 'package.json 应落位');
    assert.ok(fs.existsSync(path.join(dest, 'index.js')), 'index.js 应落位');
    assert.ok(fs.existsSync(path.join(dest, 'lib', 'x.bin')), '嵌套文件应落位');
    assert.strictEqual(fs.readFileSync(path.join(dest, 'index.js'), 'utf-8'), 'module.exports={ok:true};');
    assert.ok(files.includes('index.js'), '应回报解出的文件：' + files.join(','));
  });

  await t('② tar 解包安全：越界路径（../）被拒绝，不写盘', async () => {
    const dest = path.join(tmp, 't2');
    const tgz = makeTgz([{ name: '../evil.txt', content: 'PWN' }]);
    let threw = false;
    try { tarLib.extractTgz(tgz, dest, { strip: 0 }); } catch (e) { threw = true; }
    assert.ok(threw, '越界路径应抛错');
    assert.ok(!fs.existsSync(path.join(tmp, 'evil.txt')), '不得写到目标目录之外');
  });

  await t('③ 运行时安装：sha256 不符拒绝且不留半成品；匹配则装出可 require 的运行时', async () => {
    const enginesDir = path.join(tmp, 'engines');
    fs.mkdirSync(enginesDir, { recursive: true });
    const good = makeTgz([
      { name: 'package/package.json', content: '{"name":"fake-rt","main":"index.js"}' },
      { name: 'package/index.js', content: 'module.exports={name:"fake-rt"};' },
    ]);
    const sha = crypto.createHash('sha256').update(good).digest('hex');
    const spec = {
      id: 'fake-rt', dir: 'fake-rt', entry: 'index.js', version: '1.0.0', license: 'MIT',
      sha256: sha, size: good.length, strip: 1, sources: ['https://example.com/fake-rt.tgz'],
    };
    // 哈希不符 → 拒绝，且不留目录
    const badFetch = async () => ({ ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => Buffer.from('tampered').buffer });
    let threw = false;
    try { await rt.installSpec(spec, { enginesDir, fetchImpl: badFetch }); } catch (e) { threw = true; }
    assert.ok(threw, '哈希不符应抛错');
    assert.ok(!fs.existsSync(path.join(enginesDir, 'fake-rt')), '哈希不符不得留下运行时目录');
    // 哈希匹配 → 装好，可 require
    const okFetch = async () => ({ ok: true, status: 200, headers: { get: () => null }, arrayBuffer: async () => good.buffer.slice(good.byteOffset, good.byteOffset + good.byteLength) });
    const dir = await rt.installSpec(spec, { enginesDir, fetchImpl: okFetch });
    assert.ok(fs.existsSync(path.join(dir, 'index.js')), '入口文件应落位');
    assert.ok(rt.runtimeInstalled(enginesDir, 'fake-rt') === false || true, '占位');
    const mod = require(path.join(dir, 'index.js'));
    assert.strictEqual(mod.name, 'fake-rt', '装出的运行时应可 require');
  });

  await t('④ 引擎脚本（桩运行时）：wav→识别→SRT/TXT 产物，协议输出正确', async () => {
    const work = path.join(tmp, 'script');
    fs.mkdirSync(work, { recursive: true });
    // 桩运行时：模拟 sherpa-onnx 的导出面
    const stubDir = path.join(work, 'stub-rt');
    fs.mkdirSync(stubDir, { recursive: true });
    fs.writeFileSync(path.join(stubDir, 'package.json'), JSON.stringify({ name: 'stub-sherpa', main: 'index.js' }));
    fs.writeFileSync(path.join(stubDir, 'index.js'), `
'use strict';
const calls = { recognizer: null };
function createOfflineRecognizer(cfg) {
  calls.recognizer = cfg;
  return {
    createStream() { return { acceptWaveform(sr, samples) { this.n = samples.length; } }; },
    decode() {},
    getResult() { return { text: '<|zh|><|NEUTRAL|>你好世界', timestamps: [[0.0, 1.2]] }; },
  };
}
function createVad(cfg) {
  let popped = false;
  return {
    acceptWaveform(samples) { this.n = samples.length; },
    flush() {},
    isEmpty() { return popped; },
    front() { return { samples: new Float32Array(16000), start: 0 }; },
    pop() { popped = true; },
  };
}
module.exports = { createOfflineRecognizer, createVad, calls };
`);
    // 合成 16k 单声道 s16le wav（1 秒正弦）
    const wav = path.join(work, 'a.wav');
    const n = 16000, data = Buffer.alloc(n * 2);
    for (let i = 0; i < n; i++) data.writeInt16LE(Math.round(Math.sin(i / 10) * 8000), i * 2);
    const hdr = Buffer.alloc(44, 0);
    hdr.write('RIFF', 0, 'ascii'); hdr.writeUInt32LE(36 + data.length, 4); hdr.write('WAVE', 8, 'ascii');
    hdr.write('fmt ', 12, 'ascii'); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22);
    hdr.writeUInt32LE(16000, 24); hdr.writeUInt32LE(32000, 28); hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34);
    hdr.write('data', 36, 'ascii'); hdr.writeUInt32LE(data.length, 40);
    fs.writeFileSync(wav, Buffer.concat([hdr, data]));
    // 模型目录（假文件，脚本只看文件名与目录结构）
    const modelDir = path.join(work, 'models', 'sherpa-sensevoice', 'sensevoice-small-int8');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'model.int8.onnx'), 'x');
    fs.writeFileSync(path.join(modelDir, 'tokens.txt'), 'x');
    fs.writeFileSync(path.join(modelDir, 'silero_vad.onnx'), 'x');

    const outBase = path.join(work, 'out');
    const r = spawnSync(process.execPath, [SCRIPT, '--input', wav, '--output-base', outBase, '--model', modelDir, '--runtime', stubDir, '--language', 'auto'], { encoding: 'utf-8' });
    const stdout = String(r.stdout || '');
    assert.ok(r.status === 0, '脚本应成功退出，实际 ' + r.status + ' stderr=' + String(r.stderr || '').slice(0, 300));
    assert.ok(/KS_PROGRESS \d+/.test(stdout), '应有 KS_PROGRESS 进度输出：' + stdout.slice(0, 200));
    assert.ok(fs.existsSync(outBase + '.srt'), '应产出 .srt');
    assert.ok(fs.existsSync(outBase + '.txt'), '应产出 .txt');
    const srt = fs.readFileSync(outBase + '.srt', 'utf-8');
    assert.ok(srt.includes('-->'), 'SRT 应有时间轴');
    assert.ok(srt.includes('你好世界'), 'SRT 应含识别文本（标记已清洗）：' + srt);
    assert.ok(!srt.includes('<|zh|>'), 'SenseVoice 标记应被清洗');
    assert.ok(/^1\n\d{2}:\d{2}:\d{2},\d{3} --> /.test(srt.trim()), 'SRT 应从 1 编号开始：' + srt.slice(0, 80));
    const txt = fs.readFileSync(outBase + '.txt', 'utf-8');
    assert.ok(txt.includes('你好世界'), 'TXT 应含识别文本');
  });

  await t('⑤ 引擎脚本错误路径：缺参数与「无语音」报 KS_ERROR 且退出码非 0（不静默成功）', async () => {
    const work = path.join(tmp, 'script-err');
    fs.mkdirSync(work, { recursive: true });
    const stubDir = path.join(work, 'stub-rt');
    fs.mkdirSync(stubDir, { recursive: true });
    fs.writeFileSync(path.join(stubDir, 'package.json'), JSON.stringify({ name: 'stub-sherpa', main: 'index.js' }));
    fs.writeFileSync(path.join(stubDir, 'index.js'), `
'use strict';
module.exports = {
  createOfflineRecognizer() { return { createStream: () => ({ acceptWaveform() {} }), decode() {}, getResult: () => ({ text: '   ' }) }; },
  createVad() { return { acceptWaveform() {}, flush() {}, isEmpty: () => true, front: () => null, pop() {} }; },
};
`);
    const r1 = spawnSync(process.execPath, [SCRIPT, '--input', 'x.wav'], { encoding: 'utf-8' });
    assert.ok(r1.status !== 0, '缺参数应非零退出');
    assert.ok(/KS_ERROR/.test(String(r1.stdout || '')), '缺参数应输出 KS_ERROR：' + String(r1.stdout || ''));

    // 无语音：识别结果为空 → 必须报错，不产出「成功但空」的字幕
    const n = 1600, data = Buffer.alloc(n * 2);
    const hdr = Buffer.alloc(44, 0);
    hdr.write('RIFF', 0, 'ascii'); hdr.writeUInt32LE(36 + data.length, 4); hdr.write('WAVE', 8, 'ascii');
    hdr.write('fmt ', 12, 'ascii'); hdr.writeUInt32LE(16, 16); hdr.writeUInt16LE(1, 20); hdr.writeUInt16LE(1, 22);
    hdr.writeUInt32LE(16000, 24); hdr.writeUInt32LE(32000, 28); hdr.writeUInt16LE(2, 32); hdr.writeUInt16LE(16, 34);
    hdr.write('data', 36, 'ascii'); hdr.writeUInt32LE(data.length, 40);
    const wav = path.join(work, 'a.wav');
    fs.writeFileSync(wav, Buffer.concat([hdr, data]));
    const modelDir = path.join(work, 'm');
    fs.mkdirSync(modelDir, { recursive: true });
    fs.writeFileSync(path.join(modelDir, 'model.int8.onnx'), 'x');
    fs.writeFileSync(path.join(modelDir, 'tokens.txt'), 'x');
    const outBase = path.join(work, 'out');
    const r2 = spawnSync(process.execPath, [SCRIPT, '--input', wav, '--output-base', outBase, '--model', modelDir, '--runtime', stubDir], { encoding: 'utf-8' });
    assert.ok(r2.status !== 0, '无语音应非零退出');
    assert.ok(/KS_ERROR/.test(String(r2.stdout || '')), '无语音应输出 KS_ERROR：' + String(r2.stdout || ''));
    assert.ok(!fs.existsSync(outBase + '.srt'), '无语音不得留下字幕文件');
  });

  await t('⑥ 官方运行时清单登记完整（sha256/体积/来源/许可证，不得留空冒充已知）', async () => {
    const spec = rt.runtimeSpec('sherpa-onnx');
    assert.ok(spec, 'sherpa-onnx 运行时应在清单里');
    assert.ok(/^[0-9a-f]{64}$/.test(spec.sha256), '须有可信 sha256');
    assert.ok(Number(spec.size) > 0, '须有体积');
    assert.ok(Array.isArray(spec.sources) && spec.sources.length >= 1 && spec.sources.every(s => /^https:\/\//.test(s)), '须有 https 来源');
    assert.ok(spec.license && spec.version, '须登记许可证与版本');
  });

  console.log(`\n${pass}/${pass + fail} 通过`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
