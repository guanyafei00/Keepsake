#!/usr/bin/env node
'use strict';
// V09-08 评论区归档：单测（unit / 阻断发布）。
// 覆盖：来源 ID 解析（B站 BV / YouTube 11 位）、B站 view/reply-main 归一化（UP主判定、楼中楼、评论图片）、
// YouTube InnerTube mutations 归一化、评论归档 Markdown 组装、archiveComments 高层流程（分页/限流/图片下载/失败路径）。
// 网络全部走注入 io（mock），不出网；hermetic 安全。
const assert = require('assert');
const path = require('path');
const fs = require('fs');
const os = require('os');

const comments = require('../app/lib/comments');

const results = [];
let nFail = 0;
async function t(name, fn) {
  try { await fn(); results.push('PASS | ' + name); }
  catch (e) { nFail++; results.push('FAIL | ' + name + ' :: ' + (e && e.message || e)); }
}

(async () => {
  // ---------- ① parseSourceId ----------
  await t('① parseSourceId：B站 BV / YouTube 11 位 / 无括号与非法 ID', () => {
    assert.deepStrictEqual(comments.parseSourceId('示例视频标题 [BV1abc12345x].mp4'), { site: 'bili', id: 'BV1abc12345x' });
    assert.deepStrictEqual(comments.parseSourceId('video [dQw4w9WgXcQ].mp4'), { site: 'youtube', id: 'dQw4w9WgXcQ' });
    // 多个括号取最后一个（yt-dlp 命名口径）
    assert.deepStrictEqual(comments.parseSourceId('1080p 高清 [修] [BV1xyz98765a].flv'), { site: 'bili', id: 'BV1xyz98765a' });
    assert.strictEqual(comments.parseSourceId('没有括号.mp4'), null);
    assert.strictEqual(comments.parseSourceId('[notanid].mp4'), null);
    assert.strictEqual(comments.parseSourceId('[BV短].mp4'), null);
    assert.strictEqual(comments.parseSourceId(''), null);
    assert.strictEqual(comments.parseSourceId(null), null);
    // YouTube ID 字符集与长度边界
    assert.deepStrictEqual(comments.parseSourceId('a [abc_-ABCDEF].mp4'), { site: 'youtube', id: 'abc_-ABCDEF' });
    assert.strictEqual(comments.parseSourceId('[aaaaaaaaaaa0].mp4'), null);   // 12 位不是任何平台
  });

  // ---------- ② B站 view 归一化 ----------
  await t('② normalizeBiliView：aid/owner.mid/title 提取与坏输入', () => {
    const v = comments.normalizeBiliView({ code: 0, data: { aid: 12345, bvid: 'BV1abc12345x', title: '测试视频', owner: { mid: 999 } } });
    assert.deepStrictEqual(v, { aid: 12345, ownerMid: '999', title: '测试视频', upName: '', ok: true });
    assert.strictEqual(comments.normalizeBiliView({ code: -404, message: '啥都木有' }).ok, false);
    assert.strictEqual(comments.normalizeBiliView(null).ok, false);
    assert.strictEqual(comments.normalizeBiliView({ code: 0 }).ok, false);   // 缺 data
    assert.strictEqual(comments.normalizeBiliView({ code: 0, data: { owner: {} } }).ok, false);   // 缺 aid
  });

  // ---------- ③ B站 reply-main 归一化 ----------
  await t('③ normalizeBiliReplyMain：UP主判定/楼中楼/评论图片/cursor', () => {
    const ownerMid = '999';
    const rootUp = {
      rpid: 1, mid: 999, ctime: 1767225600, like: 42,
      member: { mid: '999', uname: 'UP本尊' },
      content: { message: '感谢支持！', pictures: [{ img_src: 'https://i0.hdslb.com/bfs/album/aaa.jpg', width: 100, height: 100 }] },
      replies: [{ rpid: 11, mid: 100, ctime: 1767225700, like: 3, member: { mid: '100', uname: '路人甲' }, content: { message: ' UP 好人' } }],
    };
    const normal = {
      rpid: 2, mid: 100, ctime: 1767225800, like: 0,
      member: { mid: '100', uname: '路人甲' },
      content: { message: '很棒的教程' },
    };
    const j = {
      code: 0,
      data: {
        replies: [rootUp, normal, null],
        cursor: { next: 2, is_end: false },
      },
    };
    const r = comments.normalizeBiliReplyMain(j, ownerMid);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.comments.length, 2, 'null 条目应跳过');
    const up = r.comments[0];
    assert.strictEqual(up.isUp, true, 'owner.mid 相同判 UP主');
    assert.strictEqual(up.id, '1'); assert.strictEqual(up.author, 'UP本尊');
    assert.strictEqual(up.content, '感谢支持！');
    assert.strictEqual(up.likes, 42);
    // 时间按本机时区显示（CI 在 ubuntu UTC 跑，本机 UTC+8）——平台/时区各表其是，
    // 期望值由 Date 的本地 getter 独立推导，不写死北京时间串。
    const expectLocal = sec => {
      const d = new Date(sec * 1000), p = n => String(n).padStart(2, '0');
      return d.getFullYear() + '-' + p(d.getMonth() + 1) + '-' + p(d.getDate()) + ' ' + p(d.getHours()) + ':' + p(d.getMinutes());
    };
    assert.strictEqual(up.time, expectLocal(1767225600), 'ctime 秒转本地时间串（平台/时区各表其是）');
    assert.deepStrictEqual(up.images, [{ url: 'https://i0.hdslb.com/bfs/album/aaa.jpg', w: 100, h: 100 }]);
    assert.strictEqual(up.replies.length, 1);
    assert.strictEqual(up.replies[0].author, '路人甲');
    assert.strictEqual(up.replies[0].isUp, false);
    assert.strictEqual(r.comments[1].isUp, false);
    assert.strictEqual(r.next, 2); assert.strictEqual(r.isEnd, false);
    // 空回复 / is_end
    const end = comments.normalizeBiliReplyMain({ code: 0, data: { replies: null, cursor: { next: 0, is_end: true } } }, ownerMid);
    assert.deepStrictEqual(end.comments, []); assert.strictEqual(end.isEnd, true);
    // 风控 code!=0
    assert.strictEqual(comments.normalizeBiliReplyMain({ code: -412, message: '请求被拦截' }).ok, false);
    assert.strictEqual(comments.normalizeBiliReplyMain(null).ok, false);
  });

  // ---------- ④ YouTube InnerTube 归一化 ----------
  await t('④ normalizeYtNext：mutations commentEntityPayload 提取与 creator 标记', () => {
    const j = {
      frameworkUpdates: {
        entityBatchUpdate: {
          mutations: [
            { payload: { commentEntityPayload: { key: 'c1', properties: { author: { displayName: 'alice' }, content: { content: 'great video' } }, author: { isCreator: true } } } },
            { payload: { other: 1 } },
            { payload: { commentEntityPayload: { key: 'c2', properties: { author: { displayName: 'bob' }, content: { content: 'second' } }, author: { isCreator: false } } } },
            { payload: { commentEntityPayload: { properties: { content: { content: '' } } } } },   // 空内容跳过
            null,
          ],
        },
      },
    };
    const r = comments.normalizeYtNext(j);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.comments.length, 2);
    assert.strictEqual(r.comments[0].author, 'alice');
    assert.strictEqual(r.comments[0].isUp, true, 'isCreator → isUp');
    assert.strictEqual(r.comments[0].content, 'great video');
    assert.strictEqual(r.comments[1].isUp, false);
    assert.deepStrictEqual(r.comments[0].images, []);
    assert.strictEqual(comments.normalizeYtNext(null).ok, false);
    assert.strictEqual(comments.normalizeYtNext({}).ok, false, '无 mutations 返回 ok:false');
  });

  // ---------- ⑤ 归档 Markdown ----------
  await t('⑤ buildArchiveMd：头部统计/UP标记/图片相对链接/楼中楼缩进', () => {
    const md = comments.buildArchiveMd({
      site: 'bili', title: '测试视频', upName: 'UP本尊', url: 'https://www.bilibili.com/video/BV1abc12345x',
      when: '2027-01-01 12:00:00',
      comments: [
        { id: '1', author: 'UP本尊', isUp: true, content: '感谢支持！', time: '2026-01-01 08:00', likes: 42, images: [{ url: 'https://i0.hdslb.com/bfs/album/aaa.jpg', w: 100, h: 100 }], replies: [{ id: '11', author: '路人甲', isUp: false, content: 'UP 好人', time: '2026-01-01 08:01', likes: 3, images: [] }] },
        { id: '2', author: '路人甲', isUp: false, content: '很棒的教程', time: '2026-01-01 08:03', likes: 0, images: [], replies: [] },
      ],
      imageDir: 'comments-img/测试视频 [BV1abc12345x]',
      downloaded: true,
    });
    assert.ok(md.includes('# 评论归档 · 测试视频'), '标题');
    assert.ok(md.includes('UP主：UP本尊'));
    assert.ok(md.includes('评论 2 条（其中 UP主回复 1 条）'));
    assert.ok(md.includes('图片 1 张'));
    assert.ok(md.includes('**UP本尊**（UP主）'), 'UP标记');
    assert.ok(md.includes('很棒的教程'));
    assert.ok(md.includes('comments-img/测试视频 [BV1abc12345x]/01_1.jpg'), '图片相对链接（序号_评论ID）');
    assert.ok(md.includes('> **路人甲**'), '楼中楼引用行');
    // 未下载图片时链接指向原图 URL
    const md2 = comments.buildArchiveMd({ site: 'bili', title: 't', upName: 'u', url: 'u', when: 'w', comments: [{ id: '1', author: 'a', isUp: false, content: 'c', time: 't', likes: 0, images: [{ url: 'https://i0.hdslb.com/x.jpg', w: 1, h: 1 }], replies: [] }], downloaded: false });
    assert.ok(md2.includes('https://i0.hdslb.com/x.jpg'), '未下载时指向原图');
    assert.ok(!md2.includes('01_1.jpg'), '未下载时不写本地相对链接');
  });

  // ---------- ⑥ archiveComments 高层流程（mock io）----------
  await t('⑥ archiveComments：分页拉取+图片下载落盘+归档写入+返回统计', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-comments-test-'));
    const mediaDir = path.join(tmp, 'bilibili', 'up1');
    fs.mkdirSync(mediaDir, { recursive: true });
    const mediaPath = path.join(mediaDir, 'mock video [BV1abc12345x].mp4');
    fs.writeFileSync(mediaPath, Buffer.alloc(4, 1));
    const view = { code: 0, data: { aid: 12345, title: 'mock 视频', owner: { mid: 999, name: 'UP本尊' } } };
    const page1 = { code: 0, data: { replies: [
      { rpid: 1, mid: 999, ctime: 1767225600, like: 5, member: { mid: '999', uname: 'UP本尊' }, content: { message: 'UP回复', pictures: [{ img_src: 'https://i0.hdslb.com/bfs/album/a.jpg' }] } },
      { rpid: 2, mid: 100, ctime: 1767225700, like: 1, member: { mid: '100', uname: '甲' }, content: { message: '普通评论', pictures: [{ img_src: 'https://i0.hdslb.com/bfs/album/b.jpg' }, { img_src: 'https://i0.hdslb.com/bfs/album/c.jpg' }] } },
    ], cursor: { next: 2, is_end: false } } };
    const page2 = { code: 0, data: { replies: [
      { rpid: 3, mid: 101, ctime: 1767225800, like: 0, member: { mid: '101', uname: '乙' }, content: { message: '第二条' } },
    ], cursor: { next: 0, is_end: true } } };
    const calls = [];
    let jpgCalls = 0;
    const io = {
      getJson: async (url, headers) => {
        calls.push({ url, headers });
        if (url.includes('/x/web-interface/view')) return view;
        if (url.includes('next=1') || url.includes('next=0&')) return page1;
        if (url.includes('next=2')) return page2;
        throw new Error('unexpected url ' + url);
      },
      getBin: async (url, headers) => {
        assert.ok(headers.Referer && headers.Referer.includes('bilibili.com'), '图片请求必须带 bilibili Referer（防盗链）');
        jpgCalls++;
        return Buffer.from([0xff, 0xd8, 0xff, 0xe0]);
      },
      writeFile: (p, data) => fs.writeFileSync(p, data),
      mkdir: p => fs.mkdirSync(p, { recursive: true }),
    };
    const r = await comments.archiveComments({
      mediaPath, site: 'bilibili', uploader: 'up1', cookieText: 'SESSDATA=abc',
      opts: { maxPages: 5, downloadImages: true }, io,
    });
    assert.strictEqual(r.ok, true, '应成功: ' + JSON.stringify(r));
    assert.strictEqual(r.title, 'mock 视频');
    assert.strictEqual(r.upName, 'UP本尊', 'upName 取 view.owner.name');
    assert.strictEqual(r.commentCount, 3);
    assert.strictEqual(r.upCount, 1);
    assert.strictEqual(r.imageCount, 3);
    assert.strictEqual(jpgCalls, 3);
    // 分页请求确实发了两页，带 cookie
    const replyCalls = calls.filter(c => c.url.includes('/x/v2/reply/main'));
    assert.strictEqual(replyCalls.length, 2, '应按 cursor 拉两页');
    assert.ok(replyCalls[0].headers.Cookie.includes('SESSDATA=abc'), '评论接口带登录 cookie');
    // 落盘产物
    const archive = path.join(mediaDir, 'mock video [BV1abc12345x].comments.md');
    assert.ok(fs.existsSync(archive), '归档 md 应写入媒体同目录');
    const mdText = fs.readFileSync(archive, 'utf8');
    assert.ok(mdText.includes('mock 视频') && mdText.includes('UP回复'));
    const imgDir = path.join(mediaDir, 'comments-img', 'mock video [BV1abc12345x]');
    assert.strictEqual(fs.readdirSync(imgDir).length, 3, '3 张图片落盘');
    assert.ok(fs.readFileSync(path.join(imgDir, '01_1.jpg')).length === 4, '图片字节写入');
  });

  // ---------- ⑦ 失败路径与开关 ----------
  await t('⑦ archiveComments：view 失败/不下载图片/网络异常', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-comments-fail-'));
    const mediaDir = path.join(tmp, 'bilibili', 'up1');
    fs.mkdirSync(mediaDir, { recursive: true });
    const mediaPath = path.join(mediaDir, 'v [BV1abc12345x].mp4');
    fs.writeFileSync(mediaPath, Buffer.alloc(4, 1));
    // view 风控
    const r1 = await comments.archiveComments({ mediaPath, site: 'bilibili', uploader: 'up1', opts: { downloadImages: false }, io: { getJson: async () => ({ code: -412, message: '风控' }) } });
    assert.strictEqual(r1.ok, false);
    assert.ok(r1.reason.includes('风控') || r1.reason.includes('-412'), '失败原因透传: ' + r1.reason);
    // 不下载图片：images 保留 URL，但 getBin 不被调用
    let binCalls = 0;
    const io2 = {
      getJson: async url => url.includes('view') ? { code: 0, data: { aid: 1, title: 't', owner: { mid: 1, name: 'u' } } } : { code: 0, data: { replies: [{ rpid: 1, mid: 2, ctime: 1767225600, like: 0, member: { mid: '2', uname: 'a' }, content: { message: 'm', pictures: [{ img_src: 'https://i0.hdslb.com/x.jpg' }] } }], cursor: { next: 0, is_end: true } } },
      getBin: async () => { binCalls++; return Buffer.alloc(1); },
      writeFile: () => {}, mkdir: () => {},
    };
    const r2 = await comments.archiveComments({ mediaPath, site: 'bilibili', uploader: 'up1', opts: { downloadImages: false }, io: io2 });
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.imageCount, 0, '不下载图片时 imageCount=0');
    assert.strictEqual(binCalls, 0, 'getBin 不应被调用');
    // 网络异常
    const r3 = await comments.archiveComments({ mediaPath, site: 'bilibili', uploader: 'up1', opts: { downloadImages: false }, io: { getJson: async () => { throw new Error('boom'); } } });
    assert.strictEqual(r3.ok, false);
    assert.ok(String(r3.reason).includes('boom'));
    // 不支持的站点
    const r4 = await comments.archiveComments({ mediaPath, site: 'weibo', uploader: 'u', opts: {}, io: {} });
    assert.strictEqual(r4.ok, false);
    assert.ok(r4.reason.includes('暂不支持'), '不支持站点要有明确提示');
  });

  // ---------- ⑧ YouTube 高层流程 ----------
  await t('⑧ archiveComments：YouTube InnerTube POST 与归档（无图片下载）', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-comments-yt-'));
    const mediaDir = path.join(tmp, 'youtube', 'chan');
    fs.mkdirSync(mediaDir, { recursive: true });
    const mediaPath = path.join(mediaDir, 'yt video [dQw4w9WgXcQ].mp4');
    fs.writeFileSync(mediaPath, Buffer.alloc(4, 1));
    const ytResp = { frameworkUpdates: { entityBatchUpdate: { mutations: [
      { payload: { commentEntityPayload: { key: 'c1', properties: { author: { displayName: 'alice' }, content: { content: 'great' } }, author: { isCreator: true } } } },
      { payload: { commentEntityPayload: { key: 'c2', properties: { author: { displayName: 'bob' }, content: { content: 'hi' } }, author: { isCreator: false } } } },
    ] } } };
    const posts = [];
    const io = {
      postJson: async (url, headers, body) => {
        posts.push({ url, headers, body });
        assert.ok(body.videoId === 'dQw4w9WgXcQ', 'body 带 videoId');
        assert.ok(body.context && body.context.client && body.context.client.clientName === 'WEB', 'InnerTube WEB client');
        return ytResp;
      },
      writeFile: (p, d) => fs.writeFileSync(p, d),
      mkdir: p => fs.mkdirSync(p, { recursive: true }),
    };
    const r = await comments.archiveComments({ mediaPath, site: 'youtube', uploader: 'chan', opts: { downloadImages: true }, io });
    assert.strictEqual(r.ok, true, JSON.stringify(r));
    assert.strictEqual(r.commentCount, 2);
    assert.strictEqual(r.upCount, 1);
    assert.strictEqual(r.imageCount, 0, 'YouTube 评论图片本期不支持');
    assert.ok(!r.archivePath || fs.existsSync(r.archivePath), '归档应落盘');
    const md = fs.readFileSync(r.archivePath, 'utf8');
    assert.ok(md.includes('great') && md.includes('**alice**（UP主）'));
  });

  // ---------- ⑨ 限流与页数上限 ----------
  await t('⑨ 分页节流与 maxPages 上限', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-comments-pages-'));
    const mediaDir = path.join(tmp, 'bilibili', 'up1');
    fs.mkdirSync(mediaDir, { recursive: true });
    const mediaPath = path.join(mediaDir, 'v [BV1abc12345x].mp4');
    fs.writeFileSync(mediaPath, Buffer.alloc(4, 1));
    let pageN = 0;
    const t0 = Date.now();
    const io = {
      getJson: async url => {
        if (url.includes('view')) return { code: 0, data: { aid: 1, title: 't', owner: { mid: 1, name: 'u' } } };
        pageN++;
        return { code: 0, data: { replies: [{ rpid: pageN, mid: 2, ctime: 1767225600, like: 0, member: { mid: '2', uname: 'a' }, content: { message: 'm' + pageN } }], cursor: { next: pageN + 1, is_end: false } } };
      },
      writeFile: (p, d) => fs.writeFileSync(p, d), mkdir: p => fs.mkdirSync(p, { recursive: true }),
    };
    const r = await comments.archiveComments({ mediaPath, site: 'bilibili', uploader: 'up1', opts: { maxPages: 3, pageDelayMs: 20, downloadImages: false }, io });
    assert.strictEqual(r.ok, true);
    assert.strictEqual(pageN, 3, 'maxPages=3 只拉 3 页');
    assert.ok(Date.now() - t0 >= 40, '页间应有节流间隔（2 次间隔 × 20ms）');
    assert.ok(mdOf(r).includes('m3'), '第三页内容在归档中');
    function mdOf(res) { return fs.readFileSync(res.archivePath, 'utf8'); }
  });

  // ---------- ⑩ 遗留问题修复：B站风控文案 / 匿名抓取标记 / 网络错误中文化 ----------
  await t('⑩ biliReason：风控/登录业务码映射为可行动中文文案', () => {
    assert.ok(comments.biliReason(-412, '请求被拦截').includes('-412'), '-412 要带业务码');
    assert.ok(comments.biliReason(-412).includes('cookie'), '-412 要给 cookie 行动建议');
    assert.ok(comments.biliReason(-352).includes('登录'), '-352 要提示登录');
    assert.ok(comments.biliReason(-101).includes('登录'), '-101 要提示登录');
    assert.ok(comments.biliReason(-404).includes('评论关闭'), '-404 提示评论关闭/视频删除');
    assert.ok(comments.biliReason(-799, '自定义').includes('自定义'), '未知业务码透传 message');
  });

  await t('⑩b archiveComments：匿名抓取标记（无 cookie → anon=true；有 cookie → false）', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-comments-anon-'));
    const mediaDir = path.join(tmp, 'bilibili', 'up1');
    fs.mkdirSync(mediaDir, { recursive: true });
    const mediaPath = path.join(mediaDir, 'v [BV1abc12345x].mp4');
    fs.writeFileSync(mediaPath, Buffer.alloc(4, 1));
    const io = {
      getJson: async url => url.includes('view') ? { code: 0, data: { aid: 1, title: 't', owner: { mid: 1, name: 'u' } } } : { code: 0, data: { replies: [], cursor: { next: 0, is_end: true } } },
      writeFile: () => {}, mkdir: () => {},
    };
    const r1 = await comments.archiveComments({ mediaPath, site: 'bilibili', uploader: 'up1', opts: { downloadImages: false }, io });
    assert.strictEqual(r1.ok, true);
    assert.strictEqual(r1.anon, true, '无 cookie 应标记 anon=true');
    const r2 = await comments.archiveComments({ mediaPath, site: 'bilibili', uploader: 'up1', opts: { downloadImages: false }, io, cookieText: 'SESSDATA=abc' });
    assert.strictEqual(r2.ok, true);
    assert.strictEqual(r2.anon, false, '有 cookie 应标记 anon=false');
  });

  await t('⑩c archiveComments：网络层错误映射中文可行动提示', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-comments-net-'));
    const mediaDir = path.join(tmp, 'bilibili', 'up1');
    fs.mkdirSync(mediaDir, { recursive: true });
    const mediaPath = path.join(mediaDir, 'v [BV1abc12345x].mp4');
    fs.writeFileSync(mediaPath, Buffer.alloc(4, 1));
    const r1 = await comments.archiveComments({ mediaPath, site: 'bilibili', uploader: 'up1', opts: { downloadImages: false }, io: { getJson: async () => { throw new Error('getaddrinfo ENOTFOUND api.bilibili.com'); } } });
    assert.strictEqual(r1.ok, false);
    assert.ok(r1.reason.includes('无法连接'), 'ENOTFOUND → 无法连接提示: ' + r1.reason);
    assert.ok(r1.reason.includes('网络'), '提示要包含检查网络');
    const r2 = await comments.archiveComments({ mediaPath, site: 'bilibili', uploader: 'up1', opts: { downloadImages: false }, io: { getJson: async () => { throw new Error('boom'); } } });
    assert.ok(!r2.reason.includes('无法连接'), '非网络错误不套壳');
  });


  await t('⑩d realIO.getJson：非 JSON 响应（风控 HTML）给中文可读错误', async () => {
    const http = require('http');
    const srv = http.createServer((req, res) => { res.writeHead(200, { 'Content-Type': 'text/html' }); res.end('<html>anteater 风控页</html>'); });
    await new Promise(r => srv.listen(0, '127.0.0.1', r));
    try {
      const io = comments.realIO({});
      await io.getJson('http://127.0.0.1:' + srv.address().port + '/blocked').then(() => { throw new Error('应抛错'); }, e => {
        assert.ok(String(e.message).includes('非 JSON'), '错误要可读: ' + e.message);
        assert.ok(String(e.message).includes('风控'), '错误要含风控提示');
      });
    } finally { srv.close(); }
  });

  for (const line of results) console.log(line);
  console.log(nFail === 0 ? `\nPASS | test_v09_comments ${results.length}/${results.length}` : `\nFAIL | ${nFail} 项失败`);
  process.exitCode = nFail === 0 ? 0 : 1;
})().catch(e => { console.error('FATAL', e); process.exit(1); });
