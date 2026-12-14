// 跨域收尾 evals：partial 触发弹幕/媒体库、封面后缀精确匹配、封面目录有界
const assert = require('assert'), fs = require('fs'), os = require('os'), path = require('path');
const q = require('../app/lib/queue');
const src = fs.readFileSync(path.join(__dirname, '../app/lib/queue.js'), 'utf-8');
assert.ok(/isOk && MEDIA_LIB/.test(src) && /isOk && DANMAKU/.test(src), 'partial 也触发 medialib/danmaku');
assert.strictEqual(q.matchCoverForFile('/x/标题 [123].mp4', ['/c/Youtube-9123.jpg']), null, '后缀误配不串图');
assert.strictEqual(q.matchCoverForFile('/x/标题 [123].mp4', ['/c/Youtube-123.jpg']), '/c/Youtube-123.jpg');
assert.strictEqual(q.matchCoverForFile('/x/标题 [BV1abc_p2].mp4', ['/c/BiliBili-BV1abc.jpg']), '/c/BiliBili-BV1abc.jpg', '分P剥尾缀仍命中');
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-covers-'));
const covers = path.join(dir, '.keepsake', 'covers'); fs.mkdirSync(covers, { recursive: true });
for (let i = 0; i < 5; i++) { const f = path.join(covers, 'Y-' + i + '.jpg'); fs.writeFileSync(f, 'x'); const t = new Date(Date.now() - (5 - i) * 1000); fs.utimesSync(f, t, t); }
assert.strictEqual(q.pruneCovers(dir, 3), 2, '超限修剪');
assert.strictEqual(fs.readdirSync(covers).length, 3);
assert.ok(fs.existsSync(path.join(covers, 'Y-4.jpg')), '保留最新');
console.log('evals_bughunt_cross: 7 pass');
