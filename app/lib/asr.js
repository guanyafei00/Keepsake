// 本地转写（照 VidBee 方法）：whisper.cpp 独立 exe + 用户自选下载 Whisper 模型
// 流程：媒体文件 → ffmpeg 提 16kHz 单声道 wav → whisper-cli 输出 SRT + TXT（同目录）
// 模型源：默认 hf-mirror.com（国内直连），可切官方 HuggingFace；首选源失败自动切另一源（见 downloadModel）。模型下载后完全离线可用。
const { spawn } = require('child_process');
const os = require('os');
const path = require('path');

// 平台化引擎文件名：win 加 .exe，mac/linux 裸名
function exe(n) { return process.platform === 'win32' ? n + '.exe' : n; }
const fs = require('fs');
const https = require('https');
const crypto = require('crypto');
const urlMod = require('url');
const subtitles = require('./subtitles');
const netguard = require('./netguard');   // bug hunt P2 安全③：模型下载重定向逐跳校验
const procreg = require('./procregistry');   // 退出只杀登记 PID（P2：whisper/ffmpeg 不再按名误杀）   // 注意：勿用变量名 url——downloadModel 里的下载地址字符串曾遮蔽此模块，302 重定向时 url.resolve 必炸
const engines = require('./asr_engines');   // V08-01 ASR 适配器框架（多引擎注册/设备/插件协议）
const dlFetch = require('./dl_fetch');   // V09-06：字节下载通道（模型/运行时共用，SSRF 闸一致）
const asrRuntime = require('./asr_runtime');   // V09-06：原生引擎运行时安装（sherpa-onnx npm 包）

let BIN = null;          // 随包 bin 目录（回退位）；P1-10 起解析统一走 resolver：userData/engines 优先
const { createResolver } = require('./engine_paths');
const _resolver = createResolver();
function pickEngine(name) { return _resolver.pick(name); }
function pickCli() { return _resolver.pickRel(['whisper', exe('whisper-cli')]); }

// whisper-cli 落点：bin/whisper/whisper-cli（win 随包、mac engines_boot 首启下载，布局一致）
function cliPath(binDir, platform) {
  return path.join(binDir || '', 'whisper', (platform || process.platform) === 'win32' ? 'whisper-cli.exe' : 'whisper-cli');
}
function engineReady() { return fs.existsSync(pickCli()); }
let MODELS_DIR = null;
let PERSIST = null;      // 持久化回调（settings.set），存 active 模型
let activeModelId = null;
let activeEngineId = engines.DEFAULT_ENGINE;   // V08-01：当前转写引擎（默认内置 whisper.cpp）
let _pythonCmd = 'python';
let _userPluginsDir = null;
let _makeWav = null;   // 测试缝：注入 wav 提取（生产走 ffmpeg）
// V09-06：引擎级模型选择（engineId -> modelId）。此前模型选择是「全局单选」，
// 只对 whisper-cpp 的 ggml 模型生效——faster-whisper/sensevoice 及新上架的原生引擎
// 的模型清单只是代码里的死文字，用户无从选择，转写永远用写死的推荐模型。
// 现每个引擎各自记住当前模型，未显式选择时回落该引擎的推荐模型（rec）。
let engineModelMap = {};
const activeDownloads = {};   // id -> { tmp, req, out, ctrl, cancelled, done }：活跃中的模型下载（#21 取消用）
// P3 夜审计持久化⑧：模型在用登记——transcribe 在途计数 + 转写队列
// 待转/在转计数。deleteModel 旧检查只认 activeModelId，未显式设默认
// 时 anyModel() 回退的实际在用模型可被删，转写跑一半模型文件消失。
const _modelInUse = new Map();   // modelId -> 在途 transcribe 数
const _engineInUse = new Map();   // engineId -> 在途转写数（V09-07：删模型/运行时前要挡在途转写）
const _engineDownloads = new Map();   // 'engine:model' -> AbortController（V09-07：引擎模型下载可取消）
let _queueBusy = 0;              // 全部转写队列 pending+current 数

function configure(cfg = {}) {
  const { binDir, modelsDir, onPersist, enginesDir, pythonCmd, userPluginsDir, makeWav, runPython, bundledPluginsDir, nativeRunner, pluginsBuiltinOnly } = cfg;
  // V10-03 自查修复：configure 支持部分调用（只更新显式传入的字段）——此前部分 configure
  // 会把 BIN/MODELS_DIR 置 undefined（modelPath(path.join(undefined)) 直接 TypeError），
  // 并把 activeModelId/engineModelMap 清零。设置页「仅随包插件」等运行期局部更新依赖此语义；
  // 启动形态（binDir 全量传入）行为不变（重置模型选择再由 restoreEngineModels 回填）。
  const full = binDir !== undefined;
  if (binDir !== undefined) BIN = binDir;
  if (modelsDir !== undefined) MODELS_DIR = modelsDir;
  if (Object.prototype.hasOwnProperty.call(cfg, 'fetchImpl')) setFetchImpl(cfg.fetchImpl);
  if (nativeRunner !== undefined) setNativeRunner(nativeRunner);
  if (binDir !== undefined || enginesDir !== undefined) _resolver.configure({ bundledDir: binDir, enginesDir: enginesDir || null });
  if (onPersist !== undefined) PERSIST = onPersist || null;
  if (full) { activeModelId = null; engineModelMap = {}; }
  if (pythonCmd !== undefined) _pythonCmd = pythonCmd || 'python';
  if (userPluginsDir !== undefined) _userPluginsDir = userPluginsDir || null;
  if (makeWav !== undefined) _makeWav = typeof makeWav === 'function' ? makeWav : null;
  // V10-03：插件权限体系——「仅随包插件」开关随 configure 透传（启动与设置页切换两个入口）
  if (pluginsBuiltinOnly !== undefined) engines.configure({ pluginsBuiltinOnly: !!pluginsBuiltinOnly });
  engines.configure({ pythonCmd: _pythonCmd, userPluginsDir: _userPluginsDir, bundledPluginsDir, runPython });
}

// Whisper 模型目录（ggerganov/whisper.cpp 官方 ggml 量化模型）
// v0.2.15 修正：Turbo 此前标 547MB，实测 ggml-large-v3-turbo.bin 是 1.55GB——
// 错值除了误导用户（默默吃掉 1.6G 磁盘），还让 downloaded() 的 0.8 阈值校验形同虚设
//（下载一半的 900MB 残件会过 547*0.8 的线被误判完整）。sizeMB 必须如实。
const MODELS = [
  { id: 'tiny',             file: 'ggml-tiny.bin',             sizeMB: 75, sha256: 'be07e048e1e599ad46341c8d2a135645097a538221678b7acdd1b1919c6e1b21',    label: 'Tiny · 75MB · 最快，够用',        rec: false },
  { id: 'base',             file: 'ggml-base.bin',             sizeMB: 142, sha256: '60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe',   label: 'Base · 142MB · 快，更好',        rec: false },
  { id: 'small',            file: 'ggml-small.bin',            sizeMB: 466, sha256: '1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b',   label: 'Small · 466MB · 均衡，推荐',      rec: true },
  { id: 'large-v3-turbo',   file: 'ggml-large-v3-turbo.bin',   sizeMB: 1550, sha256: '1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69',  label: 'Turbo · 1.5GB · 最准，体积大',   rec: false },
  { id: 'medium',           file: 'ggml-medium.bin',           sizeMB: 1530, sha256: '6c14d5adee5f86394037b4e4e8b59f1673b6cee10e3cf0b11bbdbee79c156208',  label: 'Medium · 1.5GB · 慢，更准',      rec: false },
];
const MIRRORS = [
  { id: 'mirror', label: '国内镜像（hf-mirror，推荐）', base: 'https://hf-mirror.com/ggerganov/whisper.cpp/resolve/main/' },
  { id: 'hf',     label: '官方 HuggingFace',           base: 'https://huggingface.co/ggerganov/whisper.cpp/resolve/main/' },
];
let mirror = 'mirror';
function setMirror(id) { if (MIRRORS.some(m => m.id === id)) mirror = id; }
function getMirror() { return mirror; }

function modelPath(id) {
  const m = MODELS.find(x => x.id === id);
  return m ? path.join(MODELS_DIR, m.file) : null;
}
function downloaded(id) {
  const p = modelPath(id);
  if (!p || !fs.existsSync(p)) return false;
  // 完整性粗校验：ggml 模型至少应有声明体积的 80%
  const m = MODELS.find(x => x.id === id);
  return fs.statSync(p).size > m.sizeMB * 1024 * 1024 * 0.8;
}
function listModels() {
  return MODELS.map(m => ({
    id: m.id, label: m.label, sizeMB: m.sizeMB, rec: m.rec,
    downloaded: downloaded(m.id),
    path: modelPath(m.id)
  }));
}
// V09-05：模型清单按引擎分组。内置引擎的模型由 asr.js 管（带下载态/落盘路径）；
// 其余引擎（python 插件 / 原生引擎）的模型由引擎自身在 --models-dir 内管理，
// 框架只给清单描述（managedBy:'engine'），不谎报下载态。
function modelsByEngine() {
  const out = {};
  for (const eng of engines.ENGINES) {
    if (eng.kind === 'bundled') { out[eng.id] = listModels(); continue; }
    out[eng.id] = (eng.models || []).map(m => ({
      id: m.id, label: m.label, sizeMB: m.sizeMB, rec: !!m.rec,
      downloaded: false, managedBy: 'engine',
    }));
  }
  return out;
}
// V09-05：原生引擎的模型落点：modelsDir/<engineId>/<modelId>（原生运行时认文件不认 id）
function nativeModelPath(eng, modelId) {
  if (!eng || !modelId) return '';
  return path.join(MODELS_DIR || '', eng.id, String(modelId));
}

// ===== V09-06：引擎级模型二级选框 =====
// 每个引擎各自记住「当前用哪个模型」。状态在内存（engineModelMap），
// 持久化到 settings.asrEngineModels（引擎 id -> 模型 id）。
// 未显式选择时回落该引擎的推荐模型（rec）——不再写死 defaultModelOf。

// 引擎的模型清单（统一口径）：内置引擎走 asr.js 自管（带下载态），
// 其余引擎带 managedBy 标记（python 插件由插件自己找/下载模型；
// 原生引擎由 asr.js 按 files[] 下载到 modelsDir/<engineId>/<modelId>/）。
function modelListOf(eng) {
  if (!eng) return [];
  if (eng.kind === 'bundled') {
    return listModels().map(m => ({ id: m.id, label: m.label, sizeMB: m.sizeMB, rec: m.rec, downloaded: m.downloaded, managedBy: 'app' }));
  }
  return (eng.models || []).map(m => ({
    id: m.id, label: m.label, sizeMB: m.sizeMB, rec: !!m.rec,
    downloaded: engineModelDownloaded(eng.id, m.id),
    managedBy: (m.files && m.files.length) ? 'app' : 'engine',   // 有下载信息的由软件下；没有的由引擎自己管
    fileCount: (m.files && m.files.length) || 0,
    // V09-07：许可与来源（下载前可见；SenseVoice 权重要求署名）
    license: m.license || eng.license || '',
    source: m.source || eng.source || '',
  }));
}

// 某引擎是否声明了该模型
function engineHasModel(eng, modelId) {
  if (!eng || !modelId) return false;
  return (eng.models || []).some(m => m.id === modelId);
}

// 当前引擎选中的模型：显式选择优先（即使尚未下载——用户可先选后下），
// 未选/选择失效时回落该引擎推荐模型；内置引擎沿用既有 activeModel/anyModel 口径。
function engineSelectedModel(engineId) {
  const eng = engines.engineById(engineId);
  if (!eng) return '';
  if (eng.kind === 'bundled') return activeModelId || anyModel() || '';
  const sel = engineModelMap[eng.id];
  if (sel && engineHasModel(eng, sel)) return sel;
  return engines.defaultModelOf(eng) || '';
}

