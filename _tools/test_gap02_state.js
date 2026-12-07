// GAP-02 状态机单测：三槽正交模型（与 index.html subUiState 同逻辑）
'use strict';
let pass = 0, fail = 0;
function t(name, cond) { if (cond) { pass++; console.log('  ok', name); } else { fail++; console.log('  FAIL', name); } }

function subUiState(s, now = Date.now()) {
  const paused = !!(s.userPaused || s.paused);
  const coolLeft = Math.max(0, (s._observability?.cooldownUntil || 0) - now);
  const recentFail = !!(s.lastError && (!s.lastCheck || (s.lastFailAt || 0) > (s.lastCheck || 0)));
  const goneN = s.sourceDeleted || 0;
  let health;
  if (paused) health = { bucket:'paused', tone:'', label:'已暂停' };
  else if (recentFail) health = { bucket:'attention', tone:'err', label:'检查失败' };
  else if (coolLeft > 0) health = { bucket:'attention', tone:'warn', label:'冷却中' };
  else if (!s.lastCheck) health = { bucket:'ok', tone:'', label:'待首检' };
  else health = { bucket:'ok', tone:'ok', label:'正常' };
  if (goneN > 0) {
    health.bucket = 'attention';
    health.tone = 'err';
    if (health.label !== '检查失败') health.label = health.label === '正常' || health.label === '待首检' ? '源头已删' : `源头已删·${health.label}`;
  }
  return { ...health, coolLeft, gone: goneN > 0, recentFail };
}

const NOW = 1000000;
// 1) 正常
let r = subUiState({ lastCheck: NOW - 1000 }, NOW);
t('正常态', r.bucket === 'ok' && r.label === '正常' && r.tone === 'ok');
// 2) 暂停无删帖
r = subUiState({ userPaused: true, lastCheck: NOW - 1000 }, NOW);
t('暂停→已暂停', r.bucket === 'paused' && r.label === '已暂停');
// 3) 暂停 + 删帖：红警不被掩盖（旧缺陷核心用例）
r = subUiState({ userPaused: true, lastCheck: NOW - 1000, sourceDeleted: 3 }, NOW);
t('暂停+删帖 → attention/err', r.bucket === 'attention' && r.tone === 'err');
t('暂停+删帖 → 标签合并', r.label === '源头已删·已暂停' && r.gone === true);
// 4) 冷却 + 删帖
r = subUiState({ lastCheck: NOW - 1000, sourceDeleted: 2, _observability: { cooldownUntil: NOW + 600000 } }, NOW);
t('冷却+删帖 → attention/err', r.bucket === 'attention' && r.tone === 'err' && r.label === '源头已删·冷却中' && r.coolLeft > 0);
// 5) 冷却无删帖
r = subUiState({ lastCheck: NOW - 1000, _observability: { cooldownUntil: NOW + 600000 } }, NOW);
t('冷却→warn 冷却中', r.bucket === 'attention' && r.tone === 'warn' && r.label === '冷却中');
// 6) 删帖无其他异常
r = subUiState({ lastCheck: NOW - 1000, sourceDeleted: 1 }, NOW);
t('仅删帖 → 源头已删 err', r.bucket === 'attention' && r.label === '源头已删');
// 7) 首检失败（lastCheck 空 + lastError）→ 检查失败（不再误判待首检/尚未检查）
r = subUiState({ lastError: 'timeout' }, NOW);
t('首检失败 → 检查失败 err', r.bucket === 'attention' && r.label === '检查失败' && r.recentFail === true);
// 8) 待首检（无 error 无 lastCheck）
r = subUiState({}, NOW);
t('纯待首检', r.bucket === 'ok' && r.label === '待首检' && r.recentFail === false);
// 9) 待首检 + 删帖
r = subUiState({ sourceDeleted: 5 }, NOW);
t('待首检+删帖 → 源头已删', r.bucket === 'attention' && r.label === '源头已删' && r.gone === true);
// 10) 检查失败 + 删帖：label 保持「检查失败」（删帖徽章独立渲染计数）
r = subUiState({ lastError: 'x', lastCheck: NOW - 5000, lastFailAt: NOW - 1000, sourceDeleted: 2 }, NOW);
t('失败+删帖 → 检查失败 err/attention', r.bucket === 'attention' && r.tone === 'err' && r.label === '检查失败');

console.log(`\nGAP-02 unit: ${pass} pass / ${fail} fail`);
process.exit(fail ? 1 : 0);
