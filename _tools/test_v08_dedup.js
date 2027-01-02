// V08-04 感知去重（pHash）单测（离线确定性，不启 electron/不碰真实库）：
//   ① phashFromGray/phashFromBitmap：64bit hex、平移/亮度变化距离小、噪声距离大、参数非法返回空
//   ② hammingHex/levelForDist/classifyPair：距离阈值 exact/high/medium/low/null
//   ③ groupItems：并查集分组（同 kind 才比）、exact（sha1 相同）分级、id 稳定、排序、取消
//   ④ processFiles：增量复用（size+mtime+kind）、变更加工、提取失败记 err 不进组、sha1 只算大小撞车、取消、force
//   ⑤ 持久化：loadIndex/saveIndex loadState/saveState 原子往返、坏文件回空、脏 decisions 过滤
//   ⑥ applyDecision/decorateGroups：keep/merge/ignore/reset 及校验、active/decided 拆分
//   ⑦ 接线契约：IPC 基线 219（dedup:scan/status/list/act）、preload/UI/HTML/CSS/main 钩子、dedup.js 零 electron 零网络
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const ROOT = path.join(__dirname, '..');
const src = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + ' :: ' + (e && e.message || e)); }
};
// 构造 32x32 灰度：水平渐变 + (可选) 条纹/噪声，用于真实 pHash 行为测试
function grayImg(kind, seed) {
  const g = new Float32Array(32 * 32);
  for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
    // 2D 多频混合，保证 8x8 低频各向都有正负系数（只沿 x 变化的图按行截断后系数全负会退化成全 0）
    let v = 128 + 55 * Math.sin((x + 0.5) * 0.55) * Math.cos((y + 0.5) * 0.42)
      + 35 * Math.sin((x + 1) * 0.9 + (y + 1) * 0.7) + 20 * Math.cos((x - y + 0.5) * 1.3);
    if (kind === 'bright') v += 30;
    if (kind === 'stripes') v = ((x >> 2) & 1) ? 220 : 20;
    if (kind === 'noise') v = ((x * 37 + y * 91 + seed * 13) % 251);
    if (kind === 'half') v = x < 16 ? 20 : 230;
    g[y * 32 + x] = Math.max(0, Math.min(255, Math.round(v)));
  }
  return g;
}

