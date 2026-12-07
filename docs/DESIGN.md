# Keepsake UI 设计规则（learn-taste 沉淀）

> 本文档是 v4 交接包 → fix21 全部 UI 修正轮的规则化沉淀：每条规则都来自一次真实的返工或主理人反馈，带理由。
> 修改界面前先读这份；发现新规则时追加到这里并写明出处轮次。
> 方法论来源：《Vibe知识大赏-网页布局篇》、Emil Kowalski《Animations on the Web》体系（经 Captae docs/MOTION.md 实证）、《Refactoring UI》、苹果《 WWDC18 设计流畅交互》、Captae docs/design/README.md。

## 1. 一票否决（不做清单，源自 Captae「不做」+ 实战）

- 不做彩色大底块状态卡；状态色只上小图标、小字、徽章
- 标题旁不挂装饰图标；不用衬线字标题
- 常驻界面不放无限循环动画（加载态 shimmer、忙碌 spinner、回溯不确定进度除外——它们是状态本身）
- 不给 backdrop-filter 做动画；不预防性加 will-change
- 不用 ease-in（起步慢，用户最在意的那一下最迟钝）；退场必须比进场短
- 高频动作（每天上百次：切页、行 hover/选中、菜单高亮）不做动画
- 搜索/筛选/排序触发的内容变化不做进场动画（fix21 审计：卡片 libCardIn 每次筛选重播，已撤）
- 空态不放居中大图标/大数字/虚线手绘框——左对齐紧凑组：粗标题 + 一句描述 + 主按钮

## 2. 刻度（全部有出处）

| 项 | 值 | 出处 |
|---|---|---|
| 正文 | 13px，行高 1.45 | v4 定稿紧凑密度 |
| 页标题 | 15px/600 | Captae design §5（26px 大标题已撤） |
| 元信息 | 12px；框下说明 12.5px | fix16 拍板统一 |
| 行高 | 基准 42px（file-row/ks-row）；media-row 46 含缩略图；queue-row 自适应含进度条 | fix19 拍板归一 |
| 侧栏项 | 32px 高 / 3px 间距 / 9px 内边距 / 7px 圆角；底部工具行同形态 | fix19：上下一段节奏，不上挤下堆 |
| 圆角 | 7px 基准（原型拍板）；网格卡 10px | v4 + fix21 |
| 版心 | 内容区 max-width 1332px（1280 内容 + 2×26 padding）居中；窗口级顶栏工具行不收 | fix20 拍板（Container） |
| 时长 | --dur-1/2/3 = 150/220/320ms；超过 300ms 要说得出理由 | fix21（Emil 课程体系） |
| 缓动 | 进场/位移 --ease-out quint(.23,1,.32,1)；按压缩放 quad；往返/描线 ease-in-out-cubic；进度只 linear | Captae MOTION §1.1 |
| 按压 | 160ms scale(.97)（大卡片 .98） | Captae MOTION §1.2 |
| 悬停 | 120ms ease，只动颜色/背景 | 同上 |
| 数字 | 全局 font-variant-numeric:tabular-nums（fix21 审计升级为 body 级） | Captae §5 |

## 3. 结构规则

- **间距统一先于间距好看**：任何两段 UI 共处一个纵向流，必须共用同一刻度（fix19：侧栏上段 32px/下段 30px 各玩各的 → 统一）
- **一行 vs 一片**：排一行用 flex（宽度听内容），排一片用 grid（等宽严丝合缝）；metric 四格、网格视图用 grid，行内操作用 flex
- **版心纪律**：内容收 1332px，动态宿主（#kpiHost/#optsHost 等挂在 .main 直下的层）必须与 .page 一起收，否则工具条全宽、列表居中错位（fix20 CDP 实测教训）
- **margin 简写会重置钉底**：给已有 margin-top:auto 的元素写 margin:0 8px 会把 auto 冲掉——用 margin:auto 8px 4px（fix19 实测）
- **contextBridge 属性赋值静默无效**：mock window.keepsake.* 不可能成功；测试走真实文件树（settings.json outDir 指过去），不走 mock
- **sticky**：长列表组头吸顶（订阅组头已有）；吸顶层要给实底背景
- **标题两行省略**：网格卡 -webkit-line-clamp:2；行标题单行 ellipsis + title 属性兜底
- **封面**：图片卡 16:10 cover 裁切；object-fit 永远 cover 不 stretch

## 4. 文案规则（主理人反复拍板「字太多」）

- 一屏说明文字 ≤ 2 处；页底脚注只留一句
- 空态描述一句话；操作按钮直接写动作（「粘贴链接」「去添加订阅」）
- hint 不解释 by design 的东西；错误提示说下一步动作，不说原理
- 中文文案不加装饰性引号/书名号；数字用等宽

## 5. 动效预算（按使用频率，Captae MOTION §1.4）

| 频率 | 预算 |
|---|---|
| 每天上百次（切页/hover/选中） | 不动画 |
| 每天几十次（按钮反馈/抽屉开合） | ≤150ms 只动透明度，或 160ms 按压缩放 |
| 偶尔（弹窗/菜单/新任务进列表） | 标准 200-260ms 进 / 150ms 退 |
| 很少（引导/首用） | 可以多讲究，仍不回弹 |

- 只动 transform / opacity（+clip-path）；宽度/高度动画要有理由（低频+子元素少）
- 弹簧 bounce:0 不回弹
- 加载 >300ms 才出现 spinner/shimmer，不闪
- prefers-reduced-motion 与 html[data-motion=reduce] 双保险；玻璃有 reduce 透明度兜底

## 6. 玻璃与表面

- 玻璃只给浮在内容上面的东西（顶栏/侧栏/抽屉/cmdk 四固定面）；内容本身不透明
- 主理人拍板：暗色主题面板用柔和暗灰 #191f26，不用纯黑
- 遮罩浅色主题中灰洗白，暗色压黑

## 7. 竞品对齐基准（Captae sol1560/Captae，AGPL——只看数值与行为，代码 clean-room）

- 它强的：中性纯灰灰阶（无蓝染）、唯一强调色 #007aff、每个动效有实测出处、「不做」清单、DESIGN.md/MOTION.md 沉淀习惯
- **2026-12-07 主人拍板「UI 改动全做」落地记录**：
  - 强调色 #007aff（暗色 #0a84ff）——落地时发现 v4 preview 覆盖层早已是 #007AFF/#0A84FF，旧 `:root` 层同步为一致值（防回退）；教训：改主题前先查覆盖层，`--txt*`/`--acc*`/`--line`/`--panel*` 的真实生效源在「preview.html 终态设计层」
  - 灰阶：v4 层本就是纯中性（#1D1D1F/#6E6E73/#98989D），旧层死值同步清理
  - 投影：--shadow-sm/--shadow/--shadow-lg 加 0.5px 描边环首层（旧变量无映射，真实生效）
  - 遮罩：浅色主题中灰洗白 rgba(140,140,140,.5) 不压黑（v4 层与旧层都改）；暗色保持压黑
  - 引导卡顶部加真实界面微缩片段（纯 HTML/CSS 抽象条，无假数据/emoji/渐变）
- 我们不抄的：侧栏不透明灰（主理人拍板保留玻璃）、13.5px（保 13px 紧凑）、affectUI 组件库（无依赖红线）
