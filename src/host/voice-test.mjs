import { randomUUID } from "node:crypto";
import { warnFailure } from "./dsh-adapter.mjs";
import { adapters } from "./adapters.mjs";
import { PhoneError } from "./error.mjs";
import { readLimited, validateWave } from "./media.mjs";
import { openTunnels } from "./tunnels.mjs";
import { hasSpeech } from "./speech.mjs";

// Tests have no session, call, event log or persistent input. Use the real
// adapters, including the stream protocol, with explicit user-provided samples.
async function recognition(calls, c, sample, signal, credentials) {
  if (typeof sample !== "string" || !/^[A-Za-z0-9+/]+={0,2}$/.test(sample))
    throw new PhoneError(422, "请先录制一段语音");
  const wav = Buffer.from(sample, "base64");
  if (wav.length > c.sampleRate * 2 * 8 + 44) throw new PhoneError(413, "录音测试最多 8 秒");
  validateWave(c, wav);
  const adapter = adapters.asr[c.adapter];
  if (!adapter.stream) return adapter.transcribe(c, wav, signal, credentials);
  const pcm = wav.subarray(44);
  const streamId = randomUUID();
  const size = Math.ceil(c.sampleRate * 0.32) * 2;
  try {
    let result;
    for (let index = 0; index < pcm.length; index += size) {
      signal.throwIfAborted();
      result = await adapter.chunk(c, {
        streamId, pcm: pcm.subarray(index, index + size), final: index + size >= pcm.length,
      }, signal, credentials);
    }
    return result?.text || "";
  } catch (error) {
    // Start the bounded cleanup before closing a possible SSH tunnel.
    try { await adapter.abort(c, streamId, credentials); }
    catch (e) { warnFailure(calls.ctx, "asr.cleanup", e); }
    throw error;
  }
}

export async function testVoice(calls, requestSignal, connection, { role, sample, secret }) {
  if (role === "tts" && (!hasSpeech(sample) || sample.length > 120))
    throw new PhoneError(422, "请输入 1 至 120 个字的试听内容，至少包含一个文字或数字");
  const controller = new AbortController();
  const signal = AbortSignal.any([requestSignal, calls.shutdown.signal, controller.signal,
    AbortSignal.timeout(Math.min(connection.timeoutMs + 7000, 45000))]);
  const credentials = secret === undefined ? calls.credentials :
    () => ({ resolve: () => ({ value: secret }) });
  const start = performance.now();
  const elapsed = () => Math.round(performance.now() - start);
  try {
    signal.throwIfAborted();
    const [c] = await openTunnels([connection], signal);
    if (role === "asr") {
      const text = await recognition(calls, c, sample, signal, credentials);
      return { text, elapsedMs: elapsed() };
    }
    const audio = await adapters.tts[c.adapter].synthesize(c, sample.trim(), signal, credentials);
    const pcm = await readLimited(audio.body, 4 * 1024 * 1024);
    if (!pcm.length || pcm.length % 2) throw new PhoneError(502, "合成服务没有返回完整的 PCM16 音频");
    if (!pcm.some(byte => byte !== 0))
      throw new PhoneError(502, "合成服务只返回了静音，请检查模型、声线和试听文字");
    return new Response(pcm, { headers: {
      "content-type": "audio/pcm", "cache-control": "no-store",
      "x-sample-rate": String(c.sampleRate), "x-elapsed-ms": String(elapsed()),
    } });
  } finally { controller.abort(); }
}
