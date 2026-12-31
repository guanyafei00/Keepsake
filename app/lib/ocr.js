// V08-03a 截图/封面 OCR（本地识别，零网络、零随包体积）：
//   Windows → 系统内置 Windows.Media.Ocr（WinRT，经 PowerShell 脚本调用，随系统语言包自带中文识别）；
//   其他平台 → 明确返回不支持原因（不假装可用）。
// 识别结果只写 userData/ocr/<sha1>.txt 缓存（不往用户媒体目录落文件），由 textindex 以「同名文案」
// 方式索引进全文检索：截图关键词可搜；开关 settings.ocrOn=false 时 textindex 不采用 OCR 文本。
'use strict';
const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const procreg = require('./procregistry');

const IMAGE_RE = /\.(png|jpe?g|webp|bmp|gif)$/i;
const OCR_MAX_CHARS = 20000;   // 与 textindex.tokenize 的文本截断上限一致
const OCR_TIMEOUT_MS = 45000;
const OCR_BATCH_LIMIT = 80;    // 每轮扫描最多识别张数（全库首次扫描分批推进，避免一次性长时间占用）
const OCR_MARK_BEGIN = 'KSOCR_BEGIN';
const OCR_MARK_END = 'KSOCR_END';
const OCR_MARK_ERR = 'KSOCR_ERR ';

function isImage(p) { return IMAGE_RE.test(String(p || '')); }

// WinOCR 中文逐字空格（"字 幕 工 作 台"）→ 去 CJK/全角标点之间的空格；英文/数字之间空格保留
function normalizeOcrText(raw) {
  const s = String(raw == null ? '' : raw).replace(/\r\n?/g, '\n');
  const out = [];
  for (let line of s.split('\n')) {
    line = line.replace(/[ \t]+/g, ' ').trim();
    if (!line) continue;
    for (let i = 0; i < 4; i++) {
      const next = line.replace(/([\u3000-\u303f\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef]) (?=[\u3000-\u303f\u4e00-\u9fff\uf900-\ufaff\uff00-\uffef])/g, '$1');
      if (next === line) break;
      line = next;
    }
    if (out.length && out[out.length - 1] === line) continue;   // 相邻重复行只留一条
    out.push(line);
  }
  return out.join('\n').slice(0, OCR_MAX_CHARS);
}

// 平台能力：仅 Windows 有内置 OCR（WinRT）。探测不启动进程（语言包在首次识别失败时如实报错）
function available(platform) {
  const pf = platform || process.platform;
  if (pf === 'win32') return { ok: true, engine: 'winocr' };
  return { ok: false, engine: '', reason: '内置 OCR 目前仅支持 Windows（Windows.Media.Ocr）' };
}

// PowerShell 脚本（纯 ASCII，避免 Windows PowerShell 5.1 的 ANSI 读盘坑；结果写 UTF-8 文件回传，
// 不依赖 stdout 编码与命令行中文参数）。参数：图片路径与输出文件路径均为 UTF-8 的 Base64。
function buildWinOcrScript() {
  return [
    'param([string]$PathB64, [string]$OutB64)',
    '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
    "$ErrorActionPreference = 'Stop'",
    'try {',
    '  Add-Type -AssemblyName System.Runtime.WindowsRuntime',
    '  $null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType=WindowsRuntime]',
    '  $null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Foundation, ContentType=WindowsRuntime]',
    '  $null = [Windows.Storage.StorageFile, Windows.Foundation, ContentType=WindowsRuntime]',
    "  $asTask = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]",
    '  function Await($op, $type) { $t = $asTask.MakeGenericMethod($type).Invoke($null, @($op)); $t.Wait(-1) | Out-Null; $t.Result }',
    '  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()',
    "  if ($engine -eq $null) { Write-Output 'KSOCR_ERR no OCR recognizer language installed'; exit 0 }",
    '  $path = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($PathB64))',
    '  $out = [System.Text.Encoding]::UTF8.GetString([System.Convert]::FromBase64String($OutB64))',
    '  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($path)) ([Windows.Storage.StorageFile])',
    '  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])',
    '  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])',
    '  $sbmp = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])',
    '  $res = Await ($engine.RecognizeAsync($sbmp)) ([Windows.Media.Ocr.OcrResult])',
    '  $lines = @()',
    '  foreach ($l in $res.Lines) { $lines += $l.Text }',
    "  $txt = ($lines -join \"`n\")",
    '  [System.IO.File]::WriteAllText($out, $txt, (New-Object System.Text.UTF8Encoding($false)))',
    "  Write-Output 'KSOCR_OK'",
    '} catch {',
    "  $msg = '' + $_.Exception.Message",
    "  if ($msg) { $msg = $msg.Replace(\"`r\", ' ').Replace(\"`n\", ' ') }",
    "  Write-Output ('KSOCR_ERR ' + $msg)",
    '}',
    '',
  ].join('\r\n');
}

