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

- **4 套叙事结构（L1）**：
  1. `conflict-ledger-60s`（冲突账单反杀 60 秒：零秒账单暴击 → 三档递进算账 → 单一机制破局 → 结论轻互动，适合竖屏痛点口播）；
  2. `live-proof-walkthrough-3m`（深度实机验真 3 分钟：真实案头困局 → 一屏原理定锚 → 多轮实机硬证据 → 边界风控防线 → 三点复盘，适合横屏实测教学）；
  3. `myth-vs-truth-split`（误区拆穿双态对照：直击高频误区 → 拆解失灵根因 → 新路径同题实测 → 一屏可截图口诀）；
  4. `tier-benchmark-rank`（多维横评排位榜：立标尺亮空榜 → 逐席实测落位 → 首推方案深拆 → 按人群对号入座）。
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
4. **逐段核对 6 类标准路由并选 L2 机制过门禁**：L1 结构的 `allowedRoutes` 与分镜 `visual_route` 统一采用 `parametric-code / real_capture / official_evidence / sourced_chart / real_footage / optional_gen_media` 六值枚举；对 `parametric-code` 段结合 `visible_action` 检索比较 Top-3 候选，遵守同机制连续不超过 2 段、总占比不超过 `45%` 的多样性约束，执行 `component-gate.mjs check --stage plan` 验证通过。

## 3. 「重点成片 → 自有模板」三步脱敏提纯闭环

当某期定制视频完播率、互动率表现突出，或创作者明确指示「把这个新镜头 / 这期结构沉淀成模板」时：

1. **单期隔离孵化**：日常为单期视频新写的定制场景代码先放在该项目 `src/scenes/` 下，不直接混入全局机制目录。
2. **业务数据脱敏与参数抽离**：
   - 将当期具体业务名称、客户案例、价格数字、真实截图路径全部剥离，抽象为带类型、`maxChars` 与中性示例的 `inputs` 参数表；
   - 将硬编码色值替换为读取 `skinTokens`（`surface`、`textPrimary`、`accentPrimary`、`statusSafe/statusDanger`），确保换肤即用。
3. **合规溯源登记与门禁复验**：
   - 在项目或团队自定义 `custom-catalog.json` 中补齐条目，明确填写商业友好 `license`（如 `"MIT"`）与 `provenance`（确认 `containsThirdPartyMedia: false`，无受限字体、无非商用片段、无他人品牌水印）；
   - 跑通 `component-gate.mjs check` 与 `project-ctl.mjs verify-boundary` 双重校验后正式入库，下一期即可作为高优先级新候选参与动态轮换。
