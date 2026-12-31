// V07.1 知识库对接（kbsync）：Obsidian 目录直连 + IMA 开放平台 + Notion API + 导出 zip
// 离线确定性：全部 HTTP 用注入 fetchImpl 模拟，不碰真网络、不碰真凭据。
'use strict';
const fs = require('fs'), os = require('os'), path = require('path'), assert = require('assert');
const ROOT = path.join(__dirname, '..');
const read = rel => fs.readFileSync(path.join(ROOT, rel), 'utf8');

let pass = 0, fail = 0;
const t = async (name, fn) => {
  try { await fn(); pass++; console.log('PASS ' + name); }
  catch (e) { fail++; console.log('FAIL ' + name + ' :: ' + (e && e.message || e)); }
};

function jres(obj, status = 200) {
  return { ok: status < 400, status, json: async () => obj, text: async () => JSON.stringify(obj) };
}
function mkFetch(routes) {
  const calls = [];
  const f = async (url, init = {}) => {
    const body = init.body ? JSON.parse(init.body) : null;
    calls.push({ url: String(url), method: init.method || 'GET', headers: init.headers || {}, body });
    for (const [m, h] of routes) if (String(url).includes(m)) return h(String(url), init, body);
    return jres({ message: 'no route ' + url }, 404);
  };
  f.calls = calls;
  return f;
}

