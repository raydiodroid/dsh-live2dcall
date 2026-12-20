import {
  PROCEDURAL_ACTIONS, CAMERA_PRESETS, GAZE_MODES, VIGOR_PRESETS, normalizeGestures,
} from "./avatar-contract.mjs";

const actionNames = PROCEDURAL_ACTIONS.map(a => a.id).join("/");
const EXP_MODES = new Set(["pulse", "set", "clear"]);
const OUTFIT_MODES = new Set(["on", "off", "toggle", "reset"]);

export function createCameraLookTool(calls) {
  return {
    name: "live2d_camera_look",
    description: "View a recent still image from the phone or computer camera enabled by the user in this Live2DCall session. The frame includes its facing and age in milliseconds.",
    parameters: { type: "object", properties: {}, additionalProperties: false },
    output: {
      schema: { type: "object" },
      render(_args, { attachment, ...status }) {
        const content = [{ type: "text", text: JSON.stringify(status) }];
        if (attachment) content.push({ type: "image", attachment });
        return content;
      },
    },
    async execute(_args, exec) {
      exec?.signal?.throwIfAborted();
      const result = await calls.cameraImage(exec?.agent?.id);
      exec?.signal?.throwIfAborted();
      if (!result.ok) return result;
      const { facing, ageMs, attachment } = result;
      return { ok: true, facing, ageMs, attachment };
    },
  };
}

function normalizeKey(value) {
  return typeof value === "string" ? value.trim().toLowerCase() : "";
}

function matchItem(list, query) {
  const q = normalizeKey(query);
  if (!q) return null;
  return (
    list.find((item) => normalizeKey(item.id) === q) ||
    list.find((item) => normalizeKey(item.label) === q) ||
    null
  );
}

function matchItems(available, field, names, ignored) {
  const matches = new Set();
  for (const value of names) {
    const item = matchItem(available[field], value);
    if (item) matches.add(item.id);
    else ignored.push({ field, value });
  }
  return [...matches];
}

function describeAvailable(info) {
  const exps = Array.isArray(info.expressions) ? info.expressions : [];
  const describe = ({ id, label, group, excludes }) => ({
    id, label, ...(group && { group }), ...(excludes?.length && { excludes }),
  });
  return {
    expressions: exps.filter(e => e.category === "expression").map(describe),
    outfits: exps.filter(e => e.category === "outfit").map(describe),
    gestures: normalizeGestures(info).map(g => ({ ...describe(g), kind: g.kind })),
    proceduralActions: PROCEDURAL_ACTIONS,
    cameraPresets: [...CAMERA_PRESETS],
    gazeModes: [...GAZE_MODES],
    vigorPresets: [...VIGOR_PRESETS],
  };
}

