#!/usr/bin/env node
// 知识库（2026-12-27 P1-P3）单测：纯函数 + textindex docFor/listDocs + MCP 工具注册与分发 + AI 任务注册
// 全部离线（临时目录），不打网络；ai.run 不在覆盖范围（BYOK 网络调用由真机验证）。
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
function ok(name, fn) {
  try { fn(); pass++; console.log('  PASS ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' -- ' + e.message); }
}

// ---- 1. kb 纯函数 ----
const kb = require('../app/lib/kb');
ok('noteMarkdown YAML 头完整且可反解', () => {
  const md = kb.noteMarkdown({ title: 'T"1', up: '某博主', site: 'bili', srcPath: 'C:/x/v.mp4', archived: '2026-01-01' }, 'x', '## 要点\n- a', '2026-12-27T00:00:00Z');
  assert.ok(md.startsWith('---\n'), 'front matter 开头');
  assert.ok(md.includes('uploader: "某博主"'), 'uploader 字段');
  assert.ok(md.includes('source: "C:/x/v.mp4"'), 'source 指回本地文件');
  assert.ok(md.includes('tool: keepsake-kb'), '工具标');
  assert.ok(md.includes('## 要点'), '笔记体');
  assert.ok(md.endsWith('\n'), '文件以换行结尾');
});
ok('safeName 处理 Windows 非法字符与空名', () => {
  assert.strictEqual(kb.safeName('a/b\\c:d*e?f"g<h>i|j'), 'a b c d e f g h i j');
  assert.strictEqual(kb.safeName(''), '未命名');
  assert.ok(kb.safeName('长'.repeat(200)).length <= 80);
});
ok('assemblePrompt 问题在最前且超预算时截资料不截问题', () => {
  const chunks = [];
  for (let i = 0; i < 20; i++) chunks.push({ up: 'A', title: 'T' + i, text: '内容'.repeat(3000) });
  const p = kb.assemblePrompt('测试问题?', chunks);
  assert.ok(p.startsWith('问题：测试问题?'), '问题开头');
  assert.ok(p.length <= 24000, '总长在 24k 内（含收尾行）');
  assert.ok(!p.includes('[20]'), '超预算资料被截');
  assert.ok(p.includes('[1]'), '至少一篇资料');
});
ok('readChunk 长文件取命中窗口', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-test-'));
  const f = path.join(dir, 'long.txt');
  const pad = '无关内容。'.repeat(2000);
  fs.writeFileSync(f, pad + '目标关键词在这里出现' + '后续内容。'.repeat(100));
  const c = kb.readChunk(f, '目标关键词');
  assert.ok(c.includes('目标关键词'), '命中窗口保留');
  assert.ok(c.length <= kb.KB_CHUNK_CHARS + 10, '截断上限');
  assert.ok(c.startsWith('（节选）'), '长文标注节选');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- 2. textindex docFor/listDocs ----
const textindex = require('../app/lib/textindex');
ok('docFor/listDocs 元数据齐全（JSON 驱动）', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-ti-'));
  const file = path.join(dir, 'idx.json');
  textindex.configure({ file });
  const f1 = path.join(dir, 'v1.txt'), f2 = path.join(dir, 'v2.txt');
  fs.writeFileSync(f1, '量子计算内容');
  fs.writeFileSync(f2, '别的话题内容');
  textindex.reindex([
    { path: f1, title: '量子计算入门', up: '某博主', mtime: 1700000000000 },
    { path: f2, title: '另一个话题', up: '别的博主', mtime: 1700000600000 },
  ]);
  textindex.flush();
  const d = textindex.docFor(f1);
  assert.ok(d && d.title === '量子计算入门' && d.up === '某博主', 'docFor 元数据');
  assert.strictEqual(d.src, undefined, '无 src 时不下发');
  const list = textindex.listDocs();
  assert.strictEqual(list.length, 2, 'listDocs 全量');
  assert.ok(list[0].mtime >= list[1].mtime, '按时间倒序');
  const hits = textindex.search('量子计算', 5);
  assert.ok(hits.some(h => h.title === '量子计算入门'), 'search 正常');
  assert.strictEqual(textindex.docFor(path.join(dir, '不存在.txt')), null, '幽灵路径 null');
  fs.rmSync(dir, { recursive: true, force: true });
});

// ---- 3. AI 任务注册 ----
const ai = require('../app/lib/ai');
ok('kbqa/kbnote 任务已注册且模板可用', () => {
  assert.ok(ai.TASKS.kbqa && typeof ai.TASKS.kbqa.user === 'function', 'kbqa');
  assert.ok(ai.TASKS.kbnote && typeof ai.TASKS.kbnote.user === 'function', 'kbnote');
  assert.ok(/依据/.test(ai.TASKS.kbqa.sys), 'kbqa 强制引用');
  assert.strictEqual(ai.TASKS.kbqa.user('x'), 'x', 'kbqa user 直通（组装在 kb.js）');
});

// ---- 4. MCP 工具 ----
const mcp = require('../app/lib/mcp');
ok('kb_search/kb_ask 已注册为只读工具', () => {
  const ks = mcp.TOOLS.find(t => t.name === 'kb_search'), ka = mcp.TOOLS.find(t => t.name === 'kb_ask');
  assert.ok(ks && ks.readOnly === true, 'kb_search 只读');
  assert.ok(ka && ka.readOnly === true, 'kb_ask 只读');
  assert.ok(ks.inputSchema.required.includes('q') && ka.inputSchema.required.includes('q'), '必填 q');
});
ok('toolVisible 尊重逐工具开关', () => {
  assert.strictEqual(mcp.toolVisible({ mcpOn: true }, 'kb_search'), true, '默认可见');
  assert.strictEqual(mcp.toolVisible({ mcpOn: true, mcpTools: { kb_ask: false } }, 'kb_ask'), false, '单独关闭');
  assert.strictEqual(mcp.toolVisible({ mcpOn: false }, 'kb_search'), false, '总开关');
});
ok('kb_search 走临时索引命中/缺参/空结果', async () => {
  // 同步部分：未知工具
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'kb-mcp-'));
  textindex.configure({ file: path.join(dir, 'idx.json') });
  textindex.reindex([{ path: path.join(dir, 'a.txt'), title: '部署实践', up: 'UP' }]);
  textindex.flush();
  const r = mcp.toolKbSearch(dir, { q: '部署' });
  assert.ok(r.ok && r.results.length === 1 && r.results[0].title === '部署实践', 'kb_search 命中');
  assert.strictEqual(r.results[0].up, 'UP', '带博主');
  const r2 = mcp.toolKbSearch(dir, {});
  assert.ok(r2.error, '缺 q 报错');
  const r3 = mcp.toolKbSearch(dir, { q: '完全不存在词' });
  assert.ok(r3.ok && r3.results.length === 0, '无命中空结果');
  fs.rmSync(dir, { recursive: true, force: true });
});

(async () => {
  await ok('dispatch 未知工具报错', async () => {
    const r = await mcp.dispatch(path.join(os.tmpdir(), 'kb-nonexistent'), 'nope', {});
    assert.ok(r.error && /unknown tool/.test(r.error), 'unknown tool');
  });
  console.log(`----\nkb: ${pass}/${pass + fail} 通过`);
  process.exit(fail ? 1 : 0);
})();
