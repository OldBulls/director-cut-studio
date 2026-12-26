---
name: director-cut-studio
description: 面向知识口播与产品宣传视频的导演编排与质量门禁中枢（导演级视频工坊）。当用户需要把文稿/产品做成口播或实机演示视频、拆解参考视频节奏做原创改编、设计分镜导演板、按可见动作做组件候选选型与许可校验、核验真实关键帧与接缝、动态组合视频模板或将重点成片提纯为模板、规范口播音频粗剪与可选人声分轨边界时触发。最高交付至本地成片与待审草稿，绝不代点公开发布。
---

# director-cut-studio · 导演级视频工坊

本技能是**轻量、跨平台、零第三方依赖**的视频创作导演编排与质量门禁中枢。它**不重造底层渲染引擎**，而是通过确定性的状态机、四层动态资产库与命令行门禁，把控从选题拆解、母钟音频锁定、逐镜真源路由、Top-3 机制选型、真实关键帧审看到成片听审的全流程，并按需调度本机已安装的脚本、卡词、渲染与审听技能。

## 1. 启动铁律：先探测环境、走 $0 本机保底、母钟先行

1. **只读探测先行**：接手任务先运行 `node <skill-dir>/scripts/env-probe.mjs --json`，摸清本机 Node、Python（识别 `<3.14` 语音兼容度与断链虚拟环境）、FFmpeg、浏览器及已装协作技能，不盲目假设环境、不静默联网装大包。
2. **默认 `$0` 纯本机闭环**：优先采用「代码参数化动效（`hyperframes` / `remotion`）+ 真实产品截图/录屏 + 创作者自录音或本地语音 + `CC0` 物理音效」完成高质量出片，零付费账号即可跑通。
3. **双档自动分流**：
   - **Express 快产档**（`60–90s` 日更竖屏痛点口播/快评）：底线门禁全跑；默认在 `keyframes` 确认 1 次；仅当文稿已锁且用户明确要求「直接出片」时，须先通过 `project-ctl.mjs authorize-direct --script-locked --direct-note "<用户指令>"` 显式登记可审计授权，方可跳过 `keyframes` 人工停顿先行完成 `render → audio_qa → draft_ready` 的技术校验（期间不伪造任何 `human_approved`，在创作者终审成片前 `delivery_ready` 保持 `false`）。
   - **Flagship 精品档**（`2–8min` 深度横屏实机/产品首发/模板母片）：强制经过「文稿与风格锁确认」+「边听母钟原声切片边审真实关键帧与接缝」两次人工拍板，高风险镜头须做动态试片与独立盲看复述。
4. **先锁文稿与母钟，再进整片渲染**：未拿到真实录音/配音与词级时间轴前，最高只做到 `keyframes` 静态审看，严禁按估算语速强渲整片视频。

## 2. 十二条一票否决硬红线

