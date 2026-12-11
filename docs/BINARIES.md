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
| gallery-dl（Win） | 以首启 manifest 为准 | Codeberg 官方发布 | 上游原样二进制 | 以 manifest 为准 | GPL-3.0 |
| gallery-dl-macos-x64/arm64 | CI 锁定版本（workflow env） | https://codeberg.org/mikf/gallery-dl | Keepsake CI PyInstaller（锁定工具链） | `binary-manifest.json` | GPL-3.0 |
| ffmpeg（Win） | 以首启下载源为准 | gyan.dev（备选 BtbN） | 上游构建原样分发 | 以下载校验为准 | LGPL-2.1+/GPL（依构建） |
| ffmpeg-macos-x64/arm64 | 6.1.1（tag b6.1.1） | https://github.com/eugeneware/ffmpeg-static | 上游静态构建原样转发 | `binary-manifest.json` | GPL-3.0 |
| bili-probe-macos-x64/arm64 | 构建日期版 | 本仓库 `app/tools/bili_probe.py` | Keepsake CI PyInstaller（锁定工具链） | `binary-manifest.json` | MIT（Keepsake） |
