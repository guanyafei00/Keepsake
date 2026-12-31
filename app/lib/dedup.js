// V08-04 感知去重（pHash）：视频 25 帧拼图 pHash + 图片 pHash、Exact/High/Medium/Low 分级、重复组、处置状态。
// 约束：默认只提示，绝不自动删除/移动任何文件；处置（保留/合并/忽略）只写 dedup-state.json 决定记录。
// 本模块零 electron、零网络；图像/视频抽帧由 main.js 注入（nativeImage / ffmpeg），单测可全注入离线跑。
'use strict';
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const SCHEMA = 1;
const SAMPLE_N = 32;            // pHash 统一 32x32 灰度
const DCT_N = 8;                // 取 8x8 低频（64 bit）
const HIGH_MAX = 6;             // 汉明距离阈值（64 bit）：≤6 高度相似
const MEDIUM_MAX = 12;          // ≤12 中度相似
const LOW_MAX = 18;             // ≤18 轻度相似；>18 不视为重复
const VIDEO_FRAMES = 25;        // 视频抽 25 帧拼 5x5 拼图
const VIDEO_GRID = 5;
const MAX_GROUPS = 2000;        // 单轮分组上限（防极端全同图把 UI/内存拖垮）
const LEVEL_ORDER = { exact: 0, high: 1, medium: 2, low: 3 };

// 预计算 DCT-II 余弦表：cos(pi/N * (n + 0.5) * k)，N=32，k 取 0..7
const COS = [];
for (let k = 0; k < DCT_N; k++) {
  const row = new Float64Array(SAMPLE_N);
  for (let n = 0; n < SAMPLE_N; n++) row[n] = Math.cos(Math.PI * k * (n + 0.5) / SAMPLE_N);
  COS.push(row);
}

// 32x32（或任意 w*h）灰度 → 64-bit pHash（16 位十六进制）
function phashFromGray(gray, w, h) {
  const W = Number(w) || 0, H = Number(h) || 0;
  if (!gray || W <= 0 || H <= 0 || gray.length < W * H) return '';
  const s = new Float64Array(SAMPLE_N * SAMPLE_N);
  for (let y = 0; y < SAMPLE_N; y++) {
    const sy = Math.min(H - 1, Math.floor((y + 0.5) * H / SAMPLE_N));
    for (let x = 0; x < SAMPLE_N; x++) {
      const sx = Math.min(W - 1, Math.floor((x + 0.5) * W / SAMPLE_N));
      s[y * SAMPLE_N + x] = Number(gray[sy * W + sx]) || 0;
    }
  }
  const coeff = new Float64Array(DCT_N * DCT_N);
  for (let v = 0; v < DCT_N; v++) {
    for (let u = 0; u < DCT_N; u++) {
      let sum = 0;
      const cu = COS[u], cv = COS[v];
      for (let y = 0; y < SAMPLE_N; y++) {
        const cy = cv[y];
        for (let x = 0; x < SAMPLE_N; x++) sum += s[y * SAMPLE_N + x] * cu[x] * cy;
      }
      coeff[v * DCT_N + u] = sum;
    }
  }
  // 中位数取除 DC 外的 63 个系数（DC 恒最大，不参与比较）
  const rest = Array.from(coeff).slice(1).sort((a, b) => a - b);
  const median = rest[Math.floor(rest.length / 2)];
  // 数值容差：整体提亮/压暗只改 DC，其余系数理论上不变，但浮点行和残差(~1e-12)会让
  // 「接近中位数/接近 0」的系数随机翻位；用相对 maxAbs 的 eps 把并列与噪声统一归 0。
  let maxAbs = 0;
  for (let i = 0; i < coeff.length; i++) { const av = Math.abs(coeff[i]); if (av > maxAbs) maxAbs = av; }
  const eps = Math.max(1e-9, maxAbs * 1e-9);
  let hex = '';
  for (let nib = 0; nib < 16; nib++) {
    let val = 0;
    for (let b = 0; b < 4; b++) val = (val << 1) | (coeff[nib * 4 + b] > median + eps ? 1 : 0);
    hex += val.toString(16);
  }
  return hex;
}

// 原生位图（nativeImage.resize(32x32).toBitmap()：BGRA 4 通道）→ pHash
function phashFromBitmap(bmp, w, h) {
  const W = Number(w) || 0, H = Number(h) || 0;
  if (!bmp || W <= 0 || H <= 0 || bmp.length < W * H * 4) return '';
  const gray = new Float32Array(W * H);
  for (let i = 0; i < W * H; i++) {
    const b = bmp[i * 4], g = bmp[i * 4 + 1], r = bmp[i * 4 + 2];
    gray[i] = 0.299 * r + 0.587 * g + 0.114 * b;
  }
  return phashFromGray(gray, W, H);
}

