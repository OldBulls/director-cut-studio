# director-cut-studio · 导演级视频工坊

面向 AI Agent 与创作者的**轻量、跨平台、零依赖**视频导演编排与质量门禁中枢。  
本技能**不重造渲染器**，而是把「环境探测 → 项目诚实状态机 → 参考视频拆解 → 组件选型与许可门禁 → 关键帧抽帧验真」固化为可执行的本地命令行门禁，无缝衔接你已有的脚本、卡词、渲染与审听技能。

## 核心特性

- **MIT 许可、零第三方依赖**：本技能的脚本、模板、测试与文档由本项目自行编写并采用 MIT 许可；除 `references/05` 所列外部工具名称和链接仅作说明外，不包含第三方代码、文本、媒体或字体，亦不宣称对外部思想或通用方法拥有排他原创权。全部脚本基于 Node.js `>=22.19` 内置 ESM 模块，无 `node_modules`、无二进制资产、无网络外发调用，天然兼容 macOS / Windows / Linux。
- **诚实状态机**：严格分离 `technical_passed`（脚本技术校验通过）、`human_approved`（人工审看批准）与 `delivery_ready`（真实人工终审确认后才可交付手动发布）；Express 快产档仅在显式登记「文稿已锁 + 用户明确要求直接出片」可审计授权（`authorize-direct`）后，才允许跳过 `keyframes` 人工停顿先行跑完技术门禁（不伪造 `human_approved`，终审前 `delivery_ready` 保持 `false`；Flagship 档强制关键帧人工审看），最高阶段止步于 `draft_ready`，**禁止自动推进至 `published`**。
- **合规先行**：内置参考视频原创改编校验、组件 Top-3 候选理由门禁、许可证白名单拦截（硬阻断 PolyForm-NC / CC-BY-NC / GPL / 未清权项）及项目边界脱敏扫描。
- **双渲染底座无关**：同一套清单与门禁同时适配 `hyperframes`（轻量 HTML/CSS）与 `remotion`（复杂 React/3D），离线无渲染器即可完整运行全部校验与自测。

## 组件目录兼容性

`v0.7.2` 支持 `dsbot-hive 2.23.0` 的 55 项目录（`v0.8.0`）和原 157 张镜头卡。新增回航地图、常驻工序条、证物墙翻牌和人机耗时账本。证物墙翻牌含透视，只用于 `remotion` 非高密文字段，其余三项支持双引擎。内置知识目录保留 12 项，底座 16 张镜像不可替代官方目录。

发行验收在常规测试外，设置 `HIVE_VC` 指向待验组件目录、`DCS_CATALOG_55_PATH` 与 `DCS_CATALOG_51_PATH` 分别指向两份正式目录文件、`DCS_REQUIRE_55=1`，运行 `node --test tests/*.test.mjs`。仅检查内置白名单不能代替跨仓联调。

`dsbot-hive 2.19.0` 将官方组件目录扩容至 **51 项（`v0.7.0`）**，新增 5 个纯自研 MIT 双栈参数化原语；`assets/official-catalog-hashes.json`（`v0.4.0`）新增 `dsbot-hive-video-components-51` 白名单指纹，并完整保留历史 46 项（`v0.6.0`，含 2.7.0/2.7.1 双指纹）与 42 项（`v0.5.0`）目录指纹，确保全版本向后兼容校验。

## 与现有视频技能的协作关系

```text
上游脚本/文稿环节 + 参考视频拉片 (yt-dlp-watch / watch)
                            │
                            ▼
    director-cut-studio（本技能：环境探测 · 状态机 · 拆解校验 · 选型门禁 · 关键帧验真）
                            │
        ┌───────────────────┴───────────────────┐
        ▼                                       ▼
 口播/知识讲解 (kelip-edit)              产品宣传/镜头卡 (video-shotcraft)
        └───────────────────┬───────────────────┘
                            ▼
             双底座渲染 (hyperframes / remotion)
                            ▼
      音效与听审验真 (sound-effects / sfxmint / earshot) → 人工审定后手动发布
```

> 上述衔接技能均为**可选**，缺失时不阻塞本技能的环境探测、项目规划、拆解校验与门禁运行。

## 目录结构

