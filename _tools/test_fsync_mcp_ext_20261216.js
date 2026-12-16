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
const crypto = require('crypto');
const ROOT = path.join(__dirname, '..');
const src = p => fs.readFileSync(path.join(ROOT, p), 'utf8');
let pass = 0, fail = 0;
function T(name, fn) { try { fn(); pass++; console.log('PASS', name); } catch (e) { fail++; console.log('FAIL', name, '-', e.message); } }

T('① 全量 fsyncSync 白名单：仅 jsonfile/credfile 可裸调', () => {
  // 旧正则只盯 fsyncSync(fd) 这一种拼写：换个变量名（fsyncSync(outFd)）、
  // 加空格（fsyncSync( fd )）就漏检。放宽为全量 fsyncSync( 计数，白名单
  // 外一律不许出现——统一走 jsonfile.fsyncFd/fsyncFile（best-effort）。
  // 白名单两家各有正当理由：jsonfile 是统一入口本身；credfile 凭据写
  // fsync 失败须严格报错保留旧文件（不走 best-effort，见其注释）。
  const WHITELIST = new Set(['jsonfile.js', 'credfile.js']);
  const files = fs.readdirSync(path.join(ROOT, 'app/lib')).filter(n => n.endsWith('.js'))
    .map(n => ['app/lib/' + n, n]);
  files.push(['app/main.js', 'main.js']);
  for (const [rel, name] of files) {
    // 不剥注释：粗剥 // 会把 URL 字符串后的真调用一并剥掉藏匿漏检；
    // 注释里写 fsyncSync( 触发误报时改注释措辞即可，宁严勿漏。
    const calls = [...src(rel).matchAll(/\bfsyncSync\s*\(/g)].length;
    if (WHITELIST.has(name))
      assert.ok(calls >= 1, rel + ' 在白名单却无 fsyncSync 调用（fsync 被删光？白名单失去意义）');
    else
      assert.strictEqual(calls, 0, rel + ' 有 ' + calls + ' 处裸 fsyncSync，须改走 jsonfile.fsyncFd/fsyncFile');
  }
});
T('① fsyncFd/fsyncFile best-effort 行为：真调用、EPERM 不抛且报 false', () => {
  const { fsyncFd, fsyncFile } = require(path.join(ROOT, 'app/lib/jsonfile.js'));
  assert.strictEqual(typeof fsyncFd, 'function', 'jsonfile 须导出 fsyncFd 统一入口');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-fsync-'));
  const f = path.join(dir, 'ffmpeg.exe.part');
  fs.writeFileSync(f, 'x'.repeat(1024));
  // 正常 fd：真同步并报 true（旧断言只查不抛，空实现也能过）
  let fd = fs.openSync(f, 'r+');
  assert.strictEqual(fsyncFd(fd), true); fs.closeSync(fd);
  assert.strictEqual(fsyncFile(f), true);
  // 模拟 Win 只读 fd EPERM：fsyncSync 抛错时不抛、报 false、且确实调用过
  const orig = fs.fsyncSync; let calls = 0;
  fs.fsyncSync = () => { calls++; const e = new Error('EPERM'); e.code = 'EPERM'; throw e; };
  try {
    fd = fs.openSync(f, 'r');
    assert.strictEqual(fsyncFd(fd), false); fs.closeSync(fd);
    assert.strictEqual(fsyncFile(f), false);
    assert.ok(calls >= 2, 'fsync 必须真调用而非空转，calls=' + calls);
  } finally { fs.fsyncSync = orig; }
  // 只读文件（r+ 打开失败回落 r）同样不抛
  fs.chmodSync(f, 0o444); fsyncFile(f); fs.chmodSync(f, 0o644);
  fs.rmSync(dir, { recursive: true, force: true });
});
T('① 注释串行错位防回归：netguard/manifestPin/downloadSource 注释各归其行', () => {
  const au = src('app/lib/autoupdate.js').split('\n');
  const ng = au.find(l => l.includes("require('./netguard')"));
  const jf = au.find(l => l.includes("require('./jsonfile')"));
  assert.ok(/SSRF/.test(ng) && !/SSRF/.test(jf) && /fsync/.test(jf), 'autoupdate 注释错位');
  const eb = src('app/lib/engines_boot.js').split('\n');
  const line = m => eb.find(l => l.includes(m));
  assert.ok(/清单 pin/.test(line("require('./manifest_pin')")), 'engines_boot manifestPin 注释错位');
  assert.ok(/下载源选择/.test(line("require('./download_source')")), 'engines_boot downloadSource 注释错位');
  assert.ok(/SSRF/.test(line("require('./netguard')")), 'engines_boot netguard 注释错位');
  assert.ok(!/SSRF|下载源选择|清单 pin/.test(line("require('./jsonfile')")), 'engines_boot jsonfile 行串了他人注释');
});
T('② MCP 多客户端 confs + UI 切换', () => {
  const main = src('app/main.js') + src('app/lib/ipc_mcp.js');   // S3 B6：mcp 域已迁模块
  assert.ok(/confs\s*=/.test(main) && /mcp_servers\.keepsake/.test(main) && /claude mcp add/.test(main), 'main 未产出 Codex/Claude Code 配置');
  const idx = src('app/index.html');
  for (const v of ['claude', 'cursor', 'workbuddy', 'codex', 'claudeCode'])
    assert.ok(idx.includes(`value="${v}"`), 'UI 缺客户端选项 ' + v);
  assert.ok(/switchMcpClient/.test(idx), 'UI 缺切换逻辑');
  const readme = src('README.md');
  assert.ok(/config\.toml/.test(readme) && /WorkBuddy/.test(readme), 'README 缺多客户端表');
});
T('② buildMcpConfs 真断言：win32 PowerShell 转义 / POSIX 转义 / TOML 可解析', () => {
  // 从 main.js 抽 [mcp-confs-pure] 段真跑（main 本体 require electron
  // 不能直接加载；抽段跑的是出厂代码原文，不是测试里复制的影子实现）
  const main = src('app/main.js') + src('app/lib/ipc_mcp.js');   // S3 B6：mcp 域已迁模块
  const m = main.match(/\/\/ \[mcp-confs-pure\][\s\S]*?\n(  function buildMcpConfs[\s\S]*?)\n  \/\/ \[\/mcp-confs-pure\]/);
  assert.ok(m, 'main 缺 [mcp-confs-pure] 纯函数段');
  const buildMcpConfs = new Function(m[1] + '\nreturn buildMcpConfs;')();
  assert.strictEqual(typeof buildMcpConfs, 'function');

  // PowerShell 单引号词法解析器：'' 是转义单引号，其余字符全字面
  const parsePsWord = cmd => {
    const rest = cmd.slice(cmd.indexOf(' -- ') + 4);
    assert.ok(rest.startsWith("'"), 'win32 命令路径须单引号包裹: ' + cmd);
    let out = '', i = 1;
    for (;;) {
      assert.ok(i < rest.length, 'PowerShell 单引号未闭合: ' + cmd);
      if (rest[i] === "'") {
        if (rest[i + 1] === "'") { out += "'"; i += 2; continue; }
        i++; break;
      }
      out += rest[i++];
    }
    assert.strictEqual(rest.slice(i), '', '引号后有残余词法垃圾: ' + cmd);
    return out;
  };
  // POSIX shell 单词解析器：'...' 字面段 + \' 转义段拼接
  const parsePosixWord = cmd => {
    const rest = cmd.slice(cmd.indexOf(' -- ') + 4);
    let out = '', i = 0;
    while (i < rest.length) {
      if (rest[i] === "'") {
        const end = rest.indexOf("'", i + 1);
        assert.ok(end > i, 'POSIX 单引号未闭合: ' + cmd);
        out += rest.slice(i + 1, end); i = end + 1;
      } else if (rest[i] === '\\' && i + 1 < rest.length) { out += rest[i + 1]; i += 2; }
      else assert.fail('POSIX 命令含未引用字符（会被拆词/展开）: ' + cmd);
    }
    return out;
  };

  const winExe = "C:\\Users\\O'Brien\\Keepsake App\\Keepsake.exe";
  const win = buildMcpConfs(winExe, 'win32');
  assert.strictEqual(parsePsWord(win.claudeCode), winExe, 'win32 路径经 PowerShell 词法须原样还原');
  assert.ok(win.claudeCode.includes("O''Brien"), "win32 内嵌单引号须 '' 双写: " + win.claudeCode);
  assert.ok(!win.claudeCode.includes("'\\''"), 'win32 不得残留 POSIX 转义: ' + win.claudeCode);
  assert.ok(/PowerShell/.test(win.note) && /cmd/.test(win.note), 'win32 note 须提醒 PowerShell/勿用 cmd: ' + win.note);

  const macExe = "/Users/o'brien/Keepsake $App/Keepsake";
  const mac = buildMcpConfs(macExe, 'darwin');
  assert.strictEqual(parsePosixWord(mac.claudeCode), macExe, 'POSIX 路径经 shell 词法须原样还原');
  assert.ok(!/PowerShell/.test(mac.note), '非 win32 note 不应提 PowerShell');

  // JSON 配置可解析且 command 原样
  for (const [confs, exe] of [[win, winExe], [mac, macExe]]) {
    const j = JSON.parse(confs.json);
    assert.strictEqual(j.mcpServers.keepsake.command, exe);
    assert.strictEqual(j.mcpServers.keepsake.env.KEEPSAKE_MCP, '1');
  }
  // Codex TOML 真解析（python tomllib，pack_extension 本就依赖 python）：
  // 反斜杠/单引号/空格路径 round-trip 不丢字
  const { execFileSync } = require('child_process');
  const py = process.platform === 'win32' ? 'python' : 'python3';
  for (const [confs, exe] of [[win, winExe], [mac, macExe]]) {
    const out = execFileSync(py, ['-c',
      'import sys, tomllib, json; print(json.dumps(tomllib.loads(sys.stdin.read())))'],
      { input: confs.codex, encoding: 'utf8' });
    const toml = JSON.parse(out);
    assert.strictEqual(toml.mcp_servers.keepsake.command, exe, 'TOML command 须原样还原');
    assert.deepStrictEqual(toml.mcp_servers.keepsake.args, []);
    assert.strictEqual(toml.mcp_servers.keepsake.env.KEEPSAKE_MCP, '1');
  }
});
T('③ 插件图标齐全 + 发布附件 + 入口说明', () => {
  const mf = JSON.parse(src('extension/manifest.json'));
  assert.strictEqual(mf.name, 'Keepsake 收藏按钮');
  for (const rel of Object.values(mf.icons))
    assert.ok(fs.existsSync(path.join(ROOT, 'extension', rel)), '缺图标 ' + rel);
  const rel = src('.github/workflows/release.yml');
  assert.ok(/pack_extension\.js/.test(rel), 'release 未打包插件 zip');
  // 钉名恰好一份 + 纳入 SHA256SUMS：通配 cp（旧版 zip 并存会双挂）不得回归
  assert.ok(!/cp release\/Keepsake-Extension-\*\.zip/.test(rel), '插件 zip 不得通配 cp');
  assert.ok(/extension\/manifest\.json'\).*version|manifest\.json.*version/.test(rel)
    && /cp "release\/\$ZIP" dist-all\//.test(rel), 'release 未按 manifest 版本钉名 cp');
  assert.ok(/sha256sum "\$ZIP" >> SHA256SUMS\.txt/.test(rel), '插件 zip 未纳入 SHA256SUMS.txt');
  // 资产断言行为：全集齐全放行；双 zip/错版本/未入 SUMS/哈希不符逐一拒绝
  const { checkReleaseAssets, MAC_BINARIES, MANIFESTS, WHISPER_WIN } = require('./check_release_assets');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-assets-'));
  const zip = 'Keepsake-Extension-' + mf.version + '.zip';
  const all = [...MAC_BINARIES, ...MANIFESTS, ...WHISPER_WIN, 'bili-probe.exe',
    'Keepsake-Setup-9.9.9.exe', 'Keepsake-9.9.9-x64.dmg', 'Keepsake-9.9.9-arm64.dmg', zip];
  for (const n of all) fs.writeFileSync(path.join(dir, n), 'x-' + n);
  const sumLine = n => crypto.createHash('sha256').update(fs.readFileSync(path.join(dir, n))).digest('hex') + '  ' + n + '\n';
  const writeSums = (win, mac) => {
    fs.writeFileSync(path.join(dir, 'SHA256SUMS.txt'), win.map(sumLine).join(''));
    fs.writeFileSync(path.join(dir, 'SHA256SUMS-mac.txt'), mac.map(sumLine).join(''));
  };
  writeSums(['Keepsake-Setup-9.9.9.exe', zip], ['Keepsake-9.9.9-x64.dmg', 'Keepsake-9.9.9-arm64.dmg']);
  assert.strictEqual(checkReleaseAssets(dir).ok, true, '全集齐全应放行: ' + checkReleaseAssets(dir).missing);
  fs.writeFileSync(path.join(dir, 'Keepsake-Extension-0.0.1.zip'), 'old');
  assert.strictEqual(checkReleaseAssets(dir).ok, false, '双份插件 zip（旧版并存）须拒绝');
  fs.unlinkSync(path.join(dir, 'Keepsake-Extension-0.0.1.zip'));
  fs.renameSync(path.join(dir, zip), path.join(dir, 'Keepsake-Extension-9.9.9.zip'));
  assert.strictEqual(checkReleaseAssets(dir).ok, false, '插件 zip 版本与 manifest 不符须拒绝');
  fs.renameSync(path.join(dir, 'Keepsake-Extension-9.9.9.zip'), path.join(dir, zip));
  writeSums(['Keepsake-Setup-9.9.9.exe'], ['Keepsake-9.9.9-x64.dmg', 'Keepsake-9.9.9-arm64.dmg']);
  assert.ok(checkReleaseAssets(dir).missing.some(m => m.includes(zip)), '插件 zip 未入 SHA256SUMS 须拒绝');
  writeSums(['Keepsake-Setup-9.9.9.exe', zip], ['Keepsake-9.9.9-x64.dmg']);
  assert.strictEqual(checkReleaseAssets(dir).ok, false, 'dmg 未入 SHA256SUMS-mac 须拒绝');
  writeSums(['Keepsake-Setup-9.9.9.exe', zip], ['Keepsake-9.9.9-x64.dmg', 'Keepsake-9.9.9-arm64.dmg']);
  fs.appendFileSync(path.join(dir, zip), 'tamper');
  assert.strictEqual(checkReleaseAssets(dir).ok, false, 'SUMS 哈希与资产不一致须拒绝');
  fs.rmSync(dir, { recursive: true, force: true });
  assert.ok(src('app/index.html').includes('Keepsake 收藏按钮'), 'UI 未写插件名');
  assert.ok(/Keepsake-Extension-\*\.zip/.test(src('README.md')), 'README 未写插件下载');
});
console.log(`----\nfsync_mcp_ext: ${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