function hammingHex(a, b) {
  const x = String(a || ''), y = String(b || '');
  if (!x || !y || x.length !== y.length) return 64;
  let d = 0;
  for (let i = 0; i < x.length; i++) {
    let v = (parseInt(x[i], 16) || 0) ^ (parseInt(y[i], 16) || 0);
    while (v) { d += v & 1; v >>= 1; }
  }
  return d;
}

// 距离分级：≤6 high / ≤12 medium / ≤18 low / 其余 null（不是重复）
function levelForDist(dist) {
  if (!Number.isFinite(dist) || dist > LOW_MAX) return null;
  if (dist <= HIGH_MAX) return 'high';
  if (dist <= MEDIUM_MAX) return 'medium';
  return 'low';
}

// 一对条目的相似分级：同字节 sha1 → exact；否则按 pHash 距离
function classifyPair(a, b) {
  if (!a || !b || !a.phash || !b.phash) return { level: null, dist: 64 };
  const dist = hammingHex(a.phash, b.phash);
  if (a.sha1 && b.sha1 && a.sha1 === b.sha1) return { level: 'exact', dist };
  return { level: levelForDist(dist), dist };
}

// 流式 sha1（大文件不一次性读进内存）：只对「大小撞车」的候选计算，用于 exact 判定
function fileSha1(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha1');
    const s = fs.createReadStream(file);
    s.on('data', d => h.update(d));
    s.on('end', () => resolve(h.digest('hex')));
    s.on('error', reject);
  });
}

function groupIdOf(paths) {
  const sorted = paths.slice().sort();
  return crypto.createHash('sha1').update(sorted.join('\n')).digest('hex').slice(0, 12);
}

// 分组：仅同 kind（视频对视频、图片对图片）按 pHash 距离 ≤ LOW_MAX 做单链并查集（异步分片让出事件循环）
async function groupItems(items, opts = {}) {
  const list = (Array.isArray(items) ? items : [])
    .filter(it => it && it.path && /^[0-9a-f]{16}$/i.test(String(it.phash || '')) && (it.kind === 'video' || it.kind === 'image'));
  const n = list.length;
  if (n < 2) return { groups: [], canceled: false };
  const parent = new Int32Array(n);
  for (let i = 0; i < n; i++) parent[i] = i;
  const find = x => { while (parent[x] !== x) { parent[x] = parent[parent[x]]; x = parent[x]; } return x; };
  const union = (a, b) => { const ra = find(a), rb = find(b); if (ra !== rb) parent[rb] = ra; };
  const edges = [];   // [i, j, dist] 仅存 ≤ LOW_MAX 的近邻边（通常很少）
  const yieldEvery = Math.max(200, Number(opts.yieldEvery) || 20000);
  let ops = 0, canceled = false;
  for (let i = 0; i < n; i++) {
    const a = list[i];
    for (let j = i + 1; j < n; j++) {
      const b = list[j];
      if (a.kind !== b.kind) continue;
      const dist = hammingHex(a.phash, b.phash);
      if (dist <= LOW_MAX) { union(i, j); edges.push([i, j, dist]); }
      if (++ops % yieldEvery === 0) {
        if (opts.shouldCancel && opts.shouldCancel()) { canceled = true; break; }
        if (typeof opts.onProgress === 'function') { try { opts.onProgress({ phase: 'group', done: i, total: n }); } catch (e) {} }
        await new Promise(r => setImmediate(r));
      }
    }
    if (canceled) break;
  }
  if (canceled) return { groups: [], canceled: true };
  const comps = new Map();
  for (let i = 0; i < n; i++) {
    const r = find(i);
    if (!comps.has(r)) comps.set(r, []);
    comps.get(r).push(i);
  }
  const minEdge = new Map();
  const hasExact = new Set();   // 组内有任一「sha1 相同」对 → exact
  for (const [i, j, dist] of edges) {
    const r = find(i);
    const cur = minEdge.get(r);
    if (cur === undefined || dist < cur) minEdge.set(r, dist);
    const sa = list[i].sha1, sb = list[j].sha1;
    if (sa && sb && sa === sb) hasExact.add(r);
  }
  const groups = [];
  for (const [r, idxs] of comps) {
    if (idxs.length < 2) continue;
    const members = idxs.map(i => list[i]);
    const isExact = hasExact.has(r);
    const minDist = minEdge.has(r) ? minEdge.get(r) : 64;
    const level = isExact ? 'exact' : (levelForDist(minDist) || 'low');
    const totalSize = members.reduce((s, m) => s + (Number(m.size) || 0), 0);
    groups.push({
      id: groupIdOf(members.map(m => m.path)),
      kind: members[0].kind,
      level,
      minDist: isExact ? 0 : minDist,
      totalSize,
      count: members.length,
      items: members
        .slice()
        .sort((a, b) => (Number(b.size) || 0) - (Number(a.size) || 0) || String(a.path).localeCompare(String(b.path)))
        .map(m => ({ path: m.path, size: Number(m.size) || 0, mtime: Number(m.mtime) || 0, kind: m.kind, phash: String(m.phash).toLowerCase(), sha1: m.sha1 || '', evidence: m.evidence || '' })),
    });
  }
  groups.sort((a, b) => (LEVEL_ORDER[a.level] - LEVEL_ORDER[b.level]) || (b.totalSize - a.totalSize) || String(a.id).localeCompare(String(b.id)));
  return { groups: groups.slice(0, MAX_GROUPS), canceled: false, truncated: groups.length > MAX_GROUPS };
}

