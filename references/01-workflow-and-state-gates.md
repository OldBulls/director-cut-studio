# 工作流分档、诚实状态机与真源视觉路由

本文档规定 `director-cut-studio` 的双档复杂度分流、七阶段诚实状态机、人机确认边界与六类真源视觉路由规则。

## 1. 双档复杂度自动分流（Express vs Flagship）

开工初始化项目（`project-ctl.mjs init`）时，按目标时长、平台形态与用户意图选择档位；两档共用同一套清单结构与安全底线门禁，仅伸缩人工停顿次数：

| 对比维度 | **Express 快产档**（`--tier express`） | **Flagship 精品档**（`--tier flagship`） |
| --- | --- | --- |
| **适用片型** | 60–90 秒竖屏知识口播、痛点算账、单点功能快评 | 2–8 分钟横屏深度实机演示、产品首发宣传片、拟沉淀为模板的重点片 |
| **母钟锁定要求** | 强制（无真实母钟音频前不得进入 `render`） | 强制（母钟锁定并过无偏发音检查后才进入渲染） |
| **人工确认节点** | 默认在 `keyframes` 人工审图确认 1 次 + `draft_ready` 终审；仅当文稿已锁且用户明确要求「直接出片」时，须显式运行 `authorize-direct --script-locked --direct-note "<用户指令>"` 登记可审计授权后，方可跳过 `keyframes` 人工停顿先行完成 `render → audio_qa → draft_ready` 技术校验（不伪造 `human_approved`，终审前 `delivery_ready` 仍为 `false`） | **至少 2 次人工拍板**（严禁直出跳过）：① `brief/plan` 确认文稿、风格锁与预算；② `keyframes` 边听母钟音频切片边审看真实关键帧与接缝 |
| **高风险镜头预审** | 脚本校验关键帧哈希、字幕单行与安全区 | 额外挑最长文案、复杂实机录屏与跨段交接镜头做动态试片与无上下文盲看复述 |

## 2. 七阶段诚实状态机与推进规则

项目状态保存在 `<project-dir>/director-project.json`（模板见 `schemas/project-state.template.json`），由 `scripts/project-ctl.mjs` 统一维护，**严禁手改 JSON 跳级或伪造审批状态**：

```text
brief ──► breakdown ──► plan ──► keyframes ──► render ──► audio_qa ──► draft_ready
                                                                          │
                                                    （止步于待审草稿，严禁自动触发公开发布）
```

### 核心诚实度约束

1. **`technical_passed`、`human_approved` 与 `delivery_ready` 三态严格分离**：
   - `technical_passed`：仅表示当前阶段绑定了有效 `--evidence` 并通过脚本技术门禁（推进至 `draft_ready` 时自动强制执行 `verify-boundary` 密钥/私有路径/软链/受限字体扫描，任何档位均不可绕过）；
   - `human_approved`：仅在收到创作者本人真实审看确认后显式传 `--human-approved` 时才置为 `true`；**严禁将脚本退出码 `0` 或直出授权伪造为 `human_approved: true`**；
   - `delivery_ready`：仅表示待审草稿包已同时具备技术闭环与创作者真实确认，可由创作者本人前往平台手动发布。未获 `draft_ready --human-approved` 真实人工确认前，**`delivery_ready` 恒为 `false`**。
2. **Express 显式直出技术推进授权（`express_direct_auth`，默认关闭）**：
   - 仅限 `tier === "express"` 项目（`flagship` 档一律拒绝）；必须通过 `project-ctl.mjs authorize-direct --dir <proj> --script-locked --direct-note "<用户明确要求直接出片的指令依据>"`（或在 `advance` 中显式附带 `--express-direct --script-locked --direct-note "<用户指令>"`）写入可审计记录，禁止默认放行；
   - 登记该授权后，允许在 `keyframes.technical_passed === true` 且 `keyframes.human_approved === false` 的前提下依序完成 `render → audio_qa → draft_ready` 技术校验（不跳过任何证据、渲染、音频或隐私边界门禁，且 `keyframes/render/audio_qa/draft_ready` 的 `human_approved` 均保持真实 `false`）；
   - 当直出技术路径抵达 `draft_ready` 时，`draft_ready.technical_passed === true`、`draft_ready.human_approved === false`、**`delivery_ready === false`**；待创作者本人完整审看成片与音画并执行 `advance --to draft_ready --human-approved` 后，`delivery_ready` 方变为 `true`（同时如实保留 `keyframes.human_approved === false`，无需事后补写关键帧人工确认）。
