// 应用设置：userData/settings.json（当前仅 outDir，后续可扩展）
// 密钥字段（proxy 含凭据 URL / notifyRemote.webhookUrl / notifyRemote.token）：
// 内存态明文（使用处零改动），落盘态 secure.encryptSecret 密文（enc:v1:，同 aiKey 模式）；
// 旧明文启动时一次性迁移加密并 scrub .bak 明文残留。aiKey 沿用旧语义（内存即密文）。
const fs = require('fs');
const crypto = require('crypto');
const path = require('path');
const { atomicWrite, readJson, stripBom, degradedFiles, recoveryEvents } = require('./jsonfile');
const secure = require('./secure');
const asrEngines = require('./asr_engines');   // V09-06：转写引擎白名单与模型清单以注册表为准（新增引擎自动可落盘）

// V09-06：引擎级模型选择（engineId -> modelId）归一化。
// 只保留注册表里存在、且该引擎真的声明了的模型 id；未知引擎/未知模型一律丢弃
// （坏值宁可回落推荐模型，也不落一个转写时找不到模型的死选择）。
function normAsrEngineModels(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [engId, modelId] of Object.entries(raw)) {
    const eng = asrEngines.engineById(String(engId || ''));
    if (!eng || eng.kind === 'bundled') continue;
    const id = String(modelId || '').trim();
    if (id && (eng.models || []).some(m => m.id === id)) out[eng.id] = id;
  }
  return out;
}

function isHttpsOrLocalhost(u) {
  if (!u) return false;
  try { const x = new URL(String(u)); return x.protocol === 'https:' || (x.protocol === 'http:' && ['localhost', '127.0.0.1', '::1'].includes(x.hostname)); } catch (e) { return false; }
}
let FILE = null;
let data = {};
let _secretErrors = [];        // 解密失败显形（字段名+原因，不含密钥本体）
let _preservedCipher = {};     // 解不开的密文原样保留回写，防保存时被空值覆盖砖掉；用户填新值才替换

function secretErrors() { return [..._secretErrors]; }

