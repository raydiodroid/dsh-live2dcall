<div align="center">

# Live2DCall

**[DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness) 原生 Live2D 实时语音与视觉通话插件。**

直接接入当前编程会话进行实时语音对话——左侧聊天区保留完整代码与 Diff，右侧 Live2D 形象同步口播精简摘要。

[![v0.3.7](https://img.shields.io/badge/v0.3.7-4D6BFE?style=flat-square)](package.json)
[![Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-10b981?style=flat-square)](LICENSE)
[![Mochi2D](https://img.shields.io/badge/Mochi2D-0.24.1%20MIT-0ea5e9?style=flat-square)](THIRD_PARTY_NOTICES.md)
[![Node](https://img.shields.io/badge/node-%3E%3D22.16-334155?style=flat-square)](package.json)

[<samp>English</samp>](README.md) · [<samp>简体中文</samp>](README.zh-CN.md) · [<samp>完整手册</samp>](docs/reference.md) · [<samp>性能实测</samp>](docs/performance.md)

<br/>

<img src="docs/assets/demo.gif" alt="Live2DCall 在 DeepSeek Harness 中的实机运行演示" width="820" />

<sub>DeepSeek Harness 实机录屏：自由麦语音对话、左侧输出完整 Markdown Diff、右侧同步口播精简 <code>&lt;voice&gt;</code> 摘要、Mochi2D 实时口型、<code>live2d_perform</code> 手势与表情切换。</sub>

</div>

---

## 快速安装

需要 **DeepSeek Harness ≥ 0.2.2-rc.1** 与 **Node.js ≥ 22.16**（源码构建零外部 npm 依赖）。

### 方式一：发给你的 DSH Agent 自动安装

直接复制以下内容发给任意 DeepSeek Harness 会话：

```text
帮我把 dsh-live2dcall 安装到当前 DeepSeek Harness profile：
- 若已有发布包（.tgz）：dsh plugin --profile web add /path/to/dsh-live2dcall-0.3.7.tgz
- 若从本地源码目录安装：npm run build && npm pack --offline --pack-destination dist && dsh plugin --profile web add ./dist/dsh-live2dcall-0.3.7.tgz
如需要请提示我重启宿主，并引导我配置本地 .model3.json 模型路径与 ASR/TTS 语音服务。
```

### 方式二：通过 DSH CLI 安装

```sh
# 将发布包安装到 web profile
dsh plugin --profile web add /path/to/dsh-live2dcall-0.3.7.tgz

# 或从源码离线构建并安装
npm run build && npm test
npm pack --offline --pack-destination dist
dsh plugin --profile web add ./dist/dsh-live2dcall-0.3.7.tgz

# 卸载插件
dsh plugin --profile web remove dsh-live2dcall
```

### 方式三：通过 DeepSeek Harness 界面安装

在目标 profile 的「**插件**」页安装 `dsh-live2dcall-0.3.7.tgz` 并启用 **dsh-live2dcall**。

> 若宿主未开启热加载，安装后重启 DSH 宿主，随后在任意项目会话打开 **右侧栏 → Live2DCall**。

---

## 核心特性

- **原生 DSH 会话集成** — 直接绑定当前工作区的原生会话（支持续上次通话、新开通话、接入当前会话），完整复用宿主的工具调用、代码变更、子代理与审批流。
- **双轨输出（口播 / 正文分离）** — 默认 `brief` 精简模式优先朗读开头的 `<voice>...</voice>` 摘要（每轮最多 2 句 / 默认 80 字），聊天区保留完整的 Markdown、代码块与表格；通话中可随时切换 `精简 / 全文`。
- **全双工语音与通话礼仪** — 支持自由麦 VAD、按键说话与文字输入。人声起音先柔和压低播放音量（`15%` / `240 ms` 确认窗口），按代次清空旧 PCM 队列并取消在途 TTS（永不强杀宿主主会话）；内置说话期门控防后台结果抢麦、思考期防杂音吞回复、附和词过滤与 `12 s` 工具静默口语心跳。
- **纯开源 Mochi2D 渲染** — 内置 [Mochi2D 0.24.1](https://github.com/waifucave/Mochi2D/tree/c9076b1e1454332750061774a80dccf999231264)（MIT），在独立 `OffscreenCanvas` WebGL2 Worker 中运行，无需下载 Cubism Core；支持三频段频谱口型、视线先行物理与镜头交互。
- **通话中 Agent 工具与本机摄像头** — 自动向当前会话注册 `live2d_perform`（表情、装扮、手势、镜头、眼神、活力）与 `live2d_camera_look`（查看本机摄像头最新画面）。
- **自有语音服务与术语增强** — 支持接入 OpenAI 兼容、WAV 与流式 Paraformer ASR/TTS 服务，支持本机回环、局域网、Unix Socket、宿主托管 SSH 隧道，以及可选 Whisper `prompt` 热词与按项目配置的 ASR 术语词典。

---

## 配置

- **面板内配置**：打开 **Live2DCall → 语音连接**，可选择并测试麦克风/输出设备、调整 VAD 参数，并按项目配置与试测 ASR / TTS 服务。
- **本机配置（`~/.dsh/dsh-live2dcall/settings.json`）**：将 `avatar.modelFile` 指向你有权使用的本地 `.model3.json` *（安装包不含模型资源）*：

```json
{
  "avatar": {
    "modelFile": "/path/to/model.model3.json",
    "profile": "generic"
  },
  "connections": {
    "voice-asr": { "adapter": "openai-multipart-asr", "baseUrl": "http://127.0.0.1:10096", "path": "/v1/audio/transcriptions", "model": "whisper-1" },
    "voice-tts": { "adapter": "http-pcm-tts", "baseUrl": "http://127.0.0.1:8099", "path": "/v1/audio/speech", "model": "tts-1", "voice": "alloy" }
  }
}
```

> 默认 `"profile": "deepseek-chan"` 适配 DeepSeek-chan 预设；其他 Live2D 模型请设为 `"generic"`。仅使用文字输入试通时，无需配置麦克风或语音服务。

---

## 架构与性能

<p align="center">
  <img src="docs/assets/architecture.zh-CN.png" alt="Live2DCall 系统架构图" width="840" />
</p>

**Mochi2D 0.24.1 与 Cubism 5.1.0 实测对比** *（Apple M4 Pro，模拟说话 @ 30 fps — [完整数据](docs/performance.md)）*：

| 渲染器 | 合计 CPU | Worker P95 | GPU 中位数 | Cubism Core |
| :--- | ---: | ---: | ---: | :---: |
| Cubism 5.1.0 | `36.69%` | `10.35 ms` | `5.48 ms` | 必需 |
| **Mochi2D 0.24.1** | **`27.35%`** *(−25%)* | **`7.50 ms`** | **`2.58 ms`** | **无需** |

---

## Agent 工具

| 工具 | 功能说明 |
| :--- | :--- |
| `live2d_perform` | 查询模型能力或实时控制 `expressions`（`pulse`/`set`/`clear`）、`outfits`、`gesture` / 通用动作（`nod`、`shake`、`tilt`、`lean_in`）、`camera`、`gaze` 与 `vigor` |
| `live2d_camera_look` | 获取本机摄像头最新 JPEG 画面，附带镜头朝向（`user` / `environment`）与帧龄 `ageMs` |

<details>
<summary><b>支持的语音适配器与传输方式</b></summary>
<br/>

| 角色 | 适配器 | 协议 / 格式 |
| :--- | :--- | :--- |
| ASR | `openai-multipart-asr` | OpenAI 兼容表单上传 WAV → JSON `text` |
| ASR | `wav-body-asr` | 单声道 PCM16 WAV 请求体 |
| ASR | `paraformer-stream` | 分片流式 PCM16，支持取消流 |
| TTS | `http-pcm-tts` | OpenAI 兼容流式原始 PCM |
| TTS | `http-wav-tts` | OpenAI 兼容完整 WAV 响应 |

传输方式：`http(s)`（本机、私网 IP 或宿主 `allowedHosts`）、Unix Socket（`socketPath`）或宿主托管 `endpoints.<name>.ssh` 隧道。

</details>

<details>
<summary><b>舞台与镜头交互</b></summary>
<br/>

- **触控板**：双指平移 · 双指捏合缩放 · 单击人物触发互动（`head_pat` / `poke` / `dizzy`）· 双击画布空白处复位。
- **鼠标**：中键拖动平移 · 以指针为中心滚轮缩放 · 左键单击人物 · 双击画布空白处复位。
- **形象与镜头（`✨`）**：切换表情、装扮、动作与活力、景别预设及眼神模式。

</details>

---

## 文档、致谢与协议

- [完整配置、API 与运维诊断手册](docs/reference.md) · [性能实测报告](docs/performance.md) · [第三方声明](THIRD_PARTY_NOTICES.md)
- 底层渲染采用 [Mochi2D](https://github.com/waifucave/Mochi2D/tree/c9076b1e1454332750061774a80dccf999231264)（MIT）；口型与动作分层参考 [wLipSync](https://github.com/mrxz/wLipSync)、[AIRI](https://github.com/moeru-ai/airi)、[VTube Studio](https://github.com/DenchiSoft/VTubeStudio/wiki/Lipsync) 与 [DeepFish](https://github.com/Rockau/DeepFish-desktop-pet)。演示与架构图均使用免费配布的 [DeepSeek-chan](https://www.bilibili.com/video/BV1KmxY66EZ3/) 模型（原画及拆分：神宫凉子，Live2D：霓虹猫_NeonNeko；仓库与安装包不含模型资源）。
- 原创代码采用 [Apache-2.0](LICENSE) 许可协议。
