# Piano Bell

**端侧全本地钢琴工作台 All-in-One。** 上传音频、视频或 MIDI，即可在浏览器内完成 **Transkun 2.0.1** 立体声转写、**DuET epoch83 FP32** 乐谱规范化与原版可读化排版、分页乐谱与直接导出 A4 PDF、**Beat-Mapped 双轨 `*_score.midi`**、可选清理与左右手分手、**Salamander Grand Piano V3**（8 / 16 层）实时演奏与踏板物理建模、Trifle 风格瀑布流叠加曲谱同步，以及逐帧 MP4 / WebM 视频导出。

内置模型和采样仅由浏览器直连镜像或 Hugging Face 下载。也可在模型源设置中手动下载并导入 Transkun 的 6 个文件、DuET 的 3 个文件或 [Salamander 音源 ZIP](https://huggingface.co/ioprlef/Piano-Bell-Salamander-Piano/resolve/main/Salamander-Piano-v3.zip?download=true)。模型文件可按任意顺序逐个或批量导入，文件名旁的勾表示已保存。导入时分块校验 SHA-256，复用在线下载缓存。本站不接收用户文件，也不转发模型请求。

- GitHub 仓库：[lyteenb/Piano-Bell](https://github.com/lyteenb/Piano-Bell)
- DuET ONNX 模型包：[ioprlef/Piano-Bell-DuET-ONNX](https://huggingface.co/ioprlef/Piano-Bell-DuET-ONNX)（衍生自 [`Wayne42/DuET`](https://huggingface.co/Wayne42/DuET)）
- Salamander V3 采样包：[ioprlef/Piano-Bell-Salamander-Piano](https://huggingface.co/ioprlef/Piano-Bell-Salamander-Piano)
- Transkun ONNX 前端与模型：[TuesdayCrowd/transkun-onnx](https://huggingface.co/TuesdayCrowd/transkun-onnx)

---

## 核心特性

### 端侧转写与乐谱规范化（与官方作者 Space 全曲 100.00% 对齐）
- **输入支持**：WAV / MP3 / FLAC / M4A / 常见 MP4 / MOV / WebM（MediaBunny + WebCodecs 提取 44.1 kHz 立体声 PCM），或直接导入 `.mid` / `.midi`。
- **共享音频预处理任务**：选择文件后立即弹出预览与裁剪窗，专用 Worker 并行完成音轨提取、44.1 kHz 窗函数 Sinc 重采样与波形峰值计算；提交后与转写流程无缝共用缓存，PCM 不落盘 IndexedDB。
- **Transkun 2.0.1（WASM SIMD FP32）**：复现上游立体声功率谱平均（消除立体声低音尾音反相抵消），16 秒窗口 / 8 秒步进、Semi-CRF Viterbi、力度与 CC64 延音踏板；直接保留原始浮点秒并**单步量化到 960 PPQ（`1920 ticks/sec`）**，消除二次取整误差。
- **DuET epoch83 FP32（WASM SIMD FP32）**：将官方权重原精度导出为 `duet-encoder.onnx` + `duet-step.onnx`（opset 20，动态长度 + 8 层 KV cache），已修复 `first_step` 下 `bos_embedding` 与 `decoder_region_embedding` 顺序；**按文件 SHA-256 分版本缓存**并 `no-cache` 校验 `manifest.json`，权重更新后浏览器会自动刷新。
- **DuET 1.3.2 原版可读化**：原版 `readable/`、`codec.py`、`assembly.py` 在 Pyodide 中运行，输出 `score.musicxml`、`review.json`、同步映射以及 **Format-1 3 轨 960-PPQ Beat-Mapped `*_score.midi`**（Track 0 逐拍速度轨与拍号，Track 1 `staff_0` 右手 + 原始 CC64，Track 2 `staff_1` 左手）。

### 3 首全长音频端到端实测对齐（浏览器端侧 vs 官方作者 Space）

测试环境：本地复现 `wei-zeng98/DuET` + `Wayne42/DuET` + `transkun 2.0.1` CPU（已先用 Avid 验证与 HF 作者 Space 的 `performance.mid` 字节一致、`score.musicxml` `188/188` 完全一致）。

| 曲目（44.1 kHz 立体声 WAV） | Transkun 音符匹配 (`≤30ms`) | 起音均差 / 最大 | 踏板事件 (Space / 端侧) | DuET 11-token 行一致 | 预测头差异 (`h0..h10`) | MusicXML 小节精确一致 |
| --- | --- | --- | --- | --- | --- | --- |
| **Avid** (`341.76s`, `188` 小节) | `2438/2438` (**100.00%**) | `0.007ms` / `0.521ms` | `234` / `234` | `2436/2438` (**99.92%**) | 全 `0` | **`188/188` (100.00%)** |
| **JANE DOE** (`236.17s`, `163` 小节) | `1566/1566` (**100.00%**) | `0.007ms` / `0.521ms` | `360` / `360` | `1562/1566` (**99.74%**) | `h8=0` | **`163/163` (100.00%)** |
| **巴拉莱卡** (`226.23s`, `109` 小节) | `1977/1977` (**100.00%**) | `0.002ms` / `0.521ms` | `172` / `172` | `1975/1977` (**99.90%**) | 全 `0` | **`109/109` (100.00%)** |

合计 **`460 / 460`（`100.00%`）** 个 MusicXML 小节完全一致。

### 整理页与导出联动
- **默认开启「乐谱和瀑布流使用由 DuET 输出的 MIDI」**：直接使用 Beat-Mapped `*_score.midi`（`staff_0` 右手 / `staff_1` 左手），与单独启用 `piano-midi-cleanup` 互斥。
- **可选叠加「同时开启 piano-midi-cleanup 处理 DuET 输出的 MIDI」**：清理 DuET 输出但保持左右手分手锁定为关闭（保留 DuET 原生左右手）。
- **跳过 DuET 时**：默认开启 `piano-midi-cleanup` 左右手分手（1:1 移植 `hibikiwtnb/piano-midi-cleanup` v1.5.19，左手通道 3 / 右手通道 1），轻量清理默认关闭；23 项算法常量可展开调节并一键恢复默认。
- **按选项导出 MIDI**：导出按钮与文件名自动跟随整理页当前开关（`*_score.midi` / `*_score_cleaned.midi` / `*_performance.mid` / `*_cleaned.mid` / `*_hands.mid` / `*_cleaned_hands.mid`）。

### 分页乐谱与直接客户端导出 PDF
- OSMD **按页排版**，可自由设置每页小节数；基于 PAVA 单调平滑的曲谱同步光标与翻页跟随。
- **直接导出 A4 PDF（不再使用浏览器 `window.print()`）**：基于 `jsPDF` 离线渲染 OSMD SVG，严格按完整大谱表（`MusicSystems`）间隙中点分页，杜绝跨页撕裂与浏览器 URL/日期页眉页脚，自带中文页脚（`第 k / N 页 · 小节 from–to`）。
- 支持一键导出 MusicXML、`*_score.midi`、`review.json`、完整 `.pianobell.zip` 项目包（保留 960 PPQ、速度轨、拍号、`score.mid`、可选 `score.cleaned.midi` 与源文件）。

### 瀑布流舞台、钢琴音源与视频导出
- **Trifle 风格全屏瀑布流**：可调音符、通道路由、键盘灯光、接触线、发光、粒子、纯色/渐变/图片/视频背景、Web MIDI 输出、音频偏移，以及**曲谱同步叠加**（自适应完整显示左右手，并支持隐藏界面后从右上角恢复）。
- **逐帧视频导出**：支持 1080p / 1440p / 4K · 24 / 30 / 60 FPS · H.264 / H.265 / VP9 / AV1（依设备 WebCodecs 能力），开启叠加曲谱时会同步渲染进视频帧。
- **Salamander Grand Piano V3 采样引擎（schemaVersion 3）**：
  - **快速 · 8 层**（`v1/v3/v5/v7/v9/v11/v13/v16`，`32 kHz`，6–10s 尾音）
  - **高质量 · 16 层**（`v1–v16`，`44.1 kHz`，12–18s 尾音，完整录音室采样）
  - 96 复音上限、30 个根音、离键 / 踏板机械声 / `harmS` 共鸣，支持**物理止音器余音捕获（catch-pedal）**、**快速换踏板半踏衔接（`repedalDip`）**、**两段式自然声学衰减包络**与同音重击截断；兼容回退旧版 v2 远端 manifest。

---

## 模型与采样托管

生产环境默认优先从 `hf-mirror.com` 拉取，失败自动回退 `huggingface.co`；可在右上角「模型源设置」中改为任意镜像地址。

| 资源 | 远端仓库 | 大小 / 文件数 | 精度 / 格式 |
| --- | --- | --- | --- |
| **Transkun v2.0.1** | [`TuesdayCrowd/transkun-onnx`](https://huggingface.co/TuesdayCrowd/transkun-onnx) | ~57 MB | FP32 ONNX |
| **DuET epoch83** | [`ioprlef/Piano-Bell-DuET-ONNX`](https://huggingface.co/ioprlef/Piano-Bell-DuET-ONNX) | ~436 MiB（4 文件） | FP32 ONNX（opset 20） |
| **Salamander V3** | [`ioprlef/Piano-Bell-Salamander-Piano`](https://huggingface.co/ioprlef/Piano-Bell-Salamander-Piano) | 77.47 MB（598 文件） | OGG（`piano-bell-salamander-v3`） |

首次访问时，按欢迎窗口中的「打开模型设置」选择资源。导入音视频需要 Transkun，生成五线谱需要 DuET。导入 MIDI 后可跳过制谱直接查看瀑布流。Salamander 默认按曲目加载，也可预先完整下载。模型缓存在当前浏览器的站点存储里，换域名、清除站点数据或浏览器回收空间后需重新下载。生产环境请使用 HTTPS，开发机请用 localhost。运行库可能仍需联网加载。

所有模型权重与采样文件均加入 `.gitignore`（位于 `local-models/`），**不会提交到 GitHub 或打包进 Cloudflare Worker**。

---

## 本地开发与构建

```bash
# 1. 安装依赖（Windows 若系统 pnpm shim 异常，请直接调用 %APPDATA%\npm\pnpm.cmd）
pnpm install

# 2. 启动开发服务器（DEV 下默认读取 /local-models/）
pnpm dev

# 3. 类型检查、核心单元测试与生产构建
pnpm typecheck
node scripts/test-core-fixes.mjs
node scripts/test-hand-split.mjs
pnpm build
```

如需在本地生成模型与采样包：
- **DuET ONNX 包**：参考 [`scripts/models/README.md`](scripts/models/README.md)，运行 `scripts/models/export_duet_onnx.py` 输出至 `local-models/duet-onnx-v1/`。
- **Salamander V3 采样包**：运行 `node scripts/models/prepare_salamander_piano.mjs`，输出至 `local-models/piano/`。

---

## Cloudflare 部署

项目基于 TanStack Start + `@cloudflare/vite-plugin` + `cf` 1.2，首页和工作台在构建时预渲染，访问 `/` 和 `/studio`（含查询参数）时优先返回静态文件。两页共用带内容哈希的 JS 和 CSS。HTML 每次访问时重新校验，避免更新后引用旧资源。乐谱排版的 Python 模块与词表随排版线程按需加载。未匹配的浏览器导航使用静态 404 页，其他未命中资源的请求仍可能进入 Worker。

```bash
pnpm cf:build
node scripts/test-static-output.mjs
# 确认发布时再执行
pnpm cf:deploy
```

---

## 目录结构

```text
src/
  components/         # Intake / Review / 分页 Score / Waterfall 舞台 / 弹窗与设置抽屉
  lib/
    transkun/         # 立体声 Mel 前端、FFT、Semi-CRF Viterbi、WASM SIMD、MIDI 写入
    duet/             # DuET 特征窗口与词表
    visualizer/       # Trifle 渲染器、采样钢琴引擎、catch-pedal/repedalDip 时间轴、视频导出
    handSplit.ts      # piano-midi-cleanup v1.5.19 左右手分手 1:1 移植
    cleanup.ts        # 清理策略与 DuET MIDI 切换互斥逻辑
    midi.ts           # MIDI 解析/写入与 Beat-Mapped score.midi 支持
    pipeline.ts       # 960-PPQ 单步量化、DuET 推理与 Pyodide 可读化编排
    scorePdf.ts       # jsPDF 离线分页导出 A4 PDF
    scoreSync.ts      # PAVA 单调平滑曲谱同步
    projectStore.ts   # IndexedDB 项目库与 .pianobell.zip 打包/导入
    modelSource.ts    # 模型源配置、16 MiB Range 分片缓存与回退
  workers/            # audioPrep / transkun / duet / engraving 独立 Web Workers
public/python/        # Pyodide 中运行的 DuET 1.3.2 原版可读化与 Beat-Mapped MIDI 桥接
scripts/              # 单元测试（test-core-fixes / test-hand-split）与模型准备脚本
```

---

## 已知边界

- **非 44.1 kHz 或有损音频（MP3 / AAC / M4A / MP4）**：端侧使用 Chromium WebCodecs + JS 窗函数 Sinc 重采样，与服务器 `ffmpeg` 存在解码 priming delay 与滤波器的微小差异，但不影响实际乐谱与听感。
- **推理速度**：为确保与官方 Space 数值一致，Transkun 与 DuET 默认均走 WASM SIMD FP32；整首流行曲耗时明显长于短片段（例如 `Avid` 5m42s 在桌面端约数分钟至十余分钟，视 CPU 性能与 `crossOriginIsolated` 多线程状态而定）。
- **视频导出编码**：H.265 / AV1 / 4K / 60 FPS 实际可用性取决于浏览器与硬件 WebCodecs 编码器支持。
- **弱音踏板 `CC67`**：当前仅输出 `CC64` 延音踏板；DuET 原版 `read_performance_midi` 也会忽略 `CC67`，因此对乐谱与 `*_score.midi` 无影响。

---

## 许可与致谢

详细第三方声明见 [`THIRD_PARTY_NOTICES.md`](THIRD_PARTY_NOTICES.md)：
- **Transkun v2.0.1**：MIT（Yujia Yan 等）
- **DuET**：代码 MIT（[`wei-zeng98/DuET`](https://github.com/wei-zeng98/DuET)），`Wayne42/DuET` epoch83 权重 CC BY-NC 4.0（仅限非商业用途）
- **Salamander Grand Piano V3**：CC BY 3.0（Alexander Holm）；npm OGG 封装 MIT
- **piano-midi-cleanup** 策略参考：AGPL-3.0-only
- **Trifle** 视觉与交互参考：AGPL-3.0

本项目为非商业开源项目，请自行确认输入音频、视频和乐谱的版权。