// 设置某引擎当前使用的模型（engineId 必填；modelId 为空串＝清除显式选择，回落推荐模型）。
// 不变量：落盘失败不得谎报成功（与 setActiveEngine 同口径）——先持久化成功再改运行时状态。
function setEngineModel(engineId, modelId) {
  const eng = engines.engineById(engineId);
  if (!eng) return { ok: false, reason: '未知转写引擎：' + String(engineId || '') };
  const id = String(modelId == null ? '' : modelId).trim();
  if (eng.kind === 'bundled') {
    // 内置引擎的模型是 asr.js 自管的 ggml 模型，走既有 setActive 口径（要求已下载）
    if (!id) { const ok = setActive(null); return ok ? { ok: true, engine: eng.id, model: '' } : { ok: false, reason: '清除失败' }; }
    const ok = setActive(id);
    return ok ? { ok: true, engine: eng.id, model: id } : { ok: false, reason: '该模型尚未下载或不存在' };
  }
  if (id && !engineHasModel(eng, id)) return { ok: false, reason: '未知模型：' + id };
  const merged = Object.assign({}, engineModelMap);
  if (id) merged[eng.id] = id; else delete merged[eng.id];
  if (PERSIST) {
    let sr;
    try { sr = PERSIST({ asrEngineModels: merged }); } catch (e) { sr = null; }
    if (sr && sr._saveOk === false) return { ok: false, reason: '模型选择保存失败：' + (sr.reason || '磁盘写入失败') };
  }
  engineModelMap = merged;
  return { ok: true, engine: eng.id, model: engineSelectedModel(eng.id) };
}

// 启动恢复：读回持久化的引擎级模型选择（非法/未知引擎或模型一律丢弃）
function restoreEngineModels(map) {
  engineModelMap = {};
  if (!map || typeof map !== 'object' || Array.isArray(map)) return;
  for (const [engId, modelId] of Object.entries(map)) {
    const eng = engines.engineById(engId);
    if (!eng || eng.kind === 'bundled') continue;
    const id = String(modelId || '').trim();
    if (id && engineHasModel(eng, id)) engineModelMap[engId] = id;
  }
}
function engineModelsMap() { return Object.assign({}, engineModelMap); }

// ===== V09-07：按引擎下载的模型 / 原生运行时可删除（释放磁盘）=====
// 此前 V09-06 只做「下载与选择」，没有删除入口——模型下了就删不掉，只能手动去磁盘翻。
// 口径与内置 ggml 模型删除一致：未下载拒删、转写中拒删、当前选中且队列非空时拒删。
// 删除后清掉该引擎的模型选择（回落推荐模型），并让引擎探测缓存失效。

// 该引擎是否有正在进行的转写（用于拒绝删除在途模型）
function engineTranscribing(engineId) {
  return (_engineInUse.get(engineId) || 0) > 0;
}

// 递归统计目录真实字节（运行时主体在 node_modules 子目录里，只 stat 顶层会把 5MB 报成 0MB）
function dirBytes(dir) {
  let bytes = 0;
  const walk = d => {
    let ents;
    try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of ents) {
      const p = path.join(d, ent.name);
      try {
        if (ent.isDirectory()) walk(p);
        else if (ent.isFile()) bytes += fs.statSync(p).size;
      } catch (e) {}
    }
  };
  walk(dir);
  return bytes;
}

// 删除按引擎下载的模型（目录整体删除，含 .part 残件）
function deleteEngineModel(engineId, modelId) {
  const eng = engines.engineById(engineId);
  if (!eng) return { ok: false, reason: '未知转写引擎：' + String(engineId || '') };
  const m = (eng.models || []).find(x => x.id === modelId);
  if (!m) return { ok: false, reason: '未知模型：' + String(modelId || '') };
  if (!(m.files || []).length) return { ok: false, reason: '该模型的模型由引擎自行管理，软件不负责删除' };
  // V09-07 自查：必须挡在途下载——多文件模型下完最后一个文件时入口已齐，
  // 否则会删掉正在落盘/解压中的目录。
  if (_engineDownloads.has(eng.id + ':' + modelId)) return { ok: false, reason: '该模型正在下载中，请先取消下载再删除' };
  if (!engineModelDownloaded(engineId, modelId)) return { ok: false, reason: '该模型未下载' };
  if (engineTranscribing(engineId)) return { ok: false, reason: '该引擎正在转写中，转写完成后再删除' };
  if (engineSelectedModel(engineId) === modelId && _queueBusy > 0) {
    return { ok: false, reason: '转写队列还有待转文件且该模型是当前使用的模型，队列清空或改选其他模型后再删除' };
  }
  const dir = nativeModelPath(eng, modelId);
  const bytes = dirBytes(dir);
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch (e) {
    return { ok: false, reason: '删除失败：' + (e && e.message || e) };
  }
  // 该引擎当前选中的就是这个模型 → 清掉选择（回落推荐模型），并落盘
  if (engineModelMap[eng.id] === modelId) {
    const merged = Object.assign({}, engineModelMap);
    delete merged[eng.id];
    engineModelMap = merged;
    if (PERSIST) { try { PERSIST({ asrEngineModels: merged }); } catch (e) {} }
  }
  return { ok: true, freedMB: Math.round(bytes / 1048576), dir };
}

// 删除原生引擎运行时（运行时本体目录）
function deleteNativeRuntime(engineId) {
  const eng = engines.engineById(engineId);
  if (!eng) return { ok: false, reason: '未知转写引擎：' + String(engineId || '') };
  if (eng.kind !== 'native') return { ok: false, reason: '该引擎不需要运行时' };
  const rid = nativeRuntimeId(eng);
  const spec = asrRuntime.runtimeSpec(rid);
  if (!spec) return { ok: false, reason: '该引擎的运行时未登记：' + rid };
  const dir = enginesDir();
  if (!dir) return { ok: false, reason: '引擎目录未就绪' };
  // 多个原生引擎共用同一份运行时（sherpa-onnx / sherpa-sensevoice 都用 sherpa-onnx）：
  // 删除前必须挡住所有共享引擎的在途下载与转写，并如实回报受影响的引擎列表（V09 自查修复）。
  const affectedEngines = engines.ENGINES.filter(x => x.kind === 'native' && nativeRuntimeId(x) === rid).map(x => x.id);
  // V09-07 自查：安装解压过程中入口文件可能先落盘，须先挡在途运行时下载
  if (affectedEngines.some(id => _engineDownloads.has('rt:' + id))) return { ok: false, reason: '运行时正在下载中，请先取消下载再删除' };
  // 就绪判定与 nativeRuntimeReady 同口径（否则「装到一半」的运行时删不掉）
  if (!nativeRuntimeReady(engineId)) return { ok: false, reason: '运行时未安装' };
  if (affectedEngines.some(engineTranscribing)) return { ok: false, reason: '有引擎正在使用该运行时转写，转写完成后再删除' };
  const target = path.join(dir, spec.dir);
  const bytes = dirBytes(target);
  try {
    fs.rmSync(target, { recursive: true, force: true });
  } catch (e) {
    return { ok: false, reason: '删除失败：' + (e && e.message || e) };
  }
  engines.clearProbeCache();
  return { ok: true, freedMB: Math.round(bytes / 1048576), dir: target, affectedEngines };
}

// 某引擎的某个模型是否已完整落盘（所有 files[] 都在且非空）
function engineModelDownloaded(engineId, modelId) {
  const eng = engines.engineById(engineId);
  if (!eng) return false;
  if (eng.kind === 'bundled') return downloaded(modelId);
  const m = (eng.models || []).find(x => x.id === modelId);
  if (!m) return false;
  const files = (m.files || []).filter(f => f && f.name);
  if (!files.length) return false;   // 无下载信息的模型（如 python 插件自管）不谎报已下载
  const dir = nativeModelPath(eng, modelId);
  return files.every(f => {
    try { const st = fs.statSync(path.join(dir, f.name)); return st.isFile() && st.size > 0; }
    catch (e) { return false; }
  });
}

// 按引擎分组的模型视图（UI 的二级选框直接用它渲染：清单 + 当前选中）
function engineModelsView() {
  const out = {};
  for (const eng of engines.ENGINES) {
    out[eng.id] = {
      id: eng.id, kind: eng.kind, label: eng.label,
      models: modelListOf(eng),
      selectedModelId: engineSelectedModel(eng.id),
    };
  }
  return out;
}

