# -*- coding: utf-8 -*-
"""fix24 补丁二：修正计数不符的三处替换 + CSS 层 fail 色令牌化"""
import io

p = r'D:\WorkBuddy-Workspace\2026-11-09-16-47-23\Keepsake\app\index.html'
s = io.open(p, encoding='utf-8').read()

edits = [
# openSubLink：只给裸「打开失败」补下一步，reason 版本已具体不动
("toast(r.reason || '打开失败'); }).catch(() => toast('打开失败')); }",
 "toast(r.reason || '打开失败'); }).catch(() => toast('打开失败——链接可能已失效')); }", 1),
# 删除失败 ×2（模型删除 + 文件删除）同一建议适用
("toast('删除失败：' + (r.reason || ''));",
 "toast('删除失败：' + (r.reason || '') + '——重试一次，或检查文件占用');", 2),
# 保存失败 ×3 全部适用
("return toast('保存失败');",
 "return toast('保存失败——检查磁盘空间与权限后重试');", 3),
# CSS 层时间线 fail 色令牌化
(".tl-s.fail { color:#e5484d; } .tl-s.fail .tl-d { background:#e5484d; border-color:#e5484d; }",
 ".tl-s.fail { color:var(--sem-err); } .tl-s.fail .tl-d { background:var(--sem-err); border-color:var(--sem-err); }", 1),
]

miss = []
for old, new, cnt in edits:
    n = s.count(old)
    if n != cnt:
        miss.append((n, cnt, old[:60])); continue
    s = s.replace(old, new)

io.open(p, 'w', encoding='utf-8', newline='').write(s)
print('MISSED:', miss if miss else 'none')
# 终检：渲染层内联硬编码色值应为 0
import re
inline_bad = re.findall(r'style="[^"]*color:\s*#', s)
print('inline hardcoded colors:', len(inline_bad))
