#!/usr/bin/env node
// 2.2/2.4/4.4 工作流门禁：Actions pin SHA、Node 统一、npm ci、release 前置 test、单 publish、
// mac 引擎版本锁定（gallery-dl/Miniforge/Python/PyInstaller/pip 不许漂移）。
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..');
const wfDir = path.join(ROOT, '.github/workflows');
const fails = [];
const NODE_VERSION = '22';

for (const f of fs.readdirSync(wfDir).filter(f => /\.ya?ml$/.test(f))) {
  const src = fs.readFileSync(path.join(wfDir, f), 'utf8').split('\n').filter(l => !/^\s*#/.test(l)).join('\n');
  for (const m of src.matchAll(/uses:\s*([^\s#]+)/g)) {
    if (!m[1].startsWith('./') && !/@[0-9a-f]{40}$/.test(m[1])) fails.push(`${f}: action 未 pin commit SHA: ${m[1]}`);
  }
  for (const m of src.matchAll(/node-version:\s*'?([\d.]+)'?/g)) {
    if (m[1] !== NODE_VERSION) fails.push(`${f}: Node 版本 ${m[1]} != 统一 ${NODE_VERSION}`);
  }
  if (/\bnpm install\b/.test(src)) fails.push(`${f}: 出现 npm install，应为 npm ci（lockfile 为准）`);
  if (/releases\/latest\/download/.test(src)) fails.push(`${f}: 下载走 releases/latest，未锁版本`);
  // pip 逐行逐包校验（P3 假绿修复：旧正则只要行内出现 == 就放行，混入未锁包也过）：
  // 每条 pip install 要么 --require-hashes -r 锁定文件，要么每个包 token 都带 ==
  for (const line of src.split('\n')) {
    if (!/pip install\b/.test(line)) continue;
    if (/--require-hashes/.test(line) && /-r\s+\S+/.test(line)) continue;
    const pkgs = line.split(/pip install\b/)[1].trim().split(/\s+/)
      .filter(tok => tok && !tok.startsWith('-') && !/^(pip|python3?)$/.test(tok) && !tok.includes('${'));
    for (const tok of pkgs)
      if (!tok.includes('==')) fails.push(`${f}: pip 包未锁版本/哈希: ${tok}（行: ${line.trim().slice(0, 80)}）`);
  }
  if (/python=3\.\d+(?!\.\d+)/.test(src)) fails.push(`${f}: conda python 未锁到补丁版本`);
  // checkout 必须 persist-credentials:false（CI P2：写凭据不得落 .git/config 供第三方构建代码读取）
  const checkouts = (src.match(/actions\/checkout@/g) || []).length;
  const noPersist = (src.match(/persist-credentials:\s*false/g) || []).length;
  if (checkouts !== noPersist)
    fails.push(`${f}: checkout ${checkouts} 处但 persist-credentials:false 只有 ${noPersist} 处`);
  // 顶层 permissions 不得 contents:write（权限按 job 收窄；job 级 write 在下方逐文件核）
  const topPerm = /^permissions:\s*\n((?: {2}\S.*\n?)+)/m.exec(src);
  if (!topPerm) fails.push(`${f}: 缺顶层 permissions（默认权限过宽）`);
  else if (/contents:\s*write/.test(topPerm[1])) fails.push(`${f}: 顶层 permissions 含 contents:write，应按 job 收窄`);
  // P1 并发死锁：顶层 concurrency 组与任一 job 级组同名 → run 占顶层组、
  // job 等同一组自等待，永久 queued。两层组名不得相同（只留一层或改名）。
  const concGroup = (indent) => {
    const re = new RegExp('^' + indent + 'concurrency:\\s*\\n' + indent + '  group:\\s*(.+?)\\s*$', 'm');
    const m = re.exec(src);
    return m ? m[1] : null;
  };
  const topGroup = concGroup('');
  if (topGroup) {
    const jobGroups = [...src.matchAll(/^ {4}concurrency:\s*\n {6}group:\s*(.+?)\s*$/gm)].map(m => m[1]);
    if (jobGroups.includes(topGroup))
      fails.push(`${f}: 顶层与 job 层 concurrency 组名相同（${topGroup}），自等待死锁——只留一层`);
  }
}

// release.yml 结构：test job 前置、构建 needs test、仅 publish job 发 release
const stripComments = t => t.split('\n').filter(l => !/^\s*#/.test(l)).join('\n');
const rel = stripComments(fs.readFileSync(path.join(wfDir, 'release.yml'), 'utf8'));
if (!/^ {2}test:/m.test(rel)) fails.push('release.yml: 缺前置 test job');
for (const job of ['build-win', 'build-mac']) {
  const seg = rel.split(new RegExp('^ {2}' + job + ':', 'm'))[1] || '';
  if (!/needs:\s*\[?test\]?/.test(seg.split(/^ {2}\w[\w-]*:/m)[0]))
    fails.push(`release.yml: ${job} 未 needs: test（测试红仍会产安装包）`);
}
const publishers = (rel.match(/action-gh-release/g) || []).length;
if (publishers !== 1) fails.push(`release.yml: action-gh-release 出现 ${publishers} 次，应只有单一 publish job`);
if (!/^ {2}publish:/m.test(rel)) fails.push('release.yml: 缺单一 publish job');
// P2 第五批④：publish 必须 needs 全部资产 job（含 mac-engines artifact），
// mac-engines 不得 needs publish 后挂资产；建 draft 前须资产全集断言
const pubSeg = (rel.split(/^ {2}publish:/m)[1] || '').split(/^ {2}\w[\w-]*:/m)[0];
if (!/needs:\s*\[[^\]]*build-win[^\]]*build-mac[^\]]*mac-engines[^\]]*\]/.test(pubSeg))
  fails.push('release.yml: publish 未 needs [build-win, build-mac, mac-engines]（提前发布资产不全窗口）');
const macSeg = (rel.split(/^ {2}mac-engines:/m)[1] || '').split(/^ {2}\w[\w-]*:/m)[0];
if (/needs:\s*\[?publish\]?/.test(macSeg))
  fails.push('release.yml: mac-engines needs publish（先建 draft 后挂资产，提前发布资产不全）');
if (!/permissions:\s*\n\s*contents:\s*read/.test(macSeg))
  fails.push('release.yml: mac-engines 调用方权限应为 contents:read（构建只产 artifact 由 publish 汇总）');
if (!/check_release_assets\.js/.test(pubSeg))
  fails.push('release.yml: publish 建 draft 前未跑资产全集断言 check_release_assets.js');
if (!/check_release\.js/.test(rel)) fails.push('release.yml: 未跑发布预检脚本 check_release.js');
// 2027-01-01：发版全量面门禁必须进发布预检——v0.9.0 发版后才发现
// README / 平台能力矩阵 / 第三方许可声明这些用户可见面没跟着更新。
if (!/check_release_surfaces\.js/.test(rel))
  fails.push('release.yml: 未跑发版全量面门禁 check_release_surfaces.js（README/平台矩阵/第三方声明会漏更）');
// v0.5.0 首跑 build-win 红：release 打包冒烟漏 flip inspect（test.yml 有、
// release.yml 无），生产 fuse 吞 Playwright --inspect 必超时。两处都要有。
if (!/flip_inspect_fuse\.js/.test(rel)) fails.push('release.yml: 打包冒烟前缺 flip_inspect_fuse（生产 fuse 吞 --inspect 必红）');
// P2 安全组⑧ pin 链回归断言：双 build job 打包前必须跑 gen_manifest_pins
// （删 gen 步骤 CI 曾全绿、随包 pin 是仓库占位 null/旧摘要，出货即砖）。
// 逐 job 断言：gen 出现、且在 electron-builder 打包命令之前、且 PREV
// 与当前 tag 相同守卫在场。
for (const job of ['build-win', 'build-mac']) {
  const seg = (rel.split(new RegExp('^ {2}' + job + ':', 'm'))[1] || '').split(/^ {2}\w[\w-]*:/m)[0];
  const genIdx = seg.indexOf('gen_manifest_pins.js');
  if (genIdx === -1) { fails.push(`release.yml: ${job} 缺 gen_manifest_pins 步骤（pin 链断裂，出货即砖）`); continue; }
  const buildIdx = seg.search(/electron-builder --(win|mac)/);
  if (buildIdx !== -1 && genIdx > buildIdx)
    fails.push(`release.yml: ${job} gen_manifest_pins 在打包之后（pin 未进安装包）`);
  if (!/PREV.*GITHUB_REF_NAME|GITHUB_REF_NAME.*PREV/.test(seg))
    fails.push(`release.yml: ${job} 缺 PREV 与当前 tag 相同守卫（pin 无锚点）`);
  for (const pat of ['*-mac.json', '*-win.json', 'engine-stable.json', 'engine-dev.json'])
    if (!seg.includes(pat)) fails.push(`release.yml: ${job} pin 生成缺清单下载 ${pat}`);
}
if ((rel.match(/gen_manifest_pins\.js/g) || []).length < 2)
  fails.push('release.yml: gen_manifest_pins 应在双 build job 各跑一次');
if (!/check_asar\.js/.test(rel)) fails.push('release.yml: 未跑 ASAR 内容断言 check_asar.js');
// P3 打包产物验证：test.yml 须构建 win-unpacked+打包冒烟；release 须
// win-unpacked 冒烟 + 双 dmg 挂载校验，防退回只验源码/只查清单
const testYml = stripComments(fs.readFileSync(path.join(wfDir, 'test.yml'), 'utf8'));
if (!/electron-builder --win --dir/.test(testYml) || !/KEEPSAKE_E2E_EXE/.test(testYml))
  fails.push('test.yml: 缺打包产物验证（win-unpacked 构建 + KEEPSAKE_E2E_EXE 打包冒烟）');
if (/file "\$BIN" \| grep -q "\$arch"/.test(rel))
  fails.push('release.yml: Verify dmg 用 dmg 后缀 x64 grep file 输出（实为 x86_64，永不命中，v0.4.6 实锤）');
if (!/Packaged E2E smoke \(win-unpacked\)/.test(rel) || !/Verify dmg contents/.test(rel))
  fails.push('release.yml: 缺打包产物验证（win-unpacked 冒烟 / 双 dmg 挂载校验）');
// SHA256SUMS 只扫顶层安装包（CI P2：递归收进 win-unpacked 未发布 exe，校验文件永远验不过）
if (/Get-ChildItem[^\n]*-Recurse[^\n]*SHA256SUMS|Get-ChildItem dist -Recurse/.test(rel))
  fails.push('release.yml: SHA256SUMS 递归扫描 dist，应只扫顶层安装包');
// publish 已发布守卫必须分页（P3：只看第一页老 tag 守卫假绿）
if (!/gh api --paginate[^\n]*releases/.test(rel))
  fails.push('release.yml: publish 守卫未 --paginate 分页查 releases');
// publish job 必须显式 contents:write，构建 job 不得 write
for (const job of ['test', 'build-win', 'build-mac']) {
  const seg = (rel.split(new RegExp('^ {2}' + job + ':', 'm'))[1] || '').split(/^ {2}\w[\w-]*:/m)[0];
  if (/contents:\s*write/.test(seg)) fails.push(`release.yml: ${job} job 不应有 contents:write`);
}

// gallery-dl mac 引擎锁定（4.4）
const gal = stripComments(fs.readFileSync(path.join(wfDir, 'gallery-dl-mac.yml'), 'utf8'));
if (!/GALLERY_DL_VERSION:\s*['"]?v?\d+\.\d+\.\d+/.test(gal)) fails.push('gallery-dl-mac.yml: gallery-dl 版本未锁定（现为浮动取最新 tag）');
if (!/MINIFORGE_VERSION:/.test(gal)) fails.push('gallery-dl-mac.yml: Miniforge 版本未锁定');
if (/ls-remote/.test(gal)) fails.push('gallery-dl-mac.yml: 仍用 ls-remote 浮动解析 gallery-dl tag');
if (!/binary-manifest|BINARIES\.md|manifest.*license|许可证/.test(gal))
  fails.push('gallery-dl-mac.yml: manifest 未含许可证/构建方式字段（4.4 二进制 manifest）');
// CI P2：并发锁 + 原子替换（禁预删除）+ 上传后校验 + 上游 commit 断言 + 哈希锁定文件
// P1：并发锁只留 job 级（顶层同组死锁，见上方通用断言）；job 级组名按 tag 分组不得退化
if (/^concurrency:/m.test(gal)) fails.push('gallery-dl-mac.yml: 顶层 concurrency 应删除（与 job 级同组死锁，只留 job 级）');
if (!/^ {4}concurrency:\s*\n {6}group: gallery-dl-mac-assets-/m.test(gal))
  fails.push('gallery-dl-mac.yml: 缺 job 级 concurrency 并发锁（定时/手动/发布三路可同时替换资产）');
// P2 安全组⑥：手动 dispatch 默认不得覆盖已发布资产（打失效 pin），
// 须 overwrite_published 显式确认；守卫在 dispatch wrapper，删了 CI 必须红
const galAssets = stripComments(fs.readFileSync(path.join(wfDir, 'gallery-dl-mac-assets.yml'), 'utf8'));
if (!/overwrite_published:/.test(galAssets) || !/OVERWRITE_PUBLISHED/.test(galAssets)
  || !/默认拒绝覆盖/.test(galAssets))
  fails.push('gallery-dl-mac-assets.yml: 缺 overwrite_published 显式确认守卫（手动 dispatch 可覆盖已发布资产打失效 pin）');
const uploadIdx = galAssets.indexOf('gh release upload');
const deleteIdx = galAssets.indexOf('-X DELETE');
if (deleteIdx !== -1 && uploadIdx !== -1 && deleteIdx < uploadIdx)
  fails.push('gallery-dl-mac-assets.yml: 上传前预删除资产（非原子替换，中途失败 latest 不一致）');
if (!/gh release download/.test(galAssets) || !/上传后校验/.test(galAssets))
  fails.push('gallery-dl-mac-assets.yml: 缺上传后回下载校验');
// v0.4.6 startup failure 防回归：reusable workflow 权限上限静态校验。
// GitHub 触发时校验整个调用图，被调用文件任一 job 请求的 contents 权限
// 不得超过调用 job 上限（带 if 跳过也不例外）——超了整条流水线
// startup failure、零 job 零日志。逐个本地 uses 调用核对。
{
  const LEVEL = { none: 0, read: 1, write: 2 };
  const contentsLevel = (seg) => {
    const m = /permissions:\s*\n((?:\s+\S.*\n?)+)/.exec(seg);
    if (!m) return null;
    const c = /contents:\s*(none|read|write)/.exec(m[1]);
    return c ? LEVEL[c[1]] : 0;
  };
  const jobSegs = (src) => {
    const jobsPart = src.split(/^jobs:\s*$/m)[1] || '';
    return jobsPart.split(/^ {2}(?=[\w-]+:\s*$)/m).filter(s => /^[\w-]+:/.test(s));
  };
  for (const f of fs.readdirSync(wfDir).filter(x => /\.ya?ml$/.test(x))) {
    const src = stripComments(fs.readFileSync(path.join(wfDir, f), 'utf8'));
    const topLevel = contentsLevel(src.split(/^jobs:\s*$/m)[0]);
    for (const seg of jobSegs(src)) {
      const use = /uses:\s*\.\/\.github\/workflows\/([\w.-]+\.ya?ml)/.exec(seg);
      if (!use) continue;
      const caller = contentsLevel(seg) ?? topLevel;
      const calleePath = path.join(wfDir, use[1]);
      if (!fs.existsSync(calleePath)) { fails.push(`${f}: 调用的本地 workflow 不存在: ${use[1]}`); continue; }
      const callee = stripComments(fs.readFileSync(calleePath, 'utf8'));
      const calleeTop = contentsLevel(callee.split(/^jobs:\s*$/m)[0]);
      for (const cseg of jobSegs(callee)) {
        const lvl = contentsLevel(cseg) ?? calleeTop;
        if (caller !== null && lvl !== null && lvl > caller)
          fails.push(`${f}: 被调用 ${use[1]} 的 job 请求 contents 权限高于调用方上限（startup failure，v0.4.6 实锤）`);
      }
    }
  }
  // 构建 workflow 本身不得再出现 write（写资产只在 dispatch wrapper）
  if (/contents:\s*write/.test(gal))
    fails.push('gallery-dl-mac.yml: 构建 workflow 出现 contents:write（写资产应只在 gallery-dl-mac-assets.yml）');
}
for (const k of ['GALLERY_DL_COMMIT', 'WHISPER_COMMIT'])
  if (!new RegExp(k + ":\\s*'[0-9a-f]{40}'").test(gal)) fails.push(`gallery-dl-mac.yml: ${k} 未 pin 40 位 commit`);
if (!/rev-parse HEAD/.test(gal)) fails.push('gallery-dl-mac.yml: clone 后未断言上游 commit');
const reqPath = path.join(ROOT, '.github/requirements/pyinstaller-macos.txt');
if (!fs.existsSync(reqPath)) fails.push('缺 .github/requirements/pyinstaller-macos.txt 哈希锁定文件');
else {
  const req = fs.readFileSync(reqPath, 'utf8');
  for (const m of req.matchAll(/^([A-Za-z0-9_.-]+)==([^\s\\]+)/gm)) {
    const seg = req.slice(m.index, req.indexOf('\n', req.indexOf('--hash', m.index)) + 1);
    if (!/--hash=sha256:[0-9a-f]{64}/.test(seg)) fails.push(`pyinstaller-macos.txt: ${m[1]}==${m[2]} 缺 sha256 哈希`);
  }
}

if (fails.length) { fails.forEach(f => console.error('FAIL:', f)); process.exit(1); }
console.log(`WORKFLOWS PASS: Actions 全 pin SHA、Node ${NODE_VERSION} 统一、npm ci、release 前置 test+单 publish、mac 引擎版本锁定`);
