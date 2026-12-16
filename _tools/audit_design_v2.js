#!/usr/bin/env node
// 设计规范 v2 自动审计（2026-12-09）：方法论总纲 v2 落地节奏表的脚本可自动项。
// 覆盖：#15 对比度硬闸（双主题 WCAG 2.2）/ #16 中文排版 / #12+#14 意符（hover 审计）
//      / #5+Geist 圆角收敛（档位盘点）/ #3 动效（reduce 保留 opacity + :active 反馈）
//      / #13 注意力预算（辅助元数据用色盘点）
// 输出：PASS/FAIL/WAIVED/INFO 明细（FAIL=违规需修，WAIVED=记录在案的例外）。
// 用法：node _tools/audit_design_v2.js [app/ui.css 路径]   // S5a：CSS 已拆出 index.html
'use strict';
const fs = require('fs');
const path = require('path');

// S5a：审计源 = ui.css（CSS 令牌/对比度）+ ui.js（SUB_COLORS 作者识别色等 JS 常量）拼接
const APP = path.join(__dirname, '../app');
const src = fs.readFileSync(process.argv[2] || path.join(APP, 'ui.css'), 'utf8') + '\n' + fs.readFileSync(path.join(APP, 'ui.js'), 'utf8');
const results = [];
const fail = (id, msg) => results.push({ id, st: 'FAIL', msg });
const pass = (id, msg) => results.push({ id, st: 'PASS', msg });
const info = (id, msg) => results.push({ id, st: 'INFO', msg });
const waive = (id, msg) => results.push({ id, st: 'WAIVED', msg });

