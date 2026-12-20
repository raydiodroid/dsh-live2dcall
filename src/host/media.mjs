import http from "node:http";
import { Readable } from "node:stream";
import { PhoneError } from "./error.mjs";

export async function readLimited(body, max) {
  if (!body) throw new PhoneError(400, "缺少请求内容");
  const reader = body.getReader();
  const parts = [];
  let size = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(parts, size);
      size += value.byteLength;
      if (size > max) {
        await reader.cancel();
        throw new PhoneError(413, "请求内容过大");
      }
      parts.push(Buffer.from(value));
    }
  } finally {
    reader.releaseLock();
  }
}

async function throughSocket(socketPath, request) {
  return new Promise((resolve, reject) => {
    const url = new URL(request.url);
    const req = http.request(
      {
        socketPath,
        path: url.pathname,
        method: request.method,
        headers: Object.fromEntries(request.headers),
        signal: request.signal,
      },
      (res) => {
        resolve(
          new Response(Readable.toWeb(res), {
            status: res.statusCode,
            headers: new Headers(
              Object.entries(res.headers).filter(
                ([, v]) => typeof v === "string",
              ),
            ),
          }),
        );
      },
    );
    req.on("error", reject);
    if (request.body)
      Readable.fromWeb(request.body)
        .on("error", (e) => req.destroy(e))
        .pipe(req);
    else req.end();
  });
}

async function send(connection, body, headers, signal, credentials) {
  if (connection.credentialRef) {
    const credential = await credentials()?.resolve(connection.credentialRef);
    if (!credential?.value)
      throw new PhoneError(503, "媒体服务的凭据引用尚未配置");
    headers.authorization = "Bearer " + credential.value;
  }
  const request = new Request(connection.url, {
    method: "POST",
    headers,
    body,
    redirect: "error",
    signal: AbortSignal.any([
      signal,
      AbortSignal.timeout(connection.timeoutMs),
    ]),
  });
  const response = await (connection.socketPath
    ? throughSocket(connection.socketPath, request)
    : fetch(request));
  if (!response.ok) {
    await response.body?.cancel();
    const status = response.status;
    const hint = status === 401 || status === 403 ? "请检查鉴权方式、密钥和服务权限"
      : status === 404 || status === 405 ? "请核对服务地址和请求路径"
      : status === 400 || status === 415 || status === 422 ? "请核对接口协议、模型和音频参数"
      : status === 429 ? "请求受限，请检查服务额度或稍后重试"
      : status >= 500 ? "请检查服务是否运行正常" : "请核对服务配置";
    throw new PhoneError(502, "语音服务返回 HTTP " + status + "，" + hint);
  }
  return response;
}

export function validateWave(c, wav) {
  if (
    wav.length < 46 ||
    wav.toString("ascii", 0, 4) !== "RIFF" ||
    wav.toString("ascii", 8, 16) !== "WAVEfmt " ||
    wav.readUInt32LE(16) !== 16 ||
    wav.readUInt16LE(20) !== 1 ||
    wav.readUInt16LE(22) !== 1 ||
    wav.readUInt32LE(24) !== c.sampleRate ||
    wav.readUInt16LE(34) !== 16 ||
    wav.toString("ascii", 36, 40) !== "data" ||
    wav.readUInt32LE(40) !== wav.length - 44 ||
    wav.length % 2
  )
    throw new PhoneError(400, "需要配置采样率的单声道 PCM16 WAV");
}
export async function transcribe(c, wav, signal, credentials) {
  validateWave(c, wav);
  const data = new FormData();
  data.append("model", c.model);
  if (c.language) data.append("language", c.language);
  if (c.prompt) data.append("prompt", c.prompt);
  data.append("file", new Blob([wav], { type: "audio/wav" }), "speech.wav");
  const response = await send(c, data, {}, signal, credentials);
  return recognized(c, response);
}
export async function transcribeWave(c, wav, signal, credentials) {
  validateWave(c, wav);
  return recognized(c, await send(c, wav, { "content-type": "audio/wav" }, signal, credentials));
}
async function recognitionResult(response) {
  const body = await readLimited(response.body, 65536);
  try { return JSON.parse(body.toString("utf8")); }
  catch { throw new PhoneError(502, "识别服务未返回 JSON，请核对协议和请求路径"); }
}

