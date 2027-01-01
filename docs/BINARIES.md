# 随包二进制 manifest（4.4）

随安装包分发 / 首启下载的二进制逐项登记：名称 / 版本 / 来源 / 构建方式 / SHA-256 / 许可证。
更新任一二进制时同步更新本表哈希；版本未知项标注待回填，不得留空冒充已知。
安装包本体不带任何引擎二进制（win/mac 一致，五件套首启下载）。
mac 引擎资产（gallery-dl/ffmpeg/bili-probe/whisper 双架构）由 CI 生成 `binary-manifest.json`
随 Release 资产发布，字段与本表一致。

## Windows 首启下载资产（源文件在 app/resources/bin，CI 发布为 Release 资产）

yt-dlp.exe 首启直取 yt-dlp 官方 release（官方 SHA2-256SUMS 校验，不经 Keepsake 转发；
下表 yt-dlp.exe 行为仓库存量副本登记，仅作旧版迁移来源参考）。
bili-probe.exe 与 whisper/ 全集由 CI（`_tools/gen_win_engine_manifests.js`）按
`app/resources/bin-manifest.json` 验哈希后平铺上传 Release，并生成
`bili-probe-win.json` / `whisper-win.json` manifest 供客户端全集校验。

| 名称 | 版本 | 来源 | 构建方式 | SHA-256 | 许可证 |
|---|---|---|---|---|---|
| yt-dlp.exe | 待回填（随包时未登记，更新时补） | https://github.com/yt-dlp/yt-dlp 官方发布 | 上游原样二进制 | `66674953fe251b89f4d08c5f0e35e0728679bd67ab3d7d05c0562af101dd3e7a` | The Unlicense |
| bili-probe.exe | 随 Keepsake 源码 | 本仓库 `app/tools/bili_probe.py` | PyInstaller onefile | `e8ac92a508db15c5f16481b15593709f1d6ef10ff6b467dad831837671c652d2` | MIT（Keepsake） |
| whisper/whisper-cli.exe | 待回填（随包时未登记，更新时补） | https://github.com/ggml-org/whisper.cpp | 上游构建原样分发 | `19b976e037c02c0de712fa26096842d4ebafca03c976b12e8e6123215e7aab58` | MIT |
| whisper/whisper.dll | 同上 | 同上 | 同上 | `b7bb4ba92bd36b8afe0c00059ca6a0f69c6767193bfb5f0761e9ed27b1087803` | MIT |
| whisper/ggml.dll | 同上 | 同上 | 同上 | `c6e88687d6aa0238f2e834a87958f38d2dc96075a6a7bf6fb8b9cd728a0faed2` | MIT |
| whisper/ggml-base.dll | 同上 | 同上 | 同上 | `a5241b52206f61c9dfd6f0f53a8ef19076f9528ead2db1e039a66d7e03817bfc` | MIT |
| whisper/ggml-cpu-x64.dll | 同上 | 同上 | 同上 | `43ccf32b9b70aa4c47d0a12ac2ed3c241e0045571acdad565ecd9d1f99ffc08b` | MIT |
| whisper/ggml-cpu-sse42.dll | 同上 | 同上 | 同上 | `740fc769ef433985dfdb24a609a42d5acf188abda52287a4d89b89b567507c19` | MIT |
| whisper/ggml-cpu-haswell.dll | 同上 | 同上 | 同上 | `6b772e094b8976e22b4c043be86a1a8deda4b50511dc803a693b652c51b24944` | MIT |
| whisper/ggml-cpu-alderlake.dll | 同上 | 同上 | 同上 | `5a5b11dcd38e321b13f85c95414940db9eab1132be3da6342f03dfb1d8e51bd5` | MIT |
| whisper/ggml-cpu-cannonlake.dll | 同上 | 同上 | 同上 | `2c858781450b52eda95c381232cc65c9e19cbf621cc7b254d8c44fdbab77791e` | MIT |
| whisper/ggml-cpu-cascadelake.dll | 同上 | 同上 | 同上 | `ddf49bb749b34800afcb3d6224544966a05c5d00f1d0b6565bee9f3b010dd53c` | MIT |
| whisper/ggml-cpu-icelake.dll | 同上 | 同上 | 同上 | `bbd87ea5920edc401054848071ad2ef8c96bbf8007c4e4cd0ea82ba9b9e3bd10` | MIT |
| whisper/ggml-cpu-sandybridge.dll | 同上 | 同上 | 同上 | `de2ad5f84c7dfa557d515b3678d6452ce0216590268b2ca79cc537fe87cf239d` | MIT |
| whisper/ggml-cpu-skylakex.dll | 同上 | 同上 | 同上 | `9fa3f9d984ca42d568181dd345072299db2978b328800343218c2c7f000b7152` | MIT |

## 随包字体（app/fonts，ASAR 内）