function powershellExe() {
  const root = process.env.SystemRoot || process.env.windir || '';
  const p = root ? path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe') : '';
  return (p && fs.existsSync(p)) ? p : 'powershell.exe';
}

function ensureScriptFile(scriptPath) {
  const content = '\ufeff' + buildWinOcrScript();   // UTF-8 BOM
  try {
    if (fs.existsSync(scriptPath) && fs.readFileSync(scriptPath, 'utf8') === content) return scriptPath;
  } catch (e) {}
  fs.mkdirSync(path.dirname(scriptPath), { recursive: true });
  fs.writeFileSync(scriptPath, content, 'utf8');
  return scriptPath;
}

// 真实执行（仅 Windows）：返回 OCR 原始文本。30~45s 超时强杀；任何失败 throw 带人话原因
function runWinOcrRaw(imagePath, opts = {}) {
  const timeoutMs = Math.max(2000, Number(opts.timeoutMs) || OCR_TIMEOUT_MS);
  const tmpDir = opts.tmpDir || os.tmpdir();
  const script = ensureScriptFile(opts.scriptPath || path.join(tmpDir, 'ks-winocr-v1.ps1'));
  const absImage = path.resolve(String(imagePath));   // WinRT GetFileFromPathAsync 只认绝对路径（反斜杠）
  if (!fs.existsSync(absImage)) return Promise.reject(new Error('图片不存在：' + path.basename(absImage)));
  const outFile = path.join(tmpDir, 'ks-ocr-' + process.pid + '-' + crypto.randomBytes(4).toString('hex') + '.txt');
  const b64 = s => Buffer.from(String(s), 'utf8').toString('base64');
  return new Promise((resolve, reject) => {
    let child; let stdout = ''; let settled = false;
    const done = (err, val) => {
      if (settled) return; settled = true; clearTimeout(timer);
      try { fs.unlinkSync(outFile); } catch (e) {}
      if (err) reject(err); else resolve(val);
    };
    const timer = setTimeout(() => { try { child && child.kill('SIGKILL'); } catch (e) {} done(new Error('OCR 识别超时（' + Math.round(timeoutMs / 1000) + ' 秒未完成）')); }, timeoutMs);
    try {
      child = procreg.register(spawn(powershellExe(), ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', script, '-PathB64', b64(absImage), '-OutB64', b64(outFile)], { windowsHide: true }));
    } catch (e) { return done(new Error('OCR 启动失败：' + e.message)); }
    child.stdout.on('data', d => { stdout = (stdout + d.toString('utf8')).slice(-4096); });
    child.stderr.on('data', () => {});
    child.on('error', e => done(new Error('OCR 启动失败：' + e.message)));
    child.on('close', code => {
      const mErr = /KSOCR_ERR ([^\r\n]*)/.exec(stdout);
      if (mErr) return done(new Error('OCR 识别失败：' + mErr[1].trim().slice(0, 200)));
      if (code !== 0 || !/KSOCR_OK/.test(stdout)) return done(new Error('OCR 识别失败（退出码 ' + code + '）'));
      let text = '';
      try { text = fs.readFileSync(outFile, 'utf8'); } catch (e) { text = ''; }   // 无文字时文件可能为空/未生成
      done(null, text);
    });
  });
}

// 可注入 invoke 的识别入口（测试注入假实现，不碰 PowerShell）
async function recognizeWin(imagePath, opts = {}) {
  const invoke = opts.invoke || (p => runWinOcrRaw(p, opts));
  const raw = await invoke(imagePath);
  return normalizeOcrText(raw);
}

// ---- 缓存（userData/ocr/<sha1(path)>.txt + .meta.json；校验 mtime/size 防空图复用旧文）----
function ocrDir(userData) { return path.join(String(userData || ''), 'ocr'); }
function ocrKey(imagePath) { return crypto.createHash('sha1').update(path.resolve(String(imagePath || ''))).digest('hex').slice(0, 24); }
function ocrTextPath(userData, imagePath) { return path.join(ocrDir(userData), ocrKey(imagePath) + '.txt'); }
function ocrMetaPath(userData, imagePath) { return path.join(ocrDir(userData), ocrKey(imagePath) + '.meta.json'); }

function writeAtomic(file, content) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + crypto.randomBytes(4).toString('hex');
  try { fs.writeFileSync(tmp, content, 'utf8'); fs.renameSync(tmp, file); }
  catch (e) { try { fs.unlinkSync(tmp); } catch (e2) {} throw e; }
}

function saveOcrResult(userData, imagePath, info = {}) {
  const text = normalizeOcrText(info.text || '');
  const meta = {
    v: 1, path: path.resolve(String(imagePath)), mtimeMs: Number(info.mtimeMs) || 0, size: Number(info.size) || 0,
    engine: String(info.engine || 'winocr'), at: Date.now(), chars: text.length,
  };
  const txt = ocrTextPath(userData, imagePath), mp = ocrMetaPath(userData, imagePath);
  writeAtomic(txt, text);
  writeAtomic(mp, JSON.stringify(meta));
  return { ok: true, file: txt, chars: text.length };
}

// 返回可用 OCR 文本文件路径；缓存过期（图片 mtime/size 变了）或缺失返回 null
function cachedOcrText(userData, imagePath, opts = {}) {
  let st;
  try { st = fs.statSync(imagePath); } catch (e) { return null; }
  let meta;
  try { meta = JSON.parse(fs.readFileSync(ocrMetaPath(userData, imagePath), 'utf8')); } catch (e) { return null; }
  if (!meta || meta.v !== 1) return null;
  if (meta.path !== path.resolve(String(imagePath))) return null;
  if (Number(meta.mtimeMs) !== st.mtimeMs || Number(meta.size) !== st.size) return null;
  const txt = ocrTextPath(userData, imagePath);
  try { if (!fs.statSync(txt).isFile()) return null; } catch (e) { return null; }
  return txt;
}

// 批量：跳过已缓存；逐张识别并写缓存；失败不中断；达到 limit 停（返回 processed/failed 供调用方决定是否再索引）
async function processImages({ images, userData, enabled = true, recognize, limit = OCR_BATCH_LIMIT } = {}) {
  if (!enabled) return { ok: true, disabled: true, processed: 0, skipped: 0, failed: 0, errors: [] };
  const list = Array.isArray(images) ? images.filter(Boolean) : [];
  const rec = typeof recognize === 'function' ? recognize : recognizeWin;
  const max = Math.max(1, Number(limit) || OCR_BATCH_LIMIT);
  let processed = 0, skipped = 0, failed = 0, stopped = false;
  const errors = [];
  for (const img of list) {
    if (processed + failed >= max) { stopped = true; break; }
    let st;
    try { st = fs.statSync(img); } catch (e) { continue; }
    if (!st.isFile()) continue;
    if (cachedOcrText(userData, img)) { skipped++; continue; }
    try {
      const text = await rec(img);
      saveOcrResult(userData, img, { text, engine: 'winocr', mtimeMs: st.mtimeMs, size: st.size });
      processed++;
    } catch (e) {
      failed++;
      if (errors.length < 5) errors.push({ path: img, reason: String((e && e.message) || e).slice(0, 200) });
    }
  }
  return { ok: true, processed, skipped, failed, stopped, errors };
}

module.exports = {
  IMAGE_RE, OCR_MAX_CHARS, OCR_TIMEOUT_MS, OCR_BATCH_LIMIT,
  isImage, normalizeOcrText, available,
  buildWinOcrScript, runWinOcrRaw, recognizeWin,
  ocrDir, ocrKey, ocrTextPath, ocrMetaPath, saveOcrResult, cachedOcrText, processImages,
};
