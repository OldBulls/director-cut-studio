# Changelog

本项目以附注 Git Tag（`vX.Y.Z`）为准维护版本，不引入外部运行时依赖或 `package.json`。

## v0.7.2 (2026-12-26)

- `assets/official-catalog-hashes.json` 升至 `0.5.0`，追加 `dsbot-hive-video-components-55`（目录 `0.8.0`，规范化 SHA-256 `d5f427b3f5d4f76f64909b6cde1d7a93c302203369e57d9d574e172906a45703`）。保留内置 12、42、两条 46、51 和 157 索引的历史指纹。
- 增加回航地图、常驻工序条、证物墙翻牌和人机耗时账本的真实推荐与门禁回归。证物墙翻牌使用透视，仅允许 `remotion` 非高密文字段。推荐配置按十键契约校验。
- 增加发行验收开关，核验两代目录、镜头索引、署名和篡改拒绝。

## v0.7.1 (2026-12-26)

- **官方组件目录白名单升级至 51 组件（`v0.7.0`）并向后兼容历史 46/42/12 目录**：
  - `assets/official-catalog-hashes.json` 升至 `v0.4.0`，完整保留既有 `12` / `42` / `46` 目录指纹，追加 `dsbot-hive-video-components-51`（`kind: "official-51"`，`version: "0.7.0"`，`itemCount: 51`，Canonical JSON SHA-256 `320b26e1450c162427d804d0948550ca839c3954ad82c2f5796a613df08e34f8`），支持 `dsbot-hive 2.19.0` 新增的 5 个纯自研 MIT 双栈原语（`blind-slot-reveal-matrix`、`strike-to-rulebook-ledger`、`wallclock-milestone-sprint`、`detour-vs-direct-path-stage`、`synced-excerpt-metric-plaque`）；
  - 同步更新 `scripts/component-recommender.mjs` 提示与帮助口径、`SKILL.md`、`README.md`、`assets/mechanisms/README.md`、`references/03-component-selection-gate.md` 与 `references/08-ab-roll-product-narrative.md`；
  - 升级 `tests/phase1-gate-and-recommender.test.mjs` 兼容 46 与 51 目录，并新增 5 个新组件在 `remotion` / `hyperframes` 双引擎下的 Top-3 命中（`actionScore` 17..20）与 `component-gate`（`plan` / `keyframes`）全绿回归测试。

## v0.7.0 (2026-12-25)

- **新增双轨字幕 IR 契约与 `video-qc` 双语字幕硬门禁（零第三方依赖、零网络调用）**：
  - 新增 `schemas/bilingual-captions-v1.schema.json`（Draft 2020-12 全层级 `additionalProperties: false`，显式声明可选 `spoken_track.cues[].parent_id`、`words[]` 时序边界、`translation_track.cues[]` `oneOf` 互斥 `ref_cue_id`/`ref_cue_ids` 挂靠与 `baseline_cues_sha256` 契约）；
  - 新增 `scripts/lib/video-qc/bilingual-subtitles-rules.mjs` 并在 `scripts/video-qc.mjs` 显式导出 `INSPECT_ALLOWED_FLAGS`（`32 → 34` 项，新增 `--subtitle-mode` 与 `--spoken-baseline`），支持 `.json` 双轨 IR / 旧单轨、双 `Style` `.ass` 与 `.srt`/`.vtt`/`.bilingual.srt` 多格式解析；
  - 新增 4 个阻断型错误码（`SUBTITLE_SCHEMA_OR_MODE_INVALID`、`SUBTITLE_CLOCK_ISOLATION_VIOLATION`、`SUBTITLE_SPOKEN_CLOCK_DRIFT`，并复用同仓 `component-gate.mjs` 的 `SUBTITLE_OUT_OF_SAFE_ZONE`）组成 69 码闭集；双语宽限档告警 `SUBTITLE_LINE_NEAR_LIMIT` 仅归入顶层 `report.warnings` 且仅在 `bilingual` 生效，单轨模式与 `evaluateSubtitles()` 100% 保持 `v0.6.0` 硬限（`14/20`）兼容；
  - `schemas/video-qc-report.schema.json` 与 `validateQcReportSchema` 的 `subtitles` 字段升级为 `oneOf`（同时兼容 `v0.6.0` 存量 2 键与 `v0.7.0` 8 键摘要，顶层 27 键不变）。
- **文档与测试覆盖**：
  - 同步更新 `SKILL.md`、`README.md`、`references/01-workflow-and-state-gates.md`、`references/04-audio-and-stems.md`；
  - `tests/video-qc.test.mjs` 原样保留既有 34 组用例，新增 `QC-A31`–`QC-A36`（`40` 组用例、`69/69` 错误码全命中）；`tests/skill-compliance.test.mjs` 新增独立 Draft 2020-12 `*.schema.json` 校验段。

## v0.6.0 (2026-12-25)

