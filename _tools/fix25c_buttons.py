# -*- coding: utf-8 -*-
# fix25c: 动作按钮/警示前缀/引用文案 emoji 清除（✓ 单色成功后缀与注释 ★★ 保留）
import io, re

P = 'index.html'
s = io.open(P, encoding='utf-8').read()
edits = []

def rep(old, new, cnt=1):
    edits.append((old, new, cnt))

# A. 动作按钮 emoji（§12：动作按钮禁 emoji）
rep('>📕 打开小红书</button>', '>打开小红书</button>')
rep('>🎵 打开抖音</button>', '>打开抖音</button>')
rep('>⚡ 打开快手</button>', '>打开快手</button>')
rep('>💡 打开知乎</button>', '>打开知乎</button>')
rep(">🔗 打开</button>", '>打开</button>')
rep('>📂 打开文件位置</button>', '>打开文件位置</button>')
rep('>🔄 一键读取并保存登录态</button>', '>一键读取并保存登录态</button>')
rep('>📤 导出</button>', '>导出</button>')
rep('>🔄 拉取模型</button>', '>拉取模型</button>')
rep('点「🔄 拉取模型」自动获取', '点「拉取模型」自动获取')
rep('>📋 复制配置</button>', '>复制配置</button>')
rep('>🚫 撤销已配对的浏览器</button>', '>撤销已配对的浏览器</button>')
rep('>🔄 检查更新</button>', '>检查更新</button>')
rep('>🔄 立即检查</button>', '>立即检查</button>')
rep('onclick="doConfirmAdd()">⚠ 仍要添加</button>', 'onclick="doConfirmAdd()">仍要添加</button>')
rep('title="打开 GitHub 发布页，手动下载安装包">🔗 去 GitHub 下载</span>', 'title="打开 GitHub 发布页，手动下载安装包">去 GitHub 下载</span>')
rep("onclick=\"mcpExportLog()\">📤 导出记录</button>", "onclick=\"mcpExportLog()\">导出记录</button>")
rep("toast('📋 检测到剪贴板链接，已填入——确认后点「归档」');", "toast('检测到剪贴板链接，已填入——确认后点「归档」');")

# B. 安全提示/警示前缀（状态位禁 emoji；样式本身已区分）
rep('>🔒 本地优先：转写模型在本机运行', '>本地优先：转写模型在本机运行')
rep('>🔒 Key 只存本机 ', '>Key 只存本机 ')
rep('<div class="ob-warn">⚠ 浏览器读取 Cookie 时请先', '<div class="ob-warn">浏览器读取 Cookie 时请先')
rep("'⚠ ' + esc(card.reason || '无法解析此链接')", "'' + esc(card.reason || '无法解析此链接')")
rep("strip.textContent = '❓ 无法识别：'", "strip.textContent = '无法识别：'")

# C. 视频号 toast 残余引用
rep('首次使用请在窗口里扫码登录，播放后点【📥 归档】', '首次使用请在窗口里扫码登录，播放后点「归档」')

miss = []
for old, new, cnt in edits:
    n = s.count(old)
    if n != cnt:
        miss.append((n, cnt, old[:70]))
        continue
    s = s.replace(old, new)
io.open(P, 'w', encoding='utf-8', newline='').write(s)
print('MISSED:', len(miss))
for m in miss:
    print('  want=%d got=%d | %s' % (m[1], m[0], m[2]))

# embed_browser.js setTimeout 变体
P2 = 'lib/embed_browser.js'
s2 = io.open(P2, encoding='utf-8').read()
o = "b.textContent = '📥 归档当前内容';"
assert s2.count(o) == 1
s2 = s2.replace(o, "b.textContent = '归档当前内容';")
io.open(P2, 'w', encoding='utf-8', newline='').write(s2)
print('embed done')

# 终盘：真彩色 emoji 剩余（排除单色符号 ✓✕★⤓↵▦•⚠❓ 等）
pict = re.compile(u'[\U0001F000-\U0001FAFF\u2B00-\u2BFF\uFE0F]')
left = []
for i, ln in enumerate(s.split('\n'), 1):
    ms = pict.findall(ln)
    if ms:
        left.append((i, ''.join(ms), ln.strip()[:90]))
print('true emoji remaining:', len(left))
for x in left[:20]:
    print(' ', x[0], x[1], '|', x[2])
