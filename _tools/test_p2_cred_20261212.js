// P2 凭据组阻断测试（2026-12-12 v0.4.4 审查第二批）：
// ① 导入部分 mcpTools 不静默重启用已禁用写工具 ② Pixiv 登出彻底清除、
// 崩溃重启不复活 ③ scrub 覆盖 bridge 密钥与 .bad/.bak.tmp 残留
// ④ 任一收编失败仍清理全部临时明文 ⑤ collect 缺失≠删除
// ⑥ 导入 setter 抛错结构化中止可重试 ⑦ CSV 公式注入转义
'use strict';
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

let pass = 0, fail = 0;
const T = (name, fn) => { try { fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };
const aT = async (name, fn) => { try { await fn(); pass++; console.log('PASS |', name); } catch (e) { fail++; console.log('FAIL |', name, '-', e.message); } };

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-p2cred-'));
const mkUd = n => { const d = path.join(tmp, n); fs.mkdirSync(d, { recursive: true }); return d; };

// fake provider（credfile 与 secure 共用口径）
let available = true;
const fake = {
  isAvailable: () => available,
  encrypt: s => Buffer.from('ENC(' + Buffer.from(s).toString('base64') + ')'),
  decrypt: buf => { const s = buf.toString(); if (!s.startsWith('ENC(')) throw new Error('bad cipher'); return Buffer.from(s.slice(4, -1), 'base64').toString(); },
};
const cred = require('../app/lib/credfile');
cred.configureProvider(fake);
const secure = require('../app/lib/secure');
secure.configureProvider(fake);

(async () => {
  // ---------- ① mcpTools 保守合并 ----------
  const backup = require('../app/lib/backup');
  const bundleWith = mcpTools => ({ app: 'Keepsake', bundleVersion: 2, settings: { mcpTools }, subs: [] });
  await aT('mcpTools：部分导入不冲掉本机 trigger_check:false', async () => {
    let patch;
    const out = await backup.apply(bundleWith({ library_query: true }), {
      currentSettings: { mcpTools: { trigger_check: false, subs_list: false } },
      settingsSetter: p => { patch = p; return { _saveOk: true }; }, subsAdd: () => ({ ok: true }), subsUrls: [],
    });
    assert.ok(out.ok);
    assert.strictEqual(patch.mcpTools.trigger_check, false, '写工具保持禁用');
    assert.strictEqual(patch.mcpTools.subs_list, false, '包未提及保留本机');
    assert.strictEqual(patch.mcpTools.library_query, true);
  });
  await aT('mcpTools：包内显式 true 也不能重启用本机已禁用工具，且显形', async () => {
    let patch;
    const out = await backup.apply(bundleWith({ trigger_check: true }), {
      currentSettings: { mcpTools: { trigger_check: false } },
      settingsSetter: p => { patch = p; return { _saveOk: true }; }, subsAdd: () => ({ ok: true }), subsUrls: [],
    });
    assert.strictEqual(patch.mcpTools.trigger_check, false);
    assert.ok(out.errors.some(e => /trigger_check/.test(e) && /保持禁用/.test(e)), '显形: ' + out.errors);
  });
  await aT('mcpTools：空表不清空本机禁用；新机无本机状态时包内开关原样恢复', async () => {
    let patch;
    await backup.apply(bundleWith({}), {
      currentSettings: { mcpTools: { trigger_check: false } },
      settingsSetter: p => { patch = p; return { _saveOk: true }; }, subsAdd: () => ({ ok: true }), subsUrls: [],
    });
    assert.strictEqual(patch.mcpTools.trigger_check, false, '空表不重启用');
    await backup.apply(bundleWith({ trigger_check: false, library_query: true }), {
      currentSettings: {},
      settingsSetter: p => { patch = p; return { _saveOk: true }; }, subsAdd: () => ({ ok: true }), subsUrls: [],
    });
    assert.deepStrictEqual(patch.mcpTools, { trigger_check: false, library_query: true }, '换机恢复');
  });
  T('mcpTools：确认框披露本机禁用保持禁用', () => {
    const pv = backup.sensitiveImportPreview({ mcpTools: { trigger_check: true } }, { mcpTools: { trigger_check: false } });
    const line = pv.find(x => x.key === 'mcpTools');
    assert.ok(line && /保持禁用/.test(line.to), JSON.stringify(pv));
  });

  // ---------- ⑥ setter 抛错 ----------
  await aT('setter 抛错：结构化中止、订阅未动、可重试且重试成功', async () => {
    let subsTouched = 0;
    const bundle = { app: 'Keepsake', bundleVersion: 2, settings: { notifyDone: false }, subs: [{ url: 'https://example.com/u' }] };
    const bad = await backup.apply(bundle, {
      currentSettings: {}, settingsSetter: () => { throw new Error('disk boom'); },
      subsAdd: () => { subsTouched++; return { ok: true }; }, subsUrls: [],
    });
    assert.strictEqual(bad.ok, false);
    assert.strictEqual(bad.retryable, true);
    assert.strictEqual(subsTouched, 0, '设置失败不半导入订阅');
    const good = await backup.apply(bundle, {
      currentSettings: {}, settingsSetter: () => ({ _saveOk: true }),
      subsAdd: () => { subsTouched++; return { ok: true }; }, subsUrls: [],
    });
    assert.ok(good.ok && good.subsAdded === 1, '重试同一包成功');
  });

  // ---------- ② Pixiv 登出不复活 ----------
  const pixivauth = require('../app/lib/pixivauth');
  T('Pixiv 登出：两件凭据密文+明文全清，重启 migrate 不复活 token', () => {
    const ud = mkUd('pixiv');
    pixivauth.saveAuth(ud, { refresh_token: 'RT-SECRET', user: { id: 1, name: 'n', account: 'a' } });
    cred.collect(ud);
    assert.ok(fs.existsSync(path.join(ud, 'pixiv-auth.enc')) && fs.existsSync(path.join(ud, 'gdl-pixiv.enc')), '前置：两件密文在');
    const r = pixivauth.pixivLogout(ud);
    assert.strictEqual(r.ok, true, r.reason);
    for (const f of ['pixiv-auth.enc', 'gdl-pixiv.enc', 'pixiv-auth.json', 'gdl-pixiv.json'])
      assert.ok(!fs.existsSync(path.join(ud, f)), '根目录无残留 ' + f);
    cred.migrateAndEnsure(ud);   // 模拟崩溃后重启
    assert.ok(!fs.existsSync(cred.tempPixivAuth(ud)) && !fs.existsSync(cred.tempGdlCfg(ud)), '重启不复活');
    assert.strictEqual(pixivauth.pixivState(ud).authorized, false);
  });

  // ---------- ⑤ collect 缺失≠删除 ----------
  T('collect：删一件临时明文不连带删其他凭据密文', () => {
    const ud = mkUd('collect');
    fs.writeFileSync(path.join(ud, 'cookies.txt'), '# Netscape\n.x.com\tTRUE\t/\tTRUE\t0\tSESS\tabc\n');
    fs.writeFileSync(path.join(ud, 'pixiv-auth.json'), JSON.stringify({ refresh_token: 'rt' }));
    cred.migrateAndEnsure(ud);
    fs.unlinkSync(cred.tempCookies(ud));   // 模拟杀软/清理误删临时文件
    const r = cred.collect(ud);
    assert.ok(fs.existsSync(path.join(ud, 'cookies.enc')), 'cookies 密文保留');
    assert.ok(fs.existsSync(path.join(ud, 'pixiv-auth.enc')), 'pixiv 密文保留');
    assert.ok(r.warnings.some(w => w.file === 'cookies.txt'), '缺失显形');
  });

  // ---------- ④ 收编失败仍清临时明文 ----------
  T('collectAndClean：加密不可用收编失败，临时明文仍全清+错误显形', () => {
    const ud = mkUd('cleanfail');
    fs.writeFileSync(path.join(ud, 'cookies.txt'), '# Netscape\n.x.com\tTRUE\t/\tTRUE\t0\tSESS\tabc\n');
    fs.writeFileSync(path.join(ud, 'pixiv-auth.json'), JSON.stringify({ refresh_token: 'rt' }));
    cred.migrateAndEnsure(ud);
    available = false;
    try {
      const r = cred.collectAndClean(ud);
      assert.ok(r.errors.length >= 1, '失败显形: ' + JSON.stringify(r));
      assert.ok(!fs.existsSync(cred.tempDir(ud)), '临时明文不过夜');
    } finally { available = true; }
  });

  // ---------- ③ scrub 全覆盖 ----------
  const settings = require('../app/lib/settings');
  T('scrub：bridge 密钥/配对码与 .bak/.bak.tmp/.bad 残留全覆盖', () => {
    const ud = mkUd('scrub');
    const f = path.join(ud, 'settings.json');
    const dirty = {
      outDir: ud, proxy: 'http://alice:pw-secret@127.0.0.1:7890', aiKey: 'ai-plain',
      notifyRemote: { enable: true, channel: 'webhook', token: 'nt-plain', webhookUrl: 'https://hooks.example.com/hook-secret', events: {} },
      bridgeDeviceKey: 'bridge-key-plain',
      bridgeDevices: [{ id: 'd1', origin: 'https://x', keyEnc: 'device-key-plain', createdAt: 1, lastSeenAt: 0 }],
      bridgePairToken: { value: 'pair-plain', at: 123 },
    };
    fs.writeFileSync(f, JSON.stringify(dirty));
    fs.writeFileSync(f + '.bak', JSON.stringify(dirty));
    fs.writeFileSync(f + '.bak.tmp', JSON.stringify(dirty));
    fs.writeFileSync(f + '.bad-1700000000000', JSON.stringify(dirty));
    fs.writeFileSync(f + '.tmp', '{"proxy":"http://alice:pw-secret@');   // 半截残留
    settings.configure({ file: f, defaultOutDir: ud });
    const secrets = ['pw-secret', 'ai-plain', 'nt-plain', 'hook-secret', 'bridge-key-plain', 'device-key-plain', 'pair-plain'];
    for (const suffix of ['', '.bak', '.bak.tmp', '.bad-1700000000000']) {
      if (!fs.existsSync(f + suffix)) continue;   // .bak.tmp 可能已被原子写消费（无残留同样合格）
      const text = fs.readFileSync(f + suffix, 'utf8');
      for (const s of secrets) assert.ok(!text.includes(s), (suffix || '主文件') + ' 含明文 ' + s);
    }
    assert.ok(!fs.existsSync(f + '.tmp'), '半截 .tmp 残留已删');
    const disk = JSON.parse(fs.readFileSync(f, 'utf8'));
    assert.ok(disk.bridgeDeviceKey.startsWith('enc:v1:'), 'bridgeDeviceKey 密文落盘');
    assert.ok(disk.bridgeDevices[0].keyEnc.startsWith('enc:v1:'), 'keyEnc 密文落盘');
    assert.ok(disk.bridgePairToken.hash && !disk.bridgePairToken.value, '配对码只存哈希');
    // 内存态仍可用（proxy 明文、bridge 字段未被 scrub 破坏语义）
    assert.strictEqual(settings.get().proxy, dirty.proxy);
    // 直接验 scrubBak 对 .bak.tmp/.bad 残留的覆盖（configure 时 .bak.tmp 可能已被原子写消费）
    fs.writeFileSync(f + '.bak.tmp', JSON.stringify(dirty));
    fs.writeFileSync(f + '.bad-1700000000001', JSON.stringify(dirty));
    const rep = settings.scrubBak();
    for (const suffix of ['.bak.tmp', '.bad-1700000000001']) {
      const text = fs.readFileSync(f + suffix, 'utf8');
      for (const s of secrets) assert.ok(!text.includes(s), suffix + ' scrub 后含明文 ' + s);
    }
    assert.ok(rep.scrubbed.includes('settings.json.bak.tmp'), 'scrub 报告显形');
  });

  // ---------- ⑦ CSV 公式注入 ----------
  const csv = require('../app/lib/csv');
  T('CSV：公式前缀转义，普通文本与引号转义不变', () => {
    for (const evil of ['=HYPERLINK("http://evil")', '+2+2', '-2+2', '@SUM(1+1)', '  =cmd', '\t=cmd', '|calc', '%calc'])
      assert.ok(csv.escapeCsvCell(evil).startsWith("'") || csv.escapeCsvCell(evil).startsWith('"\''),
        '应转义: ' + JSON.stringify(evil) + ' → ' + csv.escapeCsvCell(evil));
    assert.strictEqual(csv.escapeCsvCell('普通标题'), '普通标题');
    assert.strictEqual(csv.escapeCsvCell('a"b'), '"a""b"');
    assert.strictEqual(csv.escapeCsvCell('https://example.com/x'), 'https://example.com/x');
    const out = csv.serializeCsv(['订阅名'], [['=evil'], ['正常']]);
    assert.ok(out.includes("'=evil") && out.includes('正常'));
  });

  fs.rmSync(tmp, { recursive: true, force: true });
  console.log(fail ? `\n${fail} FAIL` : `\nall ${pass} PASS`);
  process.exit(fail ? 1 : 0);
})();
