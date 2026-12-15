# 第三方组件声明（THIRD-PARTY NOTICES）

Keepsake 调用或分发以下开源组件，各组件归其原作者所有。本文件按**分发方式**列明：
随包分发 / 首启下载 / Release 资产，版本与哈希见 [docs/BINARIES.md](docs/BINARIES.md)
与 Release 的 `binary-manifest.json`。Keepsake 主程序采用 MIT 许可证（见 `LICENSE`），
与各引擎之间仅为命令行参数级数据交换与独立进程调用（mere aggregation）。

## 随包分发

| 组件 | 平台 | 许可证 | 源码 / 上游 |
|---|---|---|---|
| Electron | Win / mac | MIT | https://github.com/electron/electron |
| Node.js（Electron 内置） | Win / mac | MIT | https://github.com/nodejs/node |
| @mozilla/readability | Win / mac（ASAR 内） | Apache-2.0 | https://github.com/mozilla/readability |
| Geist 字体（Geist-Variable.woff2） | Win / mac（ASAR 内） | SIL OFL 1.1 | https://github.com/vercel/geist-font |
| yt-dlp（yt-dlp.exe） | Win | The Unlicense | https://github.com/yt-dlp/yt-dlp |
| whisper.cpp（whisper-cli.exe + ggml/whisper DLL） | Win | MIT，© The ggml authors | https://github.com/ggml-org/whisper.cpp |
| bili-probe.exe（Keepsake 自研探针） | Win | MIT（Keepsake） | 本仓库 `app/tools/bili_probe.py` |

macOS 安装包不含任何引擎二进制（yt-dlp/gallery-dl/ffmpeg/bili-probe/whisper 均首启下载），
见 [docs/PLATFORM_MATRIX.md](docs/PLATFORM_MATRIX.md)。

## 首启下载（不随包，下载到用户目录）

| 组件 | 平台 | 许可证 | 来源与校验 |
|---|---|---|---|
| gallery-dl | Win | GPL-3.0 | Codeberg 官方发布，SHA-256 校验；源码 https://codeberg.org/mikf/gallery-dl |
| gallery-dl-macos-x64 / arm64 | mac Intel / Apple Silicon | GPL-3.0 | Keepsake CI 自上游锁定 tag 以 PyInstaller 构建（未改源码），Release 资产 + manifest SHA-256 校验；对应源码 https://codeberg.org/mikf/gallery-dl |
| FFmpeg | Win | LGPL-2.1+ / GPL（依构建分支，含 GPL 组件时整体按 GPL） | gyan.dev（备选 BtbN）；源码 https://github.com/FFmpeg/FFmpeg |
| ffmpeg-macos-x64 / arm64 | mac Intel / Apple Silicon | GPL-3.0 | eugeneware/ffmpeg-static 静态构建原样转发，manifest SHA-256 校验；源码 https://github.com/FFmpeg/FFmpeg |
| yt-dlp | mac | The Unlicense | 官方发布；源码 https://github.com/yt-dlp/yt-dlp |
| bili-probe-macos-x64 / arm64 | mac Intel / Apple Silicon | MIT（Keepsake） | Keepsake CI 自本仓库 `app/tools/bili_probe.py` 构建，manifest SHA-256 校验 |
| whisper-macos-x64 / arm64 | mac Intel / Apple Silicon | MIT，© The ggml authors | Keepsake CI 自 whisper.cpp 官方锁定 tag 构建（静态版；arm64 Metal 加速、x64 纯 CPU），Release 资产 + manifest SHA-256 校验；源码 https://github.com/ggml-org/whisper.cpp |
| Whisper 模型（用户自选下载） | Win / mac | MIT（模型权重，ggerganov/whisper.cpp） | HuggingFace / 镜像，用户主动触发下载 |

## Release 资产

mac 引擎资产（gallery-dl/ffmpeg/bili-probe/whisper 双架构 + 各 manifest + `binary-manifest.json`）
由 Keepsake CI 构建/转发并挂在 GitHub Release 上，逐项版本/来源/构建方式/SHA-256/许可证
见 `binary-manifest.json`。gallery-dl 为 GPL-3.0：其完整对应源码可从上游仓库对应 tag 获取
（源码要约），Keepsake 不修改 gallery-dl 源码。

开发通道 `gallery-dl-dev`（可选）为 Keepsake 自建 PyInstaller 打包，源码即 gallery-dl
master 分支（具体提交见该 dev 版本发布说明），未修改源码，GPL-3.0 义务同上。

## 许可证全文

- GPL-3.0：https://www.gnu.org/licenses/gpl-3.0.html
- LGPL-2.1：https://www.gnu.org/licenses/old-licenses/lgpl-2.1.html
- Apache-2.0（@mozilla/readability）：https://www.apache.org/licenses/LICENSE-2.0
- SIL OFL 1.1（Geist）：https://openfontlicense.org/
- MIT（Electron / Node.js / whisper.cpp 等）：随各组件源码仓库分发
- The Unlicense（yt-dlp）：https://unlicense.org/

---

© 各组件原作者。Keepsake 主程序 © 2026 Keepsake Author。
