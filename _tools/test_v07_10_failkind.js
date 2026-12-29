// V07-10 失败分类同源库 + 诊断包 + 首启引擎步（先红后绿，随实现分批转绿）
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

let pass = 0, fail = 0;
async function t(name, fn) {
  try { await fn(); pass++; console.log('  ✓ ' + name); }
  catch (e) { fail++; console.log('  ✗ ' + name + ' — ' + e.message); }
}

(async () => {
  const failkind = require('../app/lib/failkind.js');
  const riskguard = require('../app/lib/riskguard.js');

  // ---- V07-10b failkind ----
  await t('① classifyFail 五类全覆盖', () => {
    assert.strictEqual(failkind.classifyFail('HTTPS Request: timeout of 30000ms exceeded').kind, 'net');
    assert.strictEqual(failkind.classifyFail('ECONNRESET while reading').kind, 'net');
    assert.strictEqual(failkind.classifyFail('登录已过期，请重新扫码').kind, 'auth');
    assert.strictEqual(failkind.classifyFail('Authentication required; use --cookies').kind, 'auth');
    assert.strictEqual(failkind.classifyFail('HTTP Error 403: Forbidden').kind, 'risk');
    assert.strictEqual(failkind.classifyFail('出现验证码，请滑动完成验证').kind, 'risk');
    assert.strictEqual(failkind.classifyFail('HTTP Error 412 Precondition Failed').kind, 'risk', 'B站限流归风控');
    assert.strictEqual(failkind.classifyFail('ENOSPC: no space left on device').kind, 'disk');
    assert.strictEqual(failkind.classifyFail('磁盘空间不足（剩余 200 MB），已暂停').kind, 'disk');
    assert.strictEqual(failkind.classifyFail('不支持的引擎: xxx').kind, 'other');
    assert.strictEqual(failkind.classifyFail('').kind, 'other');
    assert.strictEqual(failkind.classifyFail(null).kind, 'other');
  });

  await t('② riskguard.classifyError 委托同源：语义与 V07-08 严格一致', () => {
    assert.strictEqual(riskguard.classifyError('请完成滑动验证'), 'captcha');
    assert.strictEqual(riskguard.classifyError('HTTP 403 Forbidden'), 'forbidden');
    assert.strictEqual(riskguard.classifyError('HTTP Error 412'), '', '412 不是风控信号（不记账）');
    assert.strictEqual(riskguard.classifyError('timeout'), '', '网络失败不记账');
    assert.strictEqual(failkind.classifyFail('HTTP 403 Forbidden').riskSignal, 'forbidden', 'riskSignal 真源一致');
  });

  await t('③ queue 快照透传 errorKind（源码断言：done 终态+看门狗终态）', () => {
    const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'lib', 'queue.js'), 'utf8');
    assert.ok(/require\('\.\/failkind'\)/.test(src), 'queue 引 failkind');
    assert.ok(/it\.errorKind = failkind\.classifyFail/.test(src), 'done 终态挂分类');
    assert.ok(/it\.errorKind = 'net'/.test(src), '看门狗终态恒网络类');
  });

  await t('④ UI 任务卡显分类徽标+建议（源码断言）', () => {
    const ui = fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.js'), 'utf8');
    assert.ok(/t\.errorKind/.test(ui), '任务卡读 errorKind');
    assert.ok(/风控/.test(ui) && /登录态/.test(ui), '分类文案在 UI');
  });

  console.log('\n===== V07-10 失败分类 ' + pass + '/' + (pass + fail) + ' =====');
  try { fs.rmSync(TMP, { recursive: true, force: true }); } catch (e) {}
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('HARNESS:', e.message); process.exit(1); });

let TMP = null;
