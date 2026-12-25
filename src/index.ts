import type { Api, Model } from "@earendil-works/pi-ai";
import type {
  ExtensionAPI,
  ExtensionCommandContext,
  ExtensionContext,
} from "@earendil-works/pi-coding-agent";
import {
  createNamer,
  type MaybeNameSession,
  type NamingFailureReason,
  type NamingOutcome,
} from "./naming-run.ts";
import { resolveTopicModel } from "./topic-model.ts";
import { readTopicModelConfig, writeTopicModelConfig } from "./topic-model-config.ts";
import { ModelPicker, modelLabel } from "./ui/model-picker.ts";

const VERSION = "0.7.0";
const MODEL_COMMAND = "xpi-session-naming-model";
const MODELS_SUBCOMMAND = "models";
const RENAME_COMMAND = "xpi-session-rename";
export default function xpiSessionNaming(pi: ExtensionAPI): void {
  const maybeNameSession = createNamer();
  // `agent_settled` fires every turn, so an unrecoverable failure would repeat
  // its warning forever; each cause is reported once, keyed with its detail.
  const reportedFailures = new Set<string>();

  pi.registerCommand("xpi-session-naming", {
    description: "Show xpi-session-naming status; `models` picks the naming model",
    getArgumentCompletions: (prefix) =>
      MODELS_SUBCOMMAND.startsWith(prefix.trim())
        ? [
            {
              description: "Choose the model that names sessions",
              label: MODELS_SUBCOMMAND,
              value: MODELS_SUBCOMMAND,
            },
          ]
        : null,
    handler: async (args, ctx) => {
      const subcommand = args.trim();
      if (subcommand === MODELS_SUBCOMMAND) {
        await pickNamingModel(ctx);
        return;
      }
      if (subcommand !== "") {
        ctx.ui.notify(
          `未知子命令 "${subcommand}"，可用: ${MODELS_SUBCOMMAND}`,
          "warning",
        );
        return;
      }
      ctx.ui.notify(`xpi-session-naming ${VERSION} loaded`);
    },
  });

  pi.registerCommand(MODEL_COMMAND, {
    description: "Choose the model that names sessions",
    handler: async (_args, ctx) => pickNamingModel(ctx),
  });

  pi.registerCommand(RENAME_COMMAND, {
    description:
      "Rename this session; `<name>` sets it directly, otherwise summarize the last 3 messages",
    handler: async (args, ctx) => renameSession(pi, maybeNameSession, args, ctx),
  });

  // `agent_settled` is the boundary where Pi will not continue on its own, so
  // every completed user turn is already on the branch. Turn counts come from
  // the branch, never from event payloads.
  pi.on("agent_settled", async (_event, ctx) => {
    try {
      // Re-read per turn: a `/xpi-session-naming-model` pick then applies to the
      // next turn without a `/reload`.
      const { preference } = await readTopicModelConfig();
      const outcome = await maybeNameSession({
        branch: ctx.sessionManager.getBranch(),
        fallback: ctx.model,
        modelId: ctx.model?.id,
        preference,
        registry: ctx.modelRegistry,
        sessionId: ctx.sessionManager.getSessionId(),
        getSessionName: () => pi.getSessionName(),
        setSessionName: (name) => {
          pi.setSessionName(name);
        },
      });
      reportFailure(ctx, outcome, reportedFailures);
    } catch {
      // Scheduling a name must never disturb the conversation.
    }
  });

  // Pi itself writes `π - <name> - <cwd>` as the terminal title; the stored
  // name is already short, so put the bare name back. On rename the host
  // writes first (`_emit` before extension handlers), so this lands last.
  pi.on("session_info_changed", (event, ctx) => {
    if (ctx.mode === "tui" && event.name !== undefined) {
      ctx.ui.setTitle(event.name);
    }
  });
  pi.on("session_start", (_event, ctx) => {
    if (ctx.mode !== "tui" || pi.getSessionName() === undefined) {
      return;
    }
    // Rebind writes the host title after `session_start` handlers return;
    // a timer tick lands after that synchronous write.
    // shortcut: relies on the host's post-bind title write staying
    // synchronous (rebindCurrentSession, pi-coding-agent 1.11.0).
    setTimeout(() => {
      const name = pi.getSessionName();
      if (name !== undefined) {
        ctx.ui.setTitle(name);
      }
    }, 0);
  });
}

/**
 * Pick the model that names sessions and persist the choice, shared by
 * `/xpi-session-naming models` and its long-form alias `/xpi-session-naming-model`.
 * Never touches the conversation's active model or Pi's own model selection.
 */
async function pickNamingModel(ctx: ExtensionCommandContext): Promise<void> {
  try {
    if (ctx.mode !== "tui") {
      ctx.ui.notify("选择命名模型需要 TUI 模式", "warning");
      return;
    }
    const models = pickableModels(ctx);
    if (models.length === 0) {
      ctx.ui.notify("没有可用模型，命名模型保持不变", "warning");
      return;
    }
    const { diagnostic, preference } = await readTopicModelConfig();
    if (diagnostic) {
      ctx.ui.notify(diagnostic, "warning");
    }
    const picked = await ctx.ui.custom<Model<Api> | null>(
      (tui, theme, keybindings, done) =>
        new ModelPicker({
          current: resolveTopicModel(ctx.modelRegistry, preference),
          keybindings,
          models,
          onCancel: () => done(null),
          onPick: (model) => done(model),
          theme,
          tui,
        }),
    );
    if (!picked) {
      return;
    }
    await writeTopicModelConfig({
      id: picked.id,
      provider: picked.provider,
    });
    ctx.ui.notify(`命名模型已设为 ${modelLabel(picked)}`, "info");
  } catch (error) {
    ctx.ui.notify(
      `命名模型未修改: ${error instanceof Error ? error.message : "unknown error"}`,
      "error",
    );
  }
}