// 落盘值 → 内存明文；明文原样（待迁移）；密文解不开 → 内存空 + 保留密文 + 显形，不砖
function decryptField(label, stored) {
  if (!stored || typeof stored !== 'string') return stored || '';
  if (!secure.isEncrypted(stored)) return stored;
  let plain = '';
  try { plain = secure.decryptSecret(stored); } catch (e) { plain = ''; }
  if (!plain) {
    _preservedCipher[label] = stored;
    _secretErrors.push({ field: label, reason: '密钥解密失败（可能来自其他机器/用户），已保留密文未覆盖——请到设置页重新填写' });
    console.warn('[settings] ' + label + ' 解密失败，保留密文待重填');
    return '';
  }
  return plain;
}
function encryptField(label, plain) {
  if (!plain || typeof plain !== 'string') return _preservedCipher[label] || plain || '';
  return secure.encryptSecret(plain);   // 已是密文时幂等；safeStorage 不可用诚实回落明文（secure 内警告）
}
// 内存 data → 落盘副本（密钥字段加密，其余原样）
function diskCopy() {
  const out = JSON.parse(JSON.stringify(data));
  if (out.proxy) out.proxy = encryptField('proxy', out.proxy);
  else if (_preservedCipher.proxy) out.proxy = _preservedCipher.proxy;
  if (out.notifyRemote && typeof out.notifyRemote === 'object') {
    out.notifyRemote.token = encryptField('notifyRemote.token', out.notifyRemote.token);
    out.notifyRemote.webhookUrl = encryptField('notifyRemote.webhookUrl', out.notifyRemote.webhookUrl);
    // V07-05：SMTP 邮件密码同 token 口径加密落盘
    if (out.notifyRemote.mail && typeof out.notifyRemote.mail === 'object') {
      out.notifyRemote.mail.pass = encryptField('notifyRemote.mail.pass', out.notifyRemote.mail.pass);
    }
  }
  // V07.1 知识库对接凭据（IMA apiKey / Notion token）同口径加密落盘
  if (out.kbSync && typeof out.kbSync === 'object') {
    if (out.kbSync.ima) out.kbSync.ima.apiKey = encryptField('kbSync.ima.apiKey', out.kbSync.ima.apiKey);
    if (out.kbSync.notion) out.kbSync.notion.token = encryptField('kbSync.notion.token', out.kbSync.notion.token);
  }
  // V09-03 同步目标凭据（WebDAV Basic 密码）同口径加密落盘
  if (out.sync && typeof out.sync === 'object' && out.sync.password) {
    out.sync.password = encryptField('sync.password', out.sync.password);
  }
  scrubSecretsInPlace(out, { stripIfUnavailable: false });   // P2 bridge 密钥只以密文/哈希落盘；加密不可用时与 proxy 同口径诚实明文降级，绝不剥空主文件密钥
  return out;
}
function saveDisk() { atomicWrite(FILE, JSON.stringify(diskCopy(), null, 2)); }
// P2 明文 scrub 全覆盖：全部密钥字段（proxy/aiKey/notifyRemote/bridge
// 设备密钥 bridgeDeviceKey+bridgeDevices[].keyEnc/配对码 bridgePairToken
// 明文 value）× 全部残留文件（.bak/.bak.tmp/.tmp/.tmp2/.scrub-tmp 与
// 隔离的 .bad-<ts>）。旧实现只 scrub .bak 的四个字段，bridge 明文与
// .bad/.bak.tmp 残留长期躺在 userData。字段就地加密改写（配对码转
// 哈希，与 bridge.migrateLegacy 同口径）；加密不可用则剥除，不留明文。
function scrubSecretsInPlace(obj, { stripIfUnavailable = true } = {}) {
  let dirty = false;
  const scrub = (o, key) => {
    const v = o && o[key];
    if (v && typeof v === 'string' && !secure.isEncrypted(v)) {
      const enc = secure.encryptSecret(v);
      if (enc === v && !stripIfUnavailable) return;   // 主文件：加密不可用保留明文降级，不砖密钥
      o[key] = enc === v ? '' : enc;   // 残留文件：加密不可用剥除明文，不留残留
      dirty = true;
    }
  };
  if (!obj || typeof obj !== 'object') return false;
  scrub(obj, 'proxy'); scrub(obj, 'aiKey'); scrub(obj, 'bridgeDeviceKey');
  if (obj.notifyRemote && typeof obj.notifyRemote === 'object') {
    scrub(obj.notifyRemote, 'token'); scrub(obj.notifyRemote, 'webhookUrl');
    if (obj.notifyRemote.mail && typeof obj.notifyRemote.mail === 'object') scrub(obj.notifyRemote.mail, 'pass');   // V07-05 SMTP 密码同口径
  }
  // V07.1 知识库对接凭据（IMA apiKey / Notion token）
  if (obj.kbSync && typeof obj.kbSync === 'object') {
    if (obj.kbSync.ima && typeof obj.kbSync.ima === 'object') scrub(obj.kbSync.ima, 'apiKey');
    if (obj.kbSync.notion && typeof obj.kbSync.notion === 'object') scrub(obj.kbSync.notion, 'token');
  }
  // V09-03 同步目标凭据（WebDAV Basic 密码）
  if (obj.sync && typeof obj.sync === 'object') scrub(obj.sync, 'password');
  if (Array.isArray(obj.bridgeDevices)) for (const d of obj.bridgeDevices) if (d && typeof d === 'object') scrub(d, 'keyEnc');
  const tok = obj.bridgePairToken;
  if (tok && typeof tok === 'object' && tok.value) {
    obj.bridgePairToken = { hash: crypto.createHash('sha256').update(String(tok.value)).digest('hex'), at: tok.at || Date.now() };
    dirty = true;
  }
  return dirty;
}
function hasPlainSecret(obj) {
  if (!obj || typeof obj !== 'object') return false;
  const plain = v => !!(v && typeof v === 'string' && !secure.isEncrypted(v));
  if (plain(obj.proxy) || plain(obj.aiKey) || plain(obj.bridgeDeviceKey)) return true;
  const nr = obj.notifyRemote || {};
  if (plain(nr.token) || plain(nr.webhookUrl)) return true;
  if (nr.mail && typeof nr.mail === 'object' && plain(nr.mail.pass)) return true;   // V07-05
  const ks = obj.kbSync || {};
  if (ks.ima && plain(ks.ima.apiKey)) return true;   // V07.1
  if (ks.notion && plain(ks.notion.token)) return true;
  const sy = obj.sync || {};
  if (plain(sy.password)) return true;   // V09-03 WebDAV Basic 密码
  if (Array.isArray(obj.bridgeDevices) && obj.bridgeDevices.some(d => d && plain(d.keyEnc))) return true;
  if (obj.bridgePairToken && obj.bridgePairToken.value) return true;
  return false;
}
// 单个残留文件 scrub：可解析→字段加密改写；瞬时 tmp 残留不可解析→删除
// （半截文件可能含明文片段且无恢复价值）；.bad 隔离文件不可解析→保留
// 待人工恢复并计入 unparsed 显形，不静默删用户数据。
function scrubResidualFile(file, { deleteUnparsed }) {
  let raw;
  try { raw = fs.readFileSync(file, 'utf-8'); } catch (e) { return 'absent'; }
  let bj;
  try { bj = JSON.parse(stripBom(raw)); } catch (e) {
    if (deleteUnparsed) { try { fs.unlinkSync(file); return 'removed'; } catch (e2) {} }
    return 'unparsed';
  }
  if (!bj || typeof bj !== 'object') return 'clean';
  if (!scrubSecretsInPlace(bj)) return 'clean';
  try {
    const tmp = file + '.scrub-tmp';
    fs.writeFileSync(tmp, JSON.stringify(bj, null, 2), { mode: 0o600 });
    fs.renameSync(tmp, file);
    return 'scrubbed';
  } catch (e) { try { fs.unlinkSync(file + '.scrub-tmp'); } catch (e2) {} return 'failed'; }
}
function scrubBak() {
  const report = { scrubbed: [], removed: [], unparsed: [], failed: [] };
  const note = (file, r) => { if (report[r]) report[r].push(path.basename(file)); };
  for (const suffix of ['.bak', '.bak.tmp', '.tmp', '.tmp2', '.scrub-tmp']) {
    const f = FILE + suffix;
    note(f, scrubResidualFile(f, { deleteUnparsed: suffix !== '.bak' }));
  }
  try {
    const dir = path.dirname(FILE), base = path.basename(FILE);
    for (const ent of fs.readdirSync(dir)) {
      if (ent.startsWith(base + '.bad-')) note(path.join(dir, ent), scrubResidualFile(path.join(dir, ent), { deleteUnparsed: false }));
      // P3 夜审计持久化⑤：atomicWrite tmp 已唯一化（.tmp-<pid>-<rand> 等），
      // 崩溃残留同样可能含明文密钥，按前缀一并 scrub/删除
      else if (/\.(bak\.tmp|tmp2?|bak\.meta\.tmp)-/.test(ent.slice(base.length)) && ent.startsWith(base))
        note(path.join(dir, ent), scrubResidualFile(path.join(dir, ent), { deleteUnparsed: true }));
    }
  } catch (e) {}
  if (report.unparsed.length || report.failed.length)
    console.warn('[settings] 残留文件 scrub 未完成（可能含明文密钥，请人工检查）:', [...report.unparsed, ...report.failed].join(', '));
  return report;
}

