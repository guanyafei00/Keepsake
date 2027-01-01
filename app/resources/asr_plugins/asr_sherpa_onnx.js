#!/usr/bin/env node
'use strict';
// Sherpa-ONNX 原生转写引擎脚本（V09-06）
//
// 定位：让「无需 Python/PyTorch」的原生引擎真正可用。运行时是 npm 官方包 sherpa-onnx
// （纯 WASM 实现，跨平台无 ABI 风险），模型是用户自行下载的一组文件
// （model/decoder/tokens/vad），落在 modelsDir/<engineId>/<modelId>/ 下。
//
// 与 python 插件同一套协议（asr.js 复用同一条校验/原子安装管线）：
//   stdout: KS_PROGRESS <0-100>            进度
//           KS_ERROR <原因>                失败原因（主进程据此报错，不猜）
//   成功: 写 <output-base>.srt 与 <output-base>.txt
//
// 参数：
//   --input <wav>          16kHz 单声道 s16le wav（由主进程用 ffmpeg 提取）
//   --output-base <base>   产物基名（主进程先写临时区，成功才安装到媒体同目录）
//   --model <dir|file>     模型目录（含 model/decoder/tokens/vad 等文件）
//   --runtime <dir>        sherpa-onnx 运行时目录（引擎目录下的 node_modules 形态）
//   --language <lang>      语言（auto / zh / en …；auto 由模型自行判定）
//   --device <cpu|gpu>     设备（sherpa WASM 版只走 CPU）
//   --models-dir <dir>     模型根目录（备用信息）

const fs = require('fs');
const path = require('path');

function argOf(name) {
  const i = process.argv.indexOf(name);
  return i >= 0 ? String(process.argv[i + 1] || '') : '';
}
function progress(pct) {
  try { process.stdout.write('KS_PROGRESS ' + Math.max(0, Math.min(100, Math.round(pct))) + '\n'); } catch (e) {}
}
function fail(msg) {
  try { process.stdout.write('KS_ERROR ' + String(msg).slice(0, 300) + '\n'); } catch (e) {}
  process.exit(2);
}

// ---- wav 读取：仅支持 16bit PCM（ffmpeg 提取口径 pcm_s16le）----
function readWav(file) {
  const buf = fs.readFileSync(file);
  if (buf.length < 44 || buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    throw new Error('不是合法的 wav 文件');
  }
  let pos = 12, fmt = null, dataOff = -1, dataLen = 0;
  while (pos + 8 <= buf.length) {
    const id = buf.toString('ascii', pos, pos + 4);
    const size = buf.readUInt32LE(pos + 4);
    const body = pos + 8;
    if (id === 'fmt ') {
      fmt = {
        format: buf.readUInt16LE(body),
        channels: buf.readUInt16LE(body + 2),
        sampleRate: buf.readUInt32LE(body + 4),
        bits: buf.readUInt16LE(body + 14),
      };
    } else if (id === 'data') {
      dataOff = body; dataLen = Math.min(size, buf.length - body);
    }
    pos = body + size + (size % 2);
  }
  if (!fmt) throw new Error('wav 缺少 fmt 段');
  if (fmt.format !== 1 || fmt.bits !== 16) throw new Error('仅支持 16bit PCM wav（当前 ' + fmt.bits + 'bit/' + fmt.format + '）');
  if (dataOff < 0 || dataLen <= 0) throw new Error('wav 没有音频数据');
  const frames = Math.floor(dataLen / 2 / fmt.channels);
  const out = new Float32Array(frames);
  for (let i = 0; i < frames; i++) {
    // 多声道取首声道（主进程已下混为单声道，这里只是兜底）
    let v = 0;
    for (let c = 0; c < fmt.channels; c++) v += buf.readInt16LE(dataOff + (i * fmt.channels + c) * 2);
    out[i] = (v / fmt.channels) / 32768;
  }
  return { samples: out, sampleRate: fmt.sampleRate };
}

