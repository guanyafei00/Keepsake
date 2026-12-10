# Keepsake

订阅式个人媒体归档 / 备份——贴一次主页链接（B站 UP 主 / 推特 / 微博 / Pixiv / Instagram 等 15+ 图视频站，加上 yt-dlp 支持的 1000+ 单链接站点），作者之后新发的内容自动归档。源帖连续多轮检查未再出现时提示，并对照指出本地已存的是哪个文件。媒体文件与登录凭据只存在本机：联网仅限抓取源内容、应用与引擎更新、风控规则同步和你主动配置的 AI 接口，无遥测上报，不用注册 Keepsake 账号。

> Windows 10 / 11 64 位 · macOS（Intel 与 Apple Silicon 合一，见文末说明）

| 巡检总览 | 订阅追更 | 任务队列 | 档案库 |
|:---:|:---:|:---:|:---:|
| ![巡检总览](screenshots/keepsake-guard.png) | ![订阅追更](screenshots/keepsake-subs.png) | ![任务队列](screenshots/keepsake-tasks.png) | ![档案库](screenshots/keepsake-library.png) |

## 为什么是 Keepsake

常见的做法是想要哪条存哪条，Keepsake 是按主页整份留住（Keepsake 意为值得留住的纪念物——源头删了，你的收藏还在）：

- 订阅归档：贴主页链接 → 首次全量回溯历史发布 → 之后自动增量拉新（默认每 10 分钟，可按订阅调整）
- 删帖感知：源帖连续多轮检查未再出现时订阅卡片提示，并对应指出本地已保存的是哪个文件。存下来了，也不是就完了
- 同一主页里图片和视频一起归档
- whisper 离线转写出字幕/文稿，全程不出本机（Windows；macOS 暂不支持本地转写，见[平台能力矩阵](docs/PLATFORM_MATRIX.md)）；要摘要/翻译可以接自备的 API，密钥只存本机
- 档案库列表 / 网格双视图，网格下视频条目直接显示封面；空格键快速预览、← / → 切换，按 UP主 / 站点 / 文件名关键词搜索，一键打开所在文件夹
- 任务队列可控：排队任务可插队，误加的链接可忽略，失败自动退避重试，「完成后暂停」优雅停止
- 引擎状态（yt-dlp / gallery-dl / ffmpeg）直接可见，缺哪个一目了然

## 下载安装

到 [Releases](https://github.com/guanyafei00/Keepsake/releases/latest) 下载：

- **Windows**：`Keepsake.Setup.x.y.z.exe`，双击安装（旧版本可直接覆盖安装，数据保留）
- **macOS**：`Keepsake-x.y.z-universal.dmg`（Intel 与 Apple Silicon 合一），拖入「应用程序」后**右键 →「打开」**——当前版本未做公证，直接双击会被 Gatekeeper 拦
- 应用内更新：更新清单经 Ed25519 签名校验，装好的版本会自动提示升级

## 常用功能

- B 站扫码登录：左下角侧栏点击登录，登录后可下高清
- 其他站点 Cookie：浏览器装扩展「Get cookies.txt LOCALLY」导出 → 设置 → 导入合并
- 本地转写（Windows）：设置里下载转写模型（推荐 Turbo 547MB）→ 任务勾「转写」→ 同目录出 .srt 字幕 + .txt 文稿，全程离线、隐私不出本机。macOS 暂不支持本地转写（明确降级，见[平台能力矩阵](docs/PLATFORM_MATRIX.md)）
- 失败自动重试：连续失败会退避并显示恢复倒计时

## 首次运行说明（联网下载组件）

出于第三方许可证合规（gallery-dl 为 GPL-3.0），Keepsake 安装包不捆绑 gallery-dl 与 FFmpeg，
首次运行时由软件自动从官方发布页下载到本机用户目录（一次性，约 1~2 分钟，视网速）。
不联网完成这一步时，部分站点功能暂不可用，下载完成后自动恢复全功能。

下载内置了多源容错：gallery-dl 取自 Codeberg 官方发布（带 SHA-256 校验），FFmpeg 走 gyan.dev（备选 BtbN），
GitHub 直连不通时自动切国内镜像。若仍失败，重启软件即可重试；也可在设置 →
「从本地文件安装」手动导入已下载的 .exe/.zip。

开发通道的 `gallery-dl-dev`（dev 引擎通道，可选安装）为 Keepsake 项目自建的 PyInstaller 打包：
源码即 [gallery-dl master 分支](https://github.com/mikf/gallery-dl)（构建时点的 master，具体提交见该 dev 版本发布说明），
以 `--onefile` 模式打包为单文件 exe，未修改任何 gallery-dl 源码；对应的官方源码与 GPL-3.0 许可证
见 [gallery-dl 仓库](https://github.com/mikf/gallery-dl)。

## 账号保护与迁移包

- 账号保护：高频风险平台有每日检查预算，达限自动顺延；检查失败触发熔断冷却，
  全日冷却后订阅转观察模式（发现新内容先记录、确认后恢复下载），巡检页可见风险摘要。
  手动绕过冷却需二次确认并记审计日志。
- 迁移包：导出包含订阅、增量基线、删帖记录与来源索引，**不含 AI Key**（新机器到设置重填）、
  不含登录 Cookie；导入前请确认包来源可信。

## 常见问题

| 现象 | 处理 |
|------|------|
| 任务显示「风控限流」 | 等几分钟自动重试；或左下角扫码登录 B 站 |
| 下载的文件在哪 | 完成通知里写了保存路径；档案库每条都能一键打开 |
| 软件关了下载还在吗 | 缩到托盘了，任务继续跑；托盘「退出」才真正停止 |
| 首次打开提示「引擎尚未就绪」 | 等首启组件下载完（见上节，自带国内镜像容错）；反复出现请检查杀毒软件是否拦截 |
| Windows 提示「SmartScreen 已保护」 | 点「更多信息 → 仍要运行」。当前版本无代码签名证书，属正常提示 |
| macOS 提示「无法验证开发者」 | 右键 App →「打开」，或 系统设置 → 隐私与安全性 →「仍要打开」。当前版本未公证，属正常提示 |
| 换电脑搬家 | 下载目录整个拷走 + 导出迁移包在新机导入（AI Key 需重填，见上） |

## 当前版本说明

功能还在持续打磨，可能有 Bug，重要资料请自行备份。

## Roadmap

- 安装包代码签名（消除 Windows SmartScreen 与 macOS Gatekeeper 提示）

## 第三方组件

Keepsake 自身代码采用 MIT 许可证（见 [LICENSE](LICENSE)）；依赖的 yt-dlp / gallery-dl / FFmpeg / whisper.cpp 等
开源组件的许可与分发方式见 [THIRD-PARTY-NOTICES.md](THIRD-PARTY-NOTICES.md)。

---

仅限下载自己有权保存的内容，请遵守各网站服务条款与当地法律。
