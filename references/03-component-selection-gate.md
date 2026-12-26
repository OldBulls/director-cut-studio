# 组件动态选型、许可白名单与录屏安全门禁

为根治 AI 制作视频时常见的「全程只套同一张简陋大字卡」「偷懒用灰底纯文字充数」「整窗干播看不清字的录屏」以及「误用非商用/GPL 受限素材」，所有项目在 `plan` 与 `keyframes` 两道关卡必须通过确定性门禁。

## 1. 按「可见对象与动作」检索并强制比较 Top-3 候选

在编写 `storyboard-manifest.json`（模板见 `schemas/storyboard-manifest.template.json`）时，每个分段（`segments[]`）都必须显式填写 `references/01-workflow-and-state-gates.md` 定义的 6 个合法 `visual_route` 枚举值之一（留空或写未定义值直接报错退出 `1`）。其中 `parametric-code` 段落必须强制比较 Top-3 候选，其余 5 类非参数化真源路由（`real_capture`、`official_evidence`、`sourced_chart`、`real_footage`、`optional_gen_media`）豁免候选数量要求但仍须写清 `visible_action` 并通过关键帧验真；其中 `optional_gen_media`（含 Google Flow 生成视频）还必须带 `beat_id` 且过 `flow.approvalId` 预算授权闸门与 13 条 Flow 真校验（无 approval / void / usable:false / 未静音 → exit 1）：

1. **先写 `visible_action`（观众眼见的物理变化）**：
   - 错误示范：直接照抄旁白「这一步我们介绍系统的性价比优势」。
   - 正确示范：「两列成本账单数字从零滚动落定，右侧绿色差额徽章点亮节省八成」。
2. **在 `candidates[]` 中登记至少 3 个真实候选并逐一给出具体取舍理由**：
   - 必须恰好有 1 项 `decision: "selected"` 与至少 2 项 `decision: "rejected"`；
   - `reason` 必须针对本句的信息结构写明为什么合适或为什么淘汰（如「仅支持单句引用，无法同时承载三步递进动作」），空理由、重复套话或无理由退回纯大字页会被 `component-gate.mjs` 直接拦截。
3. **场景级适配与焦点有序移交**：
   - 复用机制时应按本期真实文案与词级时间点调整进出场节奏，删去多余的重复开场前摇；
   - **新旧焦点有序交替**：新聚光框、新划线或新结论胶囊出现前，旧高亮必须先退位或降暗；每屏核心信息落定后必须留足 `≥ 0.85s`（多行对比或图表 `≥ 1.5s`）稳定阅读窗口；
   - **跨段接缝连续性**：相邻两段共享同一视觉载体时，两侧应复用同一套几何尺寸与字阶定义，避免切点处文字跳动或整屏发灰淡入淡出。

## 2. 整期去重与许可证白名单硬门禁

- **防审美疲劳阈值**（对应 `constraints`）：
  - `max_consecutive_same_mechanism`（默认 `≤ 2`）：禁止同一动效机制连续多段机械重复；
  - `max_mechanism_share`（默认 `≤ 0.45`）：单一机制占全片总段数比例不得超标；路线图、总览榜等强结构型画面全片原则上只完整铺开一次。
- **商业合规许可证白名单与官方哈希校验**：
  - 当 `allow_commercial_only: true`（默认开启）时，门禁仅放行 `fs-safe.mjs` 精确 7 项商用无传染许可：`MIT`、`Apache-2.0`、`BSD-2-Clause`、`BSD-3-Clause`、`ISC`、`Unlicense`、`CC0-1.0`；并强制核验候选声明的 `license` 与官方目录 1:1 等值（不符报 `LICENSE_LABEL_MISMATCH`）以及 Apache-2.0 署名完整（防剥离报 `APACHE_ATTRIBUTION_TAMPERED`）；
  - 必填 `--catalog` 须命中 `assets/official-catalog-hashes.json` Canonical JSON SHA-256 白名单；Phase 1 全局关闭 `custom-authored` 直通（报 `CUSTOM_AUTHORED_DISABLED_PHASE1`）；
  - 凡遇到 `PolyForm-NC`、`CC-BY-NC*`、`GPL-*`、`AGPL-*`、`UNKNOWN`、`not-established` 或缺失许可字段的候选与选中项，门禁一律返回退出码 `1` 硬阻断。

