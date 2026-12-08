# -*- coding: utf-8 -*-
# fix25: ①设置导航 emoji→SVG(10 新 symbol) ②网格卡接封面快照 ③.paste-box 死 CSS 清理
import io

P = 'index.html'
s = io.open(P, encoding='utf-8').read()
edits = []

def rep(old, new, cnt=1):
    edits.append((old, new, cnt))

# ---------- A. 新增 10 个 SVG symbol（24 viewBox stroke 风格，插在 i-spark 后） ----------
NEW_SYMS = (
    '<symbol id="i-palette" viewBox="0 0 24 24"><path d="M12 3a9 9 0 1 0 .3 18c1.5 0 2-1 1.4-2.1-.7-1.3.2-2.4 1.6-2.4H17a4 4 0 0 0 4-4C21 7.5 17 3 12 3z"/><circle cx="7.5" cy="11" r="1"/><circle cx="10" cy="7.5" r="1"/><circle cx="14.5" cy="7" r="1"/></symbol>'
    '<symbol id="i-gauge" viewBox="0 0 24 24"><path d="M4 15a8 8 0 0 1 16 0"/><path d="M12 15l3.5-3.5"/><path d="M3.5 19h17"/></symbol>'
    '<symbol id="i-window" viewBox="0 0 24 24"><rect x="3" y="4.5" width="18" height="15" rx="2.5"/><path d="M3 9.5h18"/></symbol>'
    '<symbol id="i-key" viewBox="0 0 24 24"><circle cx="8" cy="14" r="4"/><path d="M11 11l8.5-8.5M16.5 5.5l2 2M14 8l2 2"/></symbol>'
    '<symbol id="i-bell" viewBox="0 0 24 24"><path d="M12 4a5.5 5.5 0 0 0-5.5 5.5V13L5 16.5h14L17.5 13V9.5A5.5 5.5 0 0 0 12 4z"/><path d="M9.8 19.5a2.3 2.3 0 0 0 4.4 0"/></symbol>'
    '<symbol id="i-db" viewBox="0 0 24 24"><ellipse cx="12" cy="5.5" rx="7.5" ry="2.5"/><path d="M4.5 5.5v13c0 1.4 3.4 2.5 7.5 2.5s7.5-1.1 7.5-2.5v-13"/><path d="M4.5 12c0 1.4 3.4 2.5 7.5 2.5s7.5-1.1 7.5-2.5"/></symbol>'
    '<symbol id="i-bot" viewBox="0 0 24 24"><rect x="4.5" y="8" width="15" height="10" rx="2.5"/><path d="M12 8V4.5"/><circle cx="12" cy="3.5" r="1"/><circle cx="9" cy="12.5" r="1"/><circle cx="15" cy="12.5" r="1"/><path d="M9.5 15.5h5"/></symbol>'
    '<symbol id="i-up" viewBox="0 0 24 24"><path d="M12 19V5M6 11l6-6 6 6"/></symbol>'
    '<symbol id="i-shield" viewBox="0 0 24 24"><path d="M12 3l7 3v5.5C19 16 16 19.5 12 21c-4-1.5-7-5-7-9.5V6z"/></symbol>'
    '<symbol id="i-wrench" viewBox="0 0 24 24"><path d="M14.7 6.3a4.6 4.6 0 0 0-6.2 5.7L4 16.5a2.1 2.1 0 0 0 3 3l4.5-4.5a4.6 4.6 0 0 0 5.7-6.2l-3.1 3.1-2.5-2.5z"/></symbol>'
)
rep('<symbol id="i-spark" viewBox="0 0 24 24"><path d="M12 3l2.3 5.2 5.7.6-4.3 3.9 1.2 5.6L12 15.6l-4.9 2.7 1.2-5.6L4 8.8l5.7-.6z"/></symbol>\n  </defs></svg>',
    '<symbol id="i-spark" viewBox="0 0 24 24"><path d="M12 3l2.3 5.2 5.7.6-4.3 3.9 1.2 5.6L12 15.6l-4.9 2.7 1.2-5.6L4 8.8l5.7-.6z"/></symbol>\n' + NEW_SYMS + '\n  </defs></svg>', 1)

