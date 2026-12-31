// V08 回归：知识库笔记行「生成笔记 / 打开笔记」按钮 onclick 参数缺引号（点击无反应/路径被反斜杠转义吃掉）
// bug：'onclick="kbGenNote(' + escAttr(it.path) + ')"' —— 路径没被单引号包住，含空格/[BV..] 时
//      onclick 属性变成 kbGenNote(D:\Downloads\... [BV18].mp4) → 点击抛 SyntaxError 无任何反应；
//      无空格时反斜杠被 JS 转义吞掉 → 路径变 D:Downloads... → insideOutDir 拒绝。
// 这里静态锁死「onclick 拼接 escAttr 必须被引号包住」，并顺带扫全 ui.js 同类坏模式。
'use strict';
const fs = require('fs');
const path = require('path');
const assert = require('assert');
const UI = path.join(__dirname, '..', 'app', 'ui.js');
const src = fs.readFileSync(UI, 'utf8');
let pass = 0, fail = 0;
const ok = (name, fn) => { try { fn(); console.log('[PASS] ' + name); pass++; } catch (e) { console.log('[FAIL] ' + name + ' :: ' + e.message); fail++; } };

ok('① 生成笔记按钮 onclick 用单引号包住 escAttr 路径', () => {
  assert.ok(/onclick="kbGenNote\(\\'' \+ escAttr\(it\.path\) \+ '\\'\)"/.test(src),
    'kbGenNote 参数未用单引号包裹（或缺 escAttr 转义）');
});
ok('② 打开笔记按钮 onclick 用单引号包住 escAttr 路径', () => {
  assert.ok(/onclick="openPath\(\\'' \+ escAttr\(it\.noteFile\) \+ '\\'\)"/.test(src),
    'openPath 参数未用单引号包裹');
});
ok('③ 全 ui.js 无「onclick=fn( + escAttr」缺引号坏模式', () => {
  const bad = [];
  const lines = src.split(/\r?\n/);
  const re = /onclick="[A-Za-z_$][\w$]*\(['"]?\s*\+\s*escAttr\(/;
  lines.forEach((l, i) => { if (re.test(l)) bad.push((i + 1) + ': ' + l.trim().slice(0, 140)); });
  assert.strictEqual(bad.length, 0, '发现缺引号 onclick：\n' + bad.join('\n'));
});

console.log('\n===== V08 知识库按钮 onclick 引号回归 ' + pass + '/' + (pass + fail) + ' =====');
process.exit(fail ? 1 : 0);
