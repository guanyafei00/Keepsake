#!/usr/bin/env node
// 2026-12-11 全面审查修复回归测试（阻断）
'use strict';
const assert = require('assert');
const fs = require('fs'); const os = require('os'); const path = require('path');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'ks-review-'));
const jf = require('../app/lib/jsonfile');
// JSON 只读保护：读目录触发 IO 错误后，atomicWrite 拒绝覆盖
const dirAsFile = path.join(tmp, 'adir'); fs.mkdirSync(dirAsFile);
const r = jf.readJsonEx(dirAsFile, [], Array.isArray);
assert(r.error, 'read dir should error');
assert(jf.isDegraded(dirAsFile), 'degraded marked');
assert.throws(() => jf.atomicWrite(dirAsFile, '[]'), /只读保护/);
// 正常文件读写不受影响
const okF = path.join(tmp, 'ok.json');
jf.atomicWrite(okF, '{"a":1}'); assert.strictEqual(jf.readJson(okF, {}).a, 1);
// subs 坏条目过滤 + markKnown 回写
const subs = require('../app/lib/subs');
const subsFile = path.join(tmp, 'subs.json');
fs.writeFileSync(subsFile, JSON.stringify([null, 42, { id: 's1', kind: 'rss', url: 'https://example.com/feed', name: 't', known: ['a'] }]));
subs.configure({ binDir: tmp, cookiePath: path.join(tmp, 'c.txt'), file: subsFile });
assert.strictEqual(subs.list().length, 1, 'bad entries filtered');
subs.markKnown('s1', ['b', 'b']);
assert.deepStrictEqual(subs.get('s1').known.sort(), ['a', 'b']);
assert(JSON.parse(fs.readFileSync(subsFile, 'utf-8'))[0].known.includes('b'), 'known persisted');
// store 坏条目过滤
const store = require('../app/lib/store');
store.configure({ userData: tmp });
fs.writeFileSync(path.join(tmp, 'tasks.json'), JSON.stringify([null, { id: 't1', url: 'https://x', status: 'queued' }, { no: 1 }]));
assert.strictEqual(store.load().length, 1);
console.log('review_fixes batch1: passed');
