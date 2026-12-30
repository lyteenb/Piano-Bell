# Piano Bell

[打开网页版](https://pb.eggcrack.sbs/) · [进入工作台](https://pb.eggcrack.sbs/studio) · [模型与音源](#模型与音源) · [本地开发](#本地开发) · [第三方声明](THIRD_PARTY_NOTICES.md)

Piano Bell 把钢琴录音、视频或 MIDI 变成可试听、可练习的乐谱和瀑布流。你可以从一段演奏中提取音符，调整左右手与踏板，跟着乐谱练习，也可以把结果导出为 MIDI、PDF、WAV 或 MKV 视频。

演奏文件在浏览器内处理。模型和采样由浏览器直接下载，工作台不接收你的演奏文件，也不代理模型下载。

## 第一次使用

建议使用桌面版 Chrome 或 Edge，设备内存 **16 GB 及以上**。移动设备或内存较少的电脑可能出现界面显示异常，较大的 DuET 模型也可能无法加载。手机上请横屏使用瀑布流。

| 想做什么 | 准备哪些资源 | 怎么开始 |
| --- | --- | --- |
| 用现成的 MIDI 练琴 | 可跳过两个转写与制谱模型 | 导入 `.mid` 或 `.midi`，跳过制谱，进入「演奏」 |
| 把录音或视频转成 MIDI | Transkun | 选择文件，试听并裁剪，再开始转写 |
| 生成五线谱和 PDF | MIDI 需要 DuET，音视频还需要 Transkun | 运行 DuET，在「乐谱」中检查排版、翻页并导出 |
| 合成钢琴 WAV 或制作演奏视频 | 可按需加载 Salamander 钢琴采样 | 在「乐谱」导出 WAV，或在「演奏」点击视频导出图标 |
| 继续上次的工作 | 原浏览器中的项目或项目包 | 打开最近项目，或导入 `.pianobell.zip` |

首次打开时，点击欢迎页的「打开模型设置」。展开浏览器功能检查可以查看设备支持情况。已下载相应模型后，对应功能会自动启用。

## 从整理到导出

### 整理演奏

在钢琴卷帘上缩放、定位和试听，结合音符统计检查清理效果。质量诊断按小节列出问题，展开小节后再计算修复建议。还可以查看和弦进行、调整分手与可演奏性规则。

- **原始演奏 MIDI** 按选中的分手、音符清理和节拍对齐规则生成处理版。项目中保留原始数据。
- **DuET 乐谱 MIDI** 使用 DuET 的分手和逐拍速度信息。关闭清理时保留原文件。开启清理后，若同时启用调号识别且得到结果，处理版采用识别出的调号，否则沿用 DuET 调号。
- **仅在导出 MIDI 时对齐第一拍** 开启时，试听、乐谱同步与视频仍使用原时间轴。关闭后，对齐也会影响播放。对比原录音时请留意这个选项。

### 看谱与练习

乐谱支持同步指针、自动翻页、小节号、和弦标记和节拍器。瀑布流可叠加乐谱，也可直接使用输入视频作为背景。跟弹模式会收起粒子、雨滴和水波，保留琴键接触处的高亮。连接兼容的 MIDI 键盘后还可以使用等待模式。

乐谱与瀑布流都能调节速度和音量。原音频适合对照录音，MIDI 合成适合试听整理后的结果。

### 保存结果

| 输出 | 说明 |
| --- | --- |
| MIDI | 在「整理」确认来源和处理选项，再到「乐谱」下载。跳过 DuET 也可以使用文件导出区 |
| PDF、MusicXML、review.json | 生成 DuET 乐谱后可用。PDF 由浏览器分页生成 |
| 钢琴 WAV | 48 kHz 立体声。默认合成完成后下载。支持文件选择器时，点击导出按钮右侧的圆圈感叹号，可开启「直接写入文件」，长曲目边合成边保存 |
| 瀑布流 MKV | 选择片段、分辨率、帧率和质量。视频编码取决于浏览器与设备。MIDI 合成支持 Opus 320 kbps 或无损 PCM，使用原音频时无需选择合成码率 |
| 项目包 | 保留原始 MIDI、整理设置和可用的制谱结果。导出前查看按钮是否显示包含源文件，跨设备使用时另行保留原始素材 |

## 模型与音源

| 资源 | 用途 | 来源 |
| --- | --- | --- |
| Transkun 2.0.1 | 识别钢琴音符、力度和延音踏板 CC64 | [ONNX 模型](https://huggingface.co/TuesdayCrowd/transkun-onnx) · [TranskunWeb](https://github.com/manh9011/TranskunWeb) |
| DuET epoch83 FP32 | 从演奏 MIDI 推断乐谱，生成分手、节拍和同步映射 | [ONNX 模型包](https://huggingface.co/ioprlef/Piano-Bell-DuET-ONNX) · [原始权重](https://huggingface.co/Wayne42/DuET) · [上游代码](https://github.com/wei-zeng98/DuET) |
| Salamander Grand Piano V3 | 8 层或 16 层钢琴采样，用于试听与合成 | [采样仓库](https://huggingface.co/ioprlef/Piano-Bell-Salamander-Piano) · [完整 ZIP](https://huggingface.co/ioprlef/Piano-Bell-Salamander-Piano/resolve/main/Salamander-Piano-v3.zip?download=true) |

在「模型源设置」中可以暂停、继续下载或删除资源。默认先访问 HF 镜像，失败后尝试 Hugging Face，也可以指定自己的模型源。网络不稳定时，可按设置页清单手动下载，逐个或批量导入。文件名旁的勾表示已保存。

**钢琴音源可以稍后下载。** 按需模式只取当前曲目和音质需要的采样，首次播放、换曲或提高音质时可能需要等待。离线缺少采样时可能使用内置合成音色。准备离线练习时，建议提前完整下载音源并在线打开一次需要的功能。

### 缓存与离线使用

- 浏览器会缓存站点入口，整理、乐谱、瀑布流等功能按需加载。首次使用某项功能时仍可能需要联网获取运行库。
- 已下载的模型和采样可跨项目复用。切换浏览器、域名或清除站点数据后，需要重新准备资源。浏览器也可能回收站点存储，重要项目请导出项目包备份。
- 完整合成的采样音频在内存预算内可供本次会话再次导出或制作视频。长曲目可能不保留整曲缓存。修改音符、力度或踏板后会重新识别缓存。
- 若下载失败，可检查网络、站点存储和浏览器提示。也可以使用手动导入，无需为导入本地文件开启额外的网络访问权限。

## 本地开发

使用支持直接运行 TypeScript 的 Node.js 和 pnpm。开发服务器默认从 `local-models/` 读取资源，可在界面切换模型源。请使用 localhost 或 HTTPS 测试依赖安全上下文的功能。

```bash
pnpm install --frozen-lockfile
pnpm dev
```

访问 [localhost:3000](http://localhost:3000/)。本地模型目录不纳入 Git，也不随站点发布。

| 目录 | 内容 |
| --- | --- |
| `local-models/transkun/` | Transkun 推理文件 |
| `local-models/duet-onnx-v1/` | DuET 权重与清单，参见[模型导出说明](scripts/models/README.md) |
| `local-models/piano/` | 钢琴采样与清单，可运行 `node scripts/models/prepare_salamander_piano.mjs` 生成 |

### 验证与发布

```bash
pnpm typecheck
node scripts/test-core-fixes.mjs
node scripts/test-hand-split.mjs
node scripts/test-pmc-modules.mjs
node scripts/test-optimizations.mjs
node scripts/test-video-timeline.mjs
pnpm cf:build
node scripts/test-static-output.mjs
```

生产构建预渲染 `/` 与 `/studio`，两者共用带内容哈希的脚本和样式。可使用以下命令预览构建产物。

```bash
pnpm exec vite preview --port 3001 --strictPort --outDir .cloudflare/output/v1/workers/default/assets
```

将环境变量 `PIANO_BELL_URL` 设为 `http://localhost:3001/`，再运行 `node scripts/e2e-offline.mjs`、`node scripts/e2e-cleanup-workers.mjs` 和 `node scripts/e2e-project-roundtrip.mjs`。模型下载与视频导出测试需要开发服务器，模型测试还需要本地资源包。

部署到自己的 Cloudflare 账户前，请先修改 [cloudflare.config.ts](cloudflare.config.ts) 中的 Worker 名称和域名，完成认证后运行 `pnpm cf:deploy`。

<details>
<summary>历史回归数据与适用范围</summary>

以下为项目此前使用三份 44.1 kHz 立体声 WAV 的对照记录。基准为本地复现的 Transkun 2.0.1 和 DuET 流程。表中一致率描述这些样本与参考实现的差异，无法据此推断其他录音的转写准确率。

| 曲目（44.1 kHz 立体声 WAV） | Transkun 音符匹配 (`≤30ms`) | 起音均差 / 最大 | 踏板事件 (Space / 端侧) | DuET 11-token 行一致 | 预测头差异 (`h0..h10`) | MusicXML 小节精确一致 |
| --- | --- | --- | --- | --- | --- | --- |
| **Avid** (`341.76s`, `188` 小节) | `2438/2438` (**100.00%**) | `0.007ms` / `0.521ms` | `234` / `234` | `2436/2438` (**99.92%**) | 全 `0` | **`188/188` (100.00%)** |
| **JANE DOE** (`236.17s`, `163` 小节) | `1566/1566` (**100.00%**) | `0.007ms` / `0.521ms` | `360` / `360` | `1562/1566` (**99.74%**) | `h8=0` | **`163/163` (100.00%)** |
| **巴拉莱卡** (`226.23s`, `109` 小节) | `1977/1977` (**100.00%**) | `0.002ms` / `0.521ms` | `172` / `172` | `1975/1977` (**99.90%**) | 全 `0` | **`109/109` (100.00%)** |

压缩音频、不同采样率和视频容器可能引入解码延迟或重采样差异。转写耗时随音频长度和设备性能变化。

</details>

## 许可与致谢

项目代码见 [GNU AGPL v3](LICENSE)。第三方代码、模型权重、采样和图像各有其使用条件，详见[第三方声明](THIRD_PARTY_NOTICES.md)。

DuET epoch83 权重采用 **CC BY-NC 4.0，仅限非商业使用**。Salamander Grand Piano V3 采样由 Alexander Holm 提供，采用 CC BY 3.0。感谢 Transkun、TranskunWeb、DuET、piano-midi-cleanup 和 Trifle 等项目。请确认你有权使用和分享输入素材及导出结果。