// ---- 模型识别：按目录里的文件判断模型种类 ----
// whisper  = encoder + decoder；senseVoice = model + tokens（配合 Silero VAD）；
// paraformer = model + tokens。模型 id 优先，其次看是否带 silero_vad.onnx。
function detectModel(dir, modelId) {
  let names = [];
  try { names = fs.readdirSync(dir); } catch (e) { throw new Error('模型目录不可读：' + dir); }
  const enc = names.find(n => /encoder.*\.onnx$/i.test(n));
  const dec = names.find(n => /decoder.*\.onnx$/i.test(n));
  const mdl = names.find(n => /^model.*\.onnx$/i.test(n));
  const tok = names.find(n => /tokens.*\.txt$/i.test(n)) || names.find(n => /\.txt$/i.test(n));
  const vad = names.find(n => /silero_vad.*\.onnx$/i.test(n));
  const id = String(modelId || '').toLowerCase();
  if (enc && dec) {
    return { type: 'whisper', encoder: path.join(dir, enc), decoder: path.join(dir, dec), tokens: tok ? path.join(dir, tok) : '', vad: null };
  }
  if (mdl) {
    const isSense = /sense/.test(id) || !!vad;
    return { type: isSense ? 'senseVoice' : 'paraformer', model: path.join(dir, mdl), tokens: tok ? path.join(dir, tok) : '', vad: vad ? path.join(dir, vad) : null };
  }
  throw new Error('模型目录里没有可识别的模型文件（' + names.slice(0, 6).join(', ') + '）');
}

// ---- 文本清洗：去掉 SenseVoice 的 <|zh|> <|NEUTRAL|> 等标记 ----
function cleanText(s) {
  let t = String(s == null ? '' : s);
  t = t.replace(/<\|[^|]*\|>/g, '');
  t = t.replace(/[ \t]+/g, ' ').trim();
  return t;
}

// ---- 时间戳单位判定：sherpa 不同模型返回的时间单位不一致（秒 / 毫秒），
// 用「最长不超过该段时长」来判定，避免把 2.5 秒当成 2.5 毫秒 ----
function tsToMs(ts, durSec) {
  const v = Number(ts);
  if (!isFinite(v)) return null;
  if (v <= durSec + 1) return Math.max(0, Math.round(v * 1000));
  if (v <= durSec * 1000 + 1000) return Math.max(0, Math.round(v));
  return null;
}
function srtTime(ms) {
  const v = Math.max(0, Math.round(ms));
  const h = Math.floor(v / 3600000), m = Math.floor(v / 60000) % 60, s = Math.floor(v / 1000) % 60, x = v % 1000;
  const p = (n, w) => String(n).padStart(w, '0');
  return p(h, 2) + ':' + p(m, 2) + ':' + p(s, 2) + ',' + p(x, 3);
}

