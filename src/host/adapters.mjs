import { transcribe, transcribeWave, streamChunk, abortStream, synthesize, synthesizeWave } from "./media.mjs";

const multipart = { supportsModel: true, transcribe };
const streaming = { supportsModel: false, stream: true, chunk: streamChunk, abort: abortStream };
const pcm = { supportsModel: true, synthesize };
const nativeSession = (ctx) => ctx.sessionController;
// The shared Fetch channel is the only native carrier certified for this alpha.
// New protocols register here; calls refer to a resolved connection by role.
export const adapters = {
  asr: {
    "openai-multipart-asr": multipart,
    "multipart-asr": multipart,
    "wav-body-asr": { supportsModel: false, transcribe: transcribeWave },
    "paraformer-stream": streaming,
    "stream-asr": streaming,
  },
  tts: {
    "http-pcm-tts": pcm,
    "stream-pcm": pcm,
    "http-wav-tts": { supportsModel: true, synthesize: synthesizeWave },
  },
  dialogue: { "dsh-session": nativeSession, "native-session": nativeSession },
  transport: { "dsh-auth-fetch": (ctx, route) => ctx.connection.fetch.register(route) },
};
