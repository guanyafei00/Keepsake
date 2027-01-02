# 平台能力矩阵（2.5）

README、Release Notes 与发布预检（`_tools/check_release.js`）以本矩阵为准。
能力变化先改这里，再改文案；不保留「能点、运行时报缺失」的入口。
macOS 安装包分架构分发（不再 universal 合一）：Apple Silicon 选 `-arm64.dmg`，
Intel 选 `-x64.dmg`（「关于本机」看芯片栏）；两包功能一致，仅 Electron 本体架构不同。

## 转写引擎一览

引擎 id 是设置页与接口里的稳定标识（新增引擎必须在本矩阵、README、
第三方声明三处同时出现，由 `_tools/check_release_surfaces.js` 门禁校验）。

| 引擎 id | 名称 | 类型 | Windows | macOS Intel | macOS Apple Silicon |
|---|---|---|---|---|---|
| `whisper-cpp` | Whisper.cpp（内置，开箱即用） | 随包二进制 | 支持（首启下载 Keepsake Release 资产+manifest 校验，含 DLL 全集，模型另行下载） | 支持（首启下载 Keepsake CI 构建+manifest 校验，纯 CPU，模型另行下载） | 支持（首启下载 Keepsake CI 构建+manifest 校验，Metal 加速，模型另行下载） |
| `faster-whisper` | faster-whisper（Python 插件，按需安装） | Python + CTranslate2 | 支持（需自行 `pip install faster-whisper`，可走 CUDA 加速） | 需自备 Python 环境（探测命令为 `python`，macOS 需自行提供该命令名） | 同左 |
| `sensevoice` | SenseVoice（FunASR，中文优化） | Python + FunASR | 支持（需自行 `pip install funasr torch torchaudio modelscope`） | 同上（需自备 Python 环境） | 同上 |
| `sherpa-onnx` | Sherpa-ONNX（原生运行时，无需 Python） | 原生运行时 `sherpa-onnx` | 支持（运行时按 SHA-256 校验下载，模型另下，CPU；已真机实测） | 运行时为跨平台 WASM 包，理论可用，**尚未在 mac 真机实测** | 同左（未实测） |
| `sherpa-sensevoice` | SenseVoiceSmall + Silero VAD（原生运行时，免 Python） | 原生运行时 `sherpa-onnx` | 支持（运行时与模型分别按 SHA-256 校验下载；已真机实测） | 同上（未实测） | 同上（未实测） |

原生引擎说明：

- `sherpa-onnx` / `sherpa-sensevoice` 共用同一个运行时 `sherpa-onnx`
  （npm 官方包 `sherpa-onnx@2.0.4`，纯 WASM 实现，win/mac × x64/arm64 通吃，
  无 Node ABI 绑定，Electron 升级不必重编）。运行时与模型都在设置页下载，
  按官方 SHA-256 校验，装完即用，不需要 Python 或 PyTorch。
- 打包版 Electron 熔丝关掉了 `ELECTRON_RUN_AS_NODE`，原生引擎改走
  `utilityProcess.fork` 子进程通道，不受该熔丝影响。
- 原生引擎的运行时与模型在设置页可删（删后回落推荐模型，随时可重新下载）。

## 能力矩阵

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
| 插件权限体系（脚本名白名单/越界拒载/权限清单可见/仅随包回退） | 支持（v0.9.2 起） | 支持（v0.9.2 起） | 支持（v0.9.2 起） |

## macOS 转写说明（2026-12-11 补齐；此前 2.5 明确降级）

macOS 安装包不含 whisper-cli，首启由 engines_boot 从 Keepsake Release 下载
CI 自建双架构版（whisper-macos-x64/-arm64 + whisper-mac.json，manifest + SHA-256
硬闸，落 `engines/whisper/whisper-cli`）。构建为静态版：Apple Silicon（arm64）
开 Metal 加速且着色器库内嵌单文件（无外部 .metallib 依赖），Intel（x64）纯 CPU。
引擎未就绪时入口保留，
界面提示下载中/失败可重启重试，不出现点击才报缺失的路径。