```text
director-cut-studio/
├── SKILL.md                  # 技能主入口与触发规则
├── README.md                 # 本说明文档
├── CHANGELOG.md              # 版本变更日志
├── LICENSE                   # MIT License (Copyright (c) 2026 OldBulls)
├── THIRD_PARTY_NOTICES.md    # 许可说明与外部工具参考边界
├── references/               # 01–10 状态门禁、拆解、选型、音频、外部工具、模板、审美、A/B-Roll 与深看飞轮指南
├── assets/                   # 叙事结构(5) / 皮肤 Tokens(4) / 自编机制卡(12) / 权重与官方哈希白名单 / 原语(2)
├── templates/                # 通用中性产品简报模板（product-brief.generic.json）
├── schemas/                  # 3 份结构化模板 + 6 份校验 Schema
│   ├── project-state.template.json
│   ├── breakdown.template.json
│   ├── storyboard-manifest.template.json
│   ├── product-brief.schema.json
│   ├── storyboard-brief.schema.json
│   ├── craft-anatomy.schema.json
│   ├── video-qc-report.schema.json
│   ├── draft-manifest.schema.json
│   └── bilingual-captions-v1.schema.json
├── scripts/                  # 零依赖 Node.js ESM 门禁、推荐、成片质检与离线深看脚本
│   ├── lib/fs-safe.mjs       # 跨平台安全路径、realpath、junction 检测、魔数头、SHA-256
│   ├── lib/official-assets.mjs # 跨技能资产定位、Canonical JSON SHA-256 与 10 键校验器
│   ├── lib/jsonl-ledger.mjs  # 原子硬链锁 + event_id + crc32 JSONL 账本
│   ├── lib/video-qc/         # 成片质检核心纯函数库（canonical / reason-guard / timeline-audio-rules / bilingual-subtitles-rules / ffprobe-runner）
│   ├── env-probe.mjs         # 只读多媒体、音频与飞轮 L0/L1 环境探测
│   ├── project-ctl.mjs       # 项目初始化、风格锁、Express 直出授权、直调门禁状态机（含 video-qc 与 11 项签字锁）与边界扫描
│   ├── ref-breakdown.mjs     # 参考视频拆解（含 14 维 craft_anatomy）、合规校验与 Markdown 导出
│   ├── flywheel-digest.mjs   # 零内置 HTTP 调用的三源离线深看拆片（配额与地址双层守卫）
│   ├── component-recommender.mjs # 产品简报转分镜需求单（build-brief）与官方 55+157 只读推荐（兼容 51/46/42）
│   ├── component-gate.mjs    # 强校验门禁（哈希白名单、产品 A/B-Roll 证据、许可等值与 Apache 署名、optional_gen_media 13 项 Flow 真校验与 beat 路由核验）
│   ├── keyframe-manifest.mjs # 关键帧/接缝清单、SHA-256 校验与可选 FFmpeg 网格图
│   └── video-qc.mjs          # 轻量纯 Node.js 成片音画硬质检（inspect / verify / validate-reason / check-rules）
└── tests/                    # Node 原生 node:test 跨平台单元测试与合规自检
```

## 统一退出码规范

| 退出码 | 含义 |
|---|---|
| `0` | 通过 / 执行完成 |
| `1` | 门禁校验未通过（查看输出 JSON 的 `errors` 与修复建议） |
| `2` | 参数错误、JSON 格式非法或路径不合规（零写盘） |
| `3` | 缺失可选外部工具（`keyframe-manifest.mjs sheet` 缺 `ffmpeg`，或 `video-qc.mjs inspect` 缺 `ffprobe`/`ffmpeg` 时返回） |

## 常用命令示例

