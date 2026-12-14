// #37 CBZ 漫画册打包：散图目录 → 平级 <目录名>.cbz（内嵌 ComicInfo.xml 元数据）
// 0 npm 依赖：打包用 Windows 10+ 内置 bsdtar（System32/tar.exe）。必须显式 --format zip——
// .cbz 扩展名走 -a 自动识别不在其列表里，会落回 ustar 格式（实测踩坑，见 queue.js 历史注释）。
// 调用方：queue._maybeCbz（任务完成自动联动）与 main.js library:makeCbz（媒体库一键成册）共用。
// ComicInfo 采用 bsdtar 多 -C 注入：zip 内先收 -C <目录> . 的全部图片，再收临时 staging 里的
// ComicInfo.xml——原图目录零污染（XML 不落盘到原目录），staging 在 finally 里清理不留残留。
// bsdtar 用法已实测：`tar --format zip -cf out.cbz -C <dir> . -C <staging> ComicInfo.xml` →
// zip 条目 ./01.jpg / ComicInfo.xml（第二个 -C 相对第一个 chdir，必须用绝对路径）。

const { spawn } = require('child_process');
const procreg = require('./procregistry');   // 退出只杀登记 PID（P2）
const path = require('path');
const fs = require('fs');
const os = require('os');

const CBZ_MIN_IMAGES = 3;   // 目录内图片少于该数不成册（避免把单图/缩略图目录卷进去）
const CBZ_IMG_RE = /\.(jpe?g|png|webp|gif|bmp|avif)$/i;

// 从任务产出文件清单里选「图片最多的目录」（_maybeCbz 原逻辑抽成纯函数，便于单测）
function pickImageDir(files, minImages = CBZ_MIN_IMAGES) {
  if (!Array.isArray(files)) return null;
  const counts = new Map();   // dir -> 图片数
  for (const f of files) {
    if (typeof f !== 'string' || !CBZ_IMG_RE.test(f)) continue;
    const d = path.dirname(f);
    counts.set(d, (counts.get(d) || 0) + 1);
  }
  let best = null, bestN = 0;
  for (const [d, n] of counts) if (n > bestN) { best = d; bestN = n; }
  if (!best || bestN < minImages) return null;
  return best;
}

// 递归统计目录内图片数（媒体库手动成册用：给用户明确的「图片不足 N 张」反馈）。
// 带深度/数量上限防异常大目录卡死 IPC；符号链接跳过（与 library.walk 同规则防循环）
function countImagesInDir(dir) {
  let n = 0;
  const walk = (d, depth) => {
    if (depth > 12 || n >= 100000) return;
    let entries = [];
    try { entries = fs.readdirSync(d, { withFileTypes: true }); } catch (e) { return; }
    for (const ent of entries) {
      try {
        if (ent.isSymbolicLink()) continue;
        if (ent.isDirectory()) walk(path.join(d, ent.name), depth + 1);
        else if (ent.isFile() && CBZ_IMG_RE.test(ent.name)) n++;
      } catch (e) {}
    }
  };
  walk(String(dir || ''), 0);
  return n;
}

// 输出路径：<目录名>.cbz 与目录平级（纯函数：幂等路径逻辑单测用）
function cbzOutPath(dir) {
  return path.join(path.dirname(dir), path.basename(dir) + '.cbz');
}

