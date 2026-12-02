# Keepsake UI 设计语言评审报告（v2）

**评审对象**：`Keepsake/app/index.html`（v0.3.2 + 本地 22 个未发布 commit）
**评审方法**：① huashu-design 评审手册（critique-guide 六维评分，App UI 权重：功能性/细节执行最重）② ui-ux-pro-max 设计规范库交叉验证（79 风格/192 调色板/119 条 UX 规范/74 字体搭配，本地检索）③ 设计令牌量化审计（audit_tokens.js）④ 8 页面截图走查
**评审日期**：2026-11-25（v2：补 ui-ux-pro-max 规范引用与合规核查）
**技能安装说明**：ui-ux-pro-max 已装到 `~/.workbuddy/skills/ui-ux-pro-max`（上游 nextlevelbuilder/ui-ux-pro-max-skill 的完整资源包，经 npm skillshelf-pack 分发，MIT；GitHub 直连被墙，npm 通道安装）

---

## 总体评分：6.2 / 10（良好档下限）

**分项评分**（v2：功能性 8→7.5，因图标钮语义/次级间距违反 Critical/Medium 规范）：
- 概念/立意：6/10 ——「个人媒体归档」立意清楚，但品牌视觉母题（K 黑方块 logo + 品牌蓝）止步于侧栏，内容层靠 emoji 顶着，母题没有贯穿
- 哲学一致性：5/10 —— 一个产品里三种图标语言并存（emoji/SVG/文字符号），令牌体系存在但约一半组件绕开它直接写裸值
- 视觉层级：7/10 —— 主层级（页头→统计→操作→内容）清楚；次层级因 0.5px 步进字号糊成一团
- 细节执行：5/10 —— **20 种圆角、74 种 padding 组合、22 种字号**，硬伤明确且可量化
- 功能性：7.5/10 —— 入口经多轮收敛，重复入口已清；但 9 个动作钮全是 clickable div（无 button 语义/可访问名）、6 处目标间距 <8px，违反 UX 规范库 Critical/Medium 条目
- 创新性：6/10 —— 订阅主页单入口、归档按主页分组是自己的东西，但视觉表达平淡

**你反复感觉到「样式格式不一样」，审计证明这不是错觉——是系统性的令牌失守。**

---

## ui-ux-pro-max 规范库交叉验证（v2 新增）

用技能内置检索（scripts/search.py）查了字阶/间距/图标语义/空状态/配色五域，结论：**此前令牌审计发现的问题全部有据可依，另新增 3 项此前未覆盖的违规**。

### 规范印证（原发现 → 库内依据）

| 原发现 | 规范库条目（severity） |
|---|---|
| 22 种字号、0.5px 步进 | Typography / Font Size Scale（Medium）：「Use consistent modular scale」规范字阶 **12 14 16 18 24 32**，「Don't: Random font sizes」 |
| 组卡 meta 曾在固定宽度内被硬裁 | Responsive / Text Reflow（**Critical**）：「Don't: Clip text in fixed-width or fixed-height boxes」——已修的那处就是这条，需全面排查同类 |
| 圆角/间距散值 | ux 域要求间距系统化；库内 Touch Spacing（Medium）还给出目标间距下限 8px |
| 空状态文案 | ux / Empty States（Medium）：「Show helpful message and action」——**Keepsake 合规**，两个空态都有引导文案 ✓ |
| 配色 | color 域 productivity 档推荐中性底+单强调色（如 Primary #1E3A5F + Accent #059669）——品牌蓝 #007AFF 路线正确，问题只在 emoji 自带彩色不受控 |

### 新增违规

**1. 图标动作钮全是 clickable div** — 🔴 Critical
- 实测：`.x` 动作钮（📂✕🗑⟳📦）共 9 处，**7 个 div + 2 个 span，0 个 `<button>`**，无可访问名（部分只有 title）
- 规范库 Compact Control Semantics（**Critical**）：「Prefer a button and expose pressed or selected state；Don't: Use a clickable div」
- 修复：全部换 `<button type="button">` + `aria-label`；键盘可达（Tab 聚焦 + Enter 触发）

**2. 点击目标间距不足** — ⚡ Medium
- 实测：`gap:2px/3px/4px` 共 6 处（选项 chips、meta 行内标签等）
- 规范库 Touch Spacing（Medium）：可点目标间距 ≥8px
- 修复：相邻可点元素 gap 提到 ≥8px（纯文本分隔不算）

**3. 小字过密** — ⚡ Medium
- 实测：**45 处字号 <12px**（9/10/10.5/11px），huashu 可读性底线同为「标签 ≥12px」
- 规范库 Typography（High）：正文最小字号有底线；桌面可放宽到 12px 但不能更低
- 修复：10/10.5/11px 全部提到 12px；9px（1 处）删除或并入 12px

---