1. **母钟未锁禁出整片**：禁止用慢推、死定格去硬凑未录音的估算时长。
2. **双轨文本隔离与无偏发音盲转**：屏幕展示 `display_text` 与送配音 `tts_text` 物理分离；发音准度检查**必须用 `initial_prompt=None` 无偏盲转**并单独切片核对英文专有名词，严禁喂台词提示「脑补纠错」，严禁为跑分篡改配音底层采样参数毁掉自然音色。
3. **标准六路路由与逐段 Top-3 候选比较**：每段 `visual_route` 必须取 `references/01` 定义的 6 个合法枚举值之一（留空或未定义值直接阻断）；其中 `parametric-code` 段必须按「观众眼见的对象与动作（`visible_action`）」登记至少 3 个候选的具体采纳/淘汰理由，严禁偷懒退化成纯大字 PPT 页；`optional_gen_media`（含 Google Flow 按需空镜）段必须填写 `beat_id`（匹配结构 `allowedRoutes`）并通过 `flow.approvalId` 预算授权、静音与 SHA-256 等 13 项真校验。
4. **真源归真**：禁止伪造看似官网/后台的假网页与假 UI，禁止编造无出处统计数据，**严禁让 AI 生图/生视频直接绘制汉字、机构名或精确数字**。
5. **真实内容关键帧与指纹锁**：关键帧必须由当前工程带入本期真实最长文案、真实截图与字幕直出并校验 SHA-256，禁止用概念生图或旧图冒充。
6. **纯净画面铁律**：**严禁在画内自绘播放进度条或顶部常驻章节黑框**；章节一律同步输出 `native-chapters.json`（第 1 段从 `0` 秒开始）。
7. **100% 单行字幕零孤字、双语时钟隔离与安全区**：单轨中文竖屏 `≤ 14` 字、横屏 `≤ 20` 字（双语模式中文宽限 `15 / 21..22` 记顶层告警、英文 `≤ 36 / 44` 字符，去尾标点、零折行孤字与英文劈词），双语译文严禁回写原声时钟（`affects_spoken_clock: false`、`spoken_clock_drift_ms === 0`），全部文字与关键前景严格落在安全区内。
8. **录屏凭证物理夹断与推近可读**：实机录屏上屏前必按 `1fps` 通扫密钥/IP/验证码/私域码，在取源时间上物理夹断安全区间或实心遮罩；焦点区推近 `1.6x–2.4x` 确保等效 1080p 字高 `≥ 24px`，单次推近 `≤ 1.4s`、纯滚动 `≤ 2.0s`。
9. **焦点有序移交与阅读窗**：新聚光或新标注出现前旧高亮先退位；信息落定后留足 `≥ 0.85s` 稳定阅读窗，相邻段优先同载体几何交接。
10. **干净配音/录音禁默认分轨**：干净本地 TTS 与安静环境录音**严禁默认跑人声分离或重度降噪**（防啃坏高频齿音产生金属伪影）；仅嘈杂干声抢救或参考片拉片拆伴奏时按需走外部旁路。
11. **商业许可白名单与付费前置授权**：硬拦截 `PolyForm-NC`、`CC-BY-NC`、`GPL`、`not-established` 组件与禁再分发商业字体；任何会产生第三方 API 扣费的生成请求，未获用户预算授权前一律阻断。
12. **诚实状态机与绝不代发**：严格区分 `technical_passed`（脚本技术通过）、`human_approved`（创作者人工批准，强制附非敷衍 `--reviewer`/`--note` 与 11 项 `approval_binding` 指纹锁）与 `delivery_ready`（最终人工确认且成片/报告实时哈希无漂移后方可交付手动发布）；`render`/`audio_qa`/`draft_ready` 强制接入 `video-qc.mjs` 真成片质检报告，上游改稿或换肤自动递增 `generation` 级联失效下游；状态终点止步 `draft_ready`，**严禁自动点击任何平台公开发布**。

## 3. 与本机可选视频/音频技能的协同分工

以下技能均为**可选协作方**（由 `env-probe.mjs` 自动识别，未装不阻塞本技能自身门禁）：
- **脚本与拉片**：上游脚本/文稿环节（前 3 秒钩子与防划走节奏）、`yt-dlp-watch` / `watch`（提取参考片字幕、元数据与观察帧）→ 交 `ref-breakdown.mjs` 做合规改编校验。
- **词级卡点与实机镜头**：有旁白视频交 `kelip-edit` 算词级挂靠帧与呼吸停顿（真人 5 层 / 无真人关 host 层走 4 层）；网页与软件宣传镜头交 `video-shotcraft`。
- **双底座按需渲染**：轻量 HTML/CSS/零重依赖工程优先 `hyperframes`；复杂多轨组件、3D 镜头与长视频优先 `remotion`，两者共用同一份 `storyboard-manifest.json` 与皮肤 Tokens。
- **音效混音与听审**：`sound-effects` / `sfxmint`（克制挂载 `CC0` 物理音效、原声区 BGM 让位、真峰值 `≤ -1.0 dBTP`）→ `earshot` 等本机已装音频审听技能（逐句四项监听与无偏发音终检）。