// 增量索引：复用未变的旧条目（size+mtime+kind 一致且有 phash）；变化/新增/强制重算的走 extract
// extract(item) → { ok, phash, evidence? } | { ok:false, reason }
// 取消后未处理的条目 phash 为空，不会参与分组；下次扫描自动重试
async function processFiles(files, prevItems, opts = {}) {
  const prev = (prevItems && typeof prevItems === 'object') ? prevItems : {};
  const force = !!opts.force;
  const extract = typeof opts.extract === 'function' ? opts.extract : null;
  const items = {};
  const pending = [];
  const arr = Array.isArray(files) ? files : [];
  let reused = 0;
  for (const f of arr) {
    if (!f || !f.path) continue;
    const old = prev[f.path];
    if (!force && old && old.size === f.size && old.mtime === f.mtime && old.kind === f.kind && /^[0-9a-f]{16}$/i.test(String(old.phash || '')) && !old.err) {
      items[f.path] = {
        path: f.path, kind: f.kind, size: f.size, mtime: f.mtime,
        phash: String(old.phash).toLowerCase(), sha1: old.sha1 || '', evidence: old.evidence || '', err: '',
      };
      reused++;
    } else {
      items[f.path] = { path: f.path, kind: f.kind, size: f.size, mtime: f.mtime, phash: '', sha1: '', evidence: '', err: '' };
      pending.push(f.path);
    }
  }
  let processed = 0, failed = 0, canceled = false;
  const conc = Math.max(1, Math.min(4, Number(opts.concurrency) || 2));
  let idx = 0;
  let lastReport = 0;
  const report = forceReport => {
    const now = Date.now();
    if (!forceReport && now - lastReport < 200) return;
    lastReport = now;
    if (typeof opts.onProgress === 'function') {
      try { opts.onProgress({ phase: 'extract', done: processed + failed, total: pending.length, totalFiles: arr.length, reused }); } catch (e) {}
    }
  };
  report(true);
  const isCanceled = () => canceled || (typeof opts.shouldCancel === 'function' && !!opts.shouldCancel());
  async function worker() {
    while (true) {
      if (isCanceled()) { canceled = true; return; }
      const my = idx++;
      if (my >= pending.length) return;
      const p = pending[my];
      const it = items[p];
      let r = null;
      try { r = extract ? await extract({ path: it.path, kind: it.kind, size: it.size, mtime: it.mtime }) : { ok: false, reason: '未提供提取器' }; }
      catch (e) { r = { ok: false, reason: String((e && e.message) || e) }; }
      if (r && r.ok && /^[0-9a-f]{16}$/i.test(String(r.phash || ''))) {
        it.phash = String(r.phash).toLowerCase();
        it.evidence = String(r.evidence || '');
        it.err = '';
        processed++;
      } else {
        it.phash = '';
        it.sha1 = '';
        it.err = String((r && (r.reason || r.err)) || '提取失败').slice(0, 200);
        failed++;
      }
      report(false);
      await new Promise(res => setImmediate(res));
    }
  }
  const workers = Math.min(conc, pending.length || 0);
  if (workers > 0) await Promise.all(Array.from({ length: workers }, () => worker()));
  report(true);
  // exact 判定用的 sha1：只对同 kind 且文件大小相同的候选计算（大小不同不可能字节相同）
  let hashed = 0;
  if (!canceled) {
    const bySize = new Map();
    for (const it of Object.values(items)) {
      if (!it.phash) continue;
      const k = it.kind + '|' + it.size;
      if (!bySize.has(k)) bySize.set(k, []);
      bySize.get(k).push(it);
    }
    const cand = [];
    for (const a of bySize.values()) if (a.length >= 2) for (const it of a) if (!it.sha1) cand.push(it);
    if (cand.length) {
      let ci = 0;
      const hasher = typeof opts.sha1 === 'function' ? opts.sha1 : fileSha1;
      const hw = async () => {
        while (true) {
          if (isCanceled()) { canceled = true; return; }
          const my = ci++;
          if (my >= cand.length) return;
          const it = cand[my];
          try { const h = await hasher(it.path); it.sha1 = /^[0-9a-f]{40}$/i.test(String(h || '')) ? String(h).toLowerCase() : ''; }
          catch (e) { it.sha1 = ''; }
          hashed++;
          if (typeof opts.onPhase === 'function') { try { opts.onPhase({ phase: 'hash', done: hashed, total: cand.length }); } catch (e) {} }
          await new Promise(r => setImmediate(r));
        }
      };
      await Promise.all(Array.from({ length: Math.min(2, cand.length) }, () => hw()));
    }
  }
  const g = canceled ? { groups: [], canceled: true } : await groupItems(Object.values(items), { shouldCancel: opts.shouldCancel, yieldEvery: opts.yieldEvery, onProgress: opts.onProgress });
  return {
    items,
    groups: g.groups || [],
    processed, reused, failed,
    canceled: canceled || !!g.canceled,
    truncated: !!g.truncated,
  };
}

