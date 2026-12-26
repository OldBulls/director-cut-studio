# 参数化静音动效机制目录（`assets/mechanisms/catalog.json`）

本目录定义 `director-cut-studio` 首批内置的 **12 条纯代码参数化静音动效机制卡**，作为分镜规划阶段（`plan`）与关键帧门禁阶段（`keyframes`）的事实源之一。

## 1. 核心设计原则

1. **100% 参数化代码驱动（`mode: "parametric-code"`）**：每条机制只描述可接受真实业务文案、真实数值或真实录屏/截图输入的代码级视觉结构，**绝不收录任何预烘焙死 MP4 视频底片或静态贴图**，从根源上避免「底片里还是旧英文假数据、只在表面贴个标题框」的货不对板问题。
2. **视觉层默认静音（`audio: false`）**：动效组件本身不捆绑任何死音效轨，确保多段拼接时不会出现杂乱刺耳的重复提示音；点击、落定与转场音效统一在后期声音阶段按整期配额克制添加。
3. **机制与皮肤正交解耦**：机制卡只约束空间布局、对象状态变化、字数容量与阅读停留节奏；背景色、卡片质感、主色、字体栈与圆角阴影统一从 `assets/skins/*.tokens.json` 读取。
4. **自编实现与商业友好许可**：目录内全部条目均由本项目自行编写，统一采用 `MIT` 许可证（`containsThirdPartyMedia: false`），不含任何受限商业字体、非商用（NC）片段、GPL 音频或他人频道品牌元素。

## 2. 字段说明

| 字段 | 类型 | 说明 |
| --- | --- | --- |
| `id` | `string` | 唯一 `kebab-case` 机制标识，供 `storyboard-manifest.json` 的 `selected_mechanism_id` 与 `candidates[].id` 引用。 |
| `name` | `string` | 简明中文名称，描述观众一眼能看懂的视觉动作。 |
| `group` | `string` | 功能分组，对应 `assets/structures/*.json` 各段落的 `mechanismGroups` 推荐类别。 |
| `mode` | `string` | 固定为 `"parametric-code"`，代表必须由代码带入当期真实参数渲染。 |
| `audio` | `boolean` | 固定为 `false`，声明视觉层零内置音轨。 |
| `description` | `string` | 适用表达职责与信息承载方式。 |
| `motionNotes` | `string` | 入场时长、无过冲落定曲线、最小阅读停留窗及防裁切几何约束。 |
| `inputs` | `object` | 参数契约（类型、是否必填、建议字数上限 `maxChars` 与脱敏示例）。 |
| `compatibleSkins` | `string[]` | 兼容的内置皮肤 ID 列表（同样兼容遵循相同 Token 结构的自定义品牌皮肤）。 |
| `license` | `string` | 明确许可证标识（内置条目均为 `"MIT"`）。 |
| `provenance` | `object` | 来源追溯记录：`origin`、`inspiredBy`、`containsThirdPartyMedia`。 |

## 3. 内置 12 条机制速查表

| 机制 ID | 中文名称 | 所属分组 | 典型适用口播语境 |
| --- | --- | --- | --- |
| `metric-ledger-roll` | 账单滚数差额卡 | 数字滚数与账单 | 成本暴击、耗时倍率、核心指标落定 |
| `dual-state-compare` | 双态并排对比板 | 双态反差对比 | 旧做法 vs 新机制、两类目录不同权限对照 |
| `list-to-canvas-flow` | 列表展开为画布 | 列表展开与画布移交 | 从全局目录平滑切入某一条核心细则 |
| `interface-spotlight-focus` | 真实界面聚光推近 | 真实界面聚光推近 | 高清软件截图局部放大与单焦点高亮移交 |
| `multi-doc-stream-hub` | 多源资料汇流中枢 | 多资料流汇聚 | 多格式资料汇入同一工具处理并输出核验结果 |
| `step-checklist-tick` | 步骤清单逐条勾选 | 步骤清单打勾 | 三步实操法、上线自检单、结尾可截图总结卡 |
| `terminal-command-trace` | 终端指令实机回显 | 终端与代码指令输入 | CLI 命令执行、自动化门禁通过回显 |
| `verdict-pill-banner` | 结论胶囊条 | 结论胶囊收束 | 段落金句提炼、复杂背景上压柔焦抛结论 |
| `evidence-quote-card` | 证据引用卡片 | 证据出处引用卡 | 真实文档/报告条款摘录与毛刷划线举证 |
| `milestone-ladder-track` | 阶梯演进时间轨 | 时间轴与阶梯演进 | 阶段排期、体量跨度、流程进度定位 |
| `clean-chapter-divider` | 纯净章节转场卡 | 章节转场卡 | 中长横屏视频段落切分（严禁留常驻顶栏） |
| `capture-zoom-cursor-cue` | 录屏局部推近与光标提示 | 录屏局部放大与光标演出 | 实机录屏 1.6–2.4x 推近、点击涟漪与状态反馈 |

## 4. 使用与扩展边界

- **选型门禁联动**：纯知识口播项目运行 `node scripts/component-gate.mjs check --mode legacy-knowledge --manifest <storyboard.json> --catalog assets/mechanisms/catalog.json --json` 时，门禁会先核验本目录的 Canonical JSON SHA-256 位于官方白名单内，再核查每段 Top-3 候选理由、连续重复上限与许可 1:1 等值。
- **官方白名单边界**：产品口播项目（默认 `--mode product-ab-roll`）须传入官方 55 条组件目录（`v0.8.0`，兼容 `v0.7.0` 51 条、`v0.6.0` 46 条与 `v0.5.0` 42 条）与 157 张镜头卡索引；Phase 1 关闭自定义未登记目录与 `custom-authored` 直通，任何新镜头需求均按脱敏规范记入人工组件研发需求池，绝不混入未经确权的第三方素材或非商用代码。

内置 12 项仍用于纯知识模式。底座的 16 张静音镜像不单独作为可信目录传入。正式目录中，证物墙翻牌使用透视，只能在 `remotion` 的非高密文字段选用。