// ---- 按引擎下载模型（原生引擎：模型是一组文件 model/decoder/tokens/vad…）----
// 供应链 fail-closed：每个文件必须有可信 sha256（64 位十六进制）与至少一个 https 源，
// 否则拒绝下载（绝不「猜」哈希）。逐文件校验通过才落位；哈希不符即删残件并报错，
// 绝不留下半成品冒充模型。
async function downloadEngineModel(engineId, modelId, opts = {}) {
  const eng = engines.engineById(engineId);
  if (!eng) throw new Error('未知转写引擎：' + String(engineId || ''));
  const m = (eng.models || []).find(x => x.id === modelId);
  if (!m) throw new Error('未知模型：' + String(modelId || ''));
  const files = (m.files || []).filter(f => f && f.name);
  if (!files.length) throw new Error('该模型没有可下载的文件信息（由引擎自行管理）');
  for (const f of files) {
    if (!/^[0-9a-f]{64}$/i.test(String(f.sha256 || ''))) throw new Error('模型文件缺少可信 sha256，拒绝下载：' + f.name);
    if (!Array.isArray(f.sources) || !f.sources.filter(s => /^https:\/\//i.test(String(s || ''))).length) {
      throw new Error('模型文件缺少 https 下载源，拒绝下载：' + f.name);
    }
  }
  const dir = nativeModelPath(eng, modelId);
  fs.mkdirSync(dir, { recursive: true });
  const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : null;
  const totalBytes = files.reduce((s, f) => s + (Number(f.size) || 0), 0) || 1;
  let doneBytes = 0;
  // V09-07：支持取消（此前引擎模型下载无法取消——UI 无取消按钮、取消通道键也不匹配）
  const ctrl = new AbortController();
  const dlKey = eng.id + ':' + modelId;
  _engineDownloads.set(dlKey, ctrl);
  try {
    for (const f of files) {
      const dest = path.join(dir, f.name);
      await downloadEngineModelFile(f, dest, Object.assign({}, opts, { signal: ctrl.signal }));
      doneBytes += Number(f.size) || 0;
      if (onProgress) { try { onProgress(Math.min(99, Math.round(doneBytes / totalBytes * 100))); } catch (e) {} }
    }
  } finally {
    // V09-07 自查：按身份删除，防止取消后立刻重下时旧 Promise 的 finally 清掉新 controller
    if (_engineDownloads.get(dlKey) === ctrl) _engineDownloads.delete(dlKey);
  }
  if (onProgress) { try { onProgress(100); } catch (e) {} }
  return dir;
}

// 取消按引擎下载的模型（V09-07）。返回是否确实取消了一个进行中的下载。
function cancelEngineModelDownload(engineId, modelId) {
  const ctrl = _engineDownloads.get(engineId + ':' + modelId);
  if (!ctrl) return false;
  try { ctrl.abort(); } catch (e) {}
  return true;
}

// 单个模型文件下载：多源依次尝试（首选源失败自动切下一源）；sha256 不符即换源，
// 全部失败才报错。落盘用 .part + rename（原子），哈希不符的残件一律删除。
async function downloadEngineModelFile(f, dest, opts = {}) {
  const tmp = dest + '.part';
  const fetchImpl = opts.fetchImpl || _fetchImpl;
  const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : 120 * 1000;
  const sources = f.sources.filter(s => /^https:\/\//i.test(String(s || '')));
  const failures = [];
  for (const src of sources) {
    // V09-07：已取消则立即停止（不换下一个源继续下）；带 canceled 标记供 UI 抑制重复失败提示
    if (opts.signal && opts.signal.aborted) throw dlFetch.canceledError();
    try {
      const buf = await fetchEngineModelBytes(src, fetchImpl, timeoutMs, opts);
      if (opts.signal && opts.signal.aborted) { try { fs.unlinkSync(tmp); } catch (e) {} throw dlFetch.canceledError(); }
      const hash = crypto.createHash('sha256').update(buf).digest('hex');
      if (hash !== String(f.sha256).toLowerCase()) {
        try { fs.unlinkSync(tmp); } catch (e) {}
        throw new Error('SHA-256 校验失败（下载源内容与官方文件不一致）');
      }
      fs.writeFileSync(tmp, buf);
      try { fs.renameSync(tmp, dest); }
      catch (e) { try { fs.unlinkSync(tmp); } catch (e2) {} throw e; }
      return dest;
    } catch (e) {
      try { if (fs.existsSync(tmp)) fs.unlinkSync(tmp); } catch (e2) {}
      if (opts.signal && opts.signal.aborted) throw dlFetch.canceledError();
      if (e && e.canceled) throw e;
      failures.push({ src, err: e });
    }
  }
  const err = new Error('模型文件下载失败：' + f.name + '（'
    + failures.map(x => String(x.src).replace(/^https:\/\/[^/]+/, '') + '：' + (x.err && x.err.message || x.err)).join('；') + '）');
  throw err;
}

// 取字节：优先注入 fetch（生产走 session fetch，吃用户/系统代理；单测注入假 fetch），
// 否则 https.get 直连（逐跳 SSRF 校验）。两条路径都只取 https 源。
// 实现与引擎运行时下载共用（app/lib/dl_fetch.js），口径一致。
async function fetchEngineModelBytes(url, fetchImpl, timeoutMs, opts = {}) {
  return dlFetch.fetchBytes(url, Object.assign({}, opts, { fetchImpl, timeoutMs }));
}
function anyModel() {
  // 优先用户指定的默认模型；未指定（或指定的没下载）时按声明顺序取第一个已下载的
  if (activeModelId && downloaded(activeModelId)) return activeModelId;
  const d = MODELS.find(m => downloaded(m.id));
  return d ? d.id : null;
}
function getActive() { return activeModelId; }
function setActive(id) {
  if (!id) { activeModelId = null; return true; }
  if (!MODELS.some(m => m.id === id)) return false;
  if (!downloaded(id)) return false;
  activeModelId = id;
  if (PERSIST) { try { PERSIST({ asrModel: id }); } catch (e) {} }
  return true;
}
function restoreActive(id) { if (id && MODELS.some(m => m.id === id) && downloaded(id)) activeModelId = id; }
// V08-01 遗留：模型下载目录热切换（只换 MODELS_DIR，不重跑 configure，避免清掉 activeModelId/引擎选择）
function setModelsDir(dir) { if (typeof dir === 'string' && dir.trim()) MODELS_DIR = dir.trim(); }
function modelsDir() { return MODELS_DIR; }
// 当前是否忙着转写/下模型（切换模型目录前检查：模型文件被占用/在途任务会失败）
function busyReason() {
  if (Object.keys(activeDownloads).length) return '正在下载模型';
  if (_queueBusy > 0) return '转写队列还有任务';
  for (const n of _modelInUse.values()) if (n > 0) return '正在转写';
  return '';
}

// 删除已下载的模型文件，释放磁盘。使用中的模型不允许删（先切换到别的模型）——
// 否则转写队列跑到一半模型文件没了，报错比拦截难看得多。
function deleteModel(id) {
  const m = MODELS.find(x => x.id === id);
  if (!m) return { ok: false, reason: '未知模型' };
  if (!downloaded(id)) return { ok: false, reason: '该模型未下载' };
  if (activeModelId === id) return { ok: false, reason: '该模型正在使用中，请先切换到其他模型' };
  if ((_modelInUse.get(id) || 0) > 0) return { ok: false, reason: '该模型正在转写中，转写完成后再删除' };
  if (_queueBusy > 0 && anyModel() === id) return { ok: false, reason: '转写队列还有待转文件且该模型是当前实际使用的模型（未显式设默认时按顺序回退），队列清空或切换默认模型后再删除' };
  try {
    const sizeMB = Math.round(fs.statSync(modelPath(id)).size / 1048576);
    fs.unlinkSync(modelPath(id));
    return { ok: true, freedMB: sizeMB };
  } catch (e) {
    return { ok: false, reason: '删除失败：' + e.message };
  }
}

// 模型完整性：MODELS.sha256 为 ggerganov/whisper.cpp 官方文件 SHA-256
// （HF Xet pointer 公示值，2026-12-12 核对）。镜像只作传输，哈希不符
// 一律丢弃——旧实现只看体积，镜像投毒/同体积坏模型会被当好模型装上。
function verifyModelFile(id, file) {
  const m = MODELS.find(x => x.id === id);
  if (!m || !m.sha256) return Promise.resolve(false);
  return new Promise(resolve => {
    const h = crypto.createHash('sha256');
    const rs = fs.createReadStream(file);
    rs.on('data', c => h.update(c));
    rs.on('error', () => resolve(false));
    rs.on('end', () => resolve(h.digest('hex') === m.sha256));
  });
}

// 模型下载大小上限（bug hunt P2 安全③）：声明体积 ×1.2 + 16MB 余量。
// 旧实现无上限——镜像/重定向目标可无限灌数据撑爆磁盘（哈希校验在下完
// 后才判，救不了已写满的盘）。超限即掐断并删 .part。
function modelMaxBytes(m) { return Math.ceil(m.sizeMB * 1024 * 1024 * 1.2) + 16 * 1024 * 1024; }

// 主进程注入的真实 fetch（lib/session_fetch：net.request+专用 session，
// 吃用户代理设置+系统代理，与引擎/更新通道同一注入点，见 main.js
// applyEngineDownloadProxy）。旧实现 https.get 直连——不吃代理，国内
// 用户配了代理模型照样直连 HF 慢/挂，且本地 DNS 闸在 Clash fake-ip
// （198.18/15）环境误杀。走注入 fetch 时连接由 Chromium/代理建立，
// guard 只留协议/userinfo/字面量闸（skipDns，fake-ip 不误杀）；无注入
// （纯 Node/单测）回退 https.get 直连，DNS 全校验+钉 IP 不变。
// asr.js 保持纯 Node 可测：Electron 依赖只经 configure({fetchImpl}) /
// setFetchImpl 注入，模块本身不 require electron。
let _fetchImpl = null;
function setFetchImpl(fn) { _fetchImpl = typeof fn === 'function' ? fn : null; }

// 下载模型（content-length + chunk 计数报进度，onProgress(0-100)）；支持中途取消（#21，见 cancelDownload）
// 自动切换（2026-12-15 补齐三通道之外的漏网）：首选源（用户 setMirror
// 选的）连接错误/HTTP 非 200/超时/校验失败/不完整/超大小上限时自动切
// 另一源重试，用户不用手动换；两源都失败才报错并说清两源都试过。
// 取消不触发切换；SSRF 闸拒绝（重定向到内网等）不切换——那是源在
// 往内网引，换源重试只会再发一次请求，立即停。
// 镜像只供字节：sha256 锚（MODELS.sha256 官方值）、大小上限、.part
// 清理、取消语义在两条传输路径（注入 fetch / https.get 直连）一致。
// opts.transport（https.get 形态）/fetchImpl/lookupImpl/maxBytes/
// timeoutMs 仅供单测注入；生产走注入 fetch（代理）或 https.get 直连。
async function downloadModel(id, onProgress, opts = {}) {
  const m = MODELS.find(x => x.id === id);
  if (!m) throw new Error('未知模型');
  if (downloaded(id)) {
    // 存量模型也验哈希：旧版无哈希时期装上的坏/投毒模型在此自愈重下
    if (await verifyModelFile(id, modelPath(id))) return modelPath(id);
    try { fs.unlinkSync(modelPath(id)); } catch (e) {}
    if (activeModelId === id) activeModelId = null;
  }
  fs.mkdirSync(MODELS_DIR, { recursive: true });
  const tmp = modelPath(id) + '.part';
  const maxBytes = opts.maxBytes > 0 ? opts.maxBytes : modelMaxBytes(m);
  const timeoutMs = opts.timeoutMs > 0 ? opts.timeoutMs : 60 * 1000;
  const fetchImpl = opts.transport ? null : (opts.fetchImpl || _fetchImpl);
  // 首选源在前、另一源兜底；setMirror 的选择仍是首选，不被自动切换改写
  const preferred = MIRRORS.find(x => x.id === mirror) || MIRRORS[0];
  const sources = [preferred, ...MIRRORS.filter(x => x.id !== preferred.id)];
  // 取消支持（#21）：登记活跃下载，cancelDownload 据此中止当前尝试并清理 .part
  const rec = { tmp, req: null, out: null, ctrl: null, cancelled: false, done: false, _rejectCancel: null };
  activeDownloads[id] = rec;
  const cancelPromise = new Promise((_, reject) => { rec._rejectCancel = reject; });
  cancelPromise.catch(() => {});   // 无取消时不留 unhandled rejection
  const failures = [];
  try {
    for (let i = 0; i < sources.length; i++) {
      if (rec.cancelled) throw new Error('已取消');
      if (i > 0 && onProgress) { try { onProgress(0); } catch (e) {} }   // 切源进度归零，不假装续上
      try {
        const p = await Promise.race([
          attemptDownload(sources[i].base + m.file),
          cancelPromise,
        ]);
        rec.done = true;
        return p;
      } catch (e) {
        if (rec.cancelled || (e && e.message === '已取消')) throw new Error('已取消');
        failures.push({ src: sources[i], err: e });
        // SSRF 闸拒绝等不可重试错误立即停，不切源再发请求
        if (!e || e._retryable === false || i === sources.length - 1) break;
      }
    }
  } finally {
    if (activeDownloads[id] === rec) delete activeDownloads[id];
  }
  if (failures.length === 1) throw failures[0].err;
  throw new Error('模型下载失败（已自动尝试两个下载源）：'
    + failures.map(f => f.src.label + '：' + f.err.message).join('；'));

  // 单源尝试：成功 resolve 模型路径；失败 reject 带 _retryable 标记的
  // 错误，且 reject 前已销毁请求/写出流并清 .part（切源不与旧流抢文件，
  // Windows 打开中删不掉的问题在 cleanup 里等 close 解决）。
  function attemptDownload(startUrl) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const cleanup = async () => {
        const out = rec.out;
        try { if (out && !out.closed) out.destroy(); } catch (e) {}
        if (out && !out.closed) {
          await Promise.race([
            new Promise(r => out.once('close', r)),
            new Promise(r => setTimeout(r, 2000)),   // 病态不 close 不许挂死切源
          ]);
        }
        // 断点续传（2026-12-18）：失败不清残件——.part 留给下次 Range 续传
        // （1.5GB 模型整包重来在慢源上永远凑不齐超时窗口）。损坏残件由响应
        // 判定截断/重置；用户取消走 cancelDownload 清 .part。
      };
      const fail = (e, retryable = true) => {
        if (settled) return;
        settled = true;
        const err = e instanceof Error ? e : new Error(String(e));
        if (rec.cancelled) { err.message = '已取消'; err._retryable = false; }
        else err._retryable = retryable;
        cleanup().then(() => reject(err), () => reject(err));
      };
      const succeed = () => { if (!settled) { settled = true; resolve(modelPath(id)); } };
      const capError = () => new Error('模型下载超过大小上限（' + Math.round(maxBytes / 1048576) + 'MB），已中止——下载源异常');
      // 正文落盘完成后的完整性判定（两条传输路径共用）：不完整/哈希
      // 不符都是源的问题，可切源；通过才 rename，半成品绝不冒充模型。
      const finishBody = (total, got, hash) => {
        if (rec.cancelled) return fail(new Error('已取消'), false);
        if (total && got < total * 0.98) {
          return fail(new Error(`下载不完整（${Math.round(got / 1048576)}MB / ${Math.round(total / 1048576)}MB）`));
        }
        if (m.sha256 && hash.digest('hex') !== m.sha256) {
          // P1 修复（2026-12-19）：哈希不符的坏残件必须删除——旧实现只 fail 不删，整尺寸坏 .part
          // 留盘后每次重试 416 分支都重新复核同一坏文件，永久失败（文案说「已丢弃」却没丢）。
          try { fs.unlinkSync(tmp); } catch (e) {}
          return fail(new Error('模型 SHA-256 校验失败（下载源内容与官方模型不一致），已丢弃'));
        }
        try { fs.renameSync(tmp, modelPath(id)); } catch (e) { return fail(e, false); }
        rec.done = true;   // 已安装：此后 cancelDownload 不得谎报取消成功
        succeed();
      };
      const report = (got, total, last) => {
        if (!total || !onProgress || rec.cancelled) return last;
        const pct = Math.floor(got / total * 100);
        if (pct !== last) { try { onProgress(pct); } catch (e) {} return pct; }
        return last;
      };

      // 断点续传（2026-12-18）：读上次失败留下的 .part 残件——已收字节数 +
      // 前缀 sha256（分块读，1.5GB 秒级）。本轮请求带 Range 续传；源支持
      // Range（206）且起始位与残件吻合才续，回 200（不支持 Range）或 416
      // （残件与源内容长度不符）时作废残件全量重下。哈希从残件前缀接续，
      // 最终仍过 m.sha256 全量闸——坏残件续出来的包落位前必被拦下。
      const readPartState = () => {
        try {
          const st = fs.statSync(tmp);
          if (!st.size) return null;
          const h = crypto.createHash('sha256');
          const fd = fs.openSync(tmp, 'r');
          try {
            const buf = Buffer.alloc(1024 * 1024);
            let off = 0;
            while (off < st.size) {
              const n = fs.readSync(fd, buf, 0, Math.min(buf.length, st.size - off), off);
              if (!n) break;
              h.update(buf.subarray(0, n));
              off += n;
            }
          } finally { fs.closeSync(fd); }
          return { size: st.size, hash: h };
        } catch (e) { return null; }
      };
      let resume = readPartState();

      if (fetchImpl) {
        // 注入 fetch 路径（生产：session_fetch 吃用户/系统代理，含带
        // 账密代理与 407 回退，口径与引擎通道一致）：逐跳 guard 只留
        // 字面量闸（skipDns，fake-ip 不误杀；不传 lookupImpl——代理
        // 路径不做本地 DNS 判定）。fetch 本身抛的错标记 _netErr 可
        // 切源；guard/重定向超限抛的错无标记，不可重试立即停。
        const ctrl = new AbortController();
        rec.ctrl = ctrl;
        let timedOut = false;
        let stallTimer = null;
        const armStall = () => {
          if (stallTimer) clearTimeout(stallTimer);
          stallTimer = setTimeout(() => { timedOut = true; try { ctrl.abort(); } catch (e) {} }, timeoutMs);
        };
        const netFetch = async (u, init) => {
          try { return await fetchImpl(u, init); }
          catch (e) { if (e && typeof e === 'object') e._netErr = true; throw e; }
        };
        (async () => {
          armStall();   // 连接/响应头阶段同样受停滞超时约束
          let res;
          try {
            const hdrs = { 'User-Agent': 'Mozilla/5.0' };
            if (resume && resume.size > 0) hdrs.Range = 'bytes=' + resume.size + '-';
            res = await netguard.fetchManualRedirect(netFetch, startUrl,
              { headers: hdrs, signal: ctrl.signal },
              { guard: true, skipDns: true, maxRedirects: 5 });
          } catch (e) {
            if (stallTimer) clearTimeout(stallTimer);
            if (timedOut) return fail(new Error('下载超时（网络不稳）'));
            return fail(e, !!(e && e._netErr) || /重定向次数过多/.test(String(e && e.message)));
          }
          // 断点续传判定：206=源吃下 Range 且起始位吻合→追加续传；200=源
          // 不支持 Range→残件作废全量重下；416=残件超出源内容长度（恰为
          // 全量时直接落位，否则重置）。哈希/进度都从续传点接续。
          if (res.status !== 200 && res.status !== 206 && res.status !== 416) {
            if (stallTimer) clearTimeout(stallTimer);
            try { if (res.body && res.body.cancel) await res.body.cancel(); } catch (e) {}
            return fail(new Error('下载失败 HTTP ' + res.status));
          }
          let total = parseInt(res.headers.get('content-length') || '0', 10) || 0;
          let append = false;
          if (res.status === 206) {
            const cr = /^bytes (\d+)-\d+\/(\d+)$/i.exec(String(res.headers.get('content-range') || ''));
            if (!cr || !resume || Number(cr[1]) !== resume.size) {
              if (stallTimer) clearTimeout(stallTimer);
              try { if (res.body && res.body.cancel) await res.body.cancel(); } catch (e) {}
              try { fs.unlinkSync(tmp); } catch (e) {} resume = null;   // 对不上：残件重置，下次全新
              return fail(new Error('续传起始位与残件不符（HTTP 206 content-range 异常），已重置'));
            }
            total = Number(cr[2]); append = true;
          } else if (res.status === 416) {
            const cr4 = /^bytes \*\/(\d+)$/i.exec(String(res.headers.get('content-range') || ''));
            if (resume && cr4 && Number(cr4[1]) === resume.size) {   // 残件恰为全量：直接落位
              return finishBody(Number(cr4[1]), resume.size, resume.hash);
            }
            try { fs.unlinkSync(tmp); } catch (e) {} resume = null;
            return fail(new Error('残件与源内容长度不符（HTTP 416），已重置'));
          } else if (resume && resume.size) {
            try { fs.truncateSync(tmp, 0); } catch (e) {} resume = null;   // 源不支持 Range：残件作废
          }
          if (total > maxBytes) {
            if (stallTimer) clearTimeout(stallTimer);
            try { if (res.body && res.body.cancel) await res.body.cancel(); } catch (e) {}
            return fail(capError());
          }
          const out = fs.createWriteStream(tmp, { flags: append ? 'a' : 'w' });
          rec.out = out;
          out.on('error', e => { if (stallTimer) clearTimeout(stallTimer); fail(e, false); });
          const hash = append ? resume.hash : crypto.createHash('sha256');
          let got = append ? resume.size : 0, last = -1;
          try {
            for await (const c of res.body) {
              if (rec.cancelled || settled) { try { ctrl.abort(); } catch (e) {} break; }
              armStall();
              const buf = Buffer.isBuffer(c) ? c : Buffer.from(c);
              got += buf.length;
              if (got > maxBytes) {
                if (stallTimer) clearTimeout(stallTimer);
                try { if (res.body && res.body.cancel) res.body.cancel().catch(() => {}); } catch (e) {}
                try { ctrl.abort(); } catch (e) {}
                return fail(capError());
              }
              hash.update(buf);
              last = report(got, total, last);
              if (!out.write(buf)) {
                // 写盘背压：暂停网络数据事件防 1.5GB 模型整包缓冲进内存
                try { if (res.body.pause) res.body.pause(); } catch (e) {}
                await new Promise(r => { out.once('drain', r); out.once('close', r); });
                try { if (res.body.resume) res.body.resume(); } catch (e) {}
              }
            }
          } catch (e) {
            if (stallTimer) clearTimeout(stallTimer);
            if (timedOut) return fail(new Error('下载超时（网络不稳）'));
            return fail(e);
          }
          if (stallTimer) clearTimeout(stallTimer);
          if (rec.cancelled || settled) return fail(new Error('已取消'), false);
          out.end(() => out.close(() => { if (!settled) finishBody(total, got, hash); }));   // 等 fd 关闭再 rename（Windows 打开中改名会 EPERM）
        })().catch(e => fail(e));
        return;
      }

      // https.get 直连路径（无注入 fetch / 单测注入 opts.transport）：
      // 每跳 SSRF 校验+钉 IP，302 到内网不跟；注入假 transport 时
      // skipDns（根本不连网），lookupImpl 注入时照常做 DNS 判定。
      const go = (u, redirectLeft) => {
        netguard.guardHttpsHop(u, { skipDns: !!opts.transport, lookupImpl: opts.lookupImpl }).then(g => {
          if (settled || rec.cancelled) return;
          const transport = opts.transport || https.get;
          const reqOpts = {};
          if (resume && resume.size > 0) reqOpts.headers = { Range: 'bytes=' + resume.size + '-' };   // 断点续传
          if (g.addrs) reqOpts.lookup = netguard.pinnedLookup(g.addrs);
          let req;
          try {
            req = transport(g.url, reqOpts, res => {
              if (settled || rec.cancelled) { res.resume(); return; }   // 取消与 response 到达竞态
              rec.req = req;
              res.on('error', e => fail(e));   // 网络半途断开不再变未捕获异常
              if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectLeft > 0) {
                res.resume();
                return go(urlMod.resolve(u, res.headers.location), redirectLeft - 1);   // 相对重定向也兜住
              }
              // 断点续传判定（与 fetch 路径同口径）：206 续 / 200 残件作废 /
              // 416 判全量。哈希/进度从续传点接续，最终仍过 m.sha256 全量闸。
              const stc = res.statusCode;
              if (stc !== 200 && stc !== 206 && stc !== 416) { res.resume(); return fail(new Error('下载失败 HTTP ' + stc)); }
              let total = parseInt(res.headers['content-length'] || '0', 10) || 0;
              let append = false;
              if (stc === 206) {
                const cr = /^bytes (\d+)-\d+\/(\d+)$/i.exec(String(res.headers['content-range'] || ''));
                if (!cr || !resume || Number(cr[1]) !== resume.size) { res.resume(); try { fs.unlinkSync(tmp); } catch (e2) {} resume = null; return fail(new Error('续传起始位与残件不符（HTTP 206 content-range 异常），已重置')); }
                total = Number(cr[2]); append = true;
              } else if (stc === 416) {
                const cr4 = /^bytes \*\/(\d+)$/i.exec(String(res.headers['content-range'] || ''));
                if (resume && cr4 && Number(cr4[1]) === resume.size) { res.resume(); return finishBody(Number(cr4[1]), resume.size, resume.hash); }
                res.resume(); try { fs.unlinkSync(tmp); } catch (e2) {} resume = null;
                return fail(new Error('残件与源内容长度不符（HTTP 416），已重置'));
              } else if (resume && resume.size) {
                try { fs.truncateSync(tmp, 0); } catch (e2) {} resume = null;   // 源不支持 Range：残件作废
              }
              if (total > maxBytes) { res.resume(); return fail(capError()); }   // 声明即超限，不等正文
              const out = fs.createWriteStream(tmp, { flags: append ? 'a' : 'w' });
              rec.out = out;
              let got = append ? resume.size : 0, last = -1;
              const hash = append ? resume.hash : crypto.createHash('sha256');
              res.on('data', c => {
                if (settled || rec.cancelled) return;   // 取消后忽略缓冲区迟到数据/进度
                got += c.length;
                if (got > maxBytes) {   // 流式超限掐断（无 content-length 也挡）
                  try { req.destroy(); } catch (e) {}
                  fail(capError());
                  return;
                }
                hash.update(c);
                last = report(got, total, last);
              }).pipe(out);
              out.on('finish', () => {
                if (settled || rec.cancelled) return;   // 取消后即使 finish 已排队，也不能 rename 半成品
                out.close(() => { if (!settled) finishBody(total, got, hash); });
              });
              out.on('error', e => fail(e, false));
            });
          } catch (e) { return fail(e); }
          rec.req = req;
          req.on('error', e => fail(e));
          if (req.setTimeout) req.setTimeout(timeoutMs, () => {
            try { req.destroy(new Error('下载超时（网络不稳）')); } catch (e) { fail(new Error('下载超时（网络不稳）')); }
          });
        }).catch(e => fail(e, !!(e && (e.code === 'DNS_TIMEOUT' || /DNS 无解析结果/.test(String(e.message))))));   // guard 安全拒绝（内网/非 https/userinfo/DNS 内网）不切源；DNS 超时/无结果是网络问题可切源
      };
      go(startUrl, 5);
    });
  }
}