// 备份设置归一化（configure 与 set 共用同一规则）：目录只收干净字符串，含控制字符/超长拒绝为空（回默认）；保留份数 1-30
function normBackupDir(v) {
  if (typeof v !== 'string') return '';
  const s = v.trim();
  if (!s || s.length > 400 || /[\u0000-\u001f\u007f]/.test(s)) return '';
  return s;
}
function normBackupKeep(v) {
  const n = Number(v);
  if (!Number.isFinite(n)) return 5;
  return Math.min(30, Math.max(1, Math.round(n)));
}
// V07.1 知识库输出目录归一化：只收干净绝对路径（空串=回默认）；坏值洗空
function normKbOutDir(v) {
  if (typeof v !== 'string') return '';
  const s = v.trim();
  if (!s || s.length > 400 || /[\u0000-\u001f\u007f]/.test(s)) return '';
  if (!path.isAbsolute(s)) return '';
  return s;
}
// V08-06：自定义 Prompt 归一化（字符串、去控制字符、≤2000 字；坏值洗空=用内置提示）
function normAutoTagPrompt(v) {
  if (typeof v !== 'string') return '';
  const s = v.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/g, ' ').trim();
  return s.length > 2000 ? s.slice(0, 2000) : s;
}
// V08-06：AI 单价（元 / 百万 tokens）归一化：非负、≤100000、最多 3 位小数；坏值归 0（仅统计 token）
function normPrice(v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) return 0;
  return Math.min(100000, Math.round(n * 1000) / 1000);
}

