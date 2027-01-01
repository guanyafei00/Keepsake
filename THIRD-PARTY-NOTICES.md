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
| 转写引擎脚本 `asr_sherpa_onnx.js`（原生引擎驱动，随包投放 `asr_plugins/`） | Win / mac | MIT（Keepsake） | 本仓库 `app/resources/asr_plugins/asr_sherpa_onnx.js` |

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

## 转写引擎（引擎 id 与许可逐项对应）

引擎 id 是设置页与接口里的稳定标识；下表与 [docs/PLATFORM_MATRIX.md](docs/PLATFORM_MATRIX.md)
的引擎一览表、README 的转写教程三处一致（由 `_tools/check_release_surfaces.js` 门禁校验）。

| 引擎 id | 名称 | 类型 | 许可证 | 来源 |
|---|---|---|---|---|
| `whisper-cpp` | Whisper.cpp（内置，开箱即用） | 随包二进制（Win）/ 首启下载（mac） | MIT，© The ggml authors | https://github.com/ggml-org/whisper.cpp |
| `faster-whisper` | faster-whisper（Python 插件） | Python + CTranslate2 | MIT | https://github.com/SYSTRAN/faster-whisper（模型权重 MIT，用户自选下载） |
| `sensevoice` | SenseVoice（FunASR，中文优化） | Python + FunASR | MIT（FunASR 代码）；模型权重走 FunASR 模型协议（可商用，**要求署名**） | FunASR https://github.com/modelscope/FunASR ；权重经 ModelScope 拉取 `iic/SenseVoiceSmall` 与 `fsmn-vad` |
| `sherpa-onnx` | Sherpa-ONNX（原生运行时，无需 Python） | 原生运行时 + ONNX 推理 | Apache-2.0（运行时与 Whisper / Paraformer 模型） | https://github.com/k2-fsa/sherpa-onnx |
| `sherpa-sensevoice` | SenseVoiceSmall + Silero VAD（原生运行时，免 Python） | 原生运行时 + ONNX 推理 | FunASR 模型协议（可商用，**要求署名**）；Silero VAD 为 MIT | SenseVoice 权重 https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17 ；Silero VAD https://huggingface.co/csukuangfj/vad |

### 原生引擎运行时与模型权重（用户主动下载，按 SHA-256 校验）

| 组件 | 平台 | 许可证 | 来源与校验 |
|---|---|---|---|
| 运行时 `sherpa-onnx`（npm 官方包 `sherpa-onnx@2.0.4`，纯 WASM 实现，win/mac × x64/arm64 通吃） | Win / mac | Apache-2.0 | https://registry.npmjs.org/sherpa-onnx ；tarball SHA-256 校验；版本/哈希登记见 [docs/BINARIES.md](docs/BINARIES.md) |
| 模型 `paraformer-zh`（model.int8.onnx + tokens.txt） | Win / mac | Apache-2.0（模型另见模型卡） | https://huggingface.co/csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14 ；逐文件 SHA-256 校验 |
| 模型 `whisper-base`（base-encoder / base-decoder / base-tokens） | Win / mac | Apache-2.0（OpenAI Whisper 权重） | https://huggingface.co/csukuangfj/sherpa-onnx-whisper-base ；逐文件 SHA-256 校验 |
| 模型 `sensevoice-small-int8`（model.int8.onnx + tokens.txt） | Win / mac | FunASR 模型协议（可商用，**要求署名**） | https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17 ；逐文件 SHA-256 校验 |
| 模型 `sensevoice-small-int8` 的 `silero_vad.onnx`（Silero VAD v4） | Win / mac | MIT | https://huggingface.co/csukuangfj/vad ；同源另见 https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models ；逐文件 SHA-256 校验 |

> **署名义务（FunASR 模型协议）**：`sensevoice-small-int8` 的模型权重采用 FunASR 模型协议，
> **允许商用但要求署名**。署名由最终使用者履行；Keepsake 在设置页引擎卡片上明示该许可与来源，
> 本文件同时载明模型出处，便于使用者履行署名义务。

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
- Apache-2.0（@mozilla/readability、sherpa-onnx 运行时与 Whisper/Paraformer 模型）：https://www.apache.org/licenses/LICENSE-2.0
- FunASR 模型协议（SenseVoice 权重，可商用但要求署名）：随模型仓库发布，见 https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17
- SIL OFL 1.1（Geist）：https://openfontlicense.org/
- MIT（Electron / Node.js / whisper.cpp / faster-whisper / Silero VAD 等）：随各组件源码仓库分发
- The Unlicense（yt-dlp）：https://unlicense.org/

---

© 各组件原作者。Keepsake 主程序 © 2026 Keepsake Author。