// #21：取消模型下载——中止当前尝试（fetch abort / https 请求销毁）、
// 关闭写出流、删除 .part 残件；取消不触发自动切源（downloadModel
// 据 rec.cancelled 立即以「已取消」结算）。
async function cancelDownload(id) {
  const rec = activeDownloads[id];
  if (!rec || rec.done) return false;   // 未在下载中（已完成 / 未开始 / 已取消）
  rec.cancelled = true;
  if (rec._rejectCancel) rec._rejectCancel(new Error('已取消'));   // 先结算：切源循环据此停，不再发下一源请求
  try { if (rec.ctrl) rec.ctrl.abort(); } catch (e) {}
  try { if (rec.req) rec.req.destroy(); } catch (e) {}   // 断开当前网络请求
  // Windows 不允许删除仍打开的文件；等写出流关闭后再清 .part，防止取消失败留半截文件
  if (rec.out && !rec.out.closed) {
    try {
      const closed = new Promise(resolve => rec.out.once('close', resolve));
      rec.out.destroy();   // 停止写出（避免半截数据继续落盘）
      await Promise.race([closed, new Promise(r => setTimeout(r, 2000))]);
    } catch (e) {}
  }
  try { if (rec.tmp && fs.existsSync(rec.tmp)) fs.unlinkSync(rec.tmp); } catch (e) {}
  if (activeDownloads[id] === rec) delete activeDownloads[id];
  return true;
}

