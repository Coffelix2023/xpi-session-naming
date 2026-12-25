import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fauxAssistantMessage } from "@earendil-works/pi-ai";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { afterEach, describe, expect, it } from "vitest";
import xpiSessionNaming from "./index.ts";
import { fakeRegistry } from "./test-registry.ts";
import { TOPIC_MODEL_ID, type TopicModelRegistry } from "./topic-model.ts";
import { readTopicModelConfig, topicModelConfigPath } from "./topic-model-config.ts";

type Handler = (event: unknown, ctx: unknown) => Promise<unknown> | unknown;
type CommandHandler = (args: string, ctx: unknown) => Promise<unknown> | unknown;

const AT = "2026-01-01T00:00:00.000Z";
const CHOSEN_MODEL_ID = "deepseek-v4.1-pro";
const CHOSEN_MODEL_PROVIDER = "CMD-PRO";
const PRIMARY_MODEL_ID = "deepseek-v4.1-flash";
const MEANINGFUL_REQUEST = "登录失败".repeat(3);

/** Minimal mock pi: captures commands, hooks, and the session-name calls. */
function mockPi() {
  const hooks = new Map<string, Handler>();
  const commands: string[] = [];
  const handlers = new Map<string, CommandHandler>();
  const completions = new Map<string, (prefix: string) => unknown>();
  const setNames: string[] = [];
  let sessionName: string | undefined;
  const api = {
    getSessionName: () => sessionName,
    on: (event: string, handler: Handler) => {
      hooks.set(event, handler);
    },
    registerCommand: (
      name: string,
      options: {
        getArgumentCompletions?: (prefix: string) => unknown;
        handler: CommandHandler;
      },
    ) => {
      commands.push(name);
      handlers.set(name, options.handler);
      if (options.getArgumentCompletions) {
        completions.set(name, options.getArgumentCompletions);
      }
    },
    setSessionName: (name: string) => {
      sessionName = name;
      setNames.push(name);
    },
  };
  function command(name: string): CommandHandler {
    const registered = handlers.get(name);
    expect(registered, `command ${name} registered`).toBeDefined();
    return registered as CommandHandler;
  }

  return {
    api,
    command,
    commands,
    completions,
    hooks,
    sessionName: () => sessionName,
    setNames,
  };
}

function userEntry(id: string, content: string): SessionEntry {
  return {
    id,
    parentId: null,
    timestamp: AT,
    type: "message",
    message: {
      content,
      role: "user",
      timestamp: 0,
    },
  };
}

function assistantEntry(id: string): SessionEntry {
  return {
    id,
    message: fauxAssistantMessage("ok"),
    parentId: null,
    timestamp: AT,
    type: "message",
  };
}

/** Minimal mock ctx: only the members this extension reads. */
function mockCtx(options: {
  branch?: SessionEntry[];
  hasUI?: boolean;
  modelId?: string | undefined;
  registry?: TopicModelRegistry;
  mode?: string;
  /** Value `ctx.ui.custom` resolves to; the picker itself is tested separately. */
  pickedModel?: {
    id: string;
    provider: string;
  } | null;
}) {
  const notifies: {
    message: string;
    type?: string;
  }[] = [];
  const titles: string[] = [];
  return {
    hasUI: options.hasUI ?? true,
    mode: options.mode ?? "tui",
    model:
      options.modelId === undefined
        ? undefined
        : {
            id: options.modelId,
          },
    modelRegistry: options.registry ?? fakeRegistry().registry,
    notifies,
    scopedModels: [],
    titles,
    sessionManager: {
      getBranch: () => options.branch ?? [],
      getSessionId: () => "test-session",
    },
    ui: {
      custom: async () => options.pickedModel ?? null,
      notify: (message: string, type?: "info" | "warning" | "error") => {
        notifies.push({
          message,
          type,
        });
      },
      setTitle: (title: string) => {
        titles.push(title);
      },
    },
  };
}

