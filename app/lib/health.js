// V07-04 完整性/健康（W5）：全库巡检 + 抽样 ffprobe + 坏文件标记 + 报告导出
// 设计：纯函数（interpretProbe/pickSample/mergeState/countsOf 可单测）与编排（runScan）分离；
// 状态落 userData/health-report.json（派生数据，可随时重建）。
// 铁律：库目录不可达（offline/complete=false）绝不把文件标 missing——沿用 V07-03 口径；
// ignored 由用户显式标记，巡检跳过；巡检只读文件，永不删除。
'use strict';
const fs = require('fs');
const fsp = require('fs/promises');
const path = require('path');
const { spawn } = require('child_process');
const procreg = require('./procregistry');

let _ctx = null;   // { resolver, libScan, stateFile, onProgress, log }
function ctx() { return _ctx || {}; }
function configure(next = {}) {
  _ctx = Object.assign(_ctx || {}, next);
}

// ---- 纯函数 ----
const MEDIA_EXTS = new Set(['.mp4', '.mkv', '.webm', '.flv', '.avi', '.mov', '.m4v', '.ts', '.wmv', '.m2ts', '.m4a', '.mp3', '.flac', '.wav', '.ogg', '.aac', '.opus', '.wma']);
const DOC_EXTS = new Set(['.md', '.txt', '.srt', '.ass', '.vtt', '.lrc', '.json', '.nfo', '.html']);

// 巡检分层：media → stat + 抽样 ffprobe；doc → stat + 尾部可读性抽查；其余（image 等）→ 仅 stat
function classifyTier(p, kind) {
  const ext = path.extname(String(p || '')).toLowerCase();
  if (MEDIA_EXTS.has(ext)) return 'media';
  if (DOC_EXTS.has(ext) || kind === 'article') return 'doc';
  return 'skip';
}

// ffprobe 结果判定：exit 0 且 duration>0 → ok；exit 0 但解析不出时长 → ok（降级放行，
// 如纯音频封面条目）；exit≠0 → corrupt（stderr 尾行作 detail，人话可读）
function interpretProbe(exitCode, stdout, stderr) {
  const code = Number(exitCode);
  if (code === 0) {
    const v = parseFloat(String(stdout || '').trim());
    return { status: 'ok', detail: isFinite(v) && v > 0 ? ('时长 ' + v.toFixed(1) + 's') : '容器可解析' };
  }
  const tail = String(stderr || '').trim().split('\n').filter(Boolean).pop() || '';
  return { status: 'corrupt', detail: ('ffprobe exit ' + code + (tail ? '：' + tail.slice(0, 160) : '')) };
}

// 抽样游标：round-robin 取 n 个（跨多次巡检轮转覆盖全量）
function pickSample(paths, cursor, n) {
  const arr = Array.isArray(paths) ? paths : [];
  if (!arr.length) return { sample: [], nextCursor: 0 };
  const c = Math.max(0, Math.min(Number(cursor) || 0, arr.length));
  const sample = [];
  for (let i = 0; i < Math.min(n || 0, arr.length); i++) sample.push(arr[(c + i) % arr.length]);
  return { sample, nextCursor: (c + sample.length) % arr.length };
}

function _emptyState() { return { v: 1, cursor: 0, lastRunAt: 0, ignored: [], files: {} }; }

// 合并巡检结果：prune 掉已不在库的条目（文件删了状态跟着删）；ignored 永不被覆盖
function mergeState(prev, updates, currentPaths) {
  const st = Object.assign({}, prev || {});
  st.files = Object.assign({}, (prev && prev.files) || {});
  const curSet = new Set(Array.isArray(currentPaths) ? currentPaths : []);
  for (const k of Object.keys(st.files)) { if (!curSet.has(k)) delete st.files[k]; }
  const now = Date.now();
  for (const u of (Array.isArray(updates) ? updates : [])) {
    if (!u || !u.path || !curSet.has(u.path)) continue;
    const ig = Array.isArray(st.ignored) && st.ignored.some(p => p === u.path);
    st.files[u.path] = { status: ig ? 'ignored' : u.status, at: u.at || now, detail: u.detail || '' };
  }
  return st;
}