## 量化审计（问题的实锤）

| 维度 | 令牌体系 | 实际使用 | 结论 |
|---|---|---|---|
| 圆角 | 有 5 个令牌（--r-xs/sm/md/r） | 80 处用了 **20 种取值**，其中约 40% 是裸 px（8px×9、10px×6、7px×6、14px×6、9px×5…） | 令牌守不住，组件各写各的 |
| 字号 | 无字阶令牌 | 135 处 **22 种取值**，10~14px 之间挤了 8 档（10/10.5/11/11.5/12/12.5/13/13.5），相邻档差 0.5px 人眼不可分 | 等于没有字阶 |
| 间距 | 无 | padding 91 处 **74 种组合**，gap 15 种（含 7px、9px、11px、13px 奇数） | 无 4/8pt 网格 |
| 阴影 | 有 --shadow-sm/lg | 33 处中 20 处走令牌 | ✅ 全场最佳 |

---

## 主要问题（按严重度排序）

**1. 三套图标语言并存** — ⚡重要
- 当前：emoji ×215（📡🧹📦⛔🎧📝🔑✨📁）、内联 SVG ×27（仅侧栏/顶栏）、文字符号 ×58（⟳⤓⏸▶✕ℹ›）
- 问题：同一屏三种语言。侧栏是精致线性 SVG，页面里是彩色 emoji（Windows 上是 Segoe UI Emoji 彩色位图，与浅色线性 UI 冲突），操作按钮是 unicode 符号。emoji 自带的红黄绿不受强调色主题控制——切了主题色页面照样花。这也是「AI 味」的最大来源
- 修复：统一为一套线性 SVG（复用侧栏现有风格：24 viewBox、stroke 1.8）。215 处分批推进，先做任务页+订阅主页两个高频页

**2. 订阅归档管理页与订阅主页是两个时代的设计** — ⚡重要
- 当前：⚙管理进去的 rss 页有自己的 4 张统计卡、行式订阅列表、行内 6~8 个 emoji 操作图标（🔗⟳⬇📁⚙✕▶）、pickbox 复选框；而订阅主页是新卡式设计（subgcard + 操作行 + ℹ 抽屉）
- 问题：同一功能两套界面，点一下「⚙管理」像换了个软件
- 修复：rss 页对齐订阅主页语言——统计卡复用 KPI 卡样式、行式列表换 subgcard、行内操作收进 ℹ 抽屉；长期合并两页

**3. 按钮形态至少 6 种** — ⚡重要
- 当前：实心蓝（btn-dl）/ ghost pill（检查下载暂停）/ 灰 pill（展开▼）/ 小 pill（⚙管理）/ 文字链（清空记录、立即检查）/ selbar 文字按钮
- 修复：收敛三态——primary 实心 / secondary 灰底描边 / text 文字链，其余全部归并

**4. 字号无字阶** — 💡优化
- 0.5px 步进（11.5/12.5/13.5/14.5/10.5）全部归并；建议 6 档：12/13/14/16/20/28

**5. 间距无网格** — 💡优化
- 74 种 padding 收敛到 4pt 网格（4/8/12/16/20/24/32），目标 <15 种组合

**6. 任务缩略块与组卡头像两套语言** — 💡优化
- .t-thumb（68×44 方块+引擎角标）vs 组卡 platform-dot 圆点头像 → 统一成一个「平台头像」组件

**7. hint 说明书化** — 💡优化
- 任务页 hint 一行塞 4 条信息 · 连接，密度与 KPI 瘦身方向相反 → 一行一条，长的进 tooltip

---

## 优点（Keep）
- 令牌意识已萌芽：阴影几乎全走令牌，强调色 6 主题切换系统干净
- 信息架构经多轮实战打磨：侧栏三组分区、订阅单入口、KPI 4 卡、按主页归档，功能分区合理
- 设置页双层导航+分组是好的架构（问题只是精细度与主页面不匹配，应该主页面追上来）

---

## 快速修复清单（Quick Wins）
- [ ] 奇数圆角归并：7px/9px/11px → 8px（约 12 处，10 分钟）
- [ ] 0.5px 字号归并：11.5→12、12.5→13、13.5→14、14.5→15（约 40 处，半小时）
- [ ] hint 行字号统一到 12.5px 一档

## 建议施工顺序（v2 按新证据更新）
1. **P0 令牌收敛**（圆角/字阶/间距脚本化替换 + verify 回归）——1 天，收益最大
2. **P0.5 动作钮语义修复**（9 处 div→button + aria-label）——半天，唯一 Critical
3. **P1 图标统一**（任务页+订阅主页 emoji→SVG 先行）——1~2 天，最显眼
4. **P2 按钮三态 + rss 管理页对齐**——1 天
5. **P3 文案/hint 瘦身 + 小字提到 12px + 间距补足 8px**——半天
