#!/usr/bin/env node
'use strict';
// V08 四心法 bug hunt 回归（unit / 阻断发布，2027-01-01）：
//  ① runOne 自动标签 entry_key 与媒体库原始路径口径一致（insideOutDir 返回 realpath 时仍可见）
//  ② normRefList 混合裸时间戳与 [mm:ss] 锚点不丢引用
//  ③ scheduleTextReindex 的 sidecar 判定只认文件不认同名目录
//  ④ refreshAiUsage 文案不把累计失败误称「最近失败」
//  ⑤ applyRuleTags 失败时 runOne 不静默报纯成功（状态如实反映）
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');

const ROOT = path.join(__dirname, '..');
const src = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-4minds-'));
let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS |', name); }
  catch (e) { fail++; console.log('FAIL |', name, '-', e.message); }
};

(async () => {
  const A = require('../app/lib/autotag');
  const tags = require('../app/lib/tags');
  const settings = require('../app/lib/settings');
  const U = require('../app/lib/ai_usage');
  const ipcAutotag = require('../app/lib/ipc_autotag');
  const ai = require('../app/lib/ai');

  const DL = path.join(tmp, 'dl');
  const UD = path.join(tmp, 'ud');
  fs.mkdirSync(DL, { recursive: true });
  fs.mkdirSync(UD, { recursive: true });

  await t('① 自动标签 entry_key 用媒体库原始路径口径（realpath 规范化不丢标签）', async () => {
    const sstore = require('../app/lib/sqlite_store');
    if (!sstore.sqliteAvailable()) { console.log('SKIP | ① node:sqlite 不可用（需 Node≥22 / Electron 45+）'); return; }
    settings.configure({ file: path.join(tmp, 'settings.json'), defaultOutDir: DL });
    tags.configure({ dbPath: path.join(tmp, 'tags-4minds.db') });
    U.configure({ file: path.join(tmp, 'usage-4minds.json') });
    ai.configure({ url: '', key: '', model: '' });
    // 跨平台复现 insideDir 的 realpath 规范化：真实文件在 real/，媒体库经 link/ 访问，
    // library.scan 产出 f.path=link/demo.mp4，而 insideOutDir 返回 canonical=real/demo.mp4。
    const realDir = path.join(DL, 'bilibili', 'up1', 'real');
    const linkDir = path.join(DL, 'bilibili', 'up1', 'link');
    fs.mkdirSync(realDir, { recursive: true });
    try { fs.symlinkSync(realDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir'); }
    catch (e) { console.log('SKIP | ① 无法创建符号链接/junction: ' + e.message); return; }
    const realPath = path.join(realDir, 'demo.mp4');
    const rawPath = path.join(linkDir, 'demo.mp4');
    fs.writeFileSync(realPath, Buffer.alloc(16, 1));
    const inside = p => {
      if (!p) return null;
      const abs = path.resolve(String(p));
      const root = path.resolve(DL);
      if (abs !== root && !abs.startsWith(root + path.sep)) return null;
      try { return fs.realpathSync(abs); } catch (e) { return null; }
    };
    assert.notStrictEqual(inside(rawPath), rawPath, '前提：insideOutDir 应返回 canonical 路径');
    ipcAutotag.configure(() => ({
      userData: UD, insideOutDir: inside,
      stripFileExt: p => String(p).replace(/\.[^./\\]+$/, ''),
      aiTextSource: () => null, settings,
      textindex: { reindex() {} },
      log: { warn() {}, info() {} }, ensureTags: () => {},
    }));
    const st = ipcAutotag.loadState();
    const r = await ipcAutotag.runOne({ path: rawPath, title: 'demo', site: 'bilibili', kind: 'video' }, st);
    assert.strictEqual(r.ok, true, 'runOne 应成功: ' + JSON.stringify(r));
    const tid = tags.tagsOf(rawPath);
    assert.ok(tid.length > 0, '自动标签必须写到媒体库原始路径 ' + rawPath + '（不得只写 canonical ' + realPath + '）');
    const data = tags.data();
    const names = tid.map(id => (data.tags.find(x => x.id === id) || {}).name);
    assert.ok(names.includes('B站') && names.includes('视频'), '规则标签应可见：' + JSON.stringify(names));
  });

  await t('② normRefList 混合裸时间戳与方括号锚点不丢引用', async () => {
    const valid = new Set(['[00:05]', '[00:12]', '[00:20]']);
    const r = A.parseStructOutput(JSON.stringify({
      points: [
        { text: 'p1', refs: '00:05, [00:12]' },
        { text: 'p2', refs: '[00:05] 和 00:20' },
      ],
    }), valid);
    assert.strictEqual(r.ok, true);
    assert.deepStrictEqual(r.points[0].refs, ['[00:05]', '[00:12]']);
    assert.deepStrictEqual(r.points[1].refs, ['[00:05]', '[00:20]']);
    assert.strictEqual(r.droppedRefs, 0, '普通连接词不应计为丢弃引用');
  });

  await t('③ sidecar 判定只认文件不认同名目录', async () => {
    const m = src('app/main.js');
    const body = /const sideInDir = \(full\) => \{([\s\S]*?)\n      \};/.exec(m);
    assert.ok(body, '存在 sideInDir 定义');
    assert.ok(/statSync\([^)]*\)\.isFile\(\)|withFileTypes|dirent\.isFile\(\)/.test(body[1]),
      'sideInDir 必须排除同名目录（旧版仅 new Set(readdirSync) 会把目录当文稿）');
  });

  await t('④ refreshAiUsage 不把累计失败误称「最近失败」', async () => {
    const ui = src('app/ui.js');
    assert.ok(!/最近失败/.test(ui), '文案「最近失败」与累计 t.fail 口径不符');
  });

  await t('⑤ applyRuleTags 失败时 runOne 不静默报纯成功', async () => {
    const s = src('app/lib/ipc_autotag.js');
    assert.ok(/const tagOk = applyRuleTags\(/.test(s), '成功路径应检查 applyRuleTags 返回值');
    assert.ok(/tagsOk: tagOk !== false/.test(s) && /tagNote\(tagOk\)/.test(s), '标签写入失败应在状态 note 中如实反映');
  });

  console.log('\n' + pass + '/' + (pass + fail) + ' 通过');
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FATAL', e); process.exit(1); });