- **新增轻量纯 Node.js `video-qc` 成片音画质检模块（零第三方依赖、零网络调用、零二进制）**：
  - 新增 `scripts/video-qc.mjs`（`inspect` / `verify` / `validate-reason` / `check-rules` 四子命令与严格 `ALLOWED_CLI_FLAGS` 白名单）及 `scripts/lib/video-qc/{canonical,reason-guard,timeline-audio-rules,ffprobe-runner}.mjs`；
  - 支持纯 Node ISOBMFF MP4 顶层 Box 与 `faststart` 解析、句柄级防并发改写散列、跨平台（macOS/Linux/Windows `.exe` 过滤与危险路径拦截）`ffprobe`/`ffmpeg` 调用、`ebur128` Summary 段提取与 `studio`/`project` 双档十进制精确比较、`blackdetect` 含防滥用窗口豁免、`silencedetect` EOF 自动闭合、有理数帧时钟与首尾哨兵边界核验、全分辨率切点抽帧、单行字幕 5 类规则及 `native-chapters.json` 校验；
  - 内置 Unicode 17.0 全部 4,174 个默认可忽略码位与敷衍词/机器代签黑名单，缺 `ffmpeg`/`ffprobe` 默认返回退出码 `3` 且支持 `--allow-degraded` 静态诊断（严禁推进正式阶段）。
- **新增/更新 Schema 与 `project-ctl.mjs` 后三阶段强门禁挂接**：
  - 新增 `schemas/video-qc-report.schema.json`（27 顶层键闭合 + `const: false` 防伪造）与 `schemas/draft-manifest.schema.json`（12 顶层键闭合）；
  - 更新 `schemas/project-state.template.json`（保持 `schemaVersion: 1`，新增 `qc_policy_version: 2`、`generation`、`evidence_generation`、`approval_binding`）与 `schemas/storyboard-manifest.template.json`（新增 `captions[]`、`allow_black_fade`、`black_fade_windows`）；
  - `scripts/project-ctl.mjs` 接入 `render`/`audio_qa`/`draft_ready` 真实质检门禁、`draft-manifest.json` 双入口、11 项 `approval_binding` 防篡改/防跨项拷贝核验、上游重提/换肤 `generation` 递增与精准级联清零，以及存量 `v0.5` 记录无损识别（`LEGACY_UNSIGNED_APPROVAL` 不误报篡改）。
- **文档与测试覆盖**：
  - 同步更新 `SKILL.md`、`README.md`、`references/01-workflow-and-state-gates.md`、`references/04-audio-and-stems.md`；
  - 升级 `tests/project-ctl.test.mjs` 并新增 `tests/video-qc.test.mjs`，完整覆盖 `QC-A01`–`QC-A30` 与 65/65 个错误码闭集验收。

## v0.5.0 (2026-12-25)

- **新增 `optional_gen_media`（Google Flow 按需空镜）13 项强校验门禁**：
  - `scripts/component-gate.mjs` 新增导出函数 `validateOptionalGenMediaSegment()`，并在 `runComponentGate()` 与 CLI 中新增 `--flow-home` / `--flow-sources` 参数（缺省按 `manifestPath` 自动推导，使 `project-ctl.mjs` 的 `plan` / `keyframes` 直调自动生效）；
  - 强制核验 `flow.{approvalId,assetId,jobId,attempt,outputIndex,muted:true}`、`audio:"muted"`、预算授权文件存在/未作废/`jobIds` 匹配/`project` 匹配、`sources.json` 资产存在/`usable:true`/`qc.verdict==="pass"`/四元组一致/`source_file` 路径与 SHA-256 一致、防路径穿越及跨平台（含 Windows 盘符大小写无关）路径比对；
  - 新增 `beat_id` 与结构模板 `allowedRoutes` 门禁（`FLOW_BEAT_MISSING` / `STRUCTURE_NOT_FOUND` / `BEAT_UNKNOWN` / `ROUTE_NOT_ALLOWED_FOR_BEAT`），同步约束带 `beat_id` 的其它路由段。
- **叙事结构与参考文档同步**：
  - `assets/structures/myth-vs-truth-split.json` 的 `common-trap-expose` beat 开放 `optional_gen_media` 路由（其余 3 个 beat 保持封闭）；
  - 同步更新 `SKILL.md`、`README.md` 与 `references/01-workflow-and-state-gates.md`、`references/03-component-selection-gate.md`、`references/06-video-templates-and-mechanisms.md`；完整保留 `v0.4.0` 的 `references/10-doubao-cli-second-opinion.md` 与官方目录哈希白名单。
- **测试覆盖**：
  - 新增 `tests/flow-fixture.mjs` 与 `tests/flow-gate.test.mjs`，覆盖 `optional_gen_media` 正例（`plan`/`keyframes`/CLI 显式与缺省/`project-ctl` 联动）、14 类负例错误码、非 Flow 段 `beat_id` 路由校验、路径穿越拦截及 Windows 路径大小写兼容测试。

## v0.4.0 (2026-12-15)

- 追加 `dsbot-hive 2.7.1` 官方组件目录兼容指纹（保留 2.7.0 指纹）。
- 新增可选豆包 CLI 第二意见参考分册（`references/10-doubao-cli-second-opinion.md`）与导航校验。

## v0.3.0

- 支持官方 46 组件目录与 157 镜头卡索引 Canonical JSON SHA-256 白名单校验。

## v0.2.0

- 新增 Phase 1 组件只读推荐、产品七拍 A/B-Roll 门禁、Express 直出显式授权与参考片深看飞轮。

## v0.1.0

- 初始 MIT 洁净室版本：环境探测、诚实状态机、参考片拆解校验、组件门禁与关键帧清单。
