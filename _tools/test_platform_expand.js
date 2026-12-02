// 2026-12-02 平台扩展单测：Reddit/Pinterest/Tumblr/Lofter 识别 + 站点策略
'use strict';
const os = require('os');
const path = require('path');
const { classify } = require('../app/lib/identify');
const strategy = require('../app/lib/strategy');
strategy.configure({ stateFile: path.join(os.tmpdir(), 'test-strategy-state.json') });

let pass = 0, fail = 0;
const t = (name, cond) => { if (cond) { pass++; console.log('PASS ' + name); } else { fail++; console.log('FAIL ' + name); } };

// 识别：四站 → gallery-dl
t('Reddit 帖子 → gallery-dl', classify('https://www.reddit.com/r/pics/comments/abc123/some_title/').engine === 'gallery-dl');
t('Reddit 用户页 → gallery-dl', classify('https://old.reddit.com/user/someone/').engine === 'gallery-dl');
t('Reddit 短链 redd.it → gallery-dl', classify('https://redd.it/abc123').engine === 'gallery-dl');
t('Pinterest 帖 → gallery-dl', classify('https://www.pinterest.com/pin/123456789/').engine === 'gallery-dl');
t('Pinterest 用户页 → gallery-dl', classify('https://www.pinterest.com/someone/boards/').engine === 'gallery-dl');
t('Pinterest 地区域 → gallery-dl', classify('https://pinterest.com.au/pin/1/').engine === 'gallery-dl');
t('Pinterest 短链 pin.it → gallery-dl', classify('https://pin.it/abc123').engine === 'gallery-dl');
t('Tumblr 博客帖 → gallery-dl', classify('https://someone.tumblr.com/post/123456').engine === 'gallery-dl');
t('Tumblr 主域 → gallery-dl', classify('https://www.tumblr.com/blog/someone').engine === 'gallery-dl');
t('Lofter 博客 → gallery-dl', classify('https://someone.blog.lofter.com/').engine === 'gallery-dl');
t('Lofter 子域 i. → gallery-dl', classify('https://i.lofter.com/post/abc').engine === 'gallery-dl');

// 反例：既有分流不受影响
t('B站视频仍 → yt-dlp', classify('https://www.bilibili.com/video/BV1xx411c7mD/').engine === 'yt-dlp');
t('Pixiv 仍 → gallery-dl', classify('https://www.pixiv.net/artworks/123').engine === 'gallery-dl');
t('lofter 仿冒后缀不误配', classify('https://lofter.cc/abc').engine !== 'gallery-dl');
t('普通博客不误配 tumblr', classify('https://example.com/post/1').engine !== 'gallery-dl');
// 顺带修的既有 bug：裸域 https://x.com/... 此前不进 gallery-dl
t('X 裸域 → gallery-dl', classify('https://x.com/user').engine === 'gallery-dl');
t('fox.com 不误配 X', classify('https://fox.com/video').engine !== 'gallery-dl');

// 站点策略
t('Reddit sleep=2', strategy.forUrl('https://www.reddit.com/r/x/comments/1/').sleep === 2);
t('redd.it sleep=2', strategy.forUrl('https://redd.it/1').sleep === 2);
t('Pinterest sleep=2', strategy.forUrl('https://www.pinterest.com/pin/1/').sleep === 2);
t('Tumblr sleep=1', strategy.forUrl('https://a.tumblr.com/post/1').sleep === 1);
t('Lofter sleep=1', strategy.forUrl('https://a.blog.lofter.com/').sleep === 1);

console.log(`\n${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
