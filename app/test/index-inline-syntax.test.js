// 回归闸（2026-12-14 PR#23 e2e 全红根因）：index.html 内联脚本曾因一行
// `},` 被 // 注释吞掉而整段 SyntaxError，渲染层全死、五工作区点不动，
// unit 全绿也测不出来（没人解析内联脚本）。此测用 vm.Script 只编译不执行，
// 语法错即红，不依赖 Electron/显示环境。
'use strict';
const assert = require('assert');
const fs = require('fs');
const path = require('path');
const vm = require('vm');

const html = fs.readFileSync(path.join(__dirname, '..', 'index.html'), 'utf8').replace(/\r\n/g, '\n');   // hermetic：autocrlf 检出 CRLF 不影响锚点与 vm 编译
const start = html.indexOf('<script>\nconst $');
assert.ok(start >= 0, 'index.html 应含主内联脚本块（<script> 后接 const $）');
const codeStart = start + '<script>'.length;
const codeEnd = html.lastIndexOf('</script>');
assert.ok(codeEnd > codeStart, '主内联脚本块应有闭合 </script>');
const code = html.slice(codeStart, codeEnd);
assert.ok(code.length > 100000, '主内联脚本不应被截断，实际字节: ' + code.length);

new vm.Script(code, { filename: 'index.html:inline' }); // 语法错在此抛 SyntaxError
console.log('  PASS index.html 内联脚本语法可编译（' + code.length + ' 字节）');
