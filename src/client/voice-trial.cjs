"use strict";
const React = require("react");
const { host } = require("./api.cjs");
const { cancelable } = require("./platform.cjs");
const { recordSample, playPreview, waveSample, localSample } = require("./audio-preview.cjs");
const h = React.createElement;

// One permission prompt, capture or playback at a time per settings page.
// Abort also releases a late native or transport response after unmount.
function useTrial(onBusy = () => {}) {
  const current = React.useRef(null);
  const [stage, setStage] = React.useState("");
  const [feedback, setFeedback] = React.useState(null);
  React.useEffect(() => {
    const stop = () => current.current?.abort();
    const visibility = () => { if (globalThis.document?.hidden) stop(); };
    globalThis.window?.addEventListener?.("pagehide", stop);
    globalThis.document?.addEventListener?.("visibilitychange", visibility);
    return () => {
      globalThis.window?.removeEventListener?.("pagehide", stop);
      globalThis.document?.removeEventListener?.("visibilitychange", visibility);
      const task = current.current;
      current.current = null;
      task?.abort();
    };
  }, []);
  const stop = () => current.current?.abort();
  const start = async (name, work) => {
    if (current.current) return;
    const ac = new AbortController();
    current.current = ac;
    setStage(name);
    onBusy(true);
    setFeedback(null);
    let timeout = false;
    const timer = setTimeout(() => { timeout = true; ac.abort(); }, 90000);
    try {
      const message = await cancelable(work(ac.signal), ac.signal);
      if (current.current === ac) setFeedback({ message });
    } catch (err) {
      if (current.current === ac) setFeedback({
        error: !ac.signal.aborted || timeout,
        message: timeout ? "测试超时，请检查权限和连接" : ac.signal.aborted ? "测试已停止" : err.message,
      });
    } finally {
      clearTimeout(timer);
      if (current.current === ac) {
        current.current = null;
        setStage("");
        onBusy(false);
      }
    }
  };
  return { stage, start, stop, feedback, clear: () => setFeedback(null) };
}

function feedbackNode(feedback) {
  return feedback?.message && h("p", {
    ref: el => { el?.scrollIntoView?.({ block: "nearest" }); },
    role: feedback.error ? "alert" : "status",
    className: feedback.error ? "dvp-voice-error" : "dvp-voice-note",
  }, feedback.message);
}

function useRecording(trial, preferences) {
  const [recording, setRecording] = React.useState(null);
  const [meter, setMeter] = React.useState(null);
  const finish = React.useRef(null);
  const record = () => trial.start("录音", async signal => {
    setRecording(null);
    setMeter(null);
    const clip = await recordSample(signal, (rms, seconds) => {
      if (!signal.aborted) setMeter({ rms, seconds });
    }, end => {
      finish.current = end;
      setMeter({ rms: 0, seconds: 0 });
    }, preferences);
    signal.throwIfAborted();
    setRecording(clip);
    return "已录制 " + clip.seconds.toFixed(1) + " 秒，仅保留在本页";
  });
  const replay = () => trial.start("回听", async signal => {
    const clip = await playPreview(() => localSample(recording), signal, preferences);
    return clip.muted ? "播放音量为零，请调高后重试" : "本地回听完成";
  });
  const button = (label, onClick, disabled) => h("button", { type: "button", onClick, disabled }, label);
  const controls = trial.stage
    ? h(React.Fragment, null, trial.stage === "录音" && meter
        ? h(React.Fragment, null,
          h("div", { className: "dvp-level" },
            h("meter", { min: 0, max: 1, value: Math.min(1, meter.rms * 5), "aria-label": "麦克风电平" }),
            h("span", null, meter.seconds.toFixed(1) + " / 6 秒")),
          button("结束录音", () => finish.current?.()))
        : h("span", { role: "status" }, trial.stage === "录音" ? "等待麦克风授权…" : trial.stage + "中…"),
      button("停止测试", trial.stop))
    : h(React.Fragment, null,
      button(recording ? "重新录音" : "开始录音", record),
      recording && button("回听", replay),
      recording && button("清除录音", () => { setRecording(null); trial.clear(); }));
  return { recording, controls };
}

function VoiceTrial({ role, scope, callKey, draft, payload, onBusy, saving, active, preferences }) {
  const [text, setText] = React.useState("你好，语音连接测试。现在能听清我的声音吗？");
  const trial = useTrial(onBusy);
  const { recording, controls } = useRecording(trial, preferences);
  React.useEffect(() => { trial.clear(); }, [draft]);
  const recognition = role === "asr";
  const request = (data, sample, signal) => host("voice/test" + scope, {
    key: callKey, headers: { "x-dsh-voice-settings": "1" }, signal, body: { ...data, sample },
  });
  const run = e => {
    if (!e.currentTarget.form.reportValidity()) return;
    const data = payload();
    if (recognition) return trial.start("识别", async signal => {
      const res = await request(data, waveSample(recording, data.fields.sampleRate), signal);
      const result = await res.json();
      return "识别耗时 " + result.elapsedMs + " ms · " + (result.text || "服务已响应，未识别出文字");
    });
    return trial.start("合成试听", async signal => {
      const clip = await playPreview(async outputSignal => {
        const res = await request(data, text, outputSignal);
        return {
          bytes: await res.arrayBuffer(),
          rate: Number(res.headers.get("x-sample-rate") || data.fields.sampleRate),
          elapsedMs: res.headers.get("x-elapsed-ms"),
        };
      }, signal, preferences);
      if (clip.muted) return "合成成功，播放音量为零。请在音频设备中调高音量。";
      return "试听完成" + (clip.elapsedMs ? " · 合成耗时 " + clip.elapsedMs + " ms" : "");
    });
  };
  if (active) return h("p", { className: "dvp-voice-live" }, "请先挂断再测试，以免影响通话。");
  return h("fieldset", { className: "dvp-trial", disabled: saving },
    h("legend", null, recognition ? "试录与识别" : "合成试听"),
    !recognition && h("label", null, "试听文字",
      h("textarea", { rows: 2, maxLength: 120, value: text, disabled: !!trial.stage,
        onChange: e => { setText(e.target.value); trial.clear(); } })),
    h("p", { className: "dvp-voice-sub" }, recognition
      ? "最多录制 6 秒。只有点“发送识别”才会将录音发给上面的服务。"
      : "用当前填写的设置发送试听文字，无需先保存。"),
    h("div", { className: "dvp-trial-actions" },
      (recognition || trial.stage) && controls,
      !trial.stage && h("button", { type: "button", className: "dvp-try", onClick: run,
        disabled: recognition ? !recording : !text.trim() }, recognition ? "发送识别" : "试听合成")),
    feedbackNode(trial.feedback));
}

module.exports = { VoiceTrial, useTrial, useRecording, feedbackNode };
