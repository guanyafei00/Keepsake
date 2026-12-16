#!/usr/bin/env python3
# S5a：index.html 拆分后批量修正 30 个测试的读源（index.html → 拼接 ui.js/ui.css）
import io, re, os

ROOT = os.path.dirname(os.path.abspath(__file__))
T = os.path.join(ROOT)

def sub(path, old, new, count=1):
    p = os.path.join(T, path)
    s = io.open(p, encoding='utf-8').read()
    if old not in s:
        print('MISS:', path, '|', old[:70]); return False
    s = s.replace(old, new, count)
    io.open(p, 'w', encoding='utf-8', newline='\n').write(s)
    return True

FIX = '+ src(\'app/ui.js\') + src(\'app/ui.css\')   // S5a：index 拆分拼接'
FIXREAD = "+ read('app/ui.js') + read('app/ui.css')   // S5a：index 拆分拼接"
FIXRS = " + require('./hermetic').readSrc(path.join(ROOT, 'app/ui.js')) + require('./hermetic').readSrc(path.join(ROOT, 'app/ui.css'))   // S5a"
FIXRS2 = " + require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'ui.js')) + require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'ui.css'))   // S5a"

n = 0
# —— 模式 A：src()/read() ——
n += sub('test_p2_leak_v045_batch3.js', "const html = src('app/index.html');", "const html = src('app/index.html')" + FIX + ';')
n += sub('test_p2_render_persist_v045_batch4.js', "const idx = src('app/index.html');", "const idx = src('app/index.html')" + FIX + ';')
n += sub('test_p2_engine_ci_v045_batch5.js', "idx = src('app/index.html');", "idx = src('app/index.html')" + FIX + ';')
n += sub('test_p3_batch6_20261212.js', "const html = src('app/index.html');", "const html = src('app/index.html')" + FIX + ';')
n += sub('test_p3_v045_batch6b.js', "const html = src('app/index.html');", "const html = src('app/index.html')" + FIX + ';')
n += sub('test_p3_night_back_20261212.js', "const html = read('app/index.html');", "const html = read('app/index.html')" + FIXREAD + ';')
n += sub('test_reaudit_batch1.js', "const idx = read('app/index.html');", "const idx = read('app/index.html')" + FIXREAD + ';')
n += sub('test_reaudit_batch3.js', "const html = read('app/index.html');", "const html = read('app/index.html')" + FIXREAD + ';', 2)
n += sub('test_p3_batch5.js', "const idx = read('app/index.html');", "const idx = read('app/index.html')" + FIXREAD + ';')
n += sub('test_p2_engine_20261212.js', "const html = read('app/index.html'), main = read('app/main.js'), preload = read('app/preload.js');", "const html = read('app/index.html')" + FIXREAD + ", main = read('app/main.js'), preload = read('app/preload.js');")

# —— 模式 B：hermetic readSrc ——
n += sub('test_p1_v045_batch.js', "const html = require('./hermetic').readSrc(path.join(ROOT, 'app/index.html'));", "const html = require('./hermetic').readSrc(path.join(ROOT, 'app/index.html'))" + FIXRS + ';', 2)
n += sub('test_p2_render_20261212.js', "const html = require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'index.html'));", "const html = require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'index.html'))" + FIXRS2 + ';')
n += sub('test_p2_render_night_20261212.js', "const html = require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'index.html'));", "const html = require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'index.html'))" + FIXRS2 + ';')
n += sub('test_realfix_20261216.js', "const html = require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'index.html'));", "const html = require('./hermetic').readSrc(path.join(__dirname, '..', 'app', 'index.html'))" + FIXRS2 + ';')

