# -*- coding: utf-8 -*-
# fix25d: 收尾 15 处
import io, re

P = 'index.html'
s = io.open(P, encoding='utf-8').read()
edits = [
    # 导航首组漏网：外观 '🎨' → 图标名（渲染器已走 ico()）
    ("['set-appearance', '🎨', '外观', '主题 / 配色']", "['set-appearance', 'palette', '外观', '主题 / 配色']", 1),
    # 拉取模型引用 ×2 + 状态/注释
    ('点「🔄 拉取模型」自动获取', '点「拉取模型」自动获取', 2),
    ("$('aiCfgState').textContent = '🔄 拉取模型中…';", "$('aiCfgState').textContent = '拉取模型中…';", 1),
    ('// 「🔄 拉取模型」：从 OpenAI 兼容端点的 /models 拉取模型列表填充下拉框', '// 「拉取模型」：从 OpenAI 兼容端点的 /models 拉取模型列表填充下拉框', 1),
    # 引擎检查失败重试按钮
    ('onclick="loadEngines()">🔄 重试</button>', 'onclick="loadEngines()">重试</button>', 1),
    # 删帖清单本地文件链接
    ('style="color:var(--acc2)">📁 本地文件</a>', 'style="color:var(--acc2)">本地文件</a>', 1),
    # 关键词过滤 modal 标题
    ("openModal('🏷 关键词过滤 · '", "openModal('关键词过滤 · '", 1),
    # AI 摘要按钮
    ("'summary')\">📋 摘要要点</button>", "'summary')\">摘要要点</button>", 1),
    # 公众号引用
    ('「📥 批量补文章」', '「批量补文章」', 2),
    # 探测失败警示前缀
    ('margin-top:10px\">⚠ \' + esc(card.reason', "margin-top:10px\">' + esc(card.reason", 1),
    # kindIcon：emoji → SVG（5029 ccard-ph innerHTML）
    ("const kindIcon = k => k === 'video' ? '🎥' : k === 'image' ? '🖼️' : '📄';",
     "const kindIcon = k => k === 'video' ? ico('video',15) : k === 'image' ? ico('image',15) : ico('doc',15);", 1),
    # 推荐尝试三卡
    ('<div class="try-name">📰 少数派</div>', '<div class="try-name">' + "'+ico('feed',13)+'" + '少数派</div>', 0),  # 占位，下行单独处理
]
# try-* 三卡是静态 HTML（不能用 ico 函数），内联 svg
edits = [e for e in edits if e[2] != 0]
edits += [
    ('<div class="try-name">📰 少数派</div>', '<div class="try-name"><svg class="ico" style="width:13px;height:13px" aria-hidden="true"><use href="#i-feed"></use></svg> 少数派</div>', 1),
    ('<div class="try-name">🗞️ 阮一峰周刊</div>', '<div class="try-name"><svg class="ico" style="width:13px;height:13px" aria-hidden="true"><use href="#i-feed"></use></svg> 阮一峰周刊</div>', 1),
    ('<div class="try-name">🎬 影视飓风</div>', '<div class="try-name"><svg class="ico" style="width:13px;height:13px" aria-hidden="true"><use href="#i-video"></use></svg> 影视飓风</div>', 1),
    # lpill 图文前缀
    ("f.kind === 'image' ? '🖼' : '📄') + ' 图文</span>'", "f.kind === 'image' ? ico('image',12) : ico('doc',12)) + ' 图文</span>'", 1),
    # 漫画册 toast（textContent 通道，去 emoji）
    ("'📦 已打包漫画册：'", "'已打包漫画册：'", 1),
    # 来源链接前缀
    ('text-decoration:none\">🔗 来源</a>', 'text-decoration:none\">来源</a>', 1),
]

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

pict = re.compile(u'[\U0001F000-\U0001FAFF\u2B00-\u2BFF\uFE0F]')
left = [(i, ''.join(pict.findall(ln)), ln.strip()[:80]) for i, ln in enumerate(s.split('\n'), 1) if pict.findall(ln)]
print('true emoji remaining:', len(left))
for x in left[:10]:
    print(' ', x[0], x[1], '|', x[2])
