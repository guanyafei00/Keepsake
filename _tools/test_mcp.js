// 单测：lib/mcp.js 治理与工具（纯 node + fake userData，不启 Electron）
// 运行：node _tools/test_mcp.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const mcp = require('../app/lib/mcp.js');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mcp-test-'));
const ud = path.join(tmp, 'ud');
fs.mkdirSync(path.join(ud, 'dl', 'bilibili', 'UP甲'), { recursive: true });
fs.writeFileSync(path.join(ud, 'dl', 'bilibili', 'UP甲', '视频 [BV1xx].mp4'), 'x');
fs.writeFileSync(path.join(ud, 'dl', 'bilibili', 'UP甲', '视频 [BV1xx].txt'), '大家好这是转写内容测试关键词星空');
// settings：outDir 指向测试下载目录；mcpOn 开
fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ mcpOn: true, outDir: path.join(ud, 'dl') }));
fs.writeFileSync(path.join(ud, 'subs.json'), JSON.stringify([
  { id: 's1', name: 'UP甲', kind: 'bilibili', url: 'https://space.bilibili.com/1', known: ['a', 'b'], paused: false, failStreak: 0, _observability: {} },
  { id: 's2', name: 'UP乙', kind: 'x', url: 'https://x.com/aa', known: [], userPaused: true, failStreak: 3, _observability: {} },
]));
fs.writeFileSync(path.join(ud, 'tasks.json'), JSON.stringify([{ title: '任务1', status: 'done', engine: 'yt-dlp' }, { title: '任务2', status: 'downloading', engine: 'gallery-dl' }]));
// 文稿索引：reindex 同名 .txt 转写（与 toolLibraryQuery 的全文通道同构）
const ti = require('../app/lib/textindex.js');
ti.configure({ file: path.join(ud, 'text-index.json') });
ti.reindex([{ path: path.join(ud, 'dl', 'bilibili', 'UP甲', '视频 [BV1xx].mp4'), title: '视频', up: 'UP甲', size: 1 }]);

(async () => {
  // S1 settings 开关治理：mcpOn 关 → 工具全不可见
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ mcpOn: false, outDir: path.join(ud, 'dl') }));
  assert.strictEqual(mcp.TOOLS.filter(t => mcp.toolVisible({ mcpOn: false }, t.name)).length, 0, 'S1 总开关关=全部不可见');
  // S2 逐工具开关
  const st2 = { mcpOn: true, mcpTools: { trigger_check: false } };
  assert.strictEqual(mcp.TOOLS.filter(t => mcp.toolVisible(st2, t.name)).length, 4, 'S2 逐工具关');
  assert.strictEqual(mcp.toolVisible(st2, 'library_query'), true, 'S2 只读工具在');
  // S3 subs_list 脱敏：只含白名单字段，无 cookie 痕迹
  fs.writeFileSync(path.join(ud, 'settings.json'), JSON.stringify({ mcpOn: true, outDir: path.join(ud, 'dl') }));
  const subs = await mcp.dispatch(ud, 'subs_list', {});
  assert.strictEqual(subs.count, 2, 'S3 订阅数');
  assert.strictEqual(JSON.stringify(subs).includes('cookie'), false, 'S3 无 cookie 痕迹');
  assert.strictEqual(subs.subs[1].paused, true, 'S3 暂停态');
  // S4 library_query 关键词命中文件名 + 字幕全文
  const q1 = await mcp.dispatch(ud, 'library_query', { kw: 'UP甲' });
  assert.ok(q1.groups.length === 1 && q1.groups[0].files === 1, 'S4 文件名命中');
  const q2 = await mcp.dispatch(ud, 'library_query', { kw: '星空' });
  assert.ok(q2.groups.length === 1 || (q2.hitsFromSubtitles || []).length > 0, 'S4 字幕全文命中');
  // S5 export_paths
  const key = q1.groups[0].key;
  const ep = await mcp.dispatch(ud, 'export_paths', { key });
  assert.ok(ep.paths.length === 1 && ep.paths[0].endsWith('.mp4'), 'S5 路径导出');
  // S6 tasks_status
  const ts = await mcp.dispatch(ud, 'tasks_status', {});
  assert.strictEqual(ts.total === 2 && ts.byState.done === 1, true, 'S6 队列摘要');
  // S7 trigger_check：写请求文件
  const tc = await mcp.dispatch(ud, 'trigger_check', { subId: 's1' });
  assert.strictEqual(tc.accepted, 'queued', 'S7 写操作转交');
  const qfiles = fs.readdirSync(path.join(ud, 'mcp-triggers')).filter(n => n.endsWith('.json'));
  assert.strictEqual(qfiles.length, 1, 'S7 trigger 入队列目录（P3 第六批不覆盖）');
  const req = JSON.parse(fs.readFileSync(path.join(ud, 'mcp-triggers', qfiles[0]), 'utf-8'));
  assert.strictEqual(req.subId, 's1', 'S7 请求文件内容');
  // S8 未知工具
  const unk = await mcp.dispatch(ud, 'nope', {});
  assert.ok(unk.error && unk.error.includes('unknown tool'), 'S8 未知工具');

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log('mcp 单测 8/8 PASS');
})().catch(e => { console.error('FAIL:', e.message); process.exit(1); });
