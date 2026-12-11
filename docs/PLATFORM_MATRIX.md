# 平台能力矩阵（2.5）

README、Release Notes 与发布预检（`_tools/check_release.js`）以本矩阵为准。
能力变化先改这里，再改文案；不保留「能点、运行时报缺失」的入口。
macOS 安装包分架构分发（不再 universal 合一）：Apple Silicon 选 `-arm64.dmg`，
Intel 选 `-x64.dmg`（「关于本机」看芯片栏）；两包功能一致，仅 Electron 本体架构不同。

| 能力 | Windows | macOS Intel | macOS Apple Silicon |
|---|---|---|---|
| 订阅检查/增量追更 | 支持 | 支持 | 支持 |
| 下载引擎 yt-dlp | 首启下载（官方源+校验） | 首启下载（官方源+校验） | 首启下载（官方源+校验） |
| 下载引擎 gallery-dl | 首启下载（官方源+SHA-256） | 首启下载（Keepsake CI 双架构构建+manifest 校验） | 首启下载（Keepsake CI 双架构构建+manifest 校验） |
| FFmpeg | 首启下载 | 首启下载（双架构静态构建+manifest 校验） | 首启下载（双架构静态构建+manifest 校验） |
| B 站检查探针 bili-probe | 首启下载（Keepsake Release 资产+manifest 校验） | 首启下载（Keepsake CI 构建+manifest 校验） | 首启下载（Keepsake CI 构建+manifest 校验） |
| 本地转写（whisper.cpp） | 支持（首启下载 Keepsake Release 资产+manifest 校验，含 DLL 全集，模型另行下载） | 支持（首启下载 Keepsake CI 构建+manifest 校验，纯 CPU，模型另行下载） | 支持（首启下载 Keepsake CI 构建+manifest 校验，Metal 加速，模型另行下载） |
| 自动更新 | 支持（签名清单） | 支持（签名清单，mac 清单） | 支持（签名清单，mac 清单） |
| MCP（`--mcp` stdio） | 支持 | 支持 | 支持 |
| 浏览器扩展桥 | 支持 | 支持 | 支持 |

## macOS 转写说明（2026-12-11 补齐；此前 2.5 明确降级）

macOS 安装包不含 whisper-cli，首启由 engines_boot 从 Keepsake Release 下载
CI 自建双架构版（whisper-macos-x64/-arm64 + whisper-mac.json，manifest + SHA-256
硬闸，落 `engines/whisper/whisper-cli`）。构建为静态版：Apple Silicon（arm64）
开 Metal 加速且着色器库内嵌单文件（无外部 .metallib 依赖），Intel（x64）纯 CPU。
引擎未就绪时入口保留，
界面提示下载中/失败可重启重试，不出现点击才报缺失的路径。
