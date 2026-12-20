import * as llmSdk from "@deepseek-ai/dsh-llm";
import Schema from "@deepseek-ai/schemastery";
import { defineDomain, domainTable } from "@deepseek-ai/dsh-storage-domain";
import { z } from "zod";
import { Calls } from "./calls.mjs";
import { conversationGuidance } from "./reply-coordinator.mjs";
import { phoneReply } from "./interaction-output.mjs";
import { TaskLedger } from "./tasks.mjs";
import { registerRoutes } from "./routes.mjs";
import { avatarService } from "./avatar.mjs";
import { localSettings } from "./local-settings.mjs";
import { createCameraLookTool, createLive2DTool } from "./live2d-tool.mjs";

export const name = "dsh-live2dcall";
export const inject = [
  "connection",
  "storageDomain",
  "workspaceRegistry",
  "sessionController",
  "agentDefaultModel",
  "llm",
  "systemPrompt",
];
export const Config = Schema.object({
  avatar: Schema.dict(Schema.any()).default({}).volatile().description("Mochi2D 本地模型、嘴型映射、手势与自然动作参数"),
  defaults: Schema.dict(Schema.string())
    .default({})
    .volatile()
    .description("默认使用的识别、合成、对话与传输连接名称。设置地址和试音请打开右侧栏 Live2DCall → 语音连接 → 语音服务。"),
  // The generic DSH form projects volatile dictionaries verbatim. Keep raw
  // upstream definitions and the allowlist strictly on the Host.
  connections: Schema.dict(Schema.any())
    .default({})
    .description(
      "Host 命名连接。媒体填 baseUrl 或 socketPath；模型使用宿主 providerId。",
    ),
  endpoints: Schema.dict(Schema.any()).default({}).description("自有地址引用，可配置 baseUrl 或 socketPath 与 credentialRef"),
  workspaces: Schema.dict(Schema.dict(Schema.string()))
    .default({})
    .volatile()
    .description("按 workspaceId 覆盖默认连接名称"),
  allowedHosts: Schema.array(Schema.string())
    .default([])
    .description("额外允许的自有媒体服务域名"),
  audio: Schema.dict(Schema.number())
    .default({})
    .volatile()
    .description(
      "自由麦默认参数包括 threshold、bargeInThreshold、confirmMs、bargeInConfirmMs、preRollMs、chunkMs、silenceMs、maxUtteranceMs。设备与试音请打开 Live2DCall → 语音连接 → 音频设备。",
    ),
  speech: Schema.dict(Schema.any())
    .default({})
    .volatile()
    .description("播报模式 mode 可选 brief 或 full。精简模式每轮最多两句，maxChars 默认为 80，可设为 60 到 1200；heartbeatMs 控制长工具调用的静默心跳间隔（默认 12000，设 0 关闭）。"),
  asr: Schema.dict(Schema.any())
    .default({})
    .volatile()
    .description("可选识别增强配置：prompt（Whisper 热词提示）、hotwords（热词列表）、glossary（术语纠错词典）及 workspaces.<id> 项目覆盖。"),
});
const tasksSchema = z.object({
  parent: z.string(),
  child: z.string(),
  status: z.string(),
  at: z.number(),
  delivered: z.boolean(),
  hasOutput: z.boolean(),
  deliverySeq: z.number().optional(),
});
const voiceEdit = z.object({
  source: z.string(), baseUrl: z.string().optional(), path: z.string().optional(),
  model: z.string().optional(), voice: z.string().optional(),
  choice: z.string().optional(), keyId: z.string().optional(), adapter: z.string().optional(),
  sampleRate: z.number().optional(), timeoutMs: z.number().optional(),
  language: z.string().optional(), textField: z.string().optional(),
}).strict().optional();
const domainSpec = defineDomain({
  name: "dsh_live2dcall",
  version: 1,
  tables: {
    recent: domainTable(z.string()), tasks: domainTable(tasksSchema),
    voice: domainTable(z.object({ asr: voiceEdit, tts: voiceEdit }).strict()),
  },
});

export async function apply(ctx, config = {}) {
  config = await localSettings(config);
  const domain = await ctx.storageDomain.open(domainSpec);
  const ledger = new TaskLedger(domain.table("tasks"));
  const calls = new Calls(ctx, config, domain.table("recent"), ledger, domain.table("voice"));
  ctx.effect(
    () => async () => {
      calls.dispose();
      try {
        await calls.voiceWrite?.catch(() => {});
        await calls.recentTail;
        await ledger.tail;
      } finally {
        await domain.close();
      }
    },
    "dsh-live2dcall: close",
  );
  const record = (promise) =>
    promise?.catch(() =>
      ctx.logger.warn("dsh-live2dcall: task receipt storage unavailable"),
    );
  ctx.on("subagent/start", (info) => record(ledger.started(info, calls.turns.get(info.parentSessionId))));
  ctx.on("subagent/end", (info) => record(ledger.end(info)));
  ctx.on("session/event", (session, event) => {
    calls.turns.observe(session.id, event);
    if (event.type === "user/message")
      record(ledger.delivered(session.id, event.data.source, event.seq));
  });
  ctx.on("agent/inbox/discarded", ({ agent, message }) => calls.discardInput(agent.id, message.source));
  ctx.on("agent/pre-step", async ({ agent, signal, messages }, next) => {
    let decision;
    try {
      decision = await next();
      if (signal.aborted) return decision;
      return calls.withInputContext(agent.id, decision, llmSdk.createUserMessage);
    } finally {
      // A rejected claim never produces user/message or inbox/discarded.
      const entered = !signal.aborted && decision?.kind === "enter" ? decision.messages : [];
      for (const { source } of messages ?? []) {
        if (source?.kind === "user" && !entered.some(m => m.source?.rpcId === source.rpcId))
          calls.discardInput(agent.id, source);
      }
    }
  }, { prepend: true });
  ctx.on("agent/assistant-stream", ({ agent, frame }) =>
    calls.assistantFrame(agent.session?.id ?? agent.id, frame), { global: true });
  ctx.on("llm/stream", (options, next) => {
    const stream = next();
    // Newer hosts mark the exact loop request. Avoid auxiliary model calls.
    if (llmSdk.isAgentLoopRequest && !llmSdk.isAgentLoopRequest(options)) return stream;
    return phoneReply(calls.turns, options, stream, calls.voiceChannel(options.sessionId));
  });
  const avatar = avatarService(config.avatar);
  ctx.effect(
    () =>
      ctx.systemPrompt.section({
        name: "dsh-live2dcall",
        order: 500,
        text: ({ agent }) => conversationGuidance(calls.activeForSession(agent?.id)?.speechMode),
      }),
    "dsh-live2dcall: conversation guidance",
  );
  const registerTools = (scope) => {
    if (!scope.tools?.register) return;
    scope.effect(
      () => scope.tools.register(createLive2DTool(calls, avatar)),
      "dsh-live2dcall: live2d_perform",
    );
    scope.effect(
      () => scope.tools.register(createCameraLookTool(calls)),
      "dsh-live2dcall: live2d_camera_look",
    );
  };
  if (ctx.inject) ctx.inject(["tools"], registerTools);
  else registerTools(ctx);
  registerRoutes(ctx, calls, avatar);
}
