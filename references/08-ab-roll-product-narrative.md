# 通用产品口播七拍 A/B-Roll 叙事与只读选型规范

本分册面向任意软件、效率工具或服务的产品口播与实机宣传视频，规定通用产品简报（`product-brief.json`）、七拍 / 核心四拍 A/B-Roll 编排法则与 Phase 1 确定性只读推荐流水线。

## 1. 通用产品简报（8 个必填块，0 品牌绑定）

开工前先按 `templates/product-brief.generic.json` 与 `schemas/product-brief.schema.json` 填写 8 个必填块：
1. `product`：产品标识、名称、品类与一句话核心价值；
2. `audience_and_scene`：核心目标受众与触发痛点的具体工作场景；
3. `pain_and_cost`：痛点摘要、`cost_claim_id` 与带核验口径的 `cost_evidence`（凡含数字必须写明实测口径或估算公式，无口径数字触发 `UNVERIFIED_NUMERIC_CLAIM`）；
4. `existing_alternatives[]`（1–3 项）：常见旧做法的结构性局限，严禁拉踩具体商标；
5. `capability_and_proofs[]`（1–3 项）：每项绑定 `claim_id`、`capability_statement` 与可复核 `proof`（支持 `real_capture / before_after_screenshot / official_spec / benchmark_chart / formula_estimate`，磁盘图片/录屏须附 64 位 `sha256`）；
6. `why_this_product`：核心差异与换用成本 / 回退保障；
7. `cta`：单一低门槛下一步行动，`hold_min_sec >= 1.2`；
8. `production_prefs`：`host_mode`（`human_on_camera | voice_anchor_stage | product_hands_on`）、平台、画幅、目标时长、渲染引擎与皮肤偏好。

## 2. 七拍说服链与核心四拍映射

`assets/structures/product-value-ab-roll.json` 使用统一的 `shareRatio`（总和精确 `1.00`）与标准 6 类 `allowedRoutes`：

| 节拍 `beatId` | 占比 `shareRatio` | 默认角色 `defaultRollRole` | 核心任务 |
| --- | --- | --- | --- |
| `pain_hook` | `0.11` | `a_roll_anchor` | 零寒暄抛出高频摩擦与具体场景 |
| `status_quo_cost` | `0.13` | `b_roll_proof` | 带口径展示时间/返工/损耗代价 |
| `alternatives_fail` | `0.13` | `a_roll_anchor` | 回切主讲拆解旧方案结构局限 |
| `capability_turn` | `0.12` | `ab_bridge` | 一句话引出核心破局机制并预告证据 |
| `live_proof` | `0.29` | `b_roll_proof` | 实机推近、前后对比或硬核结果验真 |
| `why_this_differentiator` | `0.13` | `ab_bridge` | 阐明核心差异与低成本回退保障 |
| `cta` | `0.09` | `a_roll_anchor` | 单一低门槛行动定格 `>= 1.2s` |

- 口播段数 `N >= 7` 时由 `component-recommender.mjs build-brief` 按七拍 `shareRatio` 执行单调 DP 分配；
- `4 <= N < 7` 时固定映射至核心四拍 `["pain_hook", "capability_turn", "live_proof", "cta"]`（`[0.18, 0.20, 0.44, 0.18]`）；`N < 4` 返回退出码 `2` 报 `TOO_FEW_SEGMENTS_FOR_AB_ROLL`。

## 3. A/B-Roll 六条编排硬红线

1. **1 Claim = 1 Proof**：每个 `b_roll_proof` 段落必须绑定简报内存在的 `claim_ref`、有效 `proof_binding`（经磁盘存在、无软链、魔数头与 SHA-256 核验）及所绑台词精确子串 `trigger_word`（`>=2` 字）；缺证据装饰性 B-roll 报 `DECORATIVE_BROLL_BLOCKED`。
2. **禁止 B-roll 长时间独白漂移**：连续 `b_roll_proof` 超过 `3` 段或累计超过 `18.0s` 触发 `BROLL_MONOLOGUE_DRIFT`，必须回切主讲/锚点换气。
3. **高密度信息自动禁 3D 与隐小窗**：`item_count >= 4` 或每秒字数 `> 7.5` 时置 `high_text_density = true`，推荐器硬过滤 `requires3dPerspective: true` 的 3D 透视镜头，并锁死 `pip_state: "hidden"`。
4. **竖屏安全区**：`1080×1920` 可读核心文字严守 `x ∈ [116, 924]`、顶 `y >= 140`、底留空 `>= 380px`。
5. **三层文字零复读**：主标题层、前景证据层与字幕层严禁复读同一句口播（触发 `THREE_LAYER_TEXT_DUPLICATION`）。
6. **免露脸自动降级**：`host_mode` 设为 `voice_anchor_stage` 或 `product_hands_on` 时，无真人出镜亦可完整运行七拍结构与门禁。

选中透视组件或透视镜头卡时，计划和关键帧门禁均须读取独立口播时间线。默认读取项目根目录（未指定项目时为分镜文件所在目录）的 `script-timeline.json`，单独运行门禁可用 `--script-timeline` 指定原件。旧项目请保留原口播时间线，无法提供时改选非透视项。缺失、母钟与原件不符、分镜交叠或绑定起止不符均报 `SEGMENT_TIMING_MISMATCH`。多段绑定合计有效口播时长，扣除空档，按其与分镜时长的较小值复算字速，并逐段核验。高密或引擎不支持时报 `PERSPECTIVE_SELECTION_INVALID`。

## 4. 只读推荐与终审闭环命令

Phase 1 仅基于经 Canonical JSON SHA-256 白名单验真的官方 **55 条组件目录（v0.8.0，兼容 v0.7.0 51 条、v0.6.0 46 条与 v0.5.0 42 条）+ 157 张镜头卡索引**执行纯只读检索与静态校验（不含候选代码生成、沙盒执行或外部扩展目录）：

```bash
# 1. 由产品简报与词级时间轴生成分镜需求单（storyboard-brief.json）
node scripts/component-recommender.mjs build-brief \
  --product-brief <proj>/product-brief.json \
  --script-timeline <proj>/script-timeline.json \
  --out <proj>/storyboard-brief.json --json

# 2. 基于官方 55 组件（兼容 51/46/42）+ 157 镜头卡输出确定性 Top-3 候选与分镜草稿（原样保留 license 与 Apache 署名）
node scripts/component-recommender.mjs recommend \
  --brief <proj>/storyboard-brief.json \
  --catalog <video-components>/catalog.json \
  --shot-index <video-components>/shot-cards-index.json \
  --emit-manifest-draft <proj>/storyboard-manifest.json --json

# 3. 跑默认 product-ab-roll 完整七步组件门禁
node scripts/component-gate.mjs check \
  --manifest <proj>/storyboard-manifest.json \
  --script-timeline <proj>/script-timeline.json \
  --product-brief <proj>/product-brief.json \
  --catalog <video-components>/catalog.json \
  --shot-index <video-components>/shot-cards-index.json \
  --stage plan --json
```
