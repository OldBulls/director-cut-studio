# 第三方声明与借鉴边界（Third-Party Notices）

## 许可与独立编写声明

`director-cut-studio`（导演级视频工坊）的脚本、模板、测试与文档由本项目自行编写，按根目录 [LICENSE](LICENSE)（MIT License，`Copyright (c) 2026 OldBulls`）发布；除本文与 `references/05-optional-upstream-tools.md` 所列外部工具名称和链接仅作说明外，不包含第三方代码、文本、媒体或字体，亦不宣称对外部思想或通用方法拥有排他原创权。

本技能包**不包含、不随包分发、也不复制**以下任何第三方项目的源码、提示词原文、字体二进制、音频/视频/图片素材、模型权重、Logo 或品牌标识：

- 零二进制媒体文件（无图片、音视频、字体、模型权重）；
- 零第三方 npm / PyPI 运行时依赖；
- 零外部网络请求逻辑或第三方凭据。

以下项目仅作为行业方法论研究对象列出参考链接与合规边界；用户若希望在本机独立使用其中任一工具，请自行前往上游仓库获取并严格遵守其原许可证。

---

## 方法论参考与上游许可边界

| 上游项目 | 上游仓库 | 许可与关键限制（以官网最新条款为准） | 本技能边界 |
|---|---|---|---|
| **Hypit** | https://github.com/hypit-ai/hypit | Modified Apache License 2.0（含附加条款：禁止未授权多租户/SaaS、禁止商业再分发或打包进付费产品/课程、衍生品同协议传染、禁止删改名称与 Logo） | 仅抽象参考“词级语义锚点、意图/样式/运行分离、付费前预算确认、字幕帧网格审片”理念；零源码、零 Skill 文案复用。 |
| **FredTalk** | https://github.com/njrhts2kvv-star/FredTalk | 原创工具/Skill/文档为 MIT；仓库历史组件快照、示例媒体多为未清权状态，且含 PolyForm Noncommercial 衍生组件、GPL-3.0 音效及禁止二次分发的专有字体（如 MiSans、阿里妈妈数黑体、锐字真言体） | 仅参考“Top-3 候选比较理由门禁、先关键帧再成片、口播真峰值保护与 BGM 让位”设计思路；零组件快照、零字体与媒体搬运。 |
| **牧之远见·视频创作工作室** | https://github.com/JasperMZ-Zcy/muzhi-video-studio | MIT License（其仓库内 ShotCraft 文本卡保留 Apache-2.0；外部风格零打包隔离） | 仅参考“诚实状态机、显式风格锁、第三方零打包只读桥接与防泄露边界测试”工程范式；全部代码按跨平台轻量思路自行编写。 |
| **OrenCut** | https://github.com/OrenFang/orencut | 混合多许可（根 MIT；含 FredTalk MIT、ShotCraft Apache-2.0、#51 TalkCraft **PolyForm Noncommercial 1.0.0** 禁商组件、Mediabunny MPL-2.0 及私人头像/第三方预览媒体） | 仅参考“前端自动化契约、本地路径安全校验、外部素材 SHA-256 核验与去音轨导入”思路；零组件、零预览视频、零头像复用。 |
| **Ultimate Vocal Remover 6 (UVR6)** | https://github.com/Anjok07/ultimatevocalremovergui | 自研代码为 MIT；**名称（Ultimate Vocal Remover / UVR / UVR5 / UVR6）与 Logo 明确不对外授权**；核心依赖含 GPL-3.0 `matchering` 与 LGPL-3.0 `PySide6`；社区模型含大量无声明、GPL-3.0 与 CC BY-NC 禁商权重 | 不捆绑、不借用名称或 Logo；仅在环境探针中做只读探测，并提示按需使用上游或 MIT 替代工具（如 `audio-separator` / `demucs`）及逐一核对模型许可。 |

---

## 可选外部生态工具边界提醒

- **FFmpeg / ffprobe**（https://ffmpeg.org/）：LGPL / GPL（视构建参数而定），本技能仅在 `keyframe-manifest.mjs sheet` 子命令中按需调用本机已安装的 `ffmpeg` 可执行文件，不随包分发。
- **Remotion**（https://github.com/remotion-dev/remotion）：遵循 Remotion License（个人与 ≤3 人组织免费，4 人及以上营利组织商用需购买官方授权），由用户按需自行安装。
- **HyperFrames**（https://github.com/heygen-com/hyperframes）：Apache-2.0，由用户按需自行安装。
- **video-shotcraft**（https://github.com/Vincentwei1021/video-shotcraft）：Apache-2.0，用户本机可选外部产品视频技能；本技能包不随包分发其任何源码、配方卡文档或 Apache-2.0 资产。
- **字体**：本技能不随包提供任何字体文件；建议仅选用操作系统内置字体栈或已明确为 SIL Open Font License 1.1（OFL）的开源字体，切勿二次打包禁止再分发的商业/免费字库文件。
