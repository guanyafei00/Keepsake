// R1.4b 凭据文件加密（2026-11-29 P0）：cookies.txt / pixiv-auth.json / gdl-pixiv.json 三件明文落盘整改
// 模式（借鉴 Captae login.rs 的「最小暴露」思路，clean-room 重写）：
//   - 密文为唯一持久态：userData/cookies.enc、pixiv-auth.enc、gdl-pixiv.enc（safeStorage=DPAPI 机器+用户绑定）
//   - 明文只存在于运行时临时区 userData/work/auth/（引擎子进程需要文件路径，这是接口现实）
//   - 启动 migrateAndEnsure：清上次异常退出残留的临时区 → 密文解密写临时；无密文但有明文（老用户）→
//     加密写密文 + 写临时 + 删明文（解密校验通过才删）；safeStorage 不可用 → 诚实降级保持明文 + 警告
//   - 运行中写入口（导入 cookie / 浏览器读取 dump / Pixiv 登录）落临时区后由 main 调 collect() 立即收编加密
//   - 退出 collectAndClean：收编（手工编辑过临时文件的也同步）+ 删临时目录
//   - 下游零改动：main 传给 subs/identify 的 cookiePath 指向临时区，引擎参数路径不变
'use strict';
const fs = require('fs');
const path = require('path');

let _provider = null;
function provider() {
  if (_provider) return _provider;
  try {
    const { safeStorage } = require('electron');
    _provider = {
      isAvailable: () => safeStorage.isEncryptionAvailable(),
      encrypt: (s) => safeStorage.encryptString(s),
      decrypt: (buf) => safeStorage.decryptString(buf),
    };
  } catch (e) {
    _provider = { isAvailable: () => false, encrypt: null, decrypt: null };
  }
  return _provider;
}
// 测试注入 fake provider（secure.js 同款模式）
function configureProvider(p) { _provider = p; }

// 三件凭据：持久密文名 ↔ 临时明文名
const FILES = [
  { enc: 'cookies.enc',     plain: 'cookies.txt' },
  { enc: 'pixiv-auth.enc',  plain: 'pixiv-auth.json' },
  { enc: 'gdl-pixiv.enc',   plain: 'gdl-pixiv.json' },
];

const tempDir = (userData) => path.join(userData, 'work', 'auth');
const tempCookies   = (userData) => path.join(tempDir(userData), 'cookies.txt');
const tempPixivAuth = (userData) => path.join(tempDir(userData), 'pixiv-auth.json');
const tempGdlCfg    = (userData) => path.join(tempDir(userData), 'gdl-pixiv.json');

function _writeEnc(userData, name, text) {
  const p = provider();
  if (!p.isAvailable()) return false;   // 降级：调用方保持明文，不假装加密
  fs.writeFileSync(path.join(userData, name), p.encrypt(text));
  return true;
}
function _readEnc(userData, name) {
  try { return provider().decrypt(fs.readFileSync(path.join(userData, name))); }
  catch (e) { return null; }   // 密文缺失/损坏：返回 null（迁移路径据此走明文分支）
}

// 启动：清残留 → 每件凭据确保「密文 + 临时明文」齐备，明文老数据加密收编后删除
function migrateAndEnsure(userData) {
  const td = tempDir(userData);
  fs.rmSync(td, { recursive: true, force: true });   // 上次异常退出残留的明文清掉
  fs.mkdirSync(td, { recursive: true });
  const p = provider();
  const report = { migrated: [], degraded: false };
  for (const f of FILES) {
    const encPath = path.join(userData, f.enc);
    const plainPath = path.join(userData, f.plain);
    const tempPath = path.join(td, f.plain);
    let text = _readEnc(userData, f.enc);
    if (text === null && fs.existsSync(plainPath)) {
      // 老用户明文迁移：加密 → 解密比对一致 → 删明文
      try {
        const plain = fs.readFileSync(plainPath, 'utf-8');
        if (p.isAvailable() && plain) {
          if (_writeEnc(userData, f.enc, plain) && _readEnc(userData, f.enc) === plain) {
            fs.unlinkSync(plainPath);
            text = plain;
            report.migrated.push(f.plain);
          }
        } else {
          report.degraded = true;   // safeStorage 不可用：不删明文、不假装加密
        }
      } catch (e) { report.degraded = true; }
    }
    if (text !== null) fs.writeFileSync(tempPath, text);   // 临时明文就位（引擎/模块按路径读）
    else if (!fs.existsSync(tempPath) && fs.existsSync(plainPath)) {
      // 降级态：明文复制进临时区保住引擎可用性（原明文保留在根目录）
      try { fs.copyFileSync(plainPath, tempPath); } catch (e) {}
    }
  }
  return report;
}

// 运行中写入口调用：临时区当前内容 → 加密收编（手工编辑也能同步）
function collect(userData) {
  for (const f of FILES) {
    const tempPath = path.join(tempDir(userData), f.plain);
    try {
      if (fs.existsSync(tempPath)) {
        const text = fs.readFileSync(tempPath, 'utf-8');
        const trimmed = text.trim();
        // 空壳文件（如 openDir 预置的 header-only cookies.txt）不收编，避免空凭据覆盖真实密文
        if (f.plain === 'cookies.txt' && trimmed.split('\n').filter(l => l && !l.startsWith('#')).length === 0) continue;
        _writeEnc(userData, f.enc, text);
      } else {
        const encPath = path.join(userData, f.enc);
        if (fs.existsSync(encPath)) fs.unlinkSync(encPath);   // 用户删除了某凭据（如登出）：密文同步清掉
      }
    } catch (e) { console.warn('[credfile] collect fail', f.plain, e.message); }
  }
}

// 退出：收编 + 删临时目录（明文不在磁盘过夜）
function collectAndClean(userData) {
  try { collect(userData); } catch (e) {}
  try { fs.rmSync(tempDir(userData), { recursive: true, force: true }); } catch (e) {}
}

module.exports = { configureProvider, migrateAndEnsure, collect, collectAndClean, tempDir, tempCookies, tempPixivAuth, tempGdlCfg };