// 字幕优先：已有任意字幕（官方语言后缀 .zh-Hans.srt/.en.srt、转写产物 .srt、双语产物）时
// 自动转写应跳过，省 CPU。手动转写走 force，不受此限（用户明确要求重转）。
function subtitlePath(mediaPath) { return String(mediaPath).replace(/\.[^.]+$/, '') + '.srt'; }
function hasSubtitle(mediaPath) { return subtitles.hasSubtitle(mediaPath); }
function findSubtitle(mediaPath) { return subtitles.findSubtitle(mediaPath); }
function shouldSkipAutoTranscribe(mediaPath, opts = {}) { return !opts.force && hasSubtitle(mediaPath); }

// 转写超时按媒体时长估算：max(30 分钟, 时长×2)，上限 4 小时；时长未知回退 30 分钟。
function transcribeTimeoutMs(durationSec) {
  const d = Number(durationSec);
  if (!isFinite(d) || d <= 0) return 30 * 60 * 1000;
  return Math.min(4 * 3600 * 1000, Math.max(30 * 60 * 1000, Math.round(d * 2 * 1000)));
}

// 低优先级运行子进程：os.setPriority 跨平台（Win BELOW_NORMAL / POSIX nice+10），
// 失败（权限/平台不支持）保持原样，不阻塞转写。
function applyLowPriority(child, osImpl) {
  const o = osImpl || os;
  try {
    if (child && child.pid && o.setPriority && o.constants && o.constants.priority) {
      o.setPriority(child.pid, o.constants.priority.PRIORITY_BELOW_NORMAL);
      return true;
    }
  } catch (e) { /* 降优先级失败不影响转写 */ }
  return false;
}

// 读媒体时长（秒）：优先 ffprobe，缺失时 ffmpeg -i 解析 Duration 行；都失败返回 null。
function probeDurationSec(mediaPath) {
  return new Promise(resolve => {
    const ffprobe = pickEngine(exe('ffprobe'));
    const useProbe = fs.existsSync(ffprobe);
    const cmd = useProbe ? ffprobe : pickEngine(exe('ffmpeg'));
    const args = useProbe
      ? ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', mediaPath]
      : ['-i', mediaPath];
    let out = '', done = false;
    const finish = v => { if (!done) { done = true; resolve(v); } };
    let child;
    try { child = procreg.register(spawn(cmd, args, { windowsHide: true })); } catch (e) { return finish(null); }
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} finish(null); }, 15 * 1000);
    child.stdout.on('data', d => { if (out.length < 65536) out += d; });   // P3 stdout 上限
    child.stderr.on('data', d => { if (out.length < 65536) out += d; });
    child.on('error', () => { clearTimeout(timer); finish(null); });
    child.on('close', () => {
      clearTimeout(timer);
      if (useProbe) {
        const v = parseFloat(String(out).trim());
        return finish(isFinite(v) && v > 0 ? v : null);
      }
      const m = /Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/.exec(out);
      finish(m ? (+m[1]) * 3600 + (+m[2]) * 60 + parseFloat(m[3]) : null);
    });
  });
}

// 转写串行队列（可暂停/取消待转项）：run(item, setProgress) 执行单项，
// onChange(state) 在入队/开始/进度/完成/取消/暂停时回调，供 IPC 暴露状态。
function createTranscribeQueue(run, onChange, opts = {}) {
  const pending = [];
  let current = null, paused = false, seq = 0, pumping = false;
  // P2（第五批）：队列去重+持久化。旧实现同文件可重复入队连转两遍，重启后
  // 待转清单全丢（自动转写靠任务对账部分补，手动/批量入队直接消失）。
  const persistFile = opts && opts.persistFile ? String(opts.persistFile) : null;
  const keyOf = p => { const r = path.resolve(String(p || '')); return process.platform === 'win32' ? r.toLowerCase() : r; };
  const persist = () => {
    if (!persistFile) return;
    try {
      const items = [...(current ? [current] : []), ...pending].map(i => ({ mediaPath: i.mediaPath, source: i.source }));
      const tmp = persistFile + '.tmp-' + process.pid;
      fs.mkdirSync(path.dirname(persistFile), { recursive: true });
      fs.writeFileSync(tmp, JSON.stringify({ paused, items }));
      fs.renameSync(tmp, persistFile);   // 原子落盘，崩溃不留半截 JSON
    } catch (e) {}
  };
  const snapshot = () => ({
    paused,
    pendingCount: pending.length,
    pending: pending.map(i => ({ id: i.id, mediaPath: i.mediaPath, name: path.basename(i.mediaPath), source: i.source })),
    current: current ? { id: current.id, mediaPath: current.mediaPath, name: path.basename(current.mediaPath), source: current.source, pct: current.pct, phase: current.phase, startedAt: current.startedAt || null,
      etaSec: (current.startedAt && current.pct > 2 && current.pct < 100) ? Math.round((Date.now() - current.startedAt) / current.pct * (100 - current.pct) / 1000) : null } : null,
  });
  const emit = () => { if (onChange) /* persist 不挂 emit：进度回调高频，写盘只在队列结构变化时 */ { try { onChange(snapshot()); } catch (e) {} } };
  async function pump() {
    if (pumping) return;
    pumping = true;
    try {
      while (!paused && pending.length) {
        current = pending.shift();
        current.status = 'running';
        current.startedAt = Date.now();
        persist();   // current 也落盘：重启后这条重新入队
        emit();
        try {
          const r = await run(current, (pct, phase) => {
            if (pct != null) current.pct = pct;
            if (phase) current.phase = phase;
            emit();
          });
          current._resolve(r);
        } catch (e) { current._reject(e); }
        _queueBusy = Math.max(0, _queueBusy - 1);
        current = null;
        persist();
        emit();
      }
    } finally { pumping = false; }
  }
  // 启动恢复：上次未转完的（current+pending）重新入队；文件已不存在的跳过不报错
  if (persistFile) {
    try {
      const saved = JSON.parse(fs.readFileSync(persistFile, 'utf-8'));
      paused = !!saved.paused;
      const seenKeys = new Set();
      for (const it of (Array.isArray(saved.items) ? saved.items : [])) {
        if (!it || typeof it.mediaPath !== 'string' || !it.mediaPath) continue;
        const k = keyOf(it.mediaPath);
        if (seenKeys.has(k) || !fs.existsSync(it.mediaPath)) continue;
        seenKeys.add(k);
        _queueBusy++;
        const item = { id: ++seq, mediaPath: it.mediaPath, source: it.source || 'task', status: 'pending', pct: null, phase: null };
        item._promise = new Promise((resolve, reject) => { item._resolve = resolve; item._reject = reject; });
        item._promise.catch(() => {});   // 恢复项无人等待，防 unhandled rejection
        pending.push(item);
      }
    } catch (e) { /* 无文件/坏 JSON：空队列起步 */ }
    if (pending.length) { emit(); pump(); }
  }
  return {
    enqueue(mediaPath, source) {
      const src = source || 'task';
      const key = keyOf(mediaPath);
      // 去重：待转中同文件直接合流（手动 force 合流时升级 source，保留重转语义）；
      // 正在转的同文件自动请求合流，手动请求另排一轮（当前轮可能因已有字幕被跳过）
      const dupPending = pending.find(i => keyOf(i.mediaPath) === key);
      if (dupPending) {
        if (src === 'manual' && dupPending.source !== 'manual') { dupPending.source = 'manual'; persist(); emit(); }
        return { id: dupPending.id, promise: dupPending._promise, duplicate: true };
      }
      if (current && keyOf(current.mediaPath) === key && src !== 'manual') {
        return { id: current.id, promise: current._promise, duplicate: true };
      }
      _queueBusy++;
      const item = { id: ++seq, mediaPath, source: src, status: 'pending', pct: null, phase: null };
      item._promise = new Promise((resolve, reject) => { item._resolve = resolve; item._reject = reject; });
      pending.push(item);
      persist();
      emit();
      pump();
      return { id: item.id, promise: item._promise };
    },
    cancel(id) {
      const i = pending.findIndex(x => x.id === id);
      if (i < 0) return false;   // 正在转的不取消（whisper 无安全中断点），只取消待转项
      const [item] = pending.splice(i, 1);
      _queueBusy = Math.max(0, _queueBusy - 1);
      item._resolve({ cancelled: true });
      persist();
      emit();
      return true;
    },
    setPaused(v) { paused = !!v; persist(); emit(); if (!paused) pump(); return paused; },
    state: snapshot,
  };
}