// XML 文本转义（& < > " ' 全覆盖；属性值/元素文本共用）
function xmlEsc(s) {
  return String(s)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

// ComicInfo.xml 组装（ComicRack 标准字段；纯函数，单测覆盖转义与字段取舍）。
// meta: { title, series, writer, web, language, date } —— 缺省字段整个元素省略（空元素不如不写，
// 阅读器对空串 Year/Month 会解析报错）；date 取任务入队时间（Year/Month），无则用当前时间
function buildComicInfoXml(meta = {}) {
  // 注意 NaN 是 falsy：不能写 meta.date ? … : new Date()，否则非法时间戳会被静默替换成当前时间
  const d = (meta.date === undefined || meta.date === null) ? new Date() : new Date(meta.date);
  const valid = !isNaN(d.getTime());
  const el = (name, v) =>
    (v === undefined || v === null || v === '' ? '' : '  <' + name + '>' + xmlEsc(String(v)) + '</' + name + '>\n');
  let xml = '<?xml version="1.0" encoding="utf-8"?>\n';
  xml += '<ComicInfo xmlns:xsd="http://www.w3.org/2001/XMLSchema" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n';
  xml += el('Series', meta.series || meta.title);   // 系列名缺省回落标题（单话册子 Series=Title）
  xml += el('Title', meta.title);
  xml += el('Writer', meta.writer);
  if (valid) {
    xml += el('Year', d.getFullYear());
    xml += el('Month', d.getMonth() + 1);
  }
  xml += el('LanguageIso', meta.language || 'zh-CN');
  // P3 夜审计持久化⑨：内嵌来源 URL 未清洗——xsec_token/签名参数/内嵌
  // 凭据/fragment 随 .cbz 分享外泄。与迁移包同口径清洗（backup.cleanUrl
  // 延迟 require 防循环）；非 http(s) 的 web 不内嵌。
  let web = null;
  if (meta.web) { try { web = require('./backup').cleanUrl(String(meta.web)); } catch (e) { web = null; } }
  xml += el('Web', web);
  xml += '</ComicInfo>\n';
  return xml;
}

// 残缺册子判定：完整 zip 结构校验（0 依赖手写解析，只 seek 读尾部/中央
// 目录/各本地头，不整册读入、不解压）。
// P2（第五批）：旧实现直写目标，崩溃/断电留下的半截 .cbz 被幂等检查当成功永久跳过。
// P2 夜审计：第五批只看 PK 魔数+最小体积——截断册子（有头无尾）仍被当
// 成功永久跳过。现校验：EOCD（含 ZIP64 locator/record）定位且注释长度
// 与文件尾严丝合缝、中央目录偏移/大小/条目数自洽、每条中央目录项的
// 本地头签名+文件名一致、条目数据区间完整落在中央目录之前且互不重叠、
// 至少一张图片条目。任一不符判残缺 → 重打包覆盖，可重试不冒充成功。
// 降级：不解压验 CRC（整册读取成本与幂等检查频率不匹配）；截断/结构
// 损坏全覆盖，数据位翻转不在判定范围（阅读器打开时会报）。
function isValidCbzFile(p) {
  let fd = null;
  try {
    const st = fs.statSync(p);
    if (!st.isFile() || st.size < 22) return false;
    const size = st.size;
    fd = fs.openSync(p, 'r');
    const readAt = (len, pos) => {
      if (len < 0 || pos < 0 || pos + len > size) return null;
      const buf = Buffer.alloc(len);
      let got = 0;
      while (got < len) {
        const n = fs.readSync(fd, buf, got, len - got, pos + got);
        if (n <= 0) return null;
        got += n;
      }
      return buf;
    };
    const u64 = (buf, off) => {
      const v = buf.readBigUInt64LE(off);
      return v <= BigInt(Number.MAX_SAFE_INTEGER) ? Number(v) : null;
    };
    // EOCD：尾部扫描（注释最长 65535），取注释长度与 EOF 严丝合缝的最后一个
    const tailLen = Math.min(size, 22 + 65535);
    const tail = readAt(tailLen, size - tailLen);
    if (!tail) return false;
    let eocdPos = -1, eocd = null;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tail.readUInt32LE(i) !== 0x06054b50) continue;
      if (i + 22 + tail.readUInt16LE(i + 20) !== tailLen) continue;   // 注释须恰好到 EOF，尾随垃圾/截断不算
      eocdPos = size - tailLen + i;
      eocd = tail.subarray(i, i + 22);
      break;
    }
    if (!eocd) return false;
    let diskNo = eocd.readUInt16LE(4), cdDisk = eocd.readUInt16LE(6);
    let entriesThisDisk = eocd.readUInt16LE(8), totalEntries = eocd.readUInt16LE(10);
    let cdSize = eocd.readUInt32LE(12), cdOffset = eocd.readUInt32LE(16);
    let cdEnd = eocdPos;
    const zip64 = totalEntries === 0xffff || entriesThisDisk === 0xffff || cdSize === 0xffffffff || cdOffset === 0xffffffff;
    if (zip64) {
      // ZIP64 EOCD locator 紧贴 EOCD 之前（20 字节），record 在中央目录之后
      const loc = readAt(20, eocdPos - 20);
      if (!loc || loc.readUInt32LE(0) !== 0x07064b50) return false;
      if (loc.readUInt32LE(16) !== 1) return false;   // 多卷不认
      const recPos = u64(loc, 8);
      if (recPos === null) return false;
      const rec = readAt(56, recPos);
      if (!rec || rec.readUInt32LE(0) !== 0x06064b50) return false;
      const recSize = u64(rec, 4);
      if (recSize === null || recPos + 12 + recSize !== eocdPos - 20) return false;
      diskNo = rec.readUInt32LE(16); cdDisk = rec.readUInt32LE(20);
      entriesThisDisk = u64(rec, 24); totalEntries = u64(rec, 32);
      cdSize = u64(rec, 40); cdOffset = u64(rec, 48);
      if ([entriesThisDisk, totalEntries, cdSize, cdOffset].some(v => v === null)) return false;
      cdEnd = recPos;
    }
    if (diskNo !== 0 || cdDisk !== 0 || entriesThisDisk !== totalEntries) return false;   // 多卷残件不认
    if (totalEntries < 1 || totalEntries > 2000000) return false;   // 空册子/条目数失控不算成功
    if (cdSize > 512 * 1024 * 1024 || cdOffset + cdSize !== cdEnd) return false;
    const cd = readAt(cdSize, cdOffset);
    if (!cd) return false;
    // 中央目录逐项走完，恰好消费 cdSize；收集条目区间与图片存在性
    const intervals = [];
    let hasImage = false;
    let pos = 0;
    for (let n = 0; n < totalEntries; n++) {
      if (pos + 46 > cdSize || cd.readUInt32LE(pos) !== 0x02014b50) return false;
      const flags = cd.readUInt16LE(pos + 8);
      if (flags & 0x1) return false;   // 加密条目阅读器打不开，不算成功册子
      let compSize = cd.readUInt32LE(pos + 20);
      let uncompSize = cd.readUInt32LE(pos + 24);
      const nameLen = cd.readUInt16LE(pos + 28);
      const extraLen = cd.readUInt16LE(pos + 30);
      const commentLen = cd.readUInt16LE(pos + 32);
      let localOffset = cd.readUInt32LE(pos + 42);
      const entryEnd = pos + 46 + nameLen + extraLen + commentLen;
      if (nameLen < 1 || entryEnd > cdSize) return false;
      const name = cd.subarray(pos + 46, pos + 46 + nameLen);
      // ZIP64 extra（0x0001）：哨兵字段按 uncomp/comp/offset/disk 顺序取 64 位真值
      if (compSize === 0xffffffff || uncompSize === 0xffffffff || localOffset === 0xffffffff) {
        let found = false;
        let ep = pos + 46 + nameLen;
        const extraEnd = ep + extraLen;
        while (ep + 4 <= extraEnd) {
          const id = cd.readUInt16LE(ep), len = cd.readUInt16LE(ep + 2);
          if (ep + 4 + len > extraEnd) return false;
          if (id === 0x0001) {
            let vp = ep + 4;
            const take = () => { if (vp + 8 > ep + 4 + len) return null; const v = u64(cd, vp); vp += 8; return v; };
            if (uncompSize === 0xffffffff) { uncompSize = take(); if (uncompSize === null) return false; }
            if (compSize === 0xffffffff) { compSize = take(); if (compSize === null) return false; }
            if (localOffset === 0xffffffff) { localOffset = take(); if (localOffset === null) return false; }
            found = true;
            break;
          }
          ep += 4 + len;
        }
        if (!found) return false;
      }
      // 本地头：签名 + 文件名与中央目录一致，数据区间完整落在中央目录之前
      const lh = readAt(30, localOffset);
      if (!lh || lh.readUInt32LE(0) !== 0x04034b50) return false;
      const lhNameLen = lh.readUInt16LE(26), lhExtraLen = lh.readUInt16LE(28);
      if (lhNameLen !== nameLen) return false;
      const lhName = readAt(lhNameLen, localOffset + 30);
      if (!lhName || !lhName.equals(name)) return false;
      const dataStart = localOffset + 30 + lhNameLen + lhExtraLen;
      const dataEnd = dataStart + compSize;
      if (dataEnd > cdOffset) return false;   // 数据被截断/越界进中央目录
      intervals.push([localOffset, dataEnd]);
      const nameStr = name.toString('utf-8');
      if (!nameStr.endsWith('/') && CBZ_IMG_RE.test(nameStr)) hasImage = true;
      pos = entryEnd;
    }
    if (pos !== cdSize) return false;   // 中央目录有未解释尾巴 = 结构不一致
    if (!hasImage) return false;   // 只有 ComicInfo.xml 的空壳不算成册
    intervals.sort((a, b) => a[0] - b[0]);
    for (let i = 1; i < intervals.length; i++)
      if (intervals[i][0] < intervals[i - 1][1]) return false;   // 条目区间重叠 = 损坏
    return true;
  } catch (e) { return false; }
  finally { if (fd !== null) { try { fs.closeSync(fd); } catch (e) {} } }
}