/**
 * The same candidates the `/model-name` picker offers: the session's scoped
 * models when scoping is configured, otherwise every available model.
 */
function pickableModels(ctx: ExtensionContext): Model<Api>[] {
  return ctx.scopedModels.length > 0
    ? ctx.scopedModels.map((entry) => entry.model)
    : ctx.modelRegistry.getAvailable();
}

/**
 * `/xpi-session-rename`: the user's own naming command. An explicit argument is
 * set verbatim with no model call; without one, the newest completed messages
 * are summarized and the result overwrites whatever name the session had.
 */
async function renameSession(
  pi: ExtensionAPI,
  maybeNameSession: MaybeNameSession,
  args: string,
  ctx: ExtensionCommandContext,
): Promise<void> {
  const name = args.trim().replace(/\s+/g, " ");
  if (name.length > 0) {
    pi.setSessionName(name);
    ctx.ui.notify(`会话已重命名为 ${name}`, "info");
    return;
  }
  try {
    const { diagnostic, preference } = await readTopicModelConfig();
    if (diagnostic) {
      ctx.ui.notify(diagnostic, "warning");
    }
    // Naming takes a few seconds; say so instead of staying silent until it lands.
    ctx.ui.notify("正在生成会话名…", "info");
    const outcome = await maybeNameSession({
      branch: ctx.sessionManager.getBranch(),
      fallback: ctx.model,
      manual: true,
      modelId: ctx.model?.id,
      getSessionName: () => pi.getSessionName(),
      preference,
      registry: ctx.modelRegistry,
      sessionId: ctx.sessionManager.getSessionId(),
      setSessionName: (next) => {
        pi.setSessionName(next);
      },
    });
    reportRename(ctx, outcome);
  } catch (error) {
    ctx.ui.notify(
      `重命名失败: ${error instanceof Error ? error.message : "unknown error"}`,
      "error",
    );
  }
}

/** A command is user-initiated, so every outcome gets a message. */
function reportRename(ctx: ExtensionCommandContext, outcome: NamingOutcome): void {
  if (outcome.status === "named") {
    ctx.ui.notify(`会话已重命名为 ${outcome.name}`, "info");
    return;
  }
  if (outcome.status === "failed") {
    ctx.ui.notify(failureText(outcome.reason, outcome.detail), "warning");
    return;
  }
  // A user-issued command never ends silently, whatever the skip reason.
  ctx.ui.notify(renameSkipText(outcome.reason), "warning");
}

/** Skips only a user-issued command can reach; each says why nothing changed. */
function renameSkipText(
  reason: "in-flight" | "already-named" | "not-eligible",
): string {
  switch (reason) {
    case "in-flight":
      // biome-ignore lint/security/noSecrets: user-facing message, not a credential
      return "上一次命名请求仍在进行，请稍后重试";
    case "already-named":
      return "会话名未改变";
    case "not-eligible":
      // biome-ignore lint/security/noSecrets: user-facing message, not a credential
      return "没有可用的对话内容，会话名保持不变";
  }
}

/**
 * Reports a failed attempt once per failure kind, naming the cause. No prompt or
 * topic text is ever included: the only quoted text is the provider's own error.
 */
function reportFailure(
  ctx: ExtensionContext,
  outcome: NamingOutcome,
  reported: Set<string>,
): void {
  if (outcome.status === "named") {
    reported.clear();
    return;
  }
  if (outcome.status !== "failed" || !ctx.hasUI) {
    return;
  }
  // Keyed on the cause *and* its detail: switching to another naming model
  // names its own failure instead of staying silent for the rest of the session.
  const key = `${outcome.reason}|${outcome.detail ?? ""}`;
  if (reported.has(key)) {
    return;
  }
  reported.add(key);
  ctx.ui.notify(failureText(outcome.reason, outcome.detail, true), "warning");
}

/** One line per cause, so the message says what to change. */
function failureText(
  reason: NamingFailureReason,
  detail?: string,
  retryHint = false,
): string {
  switch (reason) {
    case "no-primary-model":
      return "当前模型信息不可用，会话名保持不变";
    case "no-context":
      // biome-ignore lint/security/noSecrets: user-facing message, not a credential
      return "没有可用的用户消息，会话名保持不变";
    case "no-topic-model":
      return "没有可用的命名模型，运行 /xpi-session-naming models 选择";
    case "topic-error":
      return appendHint(
        detail === undefined ? "命名模型调用失败" : `命名模型调用失败：${detail}`,
        retryHint,
      );
    case "topic-timeout":
      return appendHint("命名模型 15 秒未响应", retryHint);
    case "topic-empty":
      return appendHint("命名模型没有返回内容", retryHint);
    case "topic-rejected":
      return appendHint("命名模型返回的内容不能用作名字", retryHint);
    case "error":
      // biome-ignore lint/security/noSecrets: user-facing message, not a credential
      return "命名过程遇到意外错误，会话名保持不变";
  }
}

/** Only the automatic path advertises the command that can still recover. */
function appendHint(text: string, retryHint: boolean): string {
  return retryHint ? `${text}；可用 /xpi-session-rename 以当前对话模型重试` : text;
}
