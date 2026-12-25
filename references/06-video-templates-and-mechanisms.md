# 四层动态模板机制与重点成片提纯规范

为满足**「绝不做一套死板老套的固定模板、按内容动态组合、重点高表现视频可反哺沉淀为自有模板」**的核心要求，`director-cut-studio` 将视频视觉资产拆解为四层彼此正交的纯文本配置与参数化原语。

## 1. 四层正交解耦架构（拒绝整片焊死的套模感）

```text
本期成片方案 = L1 叙事结构 (structures) × L2 逐段动作机制 (mechanisms) × L3 视觉皮肤 (skins) × L4 平台规格
```

| 层级 | 资产目录 / 位置 | 管什么（职责边界） | 不管什么（防耦合） |
| --- | --- | --- | --- |
| **L1 叙事结构** | `assets/structures/*.json` | 全片段落节奏占比、每段修辞任务、允许的真源视觉路由与段间移交原则 | 不绑任何背景颜色、字体或单一固定组件 ID |
| **L2 动作机制** | `assets/mechanisms/catalog.json` | 单个段落内「看得见的对象如何入场、变化、停稳供阅读」及类型化 `inputs` 参数 | `audio: false` 不绑死音效；不写死专属配色 |
| **L3 视觉皮肤** | `assets/skins/*.tokens.json` | 画布底色、卡片层、毛玻璃、主辅字阶（系统/OFL 开源字体栈）、强调色与无过冲缓动曲线 | 不限制叙事结构与具体业务领域文案 |
| **L4 平台规格** | `storyboard-manifest.json` 顶层字段 | 画幅比例（`9:16` / `16:9`）、帧率、单行字幕字宽上限、`20:9` 安全区与原生章节规范 | 不强制改变视觉皮肤调性 |

### 首批内置资产一览

- **5 套叙事结构（L1）**：
  1. `conflict-ledger-60s`（冲突账单反杀 60 秒：零秒账单暴击 → 三档递进算账 → 单一机制破局 → 结论轻互动，适合竖屏痛点口播）；
  2. `live-proof-walkthrough-3m`（深度实机验真 3 分钟：真实案头困局 → 一屏原理定锚 → 多轮实机硬证据 → 边界风控防线 → 三点复盘，适合横屏实测教学）；
  3. `myth-vs-truth-split`（误区拆穿双态对照：直击高频误区 → 拆解失灵根因 → 新路径同题实测 → 一屏可截图口诀）；
  4. `tier-benchmark-rank`（多维横评排位榜：立标尺亮空榜 → 逐席实测落位 → 首推方案深拆 → 按人群对号入座）；
  5. `product-value-ab-roll`（通用产品口播七拍 A/B-Roll：痛点钩子 → 现状成本 → 替代失灵 → 能力转折 → 实证硬核 → 核心差异 → 低门槛行动，详见 `references/08`）。
- **4 套去品牌原创皮肤（L3）**：
  1. `obsidian-terminal`（曜石极客终端：深碳黑 + 冷青代码高亮）；
  2. `warm-editorial`（温润纪实卡片：柔和暖米白 + 深炭墨字 + 琥珀棕重点）；
  3. `alert-ledger`（高反差账单预警：岩灰暗底 + 琥珀金主标 + 损益红绿双态）；
  4. `clean-product-glass`（通透产品磨砂：冰灰底 + 纯白卡与柔焦玻璃 + 海蓝主色）。
- **12 条参数化静音机制（L2）**：涵盖 `metric-ledger-roll`、`dual-state-compare`、`list-to-canvas-flow`、`interface-spotlight-focus`、`multi-doc-stream-hub`、`step-checklist-tick`、`terminal-command-trace`、`verdict-pill-banner`、`evidence-quote-card`、`milestone-ladder-track`、`clean-chapter-divider`、`capture-zoom-cursor-cue`（字段详见 `assets/mechanisms/README.md`，参考纯代码原语见 `assets/primitives/*.mjs`）。

