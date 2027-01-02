# GitHub 发版全量面清单（2027-01-01 固化）

> 起因：v0.9.0 发版后自查发现——发版脚本（`auto_release.js` + `finish_release.js`）只覆盖了
> **代码 / tag / Release / 双清单** 四类面，README、平台能力矩阵、第三方许可声明、仓库元信息、
> Pages 索引页这些「用户可见面」全部停留在发版前的状态。
>
> 规矩：**以后发版，GitHub 上所有该更新的内容都要更新。** 发版不只是推代码，是把这一张表走完。

## 面清单（12 项，逐项打勾）

### A. 代码仓 `guanyafei00/Keepsake`

| # | 面 | 更新动作 | 校验方式 | v0.9.0 |
|---|---|---|---|---|
| A1 | `main` 分支 | 推全部发版相关提交（含 docs） | `git ls-remote` main == 本地 HEAD | ✅ |
| A2 | `tag vX.Y.Z` | 指向发版提交，annotated | `git ls-remote` 有 tag 且解引用到发版提交 | ✅ |
| A3 | GitHub Release | draft→公开、`make_latest`、正文=release-notes | `releases/latest` 200 且 tag 正确 | ✅ |
| A4 | Release 资产 | 3 安装包 + 引擎资产 + 校验清单齐全（35 个） | 资产清单逐项对 | ✅ |
| A5 | `app/package.json` + lockfile | 版本号 bump，三处（pkg/lock/root）一致 | `check_release.js` 通过 | ✅ |
| A6 | `docs/CHANGELOG.md` | 加本版段落 | 人工核对 | ✅ |
| A7 | `docs/release-notes/vX.Y.Z.md` | 写发布说明 | `lint_release_notes` + `check_release` | ✅ |
| A8 | **`README.md`** | **常用功能 / 教程段跟上本版新功能**（新引擎、新入口、新能力） | 人工核对本版新特性是否在 README 出现 | ✅ **本次补齐**（已由门禁锁死） |
| A9 | **`docs/PLATFORM_MATRIX.md`** | **新增能力补矩阵行**（矩阵是 README/Release Notes/预检的唯一准绳） | `check_release.js` 断言矩阵含关键词 | ✅ **本次补齐**（已由门禁锁死） |
| A10 | **`THIRD-PARTY-NOTICES.md`** | **新增第三方组件补许可与来源**（运行时 / 模型权重 / 许可证全文） | 新增组件逐个对表 | ✅ **本次补齐**（已由门禁锁死） |
| A11 | **`docs/BINARIES.md`** | 新增二进制/模型登记版本、来源、SHA-256、许可 | 逐项对表 | ✅ |
| A12 | **仓库元信息** | description / topics / homepage 跟上本版定位 | `api/repos` 读取核对 | ✅ **2027-01-02 补齐**（description 更新到 v0.9 口径、homepage 指 Pages、13 个 topics） |

### B. 规则仓 `guanyafei00/fetchie-rules`（GitHub Pages 源）

| # | 面 | 更新动作 | 校验方式 | v0.9.0 |
|---|---|---|---|---|
| B1 | `update.json` | 用 Release 资产真实 SHA-256 重签（带 issuedAt/expiresAt） | 在线验签 + version 一致 | ✅ |
| B2 | `update-mac.json` | 同上，双架构 | 在线验签 + version 一致 | ✅ |
| B3 | `engine-stable.json` / `engine-dev.json` | **按 pin 机制滞后一个 app 版本**，非发版必改；改了要同步 pin | 读 BINARIES.md「引擎清单 pin」节 | ✅（按设计滞后） |
| B4 | `rules.json` | 风控规则变更时才改 | 人工 | ✅ |
| B5 | **`index.html`** | **索引页补当前版本与各清单入口**（用户从 Pages 找清单的路径） | 打开页面核对 | ✅ **2027-01-02 补齐**（版本行自动读 update.json、双清单/引擎清单/规则入口、SHA-256 校验方法） |

## 执行顺序

1. A1–A7（代码面，`auto_release.js` 已覆盖）→ CI 跑完 → 资产齐
2. A8–A12（**文档面，必须在 A3 公开前或紧随其后**）——README/矩阵/许可声明滞后于 Release 是最伤用户的：用户看完 Release 点进 README，发现没提新功能
3. B1–B2（双清单签推，`auto_release.js` 已覆盖）
4. B5（Pages 索引页；2027-01-02 起版本行由页面脚本实时读 `update.json`，发版后自动跟上，无需手改）
5. 发版后匿名核实（A1–A12 + B1–B2 全部过一遍）

## 机器门禁（别靠记性）

清单靠人记会漏，所以已把能自动查的面写成门禁：`_tools/check_release_surfaces.js`。

**数据源是代码本身，不是手维护的清单**——引擎取 `app/lib/asr_engines.js` 的 `ENGINES`，运行时取
`app/lib/asr_runtime.js` 的 `RUNTIMES`。因此：

| 断言 | 覆盖的面 |
|---|---|
| 每个引擎 id 出现在 README / 平台矩阵 / 第三方声明 | A8 / A9 / A10 |
| 原生引擎**按名称**也出现在 README / 矩阵 / 第三方声明 | A8 / A9 / A10 |
| 第三方声明写明许可词表 + **署名义务**（FunASR 模型协议等） | A10 |
| 每个模型 id 与**模型文件 SHA-256** 登记进 `docs/BINARIES.md` | A11 |
| 每个运行时 id 与 tarball 哈希登记进 `docs/BINARIES.md` | A11 |
| `docs/CHANGELOG.md` 含本版段落（仅当本版发布说明已存在） | A6 |
| 发布说明提及全部原生引擎名（仅当本版发布说明已存在） | A7 |
| tag == `v` + `app/package.json` 版本号 | A2 / A5 |

**接线位置（三处，缺一不可）**：

1. `_tools/test_gates_contract.js` —— contract 门禁链，`npm test` 会跑
2. `.github/workflows/release.yml` —— tag 流水线的 Release precheck 步骤
3. `_tools/check_workflows.js` —— 断言上面两处没被误删

**验证命令**（发版前跑）：

```bash
node _tools/check_release_surfaces.js     # 门禁本体
node _tools/test_v09_08_release_surfaces.js # 门禁自测（11 条，验证它真会红）
```

**门禁管不到的面**（必须人工/脚本补）：A1 tag、A3 Release 公开与 `make_latest`、A4 资产齐全、
A12 仓库元信息（description / topics / homepage）、B1–B2 双清单签名、B5 Pages 索引页。
这六项没有任何代码能替你判断「该更新了没有」。

## 纪律

- **A8–A12、B5 不许跳**。发版脚本没覆盖到的面，由人（或发版收尾脚本）补齐。
- 新增第三方组件时，**A10 必做**——尤其带署名义务的（FunASR 模型协议：允许商用但要求署名）。
- 新增能力时，**A9 必做**——平台能力矩阵是 README、Release Notes、发布预检的共同准绳。
- 本清单与《发版前四心法检查清单》配套：四心法管「能不能发」，本清单管「发全了没」。