export function createLive2DTool(calls, avatar) {
  return {
    name: "live2d_perform",
    description:
      "Inspect or drive the Live2D avatar shown in Live2DCall (expressions, outfits/accessories, model gestures & universal procedural actions " + actionNames + ", camera framing, gaze mode, vigor). Call action='status' first if unsure what expressions/outfits/gestures the loaded model supports. For expressions, default expression_mode='pulse' auto-fades after duration_sec (default 5s) so expressions do not stay stuck. Use naturally to match emotion or user requests rather than on every turn; visual commands only dispatch while a Live2DCall session is active.",
    parameters: {
      type: "object",
      additionalProperties: false,
      properties: {
        action: {
          type: "string",
          enum: ["status", "perform"],
          description:
            "'status': inspect loaded avatar capabilities, current active state, and recent user tap/pat interaction; 'perform' (default): send live visual actions to the active Live2DCall avatar.",
        },
        expressions: {
          type: "array",
          items: { type: "string" },
          description:
            "Expression IDs or labels to activate/clear (e.g. blush/happy/sweat names from status.available.expressions).",
        },
        expression_mode: {
          type: "string",
          enum: ["pulse", "set", "clear"],
          description:
            "'pulse' (default): show expressions temporarily for duration_sec then fade out; 'set': keep expressions on until changed; 'clear': turn off listed expressions (or all expressions if omitted).",
        },
        duration_sec: {
          type: "number",
          minimum: 1.5,
          maximum: 30,
          description: "Auto-fade duration in seconds for expression_mode='pulse' (default 5).",
        },
        outfits: {
          type: "array",
          items: { type: "string" },
          description:
            "Outfit/accessory/body-type IDs or labels from status.available.outfits.",
        },
        outfit_mode: {
          type: "string",
          enum: ["on", "off", "toggle", "reset"],
          description:
            "'on' (default): enable listed outfits (mutually exclusive groups switch automatically); 'off': disable listed outfits; 'toggle': flip listed outfits; 'reset': clear all outfits to default.",
        },
        gesture: {
          type: "string",
          description:
            "Trigger a temporary gesture/clip from status.available.gestures or a procedural action listed in status.available.proceduralActions. Items in one group are exclusive. Manual selections take priority over temporary commands.",
        },
        camera: {
          type: "string",
          enum: [...CAMERA_PRESETS],
          description: "Camera framing preset.",
        },
        gaze: {
          type: "string",
          enum: [...GAZE_MODES],
          description:
            "Eye gaze mode: 'follow' (track pointer), 'camera' (steady eye contact with user), 'free' (autonomous natural gaze).",
        },
        vigor: {
          type: "string",
          enum: [...VIGOR_PRESETS],
          description: "Animation expressiveness level.",
        },
      },
    },
    output: {
      schema: { type: "object" },
      render(_args, result) {
        return [{ type: "text", text: JSON.stringify(result) }];
      },
    },
    async execute(args = {}, exec = {}) {
      exec?.signal?.throwIfAborted?.();
      const action = args?.action === "status" ? "status" : "perform";
      const agentId = exec?.agent?.id;
      const targetCall = calls.activeForSession(agentId);
      const info = await avatar.info();
      exec?.signal?.throwIfAborted?.();
      const activeCall = targetCall && calls.activeForSession(agentId) === targetCall
        ? targetCall : null;

      if (!info?.enabled) {
        return {
          ok: action === "status",
          enabled: false,
          activeCall: Boolean(activeCall),
          note: "Live2D 形象未启用或尚未配置本地模型。",
        };
      }

      const available = describeAvailable(info);

      if (action === "status") {
        const recent =
          activeCall?.lastInteraction &&
          Date.now() - activeCall.lastInteraction.at <= 60_000
            ? {
                kind: activeCall.lastInteraction.kind,
                agoSec: Math.max(
                  0,
                  Math.round((Date.now() - activeCall.lastInteraction.at) / 1000),
                ),
              }
            : null;
        return {
          ok: true,
          enabled: true,
          activeCall: Boolean(activeCall),
          available,
          current: activeCall?.avatarState || null,
          recentInteraction: recent,
        };
      }

      if (!activeCall) {
        return {
          ok: false,
          enabled: true,
          activeCall: false,
          note: "当前会话未在 Live2DCall 通话中，无法实时驱动形象；如需查询可用能力请使用 action='status'。",
        };
      }

      const command = {};
      const applied = {};
      const ignored = [];

      const expMode = EXP_MODES.has(args.expression_mode)
        ? args.expression_mode
        : "pulse";
      const rawExps = Array.isArray(args.expressions) ? args.expressions : [];
      if (expMode === "clear" && rawExps.length === 0) {
        command.expressions = { mode: "clear", ids: [] };
        applied.expressions = { mode: "clear", ids: [] };
      } else if (rawExps.length > 0) {
        const matched = matchItems(available, "expressions", rawExps, ignored);
        if (matched.length > 0) {
          const rawDur = Number(args.duration_sec);
          const durationSec = Number.isFinite(rawDur)
            ? Math.min(30, Math.max(1.5, rawDur))
            : 5;
          command.expressions = {
            mode: expMode,
            ids: matched,
            ...(expMode === "pulse" ? { durationSec } : {}),
          };
          applied.expressions = command.expressions;
        }
      }

      const outfitMode = OUTFIT_MODES.has(args.outfit_mode)
        ? args.outfit_mode
        : "on";
      const rawOutfits = Array.isArray(args.outfits) ? args.outfits : [];
      if (outfitMode === "reset") {
        command.outfits = { mode: "reset", ids: [] };
        applied.outfits = command.outfits;
      } else if (rawOutfits.length > 0) {
        const matched = matchItems(available, "outfits", rawOutfits, ignored);
        if (matched.length > 0) {
          command.outfits = { mode: outfitMode, ids: matched };
          applied.outfits = command.outfits;
        }
      }

      if (typeof args.gesture === "string" && args.gesture.trim()) {
        const proc = matchItem(PROCEDURAL_ACTIONS, args.gesture);
        if (proc) {
          command.action = proc.id;
          applied.action = proc.id;
        } else {
          const modelGesture = matchItem(available.gestures, args.gesture);
          if (modelGesture) {
            command.gesture = modelGesture.id;
            applied.gesture = modelGesture.id;
          } else {
            ignored.push({ field: "gesture", value: args.gesture });
          }
        }
      }

      if (args.camera !== undefined) {
        if (CAMERA_PRESETS.includes(args.camera)) {
          command.camera = args.camera;
          applied.camera = args.camera;
        } else {
          ignored.push({ field: "camera", value: args.camera });
        }
      }

      if (args.gaze !== undefined) {
        if (GAZE_MODES.includes(args.gaze)) {
          command.gaze = args.gaze;
          applied.gaze = args.gaze;
        } else {
          ignored.push({ field: "gaze", value: args.gaze });
        }
      }

      if (args.vigor !== undefined) {
        if (VIGOR_PRESETS.includes(args.vigor)) {
          command.vigor = args.vigor;
          applied.vigor = args.vigor;
        } else {
          ignored.push({ field: "vigor", value: args.vigor });
        }
      }

      if (Object.keys(command).length === 0) {
        return {
          ok: false,
          applied,
          ignored,
          available,
          note: "未匹配到有效的形象指令，请参考 available 中的可用名称。",
        };
      }

      calls.emitAvatarCommand(activeCall, command);
      return {
        ok: true,
        applied,
        ...(ignored.length ? { ignored, available } : {}),
      };
    },
  };
}
