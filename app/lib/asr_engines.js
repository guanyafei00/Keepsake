// V08-01 ASR 适配器框架：多引擎注册表 / GPU 探测与 CPU 回退 / python 插件协议（零依赖、可注入单测）
// 引擎三类：
//   - whisper-cpp：随包内置（bin/whisper），CPU 运行，模型由 asr.js 管理；
//   - faster-whisper：Python 插件（pip install faster-whisper），可选 CUDA；
//   - sensevoice：FunASR SenseVoiceSmall Python 插件，中文优化，可选 CUDA。
// V09-05 新增第四类 native（原生运行时，无 Python 依赖）：
//   命令 = 解释器跑「引擎脚本」（随包 resources/asr_plugins 或用户目录，用户可覆盖），
//   解释器生产用 Electron 自带 node（process.execPath + ELECTRON_RUN_AS_NODE=1），
//   零外部依赖；运行时本体（原生库/可执行文件）落在引擎目录，由 runtime.rel 声明相对路径。
// 插件协议（python 插件与 native 引擎脚本共用同一套）：
//   stdout 行 `KS_PROGRESS <0-100>`；`KS_ERROR <原因>`；
//   成功写 <output-base>.srt/.txt（由 asr.js 校验后原子安装，复用既有备份/回滚管线）。
//   两类引擎的 --model 语义不同：python 插件收「模型 id」（插件自己在 --models-dir 里找/下载），
//   native 收「模型文件路径」（原生运行时认文件不认 id）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULT_ENGINE = 'whisper-cpp';

// 引擎类型白名单：注册时按此校验，未知 kind 一律拒绝（防止写错 kind 静默不可用）
const KINDS = Object.freeze(['bundled', 'python', 'native']);

// V10-03 插件/适配器权限体系（对应排期 §5 V10-02）：
// 插件协议版本（stdout 行 KS_PROGRESS/KS_ERROR 的语义版本）。引擎可声明 protocol（缺省=当前版），
// 声明值高于当前版本一律拒收（旧主进程跑不了新协议，与其静默出错不如明确拒绝）。
const PLUGIN_PROTOCOL = 2;

// 插件文件名白名单：只允许「裸文件名」.py/.js（小写字母/数字开头，可含点/下划线/连字符）。
// 任何路径分隔符、绝对路径、UNC、前导点（含 .. 段）都不合法——插件名永远只在本目录内解析，
// 不存在「拼出目录外路径」的可能。合法例：asr_plugin_faster_whisper.py / asr_sherpa_onnx.js
const PLUGIN_NAME_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
function isValidPluginName(name) {
  const s = String(name || '');
  if (!PLUGIN_NAME_RE.test(s) || s.includes('..')) return false;
  return /\.(py|js)$/i.test(s);
}

// 目录 + 裸文件名 → realpath 包含检查。用户目录里放指向目录外的符号链接/junction 时，
// candidate 的 realpath 会越出目录 realpath → 拒收该候选（escape）。目录/文件不存在 → notfound。
function resolveInDir(dir, file) {
  try {
    if (!dir || !isValidPluginName(file)) return { ok: false, reason: 'invalid' };
    const realDir = fs.realpathSync(String(dir));
    let realP;
    try { realP = fs.realpathSync(path.join(String(dir), file)); } catch (e) { return { ok: false, reason: 'notfound' }; }
    if (realP !== realDir && !realP.startsWith(realDir + path.sep)) return { ok: false, reason: 'escape' };
    let st;
    try { st = fs.statSync(realP); } catch (e) { return { ok: false, reason: 'notfound' }; }
    if (!st.isFile()) return { ok: false, reason: 'notfound' };
    return { ok: true, path: realP };
  } catch (e) { return { ok: false, reason: 'error' }; }
}

