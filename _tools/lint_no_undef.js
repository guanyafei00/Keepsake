// no-undef 静态防线（2026-12-17 P0 事故催生）：订阅检查 r is not defined（S-queue 批次
// 把 const r 锁进 try 块作用域）+ 5 处 ctx 解构漏项/作用域错位引用——全部是 eslint
// no-undef 一秒能抓、人工扫描抓不到、测试 mock 吞掉逃不过运行时炸的盲区。
// 本脚本对主进程 + renderer 全部源文件跑 no-undef；keepsake 是 preload contextBridge
// 注入的合法全局（renderer 裸用），白名单放行。exit 1 阻断发布。
const path = require('path');
const fs = require('fs');
const ROOT = path.join(__dirname, '..');
let Linter;
try { ({ Linter } = require(path.join(ROOT, 'app', 'node_modules', 'eslint'))); } catch (e) {
  console.log('SKIP | eslint 未安装（devDependency 缺失），no-undef 防线跳过——勿在生产分支常驻缺失');
  process.exit(0);
}
const FILES = ['app/main.js', 'app/ui.js', 'app/preload.js']
  .concat(fs.readdirSync(path.join(ROOT, 'app', 'lib')).filter(f => f.endsWith('.js')).map(f => 'app/lib/' + f));
const linter = new Linter();
let bad = 0;
for (const rel of FILES) {
  const code = fs.readFileSync(path.join(ROOT, rel), 'utf8');
  const res = linter.verify(code, {
    rules: { 'no-undef': 'error' },
    env: { browser: true, es2022: true, node: true },
    parserOptions: { ecmaVersion: 2022, sourceType: 'script' },
    globals: { keepsake: 'readonly' },   // preload contextBridge 注入
  });
  for (const m of res) {
    bad++;
    console.log(`NO-UNDEF | ${rel}:${m.line}:${m.column} | ${m.message}`);
  }
}
if (bad) { console.log(`FAIL | ${bad} 处未定义标识符——先修再发版`); process.exit(1); }
console.log(`PASS | no-undef 防线：${FILES.length} 文件全部标识符可解析`);