# —— 模式 C：readFileSync ——
n += sub('test_engine_speed_notify_20261215.js', "const html = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8');", "const html = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8') + fs.readFileSync(path.join(ROOT, 'app/ui.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'app/ui.css'), 'utf8');   // S5a")
n += sub('test_engine_dl_fix_20261215.js', "const html = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8');", "const html = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8') + fs.readFileSync(path.join(ROOT, 'app/ui.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'app/ui.css'), 'utf8');   // S5a")
n += sub('test_frontend_manual_tasks_20261216.js', "const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8');", "const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.js'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.css'), 'utf8');   // S5a")
n += sub('test_recorded_shapes.js', "const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf-8');", "const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf-8') + fs.readFileSync(path.join(__dirname, '../app/ui.js'), 'utf-8') + fs.readFileSync(path.join(__dirname, '../app/ui.css'), 'utf-8');   // S5a")
n += sub('test_ui_shell_01_09.js', "const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf-8');", "const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf-8') + fs.readFileSync(path.join(__dirname, '../app/ui.js'), 'utf-8') + fs.readFileSync(path.join(__dirname, '../app/ui.css'), 'utf-8');   // S5a")
n += sub('test_ui_10_18.js', "const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf-8');", "const html = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf-8') + fs.readFileSync(path.join(__dirname, '../app/ui.js'), 'utf-8') + fs.readFileSync(path.join(__dirname, '../app/ui.css'), 'utf-8');   // S5a")
n += sub('test_zhihu_bili.js', "const idx = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf-8');", "const idx = fs.readFileSync(path.join(__dirname, '../app/index.html'), 'utf-8') + fs.readFileSync(path.join(__dirname, '../app/ui.js'), 'utf-8');   // S5a")
n += sub('evals_bughunt_frontend.js', "const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8');", "const src = fs.readFileSync(path.join(__dirname, '..', 'app', 'index.html'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.js'), 'utf8') + fs.readFileSync(path.join(__dirname, '..', 'app', 'ui.css'), 'utf8');   // S5a")
n += sub('evals_fullfix_20261214.js', "const idx = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8');", "const idx = fs.readFileSync(path.join(ROOT, 'app/index.html'), 'utf8') + fs.readFileSync(path.join(ROOT, 'app/ui.js'), 'utf8') + fs.readFileSync(path.join(ROOT, 'app/ui.css'), 'utf8');   // S5a")
n += sub('test_main_index_contract.js', "const idx=fs.readFileSync(path.join(root,'app/index.html'),'utf8');", "const idx=fs.readFileSync(path.join(root,'app/index.html'),'utf8')+fs.readFileSync(path.join(root,'app/ui.js'),'utf8')+fs.readFileSync(path.join(root,'app/ui.css'),'utf8');   // S5a")

# —— 模式 D：行内直接 read/src ——
n += sub('test_p1_night_20261212.js', "assert.ok(read('app/index.html').includes(\"querySelector('.eng-tbl')) loadEngines()\")", "assert.ok((read('app/index.html') + read('app/ui.js')).includes(\"querySelector('.eng-tbl')) loadEngines()\")")
n += sub('test_reaudit_batch2.js', "assert.ok(read('app/index.html').includes('需重启生效')", "assert.ok((read('app/index.html') + read('app/ui.js')).includes('需重启生效')")
n += sub('test_review_batch4.js', "assert.ok(/degradedBanner/.test(read('app/index.html')) && /recoverDegradedUi/.test(read('app/index.html'))", "assert.ok(/degradedBanner/.test(read('app/index.html') + read('app/ui.js')) && /recoverDegradedUi/.test(read('app/index.html') + read('app/ui.js'))")
n += sub('test_p2_batch4.js', "src('index.html').includes('r.warning')", "(src('index.html') + src('ui.js')).includes('r.warning')")
n += sub('test_p2_batch4.js', "const idx = src('index.html'), main = src('main.js') + src('lib/ipc_queue.js');   // S3 B4", "const idx = src('index.html') + src('ui.js') + src('ui.css'), main = src('main.js') + src('lib/ipc_queue.js');   // S3 B4+S5a")

# —— 特殊：timeline 的 IDX 指向改 ui.js ——
n += sub('test_timeline.js', "const IDX = path.join(__dirname, '..', 'app', 'index.html');", "const IDX = path.join(__dirname, '..', 'app', 'ui.js');   // S5a：JS 已拆出 index.html")

print('fixed files:', n)
