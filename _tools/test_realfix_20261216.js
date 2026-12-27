#!/usr/bin/env node
// 2026-12-16 真机三项回归：引擎探测细节/退避、博主页返回、AI 接口去重
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const eb = require('../app/lib/engines_boot.js');
const html = require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'index.html')) + require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'ui.js')) + require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'ui.css'))   ; // S5a
let n = 0;
const ok = (name, fn) => Promise.resolve().then(fn).then(() => { n++; console.log('PASS', name); });

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-realfix-'));
  // 探测失败带 stderr 细节（旧实现 stdio ignore 全吞）。
  // hermetic（2026-12-16）：fixture 平台自适应——spawn 无 shell，Windows 不能跑 .sh/.cmd
  // （Node 18+ 对 .bat/.cmd 无 shell 直接 EINVAL），统一用 process.execPath 跑 JS 脚本，
  // 两平台退出码/stderr/usage 语义一致。
  const WIN = process.platform === 'win32';
  const probeOf = (p, args) => eb._quickProbeDetailed(WIN ? process.execPath : p, WIN ? [p, ...args] : args, 5000, { sleepImpl: async () => {} });
  const bad = path.join(dir, 'bad' + (WIN ? '.js' : '.sh'));
  fs.writeFileSync(bad, WIN ? 'process.stderr.write("missing libfoo.dll\\n"); process.exit(3);\n' : '#!/bin/sh\necho "missing libfoo.dll" >&2\nexit 3\n');
  if (!WIN) fs.chmodSync(bad, 0o755);
  await ok('探测失败显形 stderr+exit', async () => {
    const r = await probeOf(bad, ['--version']);
    assert.strictEqual(r.ok, false);
    assert.match(r.detail, /exit 3/); assert.match(r.detail, /libfoo/);
  });
  // 瞬时失败退避重试后成功（杀软占用口径）
  const cnt = path.join(dir, 'cnt');
  const flaky = path.join(dir, 'flaky' + (WIN ? '.js' : '.sh'));
  fs.writeFileSync(flaky, WIN
    ? `const fs = require('fs'); let c = 0; try { c = parseInt(fs.readFileSync(${JSON.stringify(cnt)}, 'utf8'), 10) || 0; } catch (e) {} c++; fs.writeFileSync(${JSON.stringify(cnt)}, String(c)); if (c >= 3) { process.stdout.write('1.2.3\\n'); process.exit(0); } process.exit(1);\n`
    : `#!/bin/sh\nc=$(cat ${cnt} 2>/dev/null || echo 0); c=$((c+1)); echo $c > ${cnt}; [ $c -ge 3 ] && echo 1.2.3 && exit 0; exit 1\n`);
  if (!WIN) fs.chmodSync(flaky, 0o755);
  await ok('瞬时失败退避重试成功', async () => {
    const r = await probeOf(flaky, ['--version']);
    assert.strictEqual(r.ok, true);
  });
  // whisper --help 打印 usage 后 exit 1 也判活
  const help = path.join(dir, 'help' + (WIN ? '.js' : '.sh'));
  fs.writeFileSync(help, WIN ? 'process.stdout.write("usage: whisper-cli [options]\\n"); process.exit(1);\n' : '#!/bin/sh\necho "usage: whisper-cli [options]"\nexit 1\n');
  if (!WIN) fs.chmodSync(help, 0o755);
  await ok('--help usage 判活', async () => {
    const r = await probeOf(help, ['--help']);
    assert.strictEqual(r.ok, true);
  });
  await ok('ENOENT 不重试判坏', async () => {
    const r = await eb._quickProbeDetailed(path.join(dir, 'nope'), ['--version'], 5000, { sleepImpl: async () => { throw new Error('不应重试'); } });
    assert.strictEqual(r.ok, false);
  });
  // 博主组内页返回：lib-head 不再整块隐藏；返回统一走页头 libBackBtn（2026-12-27 去重：卡内返回钮已撤）
  await ok('组内页返回钮可见', () => {
    assert.ok(!html.includes("lh.style.display = libGroup ? 'none'"), 'lib-head 不得组内隐藏');
    assert.ok(!html.includes('title="返回订阅列表"'), '作者头返回钮不得复现（与页头重复）');
    assert.ok(html.includes('id="libBackBtn"'), '页头返回钮保留');
  });
  // AI 接口去重：无独立「AI 与 MCP」导航入口，set-ai 只归一段
  await ok('AI 接口只留一处', () => {
    assert.ok(!html.includes("c2.textContent='AI 与 MCP'"), '独立入口已撤');
    assert.strictEqual((html.match(/'set-ai'/g) || []).length >= 1, true);
    const groups = html.match(/items:\[[^\]]*'set-ai'[^\]]*\]/g) || [];
    assert.strictEqual(groups.length, 1, 'set-ai 只在一个段 items 里: ' + groups.length);
    assert.ok(!html.includes("log.style.display = window._aiVariant === '10'"), '调用记录不再藏');
  });
  // toast 回滚后缀不重复
  await ok('toast 回滚后缀去重', () => {
    assert.ok(html.includes("!/回滚/.test(r.probeError)"));
  });
  fs.rmSync(dir, { recursive: true, force: true });
  console.log(`----\n${n} PASS / 0 FAIL`);
})().catch(e => { console.error('FAIL', e); process.exit(1); });
