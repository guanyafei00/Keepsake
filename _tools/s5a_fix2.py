#!/usr/bin/python3
# S5a 修补第二轮：分号出注释 / 吞码行 / audit / timeline / bughunt
import io, re, os, glob

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
os.chdir(ROOT)

# 1) 两个吞码行整行重写
fixes = [
    ('_tools/test_reaudit_batch1.js',
     "    const idx = read('app/index.html')+ read('app/ui.js') + read('app/ui.css')   // S5a：index 拆分拼接; const main = read('app/main.js') + read('app/lib/ipc_settings.js');",
     "    const idx = read('app/index.html') + read('app/ui.js') + read('app/ui.css');   // S5a：index 拆分拼接\n    const main = read('app/main.js') + read('app/lib/ipc_settings.js');"),
    ('_tools/test_p2_engine_20261212.js',
     "      const html = read('app/index.html')+ read('app/ui.js') + read('app/ui.css')   // S5a：index 拆分拼接, main = read('app/main.js'), preload = read('app/preload.js');",
     "      const html = read('app/index.html') + read('app/ui.js') + read('app/ui.css');   // S5a：index 拆分拼接\n      const main = read('app/main.js'), preload = read('app/preload.js');"),
]
for p, old, new in fixes:
    s = io.open(p, encoding='utf-8').read()
    assert old in s, 'MISS吞码行: ' + p
    io.open(p, 'w', encoding='utf-8', newline='\n').write(s.replace(old, new))
    print('OK 吞码行:', p)

# 2) 全局：注释内行尾分号移出（防 ASI 陷阱：下一行 ( 或 [ 开头时表达式被续接）
n = 0
for f in glob.glob('_tools/*.js') + glob.glob('app/test/*.js'):
    s = io.open(f, encoding='utf-8').read()
    s2 = re.sub(r"(// S5a[^\n\r]*?);(\r?\n)", r"; \1\2", s)
    s2 = re.sub(r"(// S5a[^\n\r]*?);(\r?\n)", r"; \1\2", s2)   # 二次兜底
    if s2 != s:
        io.open(f, 'w', encoding='utf-8', newline='\n').write(s2)
        n += 1
print('分号修正文件数:', n)

# 3) audit_design_v2.js：CSS 审计源改 ui.css
p = '_tools/audit_design_v2.js'
s = io.open(p, encoding='utf-8').read()
s = s.replace("// 用法：node _tools/audit_design_v2.js [app/index.html 路径]",
              "// 用法：node _tools/audit_design_v2.js [app/ui.css 路径]   // S5a：CSS 已拆出 index.html")
s = s.replace("const FILE = process.argv[2] || path.join(__dirname, '../app/index.html');",
              "const FILE = process.argv[2] || path.join(__dirname, '../app/ui.css');   // S5a：CSS 已拆出 index.html")
io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
print('OK audit_design_v2')

# 4) timeline:77 CSS 断言 → 读 ui.css
p = '_tools/test_timeline.js'
s = io.open(p, encoding='utf-8').read()
old = "t('skip CSS 存在', /\\.tl-s\\.skip/.test(src));"
if old not in s:
    print('MISS timeline skip CSS 行')
else:
    s = s.replace(old, "t('skip CSS 存在', /\\.tl-s\\.skip/.test(fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.css'), 'utf8')));   // S5a：CSS 已拆出")
    io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
    print('OK timeline')

# 5) bughunt：handler 提取只取 HTML 部分（防 ui.js 模板串被误抽）
p = '_tools/evals_bughunt_frontend.js'
s = io.open(p, encoding='utf-8').read()
old8 = "const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.js'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.css'), 'utf8');   // S5a"
if old8 in s:
    s = s.replace(old8, "const _html = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8');\nconst src = _html + fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.js'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.css'), 'utf8');   // S5a")
    old2 = "const staticHtml = src.slice(0, src.indexOf('<script>'));"
    assert old2 in s, 'MISS bughunt staticHtml'
    s = s.replace(old2, "const staticHtml = _html;   // S5a：HTML 部分即 index.html 原文（ui.js/ui.css 拼接源里模板串会被误抽）")
    io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
    print('OK bughunt')
else:
    print('MISS bughunt 读源行')