// 引擎描述（默认只读使用；V09-05 起可经 registerEngine 运行期追加，追加项同样只读使用；
// 模型列表用于 UI 展示/参数默认值）
const ENGINES = [
  {
    id: 'whisper-cpp',
    label: 'Whisper.cpp（内置，开箱即用）',
    kind: 'bundled',
    module: '',
    pipHint: '',
    plugin: null,
    desc: '随软件分发的 whisper.cpp 引擎，无需安装；CPU 运行，模型在设置页下载。',
    device: { cpu: true, cuda: false, metal: false },
    models: [],
  },
  {
    id: 'faster-whisper',
    label: 'faster-whisper（Python 插件，按需安装）',
    kind: 'python',
    module: 'faster_whisper',
    pipHint: 'pip install faster-whisper',
    plugin: 'asr_plugin_faster_whisper.py',
    desc: '基于 CTranslate2 的 Whisper 实现，CPU 通常比 whisper.cpp 更快；检测到 NVIDIA GPU 时可走 CUDA 加速。',
    device: { cpu: true, cuda: true, metal: false },
    models: [
      { id: 'small', label: 'Small · 约 480MB · 均衡，推荐', sizeMB: 480, rec: true },
      { id: 'large-v3-turbo', label: 'Turbo · 约 1.6GB · 更准', sizeMB: 1620, rec: false },
      { id: 'large-v3', label: 'Large v3 · 约 3.1GB · 最准', sizeMB: 3100, rec: false },
    ],
  },
  {
    id: 'sensevoice',
    label: 'SenseVoice（FunASR，中文优化）',
    kind: 'python',
    module: 'funasr',
    pipHint: 'pip install funasr torch torchaudio modelscope',
    plugin: 'asr_plugin_sensevoice.py',
    desc: '阿里 FunASR 的 SenseVoiceSmall 模型：中文/粤语/英文识别准、自带标点；需安装 PyTorch（体积较大）。',
    device: { cpu: true, cuda: true, metal: false },
    models: [
      { id: 'sensevoice-small', label: 'SenseVoiceSmall · 约 900MB', sizeMB: 900, rec: true },
    ],
  },
  // V09-06：两个原生（native）引擎真正上架。native = 无 Python 依赖，
  // 由随包引擎脚本驱动 sherpa-onnx 运行时（npm 官方预编译包，N-API/WASM）。
  {
    id: 'sherpa-onnx',
    label: 'Sherpa-ONNX（原生运行时，无需 Python）',
    kind: 'native',
    module: '',
    pipHint: '',
    plugin: 'asr_sherpa_onnx.js',
    runtime: { id: 'sherpa-onnx', rel: ['sherpa-onnx'], bin: 'index.js' },
    desc: 'k2-fsa 的 Sherpa-ONNX 端侧运行时：纯本地推理，无需 Python/PyTorch；一个运行时可选多种模型（Paraformer 中文、Whisper 多语）。',
    device: { cpu: true, cuda: false, metal: false },
    // V09-07：许可与来源（用户下载前可见；SenseVoice 权重要求署名，必须显式告知）
    license: 'Apache-2.0（运行时与 Whisper/Paraformer 模型）',
    source: 'k2-fsa/sherpa-onnx · 模型托管于 HuggingFace csukuangfj',
    models: [
      {
        id: 'paraformer-zh',
        label: 'Paraformer 中文 · 约 240MB · 中文快，推荐',
        sizeMB: 240, rec: true,
        license: 'Apache-2.0',
        source: 'csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14（达摩院 Paraformer 学术模型）',
        files: [
          {
            name: 'model.int8.onnx',
            size: 243371218,
            sha256: 'f36a0433bcf096bd6d6f11b80a3ac8bed110bdca632fe0d731df8d1a84475945',
            sources: [
              'https://huggingface.co/csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14/resolve/main/model.int8.onnx',
              'https://hf-mirror.com/csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14/resolve/main/model.int8.onnx',
            ],
          },
          {
            name: 'tokens.txt',
            size: 75756,
            sha256: '59aba8873a2ed1e122c25fee421e25f283b63290efbde85c1f01a853d83cb6e6',
            sources: [
              'https://huggingface.co/csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14/resolve/main/tokens.txt',
              'https://hf-mirror.com/csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14/resolve/main/tokens.txt',
            ],
          },
        ],
      },
      {
        id: 'whisper-base',
        label: 'Whisper Base · 约 330MB · 多语种',
        sizeMB: 330, rec: false,
        license: 'Apache-2.0（OpenAI Whisper 权重）',
        source: 'csukuangfj/sherpa-onnx-whisper-base（OpenAI Whisper base，int8 量化）',
        files: [
          {
            name: 'base-encoder.int8.onnx',
            size: 29120534,
            sha256: '0b8fb1304b6109976038efff5ace81720e00386f3ff6b54ee8c75291ca0a1e11',
            sources: [
              'https://huggingface.co/csukuangfj/sherpa-onnx-whisper-base/resolve/main/base-encoder.int8.onnx',
              'https://hf-mirror.com/csukuangfj/sherpa-onnx-whisper-base/resolve/main/base-encoder.int8.onnx',
            ],
          },
          {
            name: 'base-decoder.int8.onnx',
            size: 130672026,
            sha256: '9759d217388a01b3a4c7c15533201067b48ae819c4daafc8624e64b9409dc02d',
            sources: [
              'https://huggingface.co/csukuangfj/sherpa-onnx-whisper-base/resolve/main/base-decoder.int8.onnx',
              'https://hf-mirror.com/csukuangfj/sherpa-onnx-whisper-base/resolve/main/base-decoder.int8.onnx',
            ],
          },
          {
            name: 'base-tokens.txt',
            size: 816730,
            sha256: 'b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126',
            sources: [
              'https://huggingface.co/csukuangfj/sherpa-onnx-whisper-base/resolve/main/base-tokens.txt',
              'https://hf-mirror.com/csukuangfj/sherpa-onnx-whisper-base/resolve/main/base-tokens.txt',
            ],
          },
        ],
      },
    ],
  },
  {
    id: 'sherpa-sensevoice',
    label: 'SenseVoiceSmall + Silero VAD（原生运行时，免 Python）',
    kind: 'native',
    module: '',
    pipHint: '',
    plugin: 'asr_sherpa_onnx.js',
    runtime: { id: 'sherpa-onnx', rel: ['sherpa-onnx'], bin: 'index.js' },
    desc: '阿里 FunASR 的 SenseVoiceSmall（自带标点 + 中/粤/英/日/韩识别）配 Silero VAD 先切出有效语音段；原生运行时，无需安装 Python 与 PyTorch。',
    device: { cpu: true, cuda: false, metal: false },
    license: 'FunASR 模型协议（可商用，要求署名）；Silero VAD 为 MIT',
    source: 'csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17 + csukuangfj/vad（Silero VAD）',
    models: [
      {
        id: 'sensevoice-small-int8',
        label: 'SenseVoiceSmall int8 · 约 240MB · 中文最优，推荐',
        sizeMB: 240, rec: true,
        license: 'FunASR 模型协议（可商用，要求署名）；Silero VAD 为 MIT',
        source: 'SenseVoiceSmall（阿里 FunASR）+ Silero VAD（MIT）',
        files: [
          {
            name: 'model.int8.onnx',
            size: 239233841,
            sha256: 'c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51',
            sources: [
              'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx',
              'https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/model.int8.onnx',
            ],
          },
          {
            name: 'tokens.txt',
            size: 315894,
            sha256: 'f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc',
            sources: [
              'https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt',
              'https://hf-mirror.com/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17/resolve/main/tokens.txt',
            ],
          },
          {
            name: 'silero_vad.onnx',
            size: 643854,
            sha256: '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6',
            sources: [
              'https://huggingface.co/csukuangfj/vad/resolve/main/silero_vad.onnx',
              'https://hf-mirror.com/csukuangfj/vad/resolve/main/silero_vad.onnx',
              'https://github.com/k2-fsa/sherpa-onnx/releases/download/asr-models/silero_vad.onnx',
            ],
          },
        ],
      },
    ],
  },
];

