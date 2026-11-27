# Keepsake UI v4 交接包

把整个文件夹（或打包 zip）交给实施 Keepsake 的 agent 即可。建议开场白：先发 `AGENT_BRIEF.md` 全文，再把本文件夹作为附件/工作目录给它。

## 文件清单

| 文件 | 给谁 | 用途 |
|---|---|---|
| `AGENT_BRIEF.md` | 实施 agent | 可直接粘贴的任务书：目标、红线、实施顺序、验收方式 |
| `DESIGN_SPEC.md` | 实施 agent（为准） | 定稿规格：令牌、侧栏、卡片四态、删帖三层、源地址图标、平台适配、数据前提 |
| `tokens-v4.css` | 实施 agent | 令牌增补片段，基于 v0.3.5 现有变量名，只加不改 |
| `img/*.webp` | 参考 | 成品目标图与结构参考图（见下） |

## 参考图说明

- `home-win-final.webp` —— **Win 成品目标**：最终侧栏顺序 + 紧凑密度，以这张为准；
- `home-mac.webp` —— Mac 版原型（同一设计的 macOS 外壳）；
- `home-compact-density.webp` —— 密度参照（字号/卡片大小的实际观感）；
- `card-states.webp` —— 订阅卡四态规格（正常 / 回溯中 / 冷却中 / 有删帖+已暂停）；
- `deleted-compare.webp` —— 源头对比弹层（删帖「证据层」）；
- `source-icon.webp` —— 源地址小图标在卡片与抽屉中的位置；
- `tasks-structure.webp`、`library-structure.webp`、`strategy-settings-structure.webp` —— 旧配色（深绿）渲染，**只看结构与信息层级**，配色一律以 `DESIGN_SPEC.md` 令牌为准。

注：参考图为 AI 生成，个别小字有渲染瑕疵（如「仅文件名」被画糊），以规格文字为准。

## 定稿要点（一句话版）

苹果设计语言 + 紧凑密度；侧栏三视图同栏（订阅主页 → 手动保存 → 仅文件名）；订阅卡保留追更/查看/删帖徽章/回溯进度，低频项进抽屉；删帖可点开对比源头快照与本地存档；源地址全站统一为小图标、点击系统浏览器打开；Win 只换外壳层（标题栏/Mica/字体/圆角），组件与 Mac 共用。
