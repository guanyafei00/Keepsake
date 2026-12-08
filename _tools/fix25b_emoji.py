# -*- coding: utf-8 -*-
# fix25b: 按钮/状态位/引用文案 emoji 清除 + cmdk/站点图标换 SVG + 4 新 symbol + 受控浏览器注入按钮
import io

P = 'index.html'
s = io.open(P, encoding='utf-8').read()
edits = []

def rep(old, new, cnt=1):
    edits.append((old, new, cnt))

# ---------- 新增 4 个 symbol（moon/sun/auto/sync，cmdk 主题与重扫用） ----------
NEW_SYMS = (
    '<symbol id="i-moon" viewBox="0 0 24 24"><path d="M20 14.5A8 8 0 0 1 9.5 4a8 8 0 1 0 10.5 10.5z"/></symbol>'
    '<symbol id="i-sun" viewBox="0 0 24 24"><circle cx="12" cy="12" r="4"/><path d="M12 2.5v2M12 19.5v2M2.5 12h2M19.5 12h2M5 5l1.4 1.4M17.6 17.6L19 19M19 5l-1.4 1.4M6.4 17.6L5 19"/></symbol>'
    '<symbol id="i-auto" viewBox="0 0 24 24"><circle cx="12" cy="12" r="8"/><path d="M12 4v16"/></symbol>'
    '<symbol id="i-sync" viewBox="0 0 24 24"><path d="M20 12a8 8 0 1 1-2.34-5.66"/><path d="M20 4v4h-4"/></symbol>'
)
rep('<symbol id="i-wrench" viewBox="0 0 24 24"><path d="M14.7 6.3a4.6 4.6 0 0 0-6.2 5.7L4 16.5a2.1 2.1 0 0 0 3 3l4.5-4.5a4.6 4.6 0 0 0 5.7-6.2l-3.1 3.1-2.5-2.5z"/></symbol>',
    '<symbol id="i-wrench" viewBox="0 0 24 24"><path d="M14.7 6.3a4.6 4.6 0 0 0-6.2 5.7L4 16.5a2.1 2.1 0 0 0 3 3l4.5-4.5a4.6 4.6 0 0 0 5.7-6.2l-3.1 3.1-2.5-2.5z"/></symbol>' + NEW_SYMS)

# ---------- A. 按钮 emoji ----------
rep('>💾 保存</button>', '>保存</button>', 7)
rep('>📥 导入 cookies.txt</button>', '>导入 cookies.txt</button>')
rep('onclick="doImport()">📥 导入</button>', 'onclick="doImport()">导入</button>')
rep('>📥 从本地文件安装</button>', '>从本地文件安装</button>')
rep('>🔑 生成配对码</button>', '>生成配对码</button>')
rep('wereadLoginFlow()">🔑 扫码登录</button>', 'wereadLoginFlow()">扫码登录</button>')
rep("st.expired ? '🔑 重新扫码登录' : '🔑 扫码登录'", "st.expired ? '重新扫码登录' : '扫码登录'")
rep('>🌐 翻译成中文</button>', '>翻译成中文</button>')
rep('>🎨 Pixiv 授权（一次性）</button>', '>Pixiv 授权（一次性）</button>')
rep(' 📝 新下载自动转写（下载完成即后台转写出字幕和文稿）', ' 新下载自动转写（下载完成即后台转写出字幕和文稿）')

# ---------- B. 引用 UI 图标的正文（图标均已无 emoji/或为 SVG） ----------
rep('媒体库点 📝 随时可单独转写', '媒体库文件操作里点转写图标即可单独转写')
rep('媒体库点 🤖 随时可单独总结', '媒体库文件操作里点 AI 摘要图标即可单独总结')
rep('下载任务勾「📝 转写」或媒体库点 📝 即可生成', '下载任务勾「转写」或媒体库文件操作里点转写图标即可生成')
rep("steps.textContent='浏览笔记 → 点窗口内「📥 归档」→ 在任务队列查看。登录态仅存本机。'",
    "steps.textContent='浏览笔记 → 点窗口内「归档」→ 在任务队列查看。登录态仅存本机。'")
