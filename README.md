# director-cut-studio · 导演级视频工坊

面向 AI Agent 与创作者的**轻量、跨平台、零依赖**视频导演编排与质量门禁中枢。  
本技能**不重造渲染器**，而是把「环境探测 → 项目诚实状态机 → 参考视频拆解 → 组件选型与许可门禁 → 关键帧抽帧验真」固化为可执行的本地命令行门禁，无缝衔接你已有的脚本、卡词、渲染与审听技能。

## 核心特性

- **MIT 许可、零第三方依赖**：本技能的脚本、模板、测试与文档由本项目自行编写并采用 MIT 许可；除 `references/05` 所列外部工具名称和链接仅作说明外，不包含第三方代码、文本、媒体或字体，亦不宣称对外部思想或通用方法拥有排他原创权。全部脚本基于 Node.js `>=22.19` 内置 ESM 模块，无 `node_modules`、无二进制资产、无网络外发调用，天然兼容 macOS / Windows / Linux。
- **诚实状态机**：严格分离 `technical_passed`（脚本技术校验通过）、`human_approved`（人工审看批准）与 `delivery_ready`（真实人工终审确认后才可交付手动发布）；Express 快产档仅在显式登记「文稿已锁 + 用户明确要求直接出片」可审计授权（`authorize-direct`）后，才允许跳过 `keyframes` 人工停顿先行跑完技术门禁（不伪造 `human_approved`，终审前 `delivery_ready` 保持 `false`；Flagship 档强制关键帧人工审看），最高阶段止步于 `draft_ready`，**禁止自动推进至 `published`**。
- **合规先行**：内置参考视频原创改编校验、组件 Top-3 候选理由门禁、许可证白名单拦截（硬阻断 PolyForm-NC / CC-BY-NC / GPL / 未清权项）及项目边界脱敏扫描。
- **双渲染底座无关**：同一套清单与门禁同时适配 `hyperframes`（轻量 HTML/CSS）与 `remotion`（复杂 React/3D），离线无渲染器即可完整运行全部校验与自测。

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
├── LICENSE                   # MIT License (Copyright (c) 2026 OldBulls)
├── THIRD_PARTY_NOTICES.md    # 许可说明与外部工具参考边界
├── references/               # 01–07 状态门禁、拆解、选型、音频、外部工具、模板与编排审美指南
├── assets/                   # 叙事结构(4) / 去品牌皮肤 Tokens(4) / 自编参数化机制卡(12) 与代码原语(2)
├── schemas/                  # 三份结构化 JSON 模板（与脚本校验口径一致）
│   ├── project-state.template.json
│   ├── breakdown.template.json
│   └── storyboard-manifest.template.json
├── scripts/                  # 零依赖 Node.js ESM 门禁与探测脚本
│   ├── lib/fs-safe.mjs       # 跨平台安全路径、realpath、junction 检测、魔数头、SHA-256
│   ├── env-probe.mjs         # 只读多媒体与音频环境探测（含断链 venv 与 Python 版本提示）
│   ├── project-ctl.mjs       # 项目初始化、显式风格锁、Express 直出授权、诚实状态机与边界扫描
│   ├── ref-breakdown.mjs     # 参考视频拆解初始化、合规校验与 Markdown 导出
│   ├── component-gate.mjs    # 口播 100% 覆盖、Top-3 候选理由、许可白名单与关键帧门禁
│   └── keyframe-manifest.mjs # 关键帧/接缝清单、SHA-256 校验与可选 FFmpeg 网格图
└── tests/                    # Node 原生 node:test 跨平台单元测试与合规自检
```

## 统一退出码规范

| 退出码 | 含义 |
|---|---|
| `0` | 通过 / 执行完成 |
| `1` | 门禁校验未通过（查看输出 JSON 的 `errors` 与修复建议） |
| `2` | 参数错误、JSON 格式非法或路径不合规（零写盘） |
| `3` | 缺失可选外部工具（仅 `keyframe-manifest.mjs sheet` 缺 `ffmpeg` 时返回） |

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

# 4. 组件选型与关键帧门禁校验（可传机制目录 assets/mechanisms/catalog.json）
node scripts/component-gate.mjs check --manifest ./my-video/storyboard-manifest.json --stage plan --catalog ./assets/mechanisms/catalog.json --json
node scripts/component-gate.mjs check --manifest ./my-video/storyboard-manifest.json --stage keyframes --catalog ./assets/mechanisms/catalog.json --json

# 5. 关键帧抽帧清单、SHA-256 校验与 FFmpeg 审片网格图
node scripts/keyframe-manifest.mjs plan --manifest ./my-video/storyboard-manifest.json --out ./my-video/keyframes-manifest.json --include-seams --json
node scripts/keyframe-manifest.mjs verify --kf ./my-video/keyframes-manifest.json --json
node scripts/keyframe-manifest.mjs sheet --video ./my-video/preview.mp4 --kf ./my-video/keyframes-manifest.json --out ./my-video/contact-sheet.png --json
```

## 运行全量测试

要求本机已安装 Node.js `>=22.19`（无需 `npm install`）：

```bash
node --test tests/*.test.mjs
```

所有测试均在系统临时目录（`os.tmpdir()`）中隔离运行并自动清理，不会写入或修改仓库目录。

## 许可

本项目按 [MIT License](LICENSE) 开源；第三方参考边界见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。
