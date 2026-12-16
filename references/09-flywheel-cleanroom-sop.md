# 参考片深看飞轮（L0/L1）与洁净拆解 SOP

本分册规范 `scripts/flywheel-digest.mjs` 如何以**零内置网络客户端、受控本地配额、零原片复用**的方式，将收藏夹或参考视频提炼为通过 `ref-breakdown.mjs validate` 的 14 维编排审美笔记（`CraftAnatomy v1`）。

## 1. 三源离线只读输入适配器

`flywheel-digest.mjs` 严守全技能零内置 HTTP 请求红线，全部输入均通过 CLI 参数传入本地文件、目录或待核验链接：
- `obsidian-folder`（学员默认）：只读扫描本地 Obsidian 库 `30_Sources/` Markdown 中的公开 `https://` 参考链接；
- `exported-kb-json`：只读读取本地导出的灵感 JSON（自动调用 `isInternalNonInspirationDoc` 排除 `wiki_` / 内部复盘文档，按 `ingested-favorites.jsonl` 幂等去重）；
- `direct-input`：直接指定 `--file <本地样片.mp4>`、`--url <公开 https 链接>` 或 `--list <urls.md>`；另提供 `--validate-dump-json <dump.json>` 离线核验阶段 B 媒体直链守卫。

## 2. L0 标配工具、5 项硬配额与安全边界

- **L0 标配（纯本地零容器）**：`Node >= 22.19` + 原生 `ffmpeg / ffprobe` + `yt-dlp`（本地 `--file` 模式仅需 `ffmpeg / ffprobe`）；检测到可选 `whisperx / watch / earshot / librosa` 时由 `env-probe.mjs` 标出 L1 增强就绪态，缺失零报错。
- **5 项硬配额与地址守卫**：
  1. **阶段 A（首跳预检）+ 阶段 B（媒体流直链复核）**：仅允许 `https:` 且无凭据段；调用 `dns.lookup(host, { all: true, verbatim: true })` 拦截 IPv4 环回/私网/CGNAT/链路本地/组播与 IPv6 `::/128`、`::1`、`fc00::/7`、`fe80::/10`、`ff00::/8` 及 `::ffff:` 映射地址，命中一律退出码 `1` 报 `FLYWHEEL_UNSAFE_URL_BLOCKED`；
  2. **禁播放列表与外部执行**：`yt-dlp` 固定附加 `--no-playlist --max-downloads 1 --no-exec --socket-timeout 15`；
  3. **体积与时长硬上限**：单文件 `<= 150 MiB`（超限报 `FLYWHEEL_MEDIA_TOO_LARGE`）、时长 `<= 1800s`（30 分钟，超限报 `FLYWHEEL_DURATION_EXCEEDED`）；
  4. **FFmpeg 协议收敛与临时配额**：固定 `-nostdin -protocol_whitelist file,pipe`，单条抽帧 `<= 48` 张（宽 `<= 1024px`），临时目录累计上限 `300 MiB`（超限报 `FLYWHEEL_TEMP_QUOTA_EXCEEDED`）；
  5. **无 Shell 子进程与阅后即焚**：一律 `shell: false, windowsHide: true`（Windows 仅调用原生 `.exe`）；临时目录固定建于 `os.tmpdir()/dcs-flywheel-*`，`finally` 彻底清理，零残帧留存。
- **诚实安全边界**：Phase 1 无独立出站网络命名空间或解码沙盒；公开链接若经 302 跳转至内网，`yt-dlp --dump-single-json` 首次元数据请求会在拿到重定向后的阶段 B 被拦停媒体下载，宿主机解码与重绑定防护不在 Phase 1 承诺范围内。

## 3. 14 维编排审美解剖（`CraftAnatomy v1`）与原子账本

每次拆片严格锁死 `rights.media_reused = false`，产出三类纯文本资产：
1. `breakdown.json`：含 `schemas/craft-anatomy.schema.json` 定义的 `D01`–`D14` 十四维结构化分析（开场钩子、叙事弧、A/B 比例、切镜节奏、焦点层级、运镜推近、空间交棒、三层文字、安全区、色彩对比、响度停顿、音效克制、证据可信度与改编迁移说明），并立即过 `ref-breakdown.mjs validate`；
2. `pattern-inbox.jsonl` 与 `ingested-favorites.jsonl`：经 `scripts/lib/jsonl-ledger.mjs` 写盘，采用原子硬链锁（外置盘降级原子目录锁）、进程启动时间防 PID 复用与逐行 `event_id + crc32` 校验。

## 4. 常用命令

```bash
# 1. 对本地样片运行 L0 深看拆片（生成 14 维 breakdown.json 与 JSONL 笔记）
node scripts/flywheel-digest.mjs \
  --source-adapter direct-input \
  --file ./sample-12s.mp4 \
  --out-dir ./fw-out --json

# 2. 复验生成的拆解 JSON（校验 14 维 craft_anatomy 与零原片复用）
node scripts/ref-breakdown.mjs validate --file ./fw-out/breakdown.json --json

# 3. 离线校验 yt-dlp 元数据中的落地媒体直链是否安全
node scripts/flywheel-digest.mjs --validate-dump-json ./yt-dlp-dump.json --json
```