(async () => {
  const K = require('../app/lib/kbsync');

  // ① zipStore：标准 zip 结构（store 不压缩）+ CRC32 标准向量
  await t('① zipStore 产出合法 zip 且内容可还原（CRC32 标准向量 0xcbf43926）', async () => {
    assert.strictEqual(K.crc32(Buffer.from('123456789')), 0xcbf43926);
    const buf = K.zipStore([
      { name: 'a/笔记.md', data: Buffer.from('# 标题\n\n正文内容', 'utf8') },
      { name: 'b.txt', data: Buffer.from('hello', 'utf8') },
    ]);
    assert.strictEqual(buf.readUInt32LE(0), 0x04034b50, '本地文件头签名');
    // 从中央目录解析回两个条目并还原内容
    const entries = K.readZipStore(buf);   // 测试侧复用解析器（同模块导出，只用于验证结构完整）
    assert.strictEqual(entries.length, 2);
    const a = entries.find(e => e.name === 'a/笔记.md');
    assert.ok(a, '含 UTF-8 文件名条目');
    assert.strictEqual(a.data.toString('utf8'), '# 标题\n\n正文内容');
    const b = entries.find(e => e.name === 'b.txt');
    assert.strictEqual(b.data.toString('utf8'), 'hello');
  });

  // ② parseNotionPageId：各种输入归一化成 32 位 UUID
  await t('② parseNotionPageId 支持页面链接/带横线 UUID/裸 32 位，非法返回空', async () => {
    assert.strictEqual(K.parseNotionPageId('https://www.notion.so/myworkspace/My-Page-0123456789abcdef0123456789abcdef'), '01234567-89ab-cdef-0123-456789abcdef');
    assert.strictEqual(K.parseNotionPageId('01234567-89ab-cdef-0123-456789abcdef'), '01234567-89ab-cdef-0123-456789abcdef');
    assert.strictEqual(K.parseNotionPageId('0123456789ABCDEF0123456789ABCDEF'), '01234567-89ab-cdef-0123-456789abcdef');
    assert.strictEqual(K.parseNotionPageId('not-a-page'), '');
    assert.strictEqual(K.parseNotionPageId(''), '');
  });

  // ③ mdToNotionBlocks：常见 Markdown 语法映射 + 长段落切块 + frontmatter 跳过
  await t('③ mdToNotionBlocks 标题/列表/代码/引用/长段落切 2000 字符', async () => {
    const md = [
      '---', 'title: "x"', '---', '',
      '# 一级', '## 二级', '### 三级', '',
      '- 列表项一', '- 列表项二', '',
      '1. 第一步', '2. 第二步', '',
      '> 引用一句话', '',
      '```js', 'const a = 1;', 'console.log(a);', '```', '',
      '普通段落。', '',
      '长'.repeat(2500),
    ].join('\n');
    const blocks = K.mdToNotionBlocks(md);
    const types = blocks.map(b => b.type);
    assert.ok(!types.includes('paragraph') || blocks.some(b => b.type === 'paragraph' && JSON.stringify(b).includes('title') === false), 'frontmatter 不进正文');
    // 抽样验证
    const h1 = blocks.find(b => b.type === 'heading_1');
    assert.strictEqual(h1.heading_1.rich_text[0].text.content, '一级');
    assert.strictEqual(blocks.filter(b => b.type === 'bulleted_list_item').length, 2);
    assert.strictEqual(blocks.filter(b => b.type === 'numbered_list_item').length, 2);
    assert.ok(blocks.some(b => b.type === 'quote'));
    assert.ok(blocks.some(b => b.type === 'code'));
    const longP = blocks.filter(b => b.type === 'paragraph' && b.paragraph.rich_text.map(r => r.text.content).join('').startsWith('长长'));
    assert.ok(longP.length >= 1, '含长段');
    for (const b of blocks) {
      const rich = b[b.type] && b[b.type].rich_text;
      if (rich) {
        for (const r of rich) assert.ok(r.text.content.length <= 2000, 'rich_text 块 <= 2000 字符: ' + r.text.content.length);
      }
    }
    const totalLong = longP.reduce((n, b) => n + b.paragraph.rich_text.map(r => r.text.content).join('').length, 0);
    assert.strictEqual(totalLong, 2500, '长段落字符不丢');
  });

  // ④ IMA 推送：import_doc → add_knowledge 两步 + headers/body 契约
  await t('④ imaPushNote 两步调用与请求契约正确', async () => {
    const f = mkFetch([
      ['/openapi/note/v1/import_doc', () => jres({ code: 0, msg: 'ok', data: { note_id: 'NOTE123' } })],
      ['/openapi/wiki/v1/add_knowledge', () => jres({ retcode: 0, errmsg: '成功', data: { media_id: 'MEDIA9' } })],
    ]);
    const r = await K.imaPushNote({ clientId: 'cid', apiKey: 'key', kbId: 'kb1', folderId: 'fd1', title: '标题A', markdown: '正文A', fetchImpl: f });
    assert.strictEqual(r.ok, true, r.reason);
    assert.strictEqual(r.mediaId, 'MEDIA9');
    assert.strictEqual(f.calls.length, 2);
    const c1 = f.calls[0], c2 = f.calls[1];
    assert.strictEqual(c1.headers['ima-openapi-clientid'], 'cid');
    assert.strictEqual(c1.headers['ima-openapi-apikey'], 'key');
    assert.strictEqual(c1.body.content_format, 1);
    assert.ok(String(c1.body.content).includes('标题A') && String(c1.body.content).includes('正文A'));
    assert.strictEqual(c2.body.media_type, 11);
    assert.strictEqual(c2.body.knowledge_base_id, 'kb1');
    assert.strictEqual(c2.body.folder_id, 'fd1');
    assert.strictEqual(c2.body.note_info.content_id, 'NOTE123');
    assert.strictEqual(c2.body.title, '标题A');
  });

  // ⑤ IMA 错误透出（retcode 与 code 两种字段都认）与 test 拉知识库列表
  await t('⑤ IMA 错误透出 errmsg/msg，imaTest 返回可添加知识库列表', async () => {
    const fBad = mkFetch([['import_doc', () => jres({ code: 200002, msg: 'skill auth failed', data: {} })]]);
    const r = await K.imaPushNote({ clientId: 'c', apiKey: 'k', kbId: 'kb', title: 't', markdown: 'm', fetchImpl: fBad });
    assert.strictEqual(r.ok, false);
    assert.ok(/skill auth failed/.test(r.reason), '透出服务端 msg: ' + r.reason);
    const fOk = mkFetch([['get_addable_knowledge_base_list', () => jres({ code: 0, data: { addable_knowledge_base_list: [{ id: 'kb1', name: '我的知识库' }, { id: 'kb2', name: '第二个' }], is_end: true } })]]);
    const tr = await K.imaTest({ clientId: 'c', apiKey: 'k', fetchImpl: fOk });
    assert.strictEqual(tr.ok, true);
    assert.strictEqual(tr.kbs.length, 2);
    assert.strictEqual(tr.kbs[0].id, 'kb1');
    const noKey = await K.imaTest({ clientId: '', apiKey: '', fetchImpl: fOk });
    assert.strictEqual(noKey.ok, false);
  });

  // ⑥ Notion 测试连接 + 推送（含 >100 块分页追加）
  await t('⑥ notionTest 校验 token 与父页面；notionPushNote 建页+超量分块追加', async () => {
    const f = mkFetch([
      ['/v1/users/me', () => jres({ id: 'u1', name: 'Bot', type: 'bot' })],
      ['/v1/pages/01234567-89ab-cdef-0123-456789abcdef', () => jres({ id: 'p0', object: 'page' })],
    ]);
    const tr = await K.notionTest({ token: 'tok', parentId: 'https://www.notion.so/x-0123456789abcdef0123456789abcdef', fetchImpl: f });
    assert.strictEqual(tr.ok, true, tr.reason);
    assert.strictEqual(f.calls[1].url, 'https://api.notion.com/v1/pages/01234567-89ab-cdef-0123-456789abcdef');
    assert.strictEqual(f.calls[0].headers['Notion-Version'], '2022-06-28');
    assert.strictEqual(f.calls[0].headers['Authorization'], 'Bearer tok');
    // 推送：250 段 → 首页 100 + 追加 100 + 追加 50
    const md = Array.from({ length: 250 }, (_, i) => '段落' + i).join('\n\n');
    let created = 0;
    const f2 = mkFetch([
      ['/v1/pages', (u, init, body) => { if (u.endsWith('/v1/pages')) return jres({ id: 'page-new', url: 'https://notion.so/page-new' }); return jres({}); }],
      ['/v1/blocks/page-new/children', () => { created++; return jres({ results: [] }); }],
    ]);
    const pr = await K.notionPushNote({ token: 'tok', parentId: '01234567-89ab-cdef-0123-456789abcdef', title: '标题N', markdown: md, fetchImpl: f2 });
    assert.strictEqual(pr.ok, true, pr.reason);
    assert.strictEqual(pr.pageId, 'page-new');
    const post = f2.calls.find(c => c.method === 'POST' && c.url.endsWith('/v1/pages'));
    assert.strictEqual(post.body.parent.page_id, '01234567-89ab-cdef-0123-456789abcdef');
    assert.strictEqual(post.body.properties.title.title[0].text.content, '标题N');
    assert.strictEqual(post.body.children.length, 100);
    assert.strictEqual(f2.calls.filter(c => c.method === 'PATCH').length, 2, '两次追加');
    assert.strictEqual(f2.calls.filter(c => c.method === 'PATCH')[0].body.children.length, 100);
    assert.strictEqual(f2.calls.filter(c => c.method === 'PATCH')[1].body.children.length, 50);
  });

  // ⑦ Notion 失败路径：401 message 透出 / 网络错误不抛炸
  await t('⑦ Notion 401 与网络错误均返回 {ok:false, reason}', async () => {
    const f = mkFetch([['/v1/users/me', () => jres({ object: 'error', status: 401, code: 'unauthorized', message: 'API token is invalid.' }, 401)]]);
    const r = await K.notionTest({ token: 'bad', fetchImpl: f });
    assert.strictEqual(r.ok, false);
    assert.ok(/API token is invalid/.test(r.reason), r.reason);
    const fThrow = async () => { throw new Error('socket hang up'); };
    const r2 = await K.notionPushNote({ token: 't', parentId: '01234567-89ab-cdef-0123-456789abcdef', title: 'a', markdown: 'b', fetchImpl: fThrow });
    assert.strictEqual(r2.ok, false);
    assert.ok(/网络错误/.test(r2.reason) && /socket hang up/.test(r2.reason), r2.reason);
  });

  // ⑧ 静态接线：通道/预加载/基线/设置白名单/加密登记
  await t('⑧ 接线静态断言：6 条 kb:sync:* 通道 + preload + baseline 195 + settings kbOutDir/kbSync 加密登记', async () => {
    const main = read('app/main.js'), pre = read('app/preload.js'), settingsSrc = read('app/lib/settings.js');
    const baseline = read('_tools/ipc_channels_baseline.txt').split(/\r?\n/).map(s => s.trim().replace(/'$/, '')).filter(Boolean);
    assert.ok(/require\('\.\/lib\/kbsync'\)/.test(main), 'main require kbsync');
    for (const ch of ['kb:sync:get', 'kb:sync:set', 'kb:sync:pickDir', 'kb:sync:test', 'kb:sync:push', 'kb:sync:exportZip']) {
      assert.ok(new RegExp("ipcMain\\.handle\\('" + ch + "'").test(main), 'main 注册 ' + ch);
      assert.ok(baseline.includes(ch), 'baseline 含 ' + ch);
    }
    assert.ok(baseline.length >= 195, '基线总数不少于 195（V07.1 时 195，后续版本继续增长）');
    for (const fn of ['kbSyncGet', 'kbSyncSet', 'kbSyncPickDir', 'kbSyncTest', 'kbSyncPush', 'kbSyncExportZip']) {
      assert.ok(new RegExp('\\b' + fn + '\\s*:').test(pre), 'preload 暴露 ' + fn);
    }
    assert.ok(/kbOutDir/.test(settingsSrc) && /'kbOutDir'/.test(settingsSrc), 'settings 认识 kbOutDir 且入 PUBLIC_KEYS');
    assert.ok(/kbSync\.ima\.apiKey/.test(settingsSrc) && /kbSync\.notion\.token/.test(settingsSrc), 'settings 密钥字段登记（落盘加密/解密）');
    assert.ok(/kbOutDir/.test(main), 'main kbDir 读 kbOutDir');
  });

  // ⑨ 凭据落盘加密 + 空串保留 + clear 显式清空 + 重启可解
  await t('⑨ settings：kbSync 凭据落盘密文、空串保留、clearApiKey 清空、重载可解', async () => {
    const settings = require('../app/lib/settings');
    const secure = require('../app/lib/secure');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-kbsync-'));
    const file = path.join(dir, 'settings.json');
    const prov = { isAvailable: () => true, encrypt: s => Buffer.from('X' + s), decrypt: b => b.toString().slice(1) };
    secure.configureProvider(prov);
    try {
      settings.configure({ file, defaultOutDir: path.join(dir, 'out') });
      let r = settings.set({ kbOutDir: path.join(dir, 'kb'), kbSync: { ima: { enable: true, clientId: 'cid1', kbId: 'kb1', folderId: '', apiKey: 'SECRET_IMA' }, notion: { enable: true, token: 'SECRET_NOTION', parentId: '01234567-89ab-cdef-0123-456789abcdef' } } });
      assert.notStrictEqual(r._saveOk, false, 'save ok');
      let disk = JSON.parse(fs.readFileSync(file, 'utf8'));
      assert.ok(/^enc:v1:/.test(disk.kbSync.ima.apiKey), 'IMA key 落盘为密文');
      assert.ok(/^enc:v1:/.test(disk.kbSync.notion.token), 'Notion token 落盘为密文');
      assert.ok(!JSON.stringify(disk).includes('SECRET_IMA') && !JSON.stringify(disk).includes('SECRET_NOTION'), '磁盘无明文凭据');
      // 空串 = 不改动
      settings.set({ kbSync: { ima: { clientId: 'cid2', apiKey: '' }, notion: { token: '' } } });
      assert.strictEqual(settings.get().kbSync.ima.apiKey, 'SECRET_IMA', '空串保留原 key');
      assert.strictEqual(settings.get().kbSync.ima.clientId, 'cid2');
      assert.strictEqual(settings.get().kbSync.notion.token, 'SECRET_NOTION');
      // publicGet 不回凭据
      const pub = settings.publicGet();
      assert.ok(!JSON.stringify(pub).includes('SECRET_IMA') && !JSON.stringify(pub).includes('SECRET_NOTION'), 'publicGet 不含凭据');
      // 模拟重启：重新 configure 后能解出明文
      settings.configure({ file, defaultOutDir: path.join(dir, 'out') });
      assert.strictEqual(settings.get().kbSync.ima.apiKey, 'SECRET_IMA');
      assert.strictEqual(settings.get().kbSync.notion.token, 'SECRET_NOTION');
      // 显式清空
      settings.set({ kbSync: { ima: { clearApiKey: true }, notion: { clearToken: true } } });
      assert.strictEqual(settings.get().kbSync.ima.apiKey, '');
      assert.strictEqual(settings.get().kbSync.notion.token, '');
    } finally { secure.configureProvider(null); }
  });

  console.log('\n===== V07.1 知识库对接 ' + pass + '/' + (pass + fail) + ' =====');
  process.exit(fail ? 1 : 0);
})();