// P2：转写产物隔离安装。whisper 先写临时区（tmpBase），成功后才安装到媒体同目录；
// 覆盖已有字幕（官方/手动）前先备份为 <文件>.bak-<时间戳>，绝不无备份覆盖；
// 失败/超时只清临时产物，已有字幕原样不动（部分字幕不得冒充完整）。
function cleanupPartialOutputs(tmpBase) {
  for (const ext of ['.srt', '.txt', '.words.json']) { try { fs.unlinkSync(tmpBase + ext); } catch (e) {} }
}
// 启动兜底清理：进程被强杀/崩溃/断电时子进程 close 回调不会跑，asr-models 顶层会残留
// tmp-<stamp>.wav（内置/插件路径的提取 wav）与 tmp-asr-<stamp>*（临时字幕产物）。
// 实测真实用户目录残留 7 个 wav 共 ~165MB（最早 10-31）。只清 MODELS_DIR 顶层、只认这两类
// 临时命名（不动模型/插件/其它文件），启动阶段没有在途转写可全删；失败不抛。
function cleanupTempFiles() {
  const out = { removed: 0, failed: 0, bytes: 0 };
  if (!MODELS_DIR) return out;
  let names = [];
  try { names = fs.readdirSync(MODELS_DIR); } catch (e) { return out; }
  for (const n of names) {
    // V08-01 遗留修复：插件转写用 Date.now()+'-'+base36 戳（含字母），旧正则只认数字把这类 wav 漏了；
    // 说话人分离临时件 tmp-diar-*.wav/.speakers.json 也从未清。三类统一按前缀/通配识别。
    if (!/^tmp-\d[\w-]*\.wav$/i.test(n) && !/^tmp-asr-/i.test(n) && !/^tmp-diar-/i.test(n)) continue;
    const p = path.join(MODELS_DIR, n);
    try {
      const st = fs.statSync(p);
      if (!st.isFile()) continue;
      fs.unlinkSync(p);
      out.removed++; out.bytes += Number(st.size) || 0;
    } catch (e) { out.failed++; }
  }
  return out;
}
// V08-03b 词级时间戳产物（可选增强）：校验 v1 + words 数组 + 每条 [startMs,endMs,word] 合法
function validateWordsFile(file) {
  let j; try { j = JSON.parse(fs.readFileSync(file, 'utf-8')); } catch (e) { return { ok: false, count: 0 }; }
  if (!j || j.v !== 1 || !Array.isArray(j.words) || !j.words.length) return { ok: false, count: 0 };
  let count = 0;
  for (const w of j.words) {
    if (!Array.isArray(w) || w.length < 3) continue;
    const s = Number(w[0]), e = Number(w[1]);
    if (!Number.isFinite(s) || !Number.isFinite(e) || s < 0 || e < s || typeof w[2] !== 'string' || !w[2]) continue;
    count++;
  }
  return { ok: count > 0, count };
}
// P2（第五批）：产物有效性校验——whisper 退出码 0 不等于有字幕（无语音/引擎异常
// 会产出空文件或不产文件），旧实现照样报成功、空 srt 覆盖好字幕。
function validateTranscribeOutputs(tmpBase) {
  const srt = tmpBase + '.srt';
  let text = '';
  try { text = fs.readFileSync(srt, 'utf-8'); } catch (e) { return { ok: false, reason: '转写未产出字幕文件（无语音或引擎异常），已有字幕未动' }; }
  if (!text.trim() || !text.includes('-->')) {
    return { ok: false, reason: '转写产物为空（无语音或引擎异常），已有字幕未动' };
  }
  return { ok: true };
}
function installTranscribeOutputs(tmpBase, base) {
  // P3 夜审计持久化⑧：txt/srt 成对一致性——旧实现 txt 先装、srt 后装，
  // srt 安装失败时新 txt 已配旧 srt；txt 缺失/为空时旧 txt 与新 srt
  // 配对，文稿检索与字幕内容不一致。现：①txt 缺失/为空由 srt 派生
  // 纯文本补齐；②两件先 staging 到目标同目录 tmp + 备份旧件，再成对
  // rename，任一失败回滚已装件（有备份恢复备份、无备份移除新件）。
  const srtSrc = tmpBase + '.srt', txtSrc = tmpBase + '.txt';
  const readTrim = f => { try { return fs.readFileSync(f, 'utf-8'); } catch (e) { return null; } };
  const srtText = readTrim(srtSrc);
  const txtText = readTrim(txtSrc);
  if (srtText && srtText.trim() && (!txtText || !txtText.trim())) {
    const derived = srtText.split(/\r?\n/)
      .filter(l => l.trim() && !/^\d+$/.test(l.trim()) && !l.includes('-->'))
      .join('\n') + '\n';
    if (derived.trim()) { try { fs.writeFileSync(txtSrc, derived); } catch (e) {} }
  }
  const plan = [];
  for (const ext of ['.txt', '.srt', '.words.json']) {
    const src = tmpBase + ext, dest = base + ext;
    if (ext === '.words.json') {
      // V08-03b：词级时间戳是可选增强产物——缺失/非法不阻断转写安装（其他引擎不产此文件）
      const wv = validateWordsFile(src);
      if (!wv.ok) { try { if (fs.existsSync(src)) fs.unlinkSync(src); } catch (e) {} continue; }
    } else {
      const text = readTrim(src);
      if (!text || !text.trim()) { try { fs.unlinkSync(src); } catch (e) {} continue; }   // 空产物绝不覆盖已有文件
    }
    plan.push({ ext, src, dest, tmpDest: dest + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8), bak: null, hadDest: fs.existsSync(dest), installed: false });
  }
  const backups = [];
  const installed = {};
  const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
  try {
    // staging + 备份：此阶段失败目标文件原样不动
    for (const it of plan) {
      fs.copyFileSync(it.src, it.tmpDest);
      if (it.hadDest) {
        let same = false;
        try { same = fs.readFileSync(it.dest).equals(fs.readFileSync(it.src)); } catch (e) {}
        if (!same) {
          let bak = it.dest + '.bak-' + stamp, i = 1;
          while (fs.existsSync(bak)) bak = it.dest + '.bak-' + stamp + '-' + (++i);
          fs.copyFileSync(it.dest, bak);
          it.bak = bak; backups.push(bak);
        }
      }
    }
    // 成对 rename：srt（主产物）先装、txt 后装；失败回滚已装件
    const rankExt = e => (e === '.srt' ? 0 : e === '.txt' ? 1 : 2);
    for (const it of [...plan].sort((a, b) => rankExt(a.ext) - rankExt(b.ext))) {
      fs.renameSync(it.tmpDest, it.dest);
      it.installed = true;
      installed[it.ext.slice(1)] = it.dest;
    }
  } catch (e) {
    for (const it of plan) {
      try { if (fs.existsSync(it.tmpDest)) fs.unlinkSync(it.tmpDest); } catch (e2) {}
      if (!it.installed) continue;
      try {
        if (it.bak) fs.copyFileSync(it.bak, it.dest);        // 恢复旧件，成对回到转写前
        else if (!it.hadDest) fs.unlinkSync(it.dest);        // 原本没有：移除新件不留半对
      } catch (e2) {}
    }
    throw e;
  }
  for (const it of plan) { try { fs.unlinkSync(it.src); } catch (e) {} }
  // P3 .bak-<ts> 永不清理：每 dest 只留最近 3 份字幕备份，更旧的删
  // （范围严格限定同目录同 dest 前缀，不碰用户其他文件）
  for (const ext of ['.srt', '.txt', '.words.json']) {
    try {
      const dest = base + ext, dir = path.dirname(dest), prefix = path.basename(dest) + '.bak-';
      const olds = fs.readdirSync(dir).filter(f => f.startsWith(prefix))
        .map(f => ({ f, t: fs.statSync(path.join(dir, f)).mtimeMs })).sort((a, b) => b.t - a.t);
      for (const o of olds.slice(3)) { try { fs.unlinkSync(path.join(dir, o.f)); } catch (e) {} }
    } catch (e) {}
  }
  backups.installed = installed;   // 调用方据此报真实产物，不拿存量文件冒充本轮产出
  return backups;
}

// ===== V08-01：ASR 适配器框架（多引擎 / 设备 / 插件转写）=====
function getActiveEngine() { return activeEngineId; }
function restoreActiveEngine(id) { if (engines.isEngineId(id)) activeEngineId = id; }

// 探测单个引擎是否可用：内置看 whisper-cli 是否就绪；python 插件看 Python + 依赖模块 + 插件脚本；
// 原生引擎（V09-05）看运行时文件（引擎目录）+ 引擎脚本是否都在。
// opts.fresh=true：跳过 python 探测缓存并刷新（用户刚 pip 安装完/点「重新检测」/即将切换时用）
function probeEngine(id, opts = {}) {
  const eng = engines.engineById(id);
  if (!eng) return { ready: false, reason: '未知转写引擎' };
  if (eng.kind === 'bundled') {
    return engineReady()
      ? { ready: true, reason: '' }
      : { ready: false, reason: process.platform === 'darwin'
          ? '转写引擎尚未就绪（首启下载中或下载失败，重启软件可重试）'
          : 'whisper-cli.exe 缺失' };
  }
  if (eng.kind === 'native') {
    // 运行时在引擎目录（enginesDir 优先、随包回退，与其它引擎同一解析口径）
    // V09-07：与 nativeRuntimeReady 统一——此前这里只判「目录在不在」，
    // 而 UI 的 runtimeReady 判「入口文件在不在」，两套口径会同时给出矛盾结论。
    return engines.nativeProbe(id, {
      resolveRuntime: e => {
        if (!nativeRuntimeReady(e && e.id)) return null;   // 入口文件不齐 → 视为未装（UI 会给下载按钮）
        const rel = (e && e.runtime && e.runtime.rel) || [];
        return rel.length ? _resolver.pickRel(rel) : null;
      },
      exists: p => { try { return fs.existsSync(p); } catch (e) { return false; } },
      findScript: e => engines.findPlugin(e.plugin, { userPluginsDir: _userPluginsDir, bundledPluginsDir: engines.defaultBundledDir() }),
    });
  }
  const py = engines.pythonProbe(id, { pythonCmd: _pythonCmd, refresh: !!opts.fresh });
  if (!py.ready) return { ready: false, reason: py.reason };
  const plug = engines.findPlugin(eng.plugin, { userPluginsDir: _userPluginsDir, bundledPluginsDir: engines.defaultBundledDir() });
  if (!plug) return { ready: false, reason: '插件脚本缺失：' + eng.plugin };
  return { ready: true, reason: '', python: py.python || _pythonCmd, plugin: plug };
}

// ===== V09-06：原生引擎进程启动通道 =====
// 打包版的坑：app/package.json 的 electronFuses.runAsNode=false —— 打包后
// ELECTRON_RUN_AS_NODE=1 失效，spawn(process.execPath, ...) + 该环境变量跑不起来，
// 原生引擎在安装版里必然失败。正解是 Electron 45 的 utilityProcess.fork
// （Node 环境，不受 runAsNode fuse 影响）。主进程把运行器注入进来；
// 没有注入时回落 spawn（开发态与纯 Node 单测可用）。
let _nativeRunner = null;
function setNativeRunner(fn) { _nativeRunner = typeof fn === 'function' ? fn : null; }

// 统一返回 { pid, stdout, stderr, onExit(cb), onError(cb), kill() }
function startEngineProcess(run) {
  if (run.kind === 'native' && _nativeRunner) {
    const h = _nativeRunner({ script: run.args[0], args: run.args.slice(1) });
    // utilityProcess 的 pid 在 spawn 之后才有：拿到就登记（退出清场按登记 PID 杀），
    // 拿不到就等 'spawn' 事件再登记——登记不了只是退出清场少杀一个子进程，不影响功能。
    try {
      if (h.pid) procreg.register(h);
      else if (typeof h.on === 'function') h.on('spawn', () => { try { procreg.register(h); } catch (e) {} });
    } catch (e) {}
    return {
      pid: h.pid,
      stdout: h.stdout, stderr: h.stderr,
      onExit: cb => h.on('exit', code => cb(code)),
      onError: cb => h.on('error', e => cb(e instanceof Error ? e : new Error(String((e && e.message) || e || '原生引擎进程异常')))),
      kill: () => { try { h.kill(); } catch (e) {} },
    };
  }
  const spawnOpts = { windowsHide: true };
  if (run.env) spawnOpts.env = Object.assign({}, process.env, run.env);
  const c = procreg.register(spawn(run.cmd, run.args, spawnOpts));
  return {
    pid: c.pid,
    stdout: c.stdout, stderr: c.stderr,
    onExit: cb => c.on('close', code => cb(code)),
    onError: cb => c.on('error', e => cb(e)),
    kill: () => { try { c.kill('SIGKILL'); } catch (e) {} },
  };
}

