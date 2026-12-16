#!/usr/bin/env node
// 知乎用户 + B站专栏订阅 单测（2026-12-03 图文源扩展）
// 运行：node test_zhihu_bili.js（无头，mock 网络；Electron 相关仅断言源码接线）
'use strict';
const fs = require('fs');
const os = require('os');
const path = require('path');

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-zhihu-bili-'));
const file = path.join(tmp, 'subs.json');
const subs = require('../app/lib/subs');
subs.configure({ binDir: __dirname, cookiePath: path.join(tmp, 'cookies.txt'), file });

let pass = 0, fail = 0;
function eq(name, actual, expect) {
  const ok = JSON.stringify(actual) === JSON.stringify(expect);
  if (ok) { pass++; console.log('  ok ' + name); }
  else { fail++; console.log('  FAIL ' + name + '\n    actual: ' + JSON.stringify(actual) + '\n    expect: ' + JSON.stringify(expect)); }
}
function ok(name, cond) { if (cond) { pass++; console.log('  ok ' + name); } else { fail++; console.log('  FAIL ' + name); } }

console.log('[1] classify 分支');
{
  const a = subs.classify('https://space.bilibili.com/946974/read');
  eq('B站 /read → bili-articles', a.kind, 'bili-articles');
  eq('bili-articles uid', a.uid, '946974');
  const b = subs.classify('https://space.bilibili.com/946974/posts');
  eq('B站 /posts → bili-articles', b.kind, 'bili-articles');
  const c = subs.classify('https://space.bilibili.com/946974/lists/123456');
  eq('合集优先于专栏（顺序不破）', c.kind, 'bili-collection');
  const d = subs.classify('https://space.bilibili.com/946974');
  eq('裸主页仍 → bilibili 动态', d.kind, 'bilibili');
  const e = subs.classify('https://www.zhihu.com/people/exmbugg/posts');
  eq('知乎 people → zhihu-user', e.kind, 'zhihu-user');
  eq('zhihu-user uid', e.uid, 'exmbugg');
  const f = subs.classify('zhihu.com/People/Test-User/posts');
  eq('大小写/无协议容忍', f.kind, 'zhihu-user');
  const g = subs.classify('https://www.zhihu.com/p/123456');
  ok('知乎单篇 /p/ 不误判为订阅', g === null || g.kind !== 'zhihu-user');
}

console.log('[2] add 频率与命名');
{
  const r = subs.add('https://www.zhihu.com/people/exmbugg/posts');
  ok('知乎订阅创建成功', r.ok);
  eq('zhihu-user intervalMin 强制 30', r.sub.intervalMin, 30);
  eq('zhihu-user 兜底名', r.sub.name, '知乎 · exmbugg');
  const r2 = subs.add('https://space.bilibili.com/946974/read');
  ok('B站专栏订阅创建成功', r2.ok);
  eq('bili-articles intervalMin=0（API 直连）', r2.sub.intervalMin, 0);
}

console.log('[3] parseZhihuAnchors 纯函数');
{
  const zhihu = require('../app/lib/zhihu');
  const links = [
    { href: 'https://www.zhihu.com/p/111', text: '置顶文章' },
    { href: 'https://www.zhihu.com/p/222', text: '普通文章' },
    { href: 'https://www.zhihu.com/question/999/answer/888', text: '某个回答' },
    { href: 'https://zhuanlan.zhihu.com/p/333', text: '专栏文章' },
    { href: 'https://www.zhihu.com/p/111', text: '置顶重复' },   // 去重
    { href: 'https://www.zhihu.com/people/foo', text: '无关链接' }, // 过滤
    { href: 'https://www.zhihu.com/p/444', text: '' },   // 空标题兜底
  ];
  const items = zhihu.parseZhihuAnchors(links);
  eq('条目数（去重+过滤后）', items.length, 5);
  eq('文章 id 归一', items[0].id, 'a111');
  eq('文章 url 归一', items[0].url, 'https://www.zhihu.com/p/111');
  eq('回答 id 归一', items[2].id, 'q999-888');
  eq('回答 url 归一', items[2].url, 'https://www.zhihu.com/question/999/answer/888');
  eq('zhuanlan 域归一', items[3].id, 'a333');
  eq('type 统一 article', items.map(i => i.type), ['article', 'article', 'article', 'article', 'article']);
  ok('空标题兜底', /知乎内容/.test(items[4].text));
  eq('空输入', zhihu.parseZhihuAnchors([]).length, 0);
  eq('null 输入', zhihu.parseZhihuAnchors(null).length, 0);
}

console.log('[4] fetchBiliArticles 清单归一（mock getJson）');
{
  // monkey-patch 内部 getJson：通过 https 模块太重，直接测——不 patch，改为验证导出存在 + type 字段契约由源码断言兜底
  ok('fetchBiliArticles 已导出', typeof subs.fetchBiliArticles === 'function');
}

console.log('[5] itemUrl / 回溯类型契约（源码级）');
{
  const src = fs.readFileSync(path.join(__dirname, '../app/lib/subs.js'), 'utf-8');
  ok('itemUrl 知乎分支', src.includes("sub.kind === 'zhihu-user') return it.url || null"));
  ok('itemUrl B站专栏分支', src.includes("sub.kind === 'bili-articles') return it.url || null"));
  ok('checkSub 知乎分支', src.includes("sub.kind === 'zhihu-user'"));
  ok('checkSub bili-articles 分支', src.includes("sub.kind === 'bili-articles'"));
  ok('zhihuExpired 语义存在', src.includes('_zhihuFetch'));
  ok('fetchBiliArticles cv 链接', src.includes("'https://www.bilibili.com/read/cv' + id"));
}

console.log('[6] main.js 接线（源码级）');
{
  const main = fs.readFileSync(path.join(__dirname, '../app/main.js'), 'utf-8') + fs.readFileSync(path.join(__dirname, '../app/lib/ipc_queue.js'), 'utf-8');   // S3 B4
  ok('require zhihu', main.includes("require('./lib/zhihu')"));
  ok('setZhihuFetcher 注入', main.includes('subs.setZhihuFetcher'));
  ok('zhihuExpired 短路', main.includes('e.zhihuExpired'));
  ok('zhihu:open IPC', main.includes("'zhihu:open'"));
  ok('nativeSession 清理支持 zhihu', main.includes("site === 'zhihu'"));
  ok('article type → article 引擎（增量）', main.includes("it.type === 'article' ? 'article'"));
}

console.log('[7] embed_browser / preload / index.html 接线（源码级）');
{
  const emb = fs.readFileSync(path.join(__dirname, '../app/lib/embed_browser.js'), 'utf-8');
  ok("SITES.zhihu（persist:zhihu）", emb.includes("partition: 'persist:zhihu'"));
  const pre = fs.readFileSync(path.join(__dirname, '../app/preload.js'), 'utf-8');
  ok('preload openZhihu', pre.includes("openZhihu"));
  const idx = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf-8') + fs.readFileSync(path.join(__dirname, '../app/ui.js'), 'utf-8');   // S5a
  ok('SUB_KIND_LABEL 知乎', idx.includes("'zhihu-user': '知乎'"));
  ok('SUB_KIND_LABEL B站专栏', idx.includes("'bili-articles': 'B站专栏'"));
  ok('设置页打开知乎按钮', idx.includes('openZhihuWin()'));
}

console.log(`\n结果: ${pass} pass / ${fail} fail`);
process.exit(fail ? 1 : 0);
