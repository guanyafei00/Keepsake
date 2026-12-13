// P2 持久化组阻断测试（2026-12-12 夜审计三条）：
// ① 损坏隔离保护落盘 sidecar，重启仍保护并显形、不静默重置数据集
//    （stale-bak 恢复 / corrupt 无备份接受重置 / IO 错误主文件在不许重置）
// ② AI 请求超时覆盖响应体：半挂 body（不响应 abort）也按时拒绝，不堵串行链
// ③ CBZ 完整性做 zip 结构校验：截断/空壳/无图册子判残缺可重试，完整册子幂等跳过
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

let pass = 0, fail = 0;
const T = (name, fn) => { try { fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const aT = async (name, fn) => { try { await fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-p2persist-'));
// 模拟重启：清模块缓存重 require（内存注册表归零，只剩落盘状态）
const freshJsonfile = () => {
  delete require.cache[require.resolve('../app/lib/jsonfile')];
  return require('../app/lib/jsonfile');
};

(async () => {
  // ---------- ① 隔离保护跨重启 ----------
  T('① stale-bak：sidecar 落盘，重启仍只读保护+显形，处置恢复备份后重启干净', () => {
    let jf = freshJsonfile();
    const f = path.join(tmp, 'stale.json');
    fs.writeFileSync(f + '.bak', JSON.stringify({ old: true }));
    const old = new Date(Date.now() - 3600e3);
    fs.utimesSync(f + '.bak', old, old);
    fs.writeFileSync(f, 'corrupt{');
    const r = jf.readJsonEx(f, { fresh: true });
    assert.strictEqual(r.staleBak, true);
    assert.ok(fs.existsSync(jf.degradedMarkerPath(f)), '隔离状态须落盘 sidecar');
    // 重启：主文件已隔离缺失，旧实现 ENOENT 静默 fallback+可保存重置
    jf = freshJsonfile();
    const r2 = jf.readJsonEx(f, { fresh: true });
    assert.ok(r2.error && r2.degradedPersisted, '重启须显形 error 而非静默空值: ' + JSON.stringify(r2));
    assert.ok(jf.isDegraded(f), '重启后仍只读保护');
    assert.ok(jf.degradedFiles().some(x => x.file === path.resolve(f)), 'degraded 注册表显形（设置页横幅数据源）');
    assert.ok(jf.recoveryEvents().some(e => e.kind === 'stale-bak' && e.file === path.resolve(f)), '恢复事件跨重启重新登记显形');
    assert.strictEqual(jf.writeJson(f, { fresh: true }).ok, false, '未处置前保存被拒，不静默重置');
    assert.ok(!fs.existsSync(f), '主文件未被空值重建');
    const rec = jf.recoverDegraded(f);
    assert.strictEqual(rec.ok, true, JSON.stringify(rec));
    assert.strictEqual(rec.action, 'restored-bak');
    // 恢复后重启：读到备份数据，sidecar 清除，保存放行
    jf = freshJsonfile();
    const r3 = jf.readJsonEx(f, { fresh: true });
    assert.deepStrictEqual(r3.value, { old: true });
    assert.strictEqual(r3.error, null);
    assert.ok(!fs.existsSync(jf.degradedMarkerPath(f)), '干净读后 sidecar 清除');
    assert.strictEqual(jf.writeJson(f, { old: true, n: 2 }).ok, true, '恢复后保存放行');
  });

  T('① corrupt 无备份：进只读保护，重启不静默，处置接受重置后才放行且 .bad 保留', () => {
    let jf = freshJsonfile();
    const f = path.join(tmp, 'corrupt.json');
    fs.writeFileSync(f, 'not json at all');
    const r = jf.readJsonEx(f, [], Array.isArray);
    assert.deepStrictEqual(r.value, []);
    assert.ok(r.quarantined && fs.existsSync(r.quarantined), '损坏现场隔离保留');
    assert.ok(jf.isDegraded(f), '无备份回退空值也须只读保护（会话内保存不重置）');
    assert.strictEqual(jf.writeJson(f, []).ok, false);
    jf = freshJsonfile();   // 重启
    const r2 = jf.readJsonEx(f, [], Array.isArray);
    assert.ok(r2.error && r2.degradedPersisted, '重启显形不静默');
    assert.strictEqual(jf.writeJson(f, []).ok, false, '重启后未处置仍拒保存');
    const rec = jf.recoverDegraded(f);
    assert.strictEqual(rec.ok, true, JSON.stringify(rec));
    assert.strictEqual(rec.action, 'accept-reset', '无备份+主文件已隔离→处置确认接受重置');
    jf = freshJsonfile();   // 重启生效
    const r3 = jf.readJsonEx(f, [], Array.isArray);
    assert.strictEqual(r3.error, null, '接受重置后按新数据集启动');
    assert.strictEqual(jf.writeJson(f, [{ id: 1 }]).ok, true);
    assert.ok(fs.existsSync(r.quarantined), '.bad 现场重置后仍保留供人工找回');
  });

  T('① IO 错误主文件仍在：重启保护保持，处置不许接受重置，写前查 sidecar', () => {
    let jf = freshJsonfile();
    const dirAsFile = path.join(tmp, 'io-dir');
    fs.mkdirSync(dirAsFile);
    const r = jf.readJsonEx(dirAsFile, {});
    assert.ok(r.error && jf.isDegraded(dirAsFile));
    assert.ok(fs.existsSync(jf.degradedMarkerPath(dirAsFile)), 'IO 错误同样落 sidecar');
    jf = freshJsonfile();   // 重启后未读先写：atomicWrite 查 sidecar 拦截
    assert.throws(() => jf.atomicWrite(dirAsFile, '{}'), /只读保护/, '重启后写路径先查落盘保护');
    const rec = jf.recoverDegraded(dirAsFile);
    assert.strictEqual(rec.ok, false, '主文件仍在但不可读，绝不接受重置丢数据');
    assert.ok(/只读保护保持/.test(rec.reason));
  });

  T('① 常态文件不产生 sidecar，首次启动 ENOENT 仍静默', () => {
    const jf = freshJsonfile();
    const f = path.join(tmp, 'normal.json');
    const r = jf.readJsonEx(f, { a: 1 });
    assert.strictEqual(r.error, null);
    assert.strictEqual(jf.writeJson(f, { a: 2 }).ok, true);
    assert.ok(!fs.existsSync(jf.degradedMarkerPath(f)), '常态无 sidecar 残留');
    assert.deepStrictEqual(jf.readJsonEx(f, {}).value, { a: 2 });
  });

  // ---------- ② AI 超时覆盖响应体 ----------
  const ai = require('../app/lib/ai');
  ai.configure({ url: 'https://ai.example/v1', key: 'k', model: 'm' });
  const never = () => new Promise(() => {});   // 半挂 body：永不 settle 且不响应 abort
  await aT('② run：响应头已到但 json body 半挂，deadline 内拒绝不堵链', async () => {
    const halfHang = async () => ({ ok: true, status: 200, text: never, json: never });
    const t0 = Date.now();
    await assert.rejects(ai.run('summary', 't', { timeoutMs: 60, fetchImpl: halfHang }), /请求超时/);
    assert.ok(Date.now() - t0 < 2000, '须按 deadline 拒绝而非无限悬挂');
  });
  await aT('② run：错误响应 text body 半挂同样超时显形', async () => {
    const halfHang = async () => ({ ok: false, status: 500, text: never, json: never });
    await assert.rejects(ai.run('summary', 't', { timeoutMs: 60, fetchImpl: halfHang }), /请求超时/);
  });
  await aT('② fetchModels：json body 半挂超时拒绝（不吞成结构错误无限等）', async () => {
    const halfHang = async () => ({ ok: true, status: 200, text: never, json: never });
    const t0 = Date.now();
    await assert.rejects(ai.fetchModels('https://ai.example/v1', 'k', { timeoutMs: 60, fetchImpl: halfHang }), /请求超时|拉取失败/);
    assert.ok(Date.now() - t0 < 3000, '两候选各一 deadline，仍有界');
  });
  await aT('② 正常响应不受影响；慢但未超 deadline 的 body 正常返回', async () => {
    const okFetch = async () => ({
      ok: true, status: 200,
      text: async () => '',
      json: () => new Promise(res => setTimeout(() => res({ choices: [{ message: { content: '摘要结果' } }] }), 30)),
    });
    assert.strictEqual(await ai.run('summary', 't', { timeoutMs: 2000, fetchImpl: okFetch }), '摘要结果');
    const modelsFetch = async () => ({ ok: true, status: 200, json: async () => ({ data: [{ id: 'm1' }] }), text: async () => '' });
    assert.deepStrictEqual(await ai.fetchModels('https://ai.example/v1', 'k', { timeoutMs: 2000, fetchImpl: modelsFetch }), ['m1']);
  });

  // ---------- ③ CBZ zip 结构校验 ----------
  const cbz = require('../app/lib/cbz');
  const crcTable = Array.from({ length: 256 }, (_, n) => { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; return c >>> 0; });
  const crc32 = buf => { let c = 0xffffffff; for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; };
  const buildZip = entries => {
    const locals = [], centrals = [];
    let offset = 0;
    for (const [name, data, method] of entries) {
      const nameBuf = Buffer.from(name);
      const stored = method === 8 ? zlib.deflateRawSync(data) : data;
      const crc = crc32(data);
      const lh = Buffer.alloc(30);
      lh.writeUInt32LE(0x04034b50, 0); lh.writeUInt16LE(20, 4); lh.writeUInt16LE(method || 0, 8);
      lh.writeUInt32LE(crc, 14); lh.writeUInt32LE(stored.length, 18); lh.writeUInt32LE(data.length, 22);
      lh.writeUInt16LE(nameBuf.length, 26);
      locals.push(lh, nameBuf, stored);
      const ch = Buffer.alloc(46);
      ch.writeUInt32LE(0x02014b50, 0); ch.writeUInt16LE(20, 4); ch.writeUInt16LE(20, 6);
      ch.writeUInt16LE(method || 0, 10);
      ch.writeUInt32LE(crc, 16); ch.writeUInt32LE(stored.length, 20); ch.writeUInt32LE(data.length, 24);
      ch.writeUInt16LE(nameBuf.length, 28); ch.writeUInt32LE(offset, 42);
      centrals.push(ch, nameBuf);
      offset += 30 + nameBuf.length + stored.length;
    }
    const cd = Buffer.concat(centrals);
    const eocd = Buffer.alloc(22);
    eocd.writeUInt32LE(0x06054b50, 0);
    eocd.writeUInt16LE(entries.length, 8); eocd.writeUInt16LE(entries.length, 10);
    eocd.writeUInt32LE(cd.length, 12); eocd.writeUInt32LE(offset, 16);
    return Buffer.concat([...locals, cd, eocd]);
  };
  const goodZip = buildZip([
    ['./01.jpg', Buffer.from('jpeg-bytes-'.repeat(50)), 8],
    ['./02.png', Buffer.from('png-bytes-'.repeat(50)), 0],
    ['ComicInfo.xml', Buffer.from('<ComicInfo/>'), 8],
  ]);
  const writeTmp = (name, bytes) => { const p = path.join(tmp, name); fs.writeFileSync(p, bytes); return p; };

  T('③ 完整册子（stored+deflate）判有效；截断/魔数垃圾/空壳/无图全判残缺', () => {
    assert.strictEqual(cbz.isValidCbzFile(writeTmp('good.cbz', goodZip)), true, '完整 zip 有效');
    assert.strictEqual(cbz.isValidCbzFile(writeTmp('trunc-half.cbz', goodZip.subarray(0, goodZip.length >> 1))), false, '截断一半（无 EOCD）残缺');
    assert.strictEqual(cbz.isValidCbzFile(writeTmp('trunc-eocd.cbz', goodZip.subarray(0, goodZip.length - 10))), false, 'EOCD 被截残缺');
    assert.strictEqual(cbz.isValidCbzFile(writeTmp('magic-garbage.cbz',
      Buffer.concat([Buffer.from([0x50, 0x4b, 3, 4]), Buffer.alloc(500, 7)]))), false, '只有 PK 魔数的垃圾不再冒充成功');
    assert.strictEqual(cbz.isValidCbzFile(writeTmp('empty.cbz', buildZip([]))), false, '空 zip 不算成册');
    assert.strictEqual(cbz.isValidCbzFile(writeTmp('noimg.cbz',
      buildZip([['ComicInfo.xml', Buffer.from('<ComicInfo/>'), 0]]))), false, '只有 ComicInfo 的空壳不算成册');
    // 中央目录声称的压缩大小越过文件尾（数据被截但目录完整拼回的伪造截断）
    const lying = Buffer.from(goodZip);
    const cdPos = lying.indexOf(Buffer.from([0x50, 0x4b, 1, 2]));
    lying.writeUInt32LE(lying.length * 2, cdPos + 20);
    assert.strictEqual(cbz.isValidCbzFile(writeTmp('lying-size.cbz', lying)), false, '条目数据区间越界残缺');
    // 尾随垃圾：EOCD 注释长度与 EOF 不合
    assert.strictEqual(cbz.isValidCbzFile(writeTmp('trailing.cbz',
      Buffer.concat([goodZip, Buffer.from('junk')]))), false, '尾随垃圾结构不一致残缺');
  });

  await aT('③ 截断册子重打包可重试、完整册子幂等跳过、残缺产物不落位', async () => {
    const dir = path.join(tmp, 'album');
    fs.mkdirSync(dir, { recursive: true });
    for (let i = 1; i <= 3; i++) fs.writeFileSync(path.join(dir, i + '.jpg'), 'img' + i);
    fs.writeFileSync(cbz.cbzOutPath(dir), goodZip.subarray(0, goodZip.length >> 1));   // 存量截断册子
    const r = await cbz.makeCbzFromDir(dir, {}, { tarFn: async ctx => fs.writeFileSync(ctx.tmpOut, goodZip) });
    assert.strictEqual(r.skipped, false, '截断册子必须重打包不当成功跳过');
    assert.ok(cbz.isValidCbzFile(r.cbz), '重打包后完整');
    const again = await cbz.makeCbzFromDir(dir, {}, { tarFn: async () => { throw new Error('不应调用'); } });
    assert.strictEqual(again.skipped, true, '完整册子幂等跳过');
    const dir2 = path.join(tmp, 'album2');
    fs.mkdirSync(dir2, { recursive: true });
    fs.writeFileSync(path.join(dir2, '1.jpg'), 'x');
    await assert.rejects(
      () => cbz.makeCbzFromDir(dir2, {}, { tarFn: async ctx => fs.writeFileSync(ctx.tmpOut, goodZip.subarray(0, 60)) }),
      /不完整/, '打包产物截断须判失败');
    assert.ok(!fs.existsSync(cbz.cbzOutPath(dir2)), '残缺产物不落位，下次可重试');
    assert.ok(!fs.readdirSync(tmp).some(f => f.includes('.tmp-')), 'tmp 残件清理');
  });

  console.log(`----\np2-persist-night: ${pass} PASS / ${fail} FAIL`);
  process.exit(fail ? 1 : 0);
})().catch(e => { console.error('FAIL | 未捕获', e); process.exit(1); });
