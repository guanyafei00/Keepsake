// C1 时间线 v2 推断逻辑单测：从 index.html 提取 taskTimeline/TL_STEPS，stub 依赖后跑用例。
'use strict';
const fs = require('fs');
const path = require('path');
const IDX = path.join(__dirname, '..', 'app', 'ui.js');   // S5a：JS 已拆出 index.html
const src = fs.readFileSync(IDX, 'utf8');

// 提取 TL_STEPS 常量与 taskTimeline 函数源码
const mFn = src.match(/const TL_STEPS = \[[^\n]+\];\s*\nfunction taskTimeline\(t\) \{[\s\S]*?\n\}/);
if (!mFn) { console.error('FAIL: 无法从 index.html 提取 taskTimeline'); process.exit(1); }
const code = mFn[0]
  .replace(/esc\(/g, 'STUB.esc(')
  .replace(/engName\(/g, 'STUB.engName(')
  .replace(/asrStatus\(/g, 'STUB.asrStatus(')
  .replace(/asrStates/g, 'STUB.asrStates');
const sandbox = `
const STUB = {
  esc: s => String(s),
  engName: e => ({ douyin: '抖音', bili: 'B站' }[e] || e),
  asrStatus: t => (STUB.asrStates[t.filePath] || {}).state === 'running' ? '转写中' : '',
  asrStates: {},
};
${code}
module.exports = { taskTimeline, STUB };
`;
// P3 沙箱写系统临时目录：旧实现写回仓库 _tools/_tl_sandbox.js，跑一次测试脏一次工作树
const _tlDir = fs.mkdtempSync(path.join(require('os').tmpdir(), 'keepsake-tl-'));
const _tlFile = path.join(_tlDir, '_tl_sandbox.js');
fs.writeFileSync(_tlFile, sandbox);
const { taskTimeline, STUB } = require(_tlFile);

const CLS = s => s.className.split(' ')[1];   // tl-s 后的第一个类

let pass = 0, fail = 0;
function t(name, cond) { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name); } }
function steps(task) { const html = taskTimeline(task); return [...html.matchAll(/class="tl-s (\w+)/g)].map(m => m[1]); }

// 1. queued 无 engine：识别=now，其余 wait
t('queued 无engine → 识别now', steps({ status: 'queued' }).join() === 'now,wait,wait,wait,wait');
// 2. queued 有 engine（重试回队）：识别done，其余 wait
t('queued 有engine → 识别done', steps({ status: 'queued', engine: 'bili' }).join() === 'done,wait,wait,wait,wait');
// 3. 探测中：_probing 无进度
t('downloading _probing → 探测now', steps({ status: 'downloading', engine: 'douyin', _probing: true }).join() === 'done,now,wait,wait,wait');
// 4. 下载中：_probing false + progress 40
t('downloading 40% → 探测done下载now', steps({ status: 'downloading', engine: 'bili', _probing: false, progress: 40 }).join() === 'done,done,now,wait,wait');
// 5. _probing undefined 但有进度（引擎流直接报进度）：探测done
t('downloading 无_probing标记+50% → 探测done', steps({ status: 'downloading', engine: 'bili', progress: 50 }).join() === 'done,done,now,wait,wait');
// 6. 下载完成 100% 且 filePath：落盘done，无转写 skip
t('downloading 100% 有filePath 无转写 → 落盘done后处理skip', steps({ status: 'downloading', engine: 'bili', _probing: false, progress: 100, filePath: 'D:\\out\\x.mp4' }).join() === 'done,done,done,done,skip');
// 7. done 无转写：四步done + skip
t('done 无转写 → 4done+skip', steps({ status: 'done', engine: 'bili', filePath: 'x' }).join() === 'done,done,done,done,skip');
// 8. done 有转写完成
STUB.asrStates['x'] = { state: 'done' };
t('done 转写done → 全done', steps({ status: 'done', engine: 'bili', filePath: 'x', _transcribe: true }).join() === 'done,done,done,done,done');
// 9. done 转写运行中：后处理now
STUB.asrStates['x'] = { state: 'running', pct: 30 };
t('done 转写running → 后处理now', steps({ status: 'done', engine: 'bili', filePath: 'x', _transcribe: true }).join() === 'done,done,done,done,now');
// 10. done 转写失败：后处理fail
STUB.asrStates['x'] = { state: 'error' };
t('done 转写error → 后处理fail', steps({ status: 'done', engine: 'bili', filePath: 'x', _transcribe: true }).join() === 'done,done,done,done,fail');
// 11. error 无 engine：识别fail
t('error 无engine → 识别fail', steps({ status: 'error' }).join() === 'fail,wait,wait,wait,wait');
// 12. error 无进度：探测fail（识别已完成）
t('error 无进度 → 探测fail', steps({ status: 'error', engine: 'bili' }).join() === 'done,fail,wait,wait,wait');
// 13. error 有进度：下载fail
t('error 有进度 → 下载fail', steps({ status: 'error', engine: 'bili', progress: 30 }).join() === 'done,done,fail,wait,wait');
// 14. error 有 filePath：落盘标记 done（曾落盘）
t('error 有进度有filePath → 落盘done', steps({ status: 'error', engine: 'bili', progress: 30, filePath: 'x' }).join() === 'done,done,fail,done,wait');
// 15. paused 有 engine：识别done其余wait（进度条表达，时间线不重复推断）
t('paused 有engine → 识别done', steps({ status: 'paused', engine: 'bili' }).join() === 'done,wait,wait,wait,wait');
// 16. em：识别done 显示引擎名
t('识别done em 引擎名', /<em>B站<\/em>/.test(taskTimeline({ status: 'downloading', engine: 'bili', _probing: true })));
// 17. em：后处理 running 显示转写文案
STUB.asrStates['y'] = { state: 'running', pct: 10 };
t('后处理running em 转写中', /<em>转写中<\/em>/.test(taskTimeline({ status: 'downloading', engine: 'bili', progress: 100, filePath: 'y', _transcribe: true })));
// 18. skip 点虚线样式存在
t('skip CSS 存在', /\.tl-s\.skip/.test(fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.css'), 'utf8')));   // S5a：CSS 已拆出

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
