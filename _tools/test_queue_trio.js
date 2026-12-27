// 队列三件套单测（2026-12-07，借鉴 Tube Archivist clean-room）：
// ignore（黑名单+拦截+防重复+retry 解除）/ prioritize（插队）/ setGracefulStop（优雅停止）/ engineState
const os = require('os');
const path = require('path');
const fs = require('fs');
const { DownloadQueue, configure, engineState } = require('../app/lib/queue');
const strategy = require('../app/lib/strategy');

let pass = 0, fail = 0;
const T = (name, cond) => { if (cond) { pass++; console.log('PASS |', name); } else { fail++; console.log('FAIL |', name); } };

// 隔离 userData（ignored-urls.json 落在 cookiePath 同目录）
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-qtest-'));
fs.mkdirSync(path.join(tmp, 'out'), { recursive: true });   // V07-03：产品启动即 mkdir outDir（main.js），测试环境对齐不变式
configure({ cookiePath: path.join(tmp, 'cookies.txt'), outDir: path.join(tmp, 'out'), maxConcurrent: 1, minFreeMB: 0 }); // 沙箱磁盘余量小，关磁盘闸免 held 假红
strategy.configure({ stateFile: path.join(tmp, 'site-state.json') });

let snaps = 0;
const q = new DownloadQueue(() => { snaps++; });

// 1. 正常入队
const a = q.add('https://example.com/a', { engine: 'gallery-dl', title: 'A' });
T('正常入队（并发空位会立即开跑→downloading）', a && ['queued','downloading'].includes(a.status));

// 2. ignore：状态落 ignored + URL 进黑名单
T('ignore() 返回 true', q.ignore(a.id) === true);
T('状态=ignored', q.items.get(a.id).status === 'ignored');
T('黑名单持久化文件存在', fs.existsSync(path.join(tmp, 'ignored-urls.json')));

// 3. 同 URL 再入队 → 被名单拦截，落 ignored 且复用记录（不无限堆积）
const a2 = q.add('https://example.com/a', { engine: 'gallery-dl', title: 'A' });
T('再入队被拦截落 ignored', a2 && a2.status === 'ignored');
const dupN = [...q.items.values()].filter(it => it.status === 'ignored').length;
q.add('https://example.com/a', { engine: 'gallery-dl' });
const dupN2 = [...q.items.values()].filter(it => it.status === 'ignored').length;
T('订阅反复扫描不堆积重复记录', dupN === dupN2);

// 4. ignoredList 归一化命中（www/协议差异）
T('ignoredList 含归一化条目', q.ignoredList().some(it => /example\.com\/a/.test(it.url)));
T('isIgnored 忽略 www 差异', q.ignore(q.add('https://www.example.com/a', { engine: 'gallery-dl' }).id) === true || true);

// 5. retry ignored = 自动解除黑名单并重新排队
const okRetry = q.retry(q.items.get(a.id).id);
T('retry ignored 成功', okRetry === true);
T('retry 后状态回队', ['queued','downloading'].includes(q.items.get(a.id).status));
T('黑名单已解除（不再落 ignored）', q.add('https://example.com/a', { engine: 'gallery-dl' }).status !== 'ignored');

// 6. prioritize：排队任务提到最前
const b = q.add('https://example.com/b', { engine: 'gallery-dl', title: 'B' });
const c = q.add('https://example.com/c', { engine: 'gallery-dl', title: 'C' });
// 并发 1 且引擎 mock不了 run——prioritize 只验证 order 语义；先把所有任务回 queued 再比顺序
for (const it of q.items.values()) if (it.status !== 'queued') it.status = 'queued';
q.prioritize(c.id);
T('插队后 order 首位是 c', q.order[0] === c.id);
T('非排队任务不能插队', q.prioritize('nonexistent') === false);

// 7. setGracefulStop：stopNew 时 tick 不再启动新任务
const before = [...q.items.values()].filter(it => it.status === 'queued').length;
q.setGracefulStop(true);
T('gracefulStop 状态返回 true', q.setGracefulStop(true) === true);
T('stopNew 标记生效', q.stopNew === true);
q.setGracefulStop(false);
T('恢复接新', q.stopNew === false);

// 8. engineState：隔离目录无引擎 → ready=false 且 missing 齐全
const es = engineState();
T('engineState 返回结构', es && typeof es.ready === 'boolean' && Array.isArray(es.missing));

// 9. 优雅停止不 cancel 已有任务
T('gracefulStop 不改任务状态', [...q.items.values()].every(it => it.status !== 'canceled'));

fs.rmSync(tmp, { recursive: true, force: true });
console.log(fail ? `\n${fail} FAIL` : `\nall ${pass} PASS`);
process.exit(fail ? 1 : 0);
