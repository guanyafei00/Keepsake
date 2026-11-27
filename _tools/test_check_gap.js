// 单测：subs.checkGapMs 站点检查错峰闸（2026-11-27 X 封号实证，A 方案）
// 运行：node _tools/test_check_gap.js
const assert = require('assert');
const { checkGapMs, checkGapHost } = require('../app/lib/subs.js');

const NOW = 1_700_000_000_000;
// 1) 敏感站 60s 闸：X 首查不等待
assert.strictEqual(checkGapMs('https://x.com/nasa', 0, NOW), 0, 'S1 敏感站首查应放行');
// 2) X 10s 前刚查过 → 等剩余 50s
assert.strictEqual(checkGapMs('https://x.com/nasa', NOW - 10_000, NOW), 50_000, 'S2 敏感站应等 50s');
// 3) X 61s 前查过 → 放行
assert.strictEqual(checkGapMs('https://x.com/nasa', NOW - 61_000, NOW), 0, 'S3 敏感站 61s 后放行');
// 4) twitter.com 旧域名同属敏感
assert.strictEqual(checkGapMs('https://twitter.com/nasa', NOW - 5_000, NOW), 55_000, 'S4 twitter.com 敏感');
// 5) 普通站 15s 闸：bilibili 5s 前查过 → 等 10s
assert.strictEqual(checkGapMs('https://space.bilibili.com/123', NOW - 5_000, NOW), 10_000, 'S5 默认站等 10s');
// 6) 普通站 20s 前查过 → 放行
assert.strictEqual(checkGapMs('https://www.youtube.com/@a', NOW - 20_000, NOW), 0, 'S6 默认站 20s 放行');
// 7) pixiv/instagram/weibo 敏感
for (const u of ['https://www.pixiv.net/users/11', 'https://www.instagram.com/aa/', 'https://weibo.com/u/123']) {
  assert.strictEqual(checkGapMs(u, NOW - 30_000, NOW), 30_000, 'S7 敏感站 ' + u);
}
// 8) RSS/公众号等无标准 host 或坏 URL → 不设闸
assert.strictEqual(checkGapMs('not-a-url', NOW - 1_000, NOW), 0, 'S8 坏 URL 放行');
assert.strictEqual(checkGapHost('not-a-url'), '', 'S9 坏 URL host 空');
// 9) 子域也算敏感（match .x.com）
assert.strictEqual(checkGapMs('https://mobile.x.com/aa', NOW - 2_000, NOW), 58_000, 'S10 子域敏感');
// 10) 相似域名不误伤（x.com.evil.net 不是 x.com）
assert.strictEqual(checkGapMs('https://x.com.evil.net/a', NOW - 1_000, NOW), 14_000, 'S11 相似域名不误伤');

console.log('checkGap 单测 11/11 PASS');
