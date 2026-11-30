#!/usr/bin/env node
// ===== 功能① D4：urlnorm 纯函数单测（订阅主页去重归一化）=====
'use strict';
const { normalize, samePage } = require('../app/lib/urlnorm');

let pass = 0, fail = 0;
function t(name, got, want) {
  const g = JSON.stringify(got), w = JSON.stringify(want);
  if (g === w) { pass++; console.log('PASS ' + name); }
  else { fail++; console.error('FAIL ' + name + '\n  got  ' + g + '\n  want ' + w); process.exitCode = 1; }
}

// normalize：抹协议/www/尾斜杠/锚点，保留 query
t('协议差异归一', normalize('HTTPS://Space.Bilibili.com/12345'), normalize('http://space.bilibili.com/12345'));
t('www 前缀归一', normalize('https://www.bilibili.com/video/BV1x'), normalize('https://bilibili.com/video/BV1x'));
t('尾斜杠归一', normalize('https://weibo.com/u/123/'), normalize('https://weibo.com/u/123'));
t('锚点剔除', normalize('https://weibo.com/u/123#profile'), normalize('https://weibo.com/u/123'));
t('query 保留（id 在 query 里的站不能误判）', normalize('https://v.douyin.com/abc123/'), normalize('https://v.douyin.com/abc123'));
t('query 不同不算同页', normalize('https://x.com/i/status/1?s=20'), 'x.com/i/status/1?s=20');
t('空串安全', normalize(''), '');

// samePage：订阅主页匹配口径
t('完全相同', samePage('https://space.bilibili.com/88', 'https://space.bilibili.com/88'), true);
t('协议+www+尾斜杠全差仍同页', samePage('http://www.space.bilibili.com/88/', 'https://space.bilibili.com/88'), true);
t('主页根路径形态互认', samePage('https://weibo.com/u/123', 'https://weibo.com/u/123/'), true);
t('根路径 vs 子路径不同页', samePage('https://weibo.com/u/123', 'https://weibo.com/u/123/status/999'), false);
t('不同 host 不同页', samePage('https://a.com/x', 'https://b.com/x'), false);
t('同 host 不同 path 不同页', samePage('https://x.com/user/1', 'https://x.com/user/2'), false);
t('空值安全', samePage('', 'https://x.com'), false);
t('双空安全', samePage('', ''), false);

console.log(`\nurlnorm ${pass} PASS / ${fail} FAIL`);
process.exit(fail ? 1 : 0);
