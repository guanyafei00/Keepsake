// 回归闸（2026-12-14 PR#23 e2e 全红根因）：index.html 内联脚本曾因一行
// `},` 被 // 注释吞掉而整段 SyntaxError，渲染层全死、五工作区点不动，
// unit 全绿也测不出来（没人解析内联脚本）。此测用 vm.Script 只编译不执行，
// 语法错即红，不依赖 Electron/显示环境。
// S5a（2026-12-17）：主脚本已拆出 app/ui.js（index.html 仅 <script src> 引用），
// 本测改为直接编译 ui.js 全文——语义不变：渲染层入口脚本语法必须可编译。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const code = fs.readFileSync(path.join(__dirname, '..', 'ui.js'), 'utf8').replace(/\r\n/g, '\n');   // hermetic：autocrlf 检出 CRLF 不影响 vm 编译
assert.ok(code.length > 100000, 'ui.js 不应被截断，实际字节: ' + code.length);
assert.ok(code.includes('const $ ='), 'ui.js 应保留入口工具函数 const $');

new vm.Script(code, { filename: 'app/ui.js' }); // 语法错在此抛 SyntaxError
// index.html 引用点存在性（拆分后骨架必须仍挂载脚本与样式）
const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8');
assert.ok(/<script src="\.\/ui\.js"><\/script>/.test(html), 'index.html 应引用 ./ui.js');
assert.ok(/<link rel="stylesheet" href="\.\/ui\.css">/.test(html), 'index.html 应引用 ./ui.css');
console.log('  PASS ui.js 渲染层脚本语法可编译（' + code.length + ' 字节）+ index.html 挂载点齐全');
