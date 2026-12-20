import test from "node:test";
import assert from "node:assert/strict";
import { transcribe, streamChunk, synthesize } from "../src/host/media.mjs";
import audio from "../src/client/audio.cjs";

test("raw synthesis rejects mislabeled files before the first sample and preserves split PCM bytes", async t => {
  const connection = { url: "http://localhost/voice", sampleRate: 24000, timeoutMs: 1000 };
  let chunks;
  t.mock.method(globalThis, "fetch", async () => new Response(new ReadableStream({
    start(controller) {
      for (const part of chunks) controller.enqueue(part);
      controller.close();
    },
  }), { headers: { "content-type": "application/octet-stream" } }));
  const render = () => synthesize(connection, "好", new AbortController().signal);
  for (const header of ["RIFF....WAVEfmt ", "OggS\x00", "fLaC", "ID3\x03", "\x00\x00\x00\x18ftypM4A "]) {
    const file = Buffer.from(header.padEnd(20, "."), "latin1");
    for (let i = 0; i < 13; i++) {
      chunks = [file.subarray(0, i), file.subarray(i)];
      const reader = (await render()).body.getReader();
      await assert.rejects(reader.read(), error => error.status === 502, header);
    }
  }
  for (const raw of [Buffer.from("RIFF notwave  "), Buffer.alloc(2, 2), Buffer.alloc(32, 3)]) {
    chunks = [...raw].map(byte => Uint8Array.of(byte));
    assert.deepEqual(Buffer.from(await (await render()).arrayBuffer()), raw);
  }
});

test("private adapters use the configured request shape and PCM without any network", async (t) => {
  const wav = Buffer.from(
    audio.pcmWave([new Float32Array(800).fill(0.1)], 16000, 16000),
  );
  const signal = new AbortController().signal,
    credentials = () => undefined;
  t.mock.method(globalThis, "fetch", async (req) => {
    if (req.url.endsWith("/recognize")) {
      const form = await req.formData();
      assert.equal(form.get("model"), "private-asr");
      assert.equal(form.get("file").size, wav.length);
      return Response.json({ text: "  测试  " });
    }
    const body = await req.json();
    assert.deepEqual(body, {
      model: "voice-model",
      voice: "test-voice",
      input: "回答",
      response_format: "pcm",
      stream: true,
    });
    return new Response(new Uint8Array([1, 2, 3, 4]), {
      headers: { "content-type": "audio/pcm" },
    });
  });
  assert.equal(
    await transcribe(
      {
        url: "http://localhost/recognize",
        model: "private-asr",
        sampleRate: 16000,
        timeoutMs: 1000,
      },
      wav,
      signal,
      credentials,
    ),
    "测试",
  );
  const speech = await synthesize(
    {
      url: "http://localhost/speak",
      voice: "test-voice",
      model: "voice-model",
      sampleRate: 24000,
      timeoutMs: 1000,
    },
    "回答",
    signal,
    credentials,
  );
  assert.equal(speech.headers.get("x-sample-rate"), "24000");
  assert.equal((await speech.arrayBuffer()).byteLength, 4);
  await assert.rejects(
    transcribe(
      { sampleRate: 16000 },
      Buffer.from("invalid"),
      signal,
      credentials,
    ),
    (e) => e.status === 400,
  );
});

test("streamChunk sends raw PCM16 chunks and validates framing", async (t) => {
  const signal = new AbortController().signal,
    credentials = () => undefined;
  const pcm = Buffer.alloc(640, 1);
  t.mock.method(globalThis, "fetch", async (req) => {
    assert.equal(req.headers.get("content-type"), "application/octet-stream");
    assert.equal(req.headers.get("x-stream-id"), "s-1");
    assert.equal(req.headers.get("x-sample-rate"), "16000");
    const isFinal = req.headers.get("x-asr-final") === "1";
    const body = Buffer.from(await req.arrayBuffer());
    assert.equal(body.length, 640);
    return Response.json(
      isFinal
        ? { text: "你好，世界。", partial: "你好，世界。", delta: "世界。", done: true }
        : { text: "你好", partial: "你好", delta: "你好", done: false },
    );
  });
  const part = await streamChunk(
    { url: "http://localhost/v1/audio/stream/chunk", sampleRate: 16000, timeoutMs: 1000 },
    { streamId: "s-1", pcm, final: false },
    signal,
    credentials,
  );
  assert.deepEqual(part, { text: "你好", partial: "你好", delta: "你好", done: false });
  const done = await streamChunk(
    { url: "http://localhost/v1/audio/stream/chunk", sampleRate: 16000, timeoutMs: 1000 },
    { streamId: "s-1", pcm, final: true },
    signal,
    credentials,
  );
  assert.deepEqual(done, { text: "你好，世界。", partial: "你好，世界。", delta: "世界。", done: true });
  await assert.rejects(
    streamChunk(
      { url: "http://localhost/v1/audio/stream/chunk", sampleRate: 16000, timeoutMs: 1000 },
      { streamId: "s-1", pcm: new Uint8Array(3), final: false },
      signal,
      credentials,
    ),
    (e) => e.status === 400,
  );
});
