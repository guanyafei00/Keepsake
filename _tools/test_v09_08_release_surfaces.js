#!/usr/bin/env node
// V09-08：发版全量面门禁自测（2027-01-01）
//
// 起因：v0.9.0 发版后自查发现——发版脚本只覆盖 代码/tag/Release/双清单，
// README、平台能力矩阵、第三方许可声明这些「用户可见面」全部停留在发版前状态，
// 用户看完 Release 点进 README 看不到本版新增的两个原生转写引擎。
// 修法是把这些面做成可执行门禁（_tools/check_release_surfaces.js），本脚本自测它：
// 缺面必须判红、当前仓库必须判绿、门禁不得改仓库、且必须已接进门禁链。
//
// 方法学：把仓库相关文件复制到临时目录当「仓库副本」，改副本再跑门禁，
// 不动真仓库（门禁读的是 ROOT 相对路径，故以副本为 cwd 跑同一个脚本）。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const { spawnSync } = require('child_process');

const ROOT = path.join(__dirname, '..');
let pass = 0, fail = 0;
const ok = (name, cond, detail) => {
  if (cond) { pass++; console.log('PASS | ' + name); }
  else { fail++; console.log('FAIL | ' + name + (detail ? ' | ' + detail : '')); }
};

const GATE = path.join(ROOT, '_tools', 'check_release_surfaces.js');

// 构造仓库副本：只需门禁读到的那些文件 + asr 注册表
const COPY_FILES = [
  'README.md', 'THIRD-PARTY-NOTICES.md', 'docs/PLATFORM_MATRIX.md',
  'docs/BINARIES.md', 'docs/CHANGELOG.md', 'docs/RELEASE_SURFACES.md',
  'app/package.json', 'app/lib/asr_engines.js', 'app/lib/asr_runtime.js',
  'app/lib/tar.js', 'app/lib/dl_fetch.js', 'app/lib/netguard.js',
];

function makeRepoCopy() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-surfaces-'));
  for (const rel of COPY_FILES) {
    const src = path.join(ROOT, rel);
    if (!fs.existsSync(src)) continue;
    const dst = path.join(dir, rel);
    fs.mkdirSync(path.dirname(dst), { recursive: true });
    fs.copyFileSync(src, dst);
  }
  // 门禁脚本自身也放进副本（它用 __dirname 定位 ROOT）
  fs.mkdirSync(path.join(dir, '_tools'), { recursive: true });
  fs.copyFileSync(GATE, path.join(dir, '_tools', 'check_release_surfaces.js'));
  // asr_engines.js 依赖 tar/其他 lib？—— 只 require 注册表，必要时补 stub
  return dir;
}

function runGate(dir) {
  const r = spawnSync(process.execPath, [path.join(dir, '_tools', 'check_release_surfaces.js')],
    { cwd: dir, encoding: 'utf8', timeout: 60000 });
  return { code: r.status, out: (r.stdout || '') + (r.stderr || '') };
}

function rmrf(p) {
  try { fs.rmSync(p, { recursive: true, force: true }); } catch (e) {}
}

// ---- ⑥ 当前仓库自身必须绿 ----
{
  const r = spawnSync(process.execPath, [GATE], { cwd: ROOT, encoding: 'utf8', timeout: 60000 });
  ok('⑥ 当前仓库自身跑门禁为绿（清单与代码已同步）', r.status === 0,
    (r.stdout || '') + (r.stderr || ''));
}

// ---- ① 副本基线（未改）应绿 ----
let base = null;
{
  const dir = makeRepoCopy();
  base = runGate(dir);
  ok('① 仓库副本（内容完整）跑门禁为绿', base.code === 0, base.out.slice(0, 400));
  if (base.code !== 0) rmrf(dir);
}

// ---- ② README 删掉一个引擎 id → 必须红 ----
// 注意：门禁是大小写不敏感匹配，README 里同时有 id（sherpa-onnx）与名称（Sherpa-ONNX），
// 两种形态都要删掉，否则匹配仍命中（这正是「同名不同 id」也要核的意思）。
{
  const dir = makeRepoCopy();
  const p = path.join(dir, 'README.md');
  fs.writeFileSync(p, fs.readFileSync(p, 'utf8')
    .replace(/sherpa-onnx/gi, 'REMOVED-ENGINE'), 'utf8');
  const r = runGate(dir);
  ok('② README 漏掉引擎 id 时门禁判红', r.code !== 0 && /README/.test(r.out),
    'code=' + r.code + ' out=' + r.out.slice(0, 300));
  rmrf(dir);
}

