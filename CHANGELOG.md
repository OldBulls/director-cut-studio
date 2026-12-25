# Changelog

本项目以附注 Git Tag（`vX.Y.Z`）为准维护版本，不引入外部运行时依赖或 `package.json`。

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