# ---------- B. SET_GROUPS 数组：emoji → 图标名 ----------
for old, new in [
    ("['set-downloads', '⚙', '下载设置', '保存目录']", "['set-downloads', 'gear', '下载设置', '保存目录']"),
    ("['set-subs', '📥', '订阅追更', '删帖清单']", "['set-subs', 'feed', '订阅追更', '删帖清单']"),
    ("['set-conc', '🚦', '并发与限速', '速度']", "['set-conc', 'gauge', '并发与限速', '速度']"),
    ("['set-notify', '🔔', '通知与常驻', '托盘 / 自启']", "['set-notify', 'bell', '通知与常驻', '托盘 / 自启']"),
    ("['set-update', '⬆️', '软件更新', '版本']", "['set-update', 'up', '软件更新', '版本']"),
    ("['set-strategy', '🛡', '限流策略', '远程规则']", "['set-strategy', 'shield', '限流策略', '远程规则']"),
    ("['set-engines', '🛠', '下载引擎', '引擎更新']", "['set-engines', 'wrench', '下载引擎', '引擎更新']"),
    ("['set-proxy', '🌐', '网络代理', '代理地址']", "['set-proxy', 'globe', '网络代理', '代理地址']"),
    ("['set-cookies', '🔑', 'Cookie 管理', '登录态']", "['set-cookies', 'key', 'Cookie 管理', '登录态']"),
    ("['set-native', '🌏', '本土平台受控浏览', '受控窗口']", "['set-native', 'window', '本土平台受控浏览', '受控窗口']"),
    ("['set-weread', '📖', '公众号追更', '登录状态']", "['set-weread', 'doc', '公众号追更', '登录状态']"),
    ("['set-asr', '📝', '本地转写', 'Whisper']", "['set-asr', 'text', '本地转写', 'Whisper']"),
    ("['set-ai', '✨', 'AI 文稿助理', 'BYOK']", "['set-ai', 'spark', 'AI 文稿助理', 'BYOK']"),
    ("['set-mcp', '🤖', 'AI 助手接入 (MCP)', 'Claude/Cursor']", "['set-mcp', 'bot', 'AI 助手接入 (MCP)', 'Claude/Cursor']"),
    ("['set-bridge', '🔗', '浏览器插件', '配对 / 一键保存']", "['set-bridge', 'link', '浏览器插件', '配对 / 一键保存']"),
    ("['set-data', '💾', '数据安全', '备份迁移']", "['set-data', 'db', '数据安全', '备份迁移']"),
]:
    rep(old, new)

# ---------- C. 导航渲染器：icon 名走 ico()；全部设置 ▦ → box 图标；搜索框撤 🔍 ----------
rep("d.innerHTML = '<span class=\"setIco\">' + icon + '</span>' + esc(name) + '<span class=\"setHint\">' + esc(key) + '</span>';",
    "d.innerHTML = '<span class=\"setIco\">' + ico(icon, 14) + '</span>' + esc(name) + '<span class=\"setHint\">' + esc(key) + '</span>';")
rep("all.innerHTML = '<span class=\"setIco\">▦</span>全部设置';",
    "all.innerHTML = '<span class=\"setIco\">' + ico('box', 14) + '</span>全部设置';")
rep("search.placeholder = '🔍 搜索设置项，如「代理」「转写」';",
    "search.placeholder = '搜索设置项，如「代理」「转写」';")