## 2. 四步动态选型与轮换规则

每次新建项目时，Agent 按以下四步动态生成组合，并用 `project-ctl.mjs lock-style` 锁定，拒绝千篇一律：

1. **按内容意图与片长定 L1 结构**：算账止损优先 `conflict-ledger-60s`；多步软件实操优先 `live-proof-walkthrough-3m`；前后认知纠偏选 `myth-vs-truth-split`；多方案对比选 `tier-benchmark-rank`。
2. **按母题气质与近期轮换定 L3 皮肤**：命令行/开发实机优先 `obsidian-terminal`；方法论长文拆解优先 `warm-editorial`；账单痛点优先 `alert-ledger`；通用工作台宣传优先 `clean-product-glass`（亦可加载用户项目下的自定义 `*.tokens.json`）。同一频道连续两期非系列视频可主动轮换同色系不同布局或皮肤细节。
3. **按平台定 L4 纯净画面与字幕约束**：
   - **竖屏 `9:16`（抖音/视频号/小红书视频）**：单行字幕 `≤ 14` 字无尾标点；遵循 `20:9` 裁切与交互避让安全区（顶留 `≥ 130px`、底留 `≥ 380px`、右侧留出点赞评论图标避让带）；
   - **横屏 `16:9`（B 站/YouTube）**：单行字幕 `≤ 20` 字无尾标点；核心图文避开右下角时长角标区（`420×220`）并尽量收在中央 `4:3` 网格可见安全区内；
   - **全平台纯净铁律**：**严禁在画内绘制底部/顶部播放进度条或常驻章节黑框**；所有章节切点同步生成独立的 `native-chapters.json`（第 1 段必须从 `0` 秒开始）。
4. **逐段核对 6 类标准路由并选 L2 机制过门禁**：L1 结构的 `allowedRoutes` 与分镜 `visual_route` 统一采用 `parametric-code / real_capture / official_evidence / sourced_chart / real_footage / optional_gen_media` 六值枚举；对 `parametric-code` 段结合 `visible_action` 检索比较 Top-3 候选，遵守同机制连续不超过 2 段、总占比不超过 `45%` 的多样性约束；产品项目跑默认 `product-ab-roll` 模式（官方 46 目录 + 157 镜头卡 + `--product-brief`，兼容旧 42 目录），纯知识项目跑 `--mode legacy-knowledge --catalog assets/mechanisms/catalog.json`。`optional_gen_media` 段（含 Google Flow 生成视频）必须带 `beat_id`（该 beat 的 `allowedRoutes` 要含 `optional_gen_media`）并过 `flow.approvalId` 授权闸门，Flow 原声默认静音（`flow.muted:true` / `audio:"muted"`）。

## 3. 「重点成片 → 需求沉淀」与官方白名单边界

当某期定制视频完播率、互动率表现突出，或创作者明确指示「把这段新镜头思路记录下来供后续人工研发标准化组件」时：

1. **单期隔离孵化**：日常为单期视频编写的工程文件放在该项目 `src/scenes/` 下，绝不篡改全局官方目录或绕过哈希白名单。
2. **业务数据脱敏与参数抽象**：
   - 剥离当期具体业务名称、客户案例、价格数字与真实截图，整理出 `inputs` 参数契约与 `skinTokens` 适配要点，并登记至团队人工组件研发需求池；
   - Phase 1 不开放 `--extra-catalog`、`custom-authored` 直通或未审计本地自动入库，所有参与 `component-gate.mjs` 放行的组件与镜头卡均须来自经 `assets/official-catalog-hashes.json` Canonical JSON SHA-256 验真的官方静态目录。
3. **合规溯源核验**：每次交付前继续运行 `project-ctl.mjs verify-boundary`，确保导出目录零私钥、零真实用户绝对路径、零内部软链、零受限字体文件。
