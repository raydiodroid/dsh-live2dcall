// These installed Host contributors append non-user context using user/message records.
const hostContextKinds = new Set([
  "runtime-context",
  "skill-catalog",
  "time-context",
  "agent-instructions",
  "tmux-context",
  "repeat-tool-reminder",
  "goal",
  "compact-checkpoint",
  "tool-jobs",
  "model-selection",
  "working-directory",
  "user-approval",
  "ptc-mode",
]);

export const isHostContext = (source) => {
  const kind = source?.kind;
  if (typeof kind !== "string" || !kind) return true;
  if (kind === "user" || kind === "subagent-settled") return false;
  if (hostContextKinds.has(kind) || kind.startsWith("plugin:")) return true;
  return typeof source.form === "string" && source.form.length > 0;
};

export const isInteractionNotice = source =>
  source?.kind === "plugin:dsh-live2dcall" && (!source.form || source.form === "notice");

export const isDecisionEvent = event => event.type === "approval/asked" ||
  (event.type === "tool/call" && event.data?.name === "ask_user_question");
export const isDelegatedSession = header => header?.origin === "subagent" || header?.delegationDepth > 0;
export const isAttachmentInvalid = error => error?.code === "session/attachment-invalid";
export const committedMessage = outcome =>
  outcome?.kind === "committed" && outcome.eventType === "assistant/message";

const llmErrorMessages = {
  NO_ADAPTER: "DSH 中未找到配置的对话模型提供方，请检查 cordis.patch.yml 或模型设置",
  UNKNOWN_MODEL: "所选模型在当前 DSH 提供方下不存在，请检查电话连接中的 model 配置",
  MISSING_CREDENTIAL: "当前对话模型缺少或配置了无效的 API 凭据，请在 DSH 模型设置或凭据文件中配置",
  INVALID_CREDENTIAL: "当前对话模型缺少或配置了无效的 API 凭据，请在 DSH 模型设置或凭据文件中配置",
  UNSUPPORTED_REASONING_EFFORT: "当前模型不支持所配置的思考档位（reasoningEffort）",
  INVALID_CONFIG: "DSH 模型路由或能力配置无效，请检查模型配置",
  INVALID_MODEL_INFO: "DSH 模型路由或能力配置无效，请检查模型配置",
  INVALID_MODEL_CONTEXT: "DSH 模型路由或能力配置无效，请检查模型配置",
  INVALID_MODEL_MAX_TOKENS: "DSH 模型路由或能力配置无效，请检查模型配置",
  INVALID_MODEL_REASONING: "DSH 模型路由或能力配置无效，请检查模型配置",
};

export function mapLlmError(error) {
  const code = error?.code;
  return typeof code === "string" && Object.hasOwn(llmErrorMessages, code) ? llmErrorMessages[code] : null;
}

const networkCodes = new Set(["ECONNREFUSED", "ECONNRESET", "ETIMEDOUT", "ENOTFOUND",
  "EHOSTUNREACH", "ENETUNREACH", "EAI_AGAIN", "EPIPE", "UND_ERR_CONNECT_TIMEOUT"]);

// Messages, stacks, arbitrary error codes and request data may contain private
// text or addresses. Only fixed categories may leave this boundary.
export function warnFailure(ctx, operation, error) {
  const networkCode = [error?.cause?.code, error?.code].find(code => networkCodes.has(code));
  const category = mapLlmError(error) ? error.code : networkCode ??
    (["AbortError", "TimeoutError", "TypeError"].includes(error?.name) ? error.name : "Error");
  try {
    ctx.logger?.warn?.("dsh-live2dcall: %s failed (%s)", operation, category);
  } catch {
    // A diagnostic sink cannot interrupt call cleanup or text fallback.
  }
  return networkCode;
}

export async function saveCameraImage(ctx, bytes) {
  try {
    const service = ctx.get?.("attachments");
    if (typeof service?.saveImage !== "function")
      return { ok: false, reason: "attachments_unavailable", note: "宿主未提供图片附件服务。" };
    const attachment = await service.saveImage({ mediaType: "image/jpeg", data: bytes });
    if (attachment) {
      // DSH's stored-image admission checks the original upload size.
      const encodedBytes = typeof service.admitPromptContent === "function" ? bytes.byteLength : undefined;
      return { ok: true, attachment, encodedBytes };
    }
    warnFailure(ctx, "attachments.saveImage");
  } catch (error) {
    warnFailure(ctx, "attachments.saveImage", error);
  }
  return { ok: false, reason: "save_failed", note: "宿主保存画面失败，请稍后再试。" };
}