// ---- 持久化（原子写；坏文件按空处理，不抛）----
function writeJsonAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
  try { fs.writeFileSync(tmp, JSON.stringify(obj), 'utf8'); fs.renameSync(tmp, file); }
  catch (e) { try { fs.unlinkSync(tmp); } catch (e2) {} throw e; }
}
function loadIndex(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && j.v === SCHEMA && j.items && typeof j.items === 'object') return { v: SCHEMA, at: Number(j.at) || 0, items: j.items };
  } catch (e) {}
  return { v: SCHEMA, at: 0, items: {} };
}
function saveIndex(file, index) {
  try {
    const items = (index && typeof index.items === 'object' && index.items) || {};
    writeJsonAtomic(file, { v: SCHEMA, at: Date.now(), items });
    return { ok: true };
  } catch (e) { return { ok: false, reason: '去重索引保存失败：' + String((e && e.message) || e) }; }
}
function normalizeState(s) {
  const d = (s && s.v === SCHEMA && s.decisions && typeof s.decisions === 'object') ? s.decisions : {};
  const out = {};
  for (const [id, v] of Object.entries(d)) {
    if (!v || typeof v !== 'object') continue;
    if (!['keep', 'merge', 'ignore'].includes(v.action)) continue;
    out[id] = { action: v.action, primary: String(v.primary || ''), at: Number(v.at) || 0 };
  }
  return { v: SCHEMA, decisions: out };
}
function loadState(file) {
  try {
    const j = JSON.parse(fs.readFileSync(file, 'utf8'));
    if (j && j.v === SCHEMA) return normalizeState(j);
  } catch (e) {}
  return { v: SCHEMA, decisions: {} };
}
function saveState(file, state) {
  try { writeJsonAtomic(file, normalizeState(state)); return { ok: true }; }
  catch (e) { return { ok: false, reason: '去重处置保存失败：' + String((e && e.message) || e) }; }
}
const DECISION_ACTIONS = ['keep', 'merge', 'ignore', 'reset'];
// 处置：keep 全部保留 / merge 合并到主项（只记录，不删文件）/ ignore 忽略 / reset 撤销
function applyDecision(state, { groupId, action, primary } = {}) {
  const st = normalizeState(state);
  const id = String(groupId || '');
  if (!id) return { ok: false, reason: '缺少重复组编号' };
  if (!DECISION_ACTIONS.includes(action)) return { ok: false, reason: '未知处置动作' };
  const decisions = Object.assign({}, st.decisions);
  if (action === 'reset') { delete decisions[id]; return { ok: true, state: { v: SCHEMA, decisions } }; }
  if (action === 'merge') {
    const p = String(primary || '');
    if (!p) return { ok: false, reason: '合并需要指定主项文件' };
    decisions[id] = { action, primary: p, at: Date.now() };
    return { ok: true, state: { v: SCHEMA, decisions } };
  }
  decisions[id] = { action, primary: '', at: Date.now() };
  return { ok: true, state: { v: SCHEMA, decisions } };
}
function decorateGroups(groups, state) {
  const st = normalizeState(state);
  const active = [], decided = [];
  for (const g of (Array.isArray(groups) ? groups : [])) {
    const d = st.decisions[g.id] || null;
    const out = Object.assign({}, g, { decision: d });
    if (d) decided.push(out); else active.push(out);
  }
  return { active, decided };
}

module.exports = {
  SCHEMA, SAMPLE_N, DCT_N, HIGH_MAX, MEDIUM_MAX, LOW_MAX, VIDEO_FRAMES, VIDEO_GRID, MAX_GROUPS,
  phashFromGray, phashFromBitmap, hammingHex, levelForDist, classifyPair, fileSha1, groupIdOf,
  groupItems, processFiles, loadIndex, saveIndex, normalizeState, loadState, saveState,
  applyDecision, decorateGroups, DECISION_ACTIONS,
};
