// V08-01 ASR 适配器框架：多引擎注册表 / GPU 探测与 CPU 回退 / python 插件协议（零依赖、可注入单测）
// 引擎三类：
//   - whisper-cpp：随包内置（bin/whisper），CPU 运行，模型由 asr.js 管理；
//   - faster-whisper：Python 插件（pip install faster-whisper），可选 CUDA；
//   - sensevoice：FunASR SenseVoiceSmall Python 插件，中文优化，可选 CUDA。
// 插件协议（plugins/asr_plugin_*.py）：stdout 行 `KS_PROGRESS <0-100>`；`KS_ERROR <原因>`；
// 成功写 <output-base>.srt/.txt（由 asr.js 校验后原子安装，复用既有备份/回滚管线）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const DEFAULT_ENGINE = 'whisper-cpp';

// 引擎描述（不可变语义：只读使用；模型列表用于 UI 展示/参数默认值）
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
];

function isEngineId(id) { return ENGINES.some(e => e.id === id); }
function engineById(id) { return ENGINES.find(e => e.id === id) || null; }
function defaultModelOf(eng) {
  if (!eng || !Array.isArray(eng.models) || !eng.models.length) return '';
  const rec = eng.models.find(m => m.rec);
  return (rec || eng.models[0]).id;
}

// ---- 运行期配置（由 asr.configure 透传）----
const _cfg = {
  pythonCmd: 'python',
  userPluginsDir: null,
  bundledPluginsDir: path.join(__dirname, '..', 'resources', 'asr_plugins'),
  runPython: null,   // null = 生产默认（spawnSync）
  probeCacheTtlMs: 30000,   // python 探测缓存 TTL：asr:engines 每次进页面都调，不缓存会同步 spawn 冻结主进程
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

// ---- python 插件命令拼装与协议解析 ----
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

// 插件脚本定位：用户目录（userData/asr-plugins，可覆盖）优先，回退随包目录
function findPlugin(pluginFile, dirs = {}) {
  if (!pluginFile) return null;
  const cfgDirs = dirs && (dirs.userPluginsDir !== undefined || dirs.bundledPluginsDir !== undefined) ? dirs : _cfg;
  const candidates = [cfgDirs.userPluginsDir, cfgDirs.bundledPluginsDir].filter(Boolean);
  for (const d of candidates) {
    const p = path.join(d, pluginFile);
    try { if (fs.existsSync(p)) return p; } catch (e) {}
  }
  return null;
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

module.exports = {
  ENGINES, DEFAULT_ENGINE, isEngineId, engineById, defaultModelOf,
  configure, defaultBundledDir, pythonCommand, pluginsDirs, clearProbeCache,
  detectGpu, resolveDevice, buildPythonRun, parsePluginLine, findPlugin, pythonProbe,
};