// 打包核心：dir 内容平铺进 zip 根（图片在册子第一层，标准 CBZ 布局）+ staging 里的 ComicInfo.xml。
// opts.existsFn / opts.tarFn 供单测注入（不真跑 bsdtar / 不真查磁盘）；默认走真实实现。
// 返回 { ok:true, cbz, skipped } 或 { ok:false, reason }——打包失败抛给调用方按需静默。
// 根目录打包防护（bug hunt P3）：dir 为文件系统根（/、C:\\)时旧实现会
// 把整盘内容 tar 进 cbz 且输出写到根下；调用方另传 opts.forbidDirs（下载
// 目录根/引擎目录根等应用根）一并拒——成册对象必须是某个具体作品目录。
function isForbiddenCbzDir(dir, forbidDirs) {
  const resolved = path.resolve(String(dir || ''));
  if (!path.basename(resolved) || path.parse(resolved).root === resolved) return true;
  const norm = p => {
    let r = path.resolve(String(p));
    try { r = fs.realpathSync(r); } catch (e) {}
    return process.platform === 'win32' || process.platform === 'darwin' ? r.toLowerCase() : r;
  };
  const mine = norm(resolved);
  return (forbidDirs || []).filter(Boolean).some(d => norm(d) === mine);
}

async function makeCbzFromDir(dir, meta = {}, opts = {}) {
  if (isForbiddenCbzDir(dir, opts.forbidDirs)) {
    return { ok: false, reason: '拒绝打包根目录（请选择具体的作品/图集目录成册）' };
  }
  const existsFn = typeof opts.existsFn === 'function'
    ? opts.existsFn
    : (p => { try { return fs.existsSync(p); } catch (e) { return false; } });
  const out = cbzOutPath(dir);
  // 幂等：同名册子已存在且完整（重试场景 / 重复点击成册）直接返回，不重打包。
  // 注入 existsFn 时信任注入（单测 mock）；真实路径验 zip 结构完整性——截断/残缺文件重打包覆盖，不当成功。
  if (existsFn(out) && (typeof opts.existsFn === 'function' || isValidCbzFile(out))) {
    return { ok: true, skipped: true, cbz: out };
  }
  // P2（第五批）：先写同目录临时文件，校验完整后 rename 原子落位——
  // 打包中途崩溃只留 .tmp 残件，目标路径要么是旧完整册子要么不存在，绝无半截冒充成功
  const tmpOut = out + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
  // ComicInfo.xml 写进系统临时目录 staging：不污染原图目录；finally 清理，不留任何临时残留
  const staging = fs.mkdtempSync(path.join(os.tmpdir(), 'keepsake-cbz-'));
  try {
    fs.writeFileSync(path.join(staging, 'ComicInfo.xml'),
      buildComicInfoXml({ ...meta, title: meta.title || path.basename(dir) }));
    // 多 -C 顺序：先把 dir 内容全收进 zip 根，再切到 staging 收 ComicInfo.xml（绝对路径，见文件头）
    const args = ['--format', 'zip', '-c', '-f', tmpOut, '-C', dir, '.', '-C', staging, 'ComicInfo.xml'];
    if (typeof opts.tarFn === 'function') {
      await opts.tarFn({ dir, out, tmpOut, staging, args });   // 注入路径：单测断言参数/staging 状态
    } else {
      // 必须调系统 bsdtar——Git Bash 环境的 GNU tar 在 PATH 里优先且不支持 zip；
      // win 用 System32 绝对路径（同上原因），mac 用 /usr/bin/tar（自带 bsdtar，原生支持 zip）
      const tarExe = process.platform === 'win32'
        ? path.join(process.env.SystemRoot || 'C:/Windows', 'System32', 'tar.exe')
        : '/usr/bin/tar';
      await new Promise((resolve, reject) => {
        const child = procreg.register(spawn(tarExe, args, { windowsHide: process.platform === 'win32' }));
        let err = '';
        // 看门狗：10 分钟超时杀进程防永久挂死。定时器必须及时清除——挂着会让 node 进程
        // 活到超时点（打包失败/进程早退场景下 main 进程退出被无故拖住）
        const watchdog = setTimeout(() => { try { child.kill(); } catch (e) {} reject(new Error('cbz 打包超时')); }, 10 * 60000);
        watchdog.unref();
        const settle = (fn, arg) => { clearTimeout(watchdog); fn(arg); };
        child.stderr.on('data', d => { err = (err + d).slice(-65536); });   // P3 stderr 上限（留尾）
        child.on('error', e => settle(reject, e));
        child.on('close', code => code === 0
          ? settle(resolve)
          : settle(reject, new Error('tar exit ' + code + ' ' + err.slice(0, 100))));
      });
      if (!isValidCbzFile(tmpOut)) throw new Error('打包产物不完整（非有效 zip），已丢弃残件: ' + tmpOut);
    }
    // 原子落位：注入 tarFn 的 mock 不产文件时跳过（真实路径上方已严格校验）
    if (fs.existsSync(tmpOut)) {
      if (!isValidCbzFile(tmpOut)) throw new Error('打包产物不完整（非有效 zip），已丢弃残件: ' + tmpOut);
      fs.renameSync(tmpOut, out);
    }
    return { ok: true, skipped: false, cbz: out };
  } finally {
    try { fs.rmSync(staging, { recursive: true, force: true }); } catch (e) {}
    try { if (fs.existsSync(tmpOut)) fs.unlinkSync(tmpOut); } catch (e) {}   // 失败/异常不留 .tmp 残件
  }
}

module.exports = { CBZ_MIN_IMAGES, CBZ_IMG_RE, pickImageDir, countImagesInDir, cbzOutPath, xmlEsc, buildComicInfoXml, makeCbzFromDir, isValidCbzFile, isForbiddenCbzDir };