function configure({ file, defaultOutDir }) {
  FILE = file;
  _secretErrors = []; _preservedCipher = {};
  data = readJson(FILE, {}, v => v && typeof v === 'object' && !Array.isArray(v));
  // 密钥字段解密入内存（须在下方归一化校验之前，如 webhook https 检查看明文）
  const _hadPlainSecret = hasPlainSecret(data);   // P2 含 bridge/aiKey 明文，一并迁移加密回写
  data.proxy = decryptField('proxy', data.proxy);
  if (data.notifyRemote && typeof data.notifyRemote === 'object') {
    data.notifyRemote.token = decryptField('notifyRemote.token', data.notifyRemote.token);
    data.notifyRemote.webhookUrl = decryptField('notifyRemote.webhookUrl', data.notifyRemote.webhookUrl);
    // V07-05：SMTP 邮件密码同步解密入内存
    if (data.notifyRemote.mail && typeof data.notifyRemote.mail === 'object') {
      data.notifyRemote.mail.pass = decryptField('notifyRemote.mail.pass', data.notifyRemote.mail.pass);
    }
  }
  // V07.1 知识库对接凭据解密入内存
  if (data.kbSync && typeof data.kbSync === 'object') {
    if (data.kbSync.ima && typeof data.kbSync.ima === 'object') data.kbSync.ima.apiKey = decryptField('kbSync.ima.apiKey', data.kbSync.ima.apiKey);
    if (data.kbSync.notion && typeof data.kbSync.notion === 'object') data.kbSync.notion.token = decryptField('kbSync.notion.token', data.kbSync.notion.token);
  }
  // V09-03 同步目标凭据解密入内存（WebDAV Basic 密码）
  if (data.sync && typeof data.sync === 'object') data.sync.password = decryptField('sync.password', data.sync.password);
  configure._hadPlainSecret = _hadPlainSecret;
  if (!data.outDir || typeof data.outDir !== 'string') data.outDir = defaultOutDir;
  // 通知设置默认值（notifyDone=开关，notifyMode=each 单项即通知 / batch 全部完成后统一通知）——坏值归一化
  if (data.notifyDone === undefined) data.notifyDone = true; else data.notifyDone = !!data.notifyDone;
  if (!['each', 'batch'].includes(data.notifyMode)) data.notifyMode = 'each';
  // #70①：磁盘剩余空间阈值 MB（下载目录所在盘低于该值任务挂起；0=关闭检测；未设置默认 1000）
  if (data.minFreeMB === undefined) data.minFreeMB = 1000;
  else data.minFreeMB = Math.max(0, Math.floor(Number(data.minFreeMB) || 0));
  // 队列并发数（同时下载任务数 1-5；旧版本无此键 → 默认 2，与历史行为一致）
  if (data.maxConcurrent === undefined) data.maxConcurrent = 2;
  else data.maxConcurrent = Math.min(5, Math.max(1, Math.floor(Number(data.maxConcurrent) || 2)));
  // 下载限速 MB/s（0=不限；仅对视频下载生效——yt-dlp 与直连引擎；gallery-dl 图文站走请求间隔策略不限速）
  if (data.rateLimitMB === undefined) data.rateLimitMB = 0;
  else data.rateLimitMB = Math.min(100, Math.max(0, Math.floor(Number(data.rateLimitMB) || 0)));
  // 浏览器登录态来源（''=不读浏览器，用 cookies.txt；chrome/edge/firefox/brave=引擎 --cookies-from-browser 直读该浏览器）。
  // 引擎原生能力（yt-dlp 与 gallery-dl 均支持），本程序只拼参数不碰 cookie 解密——Chromium v20 app-bound 加密无解，交给引擎处理
  if (!['', 'chrome', 'edge', 'firefox', 'brave'].includes(data.cookieBrowser)) data.cookieBrowser = '';
  // B站 线路/CDN 手动选线（''=自动不指定；baidu/tencent/aliyun/wscloud/huawei=国内 CDN 线路枚举）。
  // 注：当前 yt-dlp(2026.08.19) 的 bilibili 提取器未注册 cdn extractor-arg，该值经 --extractor-args "bilibili:cdn=<值>"
  // 透传为前向兼容钩子；待上游/分支支持后无需改码即可生效（详见 #15 说明）
  if (!['', 'baidu', 'tencent', 'aliyun', 'wscloud', 'huawei'].includes(data.biliLine)) data.biliLine = '';
  // 回溯并发数（同时回溯的订阅数 1-6；旧版本无此键 → 默认 3，与历史行为一致）
  if (data.backfillParallel === undefined) data.backfillParallel = 3;
  else {
    const n = Number(data.backfillParallel);
    data.backfillParallel = Math.min(6, Math.max(1, Number.isFinite(n) ? Math.floor(n) : 3));
  }
  // 图站（gallery-dl）任务完成后自动把图片目录打包成 CBZ（漫画归档友好；0 依赖，用系统自带 bsdtar）
  if (data.autoCbz === undefined) data.autoCbz = false; else data.autoCbz = !!data.autoCbz;
  // 媒体库兼容模式（批次⑥）：开→视频完成写 nfo/poster/fanart sidecar（Emby/Jellyfin 免刮削）；
  // 默认关——不污染现有目录结构，用户喂媒体库时再开
  if (data.mediaLibMode === undefined) data.mediaLibMode = false; else data.mediaLibMode = !!data.mediaLibMode;
  // B站弹幕转 ASS（批次⑦）：默认开——弹幕删帖后不可补采，归档完整性优先；
  // 每视频多 2 个只读请求、产物为可选字幕轨，不想要可在设置关
  if (data.biliDanmaku === undefined) data.biliDanmaku = true; else data.biliDanmaku = !!data.biliDanmaku;
  // 远程推送配置（2026-12-04 通知渠道增强）：notifyRemote = { enable, channel, token(密文), webhookUrl, events }
  // token 存的是 secure.encryptSecret 密文（DPAPI，同 aiKey），坏值归一化在此、解密在使用处（lib/notify.js）
  if (!data.notifyRemote || typeof data.notifyRemote !== 'object') data.notifyRemote = {};
  {
    const nr = data.notifyRemote;
    nr.enable = !!nr.enable;
    if (!['serverchan', 'pushplus', 'webhook'].includes(nr.channel)) nr.channel = 'serverchan';
    if (typeof nr.token !== 'string') nr.token = '';
    if (typeof nr.webhookUrl !== 'string' || !isHttpsOrLocalhost(nr.webhookUrl)) nr.webhookUrl = '';   // 3.4 webhook https-only（localhost 例外）
    if (!nr.events || typeof nr.events !== 'object') nr.events = {};
    for (const k of ['gone', 'subNew', 'queueDone', 'subPaused', 'backupFailed']) if (nr.events[k] === undefined) nr.events[k] = true;
  }
  // V07.1 知识库输出目录（空=默认 userData/知识库；自定义须为干净绝对路径，坏值洗空回默认）
  data.kbOutDir = normKbOutDir(data.kbOutDir);
  // V08-01 遗留：模型下载目录（空=默认 userData/asr-models；自定义须为干净绝对路径，坏值洗空回默认）
  data.asrModelsDir = normKbOutDir(data.asrModelsDir);
  // V09-06：转写引擎名 + 引擎级模型选择（坏值归一化，丢弃未知引擎/未知模型）
  if (data.asrEngine !== undefined && !asrEngines.isEngineId(data.asrEngine)) data.asrEngine = 'whisper-cpp';
  data.asrEngineModels = normAsrEngineModels(data.asrEngineModels);
  // V07.1 知识库对接配置：ima{enable,clientId,apiKey(密),kbId,folderId} / notion{enable,token(密),parentId}
  if (!data.kbSync || typeof data.kbSync !== 'object' || Array.isArray(data.kbSync)) data.kbSync = {};
  {
    const ks = data.kbSync;
    if (!ks.ima || typeof ks.ima !== 'object') ks.ima = {};
    if (!ks.notion || typeof ks.notion !== 'object') ks.notion = {};
    ks.ima.enable = !!ks.ima.enable;
    if (typeof ks.ima.clientId !== 'string') ks.ima.clientId = '';
    if (typeof ks.ima.apiKey !== 'string') ks.ima.apiKey = '';
    if (typeof ks.ima.kbId !== 'string') ks.ima.kbId = '';
    if (typeof ks.ima.folderId !== 'string') ks.ima.folderId = '';
    ks.notion.enable = !!ks.notion.enable;
    if (typeof ks.notion.token !== 'string') ks.notion.token = '';
    if (typeof ks.notion.parentId !== 'string') ks.notion.parentId = '';
  }
  // V09-03 同步目标配置：kind/dir/url/username/password(密)/conflictPolicy（坏值归一化，不丢用户已填内容）
  if (!data.sync || typeof data.sync !== 'object' || Array.isArray(data.sync)) data.sync = {};
  {
    const sy = data.sync;
    sy.kind = sy.kind === 'webdav' ? 'webdav' : 'local';
    if (typeof sy.dir !== 'string') sy.dir = '';
    if (typeof sy.url !== 'string') sy.url = '';
    if (typeof sy.username !== 'string') sy.username = '';
    if (typeof sy.password !== 'string') sy.password = '';
    sy.conflictPolicy = ['merge', 'local', 'remote'].includes(sy.conflictPolicy) ? sy.conflictPolicy : 'merge';
  }
  // 备份中心设置（W2）：backupDir='' 表示用默认（userData 同级的 Keepsake-backups）；保留份数 1-30 默认 5；三项纳入开关默认关
  data.backupDir = normBackupDir(data.backupDir);
  data.backupRetentionCount = normBackupKeep(data.backupRetentionCount);
  data.backupIncludeMedia = !!data.backupIncludeMedia;
  data.backupIncludeAsr = !!data.backupIncludeAsr;
  data.backupIncludeThumbs = !!data.backupIncludeThumbs;
  // 自动字幕总开关（S2 附加）：开→新下载默认抓官方字幕，下载后无字幕则本地 whisper 兜底转写；
  // 默认关——whisper 串行吃 CPU，交给用户显式开启。与订阅各自的 autoSubs/autoTranscribe 独立叠加。
  if (data.autoSubtitle === undefined) data.autoSubtitle = false; else data.autoSubtitle = !!data.autoSubtitle;
  // 双语字幕保留选项（all 默认全留不删文件 / bilingual 只留双语 / zh 只留中文 / original 只留原文）
  if (!['all', 'bilingual', 'zh', 'original'].includes(data.srtKeep)) data.srtKeep = 'all';
  // 剪贴板监听（复制链接自动填入输入框；#40 起默认开——主进程已带引擎过滤+24h 去重+焦点门控，
  // 且只填输入框绝不自动入队，打扰风险已收敛）
  if (data.clipboardWatch === undefined) data.clipboardWatch = false; else data.clipboardWatch = !!data.clipboardWatch;   // 3.4 默认关，首次启用由 UI 明示
  // P2：updateUrl 只收 https（http 仅 localhost）；存量坏值洗空回预置更新源，不带病发请求
  if (data.updateUrl !== undefined && data.updateUrl !== '' && !isHttpsOrLocalhost(data.updateUrl)) data.updateUrl = '';
  // 公众号追更总开关（M-A5；默认开——仅控制 weread 相关 IPC 与订阅检查入口，不影响其他订阅）
  if (data.wereadEnabled === undefined) data.wereadEnabled = true; else data.wereadEnabled = !!data.wereadEnabled;
  // V08-03a：截图/封面 OCR 开关（默认开；关闭后图片文字不进全文索引）
  if (data.ocrOn === undefined) data.ocrOn = true; else data.ocrOn = !!data.ocrOn;
  // V08-03b：说话人分离开关（默认关；需本机 FunASR，转写完成后自动跑分离插件）
  if (data.diarizeOn === undefined) data.diarizeOn = false; else data.diarizeOn = !!data.diarizeOn;
  // V10-03：仅使用随包插件（默认关=允许 userData/asr-plugins 用户覆盖；开=禁用用户覆盖一键回退官方脚本）
  if (data.pluginsBuiltinOnly === undefined) data.pluginsBuiltinOnly = false; else data.pluginsBuiltinOnly = !!data.pluginsBuiltinOnly;
  // V08-05：AI 写大纲标题与摘要开关（默认关——关时大纲标题/摘要走规则式，开启后需已配 AI 接口）
  if (data.readerAiOutline === undefined) data.readerAiOutline = false; else data.readerAiOutline = !!data.readerAiOutline;
  // V08-06：自动标签与结构化笔记开关（默认关——LLM 调用产生费用；关时不自动触发，手动重建仍可用）
  if (data.autoTagOn === undefined) data.autoTagOn = false; else data.autoTagOn = !!data.autoTagOn;
  // V08-06：自定义 Prompt（附加到自动标签/结构化笔记生成要求，≤2000 字；空=用内置提示）
  data.autoTagPrompt = normAutoTagPrompt(data.autoTagPrompt);
  // V08-06：AI 单价（元/百万 tokens；0=未配置，只统计调用次数与 token）
  data.aiPriceIn = normPrice(data.aiPriceIn);
  data.aiPriceOut = normPrice(data.aiPriceOut);
  // U6 外观设置（主题 light/dark/auto；强调色 brand/purple/green）
  // 2026-11-21 主人拍板：界面风格只保留默认 grid，方案 X(stream)/Y(dash) 已移除；
  // 老用户 settings.json 里若存了 stream/dash，这里统一洗回 grid，避免卡在无法切回的风格。
  if (!data.ui || typeof data.ui !== 'object' || Array.isArray(data.ui)) data.ui = {};
  if (!['light', 'dark', 'auto'].includes(data.ui.theme)) data.ui.theme = 'auto';
  if (!['brand', 'purple', 'green'].includes(data.ui.accent)) data.ui.accent = 'brand';
  data.ui.layout = 'grid';
  if (data.ui.motionReduce !== undefined) data.ui.motionReduce = !!data.ui.motionReduce;   // 减少动效手动兑底（系统偏好读不到时）
  if (data.ui.opacitySolid !== undefined) data.ui.opacitySolid = !!data.ui.opacitySolid;   // 减少透明度：玻璃换实底
  // 旧明文密钥一次性迁移加密回写 + .bak 明文残留 scrub（atomicWrite 会把旧明文复制进 .bak，
  // 故迁移写之后必须 scrub；主文件已加密但 .bak 仍明文时同样 scrub）
  if (configure._hadPlainSecret) {
    try { saveDisk(); } catch (e) { console.warn('[settings] 明文密钥迁移回写失败:', e.message); }
  }
  scrubBak();
}

