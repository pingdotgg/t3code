import * as Effect from "effect/Effect";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import * as DateTime from "effect/DateTime";
import {
  MessageId,
  type ProviderReplayEntry,
  type OrchestrationV2ProviderThread,
  ThreadId,
  ProviderSessionId,
  type ModelSelection,
  ProviderInstanceId,
  ProviderThreadId,
} from "@t3tools/contracts";
import { openCode2ReplayAdapter } from "./OpenCode2AdapterV2.testkit.ts";
import { OPENCODE_PROVIDER } from "@t3tools/provider-opencode/testing";

export const SESSION = "ses_f148ca2deffeJcwCnRQtb0YFNX";

export const WORK = "/work/opencode2";

const TITLE = "Prime check";

export const PROMPT_ID = "msg_0eb735d41001NJee1EvVePJAK5";

export const instanceId = ProviderInstanceId.make("opencode");

export const threadId = ThreadId.make("thread:opencode2-adapter");

export const STEER_MSG_ID = MessageId.make(`message:${threadId}:steer:1`);

export const STEER_ID = `msg_t3_steer_${SESSION}:${STEER_MSG_ID}`;

const providerSessionId = ProviderSessionId.make("provider-session:opencode2-adapter");

export const bigPickle: ModelSelection = { instanceId, model: "opencode/big-pickle" };

export const defaultModel = { id: "big-pickle", providerID: "opencode", variant: "default" };

const policy = (runtimeMode: "full-access" | "approval-required" = "full-access", cwd = WORK) => ({
  runtimeMode,
  interactionMode: "default" as const,
  cwd,
});

const rule = (action: string, resource: string, effect: "allow" | "ask" | "deny") => ({
  action,
  resource,
  effect,
});

export const out = (type: string, input?: unknown): ProviderReplayEntry => ({
  type: "expect_outbound",
  frame: input === undefined ? { type } : { type, input },
});

const reply = (operation: string, data: unknown): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: { type: "sdk.response", operation, data },
});

export const req = (op: string, input?: unknown, res: unknown = null) => [
  out(op, input),
  reply(op, res),
];

export const reqData = (op: string, input: unknown, data: unknown) => req(op, input, { data });

export const listMcp = (name: string, status: string, directory = WORK) =>
  req(
    "mcp.list",
    { "location[directory]": directory },
    {
      location: { directory },
      data: [{ name, status: { status, ...(status === "failed" ? { error: "timed out" } : {}) } }],
    },
  );

export const ev = (
  type: string,
  data: Record<string, unknown>,
  label?: string,
  version = 1,
): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: {
    type: "sdk.event",
    event: {
      id: `evt_${type.replaceAll(".", "")}0000`,
      created: 1,
      type,
      ...(type.startsWith("rpc.") ? { location: { directory: WORK } } : {}),
      data,
      durable: { aggregateID: SESSION, seq: 1, version },
    },
  },
  ...(label === undefined ? {} : { label }),
});

const externalMcpRules = [
  rule("t3-code-*", "*", "deny"),
  rule("t3-code-thread_opencode2-adapter_*", "*", "allow"),
];

const nativeToolRules = [
  rule("browser", "*", "deny"),
  rule("automation_create", "*", "deny"),
  rule("automation_update", "*", "deny"),
  rule("automation_pause", "*", "deny"),
  rule("automation_resume", "*", "deny"),
  rule("automation_delete", "*", "deny"),
];
const mcpRules = [...externalMcpRules, ...nativeToolRules];
const externalT3Rules = [rule("*", "*", "allow"), ...externalMcpRules];
const t3Rules = [rule("*", "*", "allow"), ...mcpRules];

const buildPaths = [
  rule("external_directory", "/home/.local/share/opencode/tool-output/*", "allow"),
];

const supervisedRules = [
  rule("shell", "*", "ask"),
  rule("edit", "*", "ask"),
  rule("external_directory", "*", "ask"),
  ...buildPaths,
  ...mcpRules,
];

export const sessionInfo = (ov: Record<string, unknown> = {}) => ({
  id: SESSION,
  title: TITLE,
  permissions: t3Rules,
  projectID: "global",
  model: defaultModel,
  cost: 0,
  tokens: { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } },
  time: { created: 1790656601394, updated: 1790656601394 },
  location: { directory: WORK },
  ...ov,
});

