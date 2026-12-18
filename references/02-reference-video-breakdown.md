# 参考视频拆解方法与合规改编边界

当用户提供一条同赛道高完播视频链接或本地样片作为参考时，目标是从具体画面中提炼**「为什么能留住观众的叙事与节奏机制」**，并转化为服务本期真实内容的原创工程，而非照搬原片素材或逐句洗稿。

## 1. 合法借鉴与绝对禁区

| 允许提取并转化的维度（结构与方法） | 严禁搬运或复用的内容（版权与人格权红线） |
| --- | --- |
| 前 3 秒切入冲突的句式结构（如「表面收益 vs 隐性损耗」） | 直接截取或垫入参考视频的原始画面片段、背景音轨或音效切片 |
| 镜头切换密度（每分钟切镜数）、停顿留白与阅读停留时长 | 模仿或克隆原作者个人声音、真人肖像、频道口头禅、专属角标与片尾 |
| 语义锚点触发逻辑（口播讲到哪类转折词时画面做推近或展开） | 照抄原片的具体业务案例数据、虚构故事细节或受版权保护的独创文案 |
| 空间排版主次（如左列表右展开、双栏对照、先全景再聚光） | 提取原片内嵌的受限商业字体、未公开授权插画或第三方品牌商标 |

> **合规铁律**：默认必须在拆解记录中保持 `rights.media_reused: false`。仅当参考片本身就是创作者自有历史成片、或已取得明确书面复用授权时，才允许将 `media_reused` 设为 `true`，且必须同步填写可核查的 `authorization_ref` 授权凭据说明，否则 `ref-breakdown.mjs validate` 直接阻断。

## 2. 四步「全片到词级」拉片法

1. **先抓原始时间证据（可选联动本机工具）**：
   - 先运行 `node scripts/env-probe.mjs --json` 查看本机是否具备 `yt-dlp-watch`、`watch` 或 `ffmpeg`；
   - 若已安装，可先拉取参考片的公开字幕、词级时间戳与低分辨率观察帧网格（仅保存在项目临时参考区，不进最终交付包）；若未安装，也可按人工审看时间码直接录入拆解结构。
2. **先定全片宏观节奏（`pacing`）**：
   - 记录全片总时长、前 3 秒钩子落点（`hook_sec`）、平均每分钟切镜频率（`estimated_cuts_per_min`），判断它属于快节奏短口播（`express`）还是深度实证长片（`flagship`）。
3. **逐段绑定词级锚点与因果解释（`segments[]`）**：
   - 不要只记「第 5 秒出现一张表」，必须写清**哪个口播关键词（`anchor_word`）触发了什么镜头动作（`shot_type`）**，以及**这个设计对观众理解起到了什么作用（`why_it_works`）**。
   - 若某个视觉元素跨越多个镜头持续存在（如全程留在侧边的排位榜或进度轨），记录它每次状态更新对应的词锚点与退场时机。
4. **逐段写出本期原创改造方案（`adapt_plan`）**：
   - 每一段拆解都必须紧跟对应的 `adapt_plan`：换成我们自己的哪项真实业务数据、改用哪条内置参数化机制（如 `metric-ledger-roll`）与哪套原创皮肤（如 `alert-ledger`），彻底切断与原片视觉表皮的绑定。

## 3. 拆解记录结构与脚本门禁实操

参考视频拆解文件遵循 `schemas/breakdown.template.json` 规范，使用 `scripts/ref-breakdown.mjs` 完成初始化、校验与可读报告导出：

```bash
# 1. 初始化标准拆解 JSON 骨架
node <skill-dir>/scripts/ref-breakdown.mjs init \
  --out <project-dir>/reference-breakdown.json \
  --title "同赛道高完播成本拆解样本" \
  --source "https://example.com/public-video" \
  --duration 64 --json

# 2. 填完各段 start_s / end_s / anchor_word / why_it_works / adapt_plan 后执行合规门禁
node <skill-dir>/scripts/ref-breakdown.mjs validate \
  --file <project-dir>/reference-breakdown.json --json

# 3. 导出供创作者快速审阅的 Markdown 拉片对照表
node <skill-dir>/scripts/ref-breakdown.mjs export-md \
  --file <project-dir>/reference-breakdown.json \
  --out <project-dir>/reference-breakdown.md --json
```

### `ref-breakdown.mjs validate` 强制拦截项（Exit 1）

- **时间轴非法**：任一分段 `start_s < 0`、`end_s <= start_s`、时间倒挂或超出参考片总时长；
- **只抄表象无因果**：`anchor_word`、`why_it_works` 或 `adapt_plan` 为空、过短或直接复制敷衍占位词；
- **无授权原片复用**：`rights.media_reused` 为 `true` 但缺少明确 `authorization_ref` 授权记录；
- **隐私或外链污染**：拆解文件中混入本机私人用户目录绝对路径或敏感凭据。

### 可选复核（默认关闭）

完成主报告后，经允许可用同一份逐字稿和两张关键帧接触表，按[分册 10](10-doubao-cli-second-opinion.md)请豆包 CLI 补充第二意见。只核对补充和分歧，不替代逐帧审看，不进入门禁。冲突以主链路为准。

## 4. 无外部参考片时的处理方式

当项目并非借鉴特定外部视频，而是从纯文稿或产品功能清单直接创作时：
1. 直接从 `assets/structures/*.json` 中按平台与内容标签挑选最贴合的叙事结构蓝图（详见 `references/06-video-templates-and-mechanisms.md`）；
2. 在 `breakdown` 阶段登记一份简短结构说明（或使用单段原创结构摘要通过校验），随后推进至 `plan` 阶段开展逐段组件候选比较。