function get() { return { ...data }; }
function set(patch) {
  // 复审 P2：保存失败回滚完整状态（data + 保留密文 + 解密错误显形），
  // 快照须在任何全局 mutation（删保留密文等）之前取，否则回滚后密文被砖/复活。
  const _before = JSON.parse(JSON.stringify(data));
  const _beforeCipher = { ..._preservedCipher };
  const _beforeErrors = _secretErrors.map(e => ({ ...e }));
  const p = { ...(patch || {}) };
  // minFreeMB 写入前归一化（负数/非数字归 0＝关闭检测；与 configure 启动路径同规则）
  if (p.minFreeMB !== undefined) p.minFreeMB = Math.max(0, Math.floor(Number(p.minFreeMB) || 0));
  // 并发/限速归一化（与 configure 同规则，双保险）
  if (p.maxConcurrent !== undefined) p.maxConcurrent = Math.min(5, Math.max(1, Math.floor(Number(p.maxConcurrent) || 2)));
  if (p.rateLimitMB !== undefined) p.rateLimitMB = Math.min(100, Math.max(0, Math.floor(Number(p.rateLimitMB) || 0)));
  // 浏览器来源/CBZ 开关归一化（与 configure 同规则，双保险）
  if (p.cookieBrowser !== undefined && !['', 'chrome', 'edge', 'firefox', 'brave'].includes(p.cookieBrowser)) p.cookieBrowser = '';
  if (p.biliLine !== undefined && !['', 'baidu', 'tencent', 'aliyun', 'wscloud', 'huawei'].includes(p.biliLine)) p.biliLine = '';
  if (p.backfillParallel !== undefined) {
    const n = Number(p.backfillParallel);
    p.backfillParallel = Math.min(6, Math.max(1, Number.isFinite(n) ? Math.floor(n) : 3));
  }
  if (p.autoCbz !== undefined) p.autoCbz = !!p.autoCbz;
  if (p.mediaLibMode !== undefined) p.mediaLibMode = !!p.mediaLibMode;
  if (p.biliDanmaku !== undefined) p.biliDanmaku = !!p.biliDanmaku;
  if (p.mcpOn !== undefined) p.mcpOn = !!p.mcpOn;   // R1.7 MCP 总开关（默认关：AI 治理，开是用户主动行为）
  if (p.autoSubtitle !== undefined) p.autoSubtitle = !!p.autoSubtitle;
  if (p.srtKeep !== undefined && !['all', 'bilingual', 'zh', 'original'].includes(p.srtKeep)) p.srtKeep = 'all';
  // V08-01：转写引擎名白名单（非法/未知不落盘，保持原值；默认 whisper-cpp）
  // V09-06：白名单以引擎注册表为准——新上架的原生引擎（sherpa-onnx / sherpa-sensevoice）自动可落盘
  if (p.asrEngine !== undefined && !asrEngines.isEngineId(p.asrEngine)) delete p.asrEngine;
  // V09-06：引擎级模型选择（引擎 id -> 模型 id）归一化后落盘
  if (p.asrEngineModels !== undefined) p.asrEngineModels = normAsrEngineModels(p.asrEngineModels);
  if (p.clipboardWatch !== undefined) p.clipboardWatch = !!p.clipboardWatch;
  // P2：updateUrl 写入校验——非 https（localhost 例外）拒绝并保留旧值，不落盘坏源
  if (p.updateUrl !== undefined && p.updateUrl !== '' && !isHttpsOrLocalhost(p.updateUrl)) p.updateUrl = data.updateUrl || '';
  if (p.wereadEnabled !== undefined) p.wereadEnabled = !!p.wereadEnabled;
  if (p.ocrOn !== undefined) p.ocrOn = !!p.ocrOn;
  if (p.diarizeOn !== undefined) p.diarizeOn = !!p.diarizeOn;
  if (p.pluginsBuiltinOnly !== undefined) p.pluginsBuiltinOnly = !!p.pluginsBuiltinOnly;
  if (p.readerAiOutline !== undefined) p.readerAiOutline = !!p.readerAiOutline;
  if (p.autoTagOn !== undefined) p.autoTagOn = !!p.autoTagOn;
  if (p.autoTagPrompt !== undefined) p.autoTagPrompt = normAutoTagPrompt(p.autoTagPrompt);
  if (p.aiPriceIn !== undefined) p.aiPriceIn = normPrice(p.aiPriceIn);
  if (p.aiPriceOut !== undefined) p.aiPriceOut = normPrice(p.aiPriceOut);
  // 备份设置写入归一化（与 configure 同规则，双保险）
  if (p.backupDir !== undefined) p.backupDir = normBackupDir(p.backupDir);
  if (p.backupRetentionCount !== undefined) p.backupRetentionCount = normBackupKeep(p.backupRetentionCount);
  if (p.backupIncludeMedia !== undefined) p.backupIncludeMedia = !!p.backupIncludeMedia;
  if (p.backupIncludeAsr !== undefined) p.backupIncludeAsr = !!p.backupIncludeAsr;
  if (p.backupIncludeThumbs !== undefined) p.backupIncludeThumbs = !!p.backupIncludeThumbs;
  // U6 外观：写路径与 configure 同规则（局部 merge，坏值归一化）
  if (p.ui !== undefined) {
    const cur = { ...data.ui };
    const inc = (p.ui && typeof p.ui === 'object' && !Array.isArray(p.ui)) ? p.ui : {};
    p.ui = { ...cur, ...inc };
    if (!['light', 'dark', 'auto'].includes(p.ui.theme)) p.ui.theme = 'auto';
    if (!['brand', 'purple', 'green'].includes(p.ui.accent)) p.ui.accent = 'brand';
    p.ui.layout = 'grid';   // 风格锁定默认（2026-11-21）；写入侧同样洗回，防止 IPC 传入 stream/dash
    if (p.ui.motionReduce !== undefined) p.ui.motionReduce = !!p.ui.motionReduce;
    if (p.ui.opacitySolid !== undefined) p.ui.opacitySolid = !!p.ui.opacitySolid;
  }
  if (p.kbOutDir !== undefined) p.kbOutDir = normKbOutDir(p.kbOutDir);
  if (p.asrModelsDir !== undefined) p.asrModelsDir = normKbOutDir(p.asrModelsDir);
  if (p.kbSync !== undefined) {
    const cur = data.kbSync || {};
    const raw = (p.kbSync && typeof p.kbSync === 'object') ? p.kbSync : {};
    const rIma = (raw.ima && typeof raw.ima === 'object') ? raw.ima : {};
    const rNo = (raw.notion && typeof raw.notion === 'object') ? raw.notion : {};
    const cIma = cur.ima || {}, cNo = cur.notion || {};
    const str = (v, fb) => typeof v === 'string' ? v.trim().slice(0, 300) : fb;
    const ima = {
      enable: rIma.enable === undefined ? !!cIma.enable : !!rIma.enable,
      clientId: str(rIma.clientId, cIma.clientId || ''),
      kbId: str(rIma.kbId, cIma.kbId || ''),
      folderId: str(rIma.folderId, cIma.folderId || ''),
      // 凭据输入不回显：空串/未传=保留现值；clearApiKey 显式清空；非空=替换
      apiKey: rIma.clearApiKey ? '' : (typeof rIma.apiKey === 'string' && rIma.apiKey.trim() ? rIma.apiKey.trim() : (cIma.apiKey || '')),
    };
    const notion = {
      enable: rNo.enable === undefined ? !!cNo.enable : !!rNo.enable,
      parentId: str(rNo.parentId, cNo.parentId || ''),
      token: rNo.clearToken ? '' : (typeof rNo.token === 'string' && rNo.token.trim() ? rNo.token.trim() : (cNo.token || '')),
    };
    p.kbSync = { ima, notion };
    p._rawKbSync = { ima: rIma, notion: rNo };
  }
  // V09-03 同步目标配置归一化（白名单键 + 长度钳制；密码输入不回显，
  // 空串/未传=保留现值，clearPassword 显式清空——与 kbSync 凭据同口径）
  if (p.sync !== undefined) {
    const cur = data.sync || {};
    const raw = (p.sync && typeof p.sync === 'object' && !Array.isArray(p.sync)) ? p.sync : {};
    const str = (v, fb, max) => typeof v === 'string' ? v.trim().slice(0, max) : fb;
    const kind = raw.kind === 'webdav' ? 'webdav' : 'local';
    const nextSync = {
      kind,
      dir: str(raw.dir, cur.dir || '', 1024),
      url: str(raw.url, cur.url || '', 2048),
      username: str(raw.username, cur.username || '', 200),
      password: raw.clearPassword ? '' : (typeof raw.password === 'string' && raw.password.trim() ? raw.password.trim() : (cur.password || '')),
      conflictPolicy: ['merge', 'local', 'remote'].includes(raw.conflictPolicy) ? raw.conflictPolicy : (cur.conflictPolicy || 'merge'),
    };
    p.sync = nextSync;
    p._rawSync = raw;
  }
  if (p.notifyRemote !== undefined) {
    const rawNr = (p.notifyRemote && typeof p.notifyRemote === 'object') ? p.notifyRemote : {};
    const nr = { ...(data.notifyRemote || {}), ...rawNr };
    // 复审 P2 密钥空串语义（token/webhook 输入不回显明文）：''/未传 = 未改动，
    // 保留内存现值与解不开的保留密文；null = 显式清空（删保留密文，重启不复活）；
    // 非空新值 = 替换保留密文。proxy 输入有回显，'' 即用户显式清空（见下）。
    if (rawNr.token === null) nr.token = '';
    else if (!rawNr.token) nr.token = (data.notifyRemote && data.notifyRemote.token) || '';
    if (rawNr.webhookUrl === null) nr.webhookUrl = '';
    else if (!rawNr.webhookUrl) nr.webhookUrl = (data.notifyRemote && data.notifyRemote.webhookUrl) || '';
    if (nr.webhookUrl && !isHttpsOrLocalhost(nr.webhookUrl)) {
      // 新填的非法 webhook 不砖保留密文/现值：按未改动处理
      nr.webhookUrl = (data.notifyRemote && data.notifyRemote.webhookUrl) || '';
      if (rawNr.webhookUrl) rawNr.webhookUrl = '';
    }
    p.notifyRemote = nr;
    p._rawNotifyRemote = rawNr;
  }
  const dropSecretError = label => { _secretErrors = _secretErrors.filter(e => e.field !== label); };
  if ('proxy' in p) {
    if (p.proxy === undefined) delete p.proxy;   // 未传语义，不动现值/保留密文
    else if (p.proxy === null || p.proxy === '') { p.proxy = ''; delete _preservedCipher.proxy; dropSecretError('proxy'); }
    else if (p.proxy) { delete _preservedCipher.proxy; dropSecretError('proxy'); }
  }
  if (p.notifyRemote) {
    const rawNr = p._rawNotifyRemote || {}; delete p._rawNotifyRemote;
    if (rawNr.token === null || rawNr.token) { delete _preservedCipher['notifyRemote.token']; dropSecretError('notifyRemote.token'); }
    if (rawNr.webhookUrl === null || rawNr.webhookUrl) { delete _preservedCipher['notifyRemote.webhookUrl']; dropSecretError('notifyRemote.webhookUrl'); }
  }
  if (p.kbSync) {
    const rawKs = p._rawKbSync || {}; delete p._rawKbSync;
    if (rawKs.ima && (rawKs.ima.clearApiKey || rawKs.ima.apiKey)) { delete _preservedCipher['kbSync.ima.apiKey']; dropSecretError('kbSync.ima.apiKey'); }
    if (rawKs.notion && (rawKs.notion.clearToken || rawKs.notion.token)) { delete _preservedCipher['kbSync.notion.token']; dropSecretError('kbSync.notion.token'); }
  }
  if (p.sync) {
    const rawSy = p._rawSync || {}; delete p._rawSync;
    if (rawSy.clearPassword || rawSy.password) { delete _preservedCipher['sync.password']; dropSecretError('sync.password'); }
  }
  Object.assign(data, p);
  let _saveError = null;
  try { saveDisk(); scrubBak(); } catch (e) {
    _saveError = e; data = _before; _preservedCipher = _beforeCipher; _secretErrors = _beforeErrors;
    console.warn('[settings] save fail:', e.message);
  }
  return { ...get(), _saveOk: !_saveError, _saveError: _saveError ? _saveError.message : null };
}
// 目录校验：存在/可创建/可写
function validateDir(dir) {
  try {
    fs.mkdirSync(dir, { recursive: true });
    fs.accessSync(dir, fs.constants.W_OK);
    return { ok: true };
  } catch (e) { return { ok: false, reason: e.message }; }
}