const modelCatalog = {
  location: { directory: WORK },
  data: [
    {
      id: "big-pickle",
      modelID: "big-pickle",
      providerID: "opencode",
      family: "big-pickle",
      name: "Big Pickle",
      compatibility: { reasoningField: "reasoning_content" },
      package: "@opencode/ai/providers/openai-compatible",
      settings: { apiKey: "public", baseURL: "https://opencode.ai/zen/v1", provider: "opencode" },
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      variants: [],
      time: { released: 1760659200000 },
      cost: [{ input: 0, output: 0, cache: { read: 0, write: 0 } }],
      status: "active",
      enabled: true,
      limit: { context: 200000, input: 160000, output: 32000 },
    },
  ],
};

const agentList = {
  location: { directory: WORK },
  data: [
    {
      id: "build",
      name: "Build",
      request: { settings: {}, headers: {}, body: {} },
      description: "Default.",
      mode: "primary",
      hidden: false,
      permissions: [rule("*", "*", "allow"), ...buildPaths],
    },
  ],
};

export const promptSeq = (text = "<any>", id?: string, sid = SESSION) =>
  reqData(
    "session.prompt",
    { sessionID: sid, ...(id ? { id } : {}), text },
    {
      id: id && id !== "<any>" ? id : PROMPT_ID,
      sessionID: sid,
      time: { created: 1790656601410 },
      type: "user",
      payload: { text: "hi" },
      delivery: "steer",
    },
  );

export const steerSeq = (id: string, text: string) =>
  reqData("session.prompt", "<any>", {
    id,
    sessionID: SESSION,
    time: { created: 1790656601500 },
    type: "user",
    payload: { text },
    delivery: "steer",
  });

export const execStart = (sid = SESSION) => ev("session.execution.started", { sessionID: sid });

export const execOk = (sid = SESSION) => ev("session.execution.succeeded", { sessionID: sid });

export const execInt = (sid = SESSION, extra: Record<string, unknown> = {}) =>
  ev("session.execution.interrupted", { sessionID: sid, ...extra });

export const interruptSeq = (sid = SESSION, interrupted = true) =>
  req("session.interrupt", { sessionID: sid }, { interrupted });

export const activeSeq = (data: Record<string, unknown> = {}) =>
  reqData("session.active", undefined, data);

export const delivered = (inboxID: string) =>
  ev("session.inbox.delivered", { sessionID: SESSION, inboxID });

export const goalEv = (goal: unknown) =>
  ev("rpc.opencode.goal.changed", { sessionID: SESSION, goal });

export const textEnded = (msg: string, text: string, sid = SESSION) =>
  ev("session.text.ended", { sessionID: sid, assistantMessageID: msg, ordinal: 0, text });

export const toolOk = (
  id: string,
  name: string,
  input: Record<string, unknown>,
  content: ReadonlyArray<Record<string, unknown>>,
  metadata: Record<string, unknown> = {},
  executed = false,
) => {
  const t = { sessionID: SESSION, assistantMessageID: "msg_assistant", id };
  return [
    ev("session.tool.input.started", { ...t, name }),
    ev("session.tool.called", { ...t, name, input, executed }),
    ev("session.tool.success", { ...t, content, metadata, executed }, undefined, 2),
  ];
};

export const asstTexts = (h: AdapterHarness.AdapterHarness) =>
  h.turnItems().flatMap((i) => (i.type === "assistant_message" ? [i.text] : []));

export const reasoningEv = (
  step: "delta" | "ended",
  ordinal: number,
  data: Record<string, unknown> = {},
  sid = SESSION,
) =>
  ev(`session.reasoning.${step}`, {
    sessionID: sid,
    assistantMessageID: "msg_assistant_gap",
    ordinal,
    ...data,
  });

const openRequests = (
  perms: ReadonlyArray<unknown> = [],
  forms: ReadonlyArray<unknown> = [],
  sid = SESSION,
) => [
  ...reqData("permission.list", { sessionID: sid }, perms),
  ...reqData("session.form.list", { sessionID: sid }, forms),
];

export const dirResp = (data: unknown) => ({ location: { directory: WORK }, data });

export const emptyShells = req("shell.list", "<any>", dirResp([]));

const opening = [out("event.subscribe"), ...req("model.list", "<any>", modelCatalog)];