function isEngineId(id) { return ENGINES.some(e => e.id === id); }
function engineById(id) { return ENGINES.find(e => e.id === id) || null; }
function defaultModelOf(eng) {
  if (!eng || !Array.isArray(eng.models) || !eng.models.length) return '';
  const rec = eng.models.find(m => m.rec);
  return (rec || eng.models[0]).id;
}

// ---- 运行期引擎注册（V09-05）----
// 生产环境只注册内置三引擎；本组接口供按需扩展引擎（如 native 类型）与单测/真窗验证
// 注入测试用引擎。注册即校验，非法描述一律拒绝且不污染注册表。
const _builtinIds = new Set(ENGINES.map(e => e.id));
const ENGINE_ID_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;

function normalizeModels(models) {
  if (!Array.isArray(models)) return [];
  return models.filter(m => m && m.id).map(m => ({
    id: String(m.id),
    label: String(m.label || m.id),
    sizeMB: Number(m.sizeMB) > 0 ? Number(m.sizeMB) : 0,
    rec: !!m.rec,
    // V09-06：原生引擎的模型是一组文件（model/decoder/tokens…），带各自的
    // 下载源与 sha256（供应链 fail-closed）。缺 files 的模型按「无下载信息」处理。
    files: normalizeModelFiles(m.files),
  }));
}

