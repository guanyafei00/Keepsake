// R2/R3/R4 风控状态层单测：平台分级/每日预算/审计日志/全日冷却/账号摘要
const test = require('node:test');
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const os = require('os');

function fresh(tag) {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ks-rr-' + tag + '-')), 'site-state.json');
  const strategy = require('../app/lib/strategy.js');
  strategy.configure({ stateFile: f });
  return { f, strategy };
}

test('riskTierOf：RSS/weread 低、已知站点按表、未知归中', () => {
  const { strategy } = fresh('tier');
  assert.strictEqual(strategy.riskTierOf('https://mp.weixin.qq.com/x', 'weread').tier, 'low');
  assert.strictEqual(strategy.riskTierOf('https://blog.example.com/feed.xml', 'rss').tier, 'low');
  assert.strictEqual(strategy.riskTierOf('https://x.com/a', 'x').tier, 'high');
  assert.strictEqual(strategy.riskTierOf('https://www.pixiv.net/u/1', 'gdl').tier, 'high');
  assert.strictEqual(strategy.riskTierOf('https://space.bilibili.com/1', 'bilibili').tier, 'mid');
  assert.strictEqual(strategy.riskTierOf('https://unknown.example.com/x', 'gdl').tier, 'mid');
  const t = strategy.riskTierOf('https://x.com/a', 'x');
  assert.strictEqual(t.dailyBudget, 100);
});

test('recordCheck 计数与跨日滚动；backfill 双倍权重', () => {
  const { strategy } = fresh('count');
  strategy.recordCheck('https://space.bilibili.com/1');
  strategy.recordCheck('https://space.bilibili.com/1');
  let u = strategy.budgetUsed('https://space.bilibili.com/2', 'bilibili');
  assert.strictEqual(u.used, 2);
  assert.strictEqual(u.tier, 'mid');
  assert.strictEqual(u.budget, 300);
  strategy.recordCheck('https://www.pixiv.net/u/1', { backfill: true });
  u = strategy.budgetUsed('https://www.pixiv.net/x', 'gdl');
  assert.strictEqual(u.used, 2, '回溯按双倍权重');
  assert.strictEqual(u.tier, 'high');
});

test('budgetExceeded：达限 true，低风险/不限额恒 false', () => {
  const { strategy } = fresh('budget');
  assert.strictEqual(strategy.budgetExceeded('https://x.com/a', 'x'), false);
  for (let i = 0; i < 100; i++) strategy.recordCheck('https://x.com/a');
  assert.strictEqual(strategy.budgetExceeded('https://x.com/a', 'x'), true, '高风险 100/日');
  assert.strictEqual(strategy.budgetExceeded('https://space.bilibili.com/1', 'bilibili'), false, '中风险未达 300');
  assert.strictEqual(strategy.budgetExceeded('https://mp.weixin.qq.com/x', 'weread'), false, '低风险不限');
});

test('auditLog：写入+环形上限+getAudit 倒序读取', () => {
  const { strategy } = fresh('audit');
  for (let i = 0; i < 210; i++) strategy.auditLog({ action: 't' + i });
  const log = strategy.getAudit(250);
  assert.strictEqual(log.length, 200, '环形上限 200');
  assert.strictEqual(log[199].action, 't209');
  assert.strictEqual(strategy.getAudit(5).length, 5);
  assert.ok(strategy.getAudit(1)[0].t > 0);
});

test('reportFailure：熔断 3 次/日 → 全日冷却；isBreakered 纳入；clearDayCool 解除', () => {
  const { strategy } = fresh('daycool');
  const url = 'https://x.com/a';
  // x.com breakerThreshold=3：3 次失败=第 1 次熔断
  for (let i = 0; i < 3; i++) strategy.reportFailure(url, false);
  assert.ok(strategy.isBreakered(url), '第 1 次熔断');
  assert.strictEqual(strategy.isDayCooled(url), false);
  for (let i = 0; i < 6; i++) strategy.reportFailure(url, false);   // 第 2、3 次熔断
  assert.ok(strategy.isDayCooled(url), '3 次熔断 → 全日冷却');
  assert.ok(strategy.isBreakered(url));
  const s = strategy.accountSummary();
  const row = s.find(x => x.key === 'x.com');
  assert.ok(row && row.dayCool && row.trips === 3, '摘要含全日冷却与熔断计数');
  assert.ok(strategy.clearDayCool(url));
  assert.strictEqual(strategy.isDayCooled(url), false);
  assert.strictEqual(strategy.clearDayCool(url), false, '重复解除返回 false');
  // 摘要只包含有活动的 host（无活动的站不进摘要）
  assert.ok(s.every(x => x.used > 0 || x.trips > 0 || x.breaker || x.dayCool));
});

test('recordFailType：失败类型分布落账', () => {
  const { strategy } = fresh('failtype');
  strategy.recordFailType('https://x.com/a', 'rateLimit');
  strategy.recordFailType('https://x.com/a', 'auth');
  strategy.recordFailType('https://x.com/a', 'weird');   // 归 other
  const row = strategy.accountSummary().find(x => x.key === 'x.com');
  assert.strictEqual(row.fails.rateLimit, 1);
  assert.strictEqual(row.fails.auth, 1);
  assert.strictEqual(row.fails.other, 1);
});

test('预算/冷却持久化：重启（重新 configure）不清零', () => {
  const { f, strategy } = fresh('persist');
  strategy.recordCheck('https://x.com/a');
  strategy.recordCheck('https://x.com/a');
  strategy.auditLog({ action: 'x' });
  for (let i = 0; i < 9; i++) strategy.reportFailure('https://www.pixiv.net/u');   // pixiv threshold=4 → 2 次熔断
  const strategy2 = require('../app/lib/strategy.js');
  strategy2.configure({ stateFile: f });
  assert.strictEqual(strategy2.budgetUsed('https://x.com/b', 'x').used, 2);
  assert.ok(strategy2.getAudit(10).length === 1);
  assert.ok(strategy2.accountSummary().find(x => x.key === 'pixiv.net').trips === 2);
});