function load() {
  const pi = mockPi();
  xpiSessionNaming(pi.api as never);
  function handler(name: string): Handler {
    const registered = pi.hooks.get(name);
    expect(registered, `hook ${name} registered`).toBeDefined();
    return registered as Handler;
  }
  return {
    ...pi,
    handler,
  };
}

let agentDirs: string[] = [];
const previousAgentDir = process.env.PI_CODING_AGENT_DIR;

afterEach(() => {
  for (const dir of agentDirs) {
    rmSync(dir, {
      force: true,
      recursive: true,
    });
  }
  agentDirs = [];
  if (previousAgentDir === undefined) {
    delete process.env.PI_CODING_AGENT_DIR;
  } else {
    process.env.PI_CODING_AGENT_DIR = previousAgentDir;
  }
});

/**
 * Point `getAgentDir()` at a throwaway directory, optionally seeded with a
 * `xpi-session-naming.json`. Nothing in this suite touches the real agent dir.
 */
function useAgentDir(config?: string): string {
  const dir = mkdtempSync(join(tmpdir(), "xpi-naming-agent-"));
  agentDirs.push(dir);
  if (config !== undefined) {
    writeFileSync(topicModelConfigPath(dir), config, "utf8");
  }
  process.env.PI_CODING_AGENT_DIR = dir;
  return dir;
}