## 3. 实机录屏包装与敏感凭证物理夹断

实机录屏是产品与技术视频最具说服力的证据，但必须遵守两条硬纪律：

1. **上屏前 1fps 全段扫凭证 + 安全区间物理夹断**：
   - 正式剪入录屏前，按每秒 1 帧通扫原片：凡出现 API Key、Token、密码、真实服务器 IP、SSH 登录串、一次性设备验证码、未脱敏客户隐私或外部导流群码的区间，必须记入排除表；
   - 在场景代码的视频取源时间轴上**物理限制只裁剪安全起止秒数（`safeRangeSec`）**，对无法裁除但同屏偶现的敏感状态栏采用不透明实心色块逐帧遮挡（禁止用轻微高斯模糊，防被逆向辨认），演示凭据统一替换为明显脱敏占位符（如 `demo_token_••••`）。
2. **可读性与动态节奏硬指标**：
   - **禁止整窗原样干播**：1080p 画布下需要观众阅读的界面文字等效字高必须 `≥ 24px`（通常需对准焦点区做 `1.6x–2.4x` 局部推近）；
   - **拒绝慢推与漫长空等**：每次镜头移动在 `0.5s–0.7s` 内干脆到位并停稳阅读，单次推近不超过 `1.4s`，纯页面滚动不超过 `2.0s`，加载等待过程直接跳切或快进跳过。

## 4. 关键帧与接缝验真命令闭环

完成场景代码与真实内容关键帧渲染后（严禁用生图模型画概念假图替代工程直出帧），依次执行以下两条命令完成 `keyframes` 门禁：

```bash
# 1a. 产品口播默认模式（product-ab-roll）：必填官方 55 目录（v0.8.0，兼容 51/46/42）+ 157 索引 + product-brief
node <skill-dir>/scripts/component-gate.mjs check \
  --manifest <project-dir>/storyboard-manifest.json \
  --product-brief <project-dir>/product-brief.json \
  --catalog <video-components>/catalog.json \
  --shot-index <video-components>/shot-cards-index.json \
  --stage keyframes --json

# 1b. 纯知识口播兼容模式（legacy-knowledge）：显式声明 --mode legacy-knowledge + 内置 12 目录
node <skill-dir>/scripts/component-gate.mjs check \
  --mode legacy-knowledge \
  --manifest <project-dir>/storyboard-manifest.json \
  --stage keyframes \
  --catalog <skill-dir>/assets/mechanisms/catalog.json --json

# 2. 生成含段间切点（--include-seams）的抽帧清单，并校验 PNG/JPG 魔数头与 SHA-256 指纹
node <skill-dir>/scripts/keyframe-manifest.mjs plan \
  --manifest <project-dir>/storyboard-manifest.json \
  --out <project-dir>/keyframes-manifest.json --include-seams --json

node <skill-dir>/scripts/keyframe-manifest.mjs verify \
  --kf <project-dir>/keyframes-manifest.json --json

# 3. （本机装有 ffmpeg 时）一键拼出带时间戳的审片网格图供创作者与独立审看复核
node <skill-dir>/scripts/keyframe-manifest.mjs sheet \
  --video <project-dir>/preview.mp4 \
  --kf <project-dir>/keyframes-manifest.json \
  --out <project-dir>/contact-sheet.png --json
```

> **纯净画面与单行字幕同阶段核查**：审看关键帧与网格图时，同步确认画内**无任何自绘播放进度条或顶部常驻章节黑框**，字幕严格保持 **100% 单行零孤字**（竖屏 `≤ 14` 字、横屏 `≤ 20` 字，去尾标点），且全部文字与核心前景位于 `20:9` 全面屏安全区内。
