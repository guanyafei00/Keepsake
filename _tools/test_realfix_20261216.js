#!/usr/bin/env node
// 2026-12-16 真机三项回归：引擎探测细节/退避、博主页返回、AI 接口去重
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const eb = require('../app/lib/engines_boot.js');
const html = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8');
let n = 0;
const ok = (name, fn) => Promise.resolve().then(fn).then(() => { n++; console.log('PASS', name); });

(async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-realfix-'));
  // 探测失败带 stderr 细节（旧实现 stdio ignore 全吞）
  const bad = path.join(dir, 'bad.sh');
  fs.writeFileSync(bad, '#!/bin/sh\necho "missing libfoo.dll" >&2\nexit 3\n'); fs.chmodSync(bad, 0o755);
  await ok('探测失败显形 stderr+exit', async () => {
    const r = await eb._quickProbeDetailed(bad, ['--version'], 5000, { sleepImpl: async () => {} });
    assert.strictEqual(r.ok, false);
    assert.match(r.detail, /exit 3/); assert.match(r.detail, /libfoo/);
  });
  // 瞬时失败退避重试后成功（杀软占用口径）
  const flaky = path.join(dir, 'flaky.sh'), cnt = path.join(dir, 'cnt');
  fs.writeFileSync(flaky, `#!/bin/sh\nc=$(cat ${cnt} 2>/dev/null || echo 0); c=$((c+1)); echo $c > ${cnt}; [ $c -ge 3 ] && echo 1.2.3 && exit 0; exit 1\n`);
  fs.chmodSync(flaky, 0o755);
  await ok('瞬时失败退避重试成功', async () => {
    const r = await eb._quickProbeDetailed(flaky, ['--version'], 5000, { sleepImpl: async () => {} });
    assert.strictEqual(r.ok, true);
  });
  // whisper --help 打印 usage 后 exit 1 也判活
  const help = path.join(dir, 'help.sh');
  fs.writeFileSync(help, '#!/bin/sh\necho "usage: whisper-cli [options]"\nexit 1\n'); fs.chmodSync(help, 0o755);
  await ok('--help usage 判活', async () => {
    const r = await eb._quickProbeDetailed(help, ['--help'], 5000, { sleepImpl: async () => {} });
    assert.strictEqual(r.ok, true);
  });
  await ok('ENOENT 不重试判坏', async () => {
    const r = await eb._quickProbeDetailed(path.join(dir, 'nope'), ['--version'], 5000, { sleepImpl: async () => { throw new Error('不应重试'); } });
    assert.strictEqual(r.ok, false);
  });
  // 博主组内页返回：lib-head 不再整块隐藏 + 作者头内显式返回钮
  await ok('组内页返回钮可见', () => {
    assert.ok(!html.includes("lh.style.display = libGroup ? 'none'"), 'lib-head 不得组内隐藏');
    assert.ok(html.includes('onclick="backLibGroup()" title="返回订阅列表"'), '作者头返回钮');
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
