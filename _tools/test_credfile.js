// 单测：credfile 凭据文件加密（R1.4b，fake provider 注入，纯 Node 无 electron）
// 运行：node _tools/test_credfile.js
const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const cred = require('../app/lib/credfile.js');

// fake provider：可开关的 base64 "加密"（模拟 safeStorage 不可用降级）
let available = true;
cred.configureProvider({
  isAvailable: () => available,
  encrypt: s => Buffer.from('ENC(' + Buffer.from(s).toString('base64') + ')'),
  decrypt: buf => { const s = buf.toString(); if (!s.startsWith('ENC(')) throw new Error('bad cipher'); return Buffer.from(s.slice(4, -1), 'base64').toString(); },
});

const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'credfile-test-'));
const ud = path.join(tmp, 'ud');
fs.mkdirSync(ud, { recursive: true });

// 1) 老用户明文迁移：明文三件 → 加密 .enc + 临时明文 + 删根目录明文
fs.writeFileSync(path.join(ud, 'cookies.txt'), '# Netscape\n.x.com\tTRUE\t/\tTRUE\t0\t\tSESS\tabc');
fs.writeFileSync(path.join(ud, 'pixiv-auth.json'), JSON.stringify({ refresh_token: 'rtk' }));
const r1 = cred.migrateAndEnsure(ud);
assert.deepStrictEqual(r1.migrated.sort(), ['cookies.txt', 'pixiv-auth.json'], 'S1 迁移清单');
assert.ok(!fs.existsSync(path.join(ud, 'cookies.txt')), 'S1 根目录明文已删');
assert.ok(fs.existsSync(path.join(ud, 'cookies.enc')), 'S1 密文落盘');
assert.ok(fs.existsSync(cred.tempCookies(ud)), 'S1 临时明文就位');
assert.strictEqual(fs.readFileSync(cred.tempCookies(ud), 'utf-8').includes('SESS\tabc'), true, 'S1 临时内容一致');

// 2) 重启幂等：有密文无明文 → 直接解密写临时
const r2 = cred.migrateAndEnsure(ud);
assert.deepStrictEqual(r2.migrated, [], 'S2 无需再迁移');
assert.ok(fs.existsSync(cred.tempCookies(ud)), 'S2 临时文件重建');

// 3) collect 收编：改临时文件 → collect → 密文同步更新
fs.appendFileSync(cred.tempCookies(ud), '.bili.com\tTRUE\t/\tTRUE\t0\t\tSESS2\td');
cred.collect(ud);
const enc = fs.readFileSync(path.join(ud, 'cookies.enc'), 'utf-8');
assert.ok(enc.startsWith('ENC('), 'S3 密文前缀');
assert.ok(cred.migrateAndEnsure(ud) !== null, 'S3 sanity');

// 4) collectAndClean：退出收编 + 临时目录删除（明文不过夜）
cred.collectAndClean(ud);
assert.ok(!fs.existsSync(cred.tempDir(ud)), 'S4 临时目录已删');
assert.ok(fs.existsSync(path.join(ud, 'cookies.enc')), 'S4 密文仍在');
// 收编内容验证：重建后临时文件含 bili 行
cred.migrateAndEnsure(ud);
assert.ok(fs.readFileSync(cred.tempCookies(ud), 'utf-8').includes('bili.com'), 'S4 收编内容回读一致');

// 5) P2 缺失≠删除：临时文件被删 → collect 保守保留密文+显形；
// 真删除走 deleteCredential（用户主动）才清密文
fs.unlinkSync(cred.tempPixivAuth(ud));
const r5 = cred.collect(ud);
assert.ok(fs.existsSync(path.join(ud, 'pixiv-auth.enc')), 'S5 临时缺失不误删密文');
assert.ok(r5.warnings.some(w => w.file === 'pixiv-auth.json'), 'S5 缺失显形');
assert.strictEqual(cred.deleteCredential(ud, 'pixiv-auth.json').ok, true, 'S5 主动删除成功');
assert.ok(!fs.existsSync(path.join(ud, 'pixiv-auth.enc')), 'S5 主动删除清密文');

// 6) safeStorage 不可用降级：不删明文、不假装加密
available = false;
const ud2 = path.join(tmp, 'ud2');
fs.mkdirSync(ud2, { recursive: true });
fs.writeFileSync(path.join(ud2, 'cookies.txt'), '# Netscape\n.x.com\tTRUE\t/\tTRUE\t0\t\tSESS\tabc');
const r6 = cred.migrateAndEnsure(ud2);
assert.strictEqual(r6.degraded, true, 'S6 降级标记');
assert.ok(fs.existsSync(path.join(ud2, 'cookies.txt')), 'S6 明文保留');
assert.ok(fs.existsSync(cred.tempCookies(ud2)), 'S6 临时明文仍就位（引擎可用）');

// 7) 异常退出残留清理：启动时临时区被清空重建
fs.writeFileSync(path.join(cred.tempDir(ud), 'leftover.txt'), 'stale');
cred.migrateAndEnsure(ud);
assert.ok(!fs.existsSync(path.join(cred.tempDir(ud), 'leftover.txt')), 'S7 残留清理');

fs.rmSync(tmp, { recursive: true, force: true });
console.log('credfile 单测 7/7 PASS');