function countsOf(state, allPaths) {
  const files = (state && state.files) || {};
  const ignored = new Set((state && state.ignored) || []);
  const c = { ok: 0, corrupt: 0, missing: 0, ignored: 0, unchecked: 0, total: (Array.isArray(allPaths) ? allPaths.length : 0) };
  for (const p of (Array.isArray(allPaths) ? allPaths : [])) {
    const rec = files[p];
    if (ignored.has(p)) { c.ignored++; continue; }
    if (!rec) { c.unchecked++; continue; }
    if (rec.status === 'ok') c.ok++;
    else if (rec.status === 'corrupt') c.corrupt++;
    else if (rec.status === 'missing') c.missing++;
    else c.unchecked++;
  }
  return c;
}

// ---- 状态持久化（tmp+rename 原子写，saveError 口径同其他模块）----
function _onSaveError(r) { const c = ctx(); if (c.onSaveError) { try { c.onSaveError(r); } catch (e) {} } }
async function loadState() {
  const f = ctx().stateFile;
  if (!f) return _emptyState();
  try {
    const d = JSON.parse(await fsp.readFile(f, 'utf8'));
    return (d && typeof d === 'object') ? Object.assign(_emptyState(), d) : _emptyState();
  } catch (e) {
    if (e.code !== 'ENOENT') _onSaveError({ ok: false, reason: '健康状态读取失败: ' + e.message });
    return _emptyState();
  }
}
async function saveState(st) {
  const f = ctx().stateFile;
  if (!f) return;
  const tmp = f + '.tmp';
  try { await fsp.writeFile(tmp, JSON.stringify(st)); await fsp.rename(tmp, f); }
  catch (e) { _onSaveError({ ok: false, reason: '健康状态保存失败: ' + e.message }); }
}

// ffmpeg -i 降级判定（本机引擎常只有 ffmpeg 无 ffprobe，模式同 asr.probeDurationSec）：
// ffmpeg -i 无输出文件恒 exit 1——有 Duration 行 = 容器健康；Invalid data/moov = 损坏；其余 = 无法判定（返回 null 放行）
function interpretFfmpeg(stderr) {
  const s = String(stderr || '');
  if (/Duration:\s*\d+:\d+:\d+/.test(s)) return { status: 'ok', detail: '容器可解析（ffmpeg 降级）' };
  const tail = s.trim().split('\n').filter(Boolean).pop() || '';
  if (/Invalid data|moov atom not found|does not contain a stream|Could not find codec/i.test(s)) {
    return { status: 'corrupt', detail: 'ffmpeg 无法解析' + (tail ? '：' + tail.slice(0, 160) : '') };
  }
  return null;
}

// ---- 探测（ffprobe 优先，缺失降级 ffmpeg -i；15s 超时，procreg 登记，模式同 asr）----
// 返回 { code, stdout, stderr, unavailable?, timedOut?, fallback? }：
// unavailable = 两个二进制都不存在（无法判定，绝不误标 corrupt）；timedOut = 超时（存疑不误判）
function probeFile(p, resolver) {
  return new Promise(resolve => {
    const plat = process.platform === 'win32';
    const pick = n => (resolver && resolver.pick ? resolver.pick(plat ? n + '.exe' : n) : n);
    const bin0 = pick('ffprobe'), bin1 = pick('ffmpeg');
    const useFfprobe = fs.existsSync(bin0);
    const cmd = useFfprobe ? bin0 : (fs.existsSync(bin1) ? bin1 : null);
    if (!cmd) return resolve({ code: -1, stdout: '', stderr: 'ffprobe/ffmpeg 均不存在', unavailable: true });
    const args = useFfprobe
      ? ['-v', 'error', '-show_entries', 'format=duration', '-of', 'csv=p=0', p]
      : ['-i', p];
    let child;
    try { child = procreg.register(spawn(cmd, args, { windowsHide: true })); }
    catch (e) { return resolve({ code: -1, stdout: '', stderr: String(e.message || e), unavailable: true }); }
    let out = '', err = '', done = false;
    const finish = r => { if (!done) { done = true; resolve(r); } };
    const timer = setTimeout(() => { try { child.kill('SIGKILL'); } catch (e) {} finish({ code: -1, stdout: out, stderr: '探测超时（15s）', timedOut: true }); }, 15 * 1000);
    child.stdout.on('data', d => { if (out.length < 65536) out += d; });
    child.stderr.on('data', d => { if (err.length < 65536) err += d; });
    child.on('error', e => {
      clearTimeout(timer);
      const msg = String(e.message || e);
      finish({ code: -1, stdout: '', stderr: msg, unavailable: /ENOENT/i.test(msg) || /ENOENT/i.test(String(e.code || '')) });
    });
    child.on('close', code => {
      clearTimeout(timer);
      if (useFfprobe) return finish({ code, stdout: out, stderr: '' });
      const v = interpretFfmpeg(err);
      if (v) return finish({ code, stdout: '', stderr: v.detail, fallback: true, status: v.status });
      finish({ code: -1, stdout: '', stderr: err.slice(-200), unavailable: false, indeterminate: true });   // 无法判定 → 上层跳过
    });
  });
}