# ---------- D. h3 静态 emoji → 内联 svg ----------
H3 = [
    ('🎨', 'palette', '外观'),
    ('⚙', 'gear', '下载设置'),
    ('📥', 'feed', '订阅追更'),
    ('🚦', 'gauge', '并发与限速'),
    ('🌏', 'window', '本土平台受控浏览'),
    ('🔑', 'key', 'Cookie 管理'),
    ('📝', 'text', '本地转写'),
    ('🌐', 'globe', '网络代理'),
    ('🔔', 'bell', '通知与常驻'),
    ('💾', 'db', '数据安全'),
    ('✨', 'spark', 'AI 文稿助理'),
    ('🤖', 'bot', 'AI 助手接入 (MCP)'),
    ('🔗', 'link', '浏览器插件'),
    ('⬆️', 'up', '软件更新'),
    ('🛠', 'wrench', '下载引擎'),
    ('📖', 'doc', '公众号追更'),
    ('🛡', 'shield', '限流策略'),
]
for emo, sym, title in H3:
    old = '<h3>' + emo + ' ' + title
    new = '<h3><svg class="ico" style="width:14px;height:14px" aria-hidden="true"><use href="#i-' + sym + '"></use></svg> ' + title
    rep(old, new)

# ---------- D2. 描述里的「点 ✨」过时引用（媒体库按钮已是 SVG spark） ----------
rep('媒体库文件点 ✨ 即可使用', '媒体库文件操作里点 AI 摘要图标即可使用')

# ---------- E. 网格卡接封面快照（P1-7） ----------
rep("""  // 网格卡（瀑布流）：图片 file:// 直链封面 16:10 cover 裁切；视频/文档给类型图标卡；标题两行省略
  const card=it=>{
    const {g,f}=it, stem=f.name.replace(/\\.[^.]+$/, '');
    const thumb=f.kind==='image'
      ?`<img loading="lazy" alt="" src="${localImgUrl(f.path)}" onerror="this.remove()">`
      :`${ico(f.kind==='video'?'video':'doc',26)}`;""",
    """  // 网格卡（瀑布流）：封面 16:10 cover 裁切——图片用自身；视频用归档快照封面（snap.cover 抽帧，P1-7）；
  // 无快照的老数据降级为类型图标卡（§7 数据前提约定）；标题两行省略
  const card=it=>{
    const {g,f}=it, stem=f.name.replace(/\\.[^.]+$/, '');
    const snapCover=f.src&&f.src.snap&&f.src.snap.cover;
    const cover=f.kind==='image'?f.path:(snapCover&&/\\.(jpe?g|png|webp|gif|bmp)$/i.test(snapCover)?snapCover:null);
    const thumb=cover
      ?`<img loading="lazy" alt="" src="${localImgUrl(cover)}" onerror="this.remove()">`
      :`${ico(f.kind==='video'?'video':'doc',26)}`;""")

# ---------- F. 死 CSS .paste-box 清理（标记里无使用点；保留 339 行全局 textarea 规则） ----------
rep("  .paste-box { display:flex; gap:10px; align-items:center; background:var(--panel); border:1px solid var(--line); border-radius:var(--r); padding:12px 14px; transition:border-color .18s ease; }\n"
    "  .paste-box:focus-within { border-color:var(--acc-border); background:#fff; }\n"
    "  .paste-box span { font-size:18px; }\n", "")
rep("  .paste-box textarea { flex:1; font-size:14px; min-height:44px; }\n"
    "  .paste-box input[type=\"text\"] { flex:1; min-width:0; border:none; outline:none; font:inherit; font-size:14px; color:var(--txt); background:transparent; }\n", "")
rep("    .paste-box { flex-wrap:wrap; }\n"
    "    .paste-box .btn-dl { width:100%; justify-content:center; display:flex; }\n", "")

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
left = sum(s.count(x) for x in ['📥', '🚦', '🔔', '⬆️', '🛡', '🛠', '🌐', '🔑', '🌏', '📖', '📝', '✨', '🤖', '💾', '🎨', '⬆', 'paste-box'])
print('leftover target emoji / paste-box refs:', left)