// ===== V09-06：原生引擎运行时（Sherpa-ONNX 等）=====
// 运行时本体落在引擎目录（enginesDir 优先，与其它引擎同一解析口径），
// 由 asr_runtime 按可信 sha256 从官方源下载安装（安装包本体不带任何引擎二进制）。
function enginesDir() { return _resolver.dirs().enginesDir || ''; }
function nativeRuntimeId(eng) { return (eng && eng.runtime && eng.runtime.id) || ''; }
// 运行时是否真正可用。口径与 probeEngine 统一（同一份解析结果），并按 runtime 声明校验入口：
//   · rel 直接指向文件（rel 末段 == runtime.bin）→ 该文件存在即可；
//   · rel 指向目录（生产形态：rel=[运行时目录]，bin=目录内入口文件）→ 目录与入口文件都要在。
// V09-07 修：此前 nativeRuntimeReady 走「enginesDir + 运行时清单（index.js+package.json）」
// 而 probeEngine 走「pickRel(rel)」，两套口径可能同时给出相反结论——界面会同时出现
// 「引擎可用」与「下载运行时」按钮，用户无所适从。现统一到同一份解析。
function nativeRuntimeReady(engineId) {
  const eng = engines.engineById(engineId);
  if (!eng || eng.kind !== 'native') return false;
  const rid = nativeRuntimeId(eng);
  if (!rid) return false;
  const rel = (eng.runtime && eng.runtime.rel) || [];
  if (!rel.length) return false;
  const bin = (eng.runtime && eng.runtime.bin) || '';
  const p = _resolver.pickRel(rel);
  try {
    if (!p || !fs.existsSync(p)) return false;
    const st = fs.statSync(p);
    if (st.isFile()) return true;                       // rel 指向文件本体（测试用假运行时形态）
    if (!bin) return st.isDirectory();
    return fs.existsSync(path.join(p, bin));            // rel 指向目录：入口文件也要在
  } catch (e) { return false; }
}
async function installNativeRuntime(engineId, opts = {}) {
  const eng = engines.engineById(engineId);
  if (!eng || eng.kind !== 'native') throw new Error('该引擎不需要下载运行时');
  const rid = nativeRuntimeId(eng);
  if (!asrRuntime.runtimeSpec(rid)) throw new Error('该引擎的运行时未登记：' + rid);
  const dir = enginesDir();
  if (!dir) throw new Error('引擎目录未就绪');
  // V09-07：支持取消（与引擎模型下载同一口径）
  const ctrl = new AbortController();
  _engineDownloads.set('rt:' + engineId, ctrl);
  let out;
  try {
    out = await asrRuntime.installRuntime(rid, {
      enginesDir: dir, fetchImpl: opts.fetchImpl || _fetchImpl,
      onProgress: opts.onProgress, timeoutMs: opts.timeoutMs, signal: ctrl.signal,
    });
  } finally {
    // V09-07 自查：按身份删除，防止取消后立刻重下时旧 Promise 清掉新 controller
    if (_engineDownloads.get('rt:' + engineId) === ctrl) _engineDownloads.delete('rt:' + engineId);
  }
  engines.clearProbeCache();   // 运行时装好后旧探测结论作废
  return out;
}

// 取消原生运行时下载（V09-07）
function cancelNativeRuntimeDownload(engineId) {
  const ctrl = _engineDownloads.get('rt:' + engineId);
  if (!ctrl) return false;
  try { ctrl.abort(); } catch (e) {}
  return true;
}

function setActiveEngine(id) {
  if (!engines.isEngineId(id)) return { ok: false, reason: '未知转写引擎' };
  let pr;
  try { pr = probeEngine(id, { fresh: true }); } catch (e) { pr = { ready: false, reason: e && e.message || '引擎探测失败' }; }
  if (!pr.ready) return { ok: false, reason: pr.reason || '引擎不可用' };
  // 不变量：落盘失败不得谎报切换成功（与 asr:setMirror 同口径）——先持久化，成功才改运行时状态
  if (PERSIST) {
    let sr;
    try { sr = PERSIST({ asrEngine: id }); } catch (e) { sr = null; }
    if (sr && sr._saveOk === false) return { ok: false, reason: '引擎设置保存失败：' + (sr.reason || '磁盘写入失败') };
  }
  activeEngineId = id;
  return { ok: true, engine: id };
}

// 给 UI/IPC 的引擎总览：每引擎可用性+原因、设备解析（含回退说明）、模型列表
function enginesStatus(opts = {}) {
  const gpu = engines.detectGpu();
  const list = engines.ENGINES.map(eng => {
    let pr;
    try { pr = probeEngine(eng.id, { fresh: !!(opts && opts.fresh) }); } catch (e) { pr = { ready: false, reason: e && e.message || '探测失败' }; }
    const dv = engines.resolveDevice(eng.id, gpu, 'auto');
    return {
      id: eng.id, label: eng.label, kind: eng.kind, desc: eng.desc, pipHint: eng.pipHint || '',
      ready: !!pr.ready, reason: pr.reason || '',
      // V09-06：原生引擎的运行时是否已装（未装时 UI 给「下载运行时」按钮）
      runtimeReady: eng.kind === 'native' ? nativeRuntimeReady(eng.id) : undefined,
      // V09 自查：运行时 id 供 UI 判断共享运行时（删一个会连带影响另一个引擎）
      runtimeId: eng.kind === 'native' ? nativeRuntimeId(eng) : undefined,
      // V09-07：许可与来源（运行时本体 + 引擎整体）
      license: eng.license || '',
      source: eng.source || '',
      runtimeLicense: eng.kind === 'native' ? ((asrRuntime.runtimeSpec(nativeRuntimeId(eng)) || {}).license || '') : '',
      runtimeSource: eng.kind === 'native' ? ((asrRuntime.runtimeSpec(nativeRuntimeId(eng)) || {}).source || '') : '',
      device: dv.device, deviceReason: dv.reason || '',
      // V09-06：每引擎带模型清单 + 当前选中的模型 id（UI 二级选框直接渲染）
      models: modelListOf(eng),
      selectedModelId: engineSelectedModel(eng.id),
    };
  });
  // V10-03：插件与权限清单（复用 asr:engines 通道下发；来源/协议/权限如实披露，UI 直接渲染）
  const pluginsInfo = engines.pluginInventory({ userPluginsDir: _userPluginsDir, bundledPluginsDir: engines.defaultBundledDir() });
  return { active: activeEngineId, gpu, engines: list, plugins: pluginsInfo.plugins, pluginProtocol: pluginsInfo.protocol, builtinOnly: pluginsInfo.builtinOnly };
}

// 插件路径的 wav 提取（与 whisper 路径同参数：16kHz 单声道 s16le；测试可注入 makeWav）
function extractWavForPlugin(mediaPath, wav) {
  if (_makeWav) {
    return new Promise((resolve, reject) => {
      try { fs.mkdirSync(path.dirname(wav), { recursive: true }); _makeWav(mediaPath, wav); resolve(); }
      catch (e) { reject(e); }
    });
  }
  return new Promise((resolve, reject) => {
    const ffmpeg = pickEngine(exe('ffmpeg'));
    let ff;
    try { ff = procreg.register(spawn(ffmpeg, ['-y', '-i', mediaPath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav], { windowsHide: true })); }
    catch (e) { return reject(new Error('音频提取失败: ' + e.message)); }
    applyLowPriority(ff);
    let ffErr = '';
    const timer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch (e) {} reject(new Error('音频提取超时')); }, 10 * 60 * 1000);
    ff.stderr.on('data', d => { ffErr = (ffErr + d).slice(-65536); });
    ff.on('error', e => { clearTimeout(timer); reject(e); });
    ff.on('close', code => {
      clearTimeout(timer);
      if (code !== 0) { try { fs.unlinkSync(wav); } catch (e) {} return reject(new Error('音频提取失败: ' + ffErr.slice(-150))); }
      resolve();
    });
  });
}

// 插件引擎转写（python 插件 / 原生引擎共用一条链路）：
// ffmpeg 提 wav → 引擎进程（KS_PROGRESS/KS_ERROR 协议）→ 既有校验+原子安装管线
// 两类引擎的模型语义不同：python 插件收模型 id（插件自己在 --models-dir 里找/下载）；
// 原生引擎收模型文件路径（原生运行时认文件不认 id）。
async function transcribeWithPlugin(engineId, mediaPath, opts = {}) {
  const eng = engines.engineById(engineId);
  if (!eng || (eng.kind !== 'python' && eng.kind !== 'native')) throw new Error('该引擎不支持插件式转写');
  const pr = probeEngine(engineId);
  if (!pr.ready) throw new Error(pr.reason || '转写引擎未就绪');
  // V09-07：在途计数（删除模型/运行时前要挡住正在跑的转写）
  _engineInUse.set(engineId, (_engineInUse.get(engineId) || 0) + 1);
  try {
    return await _transcribeWithPluginInner(engineId, mediaPath, opts, eng, pr);
  } finally {
    _engineInUse.set(engineId, Math.max(0, (_engineInUse.get(engineId) || 1) - 1));
  }
}
async function _transcribeWithPluginInner(engineId, mediaPath, opts, eng, pr) {
  // V09-06：模型取「当前引擎选中的模型」（引擎级二级选框），不再是写死的推荐模型。
  // 显式 opts.modelId 优先（批量任务可指定）；否则用引擎当前选择；再否则回落推荐模型。
  const modelId = opts.modelId || engineSelectedModel(engineId) || engines.defaultModelOf(eng) || '';
  const gpu = engines.detectGpu();
  const dv = engines.resolveDevice(engineId, gpu, opts.device || 'auto');
  const stamp = Date.now() + '-' + Math.random().toString(36).slice(2, 8);
  const wav = path.join(MODELS_DIR, 'tmp-' + stamp + '.wav');
  const base = mediaPath.replace(/\.[^.]+$/, '');
  const tmpBase = path.join(MODELS_DIR, 'tmp-asr-' + stamp);
  fs.mkdirSync(MODELS_DIR, { recursive: true });
  if (opts.onPhase) { try { opts.onPhase('ffmpeg'); } catch (e) {} }
  const durationP = probeDurationSec(mediaPath).catch(() => null);
  try { await extractWavForPlugin(mediaPath, wav); }
  catch (e) { if (opts.onPhase) { try { opts.onPhase('whisper'); } catch (e2) {} } throw e; }
  const timeoutMs = transcribeTimeoutMs(await durationP);
  const engineModelsDir = path.join(MODELS_DIR, engineId);
  let run = null;
  if (eng.kind === 'native') {
    // 原生引擎：模型落点 modelsDir/<engineId>/<modelId>；找不到即如实报错，不拿空路径糊弄运行时
    const modelPath = nativeModelPath(eng, modelId);
    run = engines.buildRun({
      engineId, nodeBin: process.execPath, scriptPath: pr.script,
      inputPath: wav, outBase: tmpBase, modelPath, language: opts.language || 'auto',
      device: dv.device, modelsDir: engineModelsDir, runtimePath: pr.runtimeBin || '',
    });
    if (run && modelId && !fs.existsSync(modelPath)) {
      try { fs.unlinkSync(wav); } catch (e) {}
      throw new Error('模型文件缺失：' + modelPath + '（该引擎的模型需另行下载）');
    }
  } else {
    run = engines.buildPythonRun({
      engineId, python: pr.python || _pythonCmd, pluginPath: pr.plugin,
      inputPath: wav, outBase: tmpBase, model: modelId, language: opts.language || 'auto',
      device: dv.device, modelsDir: engineModelsDir,
    });
  }
  if (!run) { try { fs.unlinkSync(wav); } catch (e) {} throw new Error('无法构造引擎命令'); }
  if (opts.onPhase) { try { opts.onPhase('whisper'); } catch (e) {} }   // 与 UI 状态机同口径：转写阶段=有百分比进度
  return new Promise((resolve, reject) => {
    let child;
    try { child = startEngineProcess(run); }
    catch (e) { try { fs.unlinkSync(wav); } catch (e2) {} return reject(new Error('转写引擎启动失败：' + e.message)); }
    try { applyLowPriority({ pid: child.pid }); } catch (e) {}
    let outTail = '', errTail = '', pluginErr = '', lastPct = 0, settled = false;
    const cleanupWav = () => { try { fs.unlinkSync(wav); } catch (e) {} };
    const finishOnce = fn => { if (settled) return; settled = true; clearTimeout(timer); fn(); };
    const timer = setTimeout(() => {
      try { child.kill(); } catch (e) {}
      cleanupWav();
      cleanupPartialOutputs(tmpBase);
      finishOnce(() => reject(new Error(`转写超时（${Math.round(timeoutMs / 60000)} 分钟未完成，文件过长或 CPU 过载）`)));
    }, timeoutMs);
    let outBuf = '', errBuf = '';
    const consume = (chunk, stream) => {
      const text = chunk.toString();
      if (stream === 'stderr') errTail = (errTail + text).slice(-8192);
      const lines = ((stream === 'stderr' ? errBuf : outBuf) + text).split(/\r?\n/);
      const tail = lines.pop() || '';
      if (stream === 'stderr') errBuf = tail; else outBuf = tail;
      for (const line of lines) {
        const ev = engines.parsePluginLine(line);
        if (!ev) continue;
        if (ev.type === 'progress') {
          if (ev.pct > lastPct && opts.onProgress) { lastPct = ev.pct; try { opts.onProgress(ev.pct); } catch (e) {} }
        } else if (ev.type === 'error') pluginErr = ev.message;
      }
    };
    if (child.stdout) child.stdout.on('data', d => consume(d, 'stdout'));
    if (child.stderr) child.stderr.on('data', d => consume(d, 'stderr'));
    child.onError(e => {
      cleanupWav(); cleanupPartialOutputs(tmpBase);
      finishOnce(() => reject(new Error('转写引擎启动失败：' + (e && e.message || e))));
    });
    child.onExit(code => {
      cleanupWav();
      if (code !== 0) {
        cleanupPartialOutputs(tmpBase);
        const msg = pluginErr || errTail.split('\n').map(s => s.trim()).filter(Boolean).pop() || ('退出码 ' + code);
        return finishOnce(() => reject(new Error('转写失败（' + eng.label + '）：' + String(msg).slice(0, 200))));
      }
      const valid = validateTranscribeOutputs(tmpBase);
      if (!valid.ok) { cleanupPartialOutputs(tmpBase); return finishOnce(() => reject(new Error(valid.reason))); }
      let backups = [];
      try { backups = installTranscribeOutputs(tmpBase, base); }
      catch (e) { cleanupPartialOutputs(tmpBase); return finishOnce(() => reject(new Error('转写产物安装失败: ' + e.message))); }
      lastPct = 100;
      if (opts.onProgress) { try { opts.onProgress(100); } catch (e) {} }
      finishOnce(() => resolve({
        srt: (backups.installed && backups.installed.srt) || null,
        txt: (backups.installed && backups.installed.txt) || null,
        words: (backups.installed && backups.installed['words.json']) || null,
        backups, model: modelId, engine: engineId, device: dv.device,
      }));
    });
  });
}

