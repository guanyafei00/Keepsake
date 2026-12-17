// S3 B6：MCP 设置与配置片段域迁出（原 main.js 1924-2008 段原样文本，业务零改写）
// 通道：settings:setMcp / mcp:conf / mcp:recent / mcp:page / mcp:clear / mcp:export（6 条）
// 依赖经 configure 惰性解构注入（TDZ 防御：registerIpc 在 main.js 引导尾部才调用）
'use strict';
const fs = require('fs');
const path = require('path');
const { app } = require('electron');
const mcp = require('./mcp');

let _ctx = null;
let _getCtx = null;
function ctx() { return _ctx || (_ctx = _getCtx()); }
function configure(get) { _getCtx = get; }   // 惰性：createWindow 前段 configure 时后段符号未初始化（TDZ），首次 handler 调用才求值

function registerIpc(ipcMain) {
  const { settings, settingsSaveResult, userData, dialog, win } = ctx();

  ipcMain.handle('settings:setMcp', (e, { on }) => settingsSaveResult(settings.set({ mcpOn: !!on }), { on: !!on }));
  // [mcp-confs-pure] 配置生成纯函数（单测抽取本段真跑，勿依赖外层变量）：
  // 同一 stdio 命令，各家格式不同。Codex TOML：JSON.stringify 转义
  // （反斜杠/引号/控制符一并处理，JSON 字符串与 TOML basic string
  // 转义兼容）；Claude Code 命令：单引号包裹防路径含空格/$ 被 shell
  // 拆词或展开，-s user 注册到用户级（所有项目可用，非仅当前目录）。
  // 内嵌单引号转义两套词法不通用：PowerShell 靠 '' 双写，POSIX shell
  // 靠 '\''（闭合-转义-重开）——win32 误用 POSIX 写法时，路径含单
  // 引号（如用户名 O'Brien）命令直接拆词失效。
  function buildMcpConfs(exePath, platform) {
    const exe = String(exePath || '');
    const json = JSON.stringify({ mcpServers: { keepsake: { command: exe, args: [], env: { KEEPSAKE_MCP: '1' } } } }, null, 2);
    const codex = '[mcp_servers.keepsake]\ncommand = ' + JSON.stringify(exe) + '\nargs = []\n\n[mcp_servers.keepsake.env]\nKEEPSAKE_MCP = "1"';
    const isWin = platform === 'win32';
    const quoted = "'" + (isWin ? exe.replace(/'/g, "''") : exe.replace(/'/g, "'\\''")) + "'";
    const claudeCode = 'claude mcp add -s user keepsake -e KEEPSAKE_MCP=1 -- ' + quoted;
    // hint 由 main 产出（平台相关文案只有 main 知道，渲染层读 confs.note
    // 展示在 Claude Code 选项下）：win32 必须提醒用 PowerShell——cmd 里
    // 单引号不起引用作用，粘过去路径含空格必被拆开。
    const note = isWin
      ? '在 PowerShell 里执行这一条命令（不要用 cmd：单引号在 cmd 里不起引用作用，路径含空格会被拆开）；装好后 claude mcp list 应能看到 keepsake：'
      : '在终端执行这一条命令（装好后 claude mcp list 应能看到 keepsake）：';
    return { json, codex, claudeCode, note };
  }
  // [/mcp-confs-pure]
  ipcMain.handle('mcp:conf', () => {
    const exePath = process.execPath;   // 打包态=Keepsake.exe；开发态=electron.exe（配置里带 env KEEPSAKE_MCP=1）
    const confs = buildMcpConfs(exePath, process.platform);
    return { conf: confs.json, confs, exePath, mcpOn: !!settings.get().mcpOn, mcpTools: settings.get().mcpTools || {}, triggerCheck: (settings.get().mcpTools || {}).trigger_check !== false };
  });
  // C6 降级版（2026-12-01 主理人拍板）：设置卡「最近调用」读审计日志尾部。
  // 页化等 AI 总结解锁（U1/U2/U3）落地、调用暴增再立项——现阶段几张行就够。
  ipcMain.handle('mcp:recent', () => {
    try {
      const f = path.join(userData, 'mcp-calls.jsonl');
      let txt = '';
      try {
        const st = fs.statSync(f);
        if (st.size > 64 * 1024) {   // 日志可能长期增长：只尾读 64KB，掐掉开头半行
          const fd = fs.openSync(f, 'r');
          const buf = Buffer.alloc(64 * 1024);
          fs.readSync(fd, buf, 0, buf.length, st.size - buf.length);
          fs.closeSync(fd);
          txt = buf.toString('utf8');
          txt = txt.slice(txt.indexOf('\n') + 1);
        } else txt = fs.readFileSync(f, 'utf8');
      } catch (e) { if (e && e.code === 'ENOENT') return { ok: true, calls: [] }; return { ok: false, calls: [], reason: '调用记录读取失败：' + String((e && e.message) || e) }; }   // P2 仅文件不存在=还没调用过；权限/IO 失败不得谎报空记录
      const calls = txt.trim().split('\n').filter(Boolean).slice(-8)
        .map(l => { try { return JSON.parse(l); } catch (e) { return null; } })
        .filter(Boolean).reverse();   // 最新在前
      return { ok: true, calls };
    } catch (e) { return { ok: false, calls: [], reason: String(e) }; }
  });

  // ===== C6 页化（2026-12-02 主理人拍板）：AI 调用记录完整管理——全量归组 / 清空 / 导出 =====
  // 读取/归组纯函数在 lib/mcp.js（可单测）；>5MB 掐头保留最近部分
  ipcMain.handle('mcp:page', () => {
    try {
      const { calls, truncated } = mcp.readLogSlice(path.join(userData, 'mcp-calls.jsonl'));
      return { ok: true, groups: mcp.groupByDay(calls), total: calls.length, truncated, file: 'mcp-calls.jsonl' };
    } catch (e) { return { ok: false, groups: [], total: 0, truncated: false, reason: String(e) }; }
  });
  ipcMain.handle('mcp:clear', () => {
    try {
      fs.writeFileSync(path.join(userData, 'mcp-calls.jsonl'), '');
      return { ok: true };
    } catch (e) { return { ok: false, reason: String(e) }; }
  });
  ipcMain.handle('mcp:export', async () => {
    try {
      const src = path.join(userData, 'mcp-calls.jsonl');
      if (!fs.existsSync(src) || !fs.statSync(src).size) return { ok: false, reason: '还没有调用记录' };
      const r = await dialog.showSaveDialog(win, {
        title: '导出 AI 调用记录',
        defaultPath: path.join(app.getPath('documents'), `keepsake-mcp-calls-${new Date().toISOString().slice(0, 10)}.jsonl`),
        filters: [{ name: 'JSONL', extensions: ['jsonl'] }],
      });
      if (r.canceled || !r.filePath) return { ok: false, canceled: true };
      fs.copyFileSync(src, r.filePath);
      return { ok: true, path: r.filePath };
    } catch (e) { return { ok: false, reason: String(e) }; }
  });
}

module.exports = { registerIpc, configure };
