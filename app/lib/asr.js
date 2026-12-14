// 本地转写（照 VidBee 方法）：whisper.cpp 独立 exe + 用户自选下载 Whisper 模型
// 流程：媒体文件 → ffmpeg 提 16kHz 单声道 wav → whisper-cli 输出 SRT + TXT（同目录）
// 模型源：默认 hf-mirror.com（国内直连），可切官方 HuggingFace。模型下载后完全离线可用。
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
const activeDownloads = {};   // id -> { tmp, req, out, reject }：活跃中的模型下载（#21 取消用）
// P3 夜审计持久化⑧：模型在用登记——transcribe 在途计数 + 转写队列
// 待转/在转计数。deleteModel 旧检查只认 activeModelId，未显式设默认
// 时 anyModel() 回退的实际在用模型可被删，转写跑一半模型文件消失。
const _modelInUse = new Map();   // modelId -> 在途 transcribe 数
let _queueBusy = 0;              // 全部转写队列 pending+current 数

function configure({ binDir, modelsDir, onPersist, enginesDir }) {
  BIN = binDir; MODELS_DIR = modelsDir; PERSIST = onPersist || null;
  _resolver.configure({ bundledDir: binDir, enginesDir: enginesDir || null });
  activeModelId = null;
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

// 下载模型（content-length + chunk 计数报进度，onProgress(0-100)）；支持中途取消（#21，见 cancelDownload）
// opts.transport/lookupImpl/maxBytes 仅供单测注入（生产走 https.get+DNS 全校验）
async function downloadModel(id, onProgress, opts = {}) {
  const m0 = MODELS.find(x => x.id === id);
  if (!m0) throw new Error('未知模型');
  if (downloaded(id)) {
    // 存量模型也验哈希：旧版无哈希时期装上的坏/投毒模型在此自愈重下
    if (await verifyModelFile(id, modelPath(id))) return modelPath(id);
    try { fs.unlinkSync(modelPath(id)); } catch (e) {}
    if (activeModelId === id) activeModelId = null;
  }
  return new Promise((resolve, reject) => {
    const m = m0;
    fs.mkdirSync(MODELS_DIR, { recursive: true });
    const dlUrl = MIRRORS.find(x => x.id === mirror).base + m.file;
    const tmp = modelPath(id) + '.part';
    // 取消支持（#21）：登记活跃下载，cancelDownload 据此中止网络请求并清理 .part 残件
    const rec = { tmp, req: null, out: null, reject: null };
    activeDownloads[id] = rec;
    let settled = false;   // 双重保障：取消 / 网络错误 / 超时 任一先触发后，后续重复回调不再重复结算
    const finish = fn => { if (settled) return; settled = true; delete activeDownloads[id]; fn(); };
    rec.reject = e => finish(() => reject(e));
    const resolve2 = v => finish(() => resolve(v));
    const maxBytes = opts.maxBytes > 0 ? opts.maxBytes : modelMaxBytes(m);
    const failCap = () => {
      try { if (rec.req) rec.req.destroy(); } catch (e) {}
      const out = rec.out;
      try { if (out) out.destroy(); } catch (e) {}
      const rmTmp = () => { try { fs.unlinkSync(tmp); } catch (e) {} };
      if (out && !out.closed) out.once('close', rmTmp); else rmTmp();   // Windows 打开中删不掉，等关闭再删
      rec.reject(new Error('模型下载超过大小上限（' + Math.round(maxBytes / 1048576) + 'MB），已中止——下载源异常，请切换下载源重试'));
    };
    const go = (u, redirectLeft) => {
      // P2 安全③：每跳（含重定向）SSRF 校验+钉 IP，302 到内网不跟
      netguard.guardHttpsHop(u, { skipDns: !!opts.transport, lookupImpl: opts.lookupImpl }).then(g => {
        if (settled) return;
        const transport = opts.transport || https.get;
        const reqOpts = {};
        if (g.addrs) reqOpts.lookup = netguard.pinnedLookup(g.addrs);
        const req = transport(g.url, reqOpts, res => {
        if (settled) { res.resume(); return; }   // 取消与 response 到达竞态：取消后不再创建写出流/跟随重定向
        rec.req = req;
        res.on('error', e => rec.reject(e));   // 网络半途断开不再变未捕获异常
        if (res.statusCode >= 300 && res.statusCode < 400 && res.headers.location && redirectLeft > 0) {
          res.resume();
          return go(urlMod.resolve(u, res.headers.location), redirectLeft - 1);   // 相对重定向也兜住
        }
        if (res.statusCode !== 200) { res.resume(); return rec.reject(new Error('下载失败 HTTP ' + res.statusCode)); }
        const total = parseInt(res.headers['content-length'] || '0', 10);
        if (total > maxBytes) { res.resume(); return failCap(); }   // 声明即超限，不等正文
        const out = fs.createWriteStream(tmp);
        rec.out = out;
        let got = 0, last = -1;
        const hash = crypto.createHash('sha256');
        res.on('data', c => {
          if (settled) return;   // cancelDownload 已结算时忽略缓冲区里迟到的数据/进度
          got += c.length;
          if (got > maxBytes) { failCap(); return; }   // 流式超限掐断（无 content-length 也挡）
          hash.update(c);
          if (total && onProgress) {
            const pct = Math.floor(got / total * 100);
            if (pct !== last) { last = pct; onProgress(pct); }
          }
        }).pipe(out);
        out.on('finish', () => {
          if (settled) return;   // 取消后即使 finish 已排队，也不能 rename 半成品
          out.close(() => {
            if (settled) return;
            try {
              // 完整性校验：远端声明了大小但本地明显不足 → 删残件报错（避免「报错后再点却提示完成」的假成功）
              if (total && got < total * 0.98) {
                try { fs.unlinkSync(tmp); } catch (e) {}
                return rec.reject(new Error(`下载不完整（${Math.round(got / 1048576)}MB / ${Math.round(total / 1048576)}MB），请重试或切换下载源`));
              }
              if (m.sha256 && hash.digest('hex') !== m.sha256) {
                try { fs.unlinkSync(tmp); } catch (e) {}
                return rec.reject(new Error('模型 SHA-256 校验失败（下载源内容与官方模型不一致），已丢弃——请切换下载源重试'));
              }
              fs.renameSync(tmp, modelPath(id));
              resolve2(modelPath(id));
            } catch (e) { rec.reject(e); }
          });
        });
        out.on('error', e => rec.reject(e));
      });
          rec.req = req;
          req.on('error', e => rec.reject(e));
          if (req.setTimeout) req.setTimeout(60 * 1000, () => req.destroy(new Error('下载超时（网络不稳，可稍后重试或切换下载源）')));
        }).catch(e => rec.reject(e));
    };
    go(dlUrl, 5);
  });
}

// #21：取消模型下载——中止网络请求、关闭写出流、删除已下部分的 .part 残件（不留半截损坏文件）
async function cancelDownload(id) {
  const rec = activeDownloads[id];
  if (!rec) return false;   // 未在下载中（已完成 / 未开始 / 已取消）
  rec.reject(new Error('已取消'));   // 先以「已取消」结算：settled 守卫确保随后 req/out 的销毁错误事件被吞掉
  try { if (rec.req) rec.req.destroy(); } catch (e) {}   // 断开当前网络请求
  // Windows 不允许删除仍打开的文件；等写出流关闭后再清 .part，防止取消失败留半截文件
  if (rec.out && !rec.out.closed) {
    try {
      const closed = new Promise(resolve => rec.out.once('close', resolve));
      rec.out.destroy();   // 停止写出（避免半截数据继续落盘）
      await closed;
    } catch (e) {}
  }
  try { if (rec.tmp && fs.existsSync(rec.tmp)) fs.unlinkSync(rec.tmp); } catch (e) {}
  delete activeDownloads[id];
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
  for (const ext of ['.srt', '.txt']) { try { fs.unlinkSync(tmpBase + ext); } catch (e) {} }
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
  for (const ext of ['.txt', '.srt']) {
    const src = tmpBase + ext, dest = base + ext;
    const text = readTrim(src);
    if (!text || !text.trim()) { try { fs.unlinkSync(src); } catch (e) {} continue; }   // 空产物绝不覆盖已有文件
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
    for (const it of [...plan].sort((a, b) => (a.ext === '.srt' ? -1 : 1))) {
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
  for (const ext of ['.srt', '.txt']) {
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

// 转写：媒体文件 → 16k wav → whisper-cli → 同目录 SRT + TXT
// onProgress(pct) 来自 whisper-cli 的 -pp 进度输出
function transcribe(mediaPath, opts = {}) {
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
          backups,
          model: modelId
        });
      });
    });
  }).finally(_unpin);
}

module.exports = { configure, MODELS, _modelMaxBytes: modelMaxBytes, verifyModelFile, MIRRORS, setMirror, getMirror, listModels, downloadModel, cancelDownload, transcribe, anyModel, downloaded, getActive, setActive, restoreActive, deleteModel, subtitlePath, hasSubtitle, findSubtitle, shouldSkipAutoTranscribe, transcribeTimeoutMs, applyLowPriority, probeDurationSec, createTranscribeQueue, cliPath, engineReady, installTranscribeOutputs, cleanupPartialOutputs, validateTranscribeOutputs };