3. **禁止跳级与禁止自动发布**：
   - 未完成前序阶段技术校验与证据绑定时，`project-ctl.mjs advance` 返回退出码 `1` 阻断推进；
   - 状态机终点固定为 `draft_ready`（`auto_publish_allowed: false`），任何脚本与 Agent 均不得代点各平台的公开发布按钮。
4. **显式风格锁（`lock-style`）与上游变更 `generation` 级联失效**：
   - 进入 `plan` 前必须通过 `project-ctl.mjs lock-style` 显式锁定本期 `structureId` 与 `skinId`；若在进入 `plan` 之后修改风格，或对既有已完成阶段重提 `--evidence`，状态机自动递增 `generation` 并级联清零全部下游阶段的 `technical_passed` / `human_approved` / `approval_binding`（保留未变动上游批准），彻底杜绝改稿换肤后沿用旧签字。
5. **11 项人工审批指纹锁（`approval_binding`）与存量 `v0.5` 兼容**：
   - `keyframes` 与 `draft_ready` 人工确认须提供非机器 `--reviewer` 与实质 `--note`（剥离空白、标点及 Unicode 17.0 4,174 个可忽略码位后 `>= 4` 字且非敷衍词），写入含 `projectId`/`stage`/`generation`/`evidence_sha256`/`report_digest`/`video_sha256`/`approval_digest` 的 11 键绑定块；`status` 只读实时复核成片与前序证据 SHA-256 及绑定块完整性（手改或跨项目拷贝报 `TAMPERED_HUMAN_APPROVAL` 并将 `delivery_ready` 置 `false`）；
   - 存量 `v0.5` 未签字记录自动无损升级至 `qc_policy_version: 2`；存量 `v0.5` 已签字无绑定记录在 `status` 标为 `LEGACY_UNSIGNED_APPROVAL`（不改原盘、不误报篡改、`delivery_ready: false`），补签一次即可升入指纹锁。

### 七阶段输入、门禁与证据对照表

| 阶段 ID | 核心职责 | 必过门禁 / 检查动作 | 推进所需关键证据（`--evidence`） |
| --- | --- | --- | --- |
| `brief` | 明确受众、核心论点、双轨文稿、平台画幅与 `$0` 本机或付费预算边界 | 违禁导流词扫描；若含付费生成请求，须先获用户预算授权 | 锁定后的文稿或项目简报文档 |
| `breakdown` | （有参考片时）拆解参考视频节奏与原创改造方案；（无参考片时）登记原创结构说明 | `ref-breakdown.mjs validate`（核验 `adapt_plan` 与零原片盗用） | `reference-breakdown.json` |
| `plan` | 基于真实母钟时长切分段落，完成每段视觉路由与 Top-3 机制选型 | `component-gate.mjs check --stage plan`（由 `project-ctl.mjs advance` 自动直调；产品项目走 `product-ab-roll`，纯知识项目走 `--mode legacy-knowledge` + 官方 `--catalog`） | `storyboard-manifest.json` |
| `keyframes` | 由场景代码带入本期真实最长文案与真实截图产出关键帧及接缝帧 | `project-ctl.mjs advance --to keyframes` 联动 `keyframe-manifest.mjs verify` + `component-gate.mjs check --stage keyframes` | `keyframes-manifest.json`（及可选 `contact-sheet.png`） |
| `render` | 调用 `hyperframes` 或 `remotion` 完成分段/全片渲染与动态自检 | `video-qc.mjs inspect`（`scope` 需 `video`/`full`，过容器、分辨率、画幅、帧率、黑帧防滥用窗口豁免与切点边界） | `video-qc-report.json`（绑定现行 `storyboard-manifest.json` 哈希） |
| `audio_qa` | 无偏中英专名发音盲转复核、音效/BGM 让位混音、响度真峰值与逐句审听 | `video-qc.mjs inspect --scope full`（真峰值、综合响度、无异常死静音、音画同步与单默认音轨）及逐句实听 | `video-qc-report.json`（`scope: "full"`） |
| `draft_ready` | 导出带 `faststart` 的最终 MP4 与平台原生章节文件，执行隐私边界扫描 | `video-qc.mjs verify --require-faststart`、前序证据与章节/封面哈希零漂移复核、`project-ctl.mjs verify-boundary` | `video-qc-report.json` 或闭合 12 键 `draft-manifest.json` |