describe("xpiSessionNaming wiring", () => {
  it("registers the naming and terminal-title hooks", () => {
    const pi = load();
    expect([
      ...pi.hooks.keys(),
    ]).toEqual([
      "agent_settled",
      "session_info_changed",
      "session_start",
    ]);
  });

  it("registers the status, naming-model, and rename commands", () => {
    const pi = load();
    expect(pi.commands).toEqual([
      "xpi-session-naming",
      "xpi-session-naming-model",
      "xpi-session-rename",
    ]);
  });

  it("picks the naming model through the `models` subcommand", async () => {
    const dir = useAgentDir();
    const pi = load();
    const ctx = mockCtx({
      pickedModel: {
        id: CHOSEN_MODEL_ID,
        provider: CHOSEN_MODEL_PROVIDER,
      },
    });

    await pi.command("xpi-session-naming")("models", ctx);

    expect(await readTopicModelConfig(dir)).toEqual({
      preference: {
        id: CHOSEN_MODEL_ID,
        provider: CHOSEN_MODEL_PROVIDER,
      },
    });
    expect(ctx.notifies).toEqual([
      {
        message: `命名模型已设为 ${CHOSEN_MODEL_ID}`,
        type: "info",
      },
    ]);
  });

  it("keeps the stored preference when the picker is cancelled", async () => {
    const stored = JSON.stringify({
      topicModel: {
        id: CHOSEN_MODEL_ID,
        provider: CHOSEN_MODEL_PROVIDER,
      },
    });
    const dir = useAgentDir(stored);
    const pi = load();

    await pi.command("xpi-session-naming")(
      "models",
      mockCtx({
        pickedModel: null,
      }),
    );

    expect(readFileSync(topicModelConfigPath(dir), "utf8")).toBe(stored);
  });

  it("reports the version status when the argument is empty", async () => {
    const pi = load();
    const ctx = mockCtx({});

    await pi.command("xpi-session-naming")("  ", ctx);

    expect(ctx.notifies).toHaveLength(1);
    expect(ctx.notifies[0]?.type).toBeUndefined();
    expect(ctx.notifies[0]?.message).toContain("loaded");
  });

  it("warns on an unknown subcommand", async () => {
    const pi = load();
    const ctx = mockCtx({});

    await pi.command("xpi-session-naming")("bogus", ctx);

    expect(ctx.notifies).toEqual([
      {
        message: '未知子命令 "bogus"，可用: models',
        type: "warning",
      },
    ]);
  });

  it("completes `models` and nothing else", () => {
    const pi = load();
    const complete = pi.completions.get("xpi-session-naming");

    expect(complete?.("m")).toEqual([
      {
        description: "Choose the model that names sessions",
        label: "models",
        value: "models",
      },
    ]);
    expect(complete?.("x")).toBeNull();
  });

  it("names with the model stored by /xpi-session-naming-model", async () => {
    useAgentDir(
      JSON.stringify({
        topicModel: {
          id: CHOSEN_MODEL_ID,
          provider: CHOSEN_MODEL_PROVIDER,
        },
      }),
    );
    const pi = load();
    const { registry, requested } = fakeRegistry({
      extraModel: {
        id: CHOSEN_MODEL_ID,
        provider: CHOSEN_MODEL_PROVIDER,
      },
    });

    await pi.handler("agent_settled")(
      {
        type: "agent_settled",
      },
      mockCtx({
        modelId: PRIMARY_MODEL_ID,
        branch: [
          userEntry("u1", MEANINGFUL_REQUEST),
          assistantEntry("a1"),
        ],
        registry,
      }),
    );

    expect(requested).toEqual([
      CHOSEN_MODEL_ID,
    ]);
    expect(pi.sessionName()).toBe(`ds-v4f:登录失败排查`);
  });

  it("falls back to the default topic model when the stored one is gone", async () => {
    useAgentDir(
      JSON.stringify({
        topicModel: {
          id: "removed-model",
          provider: "REMOVED",
        },
      }),
    );
    const pi = load();
    const { registry, requested } = fakeRegistry();

    await pi.handler("agent_settled")(
      {
        type: "agent_settled",
      },
      mockCtx({
        modelId: PRIMARY_MODEL_ID,
        branch: [
          userEntry("u1", MEANINGFUL_REQUEST),
          assistantEntry("a1"),
        ],
        registry,
      }),
    );

    expect(requested).toEqual([
      TOPIC_MODEL_ID,
    ]);
  });

  it("names with the default topic model when no preference is stored", async () => {
    useAgentDir();
    const pi = load();
    const { registry, requested } = fakeRegistry();

    await pi.handler("agent_settled")(
      {
        type: "agent_settled",
      },
      mockCtx({
        modelId: PRIMARY_MODEL_ID,
        branch: [
          userEntry("u1", MEANINGFUL_REQUEST),
          assistantEntry("a1"),
        ],
        registry,
      }),
    );

    expect(requested).toEqual([
      TOPIC_MODEL_ID,
    ]);
  });

  it("names the session after a meaningful first turn, prefixed with the main model", async () => {
    const pi = load();
    const { registry, requested } = fakeRegistry();

    await pi.handler("agent_settled")(
      {
        type: "agent_settled",
      },
      mockCtx({
        modelId: PRIMARY_MODEL_ID,
        branch: [
          userEntry("u1", MEANINGFUL_REQUEST),
          assistantEntry("a1"),
        ],
        registry,
      }),
    );

    expect(pi.sessionName()).toBe(`ds-v4f:登录失败排查`);
    expect(pi.sessionName()).not.toContain(TOPIC_MODEL_ID);
    expect(requested).toEqual([
      TOPIC_MODEL_ID,
    ]);
  });

  it("does not name after a trivial first turn", async () => {
    const pi = load();

    const ctx = mockCtx({
      modelId: PRIMARY_MODEL_ID,
      branch: [
        userEntry("u1", "hello"),
        assistantEntry("a1"),
      ],
    });
    await pi.handler("agent_settled")(
      {
        type: "agent_settled",
      },
      ctx,
    );

    expect(pi.sessionName()).toBeUndefined();
    expect(pi.setNames).toEqual([]);
    expect(ctx.notifies).toEqual([]);
  });

  it("never overwrites a manual name", async () => {
    const pi = load();
    pi.api.setSessionName("手动命名");
    pi.setNames.length = 0;

    await pi.handler("agent_settled")(
      {
        type: "agent_settled",
      },
      mockCtx({
        modelId: PRIMARY_MODEL_ID,
        branch: [
          userEntry("u1", MEANINGFUL_REQUEST),
          assistantEntry("a1"),
        ],
      }),
    );

    expect(pi.sessionName()).toBe("手动命名");
    expect(pi.setNames).toEqual([]);
  });

  it("reports a failure without touching the name when the main model is unavailable", async () => {
    const pi = load();
    const ctx = mockCtx({
      modelId: undefined,
      branch: [
        userEntry("u1", MEANINGFUL_REQUEST),
        assistantEntry("a1"),
      ],
    });

    await pi.handler("agent_settled")(
      {
        type: "agent_settled",
      },
      ctx,
    );

    expect(pi.sessionName()).toBeUndefined();
    expect(ctx.notifies).toEqual([
      {
        message: "当前模型信息不可用，会话名保持不变",
        type: "warning",
      },
    ]);
  });

  it("sets an explicit name without spending a model call", async () => {
    const pi = load();
    const { registry, requested } = fakeRegistry();
    const ctx = mockCtx({
      modelId: PRIMARY_MODEL_ID,
      registry,
    });

    await pi.command("xpi-session-rename")("  我的\n新会话名  ", ctx);

    expect(pi.sessionName()).toBe("我的 新会话名");
    expect(ctx.notifies).toEqual([
      {
        message: "会话已重命名为 我的 新会话名",
        type: "info",
      },
    ]);
    expect(requested).toEqual([]);
  });

  it("renames from the newest messages and overwrites an existing name", async () => {
    useAgentDir();
    const pi = load();
    pi.api.setSessionName("旧名字");
    const { registry, requested } = fakeRegistry({
      topic: "手动重命名会话",
    });
    const ctx = mockCtx({
      modelId: PRIMARY_MODEL_ID,
      branch: [
        userEntry("u1", MEANINGFUL_REQUEST),
        assistantEntry("a1"),
        userEntry("u2", MEANINGFUL_REQUEST),
        assistantEntry("a2"),
      ],
      registry,
    });

    await pi.command("xpi-session-rename")("", ctx);

    expect(pi.sessionName()).toBe(`ds-v4f:手动重命名会话`);
    expect(ctx.notifies).toEqual([
      {
        message: "正在生成会话名…",
        type: "info",
      },
      {
        message: `会话已重命名为 ds-v4f:手动重命名会话`,
        type: "info",
      },
    ]);
    expect(requested).toEqual([
      TOPIC_MODEL_ID,
    ]);
  });

  it("reports missing context when the session has no completed user message", async () => {
    useAgentDir();
    const pi = load();
    const ctx = mockCtx({
      branch: [],
      modelId: PRIMARY_MODEL_ID,
    });

    await pi.command("xpi-session-rename")("", ctx);

    expect(pi.sessionName()).toBeUndefined();
    expect(ctx.notifies).toEqual([
      {
        message: "正在生成会话名…",
        type: "info",
      },
      {
        // biome-ignore lint/security/noSecrets: user-facing message, not a credential
        message: "没有可用的用户消息，会话名保持不变",
        type: "warning",
      },
    ]);
  });

  it("reports a failure once per cause and detail", async () => {
    useAgentDir();
    const pi = load();
    let detail = "first provider error";
    const { registry } = fakeRegistry({
      respond: () =>
        fauxAssistantMessage("", {
          errorMessage: detail,
          stopReason: "error",
        }),
    });
    const ctx = mockCtx({
      modelId: PRIMARY_MODEL_ID,
      branch: [
        userEntry("u1", MEANINGFUL_REQUEST),
        assistantEntry("a1"),
      ],
      registry,
    });
    const settle = pi.handler("agent_settled");

    await settle(
      {
        type: "agent_settled",
      },
      ctx,
    );
    await settle(
      {
        type: "agent_settled",
      },
      ctx,
    );
    expect(ctx.notifies).toHaveLength(1);
    expect(ctx.notifies[0]?.message).toContain("first provider error");

    detail = "second provider error";
    await settle(
      {
        type: "agent_settled",
      },
      ctx,
    );
    expect(ctx.notifies).toHaveLength(2);
    expect(ctx.notifies[1]?.message).toContain("second provider error");
  });

  it("stays silent when the client has no UI", async () => {
    const pi = load();
    const ctx = mockCtx({
      hasUI: false,
      modelId: undefined,
      branch: [
        userEntry("u1", MEANINGFUL_REQUEST),
        assistantEntry("a1"),
      ],
    });

    await pi.handler("agent_settled")(
      {
        type: "agent_settled",
      },
      ctx,
    );

    expect(pi.sessionName()).toBeUndefined();
    expect(ctx.notifies).toEqual([]);
  });
  it("names on the next turn after a transient automatic failure", async () => {
    useAgentDir();
    const pi = load();
    let calls = 0;
    const { registry } = fakeRegistry({
      respond: () => {
        calls += 1;
        // The provider fails every attempt of the first turn, then recovers:
        // the first turn spends one call on the topic model and one on the
        // primary-model fallback, so the first two calls fail.
        return calls <= 2
          ? fauxAssistantMessage("", {
              errorMessage: "boom",
              stopReason: "error",
            })
          : fauxAssistantMessage("登录失败排查");
      },
    });
    const firstBranch = [
      userEntry("u1", MEANINGFUL_REQUEST),
      assistantEntry("a1"),
    ];
    const firstCtx = mockCtx({
      branch: firstBranch,
      modelId: PRIMARY_MODEL_ID,
      registry,
    });
    await pi.handler("agent_settled")(
      {
        type: "agent_settled",
      },
      firstCtx,
    );
    expect(pi.sessionName()).toBeUndefined();
    expect(firstCtx.notifies).toHaveLength(1);
    expect(firstCtx.notifies[0]?.message).toContain("boom");

    const secondCtx = mockCtx({
      modelId: PRIMARY_MODEL_ID,
      branch: [
        ...firstBranch,
        userEntry("u2", "补充一些日志内容"),
        assistantEntry("a2"),
      ],
      registry,
    });
    await pi.handler("agent_settled")(
      {
        type: "agent_settled",
      },
      secondCtx,
    );
    expect(pi.sessionName()).toBe(`ds-v4f:登录失败排查`);
  });
});

