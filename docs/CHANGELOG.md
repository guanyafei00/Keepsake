# Keepsake 更新日志

各版本更新记录统一收在这里，README 只保留当前版本说明。下载安装包请到
[GitHub Releases](https://github.com/guanyafei00/Keepsake/releases)，
始终下最新版（Latest）即可，旧版本仅供查阅记录。

## v0.5.8

AI 链路修复版：AI 请求（拉取模型/摘要/翻译/群组摘要）改走系统代理，治代理网络环境下的「fetch failed」；AI Key「留空不修改」语义修复；报错透出根因细节；待处置「对照」改软件内弹层。详见 [release-notes/v0.5.8.md](release-notes/v0.5.8.md)。

## v0.5.7

紧急修复：订阅检查 P0（r is not defined，0.5.6 每轮检查必失败）+ 5 处静态扫描盲区修复；更新进度条收敛为单条；档案列表改滚动加载可翻全量。详见 [release-notes/v0.5.7.md](release-notes/v0.5.7.md)。

## v0.5.6

存储层 SQLite WAL（首次启动自动迁移，原 JSON 快照保留）、档案库增量扫描、队列调度优化与 7 项队列修复、任务列表增量刷新、主进程与前端拆分重构。
详见 [release-notes/v0.5.6.md](release-notes/v0.5.6.md)。

## v0.5.5

任务页粘贴栏置顶与三按钮恢复、取消任务详情区（错误/已忽略队列条内展开）、博主主页返回钮、AI 接口去重、引擎探测退避重试。
详见 [release-notes/v0.5.5.md](release-notes/v0.5.5.md)。

## v0.5.4

手动下载恢复、收藏夹游客态保号、引擎更新落盘修复、MCP 多客户端配置、浏览器插件随发布页提供。
详见 [release-notes/v0.5.4.md](release-notes/v0.5.4.md)。

## v0.5.3

引擎更新修复、启动卡顿修复、任务详情置顶、设置页默认双栏、网格真等高。
详见 [release-notes/v0.5.3.md](release-notes/v0.5.3.md)。

## v0.5.2

引擎下载提速、三通道国内镜像自动切换、通知统一、模型下载自动换源。
详见 [release-notes/v0.5.2.md](release-notes/v0.5.2.md)。

## v0.5.1

真机修复：引擎 403、Cookie 折叠、设置裁切、网格等高、引擎下载后自动安装。
详见 [release-notes/v0.5.1.md](release-notes/v0.5.1.md)。

## v0.5.0

清单类订阅（收藏夹、稍后再看、播放列表）、媒体库兼容、弹幕转 ASS、界面逐页定版。
详见 [release-notes/v0.5.0.md](release-notes/v0.5.0.md)。

## v0.4.7

界面终稿改版、手动链接修复。详见 [release-notes/v0.4.7.md](release-notes/v0.4.7.md)。

## v0.4.6

订阅与下载可靠性。详见 [release-notes/v0.4.6.md](release-notes/v0.4.6.md)。

## v0.4.5

订阅与下载可靠性。详见 [release-notes/v0.4.5.md](release-notes/v0.4.5.md)。

## v0.4.4

安装包体积优化。详见 [release-notes/v0.4.4.md](release-notes/v0.4.4.md)。

## v0.4.3

文章订阅历史回溯。详见 [release-notes/v0.4.3.md](release-notes/v0.4.3.md)。

## v0.4.2

本地转写。详见 [release-notes/v0.4.2.md](release-notes/v0.4.2.md)。

## v0.4.1

修复数据丢失风险。详见 [release-notes/v0.4.1.md](release-notes/v0.4.1.md)。

## v0.4.0

信任与保管。详见 [release-notes/v0.4.0.md](release-notes/v0.4.0.md)。

## v0.3.15

删帖判定更稳。详见 [release-notes/v0.3.15.md](release-notes/v0.3.15.md)。

## 更早版本（v0.3.1、v0.2.16 等）

v0.3.15 之前的版本记录不在仓库文档内，见
[GitHub Releases](https://github.com/guanyafei00/Keepsake/releases) 对应版本页。
这些是历史记录，不需要下载安装。
