'use strict';
// 下载源选择（用户规格12）：auto 直连优先 / direct 只直连 / mirror 镜像优先
const assert = require('assert');
const ds = require('../lib/download_source');
let passed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log('  PASS ' + name); }
  catch (e) { console.error('  FAIL ' + name + ' :: ' + (e && e.message)); process.exitCode = 1; }
}
const P = ['', 'https://gh-proxy.com/', 'https://ghfast.top/'];
const U = 'https://github.com/a/b/releases/download/v1/x.zip';
test('auto 直连优先镜像兜底', () => assert.deepStrictEqual(ds.candidates(U, P, 'auto'), [U, P[1] + U, P[2] + U]));
test('direct 只直连', () => assert.deepStrictEqual(ds.candidates(U, P, 'direct'), [U]));
test('mirror 镜像优先直连兜底', () => assert.deepStrictEqual(ds.candidates(U, P, 'mirror'), [P[1] + U, P[2] + U, U]));
test('非 github 不展开（含 codeberg）', () => assert.deepStrictEqual(ds.candidates('https://example.com/x', P, 'mirror'), ['https://example.com/x']));
test('非法 mode 回落 auto', () => { assert.strictEqual(ds.normalize('bogus'), 'auto'); assert.strictEqual(ds.normalize(undefined), 'auto'); });
test('setMode/getMode', () => { ds.setMode('mirror'); assert.strictEqual(ds.getMode(), 'mirror'); ds.setMode('nope'); assert.strictEqual(ds.getMode(), 'auto'); });
console.log('download_source: ' + passed + ' PASS');

test('codeberg 只直连不套 gh 镜像', () => assert.deepStrictEqual(ds.candidates('https://codeberg.org/mikf/gallery-dl/releases/download/v1/gallery-dl.exe', P, 'mirror'), ['https://codeberg.org/mikf/gallery-dl/releases/download/v1/gallery-dl.exe']));