// 转写：媒体文件 → 16k wav → whisper-cli → 同目录 SRT + TXT
// onProgress(pct) 来自 whisper-cli 的 -pp 进度输出
function transcribe(mediaPath, opts = {}) {
  const explicitEngine = !!(opts && opts.engine);
  let engineId = explicitEngine ? opts.engine : (activeEngineId || engines.DEFAULT_ENGINE);
  // 恢复的激活引擎可能已不可用（重启后 Python/依赖被卸、插件脚本被删）：静默失败会让所有转写全挂。
  // 自动回退内置引擎并落盘（下一次 UI 刷新即看到回退结果）；显式指定引擎则按原样明确报错，不悄悄换引擎。
  if (!explicitEngine && engineId !== engines.DEFAULT_ENGINE) {
    let pr;
    try { pr = probeEngine(engineId); } catch (e) { pr = { ready: false }; }
    if (!pr || !pr.ready) {
      engineId = engines.DEFAULT_ENGINE;
      activeEngineId = engineId;
      if (PERSIST) { try { PERSIST({ asrEngine: engineId }); } catch (e) {} }
    }
  }
  if (engineId !== 'whisper-cpp') return transcribeWithPlugin(engineId, mediaPath, opts);
  const _pinId = opts.modelId || anyModel();
  if (_pinId) _modelInUse.set(_pinId, (_modelInUse.get(_pinId) || 0) + 1);
  const _unpin = () => { if (_pinId) _modelInUse.set(_pinId, Math.max(0, (_modelInUse.get(_pinId) || 1) - 1)); };
  return new Promise((resolve, reject) => {
    const modelId = _pinId;
    if (!modelId) return reject(new Error('尚未下载任何转写模型（去设置页选一个）'));
    const mp = modelPath(modelId);
    const wav = path.join(MODELS_DIR, 'tmp-' + Date.now() + '.wav');
    const base = mediaPath.replace(/\.[^.]+$/, '');
    const ffmpeg = pickEngine(exe('ffmpeg'));
    const cli = pickCli();
    if (!fs.existsSync(cli)) return reject(new Error(process.platform === 'darwin'
      ? '转写引擎尚未就绪（首启下载中或下载失败，重启软件可重试）'
      : 'whisper-cli.exe 缺失'));

    fs.mkdirSync(MODELS_DIR, { recursive: true });
    // 1) ffmpeg 提 16kHz 单声道 wav（whisper 要求）。加超时——挂死的 ffmpeg 不再永久卡住转写队列
    if (opts.onPhase) { try { opts.onPhase('ffmpeg'); } catch (e) {} }   // 抽取阶段：无百分比，UI 显示「准备中…」
    const durationP = probeDurationSec(mediaPath).catch(() => null);   // 与抽音并行读时长，算转写超时
    const ff = procreg.register(spawn(ffmpeg, ['-y', '-i', mediaPath, '-ar', '16000', '-ac', '1', '-c:a', 'pcm_s16le', wav], { windowsHide: true }));
    applyLowPriority(ff);
    let ffErr = '';
    const ffTimer = setTimeout(() => { try { ff.kill('SIGKILL'); } catch (e) {} }, 10 * 60 * 1000);   // 10 分钟足够提完几个小时的音轨
    ff.stderr.on('data', d => { ffErr = (ffErr + d).slice(-65536); });   // P3 stderr 上限（留尾，报错在尾部）
    ff.on('error', e => { clearTimeout(ffTimer); reject(e); });
    ff.on('close', async code => {
      clearTimeout(ffTimer);
      if (code !== 0) {
        try { fs.unlinkSync(wav); } catch (e) {}   // 提取失败不残留临时 wav
        return reject(new Error('音频提取失败: ' + ffErr.slice(-150)));
      }
      const timeoutMs = transcribeTimeoutMs(await durationP);
      // 2) whisper-cli 转写（-pp 进度；-osrt -otxt 双输出到媒体同目录）
      const tmpBase = path.join(MODELS_DIR, 'tmp-asr-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
      const args = ['-m', mp, '-f', wav, '-l', opts.language || 'auto', '-pp', '-osrt', '-otxt', '-of', tmpBase];   // P2：先写临时区，成功才安装（见 installTranscribeOutputs）
      if (opts.language && opts.language !== 'auto') args.push('--prompt', '以下是普通话的句子。');   // 中文提示提升断句
      if (opts.onPhase) { try { opts.onPhase('whisper'); } catch (e) {} }   // whisper 阶段：开始有百分比进度
      const child = procreg.register(spawn(cli, args, { windowsHide: true }));
      applyLowPriority(child);   // whisper 低优先级：用户用电脑时不抢资源，闲时慢慢转
      let out = '', err = '', stdoutProgressBuffer = '', stderrProgressBuffer = '', lastPct = 0;
      // 转写超时按时长估算（max(30 分钟, 时长×2)，上限 4 小时）——长讲座不被误杀，挂死不永久占队列
      const wTimer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch (e) {}
        try { fs.unlinkSync(wav); } catch (e) {}
        cleanupPartialOutputs(tmpBase);   // P2：超时部分字幕隔离清理，不冒充完整
        reject(new Error(`转写超时（${Math.round(timeoutMs / 60000)} 分钟未完成，文件过长或 CPU 过载）`));
      }, timeoutMs);
      const onProg = pct => { if (pct > lastPct && opts.onProgress) { lastPct = pct; opts.onProgress(pct); } };
      const readProgress = (chunk, stream) => {
        let buffer = stream === 'stderr' ? stderrProgressBuffer : stdoutProgressBuffer;
        buffer += chunk.toString();
        const matches = buffer.match(/progress\s*=\s*(\d+)%/gi);
        if (matches) {
          matches.forEach(match => {
            const pct = match.match(/(\d+)%/);
            if (pct) onProg(parseInt(pct[1], 10));
          });
        }
        // Keep enough trailing text to complete a progress marker split across this stream's chunks.
        buffer = buffer.slice(-128);
        if (stream === 'stderr') stderrProgressBuffer = buffer;
        else stdoutProgressBuffer = buffer;
      };
      child.stdout.on('data', d => {
        out = (out + d).slice(-65536);   // P3 stdout 上限（正文走文件产物，stdout 只留尾部诊断）
        readProgress(d, 'stdout');
      });
      // whisper.cpp -pp writes carriage-return progress updates to stderr on bundled builds.
      child.stderr.on('data', d => { err = (err + d).slice(-262144); readProgress(d, 'stderr'); });   // P3 stderr 上限（留尾）
      child.on('error', () => { clearTimeout(wTimer); try { fs.unlinkSync(wav); } catch (e) {} cleanupPartialOutputs(tmpBase); reject(new Error('whisper-cli 启动失败')); });
      child.on('close', wcode => {
        clearTimeout(wTimer);
        try { fs.unlinkSync(wav); } catch (e) {}
        if (wcode !== 0) { cleanupPartialOutputs(tmpBase); return reject(new Error('转写失败 code=' + wcode + ': ' + (err.split('\n').find(l => l.includes('error')) || err).slice(0, 150))); }
        // P2（第五批）：空产物不报成功、不覆盖好字幕
        const valid = validateTranscribeOutputs(tmpBase);
        if (!valid.ok) { cleanupPartialOutputs(tmpBase); return reject(new Error(valid.reason)); }
        let backups = [];
        try { backups = installTranscribeOutputs(tmpBase, base); }
        catch (e) { cleanupPartialOutputs(tmpBase); return reject(new Error('转写产物安装失败: ' + e.message)); }
        onProg(100);
        resolve({
          srt: (backups.installed && backups.installed.srt) || null,
          txt: (backups.installed && backups.installed.txt) || null,
          words: (backups.installed && backups.installed['words.json']) || null,
          backups,
          model: modelId
        });
      });
    });
  }).finally(_unpin);
}

module.exports = { configure, setFetchImpl, setNativeRunner, MODELS, _modelMaxBytes: modelMaxBytes, verifyModelFile, MIRRORS, setMirror, getMirror, listModels, modelsByEngine, engineModelsView, nativeModelPath, downloadModel, downloadEngineModel, cancelDownload, transcribe, anyModel, downloaded, getActive, setActive, restoreActive, deleteModel, subtitlePath, hasSubtitle, findSubtitle, shouldSkipAutoTranscribe, transcribeTimeoutMs, applyLowPriority, probeDurationSec, createTranscribeQueue, cliPath, engineReady, installTranscribeOutputs, cleanupPartialOutputs, cleanupTempFiles, validateTranscribeOutputs, validateWordsFile, extractWavForPlugin, getActiveEngine, restoreActiveEngine, setActiveEngine, enginesStatus, probeEngine, setModelsDir, modelsDir, busyReason, engineSelectedModel, setEngineModel, restoreEngineModels, engineModelsMap, engineModelDownloaded, enginesDir, nativeRuntimeReady, installNativeRuntime, deleteEngineModel, deleteNativeRuntime, cancelEngineModelDownload, cancelNativeRuntimeDownload };