// 文稿尾部抽查：读末尾 4KB——EIO/EACCES = 介质坏；正常读到 = ok
async function docTailCheck(p) {
  try {
    const fh = await fsp.open(p, 'r');
    try {
      const st = await fh.stat();
      const start = Math.max(0, st.size - 4096);
      const buf = Buffer.alloc(Math.max(0, st.size - start));
      if (buf.length) await fh.read(buf, 0, buf.length, start);
      return { status: 'ok', detail: '可读' };
    } finally { await fh.close().catch(() => {}); }
  } catch (e) {
    const hard = /EIO|EACCES|EPERM/i.test(e.code || '') || /EIO|I\/O/i.test(String(e.message));
    return hard ? { status: 'corrupt', detail: '读取失败: ' + (e.code || e.message) } : { status: 'missing', detail: e.code || e.message };
  }
}

function _progress(pct, msg) { const c = ctx(); if (c.onProgress) { try { c.onProgress({ pct, msg }); } catch (e) {} } }

// ---- 巡检编排 ----
// 返回 { ok:true, counts, state } 或 { ok:false, offline:true, reason }
async function runScan({ sampleN = 20 } = {}) {
  const c = ctx();
  if (!c.libScan || !c.stateFile) return { ok: false, reason: '健康巡检未初始化' };
  const lib = await c.libScan();
  if (!lib || lib.complete === false) {
    return { ok: false, offline: true, reason: (lib && lib.reason) || '库目录不可达——巡检已跳过，绝不把文件标成丢失' };
  }
  const all = [];
  for (const g of (lib.groups || [])) for (const f of (g.files || [])) all.push({ path: f.path, kind: f.kind });
  const allPaths = all.map(x => x.path);
  const st0 = await loadState();
  const ignored = new Set(Array.isArray(st0.ignored) ? st0.ignored : []);
  const updates = [];
  const t0 = Date.now();
  _progress(2, '统计库内 ' + allPaths.length + ' 个文件…');

  // Tier 1：stat 全量（missing / 0 字节媒体）
  for (let i = 0; i < all.length; i++) {
    const { path: p, kind } = all[i];
    if (ignored.has(p)) { updates.push({ path: p, status: 'ignored', detail: '用户已忽略' }); continue; }
    let s;
    try { s = await fsp.stat(p); } catch (e) {
      updates.push({ path: p, status: 'missing', detail: e.code === 'ENOENT' ? '文件不存在（可能被外部删除或未完成）' : (e.code || e.message) });
      continue;
    }
    const tier = classifyTier(p, kind);
    if (tier === 'media' && s.size === 0) updates.push({ path: p, status: 'corrupt', detail: '0 字节（下载残件或被清空）' });
    else if (!st0.files[p] || st0.files[p].status !== 'ok') updates.push({ path: p, status: 'ok', detail: '存在 · ' + s.size + 'B' });
    if ((i & 31) === 0) { _progress(2 + Math.round(38 * i / Math.max(1, all.length)), 'stat ' + i + '/' + all.length); await new Promise(r => setImmediate(r)); }
  }

  // Tier 2a：媒体抽样 ffprobe/ffmpeg 降级（游标轮转）；探测不可用/超时/无法判定 → 保留 stat 结果，绝不误标 corrupt
  const mediaOk = all.filter(x => classifyTier(x.path, x.kind) === 'media' && !ignored.has(x.path)).map(x => x.path);
  const { sample, nextCursor } = pickSample(mediaOk, st0.cursor, sampleN);
  for (let i = 0; i < sample.length; i++) {
    _progress(42 + Math.round(48 * i / Math.max(1, sample.length)), '媒体探测 ' + (i + 1) + '/' + sample.length);
    const r = await probeFile(sample[i], c.resolver);
    if (r.unavailable || r.timedOut || r.indeterminate) continue;
    const v = r.fallback ? { status: r.status, detail: r.stderr } : interpretProbe(r.code, r.stdout, r.stderr);
    updates.push({ path: sample[i], status: v.status, detail: v.detail });
    await new Promise(r2 => setImmediate(r2));
  }

  // Tier 2b：文稿尾部抽查（全量，读 4KB 便宜）
  const docs = all.filter(x => classifyTier(x.path, x.kind) === 'doc' && !ignored.has(x.path));
  for (let i = 0; i < docs.length; i++) {
    if ((i & 15) === 0) { _progress(90 + Math.round(8 * i / Math.max(1, docs.length)), '文稿 ' + (i + 1) + '/' + docs.length); await new Promise(r => setImmediate(r)); }
    const v = await docTailCheck(docs[i].path);
    updates.push({ path: docs[i].path, status: v.status, detail: v.detail });
  }

  const state = mergeState(st0, updates, allPaths);
  state.cursor = nextCursor;
  state.lastRunAt = Date.now();
  await saveState(state);
  const counts = countsOf(state, allPaths);
  _progress(100, '巡检完成（' + Math.round((Date.now() - t0) / 1000) + 's）');
  return { ok: true, counts, state, sampled: sample.length };
}

