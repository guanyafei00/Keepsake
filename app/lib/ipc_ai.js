// S3 B6：AI 文稿后处理域迁出（原 main.js ai:pack / ai:getConfig / ai:saveConfig / ai:fetchModels / ai:run 段原样文本，业务零改写）
// 通道：ai:pack / ai:getConfig / ai:saveConfig / ai:fetchModels / ai:run（5 条）
// aiTextSource/snapFfmpeg/probeDuration 留守 main.js（被主进程多处闭包共用），经 ctx 注入
'use strict';
const fs = require('fs');
const path = require('path');
const secure = require('./secure');
const asr = require('./asr');
const ai = require('./ai');
const procreg = require('./procregistry');

let _ctx = null;
let _getCtx = null;
function ctx() { return _ctx || (_ctx = _getCtx()); }
function configure(get) { _getCtx = get; }   // 惰性：createWindow 前段 configure 时后段符号未初始化（TDZ），首次 handler 调用才求值

function registerIpc(ipcMain) {
  const { win, userData, settings, settingsSaveResult, insideOutDir, stripFileExt, aiTextSource, snapFfmpeg, probeDuration, _engineFetchImpl } = ctx();

  // ===== 发给 AI（2026-11-29 功能⑤，借鉴 Captae share_video 思路 clean-room）：文字稿/原文案/关键帧组装进剪贴板 =====
  ipcMain.handle('ai:pack', async (e, { filePath }) => {
    try {
      filePath = insideOutDir(filePath); if (!filePath || !fs.existsSync(filePath)) return { ok: false, reason: '只允许处理下载目录内的文件' };
      const name = path.basename(filePath);
      const stem = stripFileExt(name);
      const isVid = /\.(mp4|mkv|webm|mov|avi|flv)$/i.test(name);
      const parts = ['# ' + stem, '文件: ' + filePath];
      // 关键帧：视频均分 4 张（-ss 均分点抽帧，复用 buildSnap 的 ffmpeg 通道）；图片直接引用原图
      const frames = [];
      if (isVid && fs.existsSync(snapFfmpeg())) {
        const dur = await probeDuration(filePath);
        const tdir = path.join(userData, 'ai-pack', require('crypto').createHash('md5').update(filePath).digest('hex').slice(0, 12));
        fs.mkdirSync(tdir, { recursive: true });
        for (let i = 0; i < 4; i++) {
          const out = path.join(tdir, 'frame_' + (i + 1) + '.jpg');
          if (!fs.existsSync(out)) {
            const ss = dur ? Math.max(1, Math.floor(dur * (i + 0.5) / 4)) : 1 + i * 10;
            await new Promise(res => {
              const { spawn } = require('child_process');
              const p = procreg.register(spawn(snapFfmpeg(), ['-y', '-ss', String(ss), '-i', filePath, '-frames:v', '1', '-q:v', '4', out], { windowsHide: true }));
              let fin = false; const done = () => { if (!fin) { fin = true; res(); } };
              p.on('close', done); p.on('error', done);
              setTimeout(done, 15000);
            });
          }
          if (fs.existsSync(out)) frames.push(out);
        }
      } else if (/\.(jpe?g|png|webp|gif|bmp)$/i.test(name)) frames.push(filePath);
      if (frames.length) parts.push('关键帧:\n' + frames.map(f => '- ' + f).join('\n') + '\n（能读本地文件的 AI 工具可直接打开这些路径看画面）');
      // 文字稿优先级：同名 .txt（转写产物）→ .srt → 目录 note.md（小红书/X 原文案）→ 同名 .md
      let script = '', scriptSrc = '';
      const _sub = asr.findSubtitle(filePath);
      for (const cand0 of [stripFileExt(filePath) + '.txt', ...(_sub ? [_sub.path] : []), path.join(path.dirname(filePath), 'note.md'), stripFileExt(filePath) + '.md']) {
        // P2 安全②：候选文稿同过 insideOutDir realpath 闸——同名 .txt/note.md
        // 是指向界外的符号链接时不读（否则界外文件内容进剪贴板）
        const cand = insideOutDir(cand0);
        if (!cand) continue;
        try { if (fs.existsSync(cand) && fs.statSync(cand).size > 0) { script = fs.readFileSync(cand, 'utf-8'); scriptSrc = cand; break; } } catch (err) {}
      }
      if (script) parts.push('文字稿/原文（来自 ' + scriptSrc + '）:\n\n' + script.slice(0, 8000));
      else if (isVid) parts.push('（该视频暂无文字稿——在档案抽屉点「本地转写」生成后再发，或让 AI 直接读关键帧路径）');
      const md = parts.join('\n\n');
      require('electron').clipboard.writeText(md);
      return { ok: true, chars: md.length, frames: frames.length, hasScript: !!script };
    } catch (err) { return { ok: false, reason: err.message }; }
  });

  // ===== AI 文稿后处理（BYOK：任意 OpenAI 兼容接口，key 经 safeStorage 加密后存本地 settings.json）=====
  ipcMain.handle('ai:getConfig', () => {
    const c = settings.get();
    return { url: c.aiUrl || '', key: '', hasKey: !!c.aiKey, keyMask: c.aiKey ? '••••••••' : '', model: c.aiModel || '', ready: ai.ready() };
  });
  ipcMain.handle('ai:saveConfig', (e, cfg) => {
    const _k = String(cfg.key || '').trim();
    const _newUrl = String(cfg.url || '').trim();
    // Key 框留空 = 「留空不修改」（placeholder 承诺，2026-12-17 真机踩坑：换 url + 框空曾把已存
    // Key 清掉——框空多因安全回填清屏而非用户删除，误清后徽章还亮着拉取必 401）；要换 Key 填新值覆盖
    const _sr = settings.set({ aiUrl: _newUrl, ...(_k ? { aiKey: secure.encryptSecret(_k) } : {}), aiModel: String(cfg.model || '').trim() });
    if (_sr._saveOk === false) return settingsSaveResult(_sr, { ready: ai.ready() });   // 落盘失败不重配运行时
    const c = settings.get();
    ai.configure({ url: c.aiUrl, key: secure.decryptSecret(c.aiKey), model: c.aiModel });
    return { ok: true, ready: ai.ready() };
  });
  // 拉取模型列表：只读 settings 的 aiUrl/aiKey，避免依赖 CFG 是否最新（ai.js 的 fetchModels 自行处理 GET + 解析 + 兜底）
  ipcMain.handle('ai:fetchModels', () => {
    const s = settings.get();
    // fetchImpl 吃用户/系统代理（DNS 污染域名直连必超时，2026-12-17 真机）；代理未就绪回退裸 fetch
    return ai.fetchModels(s.aiUrl, secure.decryptSecret(s.aiKey), { fetchImpl: _engineFetchImpl || undefined });
  });
  // 对有文本源的条目跑 AI：读转写稿 / note.md / article.md（U1 统一走 aiTextSource），结果存同名 .ai.md
  // 补 insideOutDir 校验（同文件其他文件操作都有，唯独这里漏了 → 越界读写）
  ipcMain.handle('ai:run', async (e, { p, task }) => {
    try {
      // P2 安全组①：先把 p 本身规范化并验界，再段内剥扩展名——旧正则跨段
      // 吞噬可让校验对象（界内 base）与读取对象（界外真实路径）分叉越界读。
      const resolved = insideOutDir(p);
      if (!resolved) return { ok: false, reason: '路径不在下载目录内' };
      const base = stripFileExt(resolved);
      if (!insideOutDir(base)) return { ok: false, reason: '路径不在下载目录内' };
      const src0 = aiTextSource(resolved);
      const src = src0 ? insideOutDir(src0) : null;   // 文本源（同名 txt/note.md/article.md）同样验界，防链接逃逸
      if (!src) return { ok: false, reason: '该内容还没有文本源——视频先点 📝 转写，笔记/文章需归档时保存正文（.md）' };
      const text = fs.readFileSync(src, 'utf-8');
      const out = await ai.run(task, text, { fetchImpl: _engineFetchImpl || undefined });
      const outFile = insideOutDir(base + '.ai.md');
      if (!outFile) return { ok: false, reason: '路径不在下载目录内' };
      fs.writeFileSync(outFile, out);
      if (win && !win.isDestroyed()) win.webContents.send('library:changed');
      return { ok: true, text: out, file: outFile };
    } catch (err) { return { ok: false, reason: String(err.message || err).slice(0, 200) }; }
  });
}

module.exports = { registerIpc, configure };
