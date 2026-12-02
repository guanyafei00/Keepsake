// C6 页化 + 自动摘要（2026-12-02 主理人拍板）单测
// 纯函数：lib/mcp.js readLogSlice/groupByDay；其余（enqueueSummary/IPC）走 verify_fused 静态断言
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');
const mcp = require(path.join(__dirname, '..', 'app', 'lib', 'mcp'));

let pass = 0, fail = 0;
function t(name, cond) {
  if (cond) { pass++; console.log('PASS', name); }
  else { fail++; console.log('FAIL', name); }
}

// ---- readLogSlice ----
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-log-'));
const f = path.join(tmp, 'calls.jsonl');

// 1. 文件不存在 = 空列表不炸
let r = mcp.readLogSlice(path.join(tmp, 'nope.jsonl'));
t('文件不存在 → 空列表', r.calls.length === 0 && !r.truncated);

// 2. 正常读：3 行 → 最新在前
fs.writeFileSync(f, [
  JSON.stringify({ at: 1, tool: 'a' }),
  JSON.stringify({ at: 2, tool: 'b' }),
  JSON.stringify({ at: 3, tool: 'c' }),
].join('\n'));
r = mcp.readLogSlice(f);
t('3 行全读', r.calls.length === 3 && !r.truncated);
t('最新在前（反转）', r.calls[0].tool === 'c' && r.calls[2].tool === 'a');

// 3. 坏行过滤：混入非 JSON 行不炸
fs.writeFileSync(f, 'not-json\n' + JSON.stringify({ at: 9, tool: 'ok' }) + '\n');
r = mcp.readLogSlice(f);
t('坏行过滤', r.calls.length === 1 && r.calls[0].tool === 'ok');

// 4. 超 maxBytes 掐头：保留尾部，掐掉开头半行，truncated=true
const big = Array.from({ length: 50 }, (_, i) => JSON.stringify({ at: i, tool: 't' + i })).join('\n');
fs.writeFileSync(f, big);
r = mcp.readLogSlice(f, 300);   // 故意很小的上限
t('超限 truncated=true', r.truncated);
t('掐头后无半行（全是可解析行）', r.calls.every(c => c && c.tool && c.tool.startsWith('t')));
t('掐头后保留的是最新部分', Number(r.calls[0].at) > Number(r.calls[r.calls.length - 1].at));

// ---- groupByDay ----
// 5. 空输入
t('空归组', mcp.groupByDay([]).length === 0);

// 6. 同天归一组、组内顺序保持
const day = new Date(2026, 11, 2, 10, 30).getTime();
const day2 = new Date(2026, 11, 1, 9, 0).getTime();
const g = mcp.groupByDay([
  { at: day, tool: 'x1' }, { at: day + 1, tool: 'x2' }, { at: day2, tool: 'y1' },
]);
t('两天归两组', g.length === 2);
t('组顺序 = 首次出现顺序（最新在前输入）', g[0].day === '2026-12-02' && g[1].day === '2026-12-01');
t('组内计数', g[0].calls.length === 2 && g[1].calls.length === 1);
t('组内顺序保持（沿用输入顺序，不自行排序）', g[0].calls[0].tool === 'x1');

// 7. 日期补零（月/日个位数）
const jan5 = new Date(2026, 0, 5).getTime();
t('日期补零', mcp.groupByDay([{ at: jan5 }])[0].day === '2026-01-05');

// 8. 跨年月边界
const feb = new Date(2027, 1, 28).getTime();
t('二月边界', mcp.groupByDay([{ at: feb }])[0].day === '2027-02-28');

fs.rmSync(tmp, { recursive: true, force: true });
console.log(`\n${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