(async () => {
  const D = require('../app/lib/dedup');
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-dedup-test-'));

  await t('① phashFromGray/phashFromBitmap：64bit hex、相似距离小、噪声远、非法输入空', async () => {
    const a = D.phashFromGray(grayImg('base'), 32, 32);
    const b = D.phashFromGray(grayImg('bright'), 32, 32);
    const c = D.phashFromGray(grayImg('stripes'), 32, 32);
    const d = D.phashFromGray(grayImg('noise', 1), 32, 32);
    const e = D.phashFromGray(grayImg('noise', 2), 32, 32);
    const f = D.phashFromGray(grayImg('half'), 32, 32);
    for (const h of [a, b, c, d, e, f]) assert.ok(/^[0-9a-f]{16}$/.test(h), '16 位十六进制：' + h);
    assert.strictEqual(a, D.phashFromGray(grayImg('base'), 32, 32), '同图同 hash');
    const dab = D.hammingHex(a, b);
    assert.ok(dab <= D.HIGH_MAX, '整体提亮 30 后仍高度相似（dist=' + dab + '）');
    const dac = D.hammingHex(a, c);
    assert.ok(dac > D.HIGH_MAX, '水平渐变 vs 竖条纹 距离应大：' + dac);
    const dde = D.hammingHex(d, e);
    assert.ok(dde > D.LOW_MAX, '不同噪声图不应判重复：' + dde);
    assert.ok(D.hammingHex(a, f) > D.HIGH_MAX);
    // 非 32x32 输入会自动重采样（64x32：每像素横向复制两份，采样 s[2x+1]=s[x] 回到原图）
    const g0 = grayImg('base');
    const g64 = new Float32Array(64 * 32);
    for (let y = 0; y < 32; y++) for (let x = 0; x < 64; x++) g64[y * 64 + x] = g0[y * 32 + (x >> 1)];
    assert.strictEqual(D.phashFromGray(g64, 64, 32), a, '重采样后与 32x32 同图一致');
    assert.strictEqual(D.phashFromGray(null, 32, 32), '');
    assert.strictEqual(D.phashFromGray([], 32, 32), '');
    assert.strictEqual(D.phashFromGray(new Float32Array(10), 32, 32), '');
    // BGRA 位图路径：R=G=B 时灰度=原值
    const bmp = Buffer.alloc(32 * 32 * 4);
    const base = grayImg('base');
    for (let i = 0; i < 32 * 32; i++) { const v = Math.round(base[i]); bmp[i * 4] = v; bmp[i * 4 + 1] = v; bmp[i * 4 + 2] = v; bmp[i * 4 + 3] = 255; }
    assert.strictEqual(D.phashFromBitmap(bmp, 32, 32), a, 'BGRA 位图 = 灰度 pHash');
    assert.strictEqual(D.phashFromBitmap(Buffer.alloc(4), 32, 32), '');
  });

  await t('② hammingHex/levelForDist/classifyPair：阈值分级', async () => {
    assert.strictEqual(D.hammingHex('0000000000000000', '0000000000000000'), 0);
    assert.strictEqual(D.hammingHex('0000000000000000', '000000000000000f'), 4);
    assert.strictEqual(D.hammingHex('ffffffffffffffff', '0000000000000000'), 64);
    assert.strictEqual(D.hammingHex('', '0000000000000000'), 64);
    assert.strictEqual(D.levelForDist(0), 'high');
    assert.strictEqual(D.levelForDist(D.HIGH_MAX), 'high');
    assert.strictEqual(D.levelForDist(D.HIGH_MAX + 1), 'medium');
    assert.strictEqual(D.levelForDist(D.MEDIUM_MAX), 'medium');
    assert.strictEqual(D.levelForDist(D.MEDIUM_MAX + 1), 'low');
    assert.strictEqual(D.levelForDist(D.LOW_MAX), 'low');
    assert.strictEqual(D.levelForDist(D.LOW_MAX + 1), null);
    assert.strictEqual(D.levelForDist(64), null);
    assert.deepStrictEqual(D.classifyPair({ phash: '0000000000000000', sha1: 'aa' }, { phash: 'ffffffffffffffff', sha1: 'aa' }), { level: 'exact', dist: 64 });
    assert.strictEqual(D.classifyPair({ phash: '0000000000000000', sha1: 'aa' }, { phash: '0000000000000000', sha1: 'bb' }).level, 'high');
    assert.strictEqual(D.classifyPair({ phash: '0000000000000000' }, { phash: '00000000000000ff' }).level, 'medium');
    assert.strictEqual(D.classifyPair({ phash: '' }, { phash: '0000000000000000' }).level, null);
  });

  await t('③ groupItems：并查集分组/同 kind/exact 分级/id 稳定/排序/取消', async () => {
    const items = [
      { path: 'C:/m/a.mp4', kind: 'video', size: 100, mtime: 1, phash: '0000000000000000', sha1: 'aa' },
      { path: 'C:/m/b.mp4', kind: 'video', size: 100, mtime: 2, phash: '0000000000000001', sha1: 'aa' },   // 与 a 同 sha1 → exact
      { path: 'C:/m/c.mp4', kind: 'video', size: 90, mtime: 3, phash: '0000000000000003', sha1: 'cc' },      // 与 a 距 2 → high（链式进同一组）
      { path: 'C:/m/d.mp4', kind: 'video', size: 80, mtime: 4, phash: '00000000000003ff', sha1: 'dd' },      // 与 a 距 10 → medium，加入同组
      { path: 'C:/m/x.jpg', kind: 'image', size: 50, mtime: 5, phash: '0000000000000000', sha1: 'xx' },      // 跨 kind 不合并
      { path: 'C:/m/other.jpg', kind: 'image', size: 60, mtime: 6, phash: 'ffffffffffffffff', sha1: 'yy' },  // 无邻居
    ];
    const r = await D.groupItems(items);
    assert.strictEqual(r.groups.length, 1, '只有 video 组（跨 kind 与孤立不分组）');
    const g = r.groups[0];
    assert.strictEqual(g.kind, 'video'); assert.strictEqual(g.count, 4); assert.strictEqual(g.level, 'exact');
    assert.strictEqual(g.id, D.groupIdOf(['C:/m/a.mp4', 'C:/m/b.mp4', 'C:/m/c.mp4', 'C:/m/d.mp4']), 'id 由成员路径集合决定');
    assert.strictEqual(g.id, D.groupIdOf(['C:/m/d.mp4', 'C:/m/a.mp4', 'C:/m/c.mp4', 'C:/m/b.mp4']), '顺序无关');
    assert.strictEqual(g.totalSize, 370);
    assert.strictEqual(g.items[0].path, 'C:/m/a.mp4', '默认按大小降序排（同大小按路径）');
    // 只有 high 级别的组
    const r2 = await D.groupItems([
      { path: 'p1', kind: 'image', size: 10, phash: '0000000000000000', sha1: '' },
      { path: 'p2', kind: 'image', size: 11, phash: '0000000000000007', sha1: '' },
    ]);
    assert.strictEqual(r2.groups.length, 1); assert.strictEqual(r2.groups[0].level, 'high'); assert.strictEqual(r2.groups[0].minDist, 3);
    // low 级别（距离 18）
    const r3 = await D.groupItems([
      { path: 'q1', kind: 'image', size: 10, phash: '0000000000000000' },
      { path: 'q2', kind: 'image', size: 10, phash: '000000000003ffff' },
    ]);
    assert.strictEqual(r3.groups.length, 1); assert.strictEqual(r3.groups[0].level, 'low');
    // 距离 19 不成组
    const r4 = await D.groupItems([
      { path: 'z1', kind: 'image', size: 10, phash: '0000000000000000' },
      { path: 'z2', kind: 'image', size: 10, phash: '000000000007ffff' },
    ]);
    assert.strictEqual(r4.groups.length, 0);
    // 非法 phash 过滤
    const r5 = await D.groupItems([{ path: 'n1', kind: 'image', phash: 'zz' }, { path: 'n2', kind: 'image', phash: '0000000000000000' }]);
    assert.strictEqual(r5.groups.length, 0);
    // 取消：立即返回 canceled
    const r6 = await D.groupItems(items, { shouldCancel: () => true, yieldEvery: 200 });
    assert.strictEqual(r6.canceled, false, '6 条远小于 yieldEvery 不会触发取消检查（同步跑完）');
    const big = [];
    for (let i = 0; i < 60; i++) big.push({ path: 'b' + i, kind: 'image', phash: '000000000000000' + (i % 16).toString(16) });
    let n = 0;
    const r7 = await D.groupItems(big, { shouldCancel: () => { n++; return n >= 2; }, yieldEvery: 200 });
    assert.strictEqual(r7.canceled, true, '分片检查点触发取消');
  });

  await t('④ processFiles：增量复用/变化重算/失败记录/sha1 只算大小撞车/取消/force', async () => {
    const dir = path.join(tmp, 'pf'); fs.mkdirSync(dir, { recursive: true });
    const f1 = path.join(dir, 'one.bin'); fs.writeFileSync(f1, 'same-bytes-1');
    const f2 = path.join(dir, 'two.bin'); fs.writeFileSync(f2, 'same-bytes-1');
    const f3 = path.join(dir, 'three.bin'); fs.writeFileSync(f3, 'different-size-content');
    const files = [
      { path: f1, kind: 'image', size: 12, mtime: 1000 },
      { path: f2, kind: 'image', size: 12, mtime: 1000 },
      { path: f3, kind: 'image', size: 23, mtime: 1000 },
    ];
    const calls = [];
    const extract = async it => {
      calls.push(path.basename(it.path));
      if (path.basename(it.path) === 'three.bin') return { ok: false, reason: 'decode fail' };
      return { ok: true, phash: it.path === f1 ? '0000000000000000' : '0000000000000000', evidence: 'ev-' + it.path };
    };
    const hashed = [];
    const sha1 = async p => { hashed.push(path.basename(p)); return 'A'.repeat(40); };
    const r1 = await D.processFiles(files, {}, { extract, sha1 });
    assert.strictEqual(r1.processed, 2); assert.strictEqual(r1.failed, 1); assert.strictEqual(r1.reused, 0);
    assert.ok(r1.items[f3].err.includes('decode fail'), '失败原因记录');
    assert.strictEqual(r1.groups.length, 1, '成功且有近邻才成组');
    assert.deepStrictEqual(hashed.sort(), ['one.bin', 'two.bin'], '只对大小相同的 f1/f2 算 sha1（f3 失败不算）');
    assert.strictEqual(r1.items[f1].sha1, 'a'.repeat(40));
    assert.strictEqual(r1.groups[0].level, 'exact', '字节完全相同（sha1 相同）→ exact');
    // 第二遍：成功条目命中缓存（失败条目不缓存，下轮自动重试），不重新抽帧成功条目
    calls.length = 0; hashed.length = 0;
    const r2 = await D.processFiles(files, r1.items, { extract, sha1 });
    assert.strictEqual(r2.reused, 2, '未变的成功文件复用；失败条目重试');
    assert.deepStrictEqual(calls, ['three.bin'], '缓存命中不重新抽帧，只重试失败项');
    assert.strictEqual(hashed.length, 0, 'sha1 已存不重算');
    assert.strictEqual(r2.groups.length, 1);
    // f1 变了（mtime/size 变）→ 只重算 f1；sha1 变更 → 不再 exact
    const files2 = [{ path: f1, kind: 'image', size: 13, mtime: 2000 }, files[1], files[2]];
    calls.length = 0;
    const r3 = await D.processFiles(files2, r1.items, { extract: async it => { calls.push(path.basename(it.path)); return { ok: true, phash: '0000000000000000' }; }, sha1: async () => 'b'.repeat(40) });
    assert.deepStrictEqual(calls.slice().sort(), ['one.bin', 'three.bin'], '只重算变化文件与上次失败文件');
    assert.strictEqual(r3.reused, 1);
    assert.strictEqual(r3.groups[0].level, 'high', 'sha1 不同但 pHash 距离 0 → high');
    // force 强制全量
    calls.length = 0;
    const r4 = await D.processFiles(files2, r3.items, { force: true, extract: async it => { calls.push(path.basename(it.path)); return { ok: true, phash: '0000000000000000' }; } });
    assert.strictEqual(calls.length, 3); assert.strictEqual(r4.reused, 0);
    // 取消：第 1 个处理完就取消
    calls.length = 0;
    const r5 = await D.processFiles([
      { path: path.join(dir, 'c1'), kind: 'image', size: 1, mtime: 1 },
      { path: path.join(dir, 'c2'), kind: 'image', size: 1, mtime: 1 },
      { path: path.join(dir, 'c3'), kind: 'image', size: 1, mtime: 1 },
      { path: path.join(dir, 'c4'), kind: 'image', size: 1, mtime: 1 },
    ], {}, { concurrency: 1, shouldCancel: () => calls.length >= 1, extract: async it => { calls.push(path.basename(it.path)); return { ok: true, phash: '0000000000000000' }; } });
    assert.strictEqual(r5.canceled, true); assert.strictEqual(r5.groups.length, 0);
    assert.ok(calls.length <= 2, '取消后不再继续处理（calls=' + calls.length + '）');
  });

  await t('⑤ 持久化：index/state 原子往返、坏文件回空、脏 decisions 过滤', async () => {
    const dir = path.join(tmp, 'io'); fs.mkdirSync(dir, { recursive: true });
    const idxF = path.join(dir, 'dedup-index.json');
    assert.deepStrictEqual(D.loadIndex(idxF), { v: 1, at: 0, items: {} });
    const sv = D.saveIndex(idxF, { items: { '/a.mp4': { path: '/a.mp4', phash: '0000000000000000' } } });
    assert.strictEqual(sv.ok, true);
    const ld = D.loadIndex(idxF);
    assert.ok(ld.at > 0); assert.strictEqual(ld.items['/a.mp4'].phash, '0000000000000000');
    assert.deepStrictEqual(fs.readdirSync(dir).filter(f => f.includes('.tmp-')), [], '无残留临时文件');
    fs.writeFileSync(idxF, '{bad');
    assert.deepStrictEqual(D.loadIndex(idxF).items, {});
    fs.writeFileSync(idxF, JSON.stringify({ v: 2, items: { x: 1 } }));
    assert.deepStrictEqual(D.loadIndex(idxF).items, {}, 'v != 1 不认');
    const stF = path.join(dir, 'dedup-state.json');
    assert.deepStrictEqual(D.loadState(stF), { v: 1, decisions: {} });
    const st = D.normalizeState({ v: 1, decisions: {
      g1: { action: 'keep', at: 5 }, g2: { action: 'merge', primary: '/p', at: 6 },
      g3: { action: 'bogus' }, g4: 'x', g5: { action: 'ignore' },
    } });
    assert.deepStrictEqual(Object.keys(st.decisions).sort(), ['g1', 'g2', 'g5']);
    assert.strictEqual(st.decisions.g2.primary, '/p');
    assert.strictEqual(D.saveState(stF, st).ok, true);
    const lds = D.loadState(stF);
    assert.strictEqual(lds.decisions.g2.action, 'merge');
    assert.strictEqual(D.saveState(stF, { v: 1, decisions: { g9: { action: 'keep', at: 1 } } }).ok, true);
    assert.deepStrictEqual(Object.keys(D.loadState(stF).decisions), ['g9']);
  });

  await t('⑥ applyDecision/decorateGroups：keep/merge/ignore/reset 校验与拆分', async () => {
    let st = { v: 1, decisions: {} };
    assert.strictEqual(D.applyDecision(st, { groupId: '', action: 'keep' }).ok, false);
    assert.strictEqual(D.applyDecision(st, { groupId: 'g1', action: 'nuke' }).ok, false);
    assert.strictEqual(D.applyDecision(st, { groupId: 'g1', action: 'merge' }).ok, false, 'merge 必须给主项');
    const r1 = D.applyDecision(st, { groupId: 'g1', action: 'keep' });
    assert.strictEqual(r1.ok, true); assert.strictEqual(r1.state.decisions.g1.action, 'keep');
    assert.strictEqual(st.decisions.g1, undefined, '不改入参');
    const r2 = D.applyDecision(r1.state, { groupId: 'g2', action: 'merge', primary: '/b.mp4' });
    assert.strictEqual(r2.state.decisions.g2.primary, '/b.mp4');
    const r3 = D.applyDecision(r2.state, { groupId: 'g3', action: 'ignore' });
    const r4 = D.applyDecision(r3.state, { groupId: 'g2', action: 'reset' });
    assert.strictEqual(r4.ok, true); assert.strictEqual(r4.state.decisions.g2, undefined, 'reset 撤销决定');
    const groups = [{ id: 'g1', level: 'high', items: [] }, { id: 'g2', level: 'exact', items: [] }, { id: 'gX', level: 'low', items: [] }];
    const dec = D.decorateGroups(groups, r4.state);
    assert.deepStrictEqual(dec.active.map(g => g.id), ['g2', 'gX'], 'g2 已 reset 回到待处置');
    assert.deepStrictEqual(dec.decided.map(g => g.id).sort(), ['g1'], 'g3 不在本轮分组里不显示；g2 已撤销');
    assert.strictEqual(dec.decided.find(g => g.id === 'g2'), undefined, 'g2 已 reset');
    assert.strictEqual(dec.decided.find(g => g.id === 'g1').decision.action, 'keep');
  });

  await t('⑦ 接线契约：IPC 基线 219 / preload / main / UI / HTML / CSS；dedup.js 零 electron 零网络', async () => {
    const base = src('_tools/ipc_channels_baseline.txt').split(/\r?\n/).map(s => s.trim()).filter(Boolean);
    for (const ch of ['dedup:scan', 'dedup:status', 'dedup:list', 'dedup:act']) assert.ok(base.includes(ch + "'"), '基线含 ' + ch);
    assert.strictEqual(base.length, 242, '基线总数 220 + V08-05 阅读器 8 通道 + 评论 1 + 手机访问 4 + 同步 3）');
    const pre = src('app/preload.js');
    for (const k of ['dedupScan', 'dedupStatus', 'dedupList', 'dedupAct', 'onDedupStatus']) assert.ok(pre.includes(k + ':'), 'preload 暴露 ' + k);
    const main = src('app/main.js');
    assert.ok(main.includes("require('./lib/dedup')"), 'main require dedup');
    for (const ch of ['dedup:scan', 'dedup:status', 'dedup:list', 'dedup:act']) assert.ok(main.includes("'" + ch + "'"), 'main 注册 ' + ch);
    assert.ok(/VIDEO_FRAMES|25/.test(src('app/lib/dedup.js')));
    const html = src('app/index.html');
    assert.ok(/id="dupEntryBtn"[^>]*onclick="libDupGo\(\)"/.test(html), '档案页有「重复内容」入口按钮');
    const ui = src('app/ui.js');
    for (const fn of ['libDupGo', 'renderDupView', 'dupScan', 'dupAct', 'dupPollList']) assert.ok(ui.includes('function ' + fn) || ui.includes(fn + ' ='), 'UI 有 ' + fn);
    assert.ok(/libView === 'dup'/.test(ui) && /renderDupView\(\)/.test(ui), 'renderLibrary 接入 dup 视图');
    const css = src('app/ui.css');
    assert.ok(/\.dup-group\b/.test(css) && /\.dup-item\b/.test(css), '重复视图样式存在');
    const dj = src('app/lib/dedup.js');
    assert.ok(!/require\('electron'\)|require\('https?'\)|require\('net'\)|https?:\/\//.test(dj), 'dedup.js 零 electron 零网络');
    // V08-04 自检修 bug 回归
    assert.ok(/libView === 'dup' && !libKw && !libGroup/.test(ui), 'dup 视图仅在未搜索/未下钻时驻留（顶栏搜索让位给结果列表）');
    assert.ok(/_bb\.style\.display = ''/.test(ui), '回普通视图恢复批量条行内 display');
    assert.ok(/_dup\.status && _dup\.status\.truncated/.test(ui), '组数超上限有提示');
    assert.ok(/Math\.max\(0\.0001, dedup\.VIDEO_FRAMES \/ dur\)/.test(main), '长视频不因 fps 下限只覆盖前 2500 秒');
    assert.ok(/usedEv/.test(main) && /dedupEvidenceDir/.test(main), '扫描完成后清理孤儿证据帧');
  });

  console.log('\n' + pass + '/' + (pass + fail) + ' 通过');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})();