rep('点窗口内 <b>📥 归档当前内容</b> 按钮', '点窗口内 <b>归档当前内容</b> 按钮')
rep('播放后点窗口内【📥 归档】即可保存', "播放后点窗口内「归档」即可保存")
rep('打开笔记页后点【📥 归档】即可保存', "打开笔记页后点「归档」即可保存")
rep('播放后点【📥 归档】或直接回粘贴框加链接', "播放后点「归档」或直接回粘贴框加链接")
rep('建议先登录，播放后点【📥 归档】或直接回粘贴框加链接', "建议先登录，播放后点「归档」或直接回粘贴框加链接")
rep('单个订阅还可在「⚙ 订阅设置」里设', '单个订阅还可在「订阅设置」里设')

# ---------- C. 状态位 emoji ----------
rep('<span class="chip2">🌐 ${esc(d)', '<span class="chip2">${esc(d)')
rep("if (s.state === 'running') return ' · 🌐 ' + esc(s.note", "if (s.state === 'running') return ' · ' + esc(s.note")
rep("' · 🌐 完成（'", "' · 完成（'")
rep("' · 🌐 <span style=\"color:var(--red)\">失败：'", "' · <span style=\"color:var(--red)\">失败：'")
rep("openModal('⚙ 订阅设置 · ' + s.name", "openModal('订阅设置 · ' + s.name")

# ---------- D. siteIcon：emoji → SVG ----------
rep("const siteIcon = s => s === 'bilibili' ? '📺' : s === 'youtube' ? '▶️' : s === 'article' ? '📄' : s === '未分类' ? '📦' : '🌐';",
    "const siteIcon = s => s === 'bilibili' ? ico('video',14) : s === 'youtube' ? ico('play',14) : s === 'article' ? ico('doc',14) : s === '未分类' ? ico('box',14) : ico('globe',14);")

# ---------- E. cmdk CK_ICONS：emoji → SVG ----------
rep("""const CK_ICONS = {
  tasks: '⏬', rss: '🔗', lib: '📁', strategy: '🛡', settings: '⚙',
  paste: '🔗', sub: '📡', moon: '🌙', sun: '☀️', auto: '🌗', rescan: '🔄', rules: '🛡'
};""",
    """const CK_ICONS = {
  tasks: 'dl', rss: 'feed', lib: 'folder-open', strategy: 'shield', settings: 'gear',
  paste: 'link', sub: 'feed', moon: 'moon', sun: 'sun', auto: 'auto', rescan: 'sync', rules: 'shield'
};""")
rep("<span class=\"ck-ic\">${CK_ICONS[a.ic] || '•'}</span>",
    "<span class=\"ck-ic\">${CK_ICONS[a.ic] ? ico(CK_ICONS[a.ic], 14) : '•'}</span>")

miss = []
for old, new, cnt in edits:
    n = s.count(old)
    if n != cnt:
        miss.append((n, cnt, old[:70].replace('\n', '\\n')))
        continue
    s = s.replace(old, new)

io.open(P, 'w', encoding='utf-8', newline='').write(s)
print('MISSED:', len(miss))
for m in miss:
    print('  want=%d got=%d | %s' % (m[1], m[0], m[2]))

# ---------- F. 受控浏览器注入按钮（embed_browser.js） ----------
P2 = 'lib/embed_browser.js'
s2 = io.open(P2, encoding='utf-8').read()
e2 = [
    ("btn.textContent = '📥 归档当前内容';", "btn.textContent = '归档当前内容';", 2),
    ("「📥 归档当前内容」按钮", "「归档当前内容」按钮", 1),
]
m2 = []
for old, new, cnt in e2:
    n = s2.count(old)
    if n != cnt:
        m2.append((n, cnt, old[:60])); continue
    s2 = s2.replace(old, new)
io.open(P2, 'w', encoding='utf-8', newline='').write(s2)
print('embed MISSED:', m2 if m2 else 'none')

# ---------- 全文件 emoji 总盘（ pictographic ranges ） ----------
import re
pict = re.compile(u'[\U0001F000-\U0001FAFF\u2600-\u27BF\u2B00-\u2BFF\uFE0F]')
left = {}
for i, ln in enumerate(s.split('\n'), 1):
    ms = pict.findall(ln)
    if ms:
        left.setdefault(i, ''.join(ms))
print('remaining pictograph lines:', len(left))
for k in list(left)[:20]:
    print(' ', k, left[k])
