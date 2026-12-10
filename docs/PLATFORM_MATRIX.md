# 平台能力矩阵（2.5）

README、Release Notes 与发布预检（`_tools/check_release.js`）以本矩阵为准。
能力变化先改这里，再改文案；不保留「能点、运行时报缺失」的入口。

| 能力 | Windows | macOS Intel | macOS Apple Silicon |
|---|---|---|---|
| 订阅检查/增量追更 | 支持 | 支持 | 支持 |
| 下载引擎 yt-dlp | 随包分发 | 首启下载（官方源+校验） | 首启下载（官方源+校验） |
| 下载引擎 gallery-dl | 首启下载（官方源+SHA-256） | 首启下载（Keepsake CI 双架构构建+manifest 校验） | 首启下载（Keepsake CI 双架构构建+manifest 校验） |
| FFmpeg | 首启下载 | 首启下载（双架构静态构建+manifest 校验） | 首启下载（双架构静态构建+manifest 校验） |
| B 站检查探针 bili-probe | 随包分发 | 首启下载（Keepsake CI 构建+manifest 校验） | 首启下载（Keepsake CI 构建+manifest 校验） |
| 本地转写（whisper.cpp） | 支持（随包 whisper-cli，模型另行下载） | **暂不支持（明确降级，见下）** | **暂不支持（明确降级，见下）** |
| 自动更新 | 支持（签名清单） | 支持（签名清单，mac 清单） | 支持（签名清单，mac 清单） |
| MCP（`--mcp` stdio） | 支持 | 支持 | 支持 |
| 浏览器扩展桥 | 支持 | 支持 | 支持 |

## macOS 转写降级说明（2.5 拍板：明确降级，不假装可用）

当前 macOS 安装包**不含 whisper-cli**，首启下载链也不提供 mac 版转写引擎，
因此 macOS 上本地转写**不可用**：转写入口应隐藏或禁用并注明「macOS 暂不支持本地转写」，
不得出现点击后才报「whisper-cli 缺失」的路径。Windows 转写不受影响。
补齐 mac 转写（Intel/Apple Silicon 双架构 whisper + manifest + SHA-256 + 首启下载链）
为后续专项；落地时先更新本矩阵，再开放入口与文案。

> 应用内入口的隐藏/禁用属渲染层改动（`app/index.html`/`app/lib/asr.js`），
> 本矩阵与 README 先行声明，代码侧配合项见修复简报 2.5 报告。