```bash
# 1. 只读探测本机多媒体环境（Node/Python/FFmpeg/Chrome/视频技能/音频工具与断链 venv）
node scripts/env-probe.mjs --json

# 2. 初始化项目与诚实状态机（在项目目录下生成 director-project.json）
node scripts/project-ctl.mjs init --dir ./my-video --title "60秒产品拆解" --tier express --engine hyperframes --json
node scripts/project-ctl.mjs status --dir ./my-video --json
node scripts/project-ctl.mjs lock-style --dir ./my-video --structure conflict-ledger-60s --skin warm-editorial --reason "适合快节奏对比口播" --json
# （可选：仅 Express 档且文稿已锁 + 用户明确要求直接出片时显式登记授权，不伪造 human_approved）
node scripts/project-ctl.mjs authorize-direct --dir ./my-video --script-locked --direct-note "文稿已锁，用户明确要求直接出片" --json
node scripts/project-ctl.mjs advance --dir ./my-video --to breakdown --evidence ./my-video/reference-breakdown.json --json
node scripts/project-ctl.mjs verify-boundary --dir ./my-video --json

# 3. 参考视频拆解初始化、合规校验与导出审阅版 Markdown
node scripts/ref-breakdown.mjs init --out ./my-video/reference-breakdown.json --title "参考样本" --source "https://example.com/demo" --duration 60 --json
node scripts/ref-breakdown.mjs validate --file ./my-video/reference-breakdown.json --json
node scripts/ref-breakdown.mjs export-md --file ./my-video/reference-breakdown.json --out ./my-video/reference-breakdown.md --json

# 4. 组件选型与关键帧门禁校验（默认产品 A/B-Roll 模式 / 可选纯知识 legacy-knowledge 模式，必填官方 --catalog）
node scripts/component-recommender.mjs build-brief --product-brief ./my-video/product-brief.json --script-timeline ./my-video/script-timeline.json --out ./my-video/storyboard-brief.json --json
node scripts/component-recommender.mjs recommend --brief ./my-video/storyboard-brief.json --catalog <video-components>/catalog.json --shot-index <video-components>/shot-cards-index.json --emit-manifest-draft ./my-video/storyboard-manifest.json --json
node scripts/component-gate.mjs check --manifest ./my-video/storyboard-manifest.json --product-brief ./my-video/product-brief.json --catalog <video-components>/catalog.json --shot-index <video-components>/shot-cards-index.json --stage plan --json
node scripts/component-gate.mjs check --mode legacy-knowledge --manifest ./my-video/storyboard-manifest.json --stage plan --catalog ./assets/mechanisms/catalog.json --json
node scripts/component-gate.mjs check --mode legacy-knowledge --manifest ./my-video/storyboard-manifest.json --stage keyframes --catalog ./assets/mechanisms/catalog.json --json
# 含 optional_gen_media（Google Flow 按需空镜）段时可显式传入 --flow-home / --flow-sources（缺省自动按 manifest 相对位置推导）
node scripts/component-gate.mjs check --mode legacy-knowledge --manifest ./my-video/storyboard-manifest.json --stage plan --catalog ./assets/mechanisms/catalog.json --flow-home ./_flow --flow-sources ./my-video/flow/sources.json --json

# 5. 参考片 L0 离线深看拆片与关键帧抽帧核验
node scripts/flywheel-digest.mjs --source-adapter direct-input --file ./sample-12s.mp4 --out-dir ./fw-out --json
node scripts/keyframe-manifest.mjs plan --manifest ./my-video/storyboard-manifest.json --out ./my-video/keyframes-manifest.json --include-seams --json
node scripts/keyframe-manifest.mjs verify --kf ./my-video/keyframes-manifest.json --json
node scripts/keyframe-manifest.mjs sheet --video ./my-video/preview.mp4 --kf ./my-video/keyframes-manifest.json --out ./my-video/contact-sheet.png --json

# 6. 成片音画与单/双语字幕硬质检（render/audio_qa/draft_ready 强门禁、离线验真、人工理由防敷衍与纯离线规则判定）
node scripts/video-qc.mjs inspect --video ./my-video/final.mp4 --manifest ./my-video/storyboard-manifest.json --subtitles ./my-video/bilingual.ir.json --subtitle-mode bilingual --spoken-baseline ./my-video/spoken.ir.json --chapters ./my-video/native-chapters.json --require-faststart --extract-frames-dir ./my-video/qc-frames --out ./my-video/video-qc-report.json --json
node scripts/video-qc.mjs verify --report ./my-video/video-qc-report.json --video ./my-video/final.mp4 --manifest ./my-video/storyboard-manifest.json --require-faststart --json
node scripts/video-qc.mjs validate-reason --reviewer "创作者" --reason "已核对全片画面、单行字幕与人声听感无误" --json
node scripts/video-qc.mjs check-rules --input ./my-video/qc-rules-input.json --json
```

## 运行全量测试

要求本机已安装 Node.js `>=22.19`（无需 `npm install`）：

```bash
node --test tests/*.test.mjs
```

所有测试均在系统临时目录（`os.tmpdir()`）中隔离运行并自动清理，不会写入或修改仓库目录。

## 许可

本项目按 [MIT License](LICENSE) 开源；第三方参考边界见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
