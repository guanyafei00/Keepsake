# 测试分类登记（2.2）

唯一登记表，由 `_tools/check_test_registry.js` 校验：仓库内每个测试脚本必须在此登记，
新增测试先登记再提交。类别：unit（纯函数/状态机）/ contract（IPC·HTTP·文件契约）/
integration（真 Electron/浏览器）/ live（真实站点）/ manual（人工或运行器）。
**只有确定性测试进 CI**：`test:unit` 跑下表 unit 且阻断发布=是的集合，`npm test` = unit + contract 门禁脚本；
live 测试单独手动/定时，永不阻断发布。未阻断的 unit 为存量脚本，逐个在 CI 复验确定性后再升级阻断。

| 路径 | 类别 | 联网 | 需登录态 | 写位置 | 平台 | 耗时 | 阻断发布 |
|---|---|---|---|---|---|---|---|
| `_tools/test_p1_batch_20261212.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p1_v045_batch.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p2_ssrf_v045_batch.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p2_leak_v045_batch3.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p2_render_persist_v045_batch4.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p2_engine_ci_v045_batch5.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p2_cred_20261212.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p2_render_20261212.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p2_engine_20261212.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p2_rest_20261212.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p3_batch6_20261212.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p3_v045_batch6a.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p3_v045_batch6b.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_engine_speed_notify_20261215.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_engine_dl_fix_20261215.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_asr_model_dl_20261215.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_engine_update_fallback_20261215.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_fsync_mcp_ext_20261216.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_audit_batch2_20261216.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_frontend_manual_tasks_20261216.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_realfix_20261216.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `app/test/backend_guest_engine.test.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_guest_first_collections_20261215.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_main_download_batch_20261216.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_backend_batch_20261216.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_electron_session_fetch_20261215.js` | integration | 否 | 否 | 临时目录+回环HTTP | 需 Electron | 秒级 | 否 |
| `_tools/test_p1_night_20261212.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p2_security_night_20261212.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p2_leak_engine_night_20261212.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p2_render_night_20261212.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p2_persist_night_20261212.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p3_night_front_20261212.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p3_night_back_20261212.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_review_fixes.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_settings_secrets.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_reaudit_batch1.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_queue_fixes_20261216.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_reaudit_batch2.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_reaudit_batch3.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_review_batch4.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_mpadmin.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_archive_manifest.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_autoupdate_platform.js` | live | 是 | 否 | 临时目录 | 全平台 | 分钟级 | 否 |
| `_tools/test_autoupdate_unit.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p2_batch4.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_p3_batch5.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_engine_batch3.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_installer_size.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_backup_a3.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_fixture_v07.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_backup_center.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_backup_restore_e2e.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_ipc_backup.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_storage_governance.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_ipc_storage.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_backup_ui_contract.js` | unit | 否 | 否 | 无（只读仓库文件） | 全平台 | 秒级 | 是 |
| `_tools/test_bridge.js` | unit | 否 | 否 | 临时目录+回环HTTP | 全平台 | 秒级 | 是 |
| `_tools/test_core_reliability.js` | unit | 否 | 否 | 临时目录+本机HTTP | 全平台 | 秒级 | 是 |
| `_tools/test_security_batch.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_sub_leak_batch1.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_security_batch2.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_main_helpers.js` | unit | 否 | 否 | 无 | 全平台 | 秒级 | 是 |
| `_tools/test_main_index_contract.js` | unit | 否 | 否 | 无 | 全平台 | 秒级 | 是 |
| `_tools/test_c6_autosummary.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_check_gap.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_credfile.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_douyin.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_douyincapture.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_gap02_state.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_gates_contract.js` | contract | 否 | 否 | 无（跑门禁脚本） | 全平台 | 秒级 | 是 |
| `_tools/test_gone_states.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_collection_semantics.js` | unit | 否 | 否 | 无 | 全平台 | 秒级 | 是 |
| `_tools/test_bili_lists.js` | unit | 否 | 否 | 无 | 全平台 | 秒级 | 是 |
| `_tools/test_youtube_playlist.js` | unit | 否 | 否 | 无 | 全平台 | 秒级 | 是 |
| `_tools/test_gdl_collections.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_medialib.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_danmaku.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_recorded_shapes.js` | unit | 否 | 否 | 无 | 全平台 | 秒级 | 是 |
| `_tools/test_ui_shell_01_09.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_ui_10_18.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_kuaishou_sub.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_mcp.js` | unit | 否 | 否 | 临时 userData | 全平台 | 秒级 | 是 |
| `_tools/test_mech_upgrade.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_notify.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_platform_expand.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_queue_trio.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 否 |
| `_tools/test_risk_tiers.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_subgroup_kind.js` | integration | 否 | 否 | 临时目录 | 需 Playwright | 分钟级 | 否 |
| `_tools/test_timeline.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/evals_bughunt_security.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/evals_bughunt_frontend.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/evals_bughunt_backend.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/evals_bughunt_cross.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/evals_fullfix_20261214.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_unit.js` | manual | 否 | 否 | 无（运行器） | 全平台 | 随 unit 集 | 否 |
| `_tools/run_hermetic.js` | manual | 否 | 否 | 无（hermetic 运行器：electron 条件 mock + CRLF 免疫 + 平台自适应 fixture） | 全平台 | 随 unit 集 | 否 |
| `_tools/hermetic.js` | manual | 否 | 否 | 无（hermetic 工具库：readSrc/electron mock/probe 探测/execFixture/probeOpts） | 全平台 | 即时 | 否 |
| `_tools/bench_phase0.js` | manual | 否 | 否 | 临时目录（10k 文件/1000 文稿/500 订阅 fixture） | 全平台 | ~20s | 否 |
| `_tools/test_sqlite_store.js` | unit | 否 | 否 | 临时目录 | 全平台（需 node:sqlite：node≥22/Electron45） | 秒级 | 是 |
| `_tools/test_sqlite_rows.js` | unit | 否 | 否 | 临时目录 | 全平台（需 node:sqlite：node≥22/Electron45） | 秒级 | 是 |
| `_tools/test_library_cache.js` | unit | 否 | 否 | 临时目录（含 10k 文件基准 fixture） | 全平台 | ~10s | 是 |
| `_tools/test_queue_batch.js` | unit | 否 | 否 | 临时目录（含 1000 条基准 fixture） | 全平台 | 秒级 | 是 |
| `_tools/test_delta_broadcast.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_main_smoke.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/verify_module_deps.js` | unit | 否 | 否 | 无 | 全平台 | 秒级 | 是 |
| `_tools/test_urlnorm.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_zhihu_bili.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_kb_20261227.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_v07_04_health.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_v07_03_diskoff.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_v07_05_notify.js` | unit | 否 | 否 | 本地 mock SMTP/HTTP（127.0.0.1） | 全平台 | 秒级 | 是 |
| `_tools/test_v07_06_export_import.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `_tools/test_v07_07_tags.js` | unit | 否 | 否 | 临时目录（独立 tags.db） | 全平台 | 秒级 | 是 |
| `_tools/test_w8_followup.js` | unit | 否 | 否 | 临时目录（独立 tags.db） | 全平台 | 秒级 | 是 |
| `_tools/test_v07_08_riskguard.js` | unit | 否 | 否 | 临时目录（risk-state.json） | 全平台 | 秒级 | 是 |
| `_tools/test_v07_08a_rename.js` | unit | 否 | 否 | 临时目录（独立 subs.json） | 全平台 | 秒级 | 是 |
| `_tools/test_v07_09_recycle.js` | unit | 否 | 否 | 临时目录（独立 recycle 账本） | 全平台 | 秒级 | 是 |
| `_tools/test_v07_10a_ver.js` | unit | 否 | 否 | 临时目录（注入 probeImpl） | 全平台 | 秒级 | 是 |
| `_tools/test_v07_10_failkind.js` | unit | 否 | 否 | 无 IO（纯分类断言+源码契约） | 全平台 | 秒级 | 是 |
| `_tools/test_v07_10_diag.js` | unit | 否 | 否 | 无 IO（纯脱敏断言+源码契约） | 全平台 | 秒级 | 是 |
| `_tools/test_v07_11_manifest_v3.js` | unit | 否 | 否 | 临时目录（临时 Ed25519 密钥对，不碰作者真私钥） | 全平台 | 秒级 | 是 |
| `_tools/test_v08_delmemo.js` | unit | 否 | 否 | 临时目录（独立 deleted-memory.json / recycle 账本） | 全平台 | 秒级 | 是 |
| `_tools/test_v08_mediatypes.js` | unit | 否 | 否 | 临时目录（独立 subs.json） | 全平台 | 秒级 | 是 |
| `_tools/test_v08_kb_onclick_quote.js` | unit | 否 | 否 | 无（静态扫 ui.js onclick 引号） | 全平台 | 秒级 | 是 |
| `_tools/test_v07_1_kbsync.js` | unit | 否 | 否 | 临时目录（注入 fetchImpl 模拟 IMA/Notion，不碰真网络与真凭据） | 全平台 | 秒级 | 是 |
| `_tools/test_v08_asr_engines.js` | unit | 否 | 否 | 临时目录（注入 runPython/GPU 探测；端到端用本机 python 跑 stub 插件，不碰真网络与真模型） | 全平台 | 秒级 | 是 |
| `_tools/test_v08_inapp_assets.js` | unit | 否 | 是 | 临时目录（注入保存/打开对话框与写盘；浏览器插件 zip 用仓库 extension/ 现场打包） | 全平台 | 秒级 | 是 |
| `_tools/test_v08_pip_install.js` | unit | 否 | 否 | 临时目录（注入 spawn 模拟 pip；真实子进程只跑 node 内联脚本，不跑真 pip/不联网） | 全平台 | 秒级 | 是 |
| `_tools/verify_v08_pip_install_realwin.js` | manual | 是 | 否 | 隔离 userData（CDP 9399，真实 userData 拷贝；PIP_NO_INDEX=1 让 pip 快速失败，不装包不联网） | Win | 分钟级 | 否 |
| `_tools/test_v08_subwork.js` | unit | 否 | 否 | 临时目录（假翻译器覆盖 AI 润色/翻译，不碰真网络） | 全平台 | 秒级 | 是 |
| `_tools/verify_v08_subwork_realwin.js` | manual | 是 | 否 | 隔离 userData（CDP 9400，真实 userData 拷贝 + 隔离 outDir 放假视频与 .srt） | Win | 分钟级 | 否 |
| `_tools/verify_v08_subwork_b_realwin.js` | manual | 是 | 否 | 隔离 userData（CDP 9402，拷真实 settings.json + Local State 以解 DPAPI aiKey；真实 AI 接口 + 真实 sample.wav 试听） | Win | 分钟级 | 否 |
| `_tools/test_v08_ocr.js` | unit | 否 | 否 | 临时目录（OCR 识别器注入，不启 PowerShell/不碰真实目录） | 全平台 | 秒级 | 是 |
| `_tools/verify_v08_ocr_realwin.js` | manual | 是 | 否 | 隔离 userData（CDP 9405，新建 settings 不碰真实库；Windows 内置 WinRT OCR 识别测试图） | Win | 分钟级 | 否 |
| `_tools/test_v08_diarize.js` | unit | 否 | 否 | 临时目录（说话人数据模型/分离插件探测与运行注入 runPython；不启 FunASR/不碰真实目录） | 全平台 | 秒级 | 是 |
| `_tools/verify_v08_diarize_realwin.js` | manual | 是 | 否 | 隔离 userData（CDP 9406，新建 settings 不碰真实库；假媒体+4 句字幕+speakers.json+words.json，不装 FunASR 走失败路径） | Win | 分钟级 | 否 |
| `_tools/verify_v08_diarize_funasr_realwin.js` | manual | 是 | 否 | 隔离 userData 放 D 盘（CDP 9407，不碰真实库）；需环境变量 KS_DIARIZE_PY（装 funasr 的 python）/ KS_DIARIZE_MODELS（已下模型 ~2.2GB）/ KS_DIARIZE_WAV（双人对话 wav）；真跑 FunASR 分离+工作台改名+重分离保留改名 | Win | 分钟级 | 否 |
| `_tools/test_v08_dedup.js` | unit | 否 | 否 | 临时目录（pHash/分组/增量索引/处置状态全离线注入，不启 electron/不碰真实库） | 全平台 | 秒级 | 是 |
| `_tools/verify_v08_dedup_realwin.js` | manual | 是 | 否 | 隔离 userData + 隔离 outDir（CDP 9408；真实图片/近图+同一视频两份，真 ffmpeg 抽 25 帧拼图与 nativeImage pHash；验证分组/分级/证据帧/Keep-Merge-忽略-重置落盘/默认不删文件/取消/0 JS 错） | Win | 分钟级 | 否 |
| `_tools/test_v08_models_dir.js` | unit | 否 | 否 | 临时目录（settings 归一化/models_dir 列表与搬迁 EXDEV·junction/热切换/临时清理正则/真实 python 跑 SenseVoice 分句/`settings:pickModelsDir` 处理器假对话框全流程；不启 electron/不联网） | 全平台 | 秒级 | 是 |
| `_tools/verify_v08_modelsdir_realwin.js` | manual | 是 | 否 | 隔离 userData + 隔离命名目录（CDP 9409；设置页改模型目录→搬迁旧模型→重启保持→恢复默认搬回；启动清理插件/分离临时件；不碰真实库） | Win | 分钟级 | 否 |
| `_tools/test_v08_reader.js` | unit | 否 | 否 | 临时目录（outline 归一化/时间戳大纲段数/notes.json 原子读写/高亮批注 CRUD·搜索·导出/Side 问答 prompt 裁剪与引用解析/`ipc_reader` 8 通道 handler 注入 aiRun·ffmpegRun·textindex；不启 electron/不联网） | 全平台 | 秒级 | 是 |
| `_tools/verify_v08_reader_realwin.js` | manual | 是 | 否 | 隔离 userData + 隔离 outDir（CDP 9410；30 分钟素材真窗打开字幕工作台→生成 8–15 段大纲→点大纲跳播 currentTime 变化→高亮+批注落 .notes.json/.highlights.md→搜索→导出→Side 问答 mock AI 引用跳播→真 ffmpeg 截图→0 JS 错） | Win | 分钟级 | 否 |
| `_tools/test_v08_autotag.js` | unit | 否 | 否 | 临时目录（autotag 纯逻辑：规则标签/锚点化/提示词截断/JSON 解析与引用校验/toMarkdown；ai_usage 账本与成本；ai.js autoStruct 与 usage 回报/本地免 Key；tags 自动标签不覆盖手动与旧库 ALTER 迁移；ipc_autotag 处理器假 fetch 全流程；settings/backup 键与接线契约；不启 electron/不联网） | 全平台 | 秒级 | 是 |
| `_tools/verify_v08_autotag_realwin.js` | manual | 是 | 否 | 隔离 userData + 隔离 outDir（CDP 9411；本地 mock OpenAI HTTP；设置页开自动标签/自定义 Prompt/保存单价/用量可见；抽屉生成结构化笔记→引用跳阅读页→失败保留旧笔记可重试→重建不覆盖手动标签→本地 Ollama 免 Key 就绪→0 JS 错） | Win | 分钟级 | 否 |
| `_tools/test_v08_progress_gradient.js` | unit | 否 | 否 | 无（静态断言 app/ui.css 的 `--prog-fill` 渐变令牌与 7 处进度条填充引用、ui.js 无内联告警实色、柱状图保留实色；不启 electron/不联网） | 全平台 | 秒级 | 是 |
| `_tools/bench_100x.js` | manual | 否 | 否 | 临时目录（10 万文件/1000 分组 fixture，或 `--dir` 复用；测冷/热扫描、20 条搜索 P95、RSS；写 docs/bench-100k.json） | 全平台 | 分钟级 | 否 |
| `_tools/test_v08_perf_gate.js` | unit | 否 | 否 | 临时目录（library 上限 10 万与 `scan({maxFiles})` 截断/热缓存；10 万合成条目×20 查询搜索缩放 P95；校验 docs/bench-100k.json 与 docs/bench-realwin.json 产物达标；不启 electron/不联网） | 全平台 | 秒级 | 是 |
| `_tools/verify_v08_perf_realwin.js` | manual | 是 | 否 | 隔离 userData + 隔离 outDir（CDP 9412，默认 sqlite 缓存；8000 条 fixture；冷/热启动耗时、缓存扫描、400 卡渲染、20 查询搜索 P95、rAF 滚动 60fps、进程树 RSS、真机 Chrome Tracing、进度条渐变计算样式；写 docs/bench-realwin.json） | Win | 分钟级 | 否 |
| `_tools/test_v08_four_minds.js` | unit | 否 | 否 | 临时目录（符号链接/junction 复现 realpath 规范化下自动标签 entry_key 与媒体库原始路径同口径；混合锚点引用解析；sidecar 只认文件；用量文案；标签写入失败不静默报成功；node:sqlite 与符号链接失败显式 skip） | 全平台 | 秒级 | 是 |
| `_tools/test_v09_comments.js` | unit | 否 | 否 | 临时目录（comments.js 纯逻辑：B站 view/回复归一化、reply/main 分页解析与楼中楼、UP主判定、图片 URL 清洗与提取、YouTube InnerTube payload 解析与 creator 标记、markdown 格式与统计行、图片落盘 comments-img（真实 io）、BV/视频 ID 归一化；不启 electron/不联网） | 全平台 | 秒级 | 是 |
| `_tools/verify_v09_comments_realwin.js` | manual | 是 | 否 | 隔离 userData + 隔离 outDir（CDP 9413，本地 mock B站/YouTube HTTP 9472；媒体库抽屉「评论」页签懒加载→抓取评论/楼中楼渲染/UP主徽标/统计行→勾选图片落盘 comments-img 并入媒体库→缩略图 ksimg:// 直链渲染→只看UP主开关→YouTube creator 标记→无 ID 负例与 outDir 外安全闸→0 JS 错） | Win | 分钟级 | 否 |
| `_tools/test_v09_mobile_server.js` | unit | 否 | 否 | 临时目录 + 真实 listen 127.0.0.1 随机端口（默认关闭拒绝启动；无令牌拒绝开启；token 认证无/错/对与 constant-time、settings 只存哈希；GET 以外 405；HEAD health 放行；library/meta/text/media 路由；路径白名单 outDir 外 403 与符号链接/junction 逃逸 403；text 扩展白名单；media Range 206 全量 200 与边界 bytes=5-/0-/-999；renewToken 旧令牌立即失效；stop 幂等与并发 start 竞态无幽灵监听；不联网不启 electron） | 全平台 | 秒级 | 是 |
| `_tools/test_v09_sync.js` | unit | 否 | 否 | 纯内存 mock tags（不碰 sqlite、不联网）：快照归一化与 schema 版本兼容；合并矩阵（仅本地/仅远端条目、标签并集、星标并集、笔记更新时间较新者胜双向、同时间不同内容记冲突）；冲突策略 merge/local/remote；收藏夹与保存搜索按名并集；applySnapshot 幂等（重复应用不重复建标签/收藏夹）；本地目录目标往返写入 + 二次同步无冲突；远端已有更新可拉取并应用；WebDAV 目标 mock HTTP（PUT 写入 / GET 读取 / Basic 认证 / 404 视为空远端）；远端不可达返回可行动原因且不动本地数据；configureTarget 参数校验 | 全平台 | 秒级 | 是 |
| `_tools/verify_v09_sync_realwin.js` | manual | 是 | 否 | 隔离 userData + 隔离 outDir（CDP 9415；设置页「同步（元数据）」卡与控件齐备→保存本地目录目标且 state 不回显明文密码→点「立即同步」报告区出现「同步完成」且 keepsake-sync.json 落盘为合法 JSON→二次同步冲突 0→切不可达 WebDAV 返回可行动失败原因→0 JS 异常；目标只写本地临时目录，不出网） | Win | 分钟级 | 否 |
| `_tools/test_v09_sync_bugfix.js` | unit | 否 | 否 | 临时目录 + 真实 sqlite（node:sqlite）+ 真实 settings.json 落盘（注入 fake safeStorage provider，与 test_settings_secrets.js 同口径；不启 electron/不联网）：V09-03 自查 8 缺陷回归——① 应用远端笔记不得刷新本地 updated（时间戳锁死，远端后续修改永久拉不下来）＋远端第二版可拉回；② 连续两次同步第二轮零增量（标签/星标/笔记/合集幂等）；③ 同步不得把 V08-06 自动标签 source 改成 manual（含远端来源语义保留）；④ 未配置目标不得往进程 CWD 写同步文件；⑤ WebDAV 密码 enc:v1 密文落盘；⑥ hasPlainSecret 覆盖 sync.password（残留文件明文被 scrub）；⑦ configureTarget/state 不回传明文密码；⑧ settings.set 对 sync 白名单归一化（策略枚举洗回 merge、拒未白名单键、密码未传不清空） | 全平台 | 秒级 | 是 |
| `_tools/test_v09_04_feed.js` | unit | 否 | 否 | 临时目录 + 真实落盘（JSON Feed 解析（jsonfeed.org v1.1 结构/日期/enclosure 附件）；播客 enclosure 识别（RSS enclosure / Atom link rel=enclosure / JSON Feed attachments，仅认 audio/*，video/mp4 不算）；按「期」分组（同目录同 stem 的音频+字幕+nfo+封面整期归组）与保留 N 期选择（N=0 不限、期数不足不清）；生产编排 podcastkeep（只清 outDir 内 podcast/ 段、越界防护、超期整期交回收站回调、绝不 rm）；OPML 2.0 分组嵌套导入还原 group + 只有 htmlUrl 的网页条目单列可行动原因 + 批内重复单列 skippedDup；subs.update 接受 keepLatestN（0=不限、1-100 有效、越界归 0）；不启 electron/不联网） | 全平台 | 秒级 | 是 |
| `_tools/verify_v09_04_feed_realwin.js` | manual | 否 | 否 | 隔离 userData + 隔离 outDir（CDP 9416 + 主进程 inspector 9334；主进程运行时替换 netguard 的 feed/媒体出口为本地 mock——不放宽 SSRF 闸给真实业务、不给生产代码加测试后门；走真实链路：JSON Feed 订阅 → 首检建基线 → 第二轮 IPC subs:check 入队 → direct 引擎下载音频 → outDir/podcast/ 落盘 → main.js queue.onDone 自动触发「只保留最新 N 期」→ 旧期整期进应用回收站 → restore 还原回原路径；OPML 分组嵌套导出/导入往返；0 JS 异常） | Win | 分钟级 | 否 |
| `_tools/test_v09_05_asr_native.js` | unit | 否 | 否 | 临时目录 + 真实落盘（ASR 引擎框架泛化：引擎类型白名单含 native；运行期注册表 registerEngine 校验（非法 kind/id/缺字段/同 id 覆盖一律拒绝且不污染注册表）；buildRun 按类型分派（python 参数拼装与旧接口逐字节一致、native 走解释器+引擎脚本且 --model 传模型文件路径）；nativeProbe 运行时/脚本缺失各给可行动原因；probeEngine 对 native 走真实文件判定；modelsByEngine 按引擎分组；原生引擎端到端真跑引擎脚本产出字幕并落盘；不启 electron/不联网） | 全平台 | 秒级 | 是 |
| `_tools/verify_v09_05_asr_native_realwin.js` | manual | 否 | 否 | 隔离 userData + 隔离 outDir（CDP 9417 + 主进程 inspector 9335；主进程运行期注册「假原生引擎」（假运行时文件 + 假引擎脚本）——生产代码零改动、无测试开关；走真实链路：引擎总览含 native（kind/就绪/模型清单）→ 设置页引擎卡片渲染 4 行并显示可用模型清单 → UI 点「切换」生效并落盘 → asr:models 按引擎分组 → asr:transcribe 进队列 → 引擎进程按 KS_PROGRESS 协议产出字幕并原子安装 → 既有三个内置引擎行为不变 → 0 JS 异常） | Win | 分钟级 | 否 |
| `_tools/test_v09_06_asr_native_engines.js` | unit | 否 | 否 | 临时目录 + 真实落盘（转写引擎上架与引擎级模型二级选框：注册表含两个新引擎 sherpa-onnx / sherpa-sensevoice（kind=native、带 runtime.rel/引擎脚本/模型清单）；模型清单每文件带 https 源 + sha256 + 字节数（供应链 fail-closed，缺一即拒）；engineModelsView 按引擎分组带 models 与 selectedModelId（旧 modelsByEngine 数组口径不变）；setEngineModel 按引擎选模型并落盘 asrEngineModels（未知引擎/未知模型拒绝且不改状态）；未显式选择回落该引擎推荐模型；downloadEngineModel 逐文件校验 sha256 落盘 modelsDir/<engineId>/<modelId>/（哈希不符抛错且不留半成品、未知引擎/模型不发出任何请求）；转写真实用「当前引擎选中的模型」而非写死的推荐模型；新引擎未就绪给可行动原因；IPC 基线仍 241） | 全平台 | 秒级 | 是 |
| `_tools/test_v09_06_asr_runtime.js` | unit | 否 | 否 | 临时目录 + 真实落盘（原生引擎运行时与引擎脚本：tar 解包 npm 包形态 strip=1 目录/文件落位正确、越界路径（../）直接拒绝不写盘；installSpec 哈希不符拒绝且不留运行时目录、哈希匹配装出可 require 的运行时；随包引擎脚本 asr_sherpa_onnx.js 以桩运行时跑通 wav 解析 → 模型种类识别（senseVoice/paraformer/whisper）→ SRT/TXT 产物（SenseVoice 标记清洗、时间轴格式）→ KS_PROGRESS/KS_ERROR 协议；缺参数与「无语音」必须 KS_ERROR 且退出码非 0（不静默成功、不留空字幕）；官方运行时清单登记完整（sha256/体积/https 来源/许可证不得留空）） | 全平台 | 秒级 | 是 |
| `_tools/verify_v09_06_asr_native_engines_realwin.js` | manual | 否 | 否 | 隔离 userData + 隔离 outDir（CDP 9418 + 主进程 inspector 9336；主进程注入真实 sherpa-onnx 运行时（npm 官方 WASM 包）与已下载模型、并注入既有 wav 提取缝——生产代码零改动、无测试开关；走真实链路：引擎总览 5 个引擎（两个新引擎 kind=native、就绪、带清单与 selectedModelId）→ 设置页引擎卡片两个新引擎各有真正的 <select> 二级选框（旧「可用模型：A / B」死文字消失）→ 下拉选模型后状态更新并落盘 settings.asrEngineModels → asr:models 带 byEngineView → UI 切引擎 → asr:transcribe 进队列 → utilityProcess 跑引擎脚本 → 真实 sherpa-onnx WASM 推理 → 字幕原子安装落盘（内容为真实识别文本，非假数据）→ 既有三个内置引擎行为不变 → 0 JS 异常；注：需预先把真实运行时与模型放到本地验证目录） | Win | 分钟级 | 否 |
| `_tools/test_v09_07_asr_fixes.js` | unit | 否 | 否 | 临时目录 + 真实落盘（V09-07 本轮 bug 修复与遗留项收口：知识库目录纳入「允许打开」白名单（打开笔记不再被路径白名单误拦）；引擎模型可删除（目录真删、已下载态转假、删除当前选中模型后回落推荐模型并清落盘、未下载/未知引擎/未知模型一律拒绝）；原生运行时可删除（目录真删、已安装态转假、未装时拒绝）；下载与取消的并发键完全一致（此前下载用 engine:id / rt:engine 而取消用裸 id → 取消无效且 _asrDownloading 键永不释放，该模型从此下不了）；引擎模型下载可真的中止（AbortController 贯通到 dl_fetch，取消后不留 .part 残件、不换源续下）；巡检页接入转写队列状态（读 window._asrQueueState + dashAsr 区块 + 状态变化即刷新）；模型与运行时保存位置对用户可见（asr:models 暴露 enginesDir + UI 路径说明块）；许可与来源随模型清单下发（SenseVoice 的 FunASR 署名要求可见）；IPC 基线仍 241、asr 模块通道数未增） | 全平台 | 秒级 | 是 |
| `_tools/verify_v09_07_asr_fixes_realwin.js` | manual | 否 | 否 | 隔离 userData + 隔离 outDir（CDP 9420 + 主进程 inspector 9338；主进程注入真实 sherpa-onnx 运行时（复制到隔离目录）与已下载模型、并注入既有 wav 提取缝——生产代码零改动、无测试开关；走真实链路：app:openFolder 打开知识库笔记与知识库目录不再被路径白名单误拦（目录外路径仍被拒）→ 巡检页「转写进行中」区块显示文件名/百分比/待转清单且「后台管道」KPI 计入转写 → asr:models 暴露引擎目录且 UI 显示模型/运行时真实保存路径 → 引擎卡片显示许可与来源（SenseVoice 的 FunASR 署名要求可见）→ 删引擎模型（目录真删、已下载态转假、选中项回落推荐模型）→ 删原生运行时（目录真删、已安装态转假）→ 引擎模型下载的取消通道与下载通道键一致 → 0 JS 异常） | Win | 分钟级 | 否 |
| `_tools/test_v09_07_selfaudit.js` | unit | 否 | 每组独立加载模块 | 临时目录 + 假 fetch（V09-07 发版前自查 5 类缺陷：① 取消引擎模型/运行时后立刻重下，旧 Promise 的 finally 不再误删新 controller 与 _asrDownloading 键（身份守卫 + 取消侧等旧 Promise settle）② 删引擎模型/原生运行时挡在途下载 ③ 删运行时 freedMB 递归统计含 node_modules 子目录（不再报 0MB）④ dl_fetch https.get 路径 abort 监听结束后清理（不跨重定向累积）⑤ 取消异常带 canceled 标记、UI 抑制重复「下载失败」toast、巡检页 ETA 秒/分钟同口径、模型落位路径分隔符按平台口径） | 全平台 | 秒级 | 是 |
| `_tools/test_v09_08_release_surfaces.js` | unit | 否 | 否 | 临时目录 + 仓库副本（发版全量面门禁自测：① 门禁脚本对「新增引擎但 README/平台矩阵/第三方声明未同步」判红（构造缺失引擎的仓库副本，断言退出码非 0 且错误点名缺失面）② 对「README 删掉某个引擎 id」判红 ③ 对「第三方声明删掉 FunASR 许可与署名义务」判红 ④ 对「平台矩阵删掉某原生引擎名」判红 ⑤ 对「二进制登记删掉某模型文件哈希」判红 ⑥ 当前仓库自身跑门禁必须绿（说明清单与代码已同步）⑦ 门禁只读不改仓库（跑前后目录 mtime/内容不变）⑧ 门禁已接入 contract 门禁链与 release.yml 发布预检（源码契约）） | 全平台 | 秒级 | 是 |
| `_tools/test_v10_01_upgrade_uninstall_retry.js` | unit | 否 | 否 | 无（纯函数 + 源码契约，不写盘：升级「卸载旧版失败 : 2」修复守卫——① install_paths.isInsideDir（安装目录内子目录/兄弟目录/大小写/空值/posix）旧模块 update_paths 已删 ② installer.nsh 宏契约（不再按卷分支；customRemoveFiles 先 taskkill + atomicRMDir 两次 + Sleep 2000 + restoreFiles/Abort 保留；customUnInstallCheck 保留 IfErrors/$R0 判定、自动重试≤2 轮 taskkill+Sleep+uninstallOldVersion、中文重试框 MB_RETRYCANCEL/IDRETRY/SD IDCANCEL、${If} 配平、nsExec 栈平衡、Var 声明一次）③ 接线（main.js 无跨卷拦截、ui.js 恢复软件内安装按钮且模型目录告警保留、ipc_asr/ipc_settings 走 install_paths）④ README/CHANGELOG 文档面） | 全平台 | 秒级 | 是 |
| `_tools/test_v10_02_settings_masonry.js` | unit | 否 | 否 | 无（只读仓库文件：配置契约/渲染器/masonry 量测与观察逻辑/CSS/文档面源码契约） | 全平台 | 秒级 | 是 |
| `_tools/test_v10_03_plugin_perms.js` | unit | 否 | 否 | 临时目录 + 只读源码（V10-03 插件/适配器权限体系：① 插件名白名单 13 例全拒（路径分隔符/上跳/绝对路径/UNC/前导点/非 py/js）② resolvePlugin realpath 包含检查（用户覆盖优先 source=user、缺脚本回退 bundled、缺失给可行动原因、目录内符号链接逃逸拒收（posix）/junction 变体（win 平台分支）、builtinOnly 强制随包）③ findPlugin 旧签名兼容且穿越名返 null ④ registerEngine 拒收穿越 plugin 名与越界 protocol、接受合法声明 ⑤ pluginInventory 权限清单（python 含网络声明、native 不含、缺失如实标）⑥ diarize.findPlugin 同口径 ⑦ settings.pluginsBuiltinOnly 默认关/落盘/PUBLIC_KEYS ⑧ 接线（main configure+IPC+diarize builtinOnly、preload、asr enginesStatus 下发 plugins、ui 渲染与开关、css）⑨ IPC 基线 241→242） | 全平台 | 秒级 | 是 |
| `_tools/test_v09_selfaudit_all.js` | unit | 否 | 否 | 临时目录 + 只读源码（V09 全系自查 7 类真缺陷回归：① 同步远端清空笔记被跳过导致旧笔记复活 ② JSON Feed 仅音频无链接条目被跳过 ③ 评论图片下载失败导致归档相对链接序号错位 ④ 引擎模型下载成功后未清进度态导致删除后无法重下 ⑤ 评论抽屉切文件后旧请求失败污染新评论区 ⑥ 共享原生运行时删除未告知受影响引擎 ⑦ 队列快照恢复段重复 _podcast 键） | 全平台 | 秒级 | 是 |
| `_tools/verify_v09_mobile_realwin.js` | manual | 是 | 否 | 隔离 userData + 隔离 outDir（CDP 9414；设置页「手机访问（只读）」卡可见→默认关闭无监听→开关后匿名 401/错 token 401/health 匿名 200→渲染进程生成令牌→node 侧 library 200/media Range 206/text 200/outDir 外 403→切局域网绑定自动重启→关闭断开→0 JS 错→壳页 / 匿名 200 含门禁标记→带 Bearer 取 /api/library 分组） | Win | 分钟级 | 否 |
| `_tools/verify_v10_03_masonry_narrow_realwin.js` | manual | 是 | 否 | 隔离 userData + E2E 窗口尺寸钩子 KEEPSAKE_WIN_W/H（三段会话：S1 宽 1400 系统设置段两列；S2 窄 1000 守护/系统段单列且无卡重叠 + ASR 卡插件与权限块渲染（4 行/协议 v2）+ 「仅随包」真实点击往返（builtinOnly true→false、勾选态回落）+ 0 JS 异常；S3 宽 1400 复核两列） | Win | 分钟级 | 否 |
| `_tools/verify_v08_asr_engines_realwin.js` | manual | 是 | 否 | 隔离 userData（CDP 9396，真实 userData 拷贝 + PYTHONPATH stub 模块模拟 python 依赖） | Win | 分钟级 | 否 |
| `_tools/verify_v08_inapp_downloads_realwin.js` | manual | 是 | 否 | 隔离 userData（CDP 9398，真实 userData 拷贝） | Win | 分钟级 | 否 |
| `_tools/verify_v08_packaged_resources.js` | manual | 是 | 否 | 打包态 win-unpacked（先 `electron-builder --win nsis` 出包；隔离 userData + CDP 9402；PATH 前置基准 venv 模拟 python 依赖） | Win | 分钟级 | 否 |
| `_tools/verify_v08_kb_gennote_realwin.js` | manual | 是 | 否 | 隔离 userData（CDP 9391，真实 userData 拷贝 + localhost mock AI） | Win | 分钟级 | 否 |
| `_tools/verify_online_manifest.js` | manual | 否 | 是 | 真网匿名 HTTPS（Pages+jsdelivr 双源双清单验签，四心法铁证） | 全平台 | 秒级 | 否 |
| `_tools/verify_v07_09_recycle_realwin.js` | manual | 是 | 否 | 隔离 userData（CDP 9376，outDir/recycle 造真实文件） | Win | 分钟级 | 否 |
| `_tools/verify_v07_10_realwin.js` | manual | 是 | 否 | 隔离 userData（CDP 9378，种子含真实 aiKey 断言脱敏） | Win | 分钟级 | 否 |
| `_tools/verify_w8_followup_realwin.js` | manual | 是 | 否 | 隔离 userData（CDP 9371，outDir 造真实文件） | Win | 分钟级 | 否 |
| `_tools/verify_v07_08_risk_realwin.js` | manual | 是 | 否 | 隔离 userData（CDP 9372，预写 risk-state.json；真网断言已由 test_v07_08 ⑬ 单元级闭环，宿主复跑可选） | Win | 分钟级 | 否 |
| `_tools/verify_v07_08a_rename_realwin.js` | manual | 是 | 否 | 隔离 userData（CDP 9373，预写 subs.json 注入改名账本） | Win | 分钟级 | 否 |
| `app/test/secure.test.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `app/test/index-inline-syntax.test.js` | unit | 否 | 否 | 无 | 全平台 | 秒级 | 是 |
| `app/test/strategy.test.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |
| `app/test/download_source.test.js` | unit | 否 | 否 | 无 | 全平台 | 秒级 | 是 |
| `app/tools/e2e/feature-test.js` | integration | 否 | 否 | 隔离 userData | Win/mac | 分钟级 | 否 |
| `app/tools/e2e/smoke.js` | integration | 否 | 否 | 隔离 userData | Win/mac | 分钟级 | 否 |
| `app/tools/e2e/weread-channels-test.js` | live | 是 | 是 | e2e profile | Win/mac | 分钟级 | 否 |
| `app/tools/test-article-fixes-electron.js` | integration | 可选 | 否 | 临时目录 | 需 Electron | 分钟级 | 否 |
| `app/tools/test-article-fixes-unit.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 否 |
| `app/tools/test-china-platforms-unit.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 否 |
| `app/tools/test-p1-audit.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 否 |
| `app/tools/test-p1-observability.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 否 |
| `app/tools/test-p2-batch-a-unit.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 否 |
| `app/tools/test-p2-batch-b-qa-edge.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 否 |
| `app/tools/test-p2-batch-b-unit.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 否 |
| `app/tools/test-p2-batch-c-unit.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 否 |
| `app/tools/test-qa-edward-attack.js` | integration | 否 | 否 | 临时目录 | 需 Electron | 分钟级 | 否 |
| `app/tools/test-qa-edward-china-supplement.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 否 |
| `app/tools/test-qa-edward-p2c-edge.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 否 |
| `app/tools/test-qa-edward-queue-cancel.js` | integration | 否 | 否 | 临时目录 | 需 Electron | 分钟级 | 否 |
| `app/tools/test-qa-edward-rss.js` | contract | 否 | 否 | 临时目录+本地HTTP | 全平台 | 秒级 | 否 |
| `app/tools/test-qa-p2batcha.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 否 |
| `app/tools/test-qa-weread-edward.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 否 |
| `app/tools/test-queue-breaker-exempt.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 否 |
| `app/tools/test-rss-subscribe.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 否 |
| `app/tools/test-weread-subscribe.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 否 |
| `test/lint.test.js` | unit | 否 | 否 | 临时目录 | 全平台 | 秒级 | 是 |

## E2E data-testid 待办（2.3，需渲染层配合）

E2E 现用结构/文本选择器（`.side-item[data-view]`、`#viewHeading`、既有 id）。
以下稳定 `data-testid` 需在 `app/index.html` 添加后 E2E 再切换，添加前不要改 E2E 选择器：

- `nav-guard` / `nav-subs` / `nav-tasks` / `nav-library` / `nav-system`（五工作区侧栏项）
- `view-heading`（工作区标题）
- `task-url-input` / `task-add-btn` / `probe-strip`（任务粘贴框/加入队列/探测条）
- `setting-auto-cbz`（系统工作区 autoCbz 开关）
