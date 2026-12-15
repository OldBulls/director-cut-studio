# 可选外部工具自装指引与许可证红线说明

`director-cut-studio` 的脚本、模板、测试与文档由本项目自行编写并采用 **MIT 许可**，**零第三方依赖**；除本分册所列外部工具名称和链接仅作说明外，不包含第三方代码、文本、媒体或字体，亦不宣称对外部思想或通用方法拥有排他原创权。开工前先运行 `node <skill-dir>/scripts/env-probe.mjs --json` 只读识别本机已装能力，缺失时优先走本机 `$0` 保底方案；用户确需进阶外部工具时，须按各项目官方协议自行安装并严守以下合规边界。

## 1. 编程式渲染与媒体基础工具（按需自装）

| 外部工具 | 适用定位 | 许可证与商业使用边界 | 跨平台安装与排障要点 |
| --- | --- | --- | --- |
| **HyperFrames** | 纯 HTML/CSS/JS + 无头 Chromium + FFmpeg 确定性逐帧视频渲染；适合快产卡片、网页直出与零 React 构建开销场景 | 按上游官方开源条款使用；产出视频归创作者所有 | 需本机已装 Node.js、Chrome/Chromium 与 `ffmpeg`；配合本机 `hyperframes` 技能按需在项目目录调用 |
| **Remotion** | React 多轨组件、复杂镜头交接、3D 变换与长视频编程渲染 | **商业授权阈值提醒**：个人及 **≤ 3 人**小型团队可按其免费条款使用；**超过 3 人的商业公司或组织须按官方规定购买 Remotion Company License** | 需 Node.js `>=20`；建议多期视频共用干净工程骨架，避免每个镜头单独复制整套 `node_modules` |
| **video-shotcraft** | 外部产品宣传片镜头与页面捕获技能（`https://github.com/Vincentwei1021/video-shotcraft`） | 代码与文档采用 **Apache-2.0**（须保留上游版权与许可声明）；其演示截图与音效不代表目标产品授权，渲染仍受 Remotion 许可约束 | 用户可按上游 Apache-2.0 条款独立自装并替换自有真实产品截图后渲染；本技能包采用 MIT 许可自行编写，不内置其任何代码、文本或媒体资产 |
| **FFmpeg / ffprobe** | 音视频封装、`faststart` 头置、`ebur128` 响度测量、`keyframe-manifest.mjs sheet` 拼审片网格图 | 构建版本分 `LGPL-2.1+` 或 `GPL-2.0+`；仅通过本机命令行进程调用，严禁将 GPL 二进制打包进闭源商业分发包 | macOS 可用 `brew install ffmpeg`，Windows 可用 `winget install Gyan.FFmpeg`，Linux 用发行版包管理器 |
| **Faster-Whisper / WhisperX** | 本地离线无偏发音盲转与词级时间戳对齐（声音不出本机） | 代码多为 MIT / BSD；注意语音生态依赖的 PyTorch/CTranslate2 常要求 **Python 3.11–3.13（`<3.14`）** | 若系统默认 Python 为 `3.14+` 或旧虚拟环境软链失效（`env-probe.mjs` 会报 `BROKEN_VENV_SYMLINK`），建议用 `uv venv --python 3.12` 建独立环境 |

## 2. 外部参考开源项目与严格许可证红线（严禁违规搬运打包）

以下上游开源仓库是社区优秀的视频与音频工具。**`director-cut-studio` 与它们无官方隶属关系，未复制其任何代码、提示词或媒体资产**；若用户希望在个人机器上自行体验这些外部项目，必须遵守其各自许可红线：

1. **Hypit**（`https://github.com/hypit-ai/hypit`）
   - **许可证红线**：采用附加商业限制的 **Modified Apache License 2.0**（覆盖代码及仓内全部文档）。其附加条款明确规定：① **禁止多租户/托管 SaaS 服务**（组织外 ≥2 个独立工作区即违规，无论是否收费）；② **禁止商业再分发**（未经出品方书面授权，不得出售、收费许可或随任何商业获利产品、应用、收费课程教学包分发其源码或衍生作品）；③ **禁止移除 CLI、运行报告与界面中的名称、LOGO 及版权声明**。
   - **使用边界**：仅适合用户按上游说明在本机独立安装自用；**严禁将其任何源码、`.svml` 组件包或文档抄入对外商业交付包**。
2. **FredTalk**（`https://github.com/njrhts2kvv-star/FredTalk`）
   - **许可证红线**：根目录 `MIT` **仅覆盖其第一方原创工具脚本与文档**，明确**不覆盖**仓内及外部下载包中的参考衍生工程快照（多数标注 `authorization: not-established`）、含 `PolyForm Noncommercial` 非商用限制的派生场景、含 `GPL-3.0` 许可的快门音效（`NMC01`），以及打包在目录内的商业限分发字体（**`MiSans`、`AlimamaShuHei`、`RuiZi` 等许可证严禁单独提取或二次分发字体文件副本**）。
   - **使用边界**：严禁搬运其快照工程、受限字体、音效或个人频道视觉角标；字体请统一改用系统内置字体或明确符合 `SIL OFL 1.1` 的开源字体（如思源黑体、得意黑、霞鹜文楷、Inter、JetBrains Mono）。
3. **OrenCut**（`https://github.com/OrenFang/orencut`）
   - **许可证与技术红线**：仓内属于多协议混装——除 MIT 与 Apache-2.0（引自 `Vincentwei1021/video-shotcraft`）场景外，包含 `MPL-2.0` 的浏览器编码库（`mediabunny.js`）以及 **`PolyForm Noncommercial 1.0.0` 严禁商用的 `#51` 号场景**，预览视频中亦含有第三方品牌与平台样片画面；此外其目录中绝大多数条目为 `mode: "clip"` 预烘焙死 MP4 视频叠标题框，无法替换底层图表与界面数据。
   - **使用边界**：**严禁将其 `#51` 非商用场景、预烘焙预览 MP4 或作者头像打包进商业项目**；需要真实网页与产品镜头时，优先使用 Apache-2.0 许可的 `video-shotcraft` 或本技能的参数化代码机制。
4. **Ultimate Vocal Remover 6**（`https://github.com/Anjok07/ultimatevocalremovergui`）及人声分离替代方案
   - **许可证、商标与平台红线**：① `MIT` 仅覆盖其自研外壳代码，**名称 `Ultimate Vocal Remover`、`UVR`、`UVR5`、`UVR6` 与官方图标/Logo 明确不授权任何第三方应用、技能或网站借用**；② 核心依赖含 **`matchering`（`GPL-3.0`）** 与可选 `rubberband`（`GPL-2.0+`）；③ 下载中心上百个社区模型权重多数无明确商用授权，部分明确为 `CC BY-NC 4.0`（如 `MuScriptor`）或 `GPL-3.0`；④ 官方安装包目前仅发布 Windows 版（macOS/Linux 需在 Python 3.11/3.12 下从源码配置依赖）。
   - **跨平台轻量替代建议**：仅在确需抢救嘈杂录音或拆解参考片伴奏时，由用户在独立 Python `3.11/3.12` 环境中自行安装纯 `MIT` 许可的命令行工具（如 `python-audio-separator` 或 `demucs`），并在商用前逐一核实所选预训练模型权重的许可证。