## 4. 核心阶段工作流与六大脚本命令

所有脚本仅用 Node.js `>=22.19` 内置模块，统一退出码：`0=通过`，`1=门禁拦截`，`2=参数/格式非法`，`3=缺可选外部工具（如 ffmpeg）`。状态链固定为：`brief → breakdown → plan → keyframes → render → audio_qa → draft_ready`。

```bash
# 1. 环境只读探测
node <skill-dir>/scripts/env-probe.mjs --json

# 2. 项目初始化、显式锁定四层风格、（可选 Express 直出显式授权）、推进状态机与交付前隐私边界核查
node <skill-dir>/scripts/project-ctl.mjs init --dir <proj> --title "项目名" --tier express --engine hyperframes --json
node <skill-dir>/scripts/project-ctl.mjs lock-style --dir <proj> --structure conflict-ledger-60s --skin alert-ledger --reason "成本反差短口播" --json
node <skill-dir>/scripts/project-ctl.mjs authorize-direct --dir <proj> --script-locked --direct-note "文稿已锁，用户明确要求直接出片" --json
node <skill-dir>/scripts/project-ctl.mjs advance --dir <proj> --to plan --evidence <proj>/storyboard-manifest.json --json
node <skill-dir>/scripts/project-ctl.mjs verify-boundary --dir <proj> --json

# 3. 参考视频拆解初始化、原创改编合规校验与审阅版 Markdown 导出
node <skill-dir>/scripts/ref-breakdown.mjs init --out <proj>/reference-breakdown.json --title "参考片" --source "<url>" --duration 60 --json
node <skill-dir>/scripts/ref-breakdown.mjs validate --file <proj>/reference-breakdown.json --json
node <skill-dir>/scripts/ref-breakdown.mjs export-md --file <proj>/reference-breakdown.json --out <proj>/reference-breakdown.md --json

# 4. 分镜规划（plan）与真实关键帧（keyframes）组件选型/去重/许可证白名单门禁
# 产品口播默认模式（product-ab-roll，使用官方 55 组件 v0.8.0 + 157 镜头卡 + product-brief，兼容 51/46/42）
node <skill-dir>/scripts/component-recommender.mjs build-brief --product-brief <proj>/product-brief.json --script-timeline <proj>/script-timeline.json --out <proj>/storyboard-brief.json --json
node <skill-dir>/scripts/component-recommender.mjs recommend --brief <proj>/storyboard-brief.json --catalog <video-components>/catalog.json --shot-index <video-components>/shot-cards-index.json --emit-manifest-draft <proj>/storyboard-manifest.json --json
node <skill-dir>/scripts/component-gate.mjs check --manifest <proj>/storyboard-manifest.json --product-brief <proj>/product-brief.json --catalog <video-components>/catalog.json --shot-index <video-components>/shot-cards-index.json --stage plan --json
# 纯知识口播兼容模式（legacy-knowledge，默认使用内置 12 条机制目录；含 optional_gen_media 段自动推导 --flow-home / --flow-sources，也可显式指定）
node <skill-dir>/scripts/component-gate.mjs check --mode legacy-knowledge --manifest <proj>/storyboard-manifest.json --stage plan --catalog <skill-dir>/assets/mechanisms/catalog.json --json
node <skill-dir>/scripts/component-gate.mjs check --mode legacy-knowledge --manifest <proj>/storyboard-manifest.json --stage keyframes --catalog <skill-dir>/assets/mechanisms/catalog.json --json

# 5. 参考片深看飞轮 L0 离线拆片（14 维 craft_anatomy）与关键帧抽帧核验
node <skill-dir>/scripts/flywheel-digest.mjs --source-adapter direct-input --file <sample.mp4> --out-dir <proj>/fw-out --json
node <skill-dir>/scripts/keyframe-manifest.mjs plan --manifest <proj>/storyboard-manifest.json --out <proj>/keyframes-manifest.json --include-seams --json
node <skill-dir>/scripts/keyframe-manifest.mjs verify --kf <proj>/keyframes-manifest.json --json
node <skill-dir>/scripts/keyframe-manifest.mjs sheet --video <proj>/preview.mp4 --kf <proj>/keyframes-manifest.json --out <proj>/contact-sheet.png --json

# 6. 成片音画与单/双语字幕硬质检（render/audio_qa/draft_ready 强门禁、离线验真与人工理由防敷衍）
node <skill-dir>/scripts/video-qc.mjs inspect --video <proj>/final.mp4 --manifest <proj>/storyboard-manifest.json --subtitles <proj>/bilingual.ir.json --subtitle-mode bilingual --spoken-baseline <proj>/spoken.ir.json --chapters <proj>/native-chapters.json --require-faststart --extract-frames-dir <proj>/qc-frames --out <proj>/video-qc-report.json --json
node <skill-dir>/scripts/video-qc.mjs verify --report <proj>/video-qc-report.json --video <proj>/final.mp4 --manifest <proj>/storyboard-manifest.json --require-faststart --json
node <skill-dir>/scripts/video-qc.mjs validate-reason --reviewer "创作者" --reason "已核对全片画面、字幕与人声听感无误" --json
```