describe("terminal title", () => {
  it("writes the bare session name on session_info_changed", async () => {
    const pi = load();
    const ctx = mockCtx({});
    await pi.handler("session_info_changed")(
      {
        name: "cop5.5:创作大师图像生成接入分析",
        type: "session_info_changed",
      },
      ctx,
    );
    expect(ctx.titles).toEqual([
      "cop5.5:创作大师图像生成接入分析",
    ]);
  });

  it("leaves the host title alone when cleared or outside TUI", async () => {
    const pi = load();
    const cleared = mockCtx({});
    await pi.handler("session_info_changed")(
      {
        name: undefined,
        type: "session_info_changed",
      },
      cleared,
    );
    const rpc = mockCtx({
      mode: "rpc",
    });
    await pi.handler("session_info_changed")(
      {
        name: "ds-v4f:主题",
        type: "session_info_changed",
      },
      rpc,
    );
    expect(cleared.titles).toEqual([]);
    expect(rpc.titles).toEqual([]);
  });

  it("restores the bare name deferred on session_start when already named", async () => {
    const pi = load();
    pi.api.setSessionName("ds-v4f:已命名会话");
    const ctx = mockCtx({});
    await pi.handler("session_start")(
      {
        reason: "resume",
        type: "session_start",
      },
      ctx,
    );
    expect(ctx.titles).toEqual([]);
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(ctx.titles).toEqual([
      "ds-v4f:已命名会话",
    ]);
  });

  it("does not touch the title on session_start when unnamed", async () => {
    const pi = load();
    const ctx = mockCtx({});
    await pi.handler("session_start")(
      {
        reason: "startup",
        type: "session_start",
      },
      ctx,
    );
    await new Promise((resolve) => setTimeout(resolve, 5));
    expect(ctx.titles).toEqual([]);
  });
});
