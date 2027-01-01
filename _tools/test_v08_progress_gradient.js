// 进度条统一渐变（2027-01-01 反馈：所有进度条都用 .bar 同款品牌渐变，不再有实色/警示色进度条）：
//   ① CSS 统一令牌 --prog-fill = linear-gradient(90deg,var(--acc-bright),var(--acc-soft))
//   ② 全部进度条填充使用 var(--prog-fill)：.bar / .task-prog / .row-progress / .rv-progress /
//      .track·.mini-prog / .dup-prog / .sgc-bfbar
//   ③ 任务行进度不再在 JS 内联 background:var(--sem-warn) 覆盖渐变（冷却/部分成功仍由状态标签语义表达）
// 离线确定性：只读仓库源码，无 electron / 无网络 / 无写盘。
'use strict';
const fs = require('fs'), path = require('path'), assert = require('assert');
const ROOT = path.join(__dirname, '..');
const src = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0, fail = 0;
const t = (name, fn) => {
  try { fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + ' :: ' + (e && e.message || e)); }
};

// 取某个选择器的规则体（简单按 `{` .. `}` 匹配，够用于单行规则）
function ruleBody(css, selectorRe) {
  const m = selectorRe.exec(css);
  if (!m) return null;
  const i = css.indexOf('{', m.index);
  const j = css.indexOf('}', i);
  return i >= 0 && j > i ? css.slice(i + 1, j) : null;
}

const css = src('app/ui.css');
const ui = src('app/ui.js');

t('① --prog-fill 令牌：与截图 .bar 同款渐变（var(--acc-bright) → var(--acc-soft)）', () => {
  const m = /--prog-fill\s*:\s*linear-gradient\(90deg,var\(--acc-bright\),var\(--acc-soft\)\)/.exec(css);
  assert.ok(m, 'ui.css :root 需定义 --prog-fill:linear-gradient(90deg,var(--acc-bright),var(--acc-soft))');
});

t('② 全部进度条填充走 var(--prog-fill)，不再有实色 var(--acc)/var(--accent)/var(--yellow)/var(--sem-warn) 填充', () => {
  const targets = [
    ['下载卡/引擎/更新进度 .bar i', /(^|\n)\s*\.bar i\s*\{/],
    ['任务/转写队列/模型行进度 .task-prog i', /(^|\n)\s*\.task-prog i\s*\{/],
    ['任务行底条 .row-progress > i', /(^|\n)\s*\.row-progress > i\s*\{/],
    ['阅读器进度 .rv-progress__i', /(^|\n)\s*\.rv-progress__i\s*\{/],
    ['旧通条 .track i, .mini-prog i', /(^|\n)\s*\.track i,\s*\.mini-prog i\s*\{/],
    ['去重扫描进度 .dup-prog__bar span', /(^|\n)\.dup-prog__bar span\s*\{/],
    ['订阅缓冲条 .sgc-bfbar::after', /(^|\n)\s*\.sgc-bfbar::after\s*\{/],
  ];
  for (const [name, re] of targets) {
    const body = ruleBody(css, re);
    assert.ok(body !== null, '找不到规则：' + name);
    assert.ok(/background\s*:\s*var\(--prog-fill\)/.test(body), name + ' 应使用 background:var(--prog-fill)，实际：' + body.trim());
    assert.ok(!/background\s*:\s*var\(--(acc|accent|yellow|sem-warn)\)/.test(body), name + ' 仍在使用实色背景');
  }
  // 警态不再换色（可保留透明度区分，但背景必须是同一渐变）
  const warn = ruleBody(css, /(^|\n)\s*\.rv-progress--warn \.rv-progress__i\s*\{/);
  if (warn) assert.ok(/background\s*:\s*var\(--prog-fill\)/.test(warn) && !/background\s*:\s*var\(--yellow\)/.test(warn), '.rv-progress--warn 不应退回黄色实底');
});

t('③ JS 不再给进度条内联覆写背景色（row-progress 冷却/订阅回溯也用统一渐变）', () => {
  assert.ok(!/row-progress"><i style="[^"]*background:var\(--sem-warn\)/.test(ui), 'ui.js 的 row-progress 仍内联 background:var(--sem-warn)');
  const rowBars = ui.match(/class="row-progress"/g) || [];
  assert.ok(rowBars.length >= 1, '应存在 row-progress 进度条模板');
});

t('④ 非进度条不误伤：柱状图 .dash-tbars .bar 仍为独立图表样式（不被 --prog-fill 覆盖）', () => {
  const chart = ruleBody(css, /(^|\n)\s*\.dash-tbars \.bar\s*\{/);
  assert.ok(chart && /background\s*:\s*var\(--acc\)/.test(chart), '柱状图规则应保持原样');
});

console.log(`\n${pass}/${pass + fail} 通过`);
process.exit(fail ? 1 : 0);
