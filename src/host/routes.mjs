import { PhoneError } from "./error.mjs";
import { validId } from "./config.mjs";
import { mapLlmError, warnFailure } from "./dsh-adapter.mjs";
import { readLimited } from "./media.mjs";
import { adapters } from "./adapters.mjs";
import { voiceSettings } from "./voice-settings.mjs";

const root = "/api/dsh-live2dcall/";
const json = (body, status = 200) =>
  Response.json(body, { status, headers: { "cache-control": "no-store" } });
async function data(req, max = 24000) {
  if (req.headers.get("content-type")?.split(";")[0] !== "application/json")
    throw new PhoneError(415, "需要 JSON 请求");
  try {
    return JSON.parse((await readLimited(req.body, max)).toString("utf8"));
  } catch (e) {
    if (e instanceof PhoneError) throw e;
    throw new PhoneError(400, "JSON 请求无效");
  }
}
export function registerRoutes(ctx, calls, avatar) {
  const add = (path, method, handler) => {
    ctx.effect(
      () =>
        adapters.transport["dsh-auth-fetch"](ctx, {
          path: root + path,
          methods: [method],
          // The Web bridge closes an unread streaming request before its reply can flush.
          // Hangup has no payload to process. Let DSH consume its small POST body.
          requestBody: method === "GET" || path === "close" ? "buffered" : "streaming",
          async fetch(req) {
            try {
              const value = await handler(req);
              return value instanceof Response ? value : json(value);
            } catch (e) {
              if (e instanceof PhoneError)
                return json({ error: e.message }, e.status);
              if (e?.name === "AbortError")
                return json({ error: "请求已结束" }, 410);
              if (e?.name === "TimeoutError")
                return json({ error: "语音服务超时" }, 504);
              const detail = warnFailure(ctx, path, e);
              const mapped = mapLlmError(e);
              if (mapped) return json({ error: mapped }, 409);
              return json(
                {
                  error: detail
                    ? `DSH 或自有语音服务暂时不可用（${detail}）`
                    : "DSH 或自有语音服务暂时不可用",
                },
                502,
              );
            }
          },
        }),
      "dsh-live2dcall: " + path,
    );
  };
  add("avatar", "GET", () => avatar.info());
  add("avatar/file", "GET", req => {
    const q = new URL(req.url).searchParams;
    return avatar.file(q.get("id"), q.get("revision"));
  });
  const bound = (req, renew = true) => calls.get(req.headers.get("x-dsh-phone-call"), renew);
  const revalidate = (req, c) => {
    req.signal.throwIfAborted();
    if (bound(req) !== c) throw new PhoneError(410, "通话已结束，请重新拨号");
  };
  const withCallJson = handler => async req => {
    const c = bound(req, false);
    const payload = await data(req);
    if (!payload || typeof payload !== "object" || Array.isArray(payload))
      throw new PhoneError(400, "需要 JSON 对象");
    revalidate(req, c);
    return handler(c, payload, req);
  };
  add("speech/mode", "POST", withCallJson((c, { mode, revision }) =>
    calls.setSpeechMode(c, mode, revision)));
  add("camera/state", "POST", withCallJson((c, state) => {
    calls.setCameraState(c, state);
    return { ok: true };
  }));
  add("camera/frame", "POST", async (req) => {
    const c = bound(req, false);
    if (req.headers.get("content-type")?.split(";")[0].trim().toLowerCase() !== "image/jpeg")
      throw new PhoneError(415, "需要 JPEG 摄像头画面");
    const dimension = name => req.headers.has(name) ? Number(req.headers.get(name)) : null;
    const meta = {
      revision: req.headers.get("x-camera-revision") ?? String(c.cameraRevision),
      facing: req.headers.get("x-camera-facing"),
      width: dimension("x-camera-width"), height: dimension("x-camera-height"),
    };
    calls.checkCameraFrameMeta(c, meta);
    const bytes = await readLimited(req.body, 2 * 1024 * 1024);
    revalidate(req, c);
    return calls.storeCameraFrame(c, meta, bytes);
  });
  add("avatar/interact", "POST", withCallJson((c, payload) => {
    calls.recordInteraction(c, payload);
    return { ok: true };
  }));
  add("avatar/state", "POST", withCallJson((c, payload) => calls.updateAvatarState(c, payload)));
  add("preview", "GET", (req) => {
    const q = new URL(req.url).searchParams;
    return calls.preview(q.get("anchor"), q.get("mode"));
  });
  const voice = voiceSettings(calls);
  add("voice", "GET", voice.get);
  const voiceAction = (handler, limit) => async req => {
    if (req.headers.get("x-dsh-voice-settings") !== "1" ||
        ["cross-site", "same-site"].includes(req.headers.get("sec-fetch-site")))
      throw new PhoneError(403, "请在 DSH 内打开语音连接设置");
    const payload = await data(req, limit);
    req.signal.throwIfAborted();
    return handler(req, payload);
  };
  add("voice/save", "POST", voiceAction(voice.save));
  add("voice/test", "POST", voiceAction(voice.test, 1100000));
  add("open", "POST", async (req) => calls.open(await data(req), req.signal));
  add("close", "POST", (req) => {
    calls.close(bound(req));
    return { closed: true };
  });
  add("events", "GET", (req) =>
    calls.poll(
      bound(req),
      Number(new URL(req.url).searchParams.get("after")),
      req.signal,
    ),
  );
  add("tasks", "GET", (req) => calls.tasks.list(bound(req).sessionId));
  add("barge", "POST", withCallJson((c, { epoch, abortAsrId }) => {
    if (abortAsrId !== undefined) {
      if (!validId(abortAsrId)) throw new PhoneError(400, "无效的语句标识");
      calls.abortUtteranceStream(c, abortAsrId, epoch);
      return { ok: true };
    }
    calls.advance(c, epoch);
    return { ok: true };
  }));
  // A mode POST can be delayed, lost, or acknowledged after the next input.
  // Apply its idempotent revision before admission, without another round trip.
  const inputMode = req => {
    const mode = req.headers.get("x-speech-mode");
    if (mode === null) return;
    const value = req.headers.get("x-speech-revision");
    if (!value || !/^\d+$/u.test(value) || !Number.isSafeInteger(Number(value)))
      throw new PhoneError(400, "无效的播报模式版本");
    return { mode, revision: Number(value) };
  };
  add("text", "POST", withCallJson((c, { id, epoch, text }, req) => {
    if (typeof text !== "string") throw new PhoneError(400, "缺少发言");
    return calls.submit(c, id, epoch, async () => text, req.headers.get("x-camera-revision"),
      req.signal, "text", inputMode(req));
  }));
  const utterance = req => {
    const mode = req.headers.get("x-backchannel-mode");
    return {
      id: req.headers.get("x-utterance-id"),
      epoch: Number(req.headers.get("x-playback-epoch")),
      cameraRevision: req.headers.get("x-camera-revision"),
      bargeOnSpeech: req.headers.get("x-barge-on-speech") === "1",
      backchannelMode: mode === "playing" || mode === "trailing" ? mode : null,
    };
  };
  add("utterance", "POST", req => {
    const c = bound(req);
    if (req.headers.get("content-type") !== "audio/wav")
      throw new PhoneError(415, "需要 WAV 音频");
    const { id, epoch, cameraRevision, bargeOnSpeech, backchannelMode } = utterance(req);
    return calls.submitWave(c, id, epoch, limit => readLimited(req.body, limit), req.signal,
      cameraRevision, inputMode(req), { bargeOnSpeech, backchannelMode });
  });
  add("asr/chunk", "POST", async req => {
    const c = bound(req);
    const meta = { ...utterance(req), receivedAt: performance.now() };
    let pcm;
    try {
      if (req.headers.get("content-type")?.split(";")[0] !== "application/octet-stream")
        throw new PhoneError(415, "需要 PCM16 二进制分片");
      meta.isFinal = req.headers.get("x-asr-final") === "1";
      if (meta.isFinal) meta.speechChange = inputMode(req);
      pcm = req.body ? await readLimited(req.body, 512 * 1024) : Buffer.alloc(0);
    } catch (error) {
      calls.abortUtteranceStream(c, meta.id, meta.epoch);
      throw error;
    }
    calls.get(c.key, false);
    return calls.pushAsrChunk(c, { ...meta, pcm }, req.signal);
  });
  add("audio", "GET", req => calls.streamAudio(
    bound(req), new URL(req.url).searchParams.get("id"), req.signal,
  ));
}