// 3.1 渲染层 DTO：字段白名单，永不返回 bridgeDeviceKey/bridgeDevices/bridgePairToken/aiKey/notifyRemote.token
const PUBLIC_KEYS = ['outDir', 'notifyDone', 'notifyMode', 'minFreeMB', 'maxConcurrent', 'rateLimitMB', 'cookieBrowser', 'biliLine', 'backfillParallel', 'autoCbz', 'mediaLibMode', 'biliDanmaku', 'autoSubtitle', 'srtKeep', 'clipboardWatch', 'wereadEnabled', 'ocrOn', 'diarizeOn', 'ui', 'mcpOn', 'mcpTools', 'bridgeOn', 'bridgePort', 'mobileServerOn', 'mobileBind', 'mobilePort', 'engineAutoUpdate', 'downloadSource', 'aiUrl', 'aiModel', 'updateUrl', 'proxy', 'autoStart', 'autoSummary', 'appUpdateLastCheckAt', 'appUpdateLastResult', 'backupDir', 'backupRetentionCount', 'backupIncludeMedia', 'backupIncludeAsr', 'backupIncludeThumbs', 'storageQuotaMB', 'storageProtected', 'rkNightFrom', 'rkNightTo', 'rkHourCap', 'recycleRetainDays', 'kbOutDir', 'asrModelsDir', 'pluginsBuiltinOnly', 'readerAiOutline', 'autoTagOn', 'autoTagPrompt', 'aiPriceIn', 'aiPriceOut'];
function publicGet() {
  const out = {};
  for (const k of PUBLIC_KEYS) if (data[k] !== undefined) out[k] = data[k];
  if (out.proxy) { try { const u = new URL(out.proxy); if (u.username || u.password) { u.password = ''; u.username = ''; out.proxy = u.toString(); out.hasProxyAuth = true; } } catch (e) { out.proxy = ''; } }   // P3：仅用户名代理凭据（token 式）同样不回渲染层
  out.hasAiKey = !!data.aiKey;
  if (_preservedCipher.proxy) out.hasProxyAuth = true;
  const nr = data.notifyRemote || {};
  const nrMail = nr.mail || {};
  out.notifyRemote = { enable: !!nr.enable, channel: nr.channel, webhookUrl: nr.webhookUrl ? (() => { try { return new URL(nr.webhookUrl).origin + '/…'; } catch (e) { return '…'; } })() : '', hasWebhook: !!nr.webhookUrl || !!_preservedCipher['notifyRemote.webhookUrl'], events: nr.events || {}, hasToken: !!nr.token || !!_preservedCipher['notifyRemote.token'],
    // V07-05：静音时段/脱敏回传 + SMTP 邮件（密码只回 hasPass 不回本体）
    quietFrom: nr.quietFrom || '', quietTo: nr.quietTo || '', sanitize: nr.sanitize !== false,
    mail: { host: nrMail.host || '', port: nrMail.port || 0, secure: !!nrMail.secure, user: nrMail.user || '', from: nrMail.from || '', to: nrMail.to || '', hasPass: !!nrMail.pass || !!_preservedCipher['notifyRemote.mail.pass'] } };
  if (_secretErrors.length) out.secretErrors = secretErrors();   // 解密失败显形（字段名+原因，无密钥本体）
  // P2 degraded 死锁显形：数据文件只读保护状态透传设置页横幅（文件名+原因+状态，
  // 全路径供人工处置定位；均为本机路径，无密钥内容）
  const _deg = degradedFiles();
  if (_deg.length) out.degradedFiles = _deg.map(x => ({ name: path.basename(x.file), file: x.file, reason: x.reason, state: x.state, quarantined: x.quarantined }));
  // P2 第四批⑧：损坏恢复/回退事件透传设置页横幅（文件名+类型+隔离路径）
  const _rec = recoveryEvents();
  if (_rec.length) out.recoveryEvents = _rec.map(x => ({ name: path.basename(x.file), file: x.file, kind: x.kind, at: x.at, count: x.count, quarantined: x.quarantined, reason: x.reason }));
  out.bridgePaired = !!(Array.isArray(data.bridgeDevices) && data.bridgeDevices.length) || !!data.bridgeDeviceKey;
  return out;
}
module.exports = { configure, get, set, validateDir, publicGet, isHttpsOrLocalhost, PUBLIC_KEYS, secretErrors, scrubBak, scrubSecretsInPlace, hasPlainSecret };