| 名称 | 版本 | 来源 | 构建方式 | SHA-256 | 许可证 |
|---|---|---|---|---|---|
| Geist-Variable.woff2 | Geist Variable（随包时未登记具体版本，更新时补） | https://github.com/vercel/geist-font | 上游字体文件原样分发 | `46525b05bbf4527d263f8624ca7024c7d0dce3c64430267d30c31c6dd3821e4d` | SIL OFL 1.1 |

## 首启下载 / Release 资产（不随包）

| 名称 | 版本 | 来源 | 构建方式 | SHA-256 | 许可证 |
|---|---|---|---|---|---|
| gallery-dl（Win） | 以首启 manifest 为准 | Codeberg 官方发布（第二源：GitHub 同 tag 副本+国内镜像；Keepsake Release 不产此资产） | 上游原样二进制 | 以 manifest 为准 | GPL-3.0 |
| gallery-dl-macos-x64/arm64 | CI 锁定版本（workflow env） | https://codeberg.org/mikf/gallery-dl | Keepsake CI PyInstaller（锁定工具链） | `binary-manifest.json` | GPL-3.0 |
| ffmpeg（Win） | 以首启下载源为准 | gyan.dev（备选 BtbN） | 上游构建原样分发 | 以下载校验为准 | LGPL-2.1+/GPL（依构建） |
| ffmpeg-macos-x64/arm64 | 6.1.1（tag b6.1.1） | https://github.com/eugeneware/ffmpeg-static | 上游静态构建原样转发 | `binary-manifest.json` | GPL-3.0 |
| bili-probe-macos-x64/arm64 | 构建日期版 | 本仓库 `app/tools/bili_probe.py` | Keepsake CI PyInstaller（锁定工具链） | `binary-manifest.json` | MIT（Keepsake） |

## 原生转写引擎运行时与模型（V09-06 首启下载，不随包）

原生引擎（Sherpa-ONNX 系）**不需要用户装 Python**，但需要一个运行时本体与模型文件。
两者都**不进安装包**，由软件按可信 SHA-256 下载到 `userData/engines/<runtimeId>/`
与 `userData/asr-models/<engineId>/<modelId>/`；缺哈希即拒绝下载（fail-closed）。

### 运行时（npm 官方包，纯 WASM 实现，无 Node ABI 绑定）

| 名称 | 版本 | 来源 | 构建方式 | SHA-256 | 许可证 |
|---|---|---|---|---|---|
| sherpa-onnx-2.0.4.tgz（解包到 `engines/sherpa-onnx/`） | 2.0.4 | npm 官方包 `sherpa-onnx@2.0.4`（源：https://registry.npmjs.org/sherpa-onnx/-/sherpa-onnx-2.0.4.tgz ；镜像：https://registry.npmmirror.com/sherpa-onnx/-/sherpa-onnx-2.0.4.tgz ） | 上游原样分发（Emscripten WASM，win/mac × x64/arm64 通吃） | `93ce683c7464732dc245a7a75574d4195da429b5229015364b91b34da8fcc879` | Apache-2.0 |

> **V09-07**：运行时与按引擎下载的模型现在都可在设置页删除（引擎卡片上的「删除运行时」/「删除」按钮），
> 删后引擎回落推荐模型、需要时可重新下载。SenseVoice 权重走 **FunASR 模型协议：允许商用但要求署名**
> （署名义务由使用者履行；软件在引擎卡片上明示该许可与来源，便于合规标注）。

### 模型文件（按引擎分组的「一组文件」，逐文件校验）

| 名称 | 版本 | 来源 | 构建方式 | SHA-256 | 许可证 |
|---|---|---|---|---|---|
| paraformer-zh / model.int8.onnx | 2023-09-14 | https://huggingface.co/csukuangfj/sherpa-onnx-paraformer-zh-2023-09-14 | 上游发布原样下载 | `f36a0433bcf096bd6d6f11b80a3ac8bed110bdca632fe0d731df8d1a84475945` | Apache-2.0（模型另见模型卡） |
| paraformer-zh / tokens.txt | 2023-09-14 | 同上 | 同上 | `59aba8873a2ed1e122c25fee421e25f283b63290efbde85c1f01a853d83cb6e6` | 同上 |
| whisper-base / base-encoder.int8.onnx | 以 HF 仓库为准 | https://huggingface.co/csukuangfj/sherpa-onnx-whisper-base | 上游发布原样下载 | `0b8fb1304b6109976038efff5ace81720e00386f3ff6b54ee8c75291ca0a1e11` | Apache-2.0（模型另见模型卡） |
| whisper-base / base-decoder.int8.onnx | 以 HF 仓库为准 | 同上 | 同上 | `9759d217388a01b3a4c7c15533201067b48ae819c4daafc8624e64b9409dc02d` | 同上 |
| whisper-base / base-tokens.txt | 以 HF 仓库为准 | 同上 | 同上 | `b34b360dbb493e781e479794586d661700670d65564001f23024971d1f2fa126` | 同上 |
| sensevoice-small-int8 / model.int8.onnx | 2024-07-17 | https://huggingface.co/csukuangfj/sherpa-onnx-sense-voice-zh-en-ja-ko-yue-2024-07-17 | 上游发布原样下载 | `c71f0ce00bec95b07744e116345e33d8cbbe08cef896382cf907bf4b51a2cd51` | FunASR 模型协议（允许商用，要求署名） |
| sensevoice-small-int8 / tokens.txt | 2024-07-17 | 同上 | 同上 | `f449eb28dc567533d7fa59be34e2abca8784f771850c78a47fb731a31429a1dc` | 同上 |
| sensevoice-small-int8 / silero_vad.onnx（Silero VAD v4） | 以发布为准 | https://huggingface.co/csukuangfj/vad ；同源另见 GitHub Release `k2-fsa/sherpa-onnx` 资产 `asr-models/silero_vad.onnx` | 上游发布原样下载 | `9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6` | MIT |

