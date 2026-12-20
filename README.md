<div align="center">

# Live2DCall

**Native Live2D voice & vision call plugin for [DeepSeek Harness (DSH)](https://github.com/deepseek-ai/deepseek-harness).**

Talk directly to your active coding session — the chat pane retains full code diffs and Markdown while the Live2D avatar speaks concise summaries in real time.

[![v0.3.7](https://img.shields.io/badge/v0.3.7-4D6BFE?style=flat-square)](package.json)
[![Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-10b981?style=flat-square)](LICENSE)
[![Mochi2D](https://img.shields.io/badge/Mochi2D-0.24.1%20MIT-0ea5e9?style=flat-square)](THIRD_PARTY_NOTICES.md)
[![Node](https://img.shields.io/badge/node-%3E%3D22.16-334155?style=flat-square)](package.json)

[<samp>English</samp>](README.md) · [<samp>简体中文</samp>](README.zh-CN.md) · [<samp>Reference</samp>](docs/reference.md) · [<samp>Benchmarks</samp>](docs/performance.md)

<br/>

<img src="docs/assets/demo.gif" alt="Live2DCall running inside DeepSeek Harness" width="820" />

<sub>Recorded on DeepSeek Harness: free-mic voice call, full Markdown diff in chat, concise <code>&lt;voice&gt;</code> speech output, Mochi2D lip-sync, <code>live2d_perform</code> gesture, and live expression switching.</sub>

</div>

---

## Quick Install

Requires **DeepSeek Harness ≥ 0.2.2-rc.1** and **Node.js ≥ 22.16** (zero external npm dependencies to build).

### Option 1: Install via your DSH Agent

Copy and send to any DeepSeek Harness session:

```text
Install dsh-live2dcall into my current DeepSeek Harness profile:
- If a release tarball (.tgz) is available: dsh plugin --profile web add /path/to/dsh-live2dcall-0.3.7.tgz
- Or from a local repo checkout: npm run build && npm pack --offline --pack-destination dist && dsh plugin --profile web add ./dist/dsh-live2dcall-0.3.7.tgz
Restart the host if needed, then help me configure avatar.modelFile and my ASR/TTS endpoints.
```

### Option 2: DSH CLI

```sh
# Install a release tarball into your web profile
dsh plugin --profile web add /path/to/dsh-live2dcall-0.3.7.tgz

# Or build & pack offline from source
npm run build && npm test
npm pack --offline --pack-destination dist
dsh plugin --profile web add ./dist/dsh-live2dcall-0.3.7.tgz

# Uninstall
dsh plugin --profile web remove dsh-live2dcall
```

### Option 3: DeepSeek Harness UI

Open **Plugins** in the target profile → install `dsh-live2dcall-0.3.7.tgz` → enable **dsh-live2dcall**.

> Restart the DSH host if hot-reload is disabled, then open **Right Sidebar → Live2DCall** in any workspace session.

---

## Features

- **Native DSH Session Integration** — Attaches to your active DSH workspace and conversation (resume last call, start new call, or bind current session). Tools, file diffs, subagents, approvals, and chat history stay in the same session.
- **Dual-Track Speech & Markdown** — In default `brief` mode, the avatar speaks the leading `<voice>...</voice>` summary (up to 2 sentences / 80 chars) while the chat pane keeps full Markdown, code blocks, and tables. Toggle `Brief / Full` during a call.
- **Full-Duplex Voice & Call Etiquette** — Supports free-mic VAD, push-to-talk, and text input. Voice onset softly ducks playback (`15%` gain / `240 ms` confirmation window), clears queued PCM, and cancels in-flight TTS by epoch without killing the native DSH turn; includes speaking-period gating for async results, thinking-phase noise protection, backchannel filtering, and conversational `12 s` tool-wait heartbeats.
- **Open-Source Mochi2D Rendering** — Bundles [Mochi2D 0.24.1](https://github.com/waifucave/Mochi2D/tree/c9076b1e1454332750061774a80dccf999231264) (MIT) inside an `OffscreenCanvas` WebGL2 Worker. No Cubism Core dependency; 3-band spectral lip-sync, gaze-lead physics, and interactive pan/zoom/hit-zones.
- **Mid-Call Agent Tools & Local Camera** — Exposes `live2d_perform` (expressions, outfits, gestures, camera, gaze, vigor) and `live2d_camera_look` (on-demand local camera frame inspection) to the active DSH agent.
- **Bring Your Own Speech Stack & ASR Glossary** — Connects to user-provided OpenAI-compatible, WAV, or streaming Paraformer ASR/TTS endpoints over `localhost`, LAN, Unix domain socket, or host-managed SSH tunnels, with optional Whisper `prompt` hotwords and per-project ASR glossary corrections.

---

## Configuration

- **In-Panel UI**: Open **Live2DCall → Voice Connection** to select and test audio devices, adjust VAD presets, and configure/test per-project ASR & TTS endpoints.
- **Local Config (`~/.dsh/dsh-live2dcall/settings.json`)**: Point `avatar.modelFile` to a local `.model3.json` file *(model assets are not bundled)*:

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

> Use `"profile": "deepseek-chan"` (default) for the DeepSeek-chan preset, or `"generic"` for custom Live2D models. Text input inside a call works without a microphone or speech server.

---

## Architecture & Performance

<p align="center">
  <img src="docs/assets/architecture.png" alt="Live2DCall Architecture" width="840" />
</p>

**Mochi2D 0.24.1 vs Cubism 5.1.0** *(Apple M4 Pro, simulated speaking @ 30 fps — [full benchmark](docs/performance.md))*:

| Renderer | Combined CPU | Worker P95 | GPU Median | Cubism Core |
| :--- | ---: | ---: | ---: | :---: |
| Cubism 5.1.0 | `36.69%` | `10.35 ms` | `5.48 ms` | Required |
| **Mochi2D 0.24.1** | **`27.35%`** *(−25%)* | **`7.50 ms`** | **`2.58 ms`** | **None** |

---

## Agent Tools

| Tool | Description |
| :--- | :--- |
| `live2d_perform` | Inspects capabilities or drives `expressions` (`pulse`/`set`/`clear`), `outfits`, `gesture` / procedural actions (`nod`, `shake`, `tilt`, `lean_in`), `camera`, `gaze`, and `vigor` |
| `live2d_camera_look` | Returns the latest JPEG frame from the active local camera along with `facing` (`user` / `environment`) and `ageMs` |

<details>
<summary><b>Speech Adapters &amp; Transports</b></summary>
<br/>

| Role | Adapter | Protocol / Format |
| :--- | :--- | :--- |
| ASR | `openai-multipart-asr` | OpenAI-compatible multipart WAV → JSON `text` |
| ASR | `wav-body-asr` | Mono PCM16 WAV request body |
| ASR | `paraformer-stream` | Chunked streaming PCM16 with cancel support |
| TTS | `http-pcm-tts` | OpenAI-compatible streaming raw PCM |
| TTS | `http-wav-tts` | OpenAI-compatible WAV audio response |

Transports: `http(s)` (`localhost`, private IP, or host-configured `allowedHosts`), Unix domain `socketPath`, or host-managed `endpoints.<name>.ssh` tunnels.

</details>

<details>
<summary><b>Stage &amp; Camera Controls</b></summary>
<br/>

- **Trackpad**: two-finger pan · two-finger pinch zoom · click avatar (`head_pat` / `poke` / `dizzy`) · double-click empty canvas to reset.
- **Mouse**: middle-drag pan · cursor-centered wheel zoom · left-click avatar · double-click canvas to reset.
- **Studio (`✨`)**: switch expressions, outfits, gestures, animation vigor, framing presets, and gaze modes.

</details>

---

## Documentation, Credits & License

- [Full Configuration, API & Diagnostics Reference (中文)](docs/reference.md) · [Benchmarks](docs/performance.md) · [Third-Party Notices](THIRD_PARTY_NOTICES.md)
- Rendering uses [Mochi2D](https://github.com/waifucave/Mochi2D/tree/c9076b1e1454332750061774a80dccf999231264) (MIT). Lip-sync and motion layering reference [wLipSync](https://github.com/mrxz/wLipSync), [AIRI](https://github.com/moeru-ai/airi), [VTube Studio](https://github.com/DenchiSoft/VTubeStudio/wiki/Lipsync), and [DeepFish](https://github.com/Rockau/DeepFish-desktop-pet). Demo and diagram feature the freely distributed [DeepSeek-chan](https://www.bilibili.com/video/BV1KmxY66EZ3/) model (art: 神宫凉子, Live2D: 霓虹猫_NeonNeko; assets not bundled).
- Licensed under [Apache-2.0](LICENSE).