// ---- ③ 第三方声明删掉 FunASR 许可与署名义务 → 必须红 ----
{
  const dir = makeRepoCopy();
  const p = path.join(dir, 'THIRD-PARTY-NOTICES.md');
  fs.writeFileSync(p, fs.readFileSync(p, 'utf8')
    .replace(/FunASR 模型协议/g, '某协议')
    .replace(/署名/g, '未标注'), 'utf8');
  const r = runGate(dir);
  ok('③ 第三方声明漏掉 FunASR 许可与署名义务时门禁判红',
    r.code !== 0 && /许可|署名/.test(r.out), 'code=' + r.code + ' out=' + r.out.slice(0, 300));
  rmrf(dir);
}

// ---- ④ 平台矩阵删掉某原生引擎名 → 必须红 ----
{
  const dir = makeRepoCopy();
  const p = path.join(dir, 'docs/PLATFORM_MATRIX.md');
  fs.writeFileSync(p, fs.readFileSync(p, 'utf8')
    .replace(/Sherpa-ONNX/gi, '某引擎').replace(/sherpa-onnx/gi, '某引擎'), 'utf8');
  const r = runGate(dir);
  ok('④ 平台矩阵漏掉原生引擎名时门禁判红',
    r.code !== 0 && /PLATFORM_MATRIX/.test(r.out), 'code=' + r.code + ' out=' + r.out.slice(0, 300));
  rmrf(dir);
}

// ---- ⑤ 二进制登记删掉某模型文件哈希 → 必须红 ----
// 用引擎注册表里真实的模型文件哈希做靶（不能随便取文档里第一个 64 位串——
// 那是别的哈希，删了门禁当然不红）。
{
  const dir = makeRepoCopy();
  const p = path.join(dir, 'docs/BINARIES.md');
  const engs = require(path.join(ROOT, 'app/lib/asr_engines.js')).ENGINES || [];
  let target = '';
  for (const e of engs)
    for (const m of (e.models || []))
      for (const f of (m.files || []))
        if (!target && fs.readFileSync(p, 'utf8').includes(f.sha256)) target = f.sha256;
  if (!target) {
    ok('⑤ 二进制登记漏掉模型文件哈希时门禁判红', false, '未能在 BINARIES.md 定位到模型文件哈希（靶子选取失败）');
  } else {
    fs.writeFileSync(p, fs.readFileSync(p, 'utf8').replace(target, '0'.repeat(64)), 'utf8');
    const r = runGate(dir);
    ok('⑤ 二进制登记漏掉模型文件哈希时门禁判红',
      r.code !== 0 && /BINARIES/.test(r.out), 'code=' + r.code + ' out=' + r.out.slice(0, 300));
  }
  rmrf(dir);
}

// ---- ①b 缺清单载体（docs/RELEASE_SURFACES.md）→ 必须红 ----
{
  const dir = makeRepoCopy();
  fs.rmSync(path.join(dir, 'docs/RELEASE_SURFACES.md'), { force: true });
  const r = runGate(dir);
  ok('①b 缺发版全量面清单载体时门禁判红',
    r.code !== 0 && /RELEASE_SURFACES/.test(r.out), 'code=' + r.code + ' out=' + r.out.slice(0, 300));
  rmrf(dir);
}

// ---- ⑦ 门禁只读不改仓库 ----
{
  const dir = makeRepoCopy();
  const before = COPY_FILES.map(f => {
    const p = path.join(dir, f);
    try { return fs.readFileSync(p); } catch (e) { return Buffer.alloc(0); }
  });
  runGate(dir);
  const after = COPY_FILES.map(f => {
    const p = path.join(dir, f);
    try { return fs.readFileSync(p); } catch (e) { return Buffer.alloc(0); }
  });
  const same = before.length === after.length && before.every((b, i) => b.equals(after[i]));
  ok('⑦ 门禁只读：不修改任何被检查的文件', same);
  rmrf(dir);
}

// ---- ⑧ 门禁已接入门禁链（contract）与发布预检（release.yml） ----
{
  const gc = fs.readFileSync(path.join(ROOT, '_tools/test_gates_contract.js'), 'utf8');
  const wf = fs.readFileSync(path.join(ROOT, '.github/workflows/release.yml'), 'utf8');
  ok('⑧ 门禁已接入 contract 门禁链（npm test 会跑）', /check_release_surfaces\.js/.test(gc));
  ok('⑧ 门禁已接入 release.yml 发布预检（tag 流水线会跑）', /check_release_surfaces\.js/.test(wf));
  // 接线断言同样要在 check_workflows.js 里守一道，防止被误删
  const cw = fs.readFileSync(path.join(ROOT, '_tools/check_workflows.js'), 'utf8');
  ok('⑧ 工作流门禁断言 release.yml 必须跑发版全量面门禁',
    /check_release_surfaces/.test(cw));
}

console.log(`\n----\ntest_v09_08_release_surfaces: ${pass}/${pass + fail} 通过`);
process.exit(fail ? 1 : 0);