export async function streamChunk(c, { streamId, pcm, final }, signal, credentials) {
  if (!(Buffer.isBuffer(pcm) || pcm instanceof Uint8Array) || pcm.byteLength % 2)
    throw new PhoneError(400, "需要 16 位单声道 PCM 音频分片");
  const response = await send(
    c,
    pcm,
    {
      "content-type": "application/octet-stream",
      "x-stream-id": streamId,
      "x-asr-final": final ? "1" : "0",
      "x-sample-rate": String(c.sampleRate),
    },
    signal,
    credentials,
  );
  const result = await recognitionResult(response);
  if (typeof result?.text !== "string" && typeof result?.partial !== "string")
    throw new PhoneError(502, "流式识别服务没有返回有效结果");
  const text = String(result.text ?? result.partial ?? "").trim();
  const partial = String(result.partial ?? result.text ?? "").trim();
  return {
    text,
    partial,
    delta: String(result.delta || ""),
    done: Boolean(result.done ?? final),
  };
}
export async function abortStream(c, streamId, credentials) {
  if (!c?.url || !streamId) return;
  const u = new URL(c.url);
  u.pathname = u.pathname.endsWith("/chunk")
    ? u.pathname.slice(0, -6) + "/abort"
    : "/v1/audio/stream/abort";
  const response = await send(
    { ...c, url: u.href, timeoutMs: 2000 },
    new Uint8Array(0),
    { "x-stream-id": streamId },
    AbortSignal.timeout(2000),
    credentials,
  );
  await response.body?.cancel();
}
async function recognized(c, response) {
  const result = await recognitionResult(response);
  if (typeof result?.event === "string" && result.event.toLowerCase() !== "speech") return "";
  if (typeof result?.[c.textField || "text"] !== "string")
    throw new PhoneError(502, "识别服务没有返回文字，请核对高级参数中的文字字段");
  return result[c.textField || "text"].trim();
}
async function requestSpeech(c, text, format, streaming, signal, credentials) {
  const response = await send(
    c,
    JSON.stringify({
      model: c.model,
      voice: c.voice,
      input: text,
      response_format: format,
      stream: streaming,
    }),
    { "content-type": "application/json" },
    signal,
    credentials,
  );
  return response;
}
// Some servers return a complete audio file even for a raw PCM request and
// label it application/octet-stream. Never play header or compressed bytes
// as samples. Inspect one prefix only, including when split across packets.
function rawPcm(body) {
  let prefix = Buffer.alloc(0);
  return body.pipeThrough(new TransformStream({
    transform(chunk, controller) {
      if (!chunk.byteLength) return;
      if (prefix === null) return controller.enqueue(chunk);
      const head = Buffer.from(chunk.buffer, chunk.byteOffset, Math.min(12 - prefix.length, chunk.byteLength));
      const bytes = prefix.length ? Buffer.concat([prefix, head]) : head;
      const tag = bytes.toString("latin1");
      // A single PCM sample can be the only data available until a later
      // pull. Wait for more bytes only if a header is still possible.
      if (bytes.length < 12 && ["RIFF", "OggS", "fLaC", "ID3", "\x00\x00"].some(
        start => tag.startsWith(start) || start.startsWith(tag))) {
        prefix = Buffer.from(bytes);
        return;
      }
      if (tag.startsWith("RIFF") && tag.endsWith("WAVE"))
        throw new PhoneError(502, "合成服务返回了 WAV 文件，请选择 WAV 文件协议");
      if (/^(?:OggS\x00|fLaC|ID3[\x02-\x04]|\x00\x00..ftyp)/su.test(tag))
        throw new PhoneError(502, "合成服务返回了编码音频，请检查 PCM16 输出格式");
      if (prefix.length) controller.enqueue(prefix);
      prefix = null;
      controller.enqueue(chunk);
    },
    flush(controller) {
      if (prefix?.length) controller.enqueue(prefix);
    },
  }));
}
export async function synthesize(c, text, signal, credentials) {
  const response = await requestSpeech(c, text, "pcm", true, signal, credentials);
  const mime = (response.headers.get("content-type") || "")
    .split(";")[0]
    .trim()
    .toLowerCase();
  if (
    !["audio/pcm", "audio/l16", "application/octet-stream", ""].includes(mime) ||
    !response.body
  ) {
    await response.body?.cancel();
    throw new PhoneError(502, "TTS 返回的内容与 PCM16 配置不符");
  }
  return pcmResponse(rawPcm(response.body), c.sampleRate);
}
export async function synthesizeWave(c, text, signal, credentials) {
  const response = await requestSpeech(c, text, "wav", false, signal, credentials);
  const mime = (response.headers.get("content-type") || "").split(";")[0].trim().toLowerCase();
  if (!["audio/wav","audio/x-wav","audio/wave", "application/octet-stream"].includes(mime)) {
    await response.body?.cancel(); throw new PhoneError(502,"TTS 返回的内容与 WAV 配置不符");
  }
  const wav = await readLimited(response.body, 4 * 1024 * 1024);
  try { validateWave(c, wav); } catch { throw new PhoneError(502,"TTS 返回的 WAV 与配置的 PCM16 采样率不符"); }
  return pcmResponse(wav.subarray(44), c.sampleRate);
}
function pcmResponse(body, sampleRate) {
  return new Response(body, {
    headers: {
      "content-type": "audio/pcm",
      "x-sample-rate": String(sampleRate),
      "cache-control": "no-store",
    },
  });
}