## 引擎清单 pin（防镜像投毒，P1 v0.4.5 审查②）

引擎清单（`*-mac.json` / `*-win.json` / `engine-stable.json` / `engine-dev.json`）
未签名时，客户端只采信与随包 pin 摘要（`app/lib/engine_manifest_pins.json`，
算法 `app/lib/manifest_pin.js`）一致的清单；清单与二进制都从 pin 记录的
`releaseTag` 拉取（不走 `latest`），国内镜像只作传输。清单带有效 Ed25519
签名时以签名为准（`_tools/sign_engine_manifest.js`），不受 pin 约束。

发版时 pin 如何更新：`release.yml` 两个 build job 在打包前自动执行——
从上一个已发布 Release 直连下载 6 份引擎清单、从 Pages 拉
`engine-stable.json` / `engine-dev.json`，跑
`node _tools/gen_manifest_pins.js --tag <上一个 tag> --dir .manifest-pins`
覆盖 pin 文件后才打包；任一清单缺失即构建失败。代价：引擎版本滞后一个
app 版本，stable/dev 清单更新须等下个 app 版本刷新 pin（或给清单签名）。
mac 引擎月度定时重建已停用（覆盖已发布资产会让已出货 pin 失效），
只随新 Release 构建。手动补 pin：把 8 份清单放同一目录后跑同一命令。

上游 SUMS 锚定（P1 2026-12-12 夜审计③）：yt-dlp `SHA2-256SUMS` /
gallery-dl `SHA256SUMS` 及上游 tag/API 元数据无 pin 覆盖，**只许直连
官方**（TLS 源站认证即锚），绝不走 ghproxy 类镜像——代理 TLS 在代理
处终止，可同时改写 SUMS 与二进制使哈希自洽投毒。国内镜像只供二进制
字节与自家 pin 清单；期望哈希只能来自直连 SUMS 或 pin 锚定的
`engine-stable.json` 条目（`yt-dlp.exe` / `gallery-dl.exe`，mac 的
`yt-dlp_macos` 条目待 stable 清单补齐后同口径生效）。直连不通时首启
回落 pin 清单版本（滞后但真品），更新通道靠 pin 条目 `expectSha`
锚定；两路皆无则 fail-closed 拒装并显形原因。

## 引擎更新通道（P2 v0.4.5 审查第五批①）

五引擎在设置页均可更新，不再首启装上即冻结：yt-dlp/gallery-dl 走上游/
自建清单单文件通道；bili-probe/whisper（双平台）与 Win ffmpeg 走清单
驱动整套换装（`engines_boot.updateManifestEngine`：staging 全量下载+
逐文件 sha256 → 备份旧版 → 整套换装 → 装后探测 → 失败回滚旧版）。
清单来源：mac `bili-probe-mac.json`/`whisper-mac.json`（per-arch）、
win `bili-probe-win.json`/`whisper-win.json`（files 全集，whisper 须
exe+12 DLL 整套同版）、Win ffmpeg 为 `engine-stable.json` 的
`ffmpeg.exe` 条目（`{version,url,sha256,exeSha256}`，zip+exe 双哈希；
无条目回落随包 `FFMPEG_WIN_PIN`）。全部清单先过 pin/签名闸（见上节），
`exeSha256` 与 bili-probe 的 `engineVersion` 条件入 pin 摘要。
本地身份判定：清单哈希同一性优先（装的就是清单构建即最新），哈希
不同再比版本（安装记录 `engines/.engine-versions.json` + 探针自报）；
whisper 上游版本未登记前以 app 列车版本+哈希同一性判定，不编造版本号。
Win 静默自动更新同走此通道（仅严格新版）；mac 为手动更新。

## 应用更新清单过期与 legacy 迁移（P2 第五批③）

`update.json` / `update-mac.json` 须带 `issuedAt`/`expiresAt` 入签
（`tools/sign_update.js` / `_tools/sign_mac_manifest.js` 默认 180 天
有效期，客户端上限一年）。无日期 legacy 清单客户端只兼容到
2027-03-31，之后拒绝防重放并显形原因；作者须在此前用新工具重签
线上清单并部署（旧客户端 canonical 本就认日期字段，重签不影响存量），
且每次发版/过期前重签。发布预检 `check_release.js --update-manifest`
对 legacy/过期清单直接报错。