function main() {
  const input = argOf('--input');
  const outBase = argOf('--output-base');
  const modelArg = argOf('--model');
  const runtime = argOf('--runtime');
  const language = argOf('--language') || 'auto';
  if (!input) fail('缺少 --input');
  if (!outBase) fail('缺少 --output-base');
  if (!modelArg) fail('缺少 --model');
  if (!runtime) fail('缺少 --runtime（运行时未安装）');

  let sherpa;
  try { sherpa = require(runtime); }
  catch (e) { fail('运行时加载失败：' + (e && e.message || e)); }

  const modelDir = fs.existsSync(modelArg) && fs.statSync(modelArg).isDirectory() ? modelArg : path.dirname(modelArg);
  const modelId = path.basename(modelArg);
  let m;
  try { m = detectModel(modelDir, modelId); }
  catch (e) { fail(e && e.message ? e.message : String(e)); }

  let wav;
  try { wav = readWav(input); }
  catch (e) { fail('音频读取失败：' + (e && e.message || e)); }
  if (!wav.samples.length) fail('音频为空');
  if (wav.sampleRate !== 16000) fail('音频采样率应为 16000（当前 ' + wav.sampleRate + '）');

  // 识别器配置：modelConfig 里的模型种类 + 公共字段（tokens/provider/numThreads）
  // WASM 版 sherpa-onnx 不支持多线程（运行时会自行降为 1 并打印告警），直接给 1 少一条噪音日志
  const modelConfig = { provider: 'cpu', numThreads: 1, debug: false };
  if (m.tokens) modelConfig.tokens = m.tokens;
  if (m.type === 'whisper') {
    modelConfig.whisper = { encoder: m.encoder, decoder: m.decoder };
    if (language && language !== 'auto') modelConfig.whisper.language = language;
    modelConfig.whisper.task = 'transcribe';
  } else if (m.type === 'senseVoice') {
    modelConfig.senseVoice = { model: m.model };
    if (language && language !== 'auto') modelConfig.senseVoice.language = language;
  } else {
    modelConfig.paraformer = { model: m.model };
  }

  let recognizer;
  try { recognizer = sherpa.createOfflineRecognizer({ featConfig: { sampleRate: 16000, featureDim: 80 }, modelConfig }); }
  catch (e) { fail('识别器创建失败：' + (e && e.message || e)); }

  // 语音段：带 Silero VAD 时先切出有效语音段；否则整段音频一次识别
  let segments = [];
  if (m.vad) {
    try {
      const vad = sherpa.createVad({
        sileroVad: { model: m.vad, threshold: 0.5, minSilenceDuration: 0.5, minSpeechDuration: 0.25, maxSpeechDuration: 20 },
        bufferSizeInSeconds: 30,
      });
      // 分块喂 VAD：一次性把整段音频塞进去会超出 VAD 内部环形缓冲容量
      // （>bufferSizeInSeconds 时运行时会报 Overflow 并丢数据，实测 33 秒音频即触发，
      //  识别结果几乎全丢）——按 1 秒为一块喂，等价于流式用法。
      const CHUNK = 16000;
      for (let off = 0; off < wav.samples.length; off += CHUNK) {
        vad.acceptWaveform(wav.samples.subarray(off, Math.min(off + CHUNK, wav.samples.length)));
        // 上限保护：运行时异常（isEmpty 恒假）时不能无限循环吃内存
        let guard = 0;
        while (!vad.isEmpty() && guard++ < 2000) {
          const seg = vad.front();
          vad.pop();
          if (seg && seg.samples && seg.samples.length) segments.push({ samples: seg.samples, start: seg.start / 16000 });
        }
      }
      try { vad.flush(); } catch (e) {}
      let guard2 = 0;
      while (!vad.isEmpty() && guard2++ < 2000) {
        const seg = vad.front();
        vad.pop();
        if (seg && seg.samples && seg.samples.length) segments.push({ samples: seg.samples, start: seg.start / 16000 });
      }
    } catch (e) { fail('VAD 失败：' + (e && e.message || e)); }
  }
  if (!segments.length) segments = [{ samples: wav.samples, start: 0 }];

  const total = segments.length;
  const entries = [];
  let allText = [];
  for (let i = 0; i < total; i++) {
    const seg = segments[i];
    progress(5 + Math.round((i / total) * 90));
    const durSec = seg.samples.length / 16000;
    let res;
    try {
      const stream = recognizer.createStream();
      stream.acceptWaveform(16000, seg.samples);
      recognizer.decode(stream);
      res = recognizer.getResult(stream);
    } catch (e) { fail('识别失败：' + (e && e.message || e)); }
    const text = cleanText(res && res.text);
    if (!text) continue;
    allText.push(text);
    // 时间戳：优先用引擎给的 token/段级时间戳，退化用语音段自身时长
    const ts = Array.isArray(res && res.timestamps) ? res.timestamps : null;
    let startMs = seg.start * 1000;
    let endMs = (seg.start + durSec) * 1000;
    if (ts && ts.length) {
      const flat = ts.map(t => (Array.isArray(t) ? t[0] : t));
      const first = tsToMs(flat[0], durSec);
      const last = tsToMs(flat[flat.length - 1], durSec);
      if (first !== null && last !== null) {
        startMs = seg.start * 1000 + first;
        endMs = seg.start * 1000 + Math.max(last, first + 200);
      }
    }
    if (endMs <= startMs) endMs = startMs + 800;
    entries.push({ startMs, endMs, text });
  }
  progress(100);

  if (!entries.length) fail('未识别出语音内容（音频无语音或模型不匹配）');

  const srt = entries.map((e, i) => (i + 1) + '\n' + srtTime(e.startMs) + ' --> ' + srtTime(e.endMs) + '\n' + e.text + '\n').join('\n');
  const txt = allText.join('\n') + '\n';
  try {
    fs.writeFileSync(outBase + '.srt', srt, 'utf-8');
    fs.writeFileSync(outBase + '.txt', txt, 'utf-8');
  } catch (e) { fail('产物写入失败：' + (e && e.message || e)); }
  // 显式退出：Electron 的 utilityProcess 里，父进程 IPC 通道会让 Node 事件循环一直活着，
  // 脚本跑完也不会自然退出（父进程等不到 'exit'，转写队列会卡住到超时）。
  // 产物已同步落盘，这里直接退出即可。
  process.exit(0);
}

main();