// ---------- CSS 令牌解析 ----------
function resolveColor(v, tokens, depth = 0) {
  if (depth > 6) return null;
  v = String(v).trim();
  const varRef = /^var\(\s*(--[\w-]+)\s*(?:,\s*([^)]+)\s*)?\)$/.exec(v);
  if (varRef) {
    const t = tokens[varRef[1]];
    if (t !== undefined) return resolveColor(t, tokens, depth + 1);
    return varRef[2] ? resolveColor(varRef[2], tokens, depth + 1) : null;
  }
  return v;
}
function parseColor(v) {
  v = String(v).trim();
  let m = /^#([0-9a-f]{6})$/i.exec(v);
  if (m) return { r: parseInt(m[1].slice(0, 2), 16), g: parseInt(m[1].slice(2, 4), 16), b: parseInt(m[1].slice(4, 6), 16), a: 1 };
  m = /^#([0-9a-f]{3})$/i.exec(v);
  if (m) { const s = m[1]; return { r: parseInt(s[0] + s[0], 16), g: parseInt(s[1] + s[1], 16), b: parseInt(s[2] + s[2], 16), a: 1 }; }
  m = /^rgba?\(\s*(\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*(?:,\s*([\d.]+)\s*)?\)$/.exec(v);
  if (m) return { r: +m[1], g: +m[2], b: +m[3], a: m[4] === undefined ? 1 : +m[4] };
  return null;
}
function blend(fg, bg) {
  if (!fg || !bg) return null;
  if (fg.a >= 1) return fg;
  const a = fg.a;
  return { r: Math.round(fg.r * a + bg.r * (1 - a)), g: Math.round(fg.g * a + bg.g * (1 - a)), b: Math.round(fg.b * a + bg.b * (1 - a)), a: 1 };
}
function luminance(c) {
  const f = x => { x /= 255; return x <= 0.03928 ? x / 12.92 : Math.pow((x + 0.055) / 1.055, 2.4); };
  return 0.2126 * f(c.r) + 0.7152 * f(c.g) + 0.0722 * f(c.b);
}
function contrast(fg, bg) {
  const l1 = luminance(fg), l2 = luminance(bg);
  return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
}
function parseTokenBlock(css) {
  const tokens = {};
  const re = /--([\w-]+)\s*:\s*([^;]+);/g;
  let m;
  while ((m = re.exec(css))) tokens['--' + m[1]] = m[2].trim();
  return tokens;
}
function block(selRe) {
  const re = new RegExp(selRe.source + '\\s*\\{([\\s\\S]*?)\\}', 'g');
  const out = [];
  let m;
  while ((m = re.exec(src))) out.push(m[1]);
  return out.join('\n');
}
// 生效令牌 = 层叠最终值：基础 :root → body.platform-win → v4 覆盖层「:root, html[data-theme=light]」
// → v4 dark。v4 覆盖层（2026-12-07 拍板）重定义全部旧变量，必须捕获，否则算的是死值。
const lightTokens = {
  ...parseTokenBlock(block(/:root(?!\s*,)/)),
  ...parseTokenBlock(block(/body\.platform-win/)),
  ...parseTokenBlock(block(/:root\s*,\s*html\[data-theme="light"\]/)),
  ...parseTokenBlock(block(/:root\s*,\s*html\[data-accent="brand"\]/)),
};
const darkTokens = { ...lightTokens, ...parseTokenBlock(block(/html\[data-theme="dark"\](?!\[)/)) };

// ---------- A. 对比度硬闸（#15，双主题） ----------
function checkContrast(themeName, T) {
  const bgPanel = parseColor(resolveColor(T['--panel'], T));
  const bg = parseColor(resolveColor(T['--bg'], T));
  const pairs = [
    ['正文', '--txt', '--panel', 4.5],
    ['正文/画布', '--txt', '--bg', 4.5],
    ['辅助 txt2', '--txt2', '--panel', 4.5],
    ['辅助 txt2/画布', '--txt2', '--bg', 4.5],
    ['弱文本 txt3（placeholder/元数据也管）', '--txt3', '--panel', 4.5],
    ['状态绿', '--green', '--panel', 4.5],
    ['状态红', '--red', '--panel', 4.5],
    ['状态黄', '--yellow', '--panel', 4.5],
    ['链接/强调文本 acc2', '--acc2', '--panel', 4.5],
    ['焦点环 acc（:focus-visible outline 实际用色）', '--acc', '--panel', 3.0],
  ];
  let bad = 0;
  for (const [label, fgK, bgK, min] of pairs) {
    const fg = blend(parseColor(resolveColor(T[fgK], T)), bgPanel);
    const bgc = bgK === '--panel' ? bgPanel : bg;
    if (!fg || !bgc) { fail(`contrast/${themeName}/${fgK}`, '色值解析失败'); bad++; continue; }
    const c = contrast(fg, bgc);
    if (c >= min) pass(`contrast/${themeName}/${fgK}`, `${label}: ${c.toFixed(2)}:1 ≥ ${min}`);
    else { fail(`contrast/${themeName}/${fgK}`, `${label}(${fgK} on ${bgK}): ${c.toFixed(2)}:1 < ${min}:1（需调整 ${fgK}）`); bad++; }
  }
  // 主按钮白字-on-强调底（13px 文字严格需 4.5；品牌色调整属主理人拍板项 → 记录豁免+候选）
  const accSolid = parseColor(resolveColor(T['--acc-solid'], T));
  const accSolidText = parseColor(resolveColor(T['--acc-solid-text'], T));
  const cBtn = contrast(accSolidText, accSolid);
  if (cBtn >= 4.5) pass(`contrast/${themeName}/btn`, `主按钮实底配对 --acc-solid-text on --acc-solid: ${cBtn.toFixed(2)}:1 ≥ 4.5（图形档 --acc 不承载文字）`);
  else fail(`contrast/${themeName}/btn`, `主按钮实底配对 ${cBtn.toFixed(2)}:1 < 4.5`);
  // 控件边界 hairline（--line-strong 1.3~1.5:1）：组件识别另有填充/阴影/hover 边框/焦点环四重意符 → 豁免
  const ls = blend(parseColor(resolveColor(T['--control-border'], T)), bgPanel);
  const cLs = contrast(ls, bgPanel);
  if (cLs >= 3) pass(`contrast/${themeName}/control-border`, `控件边界 --control-border: ${cLs.toFixed(2)}:1 ≥ 3（装饰 hairline 不作控件唯一边界）`);
  else fail(`contrast/${themeName}/control-border`, `控件边界 ${cLs.toFixed(2)}:1 < 3:1`);
  return bad;
}
const badLight = checkContrast('light', lightTokens);
const badDark = checkContrast('dark', darkTokens);
info('contrast/summary', `双主题硬性违规：light=${badLight} dark=${badDark}`);

// ---------- B. 中文排版（#16） ----------
let italicN = 0;
const italicRe = /font-style\s*:\s*(italic|oblique)/gi;
let im;
while ((im = italicRe.exec(src))) italicN++;
if (italicN === 0) pass('type/italic', '未使用假斜体（中文无斜体 ✓）');
else fail('type/italic', `发现 ${italicN} 处 font-style:italic/oblique（中文语境禁假斜体，改字重/色彩）`);
// letter-spacing：正文（<20px）禁装饰字距；品牌字/大写小标签（字距是风格手段）豁免
const lsLabelOk = /(tb-brand|logo|nav-grp|nav-label|setNavGroup|facet h2|stg th|rv-tbl th|dh-t h2|ck-label|group-title|sec-t)/;
const lsBad = [];
{
  const re = /([.#][\w-][\w\-\s.,:#>]*)\s*\{([^{}]*letter-spacing\s*:\s*[\d.]+(?:em|px)[^{}]*)\}/g;
  let m;
  while ((m = re.exec(src))) {
    const sel = m[1].trim().slice(0, 60);
    if (lsLabelOk.test(sel)) continue;   // 标签/品牌字豁免
    const fsM = /font-size\s*:\s*(\d+)px/.exec(m[2]);
    if (!fsM || +fsM[1] < 20) lsBad.push(sel + ' → ' + /letter-spacing[^;]+;/.exec(m[2])[0]);
  }
}
if (!lsBad.length) pass('type/letter-spacing', '正文无装饰字距（标签/品牌字按豁免口径盘点）✓');
else fail('type/letter-spacing', `${lsBad.length} 处小字号 letter-spacing：\n    ` + lsBad.join('\n    '));
const lhBad = [];
for (const sel of ['\\.desc', '\\.note', '\\.hint']) {
  const re = new RegExp(sel + '[\\w\\-\\s.,:>]*\\{([^}]*)\\}', 'g');
  let m, found = false;
  while ((m = re.exec(src))) {
    if (!/line-height/.test(m[1])) continue;
    found = true;
    const lh = parseFloat(/line-height\s*:\s*([\d.]+)/.exec(m[1])[1]);
    if (lh < 1.6) lhBad.push(sel.replace('\\', '') + ` line-height:${lh}（<1.6）`);
  }
  if (!found) info('type/lineheight', sel.replace('\\', '') + ' 未显式声明行高（沿用 body 1.45）——若承载长文需补 ≥1.6');
}
if (!lhBad.length) pass('type/lineheight', '长文场景行高 ≥1.6 ✓');
else fail('type/lineheight', lhBad.join('；'));
const fontStack = lightTokens['--font'] || '';
const stackOk = /'[^']*'.*pingfang|geist.*pingfang/i.test(fontStack) && /PingFang|YaHei/i.test(fontStack);
if (stackOk) pass('type/fontstack', '字体栈西文在前、中文在后 ✓');
else fail('type/fontstack', '字体栈顺序异常：' + fontStack.slice(0, 80));

// ---------- C. 意符审计（#12/#14）：元素级判定——元素的 class 集合中任一 token 有 hover 即 covered ----------
{
  const elSets = [];
  const elRe = /<(button|span|div|a)\s+[^>]*?class="([^"]+)"[^>]*?onclick=/g;
  let m;
  while ((m = elRe.exec(src))) {
    const set = m[2].split(/\s+/).filter(c => /^[\w-]+$/.test(c));
    if (set.length) elSets.push(set);
  }
  // hover 规则：选择器里 :hover 前出现的所有 .class（含复合选择器 .a.b:hover → a、b 都算）
  const hoverRules = new Set();
  const hRe = /([^{}]+):hover[^{}]*\{/g;
  while ((m = hRe.exec(src))) m[1].split(',').forEach(sel => (sel.match(/\.([\w-]+)/g) || []).forEach(x => hoverRules.add(x.slice(1))));
  // 非交互豁免：遮罩/容器/通用伴生类（hover 语义由宿主承担）
  const nonInteractive = new Set(['side-scrim', 'scrim', 'mask', 'ob-mask', 'cmdk-overlay', 'btn', 'row', 'gone',
    'on', 'is', 'open', 'active', 'sel', 'pri', 'danger', 'sm', 'tag']);
  const covered = c => hoverRules.has(c) || nonInteractive.has(c) || [...hoverRules].some(h => c.startsWith(h + '--'));
  const offenders = new Set();
  for (const set of elSets) {
    if (set.some(covered)) continue;           // 任一 token 有 hover → 元素有意符
    set.forEach(c => { if (!nonInteractive.has(c)) offenders.add(c); });
  }
  if (!offenders.size) pass('afford/hover', `可交互元素（${elSets.length} 处）hover 意符齐 ✓`);
  else fail('afford/hover', `${offenders.size} 个可交互 class 无 hover 意符（像文字的按钮审计）：${[...offenders].join(', ')}`);
  info('afford/inventory', `onclick 元素 ${elSets.length} 处 / class 种类 ${new Set(elSets.flat()).size}`);
}

// ---------- D. 圆角盘点（#5 同心圆角 + Geist 收敛） ----------
{
  const rRe = /border-radius\s*:\s*([^;"']+)/g;
  const cats = { token: {}, pill: {}, micro: {}, outlier: {} };
  let m;
  while ((m = rRe.exec(src))) {
    const raw = m[1].trim();
    for (const part of raw.split(/\s+/)) {
      if (/^var\(--r(-[\w-]+)?/.test(part)) cats.token[part] = (cats.token[part] || 0) + 1;
      else if (/^(9999?|99)px$/.test(part) || part === '50%') cats.pill[part] = (cats.pill[part] || 0) + 1;
      else if (/^([0-3]px|0)$/.test(part)) cats.micro[part] = (cats.micro[part] || 0) + 1;
      else if (/^[\d.]+px$/.test(part)) cats.outlier[part] = (cats.outlier[part] || 0) + 1;
    }
  }
  const sum = o => Object.entries(o).map(([k, n]) => `${k}×${n}`).join(', ') || '无';
  info('radius/tokens', '令牌档位：' + sum(cats.token));
  info('radius/pill', '胶囊类（豁免）：' + sum(cats.pill));
  info('radius/micro', '微条类 ≤3px（进度条，豁免）：' + sum(cats.micro));
  if (Object.keys(cats.outlier).length === 0) pass('radius/converge', '无游离字面量圆角（全在档位/pill/micro 三类）✓');
  else fail('radius/converge', `游离字面量圆角（应收敛进 --r-xs/--r-sm/--r/--r-lg）：` + sum(cats.outlier));
}

// ---------- E. 动效（#3） ----------
{
  const reduceOk = /transition-property\s*:\s*opacity,\s*color/.test(src);
  if (reduceOk) pass('motion/reduce', 'reduce 模式保留 opacity/color 过渡 ✓');
  else fail('motion/reduce', 'reduce 模式 transition-property 未保留 opacity/color（状态信息被切）');
  const activeN = (src.match(/:active/g) || []).length;
  if (activeN >= 5) pass('motion/active', `按压 :active 反馈规则 ${activeN} 处 ✓`);
  else fail('motion/active', `:active 反馈仅 ${activeN} 处（100ms 内可见反馈靠它兜底）`);
  const d3 = (src.match(/var\(--dur-3\)/g) || []).length;
  info('motion/dur3', `--dur-3（320ms 面板级）使用 ${d3} 处（应仅限面板级）`);
}

// ---------- F. 注意力预算（#13）：辅助元数据用色盘点 ----------
{
  // 辅助元数据类若用 --txt（正文强色）即违规（应 txt2/txt3）
  const bad = [];
  for (const sel of ['\\.row-meta', '\\.row-gone', '\\.tb-c', '\\.cnt', '\\.set-desc', '\\.hint']) {
    const re = new RegExp(sel + '[\\w\\-\\s.,:>]*\\{([^}]*color\\s*:\\s*var\\(--txt\\)[^}]*)\\}', 'g');
    let m;
    while ((m = re.exec(src))) bad.push(sel.replace(/\\/g, ''));
  }
  if (!bad.length) pass('attention/aux', '辅助元数据未用正文强色（统一 txt2/txt3 降对比）✓');
  else fail('attention/aux', `辅助元数据用了 --txt：${[...new Set(bad)].join(', ')}`);
}


// ---------- G. 组件级配对（3.6）：实底控件 background×color 逐规则算对比度 ----------
// 承载文字的实底控件应走 --acc-solid/--acc-solid-text 配对；其余实底规则逐条验 ≥4.5:1。
// 存量违规登记 WAIVED（渲染层配合修复后逐条移除），新增违规直接 FAIL 进 CI。
{
  const WAIVED_SOLID = new Set([]); // 终稿 v1.0：存量实底配对已全迁 --acc-solid*，新增违规直接 FAIL
  const css = src.replace(/\/\*[\s\S]*?\*\//g, '');
  const ruleRe = /([^{}]+)\{([^{}]*)\}/g;
  let m, checkedPairs = 0; const badPairs = [], waivedPairs = [];
  while ((m = ruleRe.exec(css))) {
    const selector = m[1].trim().replace(/\s+/g, ' ');
    const body = m[2];
    const bgM = /(?:^|;)\s*background(?:-color)?\s*:\s*([^;!]+)/.exec(body);
    const fgM = /(?:^|;)\s*color\s*:\s*([^;!]+)/.exec(body);
    if (!bgM || !fgM) continue;
    if (/gradient|url\(|transparent/.test(bgM[1])) continue;
    // 只管实底控件：强调/语义实底令牌或深色字面量底（面板表面色由 A 节令牌对比度管）
    const bgVal = bgM[1].trim();
    const isSolidToken = /^var\(--(acc|accent|red|sem-err|txt)\)$/.test(bgVal);
    const hexBg = parseColor(bgVal);
    const isDarkLiteral = hexBg && hexBg.a >= 1 && luminance(hexBg) < 0.2;
    if (!isSolidToken && !isDarkLiteral && !/var\(--acc-solid\)/.test(bgVal)) continue;
    // --acc-solid 配对纪律：实底走 acc-solid 时文字必须走 acc-solid-text
    if (/var\(--acc-solid\)/.test(bgM[1]) && !/var\(--acc-solid-text\)/.test(fgM[1])) {
      badPairs.push(`${selector}: --acc-solid 实底未配 --acc-solid-text`); continue;
    }
    let worst = Infinity;
    for (const T of [lightTokens, darkTokens]) {
      const bg = parseColor(resolveColor(bgM[1].trim(), T));
      const fgRaw = parseColor(resolveColor(fgM[1].trim(), T));
      if (!bg || !fgRaw || bg.a < 1) { worst = null; break; }
      worst = Math.min(worst, contrast(blend(fgRaw, bg), bg));
    }
    if (worst === null || worst === Infinity) continue;
    checkedPairs++;
    if (worst < 4.5) {
      const entry = `${selector} ${worst.toFixed(2)}:1`;
      if (selector.split(',').every(sel => WAIVED_SOLID.has(sel.trim()))) waivedPairs.push(entry);
      else badPairs.push(entry);
    }
  }
  info('solid-pair/inventory', `实底配对规则盘点 ${checkedPairs} 条`);
  if (waivedPairs.length) waive('solid-pair/legacy', `存量实底配对 <4.5（待迁 --acc-solid*）: ${waivedPairs.join('; ')}`);
  if (!badPairs.length) pass('solid-pair/contrast', '新增实底控件配对全部 ≥4.5:1 且 --acc-solid 配对纪律成立 ✓');
  else fail('solid-pair/contrast', `实底配对违规: ${badPairs.join('; ')}`);
}

// ---------- H. 终稿 v1.0：作者识别色 + accent 文字档 ----------
{
  const m = /const SUB_COLORS = \[([^\]]+)\]/.exec(src);
  const cols = m ? [...m[1].matchAll(/#[0-9A-Fa-f]{6}/g)].map(x => x[0]) : [];
  const white = { r: 255, g: 255, b: 255, a: 1 };
  const bad = cols.filter(c => contrast(white, parseColor(c)) < 4.5);
  if (cols.length === 6 && !bad.length) pass('author/colors', `作者识别色六色低饱和、白字全部 ≥4.5:1（${cols.map(c => contrast(white, parseColor(c)).toFixed(2)).join('/')})`);
  else fail('author/colors', `作者色 ${cols.length} 色，白字不过闸: ${bad.join(',')}`);
  const shallow = (src.match(/color:var\(--acc\)|color:var\(--accent\)/g) || []).length;
  if (!shallow) pass('accent/text-tier', '无 color:var(--acc/--accent) 浅档文字（小字全走 --acc2 深档）✓');
  else fail('accent/text-tier', `${shallow} 处浅档 accent 作文字色`);
}

// ---------- 输出 ----------
let fails = 0;
for (const r of results) {
  if (r.st === 'FAIL') fails++;
  console.log(`[${r.st}] ${r.id}: ${r.msg}`);
}
console.log(`\n=== 设计规范 v2 审计：${results.filter(r => r.st === 'PASS').length} PASS / ${fails} FAIL / ${results.filter(r => r.st === 'WAIVED').length} WAIVED / ${results.filter(r => r.st === 'INFO').length} INFO ===`);
process.exit(fails ? 1 : 0);