// 模型文件项归一化：只保留有 name 的项；sources 必须是 https 数组；
// sha256 必须是 64 位十六进制（缺失则留空串，由下载器在下载前拒绝，不假装可信）
function normalizeModelFiles(files) {
  if (!Array.isArray(files)) return [];
  return files.filter(f => f && f.name).map(f => ({
    name: String(f.name),
    size: Number(f.size) > 0 ? Number(f.size) : 0,
    sha256: /^[0-9a-f]{64}$/i.test(String(f.sha256 || '')) ? String(f.sha256).toLowerCase() : '',
    sources: (Array.isArray(f.sources) ? f.sources : [])
      .filter(s => /^https:\/\//i.test(String(s || '')))
      .map(s => String(s)),
  }));
}

function registerEngine(eng) {
  if (!eng || typeof eng !== 'object') return { ok: false, reason: '引擎描述不是对象' };
  const id = String(eng.id || '').trim();
  if (!ENGINE_ID_RE.test(id)) return { ok: false, reason: '引擎 id 非法（只允许小写字母、数字、点、下划线、连字符）' };
  if (!KINDS.includes(eng.kind)) return { ok: false, reason: '未知引擎类型：' + String(eng.kind) };
  if (!eng.label || !eng.desc) return { ok: false, reason: '引擎描述不完整（label 与 desc 必填）' };
  if (eng.kind === 'python' && !eng.module) return { ok: false, reason: 'python 引擎必须声明 module' };
  if (eng.plugin && !isValidPluginName(eng.plugin)) {
    return { ok: false, reason: '插件文件名非法（只允许裸文件名 .py/.js，拒绝路径分隔符/绝对路径）' };
  }
  // V10-03：引擎可声明插件协议版本；高于当前主进程支持的版本一律拒收（协议向后兼容，低版本放行）
  if (eng.protocol !== undefined && (!Number.isInteger(eng.protocol) || eng.protocol < 1 || eng.protocol > PLUGIN_PROTOCOL)) {
    return { ok: false, reason: 'protocol 声明非法（需为 1～' + PLUGIN_PROTOCOL + ' 的整数）：' + String(eng.protocol) };
  }
  if (eng.kind === 'native') {
    if (!eng.runtime || !Array.isArray(eng.runtime.rel) || !eng.runtime.rel.length) {
      return { ok: false, reason: '原生引擎必须声明 runtime.rel（运行时在引擎目录下的相对路径）' };
    }
    if (!eng.plugin) return { ok: false, reason: '原生引擎必须声明 plugin（引擎脚本）' };
  }
  if (ENGINES.some(e => e.id === id)) return { ok: false, reason: '引擎 id 已存在：' + id };
  const entry = Object.assign({}, eng, {
    id, models: normalizeModels(eng.models),
    protocol: eng.protocol === undefined ? PLUGIN_PROTOCOL : eng.protocol,   // V10-03：缺省=当前协议版
  });
  ENGINES.push(entry);
  clearProbeCache();   // 注册表变了，旧探测结论作废
  return { ok: true, id, engine: entry };
}

function unregisterEngine(id) {
  const i = ENGINES.findIndex(e => e.id === id);
  if (i < 0) return false;
  if (_builtinIds.has(id)) return false;   // 内置引擎不可移除
  ENGINES.splice(i, 1);
  clearProbeCache();
  return true;
}

// ---- 运行期配置（由 asr.configure 透传）----
const _cfg = {
  pythonCmd: 'python',
  userPluginsDir: null,
  bundledPluginsDir: path.join(__dirname, '..', 'resources', 'asr_plugins'),
  runPython: null,   // null = 生产默认（spawnSync）
  probeCacheTtlMs: 30000,   // python 探测缓存 TTL：asr:engines 每次进页面都调，不缓存会同步 spawn 冻结主进程
  pluginsBuiltinOnly: false,   // V10-03：true=禁用用户插件覆盖（一键回退随包官方脚本）
};
const _defaultBundled = _cfg.bundledPluginsDir;
const _probeCache = new Map();   // cacheKey -> { ready, reason, python, at }
const _fnIds = new WeakMap();
let _fnSeq = 0;
function _fnId(fn) {
  if (typeof fn !== 'function') return 0;
  let id = _fnIds.get(fn);
  if (!id) { id = ++_fnSeq; _fnIds.set(fn, id); }
  return id;
}
function clearProbeCache() { _probeCache.clear(); }

function configure(cfg = {}) {
  if (cfg.pythonCmd !== undefined) _cfg.pythonCmd = cfg.pythonCmd || 'python';
  if (cfg.userPluginsDir !== undefined) _cfg.userPluginsDir = cfg.userPluginsDir || null;
  if (cfg.bundledPluginsDir !== undefined) _cfg.bundledPluginsDir = cfg.bundledPluginsDir || _defaultBundled;
  if (cfg.runPython !== undefined) _cfg.runPython = typeof cfg.runPython === 'function' ? cfg.runPython : null;
  if (cfg.probeCacheTtlMs !== undefined) _cfg.probeCacheTtlMs = Number(cfg.probeCacheTtlMs) >= 0 ? Number(cfg.probeCacheTtlMs) : 30000;
  if (cfg.pluginsBuiltinOnly !== undefined) _cfg.pluginsBuiltinOnly = !!cfg.pluginsBuiltinOnly;   // V10-03
  clearProbeCache();   // 任何配置变更（python 命令/注入实现）后旧探测结果作废
}
function defaultBundledDir() { return _cfg.bundledPluginsDir; }
function pythonCommand() { return _cfg.pythonCmd; }
function pluginsDirs() { return { userPluginsDir: _cfg.userPluginsDir, bundledPluginsDir: _cfg.bundledPluginsDir }; }

// ---- GPU 探测 ----
function defaultRunCmd(cmd, args) {
  try {
    const r = spawnSync(cmd, args, { encoding: 'utf8', timeout: 3000, windowsHide: true });
    if (r && r.status === 0 && typeof r.stdout === 'string') return r.stdout;
  } catch (e) {}
  return null;
}

// 返回 { backend: 'cuda'|'metal'|'none', name, vramMB }；全程失败安全回退 none
function detectGpu(opts = {}) {
  const platform = opts.platform || process.platform;
  const arch = opts.arch || process.arch;
  if (platform === 'darwin') {
    if (arch === 'arm64') {
      const total = Number(opts.totalmemMB || Math.round(os.totalmem() / 1048576));
      return { backend: 'metal', name: 'Apple Silicon（Metal / 统一内存）', vramMB: total };
    }
    return { backend: 'none', name: '', vramMB: 0 };
  }
  const runCmd = typeof opts.runCmd === 'function' ? opts.runCmd : defaultRunCmd;
  let out = null;
  try { out = runCmd('nvidia-smi', ['--query-gpu=name,memory.total', '--format=csv,noheader,nounits']); }
  catch (e) { out = null; }
  const line = String(out || '').split(/\r?\n/).map(s => s.trim()).find(Boolean);
  if (line) {
    const m = /^(.*?),\s*(\d+)\s*$/.exec(line);
    if (m && m[1].trim() && Number(m[2]) > 0) return { backend: 'cuda', name: m[1].trim(), vramMB: Number(m[2]) };
  }
  return { backend: 'none', name: '', vramMB: 0 };
}

// 设备策略：requested = 'auto'|'gpu'|'cpu'；不支持/无 GPU 一律回退 CPU 并给出原因
function resolveDevice(engineId, gpu, requested = 'auto') {
  const eng = engineById(engineId);
  if (!eng) return { device: 'cpu', fallback: true, reason: '未知转写引擎' };
  const req = requested === 'gpu' || requested === 'cpu' ? requested : 'auto';
  if (req === 'cpu') return { device: 'cpu', fallback: false, reason: '' };
  const caps = eng.device || {};
  const backend = gpu && gpu.backend;
  if (backend && backend !== 'none' && caps[backend]) return { device: backend, fallback: false, reason: '' };
  if (req === 'gpu') return { device: 'cpu', fallback: true, reason: '未检测到受支持的 GPU，已回退 CPU' };
  if (backend && backend !== 'none') return { device: 'cpu', fallback: false, reason: '当前引擎不支持该 GPU 后端（' + backend + '），使用 CPU' };
  if (!caps.cuda && !caps.metal) return { device: 'cpu', fallback: false, reason: '内置引擎固定 CPU 运行' };
  return { device: 'cpu', fallback: false, reason: '未检测到 GPU，使用 CPU' };
}

// ---- 插件/原生引擎命令拼装与协议解析 ----
function buildPythonRun(o = {}) {
  const eng = engineById(o.engineId);
  if (!eng || eng.kind !== 'python') return null;
  const args = [
    o.pluginPath || eng.plugin,
    '--input', String(o.inputPath || ''),
    '--output-base', String(o.outBase || ''),
    '--model', String(o.model || defaultModelOf(eng)),
    '--language', String(o.language || 'auto'),
    '--device', String(o.device || 'cpu'),
    '--models-dir', String(o.modelsDir || ''),
  ];
  return { cmd: o.python || 'python', args };
}

// 原生引擎命令：解释器跑「引擎脚本」，脚本其后参数与 python 插件同语义。
// 生产用 Electron 自带 node（process.execPath + ELECTRON_RUN_AS_NODE=1）——用户机器
// 不必装 Node。--model 传模型文件路径（原生运行时认文件不认模型 id，与 python 插件不同）。
function buildNativeRun(o = {}) {
  const eng = engineById(o.engineId);
  if (!eng || eng.kind !== 'native') return null;
  const script = o.scriptPath || eng.plugin;
  if (!script) return null;
  const args = [
    String(script),
    '--input', String(o.inputPath || ''),
    '--output-base', String(o.outBase || ''),
    '--model', String(o.modelPath || ''),
    '--language', String(o.language || 'auto'),
    '--device', String(o.device || 'cpu'),
    '--models-dir', String(o.modelsDir || ''),
  ];
  // V09-06：运行时目录（引擎目录下的运行时本体）——引擎脚本据此 require 运行时
  if (o.runtimePath) args.push('--runtime', String(o.runtimePath));
  return { cmd: o.nodeBin || process.execPath, args, env: { ELECTRON_RUN_AS_NODE: '1' } };
}

// 按引擎类型分派命令拼装（asr.js 统一入口，python 行为与旧接口完全一致）
function buildRun(o = {}) {
  const eng = engineById(o.engineId);
  if (!eng) return null;
  if (eng.kind === 'python') {
    const r = buildPythonRun(o);
    return r ? { cmd: r.cmd, args: r.args, kind: 'python' } : null;
  }
  if (eng.kind === 'native') {
    const r = buildNativeRun(o);
    return r ? { cmd: r.cmd, args: r.args, kind: 'native', env: r.env } : null;
  }
  return null;
}

function parsePluginLine(raw) {
  const line = String(raw == null ? '' : raw).trim();
  if (!line) return null;
  let m = /^KS_PROGRESS\s+(\d{1,3})$/.exec(line);
  if (m) {
    const pct = Number(m[1]);
    return pct >= 0 && pct <= 100 ? { type: 'progress', pct } : null;
  }
  m = /^KS_ERROR\s+(.*)$/.exec(line);
  if (m) return { type: 'error', message: m[1].trim() || '插件未知错误' };
  return null;
}

// V10-03：插件脚本定位（统一安全口径）
//   · 插件名必须是裸文件名（isValidPluginName）——穿越/绝对路径/UNC 一律 null；
//   · 每个候选目录走 resolveInDir 的 realpath 包含检查——用户目录里指向目录外的
//     符号链接/junction 候选拒收，自动回退下一候选（随包）；
//   · builtinOnly（dirs 覆盖或全局 configure）：跳过用户目录，强制随包（一键回滚语义）。
function _pluginDirs(dirs = {}) {
  const cfgDirs = dirs && (dirs.userPluginsDir !== undefined || dirs.bundledPluginsDir !== undefined) ? dirs : _cfg;
  const builtinOnly = !!(dirs && dirs.builtinOnly) || !!_cfg.pluginsBuiltinOnly;
  const candidates = builtinOnly ? [cfgDirs.bundledPluginsDir] : [cfgDirs.userPluginsDir, cfgDirs.bundledPluginsDir];
  return candidates.filter(Boolean);
}
function findPlugin(pluginFile, dirs = {}) {
  if (!isValidPluginName(pluginFile)) return null;
  for (const d of _pluginDirs(dirs)) {
    const r = resolveInDir(d, pluginFile);
    if (r.ok) return r.path;   // escape/notfound → 尝试下一候选（回退随包）
  }
  return null;
}

// 带来源与原因的解析版：source = 'user'（用户目录覆盖）| 'bundled'（随包）| missing（两处皆无）。
// asr.js 的探测与 pluginInventory 共用这一份结论，不会出现「UI 说 user、实际跑的 bundled」的错位。
function resolvePlugin(pluginFile, dirs = {}) {
  if (!isValidPluginName(pluginFile)) return { ok: false, reason: '插件文件名非法（只允许裸文件名 .py/.js，拒绝路径分隔符/绝对路径）' };
  const builtinOnly = !!(dirs && dirs.builtinOnly) || !!_cfg.pluginsBuiltinOnly;
  const cfgDirs = dirs && (dirs.userPluginsDir !== undefined || dirs.bundledPluginsDir !== undefined) ? dirs : _cfg;
  if (!builtinOnly && cfgDirs.userPluginsDir) {
    const r = resolveInDir(cfgDirs.userPluginsDir, pluginFile);
    if (r.ok) return { ok: true, path: r.path, source: 'user' };
  }
  if (cfgDirs.bundledPluginsDir) {
    const rb = resolveInDir(cfgDirs.bundledPluginsDir, pluginFile);
    if (rb.ok) return { ok: true, path: rb.path, source: 'bundled' };
  }
  return { ok: false, reason: '插件脚本缺失：' + pluginFile + (builtinOnly ? '（当前为「仅随包插件」模式，用户覆盖已停用）' : '') };
}

// V10-03：插件权限清单（验收「权限清单可见」）。如实披露——python 插件自身会按需联网下载模型，
// native 引擎的下载全部由主程序执行（脚本只读本地运行时/模型），两类权限面不同。
const PLUGIN_PERMS = {
  python: ['读输入音频/媒体文件', '写转写输出（临时区，校验后原子安装到媒体目录）', '读/写模型目录', '执行 Python 解释器', '网络：按需下载模型与依赖'],
  native: ['读输入音频/媒体文件', '写转写输出（临时区，校验后原子安装到媒体目录）', '读模型文件', '加载引擎目录内的原生运行时'],
};
function pluginInventory(opts = {}) {
  const cfgDirs = {
    userPluginsDir: opts && opts.userPluginsDir !== undefined ? opts.userPluginsDir : _cfg.userPluginsDir,
    bundledPluginsDir: opts && opts.bundledPluginsDir !== undefined ? opts.bundledPluginsDir : _cfg.bundledPluginsDir,
  };
  const builtinOnly = !!(opts && opts.builtinOnly) || !!_cfg.pluginsBuiltinOnly;
  const plugins = [];
  for (const eng of ENGINES) {
    if (!eng.plugin) continue;   // 内置引擎（whisper-cpp）不经过插件脚本，不在清单内
    const r = resolvePlugin(eng.plugin, Object.assign({}, cfgDirs, { builtinOnly }));
    plugins.push({
      engineId: eng.id,
      kind: eng.kind,
      plugin: eng.plugin,
      source: r.ok ? r.source : 'missing',
      path: r.ok ? r.path : '',
      reason: r.ok ? '' : String(r.reason || ''),
      protocol: PLUGIN_PROTOCOL,
      builtinOnly,
      perms: (PLUGIN_PERMS[eng.kind] || []).slice(),
    });
  }
  return { protocol: PLUGIN_PROTOCOL, builtinOnly, plugins };
}

// ---- python / 依赖探测 ----
function defaultRunPython(python, args) {
  try {
    const r = spawnSync(python, args, { encoding: 'utf8', timeout: 15000, windowsHide: true });
    if (r && r.error) return null;
    return { ok: !!r && r.status === 0, stdout: (r && r.stdout) || '', stderr: (r && r.stderr) || '' };
  } catch (e) { return null; }
}

function pythonProbe(engineId, opts = {}) {
  const eng = engineById(engineId);
  if (!eng || eng.kind !== 'python') return { ready: false, reason: '不是 python 插件引擎', python: '' };
  const python = opts.pythonCmd || _cfg.pythonCmd || 'python';
  const runPython = typeof opts.runPython === 'function' ? opts.runPython : (_cfg.runPython || defaultRunPython);
  const ttl = opts.cacheTtlMs !== undefined ? Number(opts.cacheTtlMs) : Number(_cfg.probeCacheTtlMs);
  const now = typeof opts.now === 'number' ? opts.now : Date.now();
  const key = engineId + '\u0000' + python + '\u0000' + _fnId(runPython);
  const useCache = !opts.noCache && ttl > 0;
  if (useCache && !opts.refresh) {
    const hit = _probeCache.get(key);
    if (hit && (now - hit.at) >= 0 && (now - hit.at) < ttl) return { ready: hit.ready, reason: hit.reason, python: hit.python };
  }
  const done = res => {
    if (useCache) _probeCache.set(key, { ready: res.ready, reason: res.reason, python: res.python, at: now });
    return res;
  };
  let ver = null;
  try { ver = runPython(python, ['--version']); } catch (e) { ver = null; }
  if (!ver || !ver.ok) return done({ ready: false, reason: '未检测到 Python 3（安装 Python 3 并加入 PATH 后重试）', python: '' });
  let imp = null;
  try { imp = runPython(python, ['-c', 'import ' + eng.module]); } catch (e) { imp = null; }
  if (!imp || !imp.ok) {
    return done({ ready: false, reason: '缺少 ' + eng.module + ' 依赖（在终端执行 ' + eng.pipHint + ' 后重试）', python: '' });
  }
  return done({ ready: true, reason: '', python });
}

// ---- 原生引擎探测 ----
// 就绪 = 运行时文件在（引擎目录）+ 引擎脚本在（随包/用户目录）。两者缺一都给出可行动原因。
// 运行时路径由调用方解析（asr.js 走 engine_paths 的 enginesDir 优先/随包回退口径），
// 脚本路径由调用方给（复用 findPlugin 的用户目录优先规则）。
function nativeProbe(engineId, opts = {}) {
  const eng = engineById(engineId);
  if (!eng || eng.kind !== 'native') return { ready: false, reason: '不是原生引擎' };
  const resolveRuntime = typeof opts.resolveRuntime === 'function' ? opts.resolveRuntime : () => null;
  const exists = typeof opts.exists === 'function' ? opts.exists : (p => { try { return !!p && fs.existsSync(p); } catch (e) { return false; } });
  const rt = resolveRuntime(eng);
  if (!rt || !exists(rt)) {
    const rtName = (eng.runtime && eng.runtime.id) || 'native';
    return { ready: false, reason: '转写运行时未就绪（' + rtName + ' 未下载或已被清理）' };
  }
  const script = typeof opts.findScript === 'function' ? opts.findScript(eng) : null;
  if (!script) return { ready: false, reason: '引擎脚本缺失：' + (eng.plugin || '') };
  return { ready: true, reason: '', runtimeBin: rt, script };
}

module.exports = {
  ENGINES, KINDS, DEFAULT_ENGINE, PLUGIN_PROTOCOL, isEngineId, engineById, defaultModelOf,
  registerEngine, unregisterEngine,
  isValidPluginName, resolveInDir, resolvePlugin, pluginInventory,
  configure, defaultBundledDir, pythonCommand, pluginsDirs, clearProbeCache,
  detectGpu, resolveDevice, buildPythonRun, buildNativeRun, buildRun,
  parsePluginLine, findPlugin, pythonProbe, nativeProbe,
};
