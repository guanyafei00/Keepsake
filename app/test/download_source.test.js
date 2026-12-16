'use strict';
// 下载源统一体系（2026-12-15）：三通道共用镜像注册表+健康排序+探活
const assert = require('assert');
const ds = require('../lib/download_source');
let passed = 0;
function test(name, fn) {
  return Promise.resolve().then(fn).then(
    () => { passed++; console.log('  PASS ' + name); },
    e => { console.error('  FAIL ' + name + ' :: ' + (e && e.message)); process.exitCode = 1; });
}
const P = ['', 'https://gh-proxy.com/', 'https://ghfast.top/'];
const U = 'https://github.com/a/b/releases/download/v1/x.zip';
(async () => {
  ds._resetHealthForTest(); ds.setMode('auto');
  await test('auto 直连优先镜像兜底', () => assert.deepStrictEqual(ds.candidates(U, P, 'auto'), [U, P[1] + U, P[2] + U]));
  await test('direct 只直连', () => assert.deepStrictEqual(ds.candidates(U, P, 'direct'), [U]));
  await test('mirror 镜像优先直连兜底', () => assert.deepStrictEqual(ds.candidates(U, P, 'mirror'), [P[1] + U, P[2] + U, U]));
  await test('非 github 不展开（含 codeberg）', () => assert.deepStrictEqual(ds.candidates('https://codeberg.org/mikf/gallery-dl/releases/download/v1/gallery-dl.exe', P, 'mirror'), ['https://codeberg.org/mikf/gallery-dl/releases/download/v1/gallery-dl.exe']));
  await test('非法 mode 回落 auto', () => { assert.strictEqual(ds.normalize('bogus'), 'auto'); assert.strictEqual(ds.normalize(undefined), 'auto'); });
  await test('setMode/getMode', () => { ds.setMode('mirror'); assert.strictEqual(ds.getMode(), 'mirror'); ds.setMode('nope'); assert.strictEqual(ds.getMode(), 'auto'); });
  await test('默认候选含全部注册镜像', () => {
    const c = ds.candidates(U);
    assert.strictEqual(c.length, 1 + ds.GH_MIRRORS.length);
    assert.strictEqual(c[0], U);
    for (const m of ds.GH_MIRRORS) assert.ok(c.includes(m + U), m);
  });
  await test('死源降序到队尾', () => {
    ds._resetHealthForTest();
    ds.recordFailure('https://gh-proxy.com/');
    const c = ds.candidates(U, P, 'mirror');
    assert.strictEqual(c[c.length - 2], 'https://gh-proxy.com/' + U);
    assert.ok(ds.isDead('https://gh-proxy.com/'));
  });
  await test('成功后死源复活且快源靠前', () => {
    ds._resetHealthForTest();
    ds.recordFailure('https://gh-proxy.com/');
    ds.recordSuccess('https://gh-proxy.com/', 100);
    ds.recordSuccess('https://ghfast.top/', 2000);
    assert.ok(!ds.isDead('https://gh-proxy.com/'));
    const c = ds.candidates(U, P, 'mirror');
    assert.strictEqual(c[0], 'https://gh-proxy.com/' + U);
  });
  await test('prefixOf 识别镜像与直连', () => {
    assert.strictEqual(ds.prefixOf('https://ghfast.top/' + U), 'https://ghfast.top/');
    assert.strictEqual(ds.prefixOf(U), '');
  });
  await test('pagesCandidates 直连+jsdelivr 多域名，mode 生效', () => {
    ds._resetHealthForTest();
    const pu = 'https://guanyafei00.github.io/fetchie-rules/update.json';
    const cdns = ds.JSDELIVR_HOSTS.map(h => 'https://' + h + '/gh/guanyafei00/fetchie-rules@main/update.json');
    assert.ok(cdns.length >= 3, 'jsdelivr 至少 3 个域名');
    assert.deepStrictEqual(ds.pagesCandidates(pu, 'auto'), [pu, ...cdns]);
    assert.deepStrictEqual(ds.pagesCandidates(pu, 'mirror'), [...cdns, pu]);
    assert.deepStrictEqual(ds.pagesCandidates(pu, 'direct'), [pu]);
    assert.deepStrictEqual(ds.pagesCandidates('https://example.com/update.json', 'mirror'), ['https://example.com/update.json']);
  });
  await test('auto 死直连真正降序到镜像之后（仍兜底）', () => {
    ds._resetHealthForTest();
    ds.recordFailure('');
    const c = ds.candidates(U, P, 'auto');
    assert.notStrictEqual(c[0], U);
    assert.strictEqual(c[c.length - 1], U);
  });
  await test('auto 慢直连降序、快直连仍优先（健康参与选源）', () => {
    ds._resetHealthForTest();
    ds.recordSuccess('', 6000);
    ds.recordSuccess('https://gh-proxy.com/', 300);
    assert.strictEqual(ds.candidates(U, P, 'auto')[0], 'https://gh-proxy.com/' + U);
    ds._resetHealthForTest();
    ds.recordSuccess('', 400);
    ds.recordSuccess('https://gh-proxy.com/', 300);
    assert.strictEqual(ds.candidates(U, P, 'auto')[0], U, '直连偏好折扣内仍官方优先');
  });
  await test('pages 死直连/死 CDN 降序', () => {
    ds._resetHealthForTest();
    const pu = 'https://guanyafei00.github.io/fetchie-rules/update.json';
    ds.recordFailure(ds.PAGES_DIRECT);
    ds.recordFailure('https://cdn.jsdelivr.net/');
    const c = ds.pagesCandidates(pu, 'auto');
    assert.ok(c[0].startsWith('https://fastly.jsdelivr.net/'), c[0]);
    assert.deepStrictEqual(new Set(c.slice(-2)), new Set([pu, 'https://cdn.jsdelivr.net/gh/guanyafei00/fetchie-rules@main/update.json']), '死源沉底');
    assert.strictEqual(ds.prefixOf(c[0]), 'https://fastly.jsdelivr.net/');
    assert.strictEqual(ds.prefixOf(pu), ds.PAGES_DIRECT);
  });
  await test('probeMirrors 探活写健康（假 fetch）', async () => {
    ds._resetHealthForTest();
    const fake = async (url) => {
      if (url.startsWith('https://ghfast.top/')) throw new Error('conn refused');
      if (url.startsWith('https://ghproxy.net/')) return { status: 403, body: { cancel: async () => {} } };
      return { status: 206, body: { cancel: async () => {} } };
    };
    const st = await ds.probeMirrors(fake, { timeoutMs: 1000 });
    assert.ok(st.lastProbeAt > 0);
    assert.ok(ds.isDead('https://ghfast.top/'));
    assert.ok(ds.isDead('https://ghproxy.net/'));
    assert.ok(!ds.isDead('https://gh-proxy.com/'));
    const c = ds.candidates(U, undefined, 'mirror');
    assert.ok(c[0].startsWith('https://gh-proxy.com/') || c[0].startsWith('https://gh.idayer.com/'));
    assert.ok(c[c.length - 1] === U);
    assert.ok(st.sources.some(x => x.prefix === 'https://cdn.jsdelivr.net/' && !x.dead), 'jsdelivr 探活进健康表');
    assert.ok(st.sources.some(x => x.prefix === ds.PAGES_DIRECT), 'Pages 直连探活进健康表');
  });
  ds._resetHealthForTest(); ds.setMode('auto');
  console.log('download_source: ' + passed + ' PASS');
})();