## 5. 四层动态模板选型与官方资产白名单边界

- **拒绝整片焊死的固定套模**：每次按「内容意图标签 + 目标平台画幅 + 近期轮换防重」从 **L1 叙事结构**（`assets/structures/` 5 套，含通用产品七拍 `product-value-ab-roll`）× **L2 参数化静音机制与镜头卡**（纯知识内置 12 条或官方 55 组件 v0.8.0 + 157 镜头卡，兼容 51/46/42，均受 `assets/official-catalog-hashes.json` Canonical JSON SHA-256 白名单验真）× **L3 去品牌皮肤 Tokens**（`assets/skins/` 4 套，仅引用系统或 `SIL OFL` 开源字体名）× **L4 平台规格**动态组合。
- **Phase 1 静态资产边界**：门禁强制要求显式传入经官方哈希白名单验真的 `--catalog`（产品模式配官方 55 目录 v0.8.0 + 157 镜头卡索引，兼容旧 51/46/42 目录），全局关闭未登记的 `custom-authored` 直通，并在通过时输出 `required_attributions[]` 保护 Apache-2.0 署名完整。

## 6. 参考分册按需导航（`references/`）

| 当前任务或决策点 | 必读分册路径 |
| --- | --- |
| 选择 Express/Flagship 档位、推进 7 阶段诚实状态机、分配 6 类真源视觉路由 | `references/01-workflow-and-state-gates.md` |
| 拆解外部参考视频、填写词级锚点与原创 `adapt_plan`、规避原片素材侵权 | `references/02-reference-video-breakdown.md` |
| 编写 Top-3 机制候选理由、过许可证白名单、处理实机录屏凭证夹断与关键帧验真 | `references/03-component-selection-gate.md` |
| 锁定母钟音频、无偏英文发音盲转、真人口播外科粗剪、响度峰值与人声分轨边界 | `references/04-audio-and-stems.md` |
| 查询外部渲染器与开源工具自装建议、商业授权阈值与上游许可证红线 | `references/05-optional-upstream-tools.md` |
| 组合 L1–L4 四层动态模板、核对各平台安全区与字幕规格 | `references/06-video-templates-and-mechanisms.md` |
| 把控段落张弛、单镜主次、动效停顿、画面清晰可读、声音节制与成片自检 | `references/07-choreography-and-aesthetics.md` |
| 编写通用产品简报、运行七拍 A/B-Roll 编排与确定性只读组件推荐 | `references/08-ab-roll-product-narrative.md` |
| 执行收藏夹/参考片 L0 离线深看、配额地址守卫与 14 维审美笔记沉淀 | `references/09-flywheel-cleanroom-sop.md` |
| 参考片拆解后按需征求豆包 CLI 第二意见（默认关闭，不参与门禁） | `references/10-doubao-cli-second-opinion.md` |