const withInstructions = (
  entries: ReadonlyArray<ProviderReplayEntry>,
): ReadonlyArray<ProviderReplayEntry> => {
  const first = entries.findIndex(
    (e) =>
      e.type === "expect_outbound" &&
      typeof e.frame === "object" &&
      e.frame !== null &&
      "type" in e.frame &&
      [
        "session.prompt",
        "session.command",
        "session.compact",
        "command.list",
        "skill.list",
        "rpc.call",
      ].includes(String(e.frame.type)),
  );
  const after = entries.findLastIndex(
    (e, i) =>
      i < first &&
      e.type === "emit_inbound" &&
      typeof e.frame === "object" &&
      e.frame !== null &&
      "operation" in e.frame &&
      String(e.frame.operation).startsWith("mcp."),
  );
  const at = after < 0 ? first : after + 1;
  return first < 0
    ? entries
    : [
        ...entries.slice(0, at),
        ...req("session.instructions.entry.put", {
          sessionID: SESSION,
          key: "t3-code",
          value: "<any>",
        }),
        ...entries.slice(at),
      ];
};

const baseProviderThread = (
  now: DateTime.Utc,
  ov: Partial<OrchestrationV2ProviderThread> = {},
): OrchestrationV2ProviderThread => ({
  id: ProviderThreadId.make("provider-thread:opencode2-adapter"),
  driver: OPENCODE_PROVIDER,
  providerInstanceId: instanceId,
  providerSessionId,
  appThreadId: threadId,
  ownerNodeId: null,
  nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: SESSION, strength: "strong" },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: now,
  updatedAt: now,
  ...ov,
});

type ReplayOpts = Parameters<typeof openCode2ReplayAdapter>[1];

type ResumedOpts = ReplayOpts & {
  readonly version?: "2.2.1" | "2.2.5" | "2.2.6";
  readonly shellRecovery?: ReadonlyArray<ProviderReplayEntry>;
  readonly lastRunOrdinal?: number;
  readonly pendingBackgroundTasks?: OrchestrationV2ProviderThread["pendingBackgroundTasks"];
  readonly goal?: OrchestrationV2ProviderThread["goal"];
  readonly supervised?: boolean;
};

const openHarness = Effect.fn("openHarness")(function* (
  entries: ReadonlyArray<ProviderReplayEntry>,
  opts?: ReplayOpts,
) {
  const adapter = yield* openCode2ReplayAdapter(entries, opts);
  return yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId,
    modelSelection: bigPickle,
    runtimePolicy: policy(),
  });
});

export const openResumed = Effect.fn("openResumed")(function* (
  entries: ReadonlyArray<ProviderReplayEntry>,
  opts?: ResumedOpts,
) {
  const harness = yield* openHarness(
    [
      ...opening,
      ...reqData(
        "session.get",
        { sessionID: SESSION },
        sessionInfo({ permissions: opts?.external ? externalT3Rules : t3Rules }),
      ),
      ...openRequests(),
      ...activeSeq(),
      ...(opts?.version === "2.2.5" || opts?.version === "2.2.6"
        ? req("rpc.call", "<any>", { output: null })
        : []),
      ...(opts?.shellRecovery ??
        (opts?.version === undefined
          ? []
          : opts.version === "2.2.6"
            ? req("job.list", { kind: "shell" }, { data: [] })
            : emptyShells)),
      ...withInstructions([
        ...(opts?.supervised
          ? [
              ...req("agent.list", "<any>", agentList),
              ...req("session.update", { sessionID: SESSION, permissions: supervisedRules }),
            ]
          : []),
        ...entries,
      ]),
    ],
    opts,
  );
  const existingProviderThread = baseProviderThread(yield* DateTime.now, {
    ...(opts?.lastRunOrdinal === undefined ? {} : { lastRunOrdinal: opts.lastRunOrdinal }),
    ...(opts?.goal === undefined ? {} : { goal: opts.goal }),
    ...(opts?.pendingBackgroundTasks === undefined
      ? {}
      : { pendingBackgroundTasks: opts.pendingBackgroundTasks }),
  });
  const thread = yield* harness.ensureThread({
    threadId,
    title: TITLE,
    modelSelection: bigPickle,
    runtimePolicy: policy(opts?.supervised ? "approval-required" : "full-access"),
    existingProviderThread,
  });
  return { harness, thread, session: harness.session };
});