// ---- 导出报告（showSaveDialog 由 main 注入，模式同 csv.exportGone）----
async function exportReport(showSaveDialog) {
  const c = ctx();
  if (!c.libScan) return { ok: false, reason: '健康巡检未初始化' };
  const lib = await c.libScan();
  // 与 runScan / ipc_export.exportBlockedReason 同口径：掉盘/截断扫描绝不导出
  // 「全库健康报告」（残缺清单会被误当全库结论），弹保存对话框前先拒绝
  if (!lib || lib.complete === false) {
    return { ok: false, offline: true, reason: (lib && lib.reason) || '库目录不可达或扫描不完整——健康报告已取消，绝不拿残缺当全库' };
  }
  const all = [];
  for (const g of (lib.groups || [])) for (const f of (g.files || [])) all.push({ path: f.path, kind: f.kind });
  const st = await loadState();
  const rows = [];
  for (const x of all) {
    const rec = st.files[x.path];
    const ig = (st.ignored || []).some(p => p === x.path);
    rows.push({
      file: path.basename(x.path), path: x.path, kind: x.kind || '',
      status: ig ? 'ignored' : (rec ? rec.status : 'unchecked'),
      checkedAt: rec ? new Date(rec.at).toISOString() : '',
      detail: rec ? (rec.detail || '') : '',
      src: (c.sourceGet && c.sourceGet(x.path) || {}).url || ''
    });
  }
  rows.sort((a, b) => {
    const rank = s => s === 'corrupt' ? 0 : s === 'missing' ? 1 : s === 'ok' ? 2 : s === 'ignored' ? 3 : 4;
    return rank(a.status) - rank(b.status) || a.path.localeCompare(b.path);
  });
  const report = {
    generatedAt: new Date().toISOString(),
    totalFiles: rows.length,
    counts: countsOf(st, all.map(x => x.path)),
    corrupt: rows.filter(r => r.status === 'corrupt'),
    missing: rows.filter(r => r.status === 'missing'),
    rows
  };
  const defName = 'Keepsake-健康报告-' + new Date().toISOString().slice(0, 10) + '.json';
  const target = showSaveDialog ? await showSaveDialog(defName) : defName;
  if (!target) return { ok: false, cancelled: true };
  try {
    await fsp.writeFile(target, JSON.stringify(report, null, 2));
    return { ok: true, file: target, counts: report.counts };
  } catch (e) { return { ok: false, reason: '报告写入失败: ' + e.message }; }
}

// ---- 忽略/恢复 ----
async function setIgnored(p, on) {
  const st = await loadState();
  const cur = new Set(Array.isArray(st.ignored) ? st.ignored : []);
  if (on) cur.add(p); else cur.delete(p);
  st.ignored = [...cur];
  if (on) st.files[p] = { status: 'ignored', at: Date.now(), detail: '用户已忽略' };
  else delete st.files[p];
  await saveState(st);
  return { ok: true };
}

module.exports = { configure, runScan, exportReport, setIgnored, loadState, countsOf, classifyTier, interpretProbe, interpretFfmpeg, pickSample, mergeState, MEDIA_EXTS, DOC_EXTS };