> 分镜与字幕扩展：`storyboard-manifest.json` 支持顶层 `captions[]`（上屏单行字幕轨，与 `audio_master.script_segments` 物理隔离）及段落级 `allow_black_fade`（仅首段片头 `<=0.6s`/末段片尾 `<=0.8s` 生效，中段无效）与 `black_fade_windows[]`（单窗 `<=1.0s`、全片累计 `<=min(2.0s,10%)` 且须填实质理由）。双语场景可通过 `schemas/bilingual-captions-v1.schema.json` 在 `video-qc.mjs inspect` 传入 `--subtitles`、`--subtitle-mode bilingual` 与同构单轨 `--spoken-baseline` 执行零漂移与安全区门禁。

## 3. 六类真源视觉路由与事实红线

在 `storyboard-manifest.json` 的每个 `segments[]` 中，必须按信息证据职责显式声明 `visual_route`（全技能分镜清单、结构模板 `allowedRoutes` 与 `component-gate.mjs` 仅接受以下 6 个唯一合法枚举值，留空或填写未定义值均直接报错并以退出码 `1` 阻断）：

| 视觉路由值 | 适用内容 | 硬性质量与事实红线 |
| --- | --- | --- |
| `parametric-code` | 核心数字对比、步骤清单、关系流图、终端回显、结论收束 | 必须采用参数化代码实时渲染真实文案，禁止用无法改底层数据的预烘焙死视频贴字幕框充数 |
| `real_capture` | 软件界面操作、网页实机演示、命令行真实运行过程 | 上屏前必做逐秒凭证排查与安全区间夹断；目标区域推近 1.6–2.4 倍保证可读，禁整窗小字干播 |
| `official_evidence` | 公开规范条款、学术论文、官方公告、真实后台账单截图 | 必须使用真实来源并标注出处；**严禁伪造看似官网、权威媒体或系统后台的假网页/假界面** |
| `sourced_chart` | 成本递增曲线、实测跑分对比、市场统计图表 | 图形几何比例必须由真实数值驱动并在画内注明口径来源，严禁编造无出处统计数字 |
| `real_footage` | 真人出镜口播（A-roll）、产品硬件实拍、现场纪实画面 | 保持人物眼神、口型与自然气口连贯，无关路人或未授权他人在场画面不上屏 |
| `optional_gen_media` | 纯氛围隐喻空镜、无文字物理场景示意（默认关闭） | **必须先过预算授权闸门**（含 Google Flow 生成视频：预算授权 = `flow.approvalId`）；严禁让生图/生视频模型直接绘制汉字、品牌名、精确数字或充当实机操作证据 |

> `optional_gen_media` 段**必须**带 `beat_id`，且该 beat 的 `allowedRoutes` 必须包含 `optional_gen_media`（否则 `FLOW_BEAT_MISSING` / `BEAT_UNKNOWN` / `ROUTE_NOT_ALLOWED_FOR_BEAT` / `STRUCTURE_NOT_FOUND`）。Google Flow 段还必须带 `flow.{jobId,attempt,outputIndex,assetId,approvalId,muted:true}`、顶层 `audio:"muted"`，并过 `component-gate` 的 13 条 Flow 真校验（`FLOW_APPROVAL_MISSING` / `FLOW_ASSET_NOT_USABLE` / `FLOW_SOURCE_SHA_MISMATCH` 等，见 `scripts/component-gate.mjs`）。
