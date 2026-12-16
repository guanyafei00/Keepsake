#!/usr/bin/env node
// 2026-12-16 真机反馈三项回归：
// ① ffmpeg 更新 EPERM fsync——Win 只读 fd 上 FlushFileBuffers 必 EPERM，
//    引擎换装路径不得再 openSync(x,'r')+fsyncSync 裸奔，统一 jsonfile.fsyncFile（r+ best-effort）。
// ② MCP 只显示 Claude 配置——main 须产出多客户端 confs，UI 须有客户端切换。
// ③ 浏览器插件无处下载——图标齐全、release 流水线打包并挂附件、资产断言要求 zip、UI/README 写清名字与下载。
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const assert = require('assert');
const ROOT = path.join(__dirname, '..');
const src = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
let pass = 0, fail = 0;
function T(name, fn) { try { fn(); pass++; console.log('PASS', name); } catch (e) { fail++; console.log('FAIL', name, '-', e.message); } }

T('① app/lib 无只读 fd 裸 fsync（EPERM 根因）', () => {
  for (const f of fs.readdirSync(path.join(ROOT, 'app/lib')).filter(n => n.endsWith('.js'))) {
    const s = src('app/lib/' + f);
    if (f !== 'jsonfile.js') assert.ok(!/openSync\([^)]*,\s*'r'\)\s*;\s*fs\.fsyncSync/.test(s), f + ' 残留只读 fd fsync');
    if (f !== 'jsonfile.js')
      for (const m of s.matchAll(/fs\.fsyncSync\(fd\)/g))
        assert.ok(s.slice(Math.max(0, m.index - 30), m.index).includes('try'), f + ' fsync 未包 best-effort');
  }
});
T('① fsyncFile 对只读文件不抛（Win EPERM 场景模拟）', () => {
  const { fsyncFile } = require(path.join(ROOT, 'app/lib/jsonfile.js'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-fsync-'));
  const f = path.join(dir, 'ffmpeg.exe.part');
  fs.writeFileSync(f, 'x'.repeat(1024));
  fs.chmodSync(f, 0o444);
  fsyncFile(f);   // 不抛即过
  fs.chmodSync(f, 0o644); fs.rmSync(dir, { recursive: true, force: true });
});
T('② MCP 多客户端 confs + UI 切换', () => {
  const main = src('app/main.js');
  assert.ok(/confs\s*=/.test(main) && /mcp_servers\.keepsake/.test(main) && /claude mcp add/.test(main), 'main 未产出 Codex/Claude Code 配置');
  const idx = src('app/index.html');
  for (const v of ['claude', 'cursor', 'workbuddy', 'codex', 'claudeCode'])
    assert.ok(idx.includes(`value="${v}"`), 'UI 缺客户端选项 ' + v);
  assert.ok(/switchMcpClient/.test(idx), 'UI 缺切换逻辑');
  const readme = src('README.md');
  assert.ok(/config\.toml/.test(readme) && /WorkBuddy/.test(readme), 'README 缺多客户端表');
});
T('③ 插件图标齐全 + 发布附件 + 入口说明', () => {
  const mf = JSON.parse(src('extension/manifest.json'));
  assert.strictEqual(mf.name, 'Keepsake 收藏按钮');
  for (const rel of Object.values(mf.icons))
    assert.ok(fs.existsSync(path.join(ROOT, 'extension', rel)), '缺图标 ' + rel);
  const rel = src('.github/workflows/release.yml');
  assert.ok(/pack_extension\.js/.test(rel) && /Keepsake-Extension-\*\.zip/.test(rel), 'release 未打包/挂插件 zip');
  const { checkReleaseAssets } = require('./check_release_assets');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-assets-'));
  const r = checkReleaseAssets(dir);
  assert.ok(r.missing.some(m => /Keepsake-Extension/.test(m)), '资产断言未要求插件 zip');
  fs.rmSync(dir, { recursive: true, force: true });
  assert.ok(src('app/index.html').includes('Keepsake 收藏按钮'), 'UI 未写插件名');
  assert.ok(/Keepsake-Extension-\*\.zip/.test(src('README.md')), 'README 未写插件下载');
});
console.log(`----\nfsync_mcp_ext: ${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
