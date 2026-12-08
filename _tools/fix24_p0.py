# -*- coding: utf-8 -*-
"""P0 批量修改：色值令牌化 + emoji 清除 + knownCount 三态 + 失败 toast 补下一步 (2026-12-08)"""
import io

p = r'D:\WorkBuddy-Workspace\2026-11-09-16-47-23\Keepsake\app\index.html'
s = io.open(p, encoding='utf-8').read()

edits = [
# ---- A. 硬编码色值 -> 令牌 ----
("--sem-warn:#C93400", "--sem-warn:#C93400;\n  --on-acc:#fff", 1),
("--sem-warn:#FF9F0A", "--sem-warn:#FF9F0A;\n  --on-acc:#fff", 1),
("background:var(--acc,#0369A1);color:#fff", "background:var(--acc,#0369A1);color:var(--on-acc)", 4),
('style="color:#e5484d"', 'style="color:var(--sem-err)"', 1),
('<b style="color:#c88a00">未登录</b>', '<b style="color:var(--sem-warn)">未登录</b>', 1),
("var(--danger,#e5484d)", "var(--sem-err)", 2),
# ---- B. emoji 清除（按钮/文案/状态位；设置导航图标语言保留） ----
(">\u2b07 \u5f00\u59cb\u4e0b\u8f7d</button>", ">\u5f00\u59cb\u4e0b\u8f7d</button>", 1),
("${isActive ? '\U0001F7E2' : m.downloaded ? '\u2705' : '\U0001F4E6'}",
 "${isActive ? '<span style=\"color:var(--sem-ok)\">' + ico('check',16) + '</span>' : m.downloaded ? '<span style=\"color:var(--sem-ok)\">' + ico('check',16) + '</span>' : '<span style=\"color:var(--text-tertiary)\">' + ico('box',16) + '</span>'}", 1),
(">\u2715 \u53d6\u6d88</button>", ">\u53d6\u6d88</button>", 1),
(">\u2b07 \u4e0b\u8f7d</button>", ">\u4e0b\u8f7d</button>", 1),
(">\U0001F5D1 \u5220\u9664</button>", ">\u5220\u9664</button>", 1),
(">\U0001F5D1 \u6e05\u7a7a\u8bb0\u5f55</button>", ">\u6e05\u7a7a\u8bb0\u5f55</button>", 1),
(">\u2b07 \u8f6f\u4ef6\u5185\u5b89\u88c5</button>", ">\u8f6f\u4ef6\u5185\u5b89\u88c5</button>", 1),
(">\u2b07 \u66f4\u65b0</button>", ">\u66f4\u65b0</button>", 1),
("${chans.length ? '\u2b06\ufe0f' : '\u2705'}",
 "${chans.length ? '<span style=\"color:var(--sem-warn)\">' + ico('dl',16) + '</span>' : '<span style=\"color:var(--sem-ok)\">' + ico('check',16) + '</span>'}", 1),
("\u2b07 \u65b0\u4e0b\u8f7d\u6293\u5b98\u65b9\u5b57\u5e55", "\u65b0\u4e0b\u8f7d\u6293\u5b98\u65b9\u5b57\u5e55", 1),
("'\u2728 AI \u5185\u5bb9\u52a9\u7406 \u00b7 '", "'AI \u5185\u5bb9\u52a9\u7406 \u00b7 '", 1),
("'\u2728 \u4e13\u9898\u603b\u7ed3 \u00b7 '", "'\u4e13\u9898\u603b\u7ed3 \u00b7 '", 1),
("'\u2705 \u5df2\u767b\u5f55 B \u7ad9' : '\U0001F511 \u767b\u5f55 B \u7ad9'", "'\u5df2\u767b\u5f55 B \u7ad9' : '\u767b\u5f55 B \u7ad9'", 1),
# ---- C. 三态：未检查时 knownCount 未知显 – ----
("\u5df2\u5f52\u6863 ${s.knownCount || 0}",
 "\u5df2\u5f52\u6863 ${s.knownCount == null ? '<span style=\"color:var(--text-tertiary)\">\u2013</span>' : s.knownCount}", 1),
# ---- D. 失败 toast 补下一步 ----
("toast('\u52a0\u5165\u961f\u5217\u5931\u8d25\uff1a' + (err && err.message ? err.message : '\u672a\u77e5\u9519\u8bef'));",
 "toast('\u52a0\u5165\u961f\u5217\u5931\u8d25\uff1a' + (err && err.message ? err.message : '\u672a\u77e5\u9519\u8bef') + '\u2014\u2014\u68c0\u67e5\u94fe\u63a5\u683c\u5f0f\u6216\u7f51\u7edc\u540e\u91cd\u8bd5');", 1),
("toast(r.reason || '\u6253\u5f00\u5931\u8d25')", "toast((r.reason || '\u6253\u5f00\u5931\u8d25') + '\u2014\u2014\u94fe\u63a5\u53ef\u80fd\u5df2\u5931\u6548')", 1),
("toast('\u6253\u5f00\u5931\u8d25\uff1a' + (e && e.message || '\u672a\u77e5\u9519\u8bef'));",
 "toast('\u6253\u5f00\u5931\u8d25\uff1a' + (e && e.message || '\u672a\u77e5\u9519\u8bef') + '\u2014\u2014\u6587\u4ef6\u53ef\u80fd\u5df2\u88ab\u79fb\u52a8\uff0c\u5237\u65b0\u8bd5\u8bd5');", 4),
("toast('\u6253\u5f00\u5931\u8d25\uff1a' + translateError(e && e.message || '\u672a\u77e5\u9519\u8bef'));",
 "toast('\u6253\u5f00\u5931\u8d25\uff1a' + translateError(e && e.message || '\u672a\u77e5\u9519\u8bef') + '\u2014\u2014\u6587\u4ef6\u53ef\u80fd\u5df2\u88ab\u79fb\u52a8\uff0c\u5237\u65b0\u8bd5\u8bd5');", 1),
("toast('\u6e05\u7406\u5931\u8d25\uff1a' + (e && e.message || '\u672a\u77e5\u9519\u8bef'));",
 "toast('\u6e05\u7406\u5931\u8d25\uff1a' + (e && e.message || '\u672a\u77e5\u9519\u8bef') + '\u2014\u2014\u68c0\u67e5\u6587\u4ef6\u662f\u5426\u88ab\u5360\u7528\u540e\u91cd\u8bd5');", 1),
("toast('\u8f6c\u5199\u5931\u8d25\uff1a' + (d.reason || '').slice(0, 80));",
 "toast('\u8f6c\u5199\u5931\u8d25\uff1a' + (d.reason || '').slice(0, 80) + '\u2014\u2014\u53ef\u5728\u8bbe\u7f6e\u91cc\u6362\u6a21\u578b\u540e\u91cd\u8bd5');", 1),
("toast('\u5220\u9664\u5931\u8d25\uff1a' + (r.reason || ''));",
 "toast('\u5220\u9664\u5931\u8d25\uff1a' + (r.reason || '') + '\u2014\u2014\u91cd\u8bd5\u4e00\u6b21\uff0c\u6216\u68c0\u67e5\u6587\u4ef6\u5360\u7528');", 1),
("toast('\u5207\u6362\u5931\u8d25\uff1a' + (r.reason || ''));",
 "toast('\u5207\u6362\u5931\u8d25\uff1a' + (r.reason || '') + '\u2014\u2014\u91cd\u8bd5\u4e00\u6b21');", 1),
("toast('\u4e0b\u8f7d\u5931\u8d25\uff1a' + e.message);",
 "toast('\u4e0b\u8f7d\u5931\u8d25\uff1a' + e.message + '\u2014\u2014\u68c0\u67e5\u7f51\u7edc\u6216\u4ee3\u7406\u540e\u91cd\u8bd5');", 1),
("toast('\u5ffd\u7565\u5931\u8d25');", "toast('\u5ffd\u7565\u5931\u8d25\u2014\u2014\u91cd\u8bd5\u4e00\u6b21');", 1),
("toast('\u5ffd\u7565\u5931\u8d25\uff1a' + translateError(e && e.message));",
 "toast('\u5ffd\u7565\u5931\u8d25\uff1a' + translateError(e && e.message) + '\u2014\u2014\u91cd\u8bd5\u4e00\u6b21');", 1),
("toast('\u89e3\u9664\u5931\u8d25\uff1a' + translateError(e && e.message));",
 "toast('\u89e3\u9664\u5931\u8d25\uff1a' + translateError(e && e.message) + '\u2014\u2014\u91cd\u8bd5\u4e00\u6b21');", 1),
("return toast('\u4fdd\u5b58\u5931\u8d25');", "return toast('\u4fdd\u5b58\u5931\u8d25\u2014\u2014\u68c0\u67e5\u78c1\u76d8\u7a7a\u95f4\u4e0e\u6743\u9650\u540e\u91cd\u8bd5');", 2),
("toast('\u5bfc\u51fa\u5931\u8d25\uff1a' + r.reason);",
 "toast('\u5bfc\u51fa\u5931\u8d25\uff1a' + r.reason + '\u2014\u2014\u68c0\u67e5\u76ee\u6807\u6587\u4ef6\u5939\u6743\u9650');", 1),
("toast('\u5bfc\u5165\u5931\u8d25\uff1a' + (r.reason || ''));",
 "toast('\u5bfc\u5165\u5931\u8d25\uff1a' + (r.reason || '') + '\u2014\u2014\u786e\u8ba4\u662f\u672c\u5e94\u7528\u5bfc\u51fa\u7684 JSON \u6587\u4ef6');", 1),
]

miss = []
for old, new, cnt in edits:
    n = s.count(old)
    if n != cnt:
        miss.append((n, cnt, old[:70]))
        continue
    s = s.replace(old, new)

io.open(p, 'w', encoding='utf-8', newline='').write(s)
print('MISSED:', miss if miss else 'none')
left = sum(s.count(x) for x in ['\u2b07', '\U0001F5D1', '\U0001F511 \u767b\u5f55', '\U0001F7E2', '\u2b06\ufe0f', 'color:#e5484d', 'color:#c88a00', 'color:#fff'])
print('remaining targets:', left)
