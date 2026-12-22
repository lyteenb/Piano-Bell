# Piano Bell

**端侧钢琴工具箱 All-in-One。** 上传音频、视频或 MIDI，在浏览器内完成 Transkun 转写、DuET FP32 乐谱规范化、MusicXML 排版、默认开启的播放 MIDI 左右手分手、可选的演奏 MIDI 清理、Salamander 采样钢琴 / 原音频播放、Trifle 风格瀑布流播放与逐帧视频导出。Cloudflare 只托管应用壳，不接收用户文件，也不托管模型权重或钢琴采样。

> 工作名：Piano Bell / 谱台。仓库：[lyteenb/Piano-Bell](https://github.com/lyteenb/Piano-Bell)

## 已实现能力

- **输入**：WAV / MP3 / FLAC / M4A / 常见 MP4 / MOV / WebM 音轨提取，或直接导入 `.mid` / `.midi`。
- **Transkun 2.0.1 端侧转写**：WebCodecs + MediaBunny 提取 44.1 kHz 单声道 PCM；ONNX Runtime Web WebGPU 推理，自动回退 WASM；16 秒窗口 / 8 秒步进、semi-CRF Viterbi、力度与踏板。
- **DuET epoch83 FP32 端侧推理**：官方 1.07 亿参数权重导出为两个 ONNX 图（encoder / constrained decoder step），动态长度 + 8 层 KV cache；不存在量化精度损失。
- **DuET 1.3.2 原版可读化**：`readable/`、`codec.py`、`assembly.py` 原样在 Pyodide 中运行，输出 `score.musicxml`、`review.json`、结构统计与可读化 summary。
- **乐谱**：OSMD 横向单行排版，光标线 / 打字机同步，打印另存 PDF，MusicXML / 试听 MIDI / review.json / 项目包导出。
- **左右手分手（默认开启）**：一比一移植 `hibikiwtnb/piano-midi-cleanup` v1.5.19 的 2 手路径（onset 分组、Viterbi 分界线、beam search 成本与切分分配）；左手 → MIDI 通道 2（DAW 通道 3），右手 → MIDI 通道 0（DAW 通道 1）。全部 23 个算法常量可在整理卡片下方实时调整，默认值与上游 1:1 一致，并可一键「恢复默认」：`最多手指 / 舒适跨度 / 硬跨度` 放在始终展开的「共用选项」中，其余 20 项折叠在「高级参数」中；每项均标记「共用 / 仅分手 / 仅清理」。实际共用的参数为起音分组窗口、最多手指与硬跨度（轻量清理的“可演奏性减音”使用），其余算法常量仅作用于分手。只要分手或轻量清理任一开关开启就显示选项区，两个都关闭时整块隐藏。只修改播放副本中的 `channel`，不改音高、起止时间、力度、数量、顺序或踏板；作用于瀑布流、乐谱 / MIDI 预览播放、Web MIDI 和“保存当前演奏 MIDI”，**DuET 永远读取原始 MIDI**。导出演奏 MIDI 时把 CC64 同步复制到通道 0 与 2。
- **可选 MIDI 清理（默认关闭）**：采用 piano-midi-cleanup 的保守策略，与左右手分手独立；**DuET 永远读取 Transkun / 导入的原始 MIDI**，清理与分手只生成用于瀑布流、Web MIDI 和“保存当前演奏 MIDI”的播放版本。
- **共享音频预处理任务**：选择文件后立即弹出原生音频/视频预览与裁剪窗口，首帧渲染完成后才在专用 Worker 中运行 MediaBunny/WebCodecs 音轨提取、44.1 kHz 重采样与频谱峰值计算，主线程保持可交互；弹窗与转写页共用同一内存任务（按源文件指纹复用），处理中即可提交，提交后进度在转写页持续显示「处理频谱图中 · xx%」，Transkun 等待同一 Promise 后再切片并转写。完成/重开/重试复用 PCM 缓存，取消未提交任务会中止并释放，PCM 不写入 IndexedDB。
- **完整 Trifle 舞台参数体系**：瀑布流铺满整个窗口，画面设置以覆盖在瀑布流图层上方的右侧抽屉展开；音符、通道路由、键盘布局与灯光、接触线/光带、HDR 式发光、粒子/流线、纯色/渐变/图片/视频背景、曲谱宽度/位置/颜色、Salamander 采样钢琴（快速 4 层 / 高质量 8 层、离键/踏板/harmS 共鸣、CC64 延音踏板、0.75s 增量调度、64 声部上限；加载中/失败自动回退振荡器合成）、音频偏移、项目恢复、Web MIDI 输出、逐帧视频导出（1080p/1440p/4K · 24/30/60 FPS · H.264/H.265/VP9/AV1 按浏览器编码能力）。侧栏 8 个子栏均提供独立「恢复默认」。
- **音源与音质切换**：乐谱页、瀑布流与 MIDI 预览共享「MIDI 合成 / 原音频」及「快速 · 4 层 / 高质量 · 8 层」选项；默认 MIDI 合成 + 快速，按项目保存；纯 MIDI 项目禁用原音频并提示。
- **本地项目库**：IndexedDB 保存项目与素材，Cache Storage 按 16 MiB HTTP Range 分片缓存模型；中断后只补下缺失分片。
- **Cloudflare Workers**：TanStack Start + Cloudflare Vite plugin + `cf` 1.2；仅使用 Workers Static Assets / Worker SSR，不用 D1、R2、Queues、Workers AI 或 Containers 保存用户数据。

## 钢琴音源与音源切换

- MIDI 播放默认使用 **Salamander Grand Piano V3**（Yamaha C5，Alexander Holm，CC BY 3.0）采样钢琴；原有 4 偏分振荡器合成保留为加载中/加载失败时的自动回退。
- 音质档位：**快速**使用 4 个力度层（`v1 / v5 / v10 / v15`，`@tonejs/piano` `velocitiesMap[4]`），**高质量**使用 8 个力度层（`v1 / v3 / v5 / v7 / v9 / v11 / v13 / v16`，`velocitiesMap[8]`）；层内按 0.5–1.5 增益连续过渡，并带 64 声部上限与 CC64 延音踏板。
- 采样配置：30 个根音（MIDI 21–108，小三度间隔）、88 个离键采样、4 个踏板噪声采样、23 个 `harmS` 共鸣采样；采样包包含两档共用/专用共 10 个力度层（300 个根音文件）。
- 按需加载与内存控制：播放前扫描当前 MIDI 用到的力度档、根音、离键与共鸣样本，只下载/解码当前音质档所需文件；通过独立 `OfflineAudioContext` 重采样到 32 kHz，钢琴长音按音区截到 6–10 秒并在尾部余弦淡出；切换项目或音质时释放不再使用的 `AudioBuffer`。
- 首次加载在 MIDI 预览弹窗、乐谱和瀑布流显示进度；原始 OGG 响应缓存到 Cache Storage（`piano-bell-piano-samples-v2`），同一会话内复用解码后的 `AudioBuffer`。`manifest.json` 每次会话都网络优先校验并回写缓存，不会复用升级前的旧力度层清单；本地开发若保存过失效的自定义采样源，会自动回退 `/local-models/piano/`。
- 乐谱页右侧「声音」与瀑布流「音频同步与 MIDI 输出」都有「MIDI 合成 / 原音频」和「快速 · 4 层 / 高质量 · 8 层」选项，MIDI 预览弹窗提供同样的「快速 · 4 层 / 高质量 · 8 层」音质选择；默认 **MIDI 合成 + 快速**，按项目保存、跨页共享。切换音源或音质时保持当前播放位置与播放/暂停状态（新音质采样未就绪时先保持当前声音，加载完成后在当前位置切换）。纯 MIDI 项目没有原始音频，原音频选项禁用并提示。

## 模型托管策略（重要）

模型文件与钢琴采样**不提交到 GitHub，不进入 Cloudflare 构建产物，也不从 Cloudflare 托管**。

### 生产 / 部署环境

- 默认优先 **hf-mirror.com**，失败自动回退 Hugging Face 官方源：
  - Transkun：`TuesdayCrowd/transkun-onnx`
  - DuET FP32 ONNX 导出包：`ioprlef/Piano-Bell-DuET-ONNX`
  - Salamander 钢琴采样包：`ioprlef/Piano-Bell-Salamander-Piano`（快速 4 层 + 高质量 8 层共 10 个力度层 + release/pedal/harmS，约 49 MB OGG）
- DuET 上游没有官方 ONNX；该仓库由 `Wayne42/DuET` 原始权重导出，保持 FP32，详情和验证误差见模型仓库 README / `validation.json`。
- ORT WASM 运行时与 Pyodide 核心由 jsDelivr 提供；删除 Vite 自动生成的 28.7 MiB ORT WASM 资产，避免超过 Cloudflare 单文件 25 MiB 限制。

### 本地开发 / 测试环境

`pnpm dev` 默认使用 gitignored 的 `local-models/`，E2E 不需要反复下载模型：

```text
local-models/
  transkun/
    params.json
    freq2mels.f32
    windows.f32
    symbols.i32
    transkun.onnx
    transkun-heads.onnx
  duet-onnx-v1/
    manifest.json
    duet-encoder.onnx
    duet-step.onnx
    validation.json
  piano/
    manifest.json
    velocity/v1, v3, v5, v7, v9, v10, v11, v13, v15, v16/
    release/rel1.ogg … rel88.ogg
    pedals/pedalD1.ogg, pedalD2.ogg, pedalU1.ogg, pedalU2.ogg
    harmonics/harmSA0.ogg … (23 个 harmS 根音)
```

Vite 仅在 `dev` / `preview` 中通过本地中间件提供 `/local-models/*`（支持 HTTP Range 与 `.ogg`）；这些文件不会进入生产构建。若本地目录缺失，Worker / 采样加载器会自动回退 hf-mirror。采样包缺失时钢琴会回退振荡器合成。

生成 Salamander 钢琴本地采样包（从 `@audio-samples` v1.0.5 下载并生成 v2 `manifest.json`，约 49 MB，写入 gitignored 目录）：

```powershell
node scripts/models/prepare_salamander_piano.mjs
```

该脚本只负责本地/测试准备。生产环境需要把 `local-models/piano/` 目录上传到 Hugging Face（需要你自己的 HF 账号/令牌）：

```powershell
hf upload ioprlef/Piano-Bell-Salamander-Piano local-models/piano . --repo-type model
```

生成 DuET ONNX 包（需要单独的 Python 环境，至少包含 `torch`、`safetensors`、`numpy`、`onnx`、`onnxruntime` 和 DuET 源码）：

```powershell
python scripts/models/export_duet_onnx.py `
  --duet-src <DuET/src> `
  --weights <Wayne42-DuET/model.safetensors> `
  --output-dir local-models/duet-onnx-v1
```

导出脚本已在本机验证：encoder 最大绝对误差约 `3.8e-6`，decoder step 约 `7.6e-6`（FP32 vs ONNX Runtime CPU）。

也可以构建自测用的本地模型源：

```powershell
$env:VITE_LOCAL_MODELS='1'
pnpm build
pnpm preview
```

## 开发与验证

要求：Node.js 当前 LTS/active（本机验证于 Node 26.15）、`pnpm@12`、桌面 Edge/Chrome、WebGPU、Playwright 使用的 Edge。

```powershell
# 安装依赖（项目 .npmrc 指向 npm 官方 registry，避免镜像缺包）
pnpm install

# 开发（若系统 pnpm shim 损坏，可直接调用 %APPDATA%\npm\pnpm.cmd）
pnpm dev

# 类型检查与生产构建
pnpm typecheck
pnpm build

# 本机端侧冒烟（需先启动 dev server）
pnpm test:smoke
pnpm test:e2e      # 示例 MIDI → DuET → OSMD → 瀑布流 → 音源 → 算法参数实时生效/隐藏/恢复默认/持久化/项目包
pnpm test:hands    # 2 手算法、上游 Python 对照（可选）、通道导出、Web MIDI、瀑布流着色与 3144 音符性能
pnpm test:audio    # 7 秒 WAV → 共享任务缓存 → Transkun → DuET → 音源切换 → skip-DuET 分手
pnpm test:midi     # 3144 音符长 MIDI + 纯 MIDI skip-DuET 分手 + 采样切换/回退/CC64/性能
```

E2E 使用持久浏览器 profile 与 Cache Storage，不要把测试脚本改回一次性 `chromium.launch()` + `newContext()`：否则每次都会清空缓存并重新下载模型。持久 profile 默认位于 `%TEMP%\piano-bell-e2e-profile`。

### 本机已跑通的验证

- 示例演奏：160 个音符 / 3 个 DuET 窗口 / 1842 个拍点帧 / 24 个 review 项；本地模型初始化约 3 秒、WebGPU 推理与 Pyodide 可读化总计约 61 秒。
- 合成 7 秒钢琴 WAV：Transkun 识别 14 个音符，随后 DuET 生成 MusicXML 与 1 个 review 项，总计约 45 秒。
- 音频预处理任务：处理中可提交；提交后弹窗关闭而转写页继续显示「处理频谱图中 · xx%」且步骤同步；同一任务只运行一次 `extractMonoAudio`；重开/重试与 skip-DuET 复用缓存，取消未提交任务会中止并清理。
- 瀑布流：画布铺满 1500×1000 窗口，设置抽屉覆盖其上且不改变画布尺寸；共享播放头、OSMD 白字曲谱、键盘灯光、接触线、播放时钟推进正常。
- 左右手分手：默认开启，独立于“轻量演奏清理”（默认关闭）；23 个算法常量全部接入计算并随项目保存。「共用选项」固定显示最多手指 / 舒适跨度 / 硬跨度且不折叠，其余 20 项位于默认折叠的「高级参数」；共用 / 仅分手 / 仅清理标签清晰可见。起音窗口 / 最多手指 / 硬跨度与轻量清理共用；双开关都关闭时整块参数区隐藏，重新开启后保留配置；「恢复默认」一键还原上游默认常量。DuET 输入保持原始单通道，瀑布流与保存的演奏 MIDI 使用通道 0/2，导出的 CC64 在双手通道完全一致。旧项目 / 项目包缺字段时自动按默认值归一化。
- Salamander 采样钢琴：本地 v2 采样包 418 个文件 / 49.10 MB（快速 4 层 + 高质量 8 层）；3144 音符长 MIDI 在快速档按需只加载匹配层文件，加载中振荡器回退立即出声并在就绪后无缝切到采样；快速/高质量播放中切换、弹窗/瀑布流信号、CC64 踏板动作与旧缓存清单自动刷新验证通过。
- 音源与音质切换：乐谱与瀑布流默认 MIDI 合成 + 快速 4 层，MIDI 预览默认快速 4 层；原音频/合成（乐谱与瀑布流）、快速/高质量（乐谱、瀑布流与 MIDI 预览）均可在播放中切换并保持播放位置/状态，选择写入项目；纯 MIDI 项目禁用原音频。
- 演奏页布局与性能：瀑布流铺满窗口，设置抽屉以绝对定位覆盖在瀑布流上方且不改变画布尺寸；8 个子栏均可独立恢复默认。键盘左右满宽（旧项目与项目包恢复时自动迁移 `keyboard.x=0`、`keyboard.width=1`），并采用带立体明暗的离屏底图缓存；接触线光带从钢琴交界处向上非线性渐暗至透明。底部播放控制改为悬停下拉，仅在鼠标悬停或键盘 `:focus-visible` 时展开，点击后移开鼠标会自动收回；曲谱在实机叠加层中下移以避开顶部状态与工具按钮，导出画面仍保留 Trifle 坐标。渲染热路径按时间二分裁剪可见音符、复用帧缓冲、预计算颜色 CSS 与数值分组键，并仅在键盘颜色或几何变化时重建缓存；同色音符/粒子批量填充、粒子种子缓存与 3 层批量柔光、移除 Canvas `filter: blur()` 与动画上方的 CSS `backdrop-filter`、播放时钟改为 DOM ref 更新。3144 音符长 MIDI 开粒子在 1500×1000 实测 120 FPS / 平均 8.33 ms / P95 8.58 ms / 长任务 0 ms。

## Cloudflare 部署

新项目采用 Cloudflare CLI `cf` 1.2，配置在 `cloudflare.config.ts`，不使用 Wrangler 配置文件。

```powershell
cf auth whoami
pnpm cf:build
cf deploy --dry-run     # 先检查
pnpm cf:deploy          # 部署到账号
```

Worker 名称：`piano-bell`。入口 `src/server.ts` 为 TanStack Start 默认 handler 添加 COOP/COEP、CORP、nosniff、Referrer-Policy 与 Permissions-Policy；`public/_headers` 为静态资源添加相同响应头和不可变缓存。

## 目录结构

```text
src/
  components/           工作台 UI、乐谱、瀑布流、各阶段
  lib/
    transkun/           TranskunWeb 核心 TS 端侧移植
    duet/               DuET 性能特征、vocabulary
    visualizer/         Trifle 参数体系、渲染器、播放、采样钢琴（pianoSamples / sampledPiano / pianoTimeline）、导出、Web MIDI
    handSplit.ts        piano-midi-cleanup 2 手分手移植（全部常量可配置，默认 1:1）
    cleanup.ts          可选演奏 MIDI 清理（共用算法参数）与播放副本构建
    pipeline.ts         DuET → Pyodide 可读化 → MusicXML / 同步映射
    midi.ts             MIDI 解析、FIFO note 配对、输入清理、写出
    media.ts            MediaBunny / WebCodecs 音轨提取
    modelSource.ts      hf-mirror / 本地模型 / Range 分片缓存
    projectStore.ts     IndexedDB 项目、项目包导入导出
    store.ts            TanStack Store 状态
  workers/              Transkun / DuET / Pyodide 排版 Worker
public/
  python/duet/          DuET 原版可读化 Python 模块
  python/duet_bridge.py 浏览器内 Python 桥接
scripts/
  models/export_duet_onnx.py
  models/prepare_salamander_piano.mjs
  smoke.mjs / e2e-full.mjs / e2e-audio.mjs / e2e-midi-audio.mjs
```

## 与 Trifle 的对应关系

| Trifle | Piano Bell 浏览器实现 |
|---|---|
| Godot HDR 2D + Shader 发光 | Canvas 2D HDR 风格合成（screen / lighter、shadow glow） |
| 键盘、下落音符、接触线、粒子 | 同一参考画布坐标与完整参数范围 |
| 外部音频同步与 0.08 秒漂移修正 | Web Audio / HTMLMediaElement + 同阈值修正；MIDI 合成使用 Salamander 采样钢琴，加载中/失败回退振荡器合成 |
| MuseScore 乐谱包 + 光标/打字机 | OSMD 横向单行 + DuET `sync.json` + 光标/遮罩打字机 |
| Windows MIDI Loopback | Web MIDI API（桌面 Chrome/Edge） |
| FFmpeg 逐帧导出 | 同一渲染器逐帧 Canvas + MediaBunny + WebCodecs |
| 项目文件与恢复 | 本机 IndexedDB 自动保存 + `.pianobell.zip` 项目包 |
| C# 桌面 UI | 全新 Mantine + Tailwind 工作台 UI（不复用 Trifle 桌面 UI） |

## 已知边界

- 完整体验目标为桌面 Chrome / Edge + WebGPU；无 WebGPU 时 DuET 会失败并给出明确提示。
- DuET FP32 计算量较大：4 分钟 / 2000 音符约 2.1 TFLOPs 量级，实际耗时取决于 GPU；当前演示曲（160 音符）已验证，长曲仍应在目标硬件上测量。
- 视频导出 H.265 / 4K / 60 FPS 依赖设备 WebCodecs 硬件编码支持，不支持时会明确报错；导出当前在内存中封装 MP4/WebM，较长 4K 视频建议先按区间导出。
- 外部 `.mscz` 乐谱导入未移植；本工具的曲谱来源为 DuET 生成的 MusicXML。Trifle 的视觉、交互、参数、播放、导出与项目能力已按浏览器能力重写。
- 左右手分手默认开启，仅实现 2 手路径；不包含 3/4 手路径、和弦同按对齐、最短音长延长或最短踏板延长。可调算法参数默认严格对应上游常量；修改参数后的结果属于用户自定义配置。轻量清理阈值沿用 Transkun / Pianotrans 调参经验，默认关闭；高音幻觉规则未移植，半音双音删除默认关闭。
- Salamander 采样包需由部署者上传到 Hugging Face；当前仓库不包含采样二进制，若 HF 仓库不可用会自动回退振荡器合成。
- 采样钢琴只解码当前 MIDI 用到的力度层/根音；截断到 32 kHz 后，快速 4 层在宽音域全力度下约占用 50–240 MB 解码 PCM，高质量 8 层最多约翻倍（约 100–480 MB），具体取决于当前 MIDI 的音域与力度分布。
- 旧版导出的 `_score.mid` 不包含 CC64 踏板事件，需要从更新后的项目重新导出才能带踏板。

## 授权

- 本项目：AGPL-3.0-only（`LICENSE`）。
- DuET 权重：CC BY-NC 4.0，仅非商业使用。
- Salamander Grand Piano V3 采样：Alexander Holm，CC BY 3.0；包含快速 4 层与高质量 8 层（共 10 个力度层），运行时会重采样到 32 kHz 并截断长尾（OGG 文件本身未修改）。
- 详见 `THIRD_PARTY_NOTICES.md`。
