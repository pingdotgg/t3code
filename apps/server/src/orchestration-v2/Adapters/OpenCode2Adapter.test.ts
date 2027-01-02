import * as NodeURL from "node:url";
import { assert, it } from "@effect/vitest";
import {
  CheckpointId,
  EnvironmentId,
  MessageId,
  NodeId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  ChatAttachmentId,
  ChatFileAttachment,
  ChatImageAttachment,
} from "@t3tools/contracts/chatAttachment";
import { ComposerContextId } from "@t3tools/contracts/composerContext";
import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import {
  TOOL_STOPPED_AWAITING_APPROVAL,
  type OrchestrationV2ProviderFailure,
  type OrchestrationV2ProviderThread,
  type OrchestrationV2ProviderTurn,
  type OrchestrationV2Subagent,
  type ProviderReplayEntry,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import { PROVIDER_RETRY_BUDGET_MS } from "@t3tools/provider-core/server/failure";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import { buildRuntimeInstructions } from "@t3tools/provider-core/server/runtimeInstructions";
import {
  OPENCODE_2_STILL_STOPPING,
  OPENCODE_PROVIDER,
  t3McpServerName,
} from "@t3tools/provider-opencode/testing";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { makeProviderReplayGate } from "@t3tools/provider-testing/replayGate";
import {
  expandAssistantCitationsForProvider,
  serializeAssistantCitation,
} from "@t3tools/shared/assistantCitations";
import { projectComposerContextForProvider } from "@t3tools/shared/composerContextReferences";
import { T3_MCP_TOOL_NAMES } from "@t3tools/shared/t3McpToolPresentation";
import {
  htmlRenderFromToolItem,
  sentMessageFromToolItem,
  toolOutputImages,
} from "@t3tools/shared/toolOutput";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Latch from "effect/Latch";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as TestClock from "effect/testing/TestClock";

import { resolveAttachmentPath } from "../../attachmentStore.ts";
import { makeProviderEventRoutingState, routeProviderEvent } from "../RunExecutionService.ts";
import { openCode2ReplayAdapter } from "./OpenCode2Adapter.testkit.ts";

const SESSION = "ses_f148ca2deffeJcwCnRQtb0YFNX";
const CHILD = "ses_f1485c529ffea4URrYruwEg0Ja";
const MIDDLE = "ses_middle0000000000000000000";
const DEEP = "ses_grandchild00000000000000";
const WORK = "/work/opencode2";
const TITLE = "Prime check";
const PROMPT_ID = "msg_0eb735d41001NJee1EvVePJAK5";
const ASSISTANT = "msg_0eb735d5b001oAFVeY5jz3WD4Z";
const instanceId = ProviderInstanceId.make("opencode");
const threadId = ThreadId.make("thread:opencode2-adapter");
const providerSessionId = ProviderSessionId.make("provider-session:opencode2-adapter");
const STEER_MSG_ID = MessageId.make(`message:${threadId}:steer:1`);
const STEER_ID = `msg_t3_steer_${SESSION}:${STEER_MSG_ID}`;
const turnNativeId = (n: number, sentAt: DateTime.Utc) =>
  `msg_t3_turn_${SESSION}:attempt:${threadId}:${n}:${DateTime.toEpochMillis(sentAt)}`;
const bigPickle: ModelSelection = { instanceId, model: "opencode/big-pickle" };
const defaultModel = { id: "big-pickle", providerID: "opencode", variant: "default" };
const testLayer = AdapterHarness.testLayer();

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
const out = (type: string, input?: unknown): ProviderReplayEntry => ({
  type: "expect_outbound",
  frame: input === undefined ? { type } : { type, input },
});
const reply = (operation: string, data: unknown): ProviderReplayEntry => ({
  type: "emit_inbound",
  frame: { type: "sdk.response", operation, data },
});
const req = (op: string, input?: unknown, res: unknown = null) => [out(op, input), reply(op, res)];
const reqData = (op: string, input: unknown, data: unknown) => req(op, input, { data });
const listMcp = (name: string, status: string, directory = WORK) =>
  req(
    "mcp.list",
    { "location[directory]": directory },
    {
      location: { directory },
      data: [{ name, status: { status, ...(status === "failed" ? { error: "timed out" } : {}) } }],
    },
  );
const ev = (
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
  rule("t3-code-c26f2f1fb6fbbcc2_*", "*", "allow"),
  rule("t3u-*", "*", "deny"),
];
const automationRules = [
  rule("automation_create", "*", "deny"),
  rule("automation_update", "*", "deny"),
  rule("automation_pause", "*", "deny"),
  rule("automation_resume", "*", "deny"),
  rule("automation_delete", "*", "deny"),
];
// Only a server T3 started lacks the desktop window OpenCode's browser tools need.
const browserRule = rule("browser", "*", "deny");
const mcpRules = [...externalMcpRules, browserRule, ...automationRules];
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
const sessionInfo = (ov: Record<string, unknown> = {}) => ({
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
const bigPickleEntry = {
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
};
const modelCatalog = {
  location: { directory: WORK },
  data: [
    bigPickleEntry,
    {
      ...bigPickleEntry,
      id: "deepseek/deepseek-v4-flash",
      providerID: "openrouter",
      variants: [{ id: "high" }],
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
const userMsg = (id: string, text: string, created = 1) => ({
  id,
  time: { created },
  text,
  type: "user",
});
const idleMsg = (id: string, outcome: string, created = 2) => ({
  id,
  time: { created },
  type: "idle",
  outcome,
});
const msgList = (data: ReadonlyArray<unknown>, q: Record<string, unknown> = {}) =>
  req(
    "message.list",
    { sessionID: SESSION, order: "desc", limit: "1", ...q },
    { data, cursor: {} },
  );
const promptSeq = (text = "<any>", id?: string, sid = SESSION) =>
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
const steerSeq = (id: string, text: string, input: Record<string, unknown> | string = "<any>") =>
  reqData("session.prompt", input, {
    id,
    sessionID: SESSION,
    time: { created: 1790656601500 },
    type: "user",
    payload: { text },
    delivery: "steer",
  });
const undecodable = (name: string) =>
  req("session.prompt", "<any>", {
    status: 400,
    body: {
      _tag: "InvalidRequestError",
      message: `Image could not be decoded: ${name}`,
      field: "files",
    },
  });
const execStart = (sid = SESSION, label?: string) =>
  ev("session.execution.started", { sessionID: sid }, label);
const execOk = (sid = SESSION, label?: string) =>
  ev("session.execution.succeeded", { sessionID: sid }, label);
const execFail = (error: Record<string, unknown>, sid = SESSION) =>
  ev("session.execution.failed", { sessionID: sid, error });
const execInt = (sid = SESSION, extra: Record<string, unknown> = {}) =>
  ev("session.execution.interrupted", { sessionID: sid, ...extra });
const textEnded = (msg: string, text: string, sid = SESSION) =>
  ev("session.text.ended", { sessionID: sid, assistantMessageID: msg, ordinal: 0, text });
const reasoningEv = (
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
const delivered = (inboxID: string) =>
  ev("session.inbox.delivered", { sessionID: SESSION, inboxID });
const stepStarted = (msg = ASSISTANT, label?: string) =>
  ev(
    "session.step.started",
    {
      sessionID: SESSION,
      assistantMessageID: msg,
      agent: "build",
      model: defaultModel,
      started: 1,
    },
    label,
  );
const stepEnded = (tokens: Record<string, unknown>, finish = "stop", msg = ASSISTANT) =>
  ev("session.step.ended", {
    sessionID: SESSION,
    assistantMessageID: msg,
    finish,
    cost: 0,
    tokens,
  });
const retryEv = (attempt: number, delayMs: number, error: Record<string, unknown>) =>
  ev("session.retry.scheduled", {
    sessionID: SESSION,
    assistantMessageID: ASSISTANT,
    attempt,
    at: 1 + delayMs,
    error,
  });
const modelSel = (sid: string, id: string, variant?: string, label?: string) =>
  ev(
    "session.model.selected",
    { sessionID: sid, model: { providerID: "opencode", id, ...(variant ? { variant } : {}) } },
    label,
  );
const goalEv = (goal: unknown) => ev("rpc.opencode.goal.changed", { sessionID: SESSION, goal });
const interruptSeq = (sid = SESSION, interrupted = true) =>
  req("session.interrupt", { sessionID: sid }, { interrupted });
const activeSeq = (data: Record<string, unknown> = {}) =>
  reqData("session.active", undefined, data);
const messageGet = (
  id: string,
  found: Record<string, unknown> | "missing" = { text: "prompt", type: "user" },
) =>
  found === "missing"
    ? req(
        "session.message.get",
        { sessionID: SESSION, messageID: id },
        {
          status: 404,
          body: {
            _tag: "MessageNotFoundError",
            sessionID: SESSION,
            messageID: id,
            message: `Not found: ${id}`,
          },
        },
      )
    : reqData(
        "session.message.get",
        { sessionID: SESSION, messageID: id },
        { id, time: { created: 1 }, ...found },
      );
const revertSeq = (id: string, keptHead: string | null) => [
  ...reqData(
    "session.revert.stage",
    { sessionID: SESSION, messageID: id, files: false },
    { messageID: id, files: [] },
  ),
  ...req("session.revert.commit", { sessionID: SESSION }),
  ...msgList(keptHead === null ? [] : [userMsg(keptHead, "kept")], { type: "user" }),
];
const openRequests = (
  perms: ReadonlyArray<unknown> = [],
  forms: ReadonlyArray<unknown> = [],
  sid = SESSION,
) => [
  ...reqData("permission.list", { sessionID: sid }, perms),
  ...reqData("session.form.list", { sessionID: sid }, forms),
];
const dirResp = (data: unknown) => ({ location: { directory: WORK }, data });
const emptyShells = req("shell.list", "<any>", dirResp([]));
const shellOut = (output: string, cursor: number, size = cursor, q: unknown = "<any>") =>
  req("shell.output", q, dirResp({ output, cursor, size, truncated: false }));
const shellInfo = (id: string, ov: Record<string, unknown> = {}) => ({
  id,
  command: "sleep 600",
  status: "running",
  cwd: WORK,
  shell: "/bin/sh",
  file: "/remote/output",
  metadata: { sessionID: SESSION },
  time: { started: 1 },
  ...ov,
});
const commandSeq = (name: string, text = "", last: ReadonlyArray<unknown> = []) => [
  ...req("command.list", "<any>", dirResp([{ name }])),
  ...msgList(last),
  ...req("session.command", { sessionID: SESSION, name, text }),
];
const permReply = (requestID: string, sid = SESSION, decision = "once") =>
  req("permission.reply", { sessionID: sid, requestID, decision });
const formReply = (formID: string, answer: Record<string, unknown>, sid = SESSION) =>
  req("session.form.reply", { sessionID: sid, formID, answer });
const opening = [out("event.subscribe"), ...req("model.list", "<any>", modelCatalog)];
const dirModels = (dir: string) =>
  req(
    "model.list",
    { "location[directory]": dir },
    { ...modelCatalog, location: { directory: dir } },
  );
const instructionsPut = (sessionID: string, value = "<any>") =>
  req("session.instructions.entry.put", { sessionID, key: "t3-code", value });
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
    : [...entries.slice(0, at), ...instructionsPut(SESSION), ...entries.slice(at)];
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
const recordedTurn = (
  ptId: ProviderThreadId,
  key: string,
  ordinal: number,
  nativeId: string,
  now: DateTime.Utc,
): OrchestrationV2ProviderTurn => ({
  id: ProviderTurnId.make(`provider-turn:${key}`),
  providerThreadId: ptId,
  nodeId: NodeId.make(`node:${key}`),
  runAttemptId: RunAttemptId.make(`attempt:${key}`),
  nativeTurnRef: { driver: OPENCODE_PROVIDER, nativeId, strength: "weak" },
  ordinal,
  status: "completed",
  startedAt: now,
  completedAt: now,
});
const turnTarget = (cp: string, providerTurn: OrchestrationV2ProviderTurn) => ({
  type: "provider_turn" as const,
  checkpointId: CheckpointId.make(cp),
  appRunOrdinal: 1,
  providerTurn,
});

const shellAsk = {
  id: "per_0eb7c4d7e001Pyt8o50Vi4KrOO",
  sessionID: SESSION,
  action: "shell",
  resources: ["echo FIRST"],
  save: ["echo *"],
  source: { type: "tool", messageID: "msg_0eb7c4330001dYFQKuTpfD780v", id: "call_1" },
};
const colorForm = {
  id: "frm_0eb79ab35001fkvFECSh3wYNVD",
  sessionID: SESSION,
  title: "Questions",
  metadata: { kind: "question" },
  fields: [
    {
      key: "q0",
      title: "Color",
      description: "Which color?",
      type: "string",
      options: [{ value: "Red", label: "Red" }],
      custom: true,
    },
  ],
};
const nativeGoal = (status: "active" | "paused" | "complete") => ({
  id: "goal-1",
  objective: "Write proof.txt",
  status,
  rounds: 2,
  maxRounds: 100,
  boot: "boot-1",
  updatedAt: 1,
  reason: "Checked proof.txt",
});

type ReplayOpts = Parameters<typeof openCode2ReplayAdapter>[1];
type ResumedOpts = ReplayOpts & {
  readonly version?: "2.2.1" | "2.2.5" | "2.2.6";
  readonly shellRecovery?: ReadonlyArray<ProviderReplayEntry>;
  readonly lastRunOrdinal?: number;
  readonly pendingBackgroundTasks?: OrchestrationV2ProviderThread["pendingBackgroundTasks"];
  readonly goal?: OrchestrationV2ProviderThread["goal"];
  readonly supervised?: boolean;
  readonly appThreadId?: ThreadId;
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

const openResumed = Effect.fn("openResumed")(function* (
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
      ...(opts?.external ? [] : activeSeq()),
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
              // T3's MCP rule holds a hash of the thread id.
              ...req(
                "session.update",
                opts.appThreadId === undefined
                  ? { sessionID: SESSION, permissions: supervisedRules }
                  : "<any>",
              ),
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
    ...(opts?.appThreadId === undefined ? {} : { appThreadId: opts.appThreadId }),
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

const childCreated = (child: string, ov: Record<string, unknown> = {}) => ({
  sessionID: child,
  slug: "proud-canyon",
  version: "2.0.18",
  projectID: "global",
  parentID: SESSION,
  location: { directory: WORK },
  subpath: "",
  title: "Sleep",
  agent: "general",
  model: defaultModel,
  ...ov,
});
const toolOf = (sid: string, id: string, msg = "msg_assistant") => ({
  sessionID: sid,
  assistantMessageID: msg,
  id,
});
const toolOk = (
  id: string,
  name: string,
  input: Record<string, unknown>,
  content: ReadonlyArray<Record<string, unknown>>,
  metadata: Record<string, unknown> = {},
  executed = false,
  sid = SESSION,
) => {
  const t = toolOf(sid, id);
  return [
    ev("session.tool.input.started", { ...t, name }),
    ev("session.tool.called", { ...t, name, input, executed }),
    ev("session.tool.success", { ...t, content, metadata, executed }, undefined, 2),
  ];
};
const subagentStart = (
  sid: string,
  id: string,
  child: string,
  description: string,
  bg = true,
  instructions = "<any>",
) => {
  const t = toolOf(sid, id);
  return [
    ev("session.tool.input.started", { ...t, name: "subagent" }),
    ev("session.tool.called", {
      ...t,
      name: "subagent",
      input: { description, prompt: "work", ...(bg ? { background: true } : {}) },
      executed: false,
    }),
    ev("session.created", childCreated(child, { parentID: sid, title: description })),
    ...instructionsPut(child, instructions),
    ev("session.tool.progress", { ...t, metadata: { sessionID: child, status: "running" } }),
  ];
};
const bgLaunch = (child = CHILD) => [
  ...promptSeq(),
  execStart(),
  ...subagentStart(SESSION, "call-background", child, "Sleep"),
];
const returnedRunning = (id = "call-background", child = CHILD, sid = SESSION) =>
  ev(
    "session.tool.success",
    {
      ...toolOf(sid, id),
      content: [{ type: "text", text: "Working." }],
      metadata: { sessionID: child, status: "running" },
      executed: true,
    },
    undefined,
    2,
  );
const launchedAndRunning = [...bgLaunch(CHILD), returnedRunning(), execStart(CHILD)];
const callAgain = (
  id = "call-again",
  writesRules = true,
  instructed: ReadonlyArray<ProviderReplayEntry> = [],
) => {
  const t = toolOf(SESSION, id);
  return [
    ev("session.tool.input.started", { ...t, name: "subagent" }),
    ev("session.tool.called", {
      ...t,
      name: "subagent",
      input: { description: "Again", prompt: "also", sessionID: CHILD, background: true },
      executed: false,
    }),
    ev("session.tool.progress", { ...t, metadata: { sessionID: CHILD, status: "running" } }),
    // The adapter writes a child's rules only when they changed.
    ...(writesRules ? req("session.update", { sessionID: CHILD, permissions: "<any>" }) : []),
    ...instructed,
    returnedRunning(id),
  ];
};
type ReportOpts = {
  child?: string;
  sid?: string;
  desc?: string;
  state?: string;
  tag?: "subagent" | "background-result";
  label?: string;
};
const reportPayload = (text: string, o: ReportOpts = {}) => {
  const [child, desc, state] = [o.child ?? CHILD, o.desc ?? "Sleep", o.state ?? "completed"];
  const attrs = `sessionID="${child}" state="${state}" description="${desc}"`;
  return {
    text:
      o.tag === "background-result"
        ? `<background-result kind="subagent" ${attrs}>\n${text}\n</background-result>`
        : `<subagent ${attrs}>\n${text}\n</subagent>`,
    description: desc,
    // OpenCode tags a report "running" only in the text; its metadata still says completed.
    metadata: {
      source: "subagent",
      childID: child,
      agent: "General",
      state: state === "running" ? "completed" : state,
    },
  };
};
const subagentReport = (inboxID: string, text: string, o: ReportOpts = {}) =>
  ev(
    "session.inbox.enqueued",
    {
      inboxID,
      sessionID: o.sid ?? SESSION,
      item: { type: "synthetic", payload: reportPayload(text, o), delivery: "steer" },
    },
    o.label,
  );
const childReport = (inboxID: string, text: string, o: ReportOpts = {}) =>
  subagentReport(inboxID, text, { tag: "background-result", ...o });
const bgWake = (inboxID: string, text: string, child = CHILD, report = subagentReport) => [
  execOk(child),
  report(inboxID, text, { child }),
  execStart(),
  delivered(inboxID),
];
const stoppedReport = subagentReport("msg_report", "Subagent cancelled", { state: "cancelled" });
// The turn this report starts is stopped at once.
const stoppedWake = [stoppedReport, execStart(), ...interruptSeq(), execInt()];
const reconnected = (
  active: Record<string, unknown>,
  ended?: "succeeded" | "failed",
  asst: Record<string, unknown> = {},
  steers: ReadonlyArray<string> = [],
  inventory: ReadonlyArray<ProviderReplayEntry> = [],
): ReadonlyArray<ProviderReplayEntry> => [
  { type: "runtime_exit", status: "success" },
  out("event.subscribe"),
  ...inventory,
  ...activeSeq(active),
  ...msgList(
    [
      ...(ended ? [{ ...idleMsg("msg_idle_gap", ended, 3), error: asst.error }] : []),
      {
        id: "msg_assistant_gap",
        time: { created: 2 },
        type: "assistant",
        agent: "build",
        model: defaultModel,
        content: [
          { type: "text", text: "Sent while down." },
          {
            type: "tool",
            id: "call_gap",
            name: "shell",
            executed: true,
            state: {
              status: "completed",
              input: { command: "echo GAP" },
              content: [{ type: "text", text: "GAP" }],
              metadata: {},
            },
            time: { created: 2, ran: 2, completed: 2 },
          },
        ],
        finish: "stop",
        ...asst,
      },
      ...steers.toReversed().map((id) => userMsg(id, "steered", 2)),
      userMsg(PROMPT_ID, "hi"),
    ],
    { limit: "50" },
  ),
];
const startContinuation = (
  thread: AdapterHarness.ThreadHandle,
  offer: ProviderContinuationRequests.ProviderContinuationRequest,
  suffix = "wake",
) =>
  thread.startTurn(offer.detail ?? "", {
    runId: RunId.make(`run:opencode2-adapter:${suffix}`),
    runOrdinal: 2,
    providerTurnOrdinal: 2,
    attemptId: RunAttemptId.make(`attempt:opencode2-adapter:${suffix}`),
    messageId: offer.messageId!,
    createdBy: "agent",
    creationSource: "provider",
  });
const turnItemTags = (h: AdapterHarness.AdapterHarness) =>
  h.eventsOf("turn_item.updated").map((e) => `${e.turnItem.type}:${e.turnItem.status}`);
const errorItems = (h: AdapterHarness.AdapterHarness) =>
  h.eventsOf("turn_item.updated").flatMap((e) => (e.turnItem.type === "error" ? [e.turnItem] : []));
const asstTexts = (h: AdapterHarness.AdapterHarness, tid?: ProviderTurnId) =>
  h
    .turnItems()
    .flatMap((i) =>
      i.type === "assistant_message" && (!tid || i.providerTurnId === tid) ? [i.text] : [],
    );
const offerLayer =
  (onOffer: (r: ProviderContinuationRequests.ProviderContinuationRequest) => Effect.Effect<void>) =>
  <A, E, R>(eff: Effect.Effect<A, E, R>) =>
    Effect.provideService(eff, ProviderContinuationRequests.ProviderContinuationRequests, {
      offer: onOffer,
      take: Effect.never,
    });

const GRAND = "ses_f1485c529ffeGrandchild00000";
const GRAND2 = "ses_f1485c529ffeGrandchild22222";
const GREAT = "ses_f1485c529ffeGreatgrandchild0";
const PARENT = "ses_f1485c529ffeUnseenParent000";
const SIBLING = "ses_f1485c529ffeUnseenSibling00";
const UNSEEN_MID = "ses_f1485c529ffeUnseenMiddle000";
const settled = (status: string | undefined) => status !== undefined && status !== "running";
const watchCalls = ({
  harness: h,
  thread,
}: {
  readonly harness: AdapterHarness.AdapterHarness;
  readonly thread: AdapterHarness.ThreadHandle;
}) => {
  const callsBy = (key: (s: OrchestrationV2Subagent) => string | null) => {
    const calls: Record<string, { status: string; result: string | null }> = {};
    for (const { subagent: s } of h.eventsOf("subagent.updated")) {
      const k = key(s);
      if (k !== null) calls[k] = { status: s.status, result: s.result };
    }
    return calls;
  };
  const calls = () => callsBy((s) => s.title);
  const roster = () =>
    h
      .eventsOf("provider_thread.updated")
      .findLast((e) => e.providerThread.id === thread.currentProviderThread().id)?.providerThread
      .pendingBackgroundTasks;
  const until = (check: () => boolean, label = "subagent calls") =>
    h.awaitMatchingEvent(check, label).pipe(Effect.asVoid);
  return {
    calls,
    call: (title: string) => calls()[title],
    callsById: () => callsBy((s) => s.nativeTaskRef?.nativeId ?? ""),
    roster,
    childTurn: (run: number) =>
      h.providerTurns().find((t) => t.nativeTurnRef?.nativeId === `${CHILD}:turn:${run}`)?.status,
    childBackground: () =>
      h
        .eventsOf("provider_thread.updated")
        .flatMap((e) =>
          e.providerThread.nativeThreadRef?.nativeId === CHILD
            ? [e.pendingBackgroundWork === true]
            : [],
        ),
    notifications: () =>
      h
        .eventsOf("turn_item.updated")
        .flatMap((e) => (e.turnItem.type === "notification" ? [e.turnItem] : [])),
    until,
    released: (...titles: ReadonlyArray<string>) =>
      until(
        () => titles.every((t) => settled(calls()[t]?.status)) && roster()?.length === 0,
        `${titles.join(", ")} released`,
      ),
  };
};
const advance = (duration: Duration.Input) =>
  Effect.gen(function* () {
    for (let i = 0; i < 10; i++) yield* Effect.yieldNow;
    yield* TestClock.adjust(duration);
  });
// One step past the grace: 45 silent seconds would make the adapter resubscribe.
const passGrace = advance("30 seconds");
const childSaid = (text: string, run = 1) => textEnded(`msg_child_${run}`, text, CHILD);
const childStep = (run: number) =>
  ev("session.step.started", {
    sessionID: CHILD,
    assistantMessageID: `msg_child_${run}`,
    agent: "general",
    model: defaultModel,
    started: 1,
  });
const running = (body: string) =>
  `${body}\n\nBackground work still running:\n- shell (sh_tests): npm test`;
const STARTED = running("TESTS_STARTED");
// The child goes idle with its own work running, and OpenCode reports it as running.
const reportedRunning = [
  ...launchedAndRunning,
  childSaid("TESTS_STARTED"),
  execOk(CHILD),
  execOk(),
  childReport("msg_report_1", STARTED, { state: "running" }),
];
const grandReport = (inboxID: string, text: string, o: ReportOpts = {}) =>
  subagentReport(inboxID, text, { child: GRAND, sid: CHILD, desc: "Grand", ...o });
// A report no call here waits for; it only opens the child's next busy period.
const grandReportAt = (label?: string) =>
  grandReport("msg_grand_report", "GRAND_OK", label === undefined ? {} : { label });
const grandMessage = {
  type: "synthetic",
  ...reportPayload("GRAND_OK", { child: GRAND, desc: "Grand" }),
};
const reportFrom = (inboxID: string, to: string, from: string) =>
  subagentReport(inboxID, "UNSEEN_OK", {
    child: from,
    sid: to,
    desc: "Unseen",
    tag: "background-result",
  });
const grandLine = `- subagent (General, sessionID: ${GRAND}): Grand`;
const callGrandAgain = (id: string, instructed: ReadonlyArray<ProviderReplayEntry> = []) => {
  const t = toolOf(CHILD, id);
  return [
    ev("session.tool.input.started", { ...t, name: "subagent" }),
    ev("session.tool.called", {
      ...t,
      name: "subagent",
      input: { description: "Grand", prompt: "again", background: true },
      executed: false,
    }),
    ev("session.tool.progress", { ...t, metadata: { sessionID: GRAND, status: "running" } }),
    ...req("session.update", { sessionID: GRAND, permissions: "<any>" }),
    ...instructed,
    returnedRunning(id, GRAND, CHILD),
  ];
};
// The child and its own background subagent both report while the grandchild's work runs.
const keptChain = [
  ...launchedAndRunning,
  ...subagentStart(CHILD, "call-grand", GRAND, "Grand"),
  returnedRunning("call-grand", GRAND, CHILD),
  execStart(GRAND),
  childSaid("CHILD_STARTED"),
  execOk(CHILD),
  execOk(),
  childReport("msg_report_1", running("CHILD_STARTED"), { state: "running" }),
  textEnded("msg_grand_1", "GRAND_STARTED", GRAND),
  execOk(GRAND),
  grandReport("msg_grand_report", running("GRAND_STARTED"), { state: "running" }),
  execStart(CHILD),
  childStep(2),
  childSaid("CHILD_WAITING", 2),
  execOk(CHILD),
  childReport("msg_report_2", running("CHILD_WAITING"), { state: "running" }),
];
const grandFailed = [
  execStart(GRAND),
  execFail({ type: "unknown", message: "Cursor stream aborted" }, GRAND),
];
const resubscribed = (active: Record<string, unknown>): ReadonlyArray<ProviderReplayEntry> => [
  { type: "runtime_exit", status: "success" },
  out("event.subscribe"),
  ...activeSeq(active),
  ...Object.keys(active).flatMap((sid) => openRequests([], [], sid)),
];
const idleRpc = (calls: number) => [
  ...Array.from({ length: calls }, () => out("rpc.call", "<any>")),
  ...Array.from({ length: calls }, () => reply("rpc.call", { output: null })),
];
const shellJobs = (sid: string) =>
  req("job.list", { sessionID: sid, kind: "shell", descendants: "true" }, { data: [] });
const jobsBelow = (
  ...jobs: ReadonlyArray<{ kind: string; status: string; childSessionID?: string }>
) => ({
  data: jobs.map((job, index) => ({ ...job, id: `job_${index}`, sessionID: CHILD })),
});
const subagentJob = (child: string, parent: string, id = `job_${child}`) => ({
  kind: "subagent",
  status: "running",
  childSessionID: child,
  id,
  sessionID: parent,
});
const grandJob = jobsBelow({ kind: "subagent", status: "running", childSessionID: GRAND });
const greatJob = { data: [subagentJob(GREAT, GRAND, "job_great")] };
const childShell = {
  kind: "shell",
  status: "running",
  id: "job_shell",
  shellID: "sh_tests",
  sessionID: CHILD,
  command: "sleep 600",
};
/** Both sessions' shell reads when OpenCode lists the child's shell, which may have died with an earlier server. */
const childShellReads = (alive: boolean) =>
  [SESSION, CHILD].flatMap((sid) => [
    ...req(
      "job.list",
      { sessionID: sid, kind: "shell", descendants: "true" },
      { data: [childShell] },
    ),
    ...(alive
      ? [
          ...req(
            "shell.get",
            { id: childShell.shellID },
            dirResp(shellInfo(childShell.shellID, { metadata: { sessionID: CHILD } })),
          ),
          ...shellOut("", 0),
        ]
      : [
          ...req(
            "shell.get",
            { id: childShell.shellID },
            {
              status: 404,
              body: { _tag: "ShellNotFoundError", id: childShell.shellID, message: "gone" },
            },
          ),
          // The first miss checks whether the child moved while the stream was down.
          ...(sid === SESSION
            ? reqData("session.get", { sessionID: CHILD }, sessionInfo({ id: CHILD }))
            : []),
        ]),
  ]);
const reconnectBelow = (
  active: Record<string, unknown>,
  listed: unknown,
  beforeJobs: ReadonlyArray<ProviderReplayEntry> = [],
  shellReads: ReadonlyArray<ProviderReplayEntry> = [...shellJobs(SESSION), ...shellJobs(CHILD)],
): ReadonlyArray<ProviderReplayEntry> => [
  { type: "runtime_exit", status: "success" },
  out("event.subscribe"),
  ...idleRpc(2),
  ...shellReads,
  ...activeSeq(active),
  ...beforeJobs,
  ...req("job.list", { sessionID: CHILD, descendants: "true" }, listed),
];
// Without grandJobs, the grandchild's own call has settled, so only the child's jobs are read.
const chainReconnect = (
  active: Record<string, unknown>,
  childJobs: unknown,
  grandJobs?: unknown,
): ReadonlyArray<ProviderReplayEntry> => [
  { type: "runtime_exit", status: "success" },
  out("event.subscribe"),
  ...idleRpc(3),
  ...shellJobs(SESSION),
  ...shellJobs(CHILD),
  ...shellJobs(GRAND),
  ...activeSeq(active),
  ...(grandJobs === undefined
    ? req("job.list", { sessionID: CHILD, descendants: "true" }, childJobs)
    : [
        out("job.list", { sessionID: CHILD, descendants: "true" }),
        out("job.list", { sessionID: GRAND, descendants: "true" }),
        reply("job.list", childJobs),
        reply("job.list", grandJobs),
      ]),
];
const watchedTurn = Effect.fn("watchedTurn")(function* (
  entries: ReadonlyArray<ProviderReplayEntry>,
  opts?: ResumedOpts,
) {
  const opened = yield* openResumed(entries, { processExit: Effect.never, ...opts });
  const turn = yield* opened.thread.startTurn("hi");
  return { ...opened, turn, w: watchCalls(opened) };
});
const settledChain = (entries: ReadonlyArray<ProviderReplayEntry>) =>
  Effect.gen(function* () {
    const { w } = yield* watchedTurn(entries);
    yield* w.released("Sleep", "Grand");
    assert.deepEqual(w.calls(), {
      Sleep: { status: "completed", result: "CHILD_WAITING" },
      Grand: { status: "completed", result: "GRAND_STARTED" },
    });
  });
const unseenGrandKept = [
  ...reportedRunning,
  ...reconnectBelow({ [GRAND]: { type: "running" } }, grandJob),
];
const unseenGreatKept = [
  ...keptChain,
  ...chainReconnect({ [GREAT]: { type: "running" } }, greatJob, greatJob),
];
const keptResult = { status: "completed", result: "TESTS_STARTED" };
const quietEnd = execOk(CHILD);
// An end T3 saw no answer for waits for OpenCode's report, which follows the end event.
const unseenEnd = execOk(CHILD, "end");
const childActive = resubscribed({ [CHILD]: { type: "running" } });
const grandError = grandReport("msg_grand_error", "Cursor stream aborted", { state: "error" });
const retried = [
  childSaid("CHILD_RETRIED", 3),
  execOk(CHILD),
  childReport("msg_report_3", running("CHILD_RETRIED"), { state: "running" }),
];
const wokenToRetry = [...grandFailed, grandError, execStart(CHILD), childStep(3), ...retried];
const heldTurn2Report = [
  ...unseenGrandKept,
  execStart(CHILD),
  childStep(2),
  execOk(GRAND),
  childSaid("CHILD_TURN2", 2),
  execOk(CHILD),
  // The parent wakes, and T3 holds its events until the continuation starts.
  execStart(),
  childReport("msg_report_2", `CHILD_TURN2\n\nBackground work still running:\n${grandLine}`, {
    state: "running",
  }),
  delivered("msg_report_2"),
];
// The grandchild reports done and the child running again; a reconnect then finds work below.
const grandDoneThenUnseen = (active: Record<string, unknown>, childJobs: unknown) => [
  ...keptChain,
  grandReport("msg_grand_done", "GRAND_DONE", { tag: "background-result" }),
  execStart(CHILD),
  childStep(3),
  childSaid("CHILD_WAITING_2", 3),
  execOk(CHILD),
  childReport("msg_report_3", running("CHILD_WAITING_2"), { state: "running" }),
  ...chainReconnect(active, childJobs),
];
// The kept child calls the subagent it started unseen again by its session.
const callsGrandAgain = [
  execStart(CHILD),
  childStep(2),
  ...callGrandAgain("call-grand", instructionsPut(GRAND)),
  childSaid("CHILD_AGAIN", 2),
  execOk(CHILD),
  childReport("msg_report_2", running("CHILD_AGAIN"), { state: "running" }),
];
const imgAttach = (hex: string, name: string, mimeType = "image/png") =>
  ChatImageAttachment.make({
    type: "image",
    id: ChatAttachmentId.make(`thread-opencode2-adapter-${hex}-1234-1234-1234-123456789abc`),
    name,
    mimeType,
    sizeBytes: 4,
  });
const setMcpSession = (
  mcp: McpProviderSessions.McpProviderSessions["Service"],
  tools?: Parameters<typeof mcp.set>[0]["tools"],
) =>
  mcp.set({
    environmentId: EnvironmentId.make("environment:opencode2-adapter"),
    threadId,
    providerSessionId: "mcp:opencode2-adapter",
    providerInstanceId: instanceId,
    endpoint: "http://127.0.0.1:3773/mcp",
    authorizationHeader: "Bearer thread-credential",
    browserToolsAvailable: false,
    ...(tools ? { tools } : {}),
  });

it.layer(testLayer)("OpenCode2 adapter", (it) => {
  it.effect("switches model and variant when changed", () =>
    Effect.gen(function* () {
      const { thread } = yield* openResumed([
        ...req("session.switchModel", {
          sessionID: SESSION,
          model: { providerID: "openrouter", id: "deepseek/deepseek-v4-flash", variant: "high" },
        }),
        ...promptSeq(),
        execOk(),
      ]);
      assert.deepEqual(thread.currentProviderThread().nativeMetadata?.modelSelection, {
        ...bigPickle,
        options: [{ id: "variant", value: "default" }],
      });
      assert.isUndefined(bigPickle.options);
      assert.equal(
        (yield* thread.turn("hi", {
          modelSelection: {
            instanceId,
            model: "openrouter/deepseek/deepseek-v4-flash",
            options: [{ id: "variant", value: "high" }],
          },
        })).terminal.status,
        "completed",
      );
    }),
  );

  it.effect("denies edits outside the plan directory in plan mode and lifts it after", () =>
    Effect.gen(function* () {
      const planPaths = [
        ...buildPaths,
        rule("edit", "/home/.opencode/plan/*", "allow"),
        rule("external_directory", "/home/.opencode/plan/*", "allow"),
      ];
      const planRules = [
        rule("*", "*", "allow"),
        rule("edit", "*", "deny"),
        ...planPaths,
        ...mcpRules,
      ];
      const planAgents = {
        ...agentList,
        data: [
          ...agentList.data,
          {
            id: "plan",
            name: "Plan",
            request: { settings: {}, headers: {}, body: {} },
            description: "Plan.",
            mode: "primary",
            hidden: false,
            permissions: [
              rule("*", "*", "allow"),
              rule("external_directory", "*", "ask"),
              ...buildPaths,
              rule("edit", "*", "deny"),
              ...planPaths.slice(buildPaths.length),
            ],
          },
        ],
      };
      const harness = yield* openHarness([
        ...opening,
        ...req("agent.list", "<any>", planAgents),
        ...reqData(
          "session.create",
          { location: { directory: WORK }, model: "<any>", permissions: planRules },
          sessionInfo({ permissions: planRules }),
        ),
        ...req("session.switchAgent", { sessionID: SESSION, agent: "plan" }),
        ...withInstructions([
          ...promptSeq(),
          execOk(),
          ...reqData(
            "session.get",
            { sessionID: SESSION },
            sessionInfo({ permissions: planRules }),
          ),
          ...req("session.update", { sessionID: SESSION, permissions: t3Rules }),
          ...req("session.switchAgent", { sessionID: SESSION, agent: "build" }),
          ...promptSeq(),
          execOk(),
        ]),
      ]);
      const planPolicy = {
        runtimeMode: "full-access" as const,
        interactionMode: "plan" as const,
        cwd: WORK,
      };
      const thread = yield* harness.ensureThread({
        threadId,
        title: TITLE,
        modelSelection: bigPickle,
        runtimePolicy: planPolicy,
      });
      assert.equal(
        (yield* thread.turn("plan", { runtimePolicy: planPolicy })).terminal.status,
        "completed",
      );
      yield* harness.session.resumeThread({
        providerThread: thread.currentProviderThread(),
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      });
      assert.equal(
        (yield* thread.turn("build", { runtimePolicy: policy() })).terminal.status,
        "completed",
      );
    }),
  );

  // regression: #68991
  it.effect("keeps a row per call when turns and threads repeat a model's call ID", () =>
    Effect.gen(function* () {
      const OTHER = "ses_other00000000000000000000";
      const create = (id: string) => [
        ...reqData("session.create", "<any>", sessionInfo({ id })),
        ...instructionsPut(id),
      ];
      const run = (sid: string) => [
        ...promptSeq("<any>", undefined, sid),
        execStart(sid),
        ...toolOk("functions.shell:0", "shell", { command: "echo hi" }, [], {}, false, sid),
        execOk(sid),
      ];
      const harness = yield* openHarness([
        ...opening,
        ...create(SESSION),
        ...run(SESSION),
        ...run(SESSION),
        ...create(OTHER),
        ...run(OTHER),
      ]);
      const ensure = (id: ThreadId) =>
        harness.ensureThread({
          threadId: id,
          title: TITLE,
          modelSelection: bigPickle,
          runtimePolicy: policy(),
        });
      const first = yield* ensure(threadId);
      yield* first.turn("hi");
      yield* first.turn("again");
      const second = yield* ensure(ThreadId.make("thread:opencode2-adapter:other"));
      yield* second.turn("hi");
      const calls = harness
        .eventsOf("turn_item.updated")
        .flatMap(({ turnItem }) =>
          turnItem.type === "command_execution" && turnItem.status === "completed"
            ? [turnItem.id]
            : [],
        );
      assert.lengthOf(calls, 3);
      assert.lengthOf(new Set(calls), 3);
    }),
  );

  it.effect("omits unlisted catalog variants and preserves first-line prompt indentation", () =>
    Effect.gen(function* () {
      const fragment = '    if ready:\n        print("go")';
      const { thread } = yield* openResumed([...promptSeq(fragment), execOk()]);
      assert.equal(
        (yield* thread.turn(`\n${fragment}\n`, {
          modelSelection: { ...bigPickle, options: [{ id: "variant", value: "medium" }] },
        })).terminal.status,
        "completed",
      );
    }),
  );

  it.effect("resumes empty prompt and settles turns on their starting provider thread", () =>
    Effect.gen(function* () {
      const { harness, thread, session } = yield* openResumed([
        ...promptSeq(""),
        execOk(),
        ...promptSeq(),
        execOk(),
      ]);
      const base = {
        appThread: thread.appThread,
        threadId,
        modelSelection: bigPickle,
        runtimePolicy: policy(),
      };
      yield* session.resumeTurn!({
        ...base,
        runId: RunId.make("run:r"),
        runOrdinal: 1,
        providerTurnOrdinal: 1,
        attemptId: RunAttemptId.make("att:r"),
        rootNodeId: NodeId.make("node:r"),
        providerThread: thread.currentProviderThread(),
        messageId: MessageId.make("msg:r"),
      });
      assert.equal(
        (yield* harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 1)).status,
        "completed",
      );
      const forkedRow = {
        ...thread.currentProviderThread(),
        id: ProviderThreadId.make("provider-thread:opencode2-adapter:forked-run-row"),
      };
      yield* session.startTurn({
        ...base,
        runId: RunId.make("run:f"),
        runOrdinal: 2,
        providerTurnOrdinal: 2,
        attemptId: RunAttemptId.make("att:f"),
        rootNodeId: NodeId.make("node:f"),
        providerThread: forkedRow,
        message: AdapterHarness.turnMessage("hi"),
      });
      assert.equal(
        (yield* harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 2)).providerThreadId,
        forkedRow.id,
      );
    }),
  );

  // OpenCode types an empty balance as provider.quota (HTTP 402); usage windows arrive as 429.
  it.effect.each([
    [
      "provider_error",
      { type: "provider.quota", message: "Insufficient account funds", status: 402 },
      undefined,
    ],
    [
      "usage_limit",
      {
        type: "provider.quota",
        message: "Subscription quota exceeded.",
        status: 429,
        response: {
          body: JSON.stringify({
            type: "error",
            error: { type: "GoUsageLimitError", message: "Subscription quota exceeded." },
          }),
        },
      },
      undefined,
    ],
    [
      "usage_limit",
      {
        type: "provider.quota",
        message: "The usage limit has been reached",
        status: 429,
        response: {
          body: JSON.stringify({
            error: { type: "usage_limit_reached", resets_at: 1793114741, resets_in_seconds: 222 },
          }),
        },
      },
      "2026-10-27T15:25:41.000Z",
    ],
    [
      "usage_limit",
      { type: "provider.rate-limit", message: "Rate limit exceeded.", status: 429 },
      undefined,
    ],
    [
      "provider_error",
      {
        type: "provider.rate-limit",
        message: "The inference service is overloaded. Please try again later.",
        status: 429,
        response: { body: JSON.stringify({ error: { type: "server_error" } }) },
      },
      undefined,
    ],
  ] as const)("classifies quota/rate-limit failure as %s", ([failureClass, error, resetAt]) =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq(),
        retryEv(2, 2_000, error),
        execFail(error),
      ]);
      const { terminal } = yield* thread.turn("hi");
      assert.equal(terminal.status, "failed");
      assert.deepInclude(terminal.failure, {
        class: failureClass,
        message: error.message,
        code: error.type,
      });
      assert.equal(terminal.failure?.resetAt, resetAt);
      assert.equal(errorItems(harness)[0]?.failure?.class, failureClass);
    }),
  );

  it.effect("parses weekly limit resetAt and ends unknown interrupt reasons", () =>
    Effect.gen(function* () {
      const weekly =
        "You've hit your weekly limit · resets 9pm (Europe/Paris) Resets at 2026-11-02T20:00:00.000Z.";
      const { thread } = yield* openResumed([
        ...promptSeq(),
        execFail({ type: "provider.unknown", message: weekly }),
        ...promptSeq(),
        execInt(SESSION, { reason: "budget" }),
      ]);
      assert.deepEqual((yield* thread.turn("hi")).terminal.failure, {
        class: "usage_limit",
        code: "provider.unknown",
        message: weekly,
        retryable: null,
        resetAt: "2026-11-02T20:00:00.000Z",
      });
      assert.equal((yield* thread.turn("hi")).terminal.status, "interrupted");
    }),
  );

  it.effect("stops running turns on an external server when the session closes", () =>
    Effect.gen(function* () {
      const { thread } = yield* openResumed([...promptSeq(), ...interruptSeq()], {
        external: true,
      });
      yield* thread.startTurn("hi");
    }),
  );

  it.effect.each([false, "failed", "burst", "thread", "poll", "stream"] as const)(
    "tracks native background shells after turn settlement (stop=%s)",
    (stop) =>
      Effect.gen(function* () {
        const stopped = stop === "thread" || stop === "poll";
        const shellID = "sh_background";
        const streamShell = shellInfo(shellID, { command: "echo retained" });
        const gate = makeProviderReplayGate(["shell-exit"]);
        const { harness, thread, session } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...toolOk(
              "call-shell",
              "shell",
              { command: "echo retained", background: true },
              [{ type: "text", text: "Launched" }],
              { shellID },
            ),
            ...shellOut("retained\n", 9),
            ...(stop === "poll" ? req("shell.output", "<any>", "<hang>") : []),
            ...(stop === "stream"
              ? [
                  { type: "runtime_exit", status: "success" } as const,
                  out("event.subscribe"),
                  ...req("shell.list", "<any>", dirResp([streamShell])),
                  ...req("shell.get", { id: shellID }, dirResp(streamShell)),
                  ...shellOut("reconnected\n", 21, 21, { id: shellID, cursor: "9" }),
                  ...activeSeq({ [SESSION]: { type: "running" } }),
                  ...msgList(
                    [
                      {
                        id: "msg_assistant",
                        time: { created: 2 },
                        type: "assistant",
                        agent: "build",
                        model: defaultModel,
                        content: [
                          {
                            type: "tool",
                            id: "call-shell",
                            name: "shell",
                            executed: false,
                            state: {
                              status: "completed",
                              input: { command: "echo retained", background: true },
                              content: [{ type: "text", text: "Launched" }],
                              metadata: { shellID },
                            },
                            time: { created: 2, ran: 2, completed: 2 },
                          },
                        ],
                        finish: "stop",
                      },
                      userMsg(PROMPT_ID, "hi"),
                    ],
                    { limit: "50" },
                  ),
                  ...openRequests(),
                ]
              : []),
            execOk(),
            ...(stop === "stream"
              ? shellOut("polled\n", 28, 28, { id: shellID, cursor: "21" })
              : []),
            ...(stopped
              ? []
              : [
                  ev(
                    "shell.exited",
                    { id: shellID, exit: stop === "failed" ? 7 : 0, status: "exited" },
                    "shell-exit",
                  ),
                ]),
            ...(stop === "burst"
              ? Array.from({ length: 5 }, (_, p) =>
                  shellOut(
                    p === 4 ? "x".repeat(65519) + "FINAL DIAGNOSTIC\n" : "x".repeat(65536),
                    9 + (p + 1) * 65536,
                    9 + 5 * 65536,
                    { cursor: String(9 + p * 65536) },
                  ),
                ).flat()
              : stop === "stream"
                ? shellOut("done\n", 33, 33, { id: shellID, cursor: "28" })
                : shellOut("", 9)),
            ...(stopped
              ? [
                  out("shell.remove", { id: shellID, "location[directory]": WORK }),
                  ev("shell.exited", { id: shellID, exit: 143, status: "exited" }),
                  reply("shell.remove", null),
                ]
              : []),
          ],
          { replayGate: gate, ...(stop === "stream" ? { version: "2.2.1" as const } : {}) },
        );
        const turn = yield* thread.startTurn("hi");
        if (stop === "poll") {
          yield* harness.awaitEventOf(
            "turn_item.updated",
            (e) => e.turnItem.type === "command_execution" && e.turnItem.output === "retained\n",
          );
          yield* TestClock.adjust("2 seconds");
        }
        yield* turn.awaitTerminal();
        const commandItemsOf = () =>
          harness
            .eventsOf("turn_item.updated")
            .flatMap((e) => (e.turnItem.type === "command_execution" ? [e.turnItem] : []));
        const commandCountAtLaunch = commandItemsOf().length;
        const pt = thread.currentProviderThread();
        assert.isTrue(yield* session.hasPendingBackgroundWorkForThread!(pt));
        const initialShell = pt.pendingBackgroundTasks?.find((t) => t.taskId === shellID);
        assert.isDefined(initialShell);
        assert.isUndefined(initialShell?.awaited);
        for (const awaited of [true, false, true]) {
          const seen = new Set(harness.events());
          assert.deepEqual(
            yield* session.awaitBackgroundTasks!({
              providerThread: pt,
              taskIds: [shellID, shellID, "sh_unknown"],
              awaited,
            }),
            { matched: [shellID] },
          );
          yield* harness.awaitEventOf(
            "provider_thread.updated",
            (e) =>
              !seen.has(e) &&
              e.providerThread.pendingBackgroundTasks?.some(
                (t) => t.taskId === shellID && (t.awaited === true) === awaited,
              ) === true,
          );
        }
        assert.deepEqual(
          yield* session.awaitBackgroundTasks!({
            providerThread: {
              ...pt,
              nativeThreadRef: {
                driver: OPENCODE_PROVIDER,
                nativeId: "ses_foreign",
                strength: "strong",
              },
            },
            taskIds: [shellID],
            awaited: false,
          }),
          { matched: [] },
        );
        const seen = new Set(harness.events());
        if (stop === "stream") {
          yield* TestClock.adjust("2 seconds");
          yield* harness.awaitEventOf("command_output.delta", (e) => e.chunk === "polled\n");
          gate.release("shell-exit");
        } else if (stop === "thread") yield* turn.interrupt({ requestRuntimeRestart: true });
        else if (stopped) yield* session.stopTask!({ providerThread: pt, taskId: shellID });
        else gate.release("shell-exit");
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => !seen.has(e) && e.providerThread.pendingBackgroundTasks?.length === 0,
        );
        assert.isFalse(yield* session.hasPendingBackgroundWorkForThread!(pt));
        assert.deepEqual(
          yield* session.awaitBackgroundTasks!({
            providerThread: pt,
            taskIds: [shellID],
            awaited: true,
          }),
          { matched: [] },
        );
        const commandItems = commandItemsOf();
        const finalCommand = commandItems.at(-1);
        // Polling and reconnect add no running command snapshots; only settlement writes another row.
        assert.equal(commandItems.length, commandCountAtLaunch + 1);
        // One running row stores output so the wire flags it fetchable for detail-only views.
        assert.lengthOf(
          commandItems.filter((i) => i.status === "running" && i.output !== undefined),
          1,
        );
        assert.deepEqual(
          harness.eventsOf("command_output.delta").map((d) => ({
            threadId: d.threadId,
            itemId: d.itemId,
            chunk: d.chunk,
            replace: d.replace,
          })),
          (stop === "stream" ? ["retained\n", "reconnected\n", "polled\n"] : ["retained\n"]).map(
            (chunk, index) => ({
              threadId,
              itemId: finalCommand?.id,
              chunk,
              replace: index === 0 ? true : undefined,
            }),
          ),
        );
        assert.deepInclude(finalCommand, {
          type: "command_execution",
          status: stopped ? "interrupted" : stop === "failed" ? "failed" : "completed",
          ...(stop === "failed" ? { exitCode: 7 } : {}),
          output:
            stop === "burst"
              ? "x".repeat(262127) + "FINAL DIAGNOSTIC\n"
              : stop === "stream"
                ? "retained\nreconnected\npolled\ndone\n"
                : "retained\n",
        });
        assert.isFalse(harness.turnItems().some((i) => i.type === "subagent"));
      }),
  );

  it.effect.each(["shell", "job", "fallback", "settled", "exited"] as const)(
    "recovers only owned native shells using %s inventory",
    (discovery) =>
      Effect.gen(function* () {
        const awaited = discovery === "job";
        const idAllocator = yield* IdAllocator.IdAllocatorV2;
        const id = "sh_recovered";
        const info = shellInfo(id, {
          status: discovery === "settled" ? "exited" : "running",
          ...(discovery === "settled" ? { exit: 0 } : {}),
        });
        const inventory: Array<ProviderReplayEntry> = [
          ...(discovery === "shell"
            ? []
            : req(
                "job.list",
                { sessionID: SESSION, kind: "shell", descendants: "true" },
                discovery === "fallback"
                  ? { status: 404, body: {} }
                  : {
                      data: [
                        {
                          kind: "shell",
                          shellID: id,
                          sessionID: awaited ? "ses_descendant" : SESSION,
                          command: info.command,
                          status: discovery === "settled" ? "completed" : "running",
                        },
                      ],
                    },
              )),
          ...(discovery === "shell" || discovery === "fallback"
            ? req(
                "shell.list",
                "<any>",
                dirResp([info, shellInfo("sh_other", { metadata: { sessionID: "ses_other" } })]),
              )
            : []),
          ...req("shell.get", { id }, dirResp(info)),
          ...shellOut("retained", 8, 8, { id, cursor: "0" }),
        ];
        const gate = makeProviderReplayGate(["recovered-exit"]);
        const { harness, thread, session } = yield* openResumed(
          discovery === "settled"
            ? []
            : [
                ...(discovery === "exited"
                  ? [ev("shell.exited", { id, exit: 0, status: "exited" }, "recovered-exit")]
                  : []),
                ...shellOut(
                  discovery === "exited" ? " finished" : "",
                  discovery === "exited" ? 17 : 8,
                  discovery === "exited" ? 17 : 8,
                  { id, cursor: "8" },
                ),
                ...(discovery === "exited"
                  ? reqData(
                      "session.get",
                      { sessionID: SESSION },
                      sessionInfo({ permissions: externalT3Rules }),
                    )
                  : req("shell.remove", { id })),
              ],
          {
            version: discovery === "shell" ? "2.2.1" : "2.2.6",
            shellRecovery: inventory,
            external: true,
            ...(awaited
              ? {
                  lastRunOrdinal: 7,
                  pendingBackgroundTasks: [
                    {
                      taskId: id,
                      kind: "command" as const,
                      description: info.command,
                      awaited: true,
                    },
                  ],
                }
              : {}),
            replayGate: gate,
          },
        );
        const pt = thread.currentProviderThread();
        assert.deepEqual(
          pt.pendingBackgroundTasks ?? [],
          discovery === "settled"
            ? []
            : [
                {
                  taskId: id,
                  kind: "command",
                  description: info.command,
                  ...(awaited ? { awaited: true } : {}),
                },
              ],
        );
        assert.equal(
          yield* session.hasPendingBackgroundWorkForThread!(pt),
          discovery !== "settled",
        );
        yield* session.stopTask!({ providerThread: pt, taskId: "sh_other" });
        if (discovery === "exited") gate.release("recovered-exit");
        else yield* session.stopTask!({ providerThread: pt, taskId: id });
        yield* harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "command_execution" && e.turnItem.status !== "running",
        );
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.sessionScoped === true && e.providerThread.pendingBackgroundTasks?.length === 0,
        );
        assert.isFalse(yield* session.hasPendingBackgroundWorkForThread!(pt));
        const cmds = harness
          .eventsOf("turn_item.updated")
          .flatMap((e) => (e.turnItem.type === "command_execution" ? [e.turnItem] : []));
        assert.equal(
          cmds.at(-1)?.status,
          discovery === "settled" || discovery === "exited" ? "completed" : "interrupted",
        );
        if (discovery === "exited") {
          // A model change resumes the live session, maybe before the server stored that end.
          assert.lengthOf(pt.pendingBackgroundTasks ?? [], 1);
          const resumed = yield* session.resumeThread({ providerThread: pt });
          assert.deepEqual(resumed.pendingBackgroundTasks, []);
        }
        assert.equal(
          cmds.at(-1)?.output,
          discovery === "exited" ? "retained finished" : "retained",
        );
        assert.equal(cmds.at(-1)?.id, cmds[0]?.id);
        assert.isTrue(
          cmds.every(
            (c) => c.runId === (awaited ? idAllocator.derive.run({ threadId, ordinal: 7 }) : null),
          ),
        );
        const deltas = harness.eventsOf("command_output.delta").map((d) => ({
          threadId: d.threadId,
          itemId: d.itemId,
          chunk: d.chunk,
          replace: d.replace,
        }));
        assert.deepEqual(
          deltas,
          discovery === "settled"
            ? []
            : [
                {
                  threadId: cmds[0]!.threadId,
                  itemId: cmds[0]!.id,
                  chunk: "retained",
                  replace: true,
                },
              ],
        );
      }),
  );

  it.effect("recovers and stops shells launched on either side of a missed session move", () =>
    Effect.gen(function* () {
      const id = "sh_moved";
      const before = { id: "sh_original", "location[directory]": WORK };
      const moved = "/work/opencode2-moved";
      const target = { id, "location[directory]": moved };
      const info = shellInfo(id, { cwd: moved });
      const { harness, session, thread } = yield* openResumed(
        [
          ...promptSeq(),
          execOk(),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...req("rpc.call", "<any>", { output: null }),
          ...reqData(
            "job.list",
            { kind: "shell" },
            [id, before.id].map((shellID) => ({
              kind: "shell",
              shellID,
              sessionID: SESSION,
              command: info.command,
              status: "running",
            })),
          ),
          ...req(
            "shell.get",
            { id, "location[directory]": WORK },
            {
              status: 404,
              body: { _tag: "ShellNotFoundError", id, message: "Not found" },
            },
          ),
          ...reqData(
            "session.get",
            { sessionID: SESSION },
            sessionInfo({ location: { directory: moved } }),
          ),
          ...req("shell.get", target, { location: { directory: moved }, data: info }),
          ...shellOut("ready", 5, 5, target),
          ...req("shell.get", before, dirResp(shellInfo(before.id))),
          ...shellOut("old", 3, 3, before),
          ...activeSeq(),
          ...shellOut("", 5, 5, { ...target, cursor: "5" }),
          ...req("shell.remove", target),
          ...shellOut("", 3, 3, { ...before, cursor: "3" }),
          ...req("shell.remove", before),
        ],
        { version: "2.2.6", processExit: Effect.never },
      );
      yield* thread.turn("hi");
      const { providerThread } = yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) => event.providerThread.pendingBackgroundTasks?.length === 2,
      );
      yield* session.stopTask!({ providerThread, taskId: id });
      yield* session.stopTask!({ providerThread, taskId: before.id });
      assert.isFalse(yield* session.hasPendingBackgroundWorkForThread!(providerThread));
    }),
  );

  it.effect.each(["remove", "lookup", "timeout"] as const)(
    "continues recovering and stopping native work when shell %s fails",
    (failure) =>
      Effect.gen(function* () {
        const ids = ["sh_unreachable", "sh_stoppable"] as const;
        const zOut = (id: string) => shellOut("", 0, 0, { id });
        const gate = makeProviderReplayGate(["recovery-pending", "polled"]);
        const recovery = yield* openResumed(
          [
            ...bgLaunch(CHILD),
            ...zOut(ids[0]),
            ...req(
              "shell.remove",
              { id: ids[0] },
              failure === "remove" ? { status: 500, body: {} } : null,
            ),
            ...zOut(ids[1]),
            ...req("shell.remove", { id: ids[1] }),
            ...interruptSeq(CHILD),
            ...interruptSeq(SESSION),
            execInt(),
            ...(failure === "remove"
              ? [...zOut(ids[0]), ...req("shell.remove", { id: ids[0] })]
              : []),
          ],
          {
            version: "2.2.1",
            replayGate: gate,
            shellRecovery: [
              ...req("shell.list", "<any>", dirResp(ids.map((id) => shellInfo(id)))),
              ...(failure === "timeout"
                ? [
                    ...req("shell.get", { id: ids[0] }, "<hang>"),
                    ev(
                      "session.execution.succeeded",
                      { sessionID: "ses_unrelated" },
                      "recovery-pending",
                    ),
                    ...ids.map((id) => out("shell.output", { id })),
                    ...ids.map(() =>
                      reply(
                        "shell.output",
                        dirResp({ output: "", cursor: 0, size: 0, truncated: false }),
                      ),
                    ),
                    ev("session.execution.succeeded", { sessionID: "ses_unrelated" }, "polled"),
                  ]
                : ids.flatMap((id) => [
                    ...req(
                      "shell.get",
                      { id },
                      id === ids[0] && failure === "lookup"
                        ? { status: 500, body: {} }
                        : dirResp(shellInfo(id)),
                    ),
                    ...(id === ids[0] && failure === "lookup" ? [] : zOut(id)),
                  ])),
            ],
          },
        ).pipe(Effect.forkScoped);
        if (failure === "timeout") {
          yield* Effect.promise(() => gate.waitForReached("recovery-pending"));
          yield* TestClock.adjust("5 seconds");
        }
        const { harness, thread, session } = yield* Fiber.join(recovery);
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.pendingBackgroundTasks?.length === 2,
        );
        assert.sameMembers(
          harness
            .turnItems()
            .flatMap((i) => (i.type === "command_execution" ? [i.nativeItemRef?.nativeId] : [])),
          [...ids],
        );
        if (failure === "timeout") {
          gate.release("recovery-pending");
          yield* Effect.promise(() => gate.waitForReached("polled"));
          gate.release("polled");
        }
        const turn = yield* thread.startTurn("hi");
        yield* harness.awaitEventOf("subagent.updated", (e) => e.subagent.childThreadId !== null);
        yield* turn.interrupt({ requestRuntimeRestart: true });
        assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
        const pt = thread.currentProviderThread();
        assert.equal(yield* session.hasPendingBackgroundWorkForThread!(pt), failure === "remove");
        const isTaskRunning = yield* session.backgroundTaskProbeAfterStop!(pt);
        assert.equal(isTaskRunning(ids[0]), failure === "remove");
        assert.isFalse(isTaskRunning(ids[1]));
        if (failure === "remove") yield* session.stopTask!({ providerThread: pt, taskId: ids[0] });
        assert.isFalse(yield* session.hasPendingBackgroundWorkForThread!(pt));
      }),
  );

  it.effect.each([false, true])(
    "handles background subagents on interrupt (userStop=%s)",
    (userStop) =>
      Effect.gen(function* () {
        const { harness, thread, session } = yield* openResumed([
          ...bgLaunch(CHILD),
          ...(userStop ? interruptSeq(CHILD) : []),
          ...interruptSeq(SESSION),
          execInt(),
        ]);
        const mcp = yield* McpProviderSessions.McpProviderSessions;
        yield* Effect.addFinalizer(() => mcp.clear(threadId));
        const turn = yield* thread.startTurn("hi");
        yield* harness.awaitEventOf("subagent.updated", (e) => e.subagent.childThreadId !== null);
        const childResult = { message: "Child note" };
        if (!userStop)
          yield* mcp.recordToolResult(threadId, "send_to_user", childResult, {
            sentMessage: childResult.message,
          });
        yield* turn.interrupt(userStop ? { requestRuntimeRestart: true } : {});
        const terminal = yield* turn.awaitTerminal();
        assert.equal(terminal.status, "interrupted");
        assert.equal(terminal.childTurnsContinue === true, !userStop);
        assert.equal(yield* session.hasPendingBackgroundWork!, !userStop);
        if (!userStop)
          assert.deepEqual(yield* mcp.takeToolResult(threadId, "send_to_user", childResult), {
            sentMessage: childResult.message,
          });
      }),
  );

  // regression: #66825
  it.effect.each([
    {
      work: "subagent",
      called: [],
      launch: [
        ...subagentStart(SESSION, "call-background", CHILD, "Sleep"),
        returnedRunning(),
        execStart(CHILD),
      ],
      stop: interruptSeq(CHILD),
      after: [execInt(CHILD), ...stoppedWake],
    },
    {
      work: "subagent, called before Stop,",
      called: subagentStart(SESSION, "call-background", CHILD, "Sleep").slice(0, 2),
      launch: [
        ...subagentStart(SESSION, "call-background", CHILD, "Sleep").slice(2),
        returnedRunning(),
        execStart(CHILD),
      ],
      stop: interruptSeq(CHILD),
      after: [execInt(CHILD), ...stoppedWake],
    },
    {
      work: "subagent that already reported",
      called: [],
      launch: [
        ...subagentStart(SESSION, "call-background", CHILD, "Sleep"),
        returnedRunning(),
        execStart(CHILD),
        execOk(CHILD),
        subagentReport("msg_report", "CHILD_OK"),
      ],
      stop: [],
      after: [execStart(), ...interruptSeq(), execInt()],
    },
    {
      work: "pair of shells",
      called: [],
      launch: ["sh_one", "sh_two"].flatMap((id) => [
        ...toolOk(
          `call-${id}`,
          "shell",
          { command: "sleep 600", background: true },
          [{ type: "text", text: "Launched" }],
          { shellID: id },
        ),
        ...shellOut("", 0),
      ]),
      // Both removals go out before either is answered.
      stop: [
        out("shell.output", "<any>"),
        out("shell.output", "<any>"),
        reply("shell.output", dirResp({ output: "", cursor: 0, size: 0, truncated: false })),
        reply("shell.output", dirResp({ output: "", cursor: 0, size: 0, truncated: false })),
        out("shell.remove", { id: "sh_one", "location[directory]": WORK }),
        out("shell.remove", { id: "sh_two", "location[directory]": WORK }),
        reply("shell.remove", null),
        reply("shell.remove", null),
      ],
      after: [],
    },
  ])(
    "stops a background $work launched while Stop is in flight",
    ({ called, launch, stop, after }) =>
      Effect.gen(function* () {
        const offered: Array<string | null> = [];
        const gate = makeProviderReplayGate(["settled"]);
        const { harness, thread, session } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...called,
            out("session.interrupt", { sessionID: SESSION }),
            ...launch,
            reply("session.interrupt", { interrupted: true }),
            execInt(),
            ...stop,
            ...after,
            ev("session.usage.updated", { sessionID: SESSION }, "settled"),
            ...promptSeq(),
            execStart(),
            execOk(),
          ],
          { replayGate: gate },
        ).pipe(offerLayer((request) => Effect.sync(() => void offered.push(request.detail))));
        const turn = yield* thread.startTurn("hi");
        yield* turn.awaitStarted();
        if (called.length > 0)
          yield* harness.awaitEventOf("subagent.updated", (e) => e.subagent.title === "Sleep");
        yield* turn.interrupt({ requestRuntimeRestart: true });
        const terminal = yield* turn.awaitTerminal();
        assert.equal(terminal.status, "interrupted");
        assert.isUndefined(terminal.childTurnsContinue);
        const events = harness.events();
        const recordedEnd = events.findIndex(
          (e) =>
            e.type === "provider_turn.updated" &&
            e.providerTurn.runAttemptId !== null &&
            e.providerTurn.status === "interrupted",
        );
        assert.isAtLeast(recordedEnd, 0);
        // Slow cleanup must not extend the recorded turn.
        assert.isFalse(
          events
            .slice(0, recordedEnd)
            .some(
              (e) =>
                (e.type === "subagent.updated" && e.subagent.status === "interrupted") ||
                (e.type === "turn_item.updated" &&
                  e.turnItem.type === "command_execution" &&
                  e.turnItem.status === "interrupted"),
            ),
        );
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("settled")));
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
        gate.release("settled");
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
        assert.deepEqual(offered, []);
      }),
  );

  it.effect("updates a running background subagent's policy on mode change", () =>
    Effect.gen(function* () {
      const { thread } = yield* openResumed([
        ...bgLaunch(CHILD),
        execOk(),
        ...req("agent.list", "<any>", agentList),
        ...req("session.update", { sessionID: SESSION, permissions: supervisedRules }),
        ...req("session.update", {
          sessionID: CHILD,
          permissions: [...supervisedRules.slice(0, 3), ...mcpRules],
        }),
        ...promptSeq(),
        execOk(),
      ]);
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      assert.equal(
        (yield* thread.turn("hi", { runtimePolicy: policy("approval-required") })).terminal.status,
        "completed",
      );
    }),
  );

  it.effect(
    "settles a failed background subagent and keeps child status routed through parent run",
    () =>
      Effect.gen(function* () {
        const ids = yield* IdAllocator.IdAllocatorV2;
        const childPtId = ids.derive.providerThread({
          driver: OPENCODE_PROVIDER,
          nativeThreadId: CHILD,
          providerInstanceId: instanceId,
        });
        const gate = makeProviderReplayGate(["settled"]);
        const offer =
          yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { harness, thread, session } = yield* openResumed(
          [
            ...launchedAndRunning,
            execOk(),
            execFail({ type: "provider.quota", message: "Rate limit." }, CHILD),
            ev("session.usage.updated", { sessionID: SESSION }, "settled"),
            subagentReport("msg_report", "Rate limit.", { state: "error" }),
            execStart(),
            delivered("msg_report"),
          ],
          { replayGate: gate },
        ).pipe(offerLayer((request) => Deferred.succeed(offer, request).pipe(Effect.asVoid)));
        yield* thread.startTurn("hi");
        const failed = yield* harness.awaitEventOf(
          "subagent.updated",
          (e) => e.subagent.title === "Sleep" && e.subagent.status === "failed",
        );
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) =>
            e.providerThread.id === thread.currentProviderThread().id &&
            e.providerThread.pendingBackgroundTasks?.length === 0,
        );
        const childUpdates = harness
          .eventsOf("provider_thread.updated")
          .filter(
            (e) => e.providerThread.id === childPtId && e.providerThread.ownerNodeId !== null,
          );
        assert.includeMembers(
          childUpdates.map((e) => e.providerThread.status),
          ["active", "idle"],
        );
        assert.isFalse(childUpdates.some((e) => e.sessionScoped === true));
        assert.isFalse(
          yield* session.hasPendingBackgroundWorkForThread!(thread.currentProviderThread()),
        );
        assert.isNotNull(failed.subagent.childThreadId);
        gate.release("settled");
        assert.deepInclude((yield* Deferred.await(offer)).notification, {
          summary: 'Subagent "Sleep" failed',
          source: { kind: "subagent", childThreadId: failed.subagent.childThreadId },
        });
      }),
  );

  it.effect("keeps an idle subagent pending from its shell's exit until the shell's report", () =>
    Effect.gen(function* () {
      const ids = yield* IdAllocator.IdAllocatorV2;
      const childPtId = ids.derive.providerThread({
        driver: OPENCODE_PROVIDER,
        nativeThreadId: CHILD,
        providerInstanceId: instanceId,
      });
      const { harness, thread } = yield* openResumed([
        ...launchedAndRunning,
        execOk(),
        ...toolOk(
          "call-shell",
          "shell",
          { command: "sleep 90", background: true },
          [{ type: "text", text: "Launched" }],
          { shellID: "sh_child" },
          false,
          CHILD,
        ),
        ...shellOut("", 0),
        execOk(CHILD),
        ev("shell.exited", { id: "sh_child", exit: 0, status: "exited" }),
        ...shellOut("", 0),
        ev("session.inbox.enqueued", {
          inboxID: "msg_shell_report",
          sessionID: CHILD,
          item: {
            type: "synthetic",
            payload: {
              text: '<shell id="sh_child" state="completed">done</shell>',
              description: "sleep 90",
              metadata: { source: "shell", shellID: "sh_child", state: "completed" },
            },
            delivery: "steer",
          },
        }),
        execStart(CHILD),
        ev("session.inbox.delivered", { sessionID: CHILD, inboxID: "msg_shell_report" }),
        textEnded("msg_woken", "Woken", CHILD),
      ]);
      yield* thread.startTurn("hi");
      const woken = yield* harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "assistant_message" && e.turnItem.text === "Woken",
      );
      const events = harness.events();
      const pending = events
        .slice(0, events.indexOf(woken))
        .flatMap((e) =>
          e.type === "provider_thread.updated" && e.providerThread.id === childPtId
            ? [e.pendingBackgroundWork]
            : [],
        );
      assert.include(pending, true);
      assert.notInclude(pending.slice(pending.indexOf(true)), false);
    }),
  );

  it.effect("stops waiting for a shell's report that never comes", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...launchedAndRunning,
        execOk(),
        ...toolOk(
          "call-shell",
          "shell",
          { command: "sleep 90", background: true },
          [{ type: "text", text: "Launched" }],
          { shellID: "sh_child" },
          false,
          CHILD,
        ),
        ...shellOut("", 0),
        execOk(CHILD),
        ev("shell.exited", { id: "sh_child", exit: 0, status: "exited" }),
        ...shellOut("", 0),
      ]);
      yield* thread.startTurn("hi");
      const exited = yield* harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "command_execution" && e.turnItem.status === "completed",
      );
      const afterExit = (pending: boolean) =>
        harness.awaitEventOf(
          "provider_thread.updated",
          (e) =>
            e.providerThread.id === exited.turnItem.providerThreadId &&
            e.providerThread.pendingBackgroundTasks?.length === 0 &&
            e.pendingBackgroundWork === pending &&
            harness.events().indexOf(e) > harness.events().indexOf(exited),
        );
      yield* afterExit(true);
      yield* TestClock.adjust("10 seconds");
      yield* afterExit(false);
    }),
  );

  it.effect("a subagent started after the turn ended has a thread the run takes in", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...launchedAndRunning,
        execOk(),
        ...subagentStart(CHILD, "call-deep", DEEP, "Deep"),
        returnedRunning("call-deep", DEEP, CHILD),
      ]);
      yield* thread.startTurn("hi");
      const { subagent: deep } = yield* harness.awaitEventOf(
        "subagent.updated",
        (e) => e.subagent.title === "Deep" && e.subagent.childThreadId !== null,
      );
      const { subagent: sleep } = yield* harness.awaitEventOf(
        "subagent.updated",
        (e) => e.subagent.title === "Sleep" && e.subagent.childThreadId !== null,
      );
      const events = harness.events();
      const root = events.find((e) => e.type === "provider_turn.updated");
      assert(root?.type === "provider_turn.updated" && root.providerTurn.runAttemptId !== null);
      assert(sleep.runId !== null);
      const identity = {
        threadId,
        runId: sleep.runId,
        attemptId: root.providerTurn.runAttemptId,
        providerThreadId: thread.currentProviderThread().id,
      };
      const created = (childThreadId: ThreadId | null) =>
        events.findIndex(
          (e) => e.type === "app_thread.created" && e.appThread.id === childThreadId,
        );
      const ended = events.findIndex((e) => e.type === "turn.terminal");
      assert.isAtLeast(ended, 0);
      assert.isAbove(created(deep.childThreadId), ended);

      let state = makeProviderEventRoutingState({ identity, providerTurnId: null });
      const taken = events.map((event) => {
        const [accepted, next] = routeProviderEvent(event, identity, state);
        state = next;
        return accepted;
      });
      assert.isTrue(taken[created(sleep.childThreadId)]);
      assert.isTrue(taken[created(deep.childThreadId)], "Deep's thread is dropped");
    }),
  );

  it.effect.each(["running", "finished"] as const)(
    "settles a second subagent call to a %s child with the right report",
    (state) =>
      Effect.gen(function* () {
        const { harness, thread } = yield* openResumed(
          state === "running"
            ? [
                ...launchedAndRunning,
                ...callAgain(),
                execOk(),
                execOk(CHILD),
                childReport("msg_report", "CHILD_OK"),
              ]
            : [
                ...launchedAndRunning,
                execOk(CHILD),
                ...callAgain(),
                childReport("msg_report_1", "FIRST_OK"),
                execStart(CHILD),
                execOk(CHILD),
                execOk(),
                childReport("msg_report_2", "SECOND_OK"),
              ],
        );
        yield* thread.startTurn("hi");
        yield* harness.awaitEventOf(
          "subagent.updated",
          (e) => e.subagent.title === "Again" && e.subagent.status === "completed",
        );
        if (state === "running") {
          yield* harness.awaitEventOf(
            "subagent.updated",
            (e) => e.subagent.title === "Sleep" && e.subagent.status === "completed",
          );
          assert.deepEqual(
            Object.fromEntries(
              harness.subagents().map((s) => [s.title, { status: s.status, result: s.result }]),
            ),
            {
              Sleep: { status: "completed", result: "CHILD_OK" },
              Again: { status: "completed", result: "CHILD_OK" },
            },
          );
          return;
        }
        const all = harness.events();
        const secondIdx = all.findIndex(
          (e) =>
            e.type === "provider_turn.updated" &&
            e.providerTurn.nativeTurnRef?.nativeId === `${CHILD}:turn:2`,
        );
        assert.isAtLeast(secondIdx, 0);
        const before = new Map<string, { status: string; result: string | null }>();
        for (const e of all.slice(0, secondIdx))
          if (e.type === "subagent.updated" && e.subagent.title !== null)
            before.set(e.subagent.title, { status: e.subagent.status, result: e.subagent.result });
        assert.deepEqual(Object.fromEntries(before), {
          Sleep: { status: "completed", result: "FIRST_OK" },
          Again: { status: "running", result: null },
        });
        assert.deepInclude(
          harness.subagents().find((s) => s.title === "Again"),
          { status: "completed", result: "SECOND_OK" },
        );
      }),
  );

  it.effect.each(["Sleep", 'Link <a href="x">\nthe docs'])(
    "keeps the running work list but drops the report tag from a continuation, description %j",
    (desc) =>
      Effect.gen(function* () {
        const offered =
          yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
        yield* watchedTurn([
          ...reportedRunning.slice(0, -1),
          childReport("msg_report_1", STARTED, { desc, state: "running" }),
          execStart(),
        ]).pipe(offerLayer((r) => Deferred.succeed(offered, r).pipe(Effect.asVoid)));
        assert.equal((yield* Deferred.await(offered)).detail, STARTED);
      }),
  );

  it.effect(
    "keeps a background subagent pending while its report says its own work still runs",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["final"]);
        const { w, thread, session } = yield* watchedTurn(
          [
            ...launchedAndRunning,
            childSaid("TESTS_STARTED"),
            execOk(CHILD),
            // The parent still works, so both reports are delivered into its turn.
            childReport("msg_report_1", STARTED, { state: "running" }),
            delivered("msg_report_1"),
            execStart(CHILD),
            childStep(2),
            childSaid("TESTS_PASSED", 2),
            execOk(CHILD),
            childReport("msg_report_2", "TESTS_PASSED", {
              desc: 'Check a > b\nReview state="running" fix',
              label: "final",
            }),
            delivered("msg_report_2"),
            execOk(),
          ],
          { replayGate: gate },
        );
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("final")));
        yield* w.until(() => w.childTurn(2) === "completed");
        assert.deepEqual(w.call("Sleep"), { status: "running", result: null });
        assert.deepEqual(
          w.roster()?.map((task) => task.taskId),
          [`attempt:${threadId}:1:call-background`],
        );
        assert.isTrue(
          yield* session.hasPendingBackgroundWorkForThread!(thread.currentProviderThread()),
        );
        gate.release("final");
        yield* w.released("Sleep");
        assert.deepEqual(w.call("Sleep"), { status: "completed", result: "TESTS_PASSED" });
        yield* w.until(() => w.notifications().length === 2);
        assert.deepEqual(
          w
            .notifications()
            .map((n) => [
              n.outcome,
              n.source.kind === "subagent" && n.source.childThreadId !== undefined,
            ]),
          [
            ["updated", true],
            ["completed", true],
          ],
        );
      }),
  );

  const reconnectsOf = (harness: AdapterHarness.AdapterHarness) =>
    harness
      .eventsOf("provider_session.updated")
      .filter((e) => e.providerSession.startupPhase === "connecting");

  // A stream that ended right after it opened is reopened 2 seconds later.
  const passReopenDelay = Effect.fnUntraced(function* (harness: AdapterHarness.AdapterHarness) {
    yield* harness.awaitEventOf(
      "provider_session.updated",
      () => reconnectsOf(harness).length === 2,
    );
    yield* TestClock.adjust("2 seconds");
  });

  it.effect.each([
    { name: "writes nothing", replay: [execStart(CHILD), quietEnd], result: keptResult },
    {
      name: "runs a step across a reconnect and its report is lost",
      replay: [execStart(CHILD), childStep(2), ...childActive, unseenEnd],
      result: keptResult,
    },
    {
      name: "starts while the stream is down and writes nothing",
      replay: [...childActive, unseenEnd],
      result: keptResult,
    },
    {
      name: "starts while the stream is down and writes an answer",
      replay: [...childActive, quietEnd, childReport("msg_report_2", "TESTS_PASSED")],
      result: { status: "completed", result: "TESTS_PASSED" },
    },
    {
      name: "starts while the stream is down and fails",
      replay: [
        ...childActive,
        execFail({ type: "unknown", message: "Cursor stream aborted" }, CHILD),
      ],
      result: { status: "failed", result: "Cursor stream aborted" },
    },
  ])("settles a kept subagent whose busy period $name", ({ replay, result }) =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["end"]);
      const { w } = yield* watchedTurn([...reportedRunning, ...replay], { replayGate: gate });
      if (replay.includes(unseenEnd)) {
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("end")));
        yield* w.until(() => w.childBackground().at(-1) === true);
        const before = w.childBackground().length;
        gate.release("end");
        // The child stops counting as busy only once its end event has been handled.
        yield* w.until(() => w.childBackground().slice(before).includes(false));
        assert.deepEqual(w.call("Sleep"), { status: "running", result: null });
        yield* TestClock.adjust("5 seconds");
      }
      yield* w.released("Sleep");
      assert.deepEqual(w.call("Sleep"), result);
    }),
  );

  it.effect("settles a kept subagent that ends quietly while its shell's report never comes", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["quiet"]);
      const { w } = yield* watchedTurn(
        [
          ...launchedAndRunning,
          ...toolOk(
            "call-shell",
            "shell",
            { command: "npm test", background: true },
            [{ type: "text", text: "Launched" }],
            { shellID: "sh_tests" },
            false,
            CHILD,
          ),
          ...shellOut("", 0),
          childSaid("TESTS_STARTED"),
          execOk(CHILD),
          execOk(),
          childReport("msg_report_1", STARTED, { state: "running" }),
          ev("shell.exited", { id: "sh_tests", exit: 0, status: "exited" }),
          ...shellOut("", 0),
          execStart(CHILD),
          quietEnd,
          ev("mcp.status.changed", { server: "none" }, "quiet"),
        ],
        { replayGate: gate },
      );
      assert.isTrue(yield* Effect.promise(() => gate.waitForReached("quiet")));
      gate.release("quiet");
      yield* advance("10 seconds");
      yield* w.released("Sleep");
      assert.deepEqual(w.call("Sleep"), keptResult);
    }),
  );

  it.effect("settles a call that joined a kept subagent with the subagent's last report", () =>
    Effect.gen(function* () {
      const { w } = yield* watchedTurn([
        ...launchedAndRunning,
        childSaid("TESTS_STARTED"),
        execOk(CHILD),
        childReport("msg_report_1", STARTED, { state: "running" }),
        ...callAgain(),
        execOk(),
        execStart(CHILD),
        childStep(2),
        childSaid("ALSO_DONE", 2),
        execOk(CHILD),
        childReport("msg_report_2", running("ALSO_DONE"), { desc: "Again", state: "running" }),
        execStart(CHILD),
        childStep(3),
        childSaid("TESTS_PASSED", 3),
        execOk(CHILD),
        childReport("msg_report_3", "TESTS_PASSED", { desc: "Again" }),
      ]);
      yield* w.released("Sleep", "Again");
      assert.deepEqual(w.calls(), {
        Sleep: { status: "completed", result: "TESTS_PASSED" },
        Again: { status: "completed", result: "TESTS_PASSED" },
      });
    }),
  );

  it.effect("settles a call whose Stop never reached its child at the child's running report", () =>
    Effect.gen(function* () {
      const { harness, w, turn } = yield* watchedTurn([
        ...bgLaunch(CHILD),
        ...req("session.interrupt", { sessionID: CHILD }, { status: 500, body: {} }),
        ...interruptSeq(SESSION),
        execInt(),
        childReport("msg_report_1", STARTED, { state: "running" }),
      ]);
      yield* harness.awaitEventOf(
        "subagent.updated",
        (e) => e.subagent.title === "Sleep" && e.subagent.childThreadId !== null,
      );
      yield* turn.interrupt({ requestRuntimeRestart: true });
      yield* w.until(() => settled(w.call("Sleep")?.status));
      assert.equal(w.call("Sleep")?.status, "interrupted");
    }),
  );

  it.effect("matches a report of a run that wrote no text to that run", () =>
    Effect.gen(function* () {
      const { w } = yield* watchedTurn([
        ...launchedAndRunning,
        ...callAgain(),
        childSaid("FIRST_OK"),
        execOk(CHILD),
        ...callAgain("call-later", false),
        execStart(CHILD),
        childStep(2),
        execOk(CHILD),
        execOk(),
        childReport("msg_report_2", "Subagent completed without a text response.", {
          desc: "Again",
        }),
      ]);
      const [first, again, later] = ["background", "again", "later"].map(
        (name) => `attempt:${threadId}:1:call-${name}`,
      ) as [string, string, string];
      const ids = [first, again, later];
      yield* w.until(
        () =>
          ids.every((id) => w.callsById()[id]?.status === "completed") && w.roster()?.length === 0,
      );
      assert.deepEqual(w.callsById(), {
        [first]: { status: "completed", result: "FIRST_OK" },
        [again]: { status: "completed", result: "FIRST_OK" },
        [later]: {
          status: "completed",
          result: "Subagent completed without a text response.",
        },
      });
    }),
  );

  it.effect("releases kept subagents up a chain when the deepest one's work ends quietly", () =>
    settledChain([...keptChain, execStart(GRAND), execOk(GRAND)]),
  );

  it.effect("releases a kept subagent above one whose turn failed once it stays idle", () =>
    Effect.gen(function* () {
      const { w } = yield* watchedTurn([...keptChain, ...grandFailed]);
      yield* w.until(() => w.call("Grand")?.status === "failed");
      yield* passGrace;
      yield* w.released("Sleep");
      assert.deepEqual(w.call("Sleep"), { status: "completed", result: "CHILD_WAITING" });
    }),
  );

  it.effect.each([
    { name: "runs its child again", reaction: [...wokenToRetry, execStart(GRAND)] },
    { name: "starts work T3 can't see", reaction: wokenToRetry },
    {
      name: "handles it in the turn it was running",
      reaction: [
        execStart(CHILD),
        childStep(3),
        ...grandFailed,
        grandError,
        ev("session.inbox.delivered", { sessionID: CHILD, inboxID: "msg_grand_error" }),
        ...retried,
      ],
    },
  ])("keeps a kept subagent that reacts to its own child's failure and $name", ({ reaction }) =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["final"]);
      const { w } = yield* watchedTurn(
        [...keptChain, ...reaction, childReport("msg_report_4", "CHILD_DONE", { label: "final" })],
        { replayGate: gate },
      );
      assert.isTrue(yield* Effect.promise(() => gate.waitForReached("final")));
      yield* w.until(() => w.childTurn(3) === "completed");
      yield* passGrace;
      assert.deepEqual(w.call("Sleep"), { status: "running", result: null });
      gate.release("final");
      yield* w.until(() => settled(w.call("Sleep")?.status));
      assert.deepEqual(w.call("Sleep"), { status: "completed", result: "CHILD_DONE" });
    }),
  );

  it.effect("after a reconnect, settles a chain of kept subagents whose work all ended", () =>
    settledChain([...keptChain, ...resubscribed({})]),
  );

  it.effect(
    "keeps a subagent until a grandchild that runs again while the stream is down reports",
    () =>
      Effect.gen(function* () {
        const { w } = yield* watchedTurn([
          ...keptChain,
          grandReport("msg_grand_final", "GRAND_DONE"),
          ...resubscribed({ [GRAND]: { type: "running" } }),
          // The child's quiet busy period ends while the grandchild still runs.
          execStart(CHILD),
          execOk(CHILD),
          execOk(GRAND),
          grandReport("msg_grand_again", "GRAND_AGAIN", { tag: "background-result" }),
          execStart(CHILD),
          childStep(4),
          childSaid("CHILD_FINAL", 4),
          execOk(CHILD),
          childReport("msg_report_3", "CHILD_FINAL"),
        ]);
        yield* w.released("Sleep");
        assert.deepEqual(w.calls(), {
          Sleep: { status: "completed", result: "CHILD_FINAL" },
          Grand: { status: "completed", result: "GRAND_DONE" },
        });
      }),
  );

  it.effect.each([
    {
      name: "reports with nothing running below it",
      reaction: [
        execStart(CHILD),
        childStep(3),
        childSaid("CHILD_FINAL", 3),
        execOk(CHILD),
        childReport("msg_report_3", "CHILD_FINAL"),
      ],
      reported: true,
      result: "CHILD_FINAL",
    },
    {
      name: "runs an empty busy period",
      reaction: [execStart(CHILD), execOk(CHILD)],
      reported: false,
      result: "CHILD_WAITING",
    },
  ])(
    "releases a kept grandchild whose unseen quiet end is followed by its caller that $name",
    ({ reaction, reported, result }) =>
      Effect.gen(function* () {
        const { w } = yield* watchedTurn([
          ...keptChain,
          ...resubscribed({ [GRAND]: { type: "running" } }),
          execOk(GRAND),
          // Something else wakes the child within the wait.
          ...reaction,
        ]);
        yield* w.until(() =>
          reported ? settled(w.call("Sleep")?.status) : w.childTurn(3) === "completed",
        );
        yield* TestClock.adjust("5 seconds");
        yield* w.released("Sleep", "Grand");
        assert.deepEqual(w.calls(), {
          Sleep: { status: "completed", result },
          Grand: { status: "completed", result: "GRAND_STARTED" },
        });
      }),
  );

  it.effect(
    "releases a chain whose grandchild ends unseen just before its caller reports running",
    () =>
      Effect.gen(function* () {
        const { w } = yield* watchedTurn([
          ...keptChain,
          ...resubscribed({ [GRAND]: { type: "running" } }),
          execStart(CHILD),
          childStep(3),
          childSaid("CHILD_AGAIN", 3),
          execOk(CHILD),
          execOk(GRAND),
          // Written before the grandchild ended, so it still lists it.
          childReport("msg_report_3", running("CHILD_AGAIN"), { state: "running" }),
        ]);
        yield* w.until(() => w.childTurn(3) === "completed");
        yield* passGrace;
        yield* w.released("Sleep", "Grand");
        assert.deepEqual(w.call("Grand"), { status: "completed", result: "GRAND_STARTED" });
      }),
  );

  it.effect.each([
    {
      name: "a Code Mode script still runs below it",
      listed: jobsBelow({ kind: "codemode", status: "running" }),
      result: "TESTS_PASSED",
    },
    {
      name: "its quiet busy period ended unseen while a Code Mode script still runs",
      listed: jobsBelow({ kind: "codemode", status: "running" }),
      result: "TESTS_PASSED",
      cut: true,
    },
    {
      name: "OpenCode lists only finished jobs and a stored subagent job below it",
      listed: jobsBelow(
        { kind: "codemode", status: "completed" },
        { kind: "subagent", status: "running", childSessionID: GRAND },
      ),
      result: "TESTS_STARTED",
    },
    {
      name: "a subagent it started while the stream was down still runs",
      listed: grandJob,
      active: { [GRAND]: { type: "running" } },
      result: "TESTS_PASSED",
    },
    {
      name: "OpenCode's job list can't be read",
      listed: { status: 500, body: {} },
      result: "TESTS_STARTED",
    },
    {
      name: "its shell still runs",
      listed: { data: [childShell] },
      shells: childShellReads(true),
      polled: true,
      result: "TESTS_PASSED",
    },
    {
      name: "OpenCode still lists its shell from an earlier server",
      listed: { data: [childShell] },
      shells: childShellReads(false),
      result: "TESTS_STARTED",
    },
  ])(
    "after a reconnect, judges a kept subagent by OpenCode's jobs when $name",
    ({ listed, active = {}, result, cut = false, shells, polled = false }) =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["late"]);
        const quietPeriod = req(
          "message.list",
          { sessionID: CHILD, order: "desc", limit: "50" },
          {
            data: [
              idleMsg("msg_idle_2", "succeeded", 4),
              { ...grandMessage, id: "msg_grand_report", time: { created: 3 } },
            ],
            cursor: {},
          },
        );
        const { w } = yield* watchedTurn(
          [
            ...reportedRunning,
            ...(cut ? [grandReportAt(), execStart(CHILD)] : []),
            ...reconnectBelow(active, listed, cut ? quietPeriod : [], shells),
            // The reconnect has finished before this arrives; only a call it kept takes it.
            childReport("msg_report_2", "TESTS_PASSED", { label: "late" }),
            ...(polled ? shellOut("", 0) : []),
          ],
          { version: "2.2.6", replayGate: gate },
        );
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("late")));
        // Nothing the reconnect kept may be released on a timer it scheduled.
        yield* TestClock.adjust("5 seconds");
        gate.release("late");
        yield* w.until(() => settled(w.call("Sleep")?.status));
        assert.deepEqual(w.call("Sleep"), { status: "completed", result });
      }),
  );

  it.effect.each([
    {
      name: "reports once it ends",
      ends: true,
      after: [
        grandReportAt(),
        execStart(CHILD),
        childStep(3),
        childSaid("TESTS_PASSED", 3),
        execOk(CHILD),
        childReport("msg_report_2", "TESTS_PASSED"),
      ],
      result: "TESTS_PASSED",
    },
    { name: "stays idle once it ends", ends: true, after: [], result: "TESTS_STARTED" },
    {
      name: "a later reconnect finds it gone",
      ends: false,
      after: reconnectBelow({}, grandJob),
      result: "TESTS_STARTED",
    },
  ])(
    "after a reconnect, keeps a quiet subagent while a subagent it started unseen runs, and $name",
    ({ ends, after, result }) =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["grand-end"]);
        const { harness, w } = yield* watchedTurn(
          [
            ...unseenGrandKept,
            execStart(CHILD),
            execOk(CHILD),
            ...(ends ? [execOk(GRAND, "grand-end")] : []),
            ...after,
          ],
          { version: "2.2.6", replayGate: gate },
        );
        if (ends) {
          assert.isTrue(yield* Effect.promise(() => gate.waitForReached("grand-end")));
          yield* w.until(() => w.childTurn(2) === "completed");
          yield* passGrace;
          assert.deepEqual(w.call("Sleep"), { status: "running", result: null });
          gate.release("grand-end");
        } else yield* passReopenDelay(harness);
        if (after.length === 0) yield* passGrace;
        yield* w.released("Sleep");
        assert.deepEqual(w.call("Sleep"), { status: "completed", result });
      }),
  );

  it.effect(
    "keeps a subagent running across a reconnect while a subagent it started unseen runs",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["grand-end"]);
        const { w } = yield* watchedTurn(
          [
            ...launchedAndRunning,
            execOk(),
            ...reconnectBelow(
              { [CHILD]: { type: "running" }, [GRAND]: { type: "running" } },
              grandJob,
            ),
            ...openRequests([], [], CHILD),
            childSaid("TESTS_STARTED"),
            execOk(CHILD),
            childReport("msg_report_1", STARTED, { state: "running" }),
            execStart(CHILD),
            execOk(CHILD),
            execOk(GRAND, "grand-end"),
          ],
          { version: "2.2.6", replayGate: gate },
        );
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("grand-end")));
        yield* w.until(() => w.childTurn(2) === "completed");
        yield* passGrace;
        assert.deepEqual(w.call("Sleep"), { status: "running", result: null });
        gate.release("grand-end");
        yield* passGrace;
        yield* w.released("Sleep");
        assert.deepEqual(w.call("Sleep"), { status: "completed", result: "TESTS_STARTED" });
      }),
  );

  it.effect(
    "releases a kept subagent after a subagent it started unseen ends, though its own report written before that end arrives after it",
    () =>
      Effect.gen(function* () {
        const { w } = yield* watchedTurn(
          [
            ...unseenGrandKept,
            execStart(CHILD),
            childStep(2),
            childSaid("TESTS_RUNNING", 2),
            execOk(CHILD),
            execOk(GRAND),
            childReport("msg_report_2", running("TESTS_RUNNING"), { state: "running" }),
          ],
          { version: "2.2.6" },
        );
        yield* w.until(() => w.childTurn(2) === "completed");
        yield* passGrace;
        yield* w.released("Sleep");
        assert.deepEqual(w.call("Sleep"), { status: "completed", result: "TESTS_RUNNING" });
      }),
  );

  it.effect(
    "keeps a kept subagent while a subagent it started unseen runs again within the wait",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["restart", "end", "report"]);
        const { w } = yield* watchedTurn(
          [
            ...unseenGrandKept,
            execOk(GRAND),
            execStart(GRAND, "restart"),
            execOk(GRAND, "end"),
            grandReportAt("report"),
            execStart(CHILD),
            childStep(2),
            childSaid("TESTS_PASSED", 2),
            execOk(CHILD),
            childReport("msg_report_2", "TESTS_PASSED"),
          ],
          { version: "2.2.6", replayGate: gate },
        );
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("restart")));
        yield* advance("1 second");
        gate.release("restart");
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("end")));
        yield* advance("3900 millis");
        gate.release("end");
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("report")));
        yield* advance("1200 millis");
        assert.deepEqual(w.call("Sleep"), { status: "running", result: null });
        gate.release("report");
        yield* w.until(() => settled(w.call("Sleep")?.status));
        assert.deepEqual(w.call("Sleep"), { status: "completed", result: "TESTS_PASSED" });
      }),
  );

  it.effect("gives a subagent started unseen and then called again the failure grace", () =>
    Effect.gen(function* () {
      const { w } = yield* watchedTurn(
        [
          ...unseenGrandKept,
          ...callsGrandAgain,
          // A call to a running subagent steers its run, so no start comes first.
          ...grandFailed.slice(1),
        ],
        { version: "2.2.6" },
      );
      yield* w.until(() => w.call("Grand")?.status === "failed");
      yield* advance("6 seconds");
      assert.deepEqual(w.call("Sleep"), { status: "running", result: null });
      yield* passGrace;
      yield* w.until(() => settled(w.call("Sleep")?.status));
      assert.deepEqual(w.call("Sleep"), { status: "completed", result: "CHILD_AGAIN" });
    }),
  );

  it.effect(
    "releases a kept chain once a subagent started unseen below one called again ends quietly",
    () =>
      Effect.gen(function* () {
        const { w } = yield* watchedTurn(
          [
            ...reportedRunning,
            ...reconnectBelow({ [GREAT]: { type: "running" } }, greatJob),
            ...callsGrandAgain,
            execStart(GRAND),
            textEnded("msg_grand_2", "GRAND_WAITING", GRAND),
            execOk(GRAND),
            grandReport("msg_grand_running", running("GRAND_WAITING"), {
              state: "running",
              tag: "background-result",
            }),
            execStart(CHILD),
            execOk(CHILD),
            execOk(GREAT),
          ],
          { version: "2.2.6" },
        );
        yield* w.until(() => w.childTurn(3) === "completed");
        yield* passGrace;
        yield* w.released("Sleep", "Grand");
        assert.deepEqual(w.calls(), {
          Sleep: { status: "completed", result: "CHILD_AGAIN" },
          Grand: { status: "completed", result: "GRAND_WAITING" },
        });
      }),
  );

  it.effect.each([
    {
      name: "a subagent it started unseen ended quietly",
      before: unseenGrandKept,
      grandEnd: [execOk(GRAND)],
      run: 2,
      listed: [grandLine],
      result: "CHILD_RUNNING",
    },
    {
      name: "its kept subagent ended quietly",
      before: keptChain,
      grandEnd: [execStart(GRAND), execOk(GRAND)],
      run: 3,
      listed: [grandLine],
      result: "CHILD_RUNNING",
    },
    {
      name: "a subagent it started unseen ended, while its own Code Mode script runs",
      before: unseenGrandKept,
      grandEnd: [execOk(GRAND)],
      run: 2,
      listed: [grandLine, "- Code Mode script (job_1)"],
      result: "CHILD_DONE",
    },
  ])(
    "judges a kept subagent that reports running after $name during its run",
    ({ before, grandEnd, run, listed, result }) =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["final"]);
        const kept = result === "CHILD_DONE";
        const { w } = yield* watchedTurn(
          [
            ...before,
            execStart(CHILD),
            childStep(run),
            ...grandEnd,
            childSaid("CHILD_RUNNING", run),
            execOk(CHILD),
            // Written before the end above, so it still names that work.
            childReport(
              "msg_report_9",
              `CHILD_RUNNING\n\nBackground work still running:\n${listed.join("\n")}`,
              { state: "running" },
            ),
            ...(kept ? [childReport("msg_report_10", "CHILD_DONE", { label: "final" })] : []),
          ],
          { version: "2.2.6", replayGate: gate },
        );
        if (kept) assert.isTrue(yield* Effect.promise(() => gate.waitForReached("final")));
        yield* w.until(() => w.childTurn(run) === "completed");
        yield* passGrace;
        if (kept) {
          assert.deepEqual(w.call("Sleep"), { status: "running", result: null });
          gate.release("final");
        }
        yield* w.released("Sleep");
        assert.deepEqual(w.call("Sleep"), { status: "completed", result });
      }),
  );

  it.effect("stops a subagent started unseen below a kept subagent, and clears pending work", () =>
    Effect.gen(function* () {
      const { w, turn, thread, session } = yield* watchedTurn(
        [...unseenGrandKept, ...interruptSeq(CHILD), ...interruptSeq(GRAND)],
        { version: "2.2.6" },
      );
      yield* w.until(() => w.roster()?.length === 1);
      yield* passGrace;
      yield* turn.interrupt({ requestRuntimeRestart: true });
      yield* w.released("Sleep");
      assert.deepEqual(w.call("Sleep"), { status: "interrupted", result: "TESTS_STARTED" });
      assert.isFalse(
        yield* session.hasPendingBackgroundWorkForThread!(thread.currentProviderThread()),
      );
    }),
  );

  it.effect("leaves a finished subagent started unseen alone on a later Stop", () =>
    Effect.gen(function* () {
      const { w, turn } = yield* watchedTurn(
        [
          ...unseenGrandKept,
          execOk(GRAND),
          grandReportAt(),
          execStart(CHILD),
          childStep(2),
          childSaid("TESTS_PASSED", 2),
          execOk(CHILD),
          childReport("msg_report_2", "TESTS_PASSED"),
        ],
        { version: "2.2.6" },
      );
      yield* w.released("Sleep");
      yield* turn.interrupt({ requestRuntimeRestart: true });
      assert.deepEqual(w.call("Sleep"), { status: "completed", result: "TESTS_PASSED" });
    }),
  );

  it.effect(
    "keeps a kept subagent stopped when a subagent it started unseen reports its stop",
    () =>
      Effect.gen(function* () {
        const { w, turn } = yield* watchedTurn(
          [
            ...unseenGrandKept,
            ...interruptSeq(CHILD),
            out("session.interrupt", { sessionID: GRAND }),
            execInt(GRAND),
            grandReport("msg_grand_cancelled", "Subagent cancelled", { state: "cancelled" }),
            execStart(CHILD),
            out("session.interrupt", { sessionID: CHILD }),
            reply("session.interrupt", { interrupted: true }),
            reply("session.interrupt", { interrupted: true }),
          ],
          { version: "2.2.6" },
        );
        yield* w.until(() => w.roster()?.length === 1);
        yield* passGrace;
        yield* turn.interrupt({ requestRuntimeRestart: true });
        yield* w.released("Sleep");
        assert.deepEqual(w.call("Sleep"), { status: "interrupted", result: "TESTS_STARTED" });
        assert.isUndefined(w.childTurn(2));
      }),
  );

  it.effect("delivers the report of a kept subagent called again after a Stop", () =>
    Effect.gen(function* () {
      const offered = yield* Deferred.make<string | null>();
      const { w, turn, thread } = yield* watchedTurn([
        ...reportedRunning,
        delivered("msg_report_1"),
        ...interruptSeq(CHILD),
        ...promptSeq(),
        execStart(),
        ...callAgain(),
        execOk(),
        execStart(CHILD),
        childStep(2),
        childSaid("TESTS_PASSED", 2),
        execOk(CHILD),
        childReport("msg_report_2", "TESTS_PASSED"),
        execStart(),
      ]).pipe(offerLayer((request) => Deferred.succeed(offered, request.detail)));
      yield* turn.awaitTerminal();
      yield* turn.interrupt({ requestRuntimeRestart: true });
      yield* thread.turn("hi");
      assert.equal(yield* Deferred.await(offered), "TESTS_PASSED");
      assert.deepEqual(w.call("Again"), { status: "completed", result: "TESTS_PASSED" });
    }),
  );

  it.effect.each([
    {
      child: "an idle kept",
      stop: [...reportedRunning, delivered("msg_report_1"), ...interruptSeq(CHILD, false)],
      read: [],
    },
    {
      child: "a running",
      stop: [
        ...launchedAndRunning,
        ...interruptSeq(CHILD),
        execInt(CHILD, { reason: "user" }),
        stoppedReport,
        ...interruptSeq(),
        execInt(),
      ],
      read: [delivered("msg_report")],
    },
  ])(
    "wakes the parent when a later run of $child subagent is cancelled after a Stop",
    ({ child, stop, read }) =>
      Effect.gen(function* () {
        const offered = yield* Deferred.make<string | null>();
        const { w, turn, thread } = yield* watchedTurn([
          ...stop,
          ...promptSeq(),
          execStart(),
          ...read,
          ...callAgain(),
          execOk(),
          execStart(CHILD),
          childStep(2),
          execInt(CHILD, { reason: "user" }),
          childReport("msg_report_2", "Subagent cancelled", { state: "cancelled" }),
          execStart(),
        ]).pipe(offerLayer((request) => Deferred.succeed(offered, request.detail)));
        if (child === "a running") yield* w.until(() => w.childTurn(1) === "running");
        else yield* turn.awaitTerminal();
        yield* turn.interrupt({ requestRuntimeRestart: true });
        yield* turn.awaitTerminal();
        yield* thread.turn("hi");
        assert.equal(yield* Deferred.await(offered), "Subagent cancelled");
        assert.equal(w.call("Again")?.status, "cancelled");
      }),
  );

  it.effect(
    "keeps the parent asleep when a subagent launched while Stop is in flight reports after a new call",
    () =>
      Effect.gen(function* () {
        const offered = yield* Deferred.make<string | null>();
        const { turn, thread } = yield* watchedTurn([
          ...promptSeq(),
          execStart(),
          out("session.interrupt", { sessionID: SESSION }),
          ...subagentStart(SESSION, "call-background", CHILD, "Sleep"),
          returnedRunning(),
          execStart(CHILD),
          reply("session.interrupt", { interrupted: true }),
          execInt(),
          ...interruptSeq(CHILD),
          ...promptSeq(),
          execStart(),
          ...callAgain(),
          execOk(),
          execInt(CHILD, { reason: "user" }),
          stoppedReport,
          execStart(),
          ...interruptSeq(),
          execInt(),
          execStart(CHILD),
          childStep(2),
          childSaid("AGAIN_OK", 2),
          execOk(CHILD),
          childReport("msg_report_2", "AGAIN_OK"),
          execStart(),
        ]).pipe(offerLayer((request) => Deferred.succeed(offered, request.detail)));
        yield* turn.awaitStarted();
        yield* turn.interrupt({ requestRuntimeRestart: true });
        yield* turn.awaitTerminal();
        yield* thread.turn("hi");
        assert.equal(yield* Deferred.await(offered), "AGAIN_OK");
      }),
  );

  it.effect(
    "keeps the parent asleep when a stopped subagent's interrupted wake reports after a new call",
    () =>
      Effect.gen(function* () {
        const offered = yield* Deferred.make<string | null>();
        const { w, turn, thread } = yield* watchedTurn([
          ...launchedAndRunning,
          ...subagentStart(CHILD, "call-grand", GRAND, "Grand"),
          returnedRunning("call-grand", GRAND, CHILD),
          execStart(GRAND),
          ...interruptSeq(CHILD),
          ...interruptSeq(GRAND),
          ...interruptSeq(),
          execInt(),
          execInt(CHILD, { reason: "user" }),
          stoppedReport,
          execInt(GRAND, { reason: "user" }),
          grandReport("msg_grand_stopped", "Subagent cancelled", { state: "cancelled" }),
          // The grandchild's report starts the child again, and the adapter stops that run.
          execStart(CHILD),
          ...interruptSeq(CHILD),
          ...promptSeq(),
          execStart(),
          delivered("msg_report"),
          ...callAgain(),
          execOk(),
          execInt(CHILD, { reason: "user" }),
          childReport("msg_report_2", "Subagent cancelled", { state: "cancelled" }),
          execStart(),
          ...interruptSeq(),
          execInt(),
          execStart(CHILD),
          childStep(2),
          childSaid("AGAIN_OK", 2),
          execOk(CHILD),
          childReport("msg_report_3", "AGAIN_OK"),
          execStart(),
        ]).pipe(offerLayer((request) => Deferred.succeed(offered, request.detail)));
        yield* w.until(
          () =>
            w.roster()?.filter((task) => task.kind === "subagent" && task.childThreadId).length ===
            2,
        );
        yield* turn.interrupt({ requestRuntimeRestart: true });
        yield* turn.awaitTerminal();
        yield* advance("1 second");
        yield* thread.turn("hi");
        assert.equal(yield* Deferred.await(offered), "AGAIN_OK");
      }),
  );

  it.effect(
    "keeps the parent asleep when a Stop interrupts the wake of a subagent that had already failed",
    () =>
      Effect.gen(function* () {
        const offered = yield* Deferred.make<string | null>();
        const { w, turn, thread } = yield* watchedTurn([
          ...launchedAndRunning,
          ...subagentStart(CHILD, "call-grand", GRAND, "Grand"),
          returnedRunning("call-grand", GRAND, CHILD),
          execStart(GRAND),
          execFail({ type: "unknown", message: "Cursor stream aborted" }, CHILD),
          childReport("msg_report", "Cursor stream aborted", { state: "error" }),
          delivered("msg_report"),
          execOk(),
          ...req("session.update", { sessionID: GRAND, permissions: "<any>" }),
          ...promptSeq(),
          execStart(),
          ...interruptSeq(GRAND),
          ...interruptSeq(),
          execInt(),
          execInt(GRAND, { reason: "user" }),
          grandReport("msg_grand_stopped", "Subagent cancelled", { state: "cancelled" }),
          execStart(CHILD),
          ...interruptSeq(CHILD),
          execInt(CHILD, { reason: "user" }),
          childReport("msg_report_2", "Subagent cancelled", { state: "cancelled" }),
          execStart(),
          ...interruptSeq(),
          execInt(),
        ]).pipe(offerLayer((request) => Deferred.succeed(offered, request.detail)));
        yield* turn.awaitTerminal();
        assert.equal(w.call("Sleep")?.status, "failed");
        const next = yield* thread.startTurn("go on");
        yield* advance("1 second");
        yield* next.interrupt({ requestRuntimeRestart: true });
        yield* next.awaitTerminal();
        yield* advance("1 second");
        assert.isFalse(yield* Deferred.isDone(offered));
      }),
  );

  it.effect(
    "releases a kept subagent with its text when the command it left running is stopped",
    () =>
      Effect.gen(function* () {
        const id = "sh_tests";
        const { w, session, thread, turn } = yield* watchedTurn([
          ...launchedAndRunning,
          ...toolOk(
            "call-tests",
            "shell",
            { command: "npm test", background: true },
            [{ type: "text", text: "Launched" }],
            { shellID: id },
            false,
            CHILD,
          ),
          ...shellOut("", 0),
          childSaid("TESTS_STARTED"),
          execOk(CHILD),
          execOk(),
          childReport("msg_report_1", STARTED, { state: "running" }),
          ...shellOut("", 0),
          ...req("shell.remove", { id, "location[directory]": WORK }, null),
          // OpenCode's notice of the removed command wakes the child, and the adapter stops that run.
          ev("session.inbox.enqueued", {
            inboxID: "msg_shell_removed",
            sessionID: CHILD,
            item: {
              type: "synthetic",
              payload: {
                text: "Shell not found",
                description: "npm test",
                metadata: { source: "shell", shellID: id, state: "error" },
              },
              delivery: "steer",
            },
          }),
          execStart(CHILD),
          ...interruptSeq(CHILD),
          execInt(CHILD, { reason: "user" }),
          childReport("msg_report_2", "Subagent cancelled", { state: "cancelled" }),
        ]);
        yield* turn.awaitTerminal();
        yield* w.until(() => w.childTurn(1) === "completed" && w.roster()?.length === 2);
        yield* session.stopTask!({ providerThread: thread.currentProviderThread(), taskId: id });
        yield* w.released("Sleep");
        assert.deepEqual(w.call("Sleep"), { status: "cancelled", result: "TESTS_STARTED" });
      }),
  );

  it.effect(
    "keeps a kept subagent pending when only one of the commands it left running is stopped",
    () =>
      Effect.gen(function* () {
        const id1 = "sh_one";
        const id2 = "sh_two";
        const { w, session, thread, turn } = yield* watchedTurn([
          ...launchedAndRunning,
          ...toolOk(
            "call-sh-1",
            "shell",
            { command: "npm test", background: true },
            [{ type: "text", text: "Launched 1" }],
            { shellID: id1 },
            false,
            CHILD,
          ),
          ...shellOut("", 0),
          ...toolOk(
            "call-sh-2",
            "shell",
            { command: "npm run lint", background: true },
            [{ type: "text", text: "Launched 2" }],
            { shellID: id2 },
            false,
            CHILD,
          ),
          ...shellOut("", 0),
          childSaid("TESTS_STARTED"),
          execOk(CHILD),
          execOk(),
          childReport(
            "msg_report_1",
            `TESTS_STARTED\n\nBackground work still running:\n- shell (${id1}): npm test\n- shell (${id2}): npm run lint`,
            { state: "running" },
          ),
          ...shellOut("", 0),
          ...req("shell.remove", { id: id1, "location[directory]": WORK }, null),
          ev("session.inbox.enqueued", {
            inboxID: "msg_sh1_removed",
            sessionID: CHILD,
            item: {
              type: "synthetic",
              payload: {
                text: "Shell not found",
                description: "npm test",
                metadata: { source: "shell", shellID: id1, state: "error" },
              },
              delivery: "steer",
            },
          }),
          execStart(CHILD),
          ...interruptSeq(CHILD),
          execInt(CHILD, { reason: "user" }),
          // OpenCode sends a cancelled report with the remaining shell still listed.
          childReport(
            "msg_report_2",
            `Subagent cancelled\n\nBackground work still running:\n- shell (${id2}): npm run lint`,
            { state: "cancelled" },
          ),
          ev("shell.exited", { id: id2, status: "exited", exit: 0 }),
          ...shellOut("lint ok\n", 8),
          ev("session.inbox.enqueued", {
            inboxID: "msg_sh2_done",
            sessionID: CHILD,
            item: {
              type: "synthetic",
              payload: {
                text: "lint ok",
                description: "npm run lint",
                metadata: { source: "shell", shellID: id2, state: "completed" },
              },
              delivery: "steer",
            },
          }),
          execStart(CHILD),
          childStep(2),
          childSaid("LINT_DONE", 2),
          execOk(CHILD),
          childReport("msg_report_3", "LINT_DONE"),
        ]);
        yield* turn.awaitTerminal();
        yield* w.until(() => w.childTurn(1) === "completed" && w.roster()?.length === 3);
        yield* session.stopTask!({ providerThread: thread.currentProviderThread(), taskId: id1 });
        yield* w.until(() => w.childTurn(2) === "completed");
        yield* w.released("Sleep");
        assert.deepEqual(w.call("Sleep"), { status: "completed", result: "LINT_DONE" });
      }),
  );

  it.effect(
    "delivers the report of a subagent started unseen that is called again after a Stop",
    () =>
      Effect.gen(function* () {
        const { w, turn, thread } = yield* watchedTurn(
          [
            ...unseenGrandKept,
            ...interruptSeq(CHILD),
            ...interruptSeq(GRAND),
            execInt(GRAND, { reason: "user" }),
            ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
            ...promptSeq(),
            execStart(),
            ...callAgain(),
            execOk(),
            execStart(CHILD),
            childStep(2),
            ...callGrandAgain("call-grand-resumed", instructionsPut(GRAND)),
            childSaid("RESUMED_GRAND", 2),
            execOk(CHILD),
            childReport("msg_report_2", running("RESUMED_GRAND"), { state: "running" }),
            execStart(GRAND),
            textEnded("msg_grand_2", "GRAND_PASSED", GRAND),
            execOk(GRAND),
            grandReport("msg_grand_done", "GRAND_PASSED", { tag: "background-result" }),
            execStart(CHILD),
            childStep(3),
            childSaid("ALL_PASSED", 3),
            execOk(CHILD),
            childReport("msg_report_3", "ALL_PASSED"),
          ],
          { version: "2.2.6" },
        );
        yield* w.until(() => w.roster()?.length === 1);
        yield* passGrace;
        yield* turn.interrupt({ requestRuntimeRestart: true });
        yield* w.released("Sleep");
        yield* thread.turn("continue");
        yield* w.until(() => settled(w.call("Grand")?.status));
        assert.deepEqual(w.call("Grand"), { status: "completed", result: "GRAND_PASSED" });
        yield* w.released("Again", "Grand");
        assert.deepEqual(w.call("Again"), { status: "completed", result: "ALL_PASSED" });
      }),
  );

  it.effect("keeps a kept subagent pending when its caller's turn fails", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["child-runs"]);
      const { w, turn } = yield* watchedTurn(
        [
          ...launchedAndRunning,
          childSaid("TESTS_STARTED"),
          execOk(CHILD),
          childReport("msg_report_1", STARTED, { state: "running" }),
          delivered("msg_report_1"),
          execFail({ type: "provider.quota", message: "Rate limit." }),
          ev("session.execution.started", { sessionID: CHILD }, "child-runs"),
          childStep(2),
          childSaid("TESTS_PASSED", 2),
          execOk(CHILD),
          childReport("msg_report_2", "TESTS_PASSED"),
        ],
        { replayGate: gate },
      );
      assert.equal((yield* turn.awaitTerminal()).status, "failed");
      assert.equal(w.call("Sleep")?.status, "running");
      gate.release("child-runs");
      yield* w.released("Sleep");
      assert.deepEqual(w.call("Sleep"), { status: "completed", result: "TESTS_PASSED" });
    }),
  );

  it.effect.each([
    { end: "ends quietly", rows: [subagentJob(GRAND, CHILD)] },
    // OpenCode drops a subagent's row once it has reported.
    { end: "ends quietly, its own row gone", rows: [] },
    { end: "is stopped", rows: [] },
  ])(
    "tracks an idle subagent started unseen that waits on its own script, when its next run $end",
    ({ end, rows }) =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["wakes"]);
        const stops = end === "is stopped";
        const { w, turn } = yield* watchedTurn(
          [
            ...reportedRunning,
            ...reconnectBelow(
              {},
              {
                data: [
                  ...rows,
                  { kind: "codemode", status: "running", id: "job_script", sessionID: GRAND },
                ],
              },
            ),
            ev("session.execution.started", { sessionID: GRAND }, "wakes"),
            ...(stops ? [...interruptSeq(CHILD), ...interruptSeq(GRAND)] : [execOk(GRAND)]),
          ],
          { version: "2.2.6", replayGate: gate },
        );
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("wakes")));
        const seen = w.childBackground().length;
        gate.release("wakes");
        yield* w.until(() => w.childBackground().length >= seen + (stops ? 1 : 2));
        if (stops) yield* turn.interrupt({ requestRuntimeRestart: true });
        else yield* passGrace;
        yield* w.released("Sleep");
        assert.deepEqual(w.call("Sleep"), {
          status: stops ? "interrupted" : "completed",
          result: "TESTS_STARTED",
        });
      }),
  );

  it.effect("still tracks a subagent started unseen after a Stop that reached no subagent", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["grand-end"]);
      const { w, turn } = yield* watchedTurn(
        [
          ...unseenGrandKept,
          ...req("session.interrupt", { sessionID: CHILD }, { status: 500, body: {} }),
          ...req("session.interrupt", { sessionID: GRAND }, { status: 500, body: {} }),
          execOk(GRAND, "grand-end"),
        ],
        { version: "2.2.6", replayGate: gate },
      );
      yield* w.until(() => w.roster()?.length === 1);
      yield* passGrace;
      yield* turn.interrupt({ requestRuntimeRestart: true });
      assert.equal(w.call("Sleep")?.status, "running");
      gate.release("grand-end");
      yield* passGrace;
      yield* w.released("Sleep");
      assert.deepEqual(w.call("Sleep"), { status: "completed", result: "TESTS_STARTED" });
    }),
  );

  it.effect(
    "keeps a call that joined a running subagent when a running report precedes its result",
    () =>
      Effect.gen(function* () {
        const t = toolOf(SESSION, "call-again");
        const { w } = yield* watchedTurn([
          ...launchedAndRunning,
          ev("session.tool.input.started", { ...t, name: "subagent" }),
          // OpenCode 2.4 dropped the input's background flag, so only the result says it.
          ev("session.tool.called", {
            ...t,
            name: "subagent",
            input: { description: "Again", prompt: "also", sessionID: CHILD },
            executed: false,
          }),
          ev("session.tool.progress", { ...t, metadata: { sessionID: CHILD, status: "running" } }),
          ...req("session.update", { sessionID: CHILD, permissions: "<any>" }),
          childSaid("TESTS_STARTED"),
          execOk(CHILD),
          childReport("msg_report_1", STARTED, { state: "running" }),
          returnedRunning("call-again"),
          execOk(),
          execStart(CHILD),
          childStep(2),
          childSaid("TESTS_PASSED", 2),
          execOk(CHILD),
          childReport("msg_report_2", "TESTS_PASSED"),
        ]);
        yield* w.released("Sleep", "Again");
        const result = { status: "completed", result: "TESTS_PASSED" };
        assert.deepEqual(w.calls(), { Sleep: result, Again: result });
      }),
  );

  it.effect("keeps the parent stopped when a call to a running subagent crosses the Stop", () =>
    Effect.gen(function* () {
      const offers: Array<string | null> = [];
      const t = toolOf(SESSION, "call-again");
      const gate = makeProviderReplayGate(["settled"]);
      const { w, turn } = yield* watchedTurn(
        [
          ...launchedAndRunning,
          ev("session.tool.input.started", { ...t, name: "subagent" }),
          ev("session.tool.called", {
            ...t,
            name: "subagent",
            input: { description: "Again", prompt: "also", sessionID: CHILD },
            executed: false,
          }),
          out("session.interrupt", { sessionID: CHILD }),
          ev("session.tool.progress", { ...t, metadata: { sessionID: CHILD, status: "running" } }),
          ...req("session.update", { sessionID: CHILD, permissions: "<any>" }),
          reply("session.interrupt", { interrupted: true }),
          ...interruptSeq(),
          execInt(SESSION, { reason: "user" }),
          execInt(CHILD, { reason: "user" }),
          childReport("msg_report_1", "Subagent cancelled", { state: "cancelled" }),
          execStart(),
          ...interruptSeq(),
          ev("session.execution.interrupted", { sessionID: SESSION }, "settled"),
        ],
        { replayGate: gate },
      ).pipe(offerLayer((request) => Effect.sync(() => void offers.push(request.detail))));
      yield* w.until(() => w.call("Again") !== undefined);
      yield* turn.interrupt({ requestRuntimeRestart: true });
      yield* w.released("Sleep");
      assert.isTrue(yield* Effect.promise(() => gate.waitForReached("settled")));
      gate.release("settled");
      assert.deepEqual(offers, []);
    }),
  );

  it.effect("releases a kept subagent whose run OpenCode interrupts itself, without a report", () =>
    Effect.gen(function* () {
      const { w } = yield* watchedTurn([
        ...reportedRunning,
        execStart(CHILD),
        childStep(2),
        execInt(CHILD, { reason: "shutdown" }),
      ]);
      yield* w.until(() => w.childTurn(2) === "interrupted");
      yield* passGrace;
      yield* w.released("Sleep");
      assert.deepEqual(w.call("Sleep"), { status: "completed", result: "TESTS_STARTED" });
    }),
  );

  it.effect("settles a first run OpenCode interrupts itself, and the kept subagent above it", () =>
    Effect.gen(function* () {
      const { w, harness } = yield* watchedTurn([
        ...launchedAndRunning,
        ...subagentStart(CHILD, "call-grand", GRAND, "Grand"),
        returnedRunning("call-grand", GRAND, CHILD),
        execStart(GRAND),
        childSaid("TESTS_STARTED"),
        execOk(CHILD),
        execOk(),
        childReport(
          "msg_report_1",
          `TESTS_STARTED\n\nBackground work still running:\n${grandLine}`,
          { state: "running" },
        ),
        execInt(GRAND, { reason: "shutdown" }),
      ]);
      yield* harness.awaitEventOf(
        "provider_turn.updated",
        (e) =>
          e.providerTurn.nativeTurnRef?.nativeId === `${GRAND}:turn:1` &&
          e.providerTurn.status === "interrupted",
      );
      yield* passGrace;
      yield* w.released("Sleep", "Grand");
      assert.deepEqual(w.calls(), {
        Sleep: { status: "completed", result: "TESTS_STARTED" },
        Grand: { status: "interrupted", result: null },
      });
    }),
  );

  it.effect(
    "delivers the report of a subagent stopped earlier and called again in a held wake",
    () =>
      Effect.gen(function* () {
        const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
        const answered = yield* Deferred.make<string | null>();
        const gate = makeProviderReplayGate(["child-end"]);
        const { w, turn, thread } = yield* watchedTurn(
          [
            ...reportedRunning,
            delivered("msg_report_1"),
            ...interruptSeq(CHILD, false),
            ...promptSeq(),
            execStart(),
            ...subagentStart(SESSION, "call-other", GRAND, "Other"),
            returnedRunning("call-other", GRAND),
            execOk(),
            execStart(GRAND),
            textEnded("msg_other", "OTHER_OK", GRAND),
            execOk(GRAND),
            childReport("msg_report_other", "OTHER_OK", { child: GRAND, desc: "Other" }),
            // The parent wakes; T3 holds its call until the continuation starts, with the child running.
            execStart(),
            delivered("msg_report_other"),
            ...callAgain("call-again", false),
            execOk(),
            execStart(CHILD),
            childStep(2),
            childSaid("TESTS_PASSED", 2),
            ...req("session.update", { sessionID: CHILD, permissions: "<any>" }),
            execOk(CHILD, "child-end"),
            childReport("msg_report_2", "TESTS_PASSED"),
            execStart(),
          ],
          { replayGate: gate },
        ).pipe(
          offerLayer((request) =>
            offers.push(request) === 1 ? Effect.void : Deferred.succeed(answered, request.detail),
          ),
        );
        yield* turn.awaitTerminal();
        yield* turn.interrupt({ requestRuntimeRestart: true });
        yield* thread.turn("hi");
        yield* w.until(() => w.childTurn(2) === "running");
        yield* startContinuation(thread, offers[0]!);
        gate.release("child-end");
        assert.equal(yield* Deferred.await(answered), "TESTS_PASSED");
        assert.deepEqual(w.call("Again"), { status: "completed", result: "TESTS_PASSED" });
      }),
  );

  it.effect("keeps the parent stopped when a call to an idle kept subagent crosses the Stop", () =>
    Effect.gen(function* () {
      const offers: Array<string | null> = [];
      const t = toolOf(SESSION, "call-again");
      const gate = makeProviderReplayGate(["settled"]);
      const { w, turn, thread } = yield* watchedTurn(
        [
          ...reportedRunning,
          delivered("msg_report_1"),
          ...req("session.update", { sessionID: CHILD, permissions: "<any>" }),
          ...promptSeq(),
          execStart(),
          ev("session.tool.input.started", { ...t, name: "subagent" }),
          ev("session.tool.called", {
            ...t,
            name: "subagent",
            input: { description: "Again", prompt: "also", sessionID: CHILD },
            executed: false,
          }),
          out("session.interrupt", { sessionID: CHILD }),
          ev("session.tool.progress", { ...t, metadata: { sessionID: CHILD, status: "running" } }),
          reply("session.interrupt", { interrupted: false }),
          ...interruptSeq(),
          execInt(SESSION, { reason: "user" }),
          execStart(CHILD),
          childStep(2),
          childSaid("AFTER_STOP", 2),
          execOk(CHILD),
          childReport("msg_report_2", "AFTER_STOP"),
          execStart(),
          ...interruptSeq(),
          ev("session.execution.interrupted", { sessionID: SESSION }, "settled"),
        ],
        { replayGate: gate },
      ).pipe(offerLayer((request) => Effect.sync(() => void offers.push(request.detail))));
      yield* turn.awaitTerminal();
      const turn2 = yield* thread.startTurn("hi");
      yield* w.until(() => w.call("Again") !== undefined);
      yield* turn2.interrupt({ requestRuntimeRestart: true });
      yield* w.released("Sleep");
      assert.isTrue(yield* Effect.promise(() => gate.waitForReached("settled")));
      gate.release("settled");
      assert.deepEqual(offers, []);
    }),
  );

  it.effect(
    "keeps a kept subagent stopped when an idle one it started unseen reports after the Stop",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["ready", "settled"]);
        const { w, turn } = yield* watchedTurn(
          [
            ...reportedRunning,
            ...reconnectBelow(
              {},
              {
                data: [{ kind: "codemode", status: "running", id: "job_script", sessionID: GRAND }],
              },
            ),
            ...interruptSeq(CHILD, false),
            ev("session.execution.started", { sessionID: GRAND }, "ready"),
            execOk(GRAND),
            grandReport("msg_grand_done", "SCRIPT_DONE", { tag: "background-result" }),
            execStart(CHILD),
            ...interruptSeq(CHILD),
            ev("session.execution.interrupted", { sessionID: CHILD }, "settled"),
          ],
          { version: "2.2.6", replayGate: gate },
        );
        yield* w.until(() => w.roster()?.length === 1);
        yield* advance("100 millis");
        yield* turn.interrupt({ requestRuntimeRestart: true });
        yield* w.released("Sleep");
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("ready")));
        gate.release("ready");
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("settled")));
        gate.release("settled");
        assert.isUndefined(w.childTurn(2));
      }),
  );

  it.effect(
    "delivers the report of a subagent T3 saw start without its call when called again after a Stop",
    () =>
      Effect.gen(function* () {
        const { w, turn, thread } = yield* watchedTurn(
          [
            ...reportedRunning,
            delivered("msg_report_1"),
            ...reconnectBelow({ [CHILD]: { type: "running" } }, { data: [] }),
            ...openRequests([], [], CHILD),
            ev("session.created", childCreated(GRAND, { parentID: CHILD, title: "Grand" })),
            ...instructionsPut(GRAND),
            execStart(GRAND),
            execOk(CHILD),
            childReport(
              "msg_report_2",
              `LAUNCHED\n\nBackground work still running:\n${grandLine}`,
              { state: "running" },
            ),
            delivered("msg_report_2"),
            execOk(GRAND),
            grandReport("msg_g1", "GRAND_OK", { tag: "background-result" }),
            execStart(CHILD),
            ev("session.inbox.delivered", { sessionID: CHILD, inboxID: "msg_g1" }),
            childStep(2),
            childSaid("ALL_OK", 2),
            execOk(CHILD),
            childReport("msg_report_3", "ALL_OK"),
            delivered("msg_report_3"),
            ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
            ...promptSeq(),
            execStart(),
            ...callAgain(),
            execOk(),
            execStart(CHILD),
            childStep(3),
            ...callGrandAgain("call-grand-resumed").filter((_, i) => i !== 3 && i !== 4),
            childSaid("RESUMED_GRAND", 3),
            execOk(CHILD),
            childReport(
              "msg_report_4",
              `RESUMED_GRAND\n\nBackground work still running:\n${grandLine}`,
              { state: "running" },
            ),
            execStart(GRAND),
            textEnded("msg_grand_2", "GRAND_PASSED", GRAND),
            execOk(GRAND),
            grandReport("msg_g2", "GRAND_PASSED", { tag: "background-result" }),
            execStart(CHILD),
            childStep(4),
            childSaid("FINAL", 4),
            execOk(CHILD),
            childReport("msg_report_5", "FINAL"),
          ],
          { version: "2.2.6" },
        );
        yield* w.released("Sleep");
        yield* turn.awaitTerminal();
        yield* turn.interrupt({ requestRuntimeRestart: true });
        yield* thread.turn("continue");
        yield* w.until(() => settled(w.call("Grand")?.status));
        assert.deepEqual(w.call("Grand"), { status: "completed", result: "GRAND_PASSED" });
        yield* w.released("Again", "Grand");
        assert.deepEqual(w.call("Again"), { status: "completed", result: "FINAL" });
      }),
  );

  it.effect(
    "releases a kept subagent above two whose runs OpenCode interrupts itself, the upper one first",
    () =>
      Effect.gen(function* () {
        const { w, harness } = yield* watchedTurn([
          ...launchedAndRunning,
          ...subagentStart(CHILD, "call-grand", GRAND, "Grand"),
          returnedRunning("call-grand", GRAND, CHILD),
          execStart(GRAND),
          childSaid("TESTS_STARTED"),
          execOk(CHILD),
          execOk(),
          childReport(
            "msg_report_1",
            `TESTS_STARTED\n\nBackground work still running:\n${grandLine}`,
            { state: "running" },
          ),
          ...subagentStart(GRAND, "call-great", GREAT, "Great"),
          returnedRunning("call-great", GREAT, GRAND),
          execStart(GREAT),
          execInt(GRAND, { reason: "shutdown" }),
          execInt(GREAT, { reason: "shutdown" }),
        ]);
        yield* harness.awaitEventOf(
          "provider_turn.updated",
          (e) =>
            e.providerTurn.nativeTurnRef?.nativeId === `${GREAT}:turn:1` &&
            e.providerTurn.status === "interrupted",
        );
        yield* passGrace;
        assert.equal(w.call("Great")?.status, "interrupted");
        assert.equal(w.call("Grand")?.status, "interrupted");
        assert.equal(w.call("Sleep")?.status, "completed");
      }),
  );

  it.effect("wakes a parent whose turn ran on after a Stop that found nothing running", () =>
    Effect.gen(function* () {
      const offered = yield* Deferred.make<string | null>();
      const gate = makeProviderReplayGate(["starts"]);
      const { w, turn, thread } = yield* watchedTurn(
        [
          ...reportedRunning,
          delivered("msg_report_1"),
          ...req("session.update", { sessionID: CHILD, permissions: "<any>" }),
          ...promptSeq(),
          ...interruptSeq(CHILD, false),
          ...interruptSeq(SESSION, false),
          ev("session.execution.started", { sessionID: SESSION }, "starts"),
          ...callAgain("call-again", false),
          execOk(),
          execStart(CHILD),
          childStep(2),
          childSaid("TESTS_PASSED", 2),
          execOk(CHILD),
          childReport("msg_report_2", "TESTS_PASSED"),
          execStart(),
        ],
        { replayGate: gate },
      ).pipe(offerLayer((request) => Deferred.succeed(offered, request.detail)));
      yield* turn.awaitTerminal();
      const next = yield* thread.startTurn("hi");
      yield* advance("10 millis");
      assert.isTrue(
        Exit.isFailure(yield* Effect.exit(next.interrupt({ requestRuntimeRestart: true }))),
      );
      gate.release("starts");
      assert.equal(yield* Deferred.await(offered), "TESTS_PASSED");
      assert.deepEqual(w.call("Again"), { status: "completed", result: "TESTS_PASSED" });
    }),
  );

  it.effect("leaves a kept subagent to the reconnect when the stream drops during the wait", () =>
    Effect.gen(function* () {
      let subscriptions = 0;
      const resubscribing = yield* Deferred.make<void>();
      const { harness, w } = yield* watchedTurn(
        [
          ...unseenGrandKept,
          execOk(GRAND),
          ...reconnectBelow({ [CHILD]: { type: "running" } }, { data: [] }),
          ...openRequests([], [], CHILD),
          execOk(CHILD),
          childReport("msg_report_2", "TESTS_PASSED"),
        ],
        {
          version: "2.2.6",
          beforeResponse: (path) =>
            path === "/api/event" && ++subscriptions === 3
              ? Deferred.succeed(resubscribing, undefined).pipe(
                  Effect.andThen(Effect.sleep("6 seconds")),
                )
              : Effect.void,
        },
      );
      yield* passReopenDelay(harness);
      yield* Deferred.await(resubscribing);
      yield* advance("6 seconds");
      yield* w.released("Sleep");
      assert.deepEqual(w.call("Sleep"), { status: "completed", result: "TESTS_PASSED" });
    }),
  );

  it.effect("releases a kept chain once a subagent started unseen below both ends quietly", () =>
    Effect.gen(function* () {
      const { w } = yield* watchedTurn([...unseenGreatKept, execOk(GREAT)], { version: "2.2.6" });
      yield* w.until(() => w.roster()?.length === 2);
      yield* passGrace;
      yield* w.released("Sleep", "Grand");
      assert.deepEqual(w.calls(), {
        Sleep: { status: "completed", result: "CHILD_WAITING" },
        Grand: { status: "completed", result: "GRAND_STARTED" },
      });
    }),
  );

  it.effect(
    "gives a kept subagent the failure grace when its child fails after a subagent it started unseen ends",
    () =>
      Effect.gen(function* () {
        const { w } = yield* watchedTurn(
          [
            ...unseenGreatKept,
            execOk(GREAT),
            subagentReport("msg_great_report", "GREAT_OK", {
              child: GREAT,
              sid: GRAND,
              desc: "Great",
            }),
            ...grandFailed,
          ],
          { version: "2.2.6" },
        );
        yield* w.until(() => w.call("Grand")?.status === "failed");
        yield* advance("6 seconds");
        assert.deepEqual(w.call("Sleep"), { status: "running", result: null });
        yield* passGrace;
        yield* w.until(() => settled(w.call("Sleep")?.status));
        assert.deepEqual(w.call("Sleep"), { status: "completed", result: "CHILD_WAITING" });
      }),
  );

  it.effect(
    "releases a kept subagent that was running when a subagent it started unseen ended only on its own report",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["child-end", "report"]);
        const { w } = yield* watchedTurn(
          [
            ...unseenGrandKept,
            execStart(CHILD),
            childStep(2),
            execOk(GRAND),
            childSaid("TESTS_PASSED", 2),
            execOk(CHILD, "child-end"),
            childReport("msg_report_2", "TESTS_PASSED", { label: "report" }),
          ],
          { version: "2.2.6", replayGate: gate },
        );
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("child-end")));
        yield* advance("4900 millis");
        gate.release("child-end");
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("report")));
        yield* w.until(() => w.childTurn(2) === "completed");
        yield* advance("200 millis");
        assert.deepEqual(w.call("Sleep"), { status: "running", result: null });
        gate.release("report");
        yield* w.until(() => settled(w.call("Sleep")?.status));
        assert.deepEqual(w.call("Sleep"), { status: "completed", result: "TESTS_PASSED" });
      }),
  );

  it.effect(
    "keeps a kept subagent while an unseen subagent above one it started unseen runs again",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["parent-end"]);
        const { w } = yield* watchedTurn(
          [
            ...reportedRunning,
            // The unseen parent already reported once, so OpenCode lists only its own subagent's job.
            ...reconnectBelow(
              { [GREAT]: { type: "running" } },
              { data: [subagentJob(GREAT, PARENT, "job_great")] },
            ),
            execOk(GREAT),
            reportFrom("msg_great_report", PARENT, GREAT),
            execStart(PARENT),
            execOk(PARENT, "parent-end"),
            reportFrom("msg_parent_report", CHILD, PARENT),
            execStart(CHILD),
            childStep(2),
            childSaid("TESTS_PASSED", 2),
            execOk(CHILD),
            childReport("msg_report_2", "TESTS_PASSED"),
          ],
          { version: "2.2.6", replayGate: gate },
        );
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("parent-end")));
        yield* passGrace;
        assert.deepEqual(w.call("Sleep"), { status: "running", result: null });
        gate.release("parent-end");
        yield* w.until(() => settled(w.call("Sleep")?.status));
        assert.deepEqual(w.call("Sleep"), { status: "completed", result: "TESTS_PASSED" });
      }),
  );

  it.effect(
    "keeps a kept subagent whose quiet run ends between the end and the report of a subagent it started unseen",
    () =>
      Effect.gen(function* () {
        const { w } = yield* watchedTurn(
          [
            ...unseenGrandKept,
            execStart(CHILD),
            execOk(GRAND),
            execOk(CHILD),
            grandReportAt(),
            execStart(CHILD),
            childStep(3),
            childSaid("TESTS_PASSED", 3),
            execOk(CHILD),
            childReport("msg_report_2", "TESTS_PASSED"),
          ],
          { version: "2.2.6" },
        );
        yield* w.until(() => settled(w.call("Sleep")?.status));
        assert.deepEqual(w.call("Sleep"), { status: "completed", result: "TESTS_PASSED" });
      }),
  );

  it.effect(
    "waits for the report of a subagent started unseen when a quiet end below its caller walks up",
    () =>
      Effect.gen(function* () {
        const { w } = yield* watchedTurn(
          [
            ...keptChain,
            ...chainReconnect(
              { [SIBLING]: { type: "running" } },
              { data: [subagentJob(SIBLING, CHILD, "job_sibling")] },
              { data: [] },
            ),
            execOk(SIBLING),
            execStart(GRAND),
            execOk(GRAND),
            reportFrom("msg_sibling_report", CHILD, SIBLING),
            execStart(CHILD),
            childStep(3),
            childSaid("SIBLING_DONE", 3),
            execOk(CHILD),
            childReport("msg_report_3", "SIBLING_DONE"),
          ],
          { version: "2.2.6" },
        );
        yield* w.until(() => settled(w.call("Sleep")?.status));
        assert.deepEqual(w.call("Sleep"), { status: "completed", result: "SIBLING_DONE" });
        yield* passGrace;
        yield* w.until(() => settled(w.call("Grand")?.status));
        assert.deepEqual(w.call("Grand"), { status: "completed", result: "GRAND_STARTED" });
      }),
  );

  it.effect(
    "keeps a kept subagent whose later report, held with an earlier one naming only an ended subagent, names a Code Mode script",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["final"]);
        const offered =
          yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { w, thread } = yield* watchedTurn(
          [
            ...heldTurn2Report,
            execStart(CHILD),
            childStep(3),
            childSaid("STARTED_CODEMODE", 3),
            execOk(CHILD),
            childReport(
              "msg_report_3",
              "STARTED_CODEMODE\n\nBackground work still running:\n- Code Mode script (job_1)",
              { state: "running" },
            ),
            delivered("msg_report_3"),
            execOk(),
            childReport("msg_report_4", "CHILD_DONE", { label: "final" }),
          ],
          { version: "2.2.6", replayGate: gate },
        ).pipe(offerLayer((r) => Deferred.succeed(offered, r).pipe(Effect.asVoid)));
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("final")));
        yield* startContinuation(thread, yield* Deferred.await(offered));
        yield* w.until(() => w.childTurn(3) === "completed");
        yield* passGrace;
        assert.deepEqual(w.call("Sleep"), { status: "running", result: null });
        gate.release("final");
        yield* w.until(() => settled(w.call("Sleep")?.status));
        assert.deepEqual(w.call("Sleep"), { status: "completed", result: "CHILD_DONE" });
      }),
  );

  it.effect(
    "leaves a held report naming only an ended subagent to its kept subagent's run when that is running again",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["child-end", "final"]);
        const offered =
          yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { w, thread } = yield* watchedTurn(
          [
            ...heldTurn2Report,
            execOk(),
            execStart(CHILD),
            childStep(3),
            childSaid("CHILD_DONE", 3),
            execOk(CHILD, "child-end"),
            childReport("msg_report_3", "CHILD_DONE", { label: "final" }),
          ],
          { version: "2.2.6", replayGate: gate },
        ).pipe(offerLayer((r) => Deferred.succeed(offered, r).pipe(Effect.asVoid)));
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("child-end")));
        yield* startContinuation(thread, yield* Deferred.await(offered));
        yield* advance("4900 millis");
        gate.release("child-end");
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("final")));
        yield* advance("200 millis");
        assert.deepEqual(w.call("Sleep"), { status: "running", result: null });
        gate.release("final");
        yield* w.until(() => settled(w.call("Sleep")?.status));
        assert.deepEqual(w.call("Sleep"), { status: "completed", result: "CHILD_DONE" });
      }),
  );

  it.effect("tracks a subagent that one started unseen starts while the stream is up", () =>
    Effect.gen(function* () {
      const greatLine = `- subagent (General, sessionID: ${GREAT}): Great`;
      const gate = makeProviderReplayGate(["great-end"]);
      const { w } = yield* watchedTurn(
        [
          ...unseenGrandKept,
          ev("session.created", childCreated(GREAT, { parentID: GRAND, title: "Great" })),
          execStart(GREAT),
          execOk(GRAND),
          grandReport(
            "msg_grand_running",
            `GRAND_WAITING\n\nBackground work still running:\n${greatLine}`,
            { state: "running", tag: "background-result" },
          ),
          execStart(CHILD),
          childStep(2),
          childSaid("CHILD_WAIT_GREAT", 2),
          execOk(CHILD),
          childReport(
            "msg_report_2",
            `CHILD_WAIT_GREAT\n\nBackground work still running:\n${greatLine}`,
            { state: "running" },
          ),
          execOk(GREAT, "great-end"),
        ],
        { version: "2.2.6", replayGate: gate },
      );
      assert.isTrue(yield* Effect.promise(() => gate.waitForReached("great-end")));
      yield* w.until(() => w.childTurn(2) === "completed");
      yield* passGrace;
      assert.deepEqual(w.call("Sleep"), { status: "running", result: null });
      gate.release("great-end");
      yield* passGrace;
      yield* w.released("Sleep");
      assert.deepEqual(w.call("Sleep"), { status: "completed", result: "CHILD_WAIT_GREAT" });
    }),
  );

  it.effect(
    "tracks a subagent that a kept subagent starts in a busy period that began while the stream was down",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["grand-end"]);
        const { w } = yield* watchedTurn(
          [
            ...reportedRunning,
            ...reconnectBelow({ [CHILD]: { type: "running" } }, { data: [] }),
            ...openRequests([], [], CHILD),
            ev("session.created", childCreated(GRAND, { parentID: CHILD, title: "Grand" })),
            ...instructionsPut(GRAND),
            execStart(GRAND),
            execOk(CHILD),
            childReport(
              "msg_report_2",
              `CHILD_LAUNCHED_GRAND\n\nBackground work still running:\n${grandLine}`,
              { state: "running" },
            ),
            execOk(GRAND, "grand-end"),
          ],
          { version: "2.2.6", replayGate: gate },
        );
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("grand-end")));
        yield* passGrace;
        assert.deepEqual(w.call("Sleep"), { status: "running", result: null });
        gate.release("grand-end");
        yield* passGrace;
        yield* w.released("Sleep");
        assert.deepEqual(w.call("Sleep"), { status: "completed", result: "CHILD_LAUNCHED_GRAND" });
      }),
  );

  it.effect("leaves the Code Mode agents of a subagent started unseen to its script", () =>
    Effect.gen(function* () {
      const WORKER = "ses_f1485c529ffeCodeModeWorker0";
      const gate = makeProviderReplayGate(["final"]);
      const { w } = yield* watchedTurn(
        [
          ...unseenGrandKept,
          execOk(GRAND),
          grandReport(
            "msg_grand_running",
            "GRAND_WAITING\n\nBackground work still running:\n- Code Mode script (job_cm)",
            { state: "running", tag: "background-result" },
          ),
          execStart(CHILD),
          childStep(2),
          childSaid("CHILD_WAIT_CM", 2),
          execOk(CHILD),
          childReport(
            "msg_report_2",
            `CHILD_WAIT_CM\n\nBackground work still running:\n- Code Mode script (job_cm, in ${GRAND})`,
            { state: "running" },
          ),
          ev(
            "session.created",
            childCreated(WORKER, {
              parentID: GRAND,
              metadata: { codemodeAgent: { childID: WORKER, structured: false, kind: "agent" } },
            }),
          ),
          execStart(WORKER),
          execOk(WORKER),
          childReport("msg_report_3", "CHILD_DONE", { label: "final" }),
        ],
        { version: "2.2.6", replayGate: gate },
      );
      assert.isTrue(yield* Effect.promise(() => gate.waitForReached("final")));
      yield* w.until(() => w.childTurn(2) === "completed");
      yield* passGrace;
      assert.deepEqual(w.call("Sleep"), { status: "running", result: null });
      gate.release("final");
      yield* w.until(() => settled(w.call("Sleep")?.status));
      assert.deepEqual(w.call("Sleep"), { status: "completed", result: "CHILD_DONE" });
    }),
  );

  it.effect(
    "keeps a subagent called again while what it started unseen, two levels deep, still runs",
    () =>
      Effect.gen(function* () {
        const gate = makeProviderReplayGate(["great-end"]);
        const { w } = yield* watchedTurn(
          [
            ...grandDoneThenUnseen(
              { [UNSEEN_MID]: { type: "running" }, [GREAT]: { type: "running" } },
              { data: [subagentJob(UNSEEN_MID, GRAND), subagentJob(GREAT, UNSEEN_MID)] },
            ),
            execStart(CHILD),
            childStep(4),
            ...callGrandAgain("call-grand-again"),
            childSaid("CHILD_AGAIN", 4),
            execOk(CHILD),
            childReport("msg_report_4", running("CHILD_AGAIN"), { state: "running" }),
            execStart(GRAND),
            textEnded("msg_grand_again", "GRAND_WAITING_2", GRAND),
            execOk(GRAND),
            grandReport(
              "msg_grand_running_2",
              `GRAND_WAITING_2\n\nBackground work still running:\n- subagent (General, sessionID: ${UNSEEN_MID}): Mid`,
              { state: "running", tag: "background-result" },
            ),
            execStart(CHILD),
            execOk(CHILD),
            execOk(UNSEEN_MID),
            execOk(GREAT, "great-end"),
          ],
          { version: "2.2.6", replayGate: gate },
        );
        assert.isTrue(yield* Effect.promise(() => gate.waitForReached("great-end")));
        yield* w.until(() => w.childTurn(5) === "completed");
        yield* passGrace;
        assert.deepEqual(w.calls(), {
          Sleep: { status: "running", result: null },
          Grand: { status: "running", result: null },
        });
        gate.release("great-end");
        yield* passGrace;
        yield* w.released("Sleep", "Grand");
        assert.deepEqual(w.calls(), {
          Sleep: { status: "completed", result: "CHILD_AGAIN" },
          Grand: { status: "completed", result: "GRAND_WAITING_2" },
        });
      }),
  );

  it.effect(
    "moves a chain started unseen under a subagent called again, though OpenCode lists the idle middle one only as stored",
    () =>
      Effect.gen(function* () {
        const { w } = yield* watchedTurn(
          [
            ...reportedRunning,
            ...reconnectBelow(
              { [GREAT]: { type: "running" } },
              { data: [subagentJob(UNSEEN_MID, GRAND), subagentJob(GREAT, UNSEEN_MID)] },
            ),
            ...callsGrandAgain,
            execStart(GRAND),
            textEnded("msg_grand_2", "GRAND_WAITING", GRAND),
            execOk(GRAND),
            grandReport(
              "msg_grand_running",
              `GRAND_WAITING\n\nBackground work still running:\n- subagent (General, sessionID: ${GREAT}): Great`,
              { state: "running", tag: "background-result" },
            ),
            execStart(CHILD),
            execOk(CHILD),
            execOk(GREAT),
          ],
          { version: "2.2.6" },
        );
        yield* w.until(() => w.childTurn(3) === "completed");
        yield* passGrace;
        yield* w.released("Sleep", "Grand");
        assert.deepEqual(w.calls(), {
          Sleep: { status: "completed", result: "CHILD_AGAIN" },
          Grand: { status: "completed", result: "GRAND_WAITING" },
        });
      }),
  );

  it.effect(
    "waits for the report of a subagent started unseen below a finished subagent when its caller ends quietly",
    () =>
      Effect.gen(function* () {
        const { w } = yield* watchedTurn(
          [
            ...grandDoneThenUnseen(
              { [GREAT]: { type: "running" } },
              { data: [subagentJob(GREAT, GRAND)] },
            ),
            execOk(GREAT),
            execStart(CHILD),
            execOk(CHILD),
            reportFrom("msg_great_report", GRAND, GREAT),
            execStart(GRAND),
            textEnded("msg_grand_again", "GRAND_AGAIN", GRAND),
            execOk(GRAND),
            reportFrom("msg_grand_again", CHILD, GRAND),
            execStart(CHILD),
            childStep(5),
            childSaid("CHILD_GOT_GREAT", 5),
            execOk(CHILD),
            childReport("msg_report_5", "CHILD_GOT_GREAT"),
          ],
          { version: "2.2.6" },
        );
        yield* w.until(() => w.childTurn(4) === "completed");
        yield* w.until(() => settled(w.call("Sleep")?.status));
        assert.deepEqual(w.call("Sleep"), { status: "completed", result: "CHILD_GOT_GREAT" });
      }),
  );

  it.effect("keeps a kept subagent until the last of two subagents it started unseen ends", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["second-end", "report"]);
      const { w } = yield* watchedTurn(
        [
          ...reportedRunning,
          ...reconnectBelow(
            { [GRAND]: { type: "running" }, [GRAND2]: { type: "running" } },
            jobsBelow(
              { kind: "subagent", status: "running", childSessionID: GRAND },
              { kind: "subagent", status: "running", childSessionID: GRAND2 },
            ),
          ),
          execOk(GRAND),
          execOk(GRAND2, "second-end"),
          grandReportAt("report"),
          execStart(CHILD),
          childStep(2),
          childSaid("BOTH_DONE", 2),
          execOk(CHILD),
          childReport("msg_report_2", "BOTH_DONE"),
        ],
        { version: "2.2.6", replayGate: gate },
      );
      assert.isTrue(yield* Effect.promise(() => gate.waitForReached("second-end")));
      yield* advance("4900 millis");
      gate.release("second-end");
      assert.isTrue(yield* Effect.promise(() => gate.waitForReached("report")));
      yield* advance("200 millis");
      assert.deepEqual(w.call("Sleep"), { status: "running", result: null });
      gate.release("report");
      yield* w.until(() => settled(w.call("Sleep")?.status));
      assert.deepEqual(w.call("Sleep"), { status: "completed", result: "BOTH_DONE" });
    }),
  );

  it.effect.each([
    { name: "nothing runs below it", active: {}, result: "TESTS_STARTED" },
    {
      name: "its session holds only an unread report",
      before: [grandReportAt()],
      active: {},
      result: "TESTS_STARTED",
    },
    {
      name: "its child runs again",
      active: { [CHILD]: { type: "running" } },
      result: "TESTS_PASSED",
    },
  ])(
    "after a reconnect, judges a kept subagent by its sessions when $name",
    ({ before = [], active, result }) =>
      Effect.gen(function* () {
        const { w } = yield* watchedTurn([
          ...reportedRunning,
          ...before,
          ...resubscribed(active),
          ...(CHILD in active
            ? [
                childStep(2),
                childSaid("TESTS_PASSED", 2),
                execOk(CHILD),
                childReport("msg_report_2", "TESTS_PASSED"),
              ]
            : []),
        ]);
        yield* w.released("Sleep");
        assert.deepEqual(w.call("Sleep"), { status: "completed", result });
      }),
  );

  it.effect("reports a kept subagent whose remaining work died with the OpenCode server", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed(
        [
          ...reportedRunning,
          ...reconnectBelow({}, { data: [childShell] }, [], childShellReads(false)),
        ],
        { version: "2.2.6" },
      );
      yield* thread.turn("hi");
      const lost = yield* harness.awaitEventOf("background_work.lost");
      assert.deepEqual(
        lost.tasks.map((task) => task.taskId),
        [`attempt:${threadId}:1:call-background`],
      );
      const subagent = harness.subagents()[0];
      assert.equal(subagent?.status, "interrupted");
      assert.equal(subagent?.result, "TESTS_STARTED");
    }),
  );

  it.effect("keeps a kept subagent when its caller's turn was cut while the stream was down", () =>
    Effect.gen(function* () {
      const cutTurn = reconnected({}, undefined, { content: [], finish: undefined });
      const { turn, w } = yield* watchedTurn(
        [
          ...promptSeq("<any>", PROMPT_ID),
          ...launchedAndRunning.slice(promptSeq().length),
          childSaid("TESTS_STARTED"),
          execOk(CHILD),
          childReport("msg_report_1", STARTED, { state: "running" }),
          ...reconnectBelow(
            { [GRAND]: { type: "running" } },
            grandJob,
            cutTurn.slice(2 + activeSeq({}).length),
          ),
        ],
        { version: "2.2.6" },
      );
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      assert.equal(w.call("Sleep")?.status, "running");
      assert.lengthOf(w.roster() ?? [], 1);
    }),
  );

  it.effect("gives native subagents T3 Code's instructions without the thread's model", () =>
    Effect.gen(function* () {
      const forSubagents = buildRuntimeInstructions({ harness: "OpenCode" });
      const { thread } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        ...subagentStart(SESSION, "call-middle", MIDDLE, "Middle", true, forSubagents),
        returnedRunning("call-middle", MIDDLE),
        execStart(MIDDLE),
        ...subagentStart(MIDDLE, "call-deep", DEEP, "Deep", true, forSubagents),
        // A child of a session T3 Code does not own gets nothing.
        ev("session.created", childCreated(CHILD, { parentID: "ses_unowned" })),
        execOk(),
      ]);
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
    }),
  );

  it.effect("stops a foreground subagent's background subagent after the turn ended", () =>
    Effect.gen(function* () {
      const offered = yield* Deferred.make<void>();
      const { harness, thread, session } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        ...subagentStart(SESSION, "call-middle", MIDDLE, "Middle", false),
        execStart(MIDDLE),
        ...subagentStart(MIDDLE, "call-deep", DEEP, "Deep", true),
        returnedRunning("call-deep", DEEP, MIDDLE),
        execStart(DEEP),
        execOk(MIDDLE),
        ev("session.tool.success", {
          ...toolOf(SESSION, "call-middle"),
          content: [{ type: "text", text: `<subagent sessionID="${MIDDLE}" state="completed">` }],
          metadata: { sessionID: MIDDLE, status: "completed", truncated: false },
          executed: false,
        }),
        execOk(),
        ...interruptSeq(DEEP),
        execInt(DEEP),
        subagentReport("msg_deep_report", "DEEP_OK", {
          child: DEEP,
          sid: MIDDLE,
          desc: "Deep",
          state: "cancelled",
        }),
        execStart(MIDDLE),
        ...interruptSeq(MIDDLE),
        execInt(MIDDLE),
        execStart(),
      ]).pipe(offerLayer(() => Deferred.succeed(offered, undefined).pipe(Effect.asVoid)));
      const { turn, terminal } = yield* thread.turn("hi");
      assert.equal(terminal.status, "completed");
      assert.equal(harness.subagents().find((s) => s.title === "Deep")?.status, "running");
      assert.isTrue(
        yield* session.hasPendingBackgroundWorkForThread!(thread.currentProviderThread()),
      );
      yield* turn.interrupt({ requestRuntimeRestart: true });
      yield* Deferred.await(offered);
      assert.equal(harness.subagents().find((s) => s.title === "Deep")?.status, "interrupted");
      assert.deepEqual(
        harness
          .providerTurns()
          .flatMap((t) =>
            t.nativeTurnRef?.nativeId?.startsWith(`${MIDDLE}:turn:`)
              ? [t.nativeTurnRef.nativeId]
              : [],
          ),
        [`${MIDDLE}:turn:1`],
      );
    }),
  );

  it.effect.each([
    {
      when: "with the next message",
      afterStop: [execInt(CHILD), stoppedReport],
      next: [
        delivered("msg_report"),
        ...callAgain(),
        execStart(CHILD),
        execOk(),
        ...bgWake("msg_report_2", "AGAIN_OK"),
      ],
      again: ["completed"],
    },
    {
      when: "after a call that joined the stopped run",
      afterStop: [],
      next: [...callAgain(), execOk(), execInt(CHILD), ...stoppedWake, execStart()],
      again: ["interrupted"],
    },
  ])("tells a stopped subagent's old report from its next run when it comes $when", (row) =>
    Effect.gen(function* () {
      const offered = yield* Deferred.make<string | null>();
      const { harness, thread, session } = yield* openResumed([
        ...launchedAndRunning,
        ...interruptSeq(CHILD),
        // Interrupting the agent also drops the wake this report asked for.
        ...row.afterStop,
        ...interruptSeq(),
        execInt(),
        ...promptSeq(),
        execStart(),
        delivered(turnNativeId(2, yield* DateTime.now)),
        ...row.next,
      ]).pipe(
        offerLayer((request) => Deferred.succeed(offered, request.detail).pipe(Effect.asVoid)),
      );
      const turn = yield* thread.startTurn("hi");
      const { subagent } = yield* harness.awaitEventOf(
        "subagent.updated",
        (e) => e.subagent.childThreadId !== null,
      );
      yield* turn.interrupt({ requestRuntimeRestart: true });
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      // The child's end or cancellation report can still be in flight when Stop settles.
      const isTaskRunning = yield* session.backgroundTaskProbeAfterStop!(
        thread.currentProviderThread(),
      );
      assert.isFalse(isTaskRunning(subagent.nativeTaskRef!.nativeId!));
      if (row.afterStop.length > 0) assert.isFalse(yield* session.hasPendingBackgroundWork!);
      yield* thread.turn("go ahead");
      const detail = yield* Deferred.await(offered);
      if (row.again.includes("completed")) assert.include(detail, "AGAIN_OK");
      else assert.isNull(detail);
      assert.deepEqual(
        harness.subagents().map((each) => each.status),
        ["interrupted", ...row.again],
      );
    }),
  );

  it.effect("reports unanswered Stop as timeout and ignores its late end on the next turn", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["late-end"]);
      const { thread } = yield* openResumed(
        [
          ...promptSeq(),
          ...req("session.interrupt", { sessionID: SESSION }, "<hang>"),
          ev("session.execution.succeeded", { sessionID: SESSION }, "late-end"),
          ...promptSeq(),
          execStart(),
          execFail({ type: "provider", message: "second turn failed" }),
        ],
        { replayGate: gate },
      );
      const t1 = yield* thread.startTurn("hi");
      const stop = yield* t1.interrupt().pipe(Effect.exit, Effect.forkScoped);
      yield* TestClock.adjust("11 seconds");
      const stopExit = yield* Fiber.join(stop);
      assert.propertyVal(
        Exit.isFailure(stopExit) ? Cause.squash(stopExit.cause) : { _tag: "ok" },
        "_tag",
        "ProviderAdapterInterruptTimeoutError",
      );
      gate.release("late-end");
      assert.equal((yield* t1.awaitTerminal()).status, "interrupted");
      assert.equal((yield* thread.turn("hi")).terminal.failure?.message, "second turn failed");
    }),
  );

  // regression: #65644
  it.effect("sends MCP app notes once with a turn or steer, and again after a compaction", () =>
    Effect.gen(function* () {
      const prompts: Array<unknown> = [];
      const { thread } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          ...steerSeq(STEER_ID, "follow up"),
          delivered(STEER_ID),
          execOk(),
          ...promptSeq(),
          execStart(),
          ev("session.compaction.ended", {
            sessionID: SESSION,
            reason: "auto",
            text: "",
            recent: "",
          }),
          execOk(),
          ...promptSeq(),
          execStart(),
          execOk(),
        ],
        { onPrompt: (input) => prompts.push(input) },
      );
      const turn = yield* thread.startTurn("hi", {
        appContext: [{ key: "mcp_app_item-1", text: "The user picked BLUE" }],
      });
      yield* turn.awaitStarted();
      const appContext = [
        { key: "mcp_app_item-1", text: "The user picked BLUE" },
        { key: "mcp_app_item-2", text: "The user picked RED" },
      ];
      yield* turn.steer("follow up", { appContext });
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      for (const text of ["seen", "compacted"]) {
        const next = yield* thread.startTurn(text, { appContext });
        assert.equal((yield* next.awaitTerminal()).status, "completed");
      }
      const sent = prompts.map((prompt) => JSON.stringify(prompt));
      assert.deepEqual(
        sent.map((prompt) => [prompt.includes("picked BLUE"), prompt.includes("picked RED")]),
        [
          [true, false],
          [false, true],
          [false, false],
          [true, true],
        ],
      );
    }),
  );

  it.effect("sends a prompt under a new ID when a restored database repeats its attempt", () =>
    Effect.gen(function* () {
      const prompts: Array<{ readonly id?: unknown }> = [];
      const run = [...promptSeq("<any>", "<any>"), execStart(), execOk()];
      const { harness, thread } = yield* openResumed([...run, ...run], {
        onPrompt: (input) => prompts.push(input as { readonly id?: unknown }),
      });
      const attemptId = RunAttemptId.make(`attempt:${threadId}:1`);
      for (const text of ["Reply with TWO", "Reply with THREE"]) {
        const turn = yield* thread.startTurn(text, { attemptId });
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        // Rollback and fork cut at the stored ID, so it must be the one OpenCode was sent.
        const stored = harness.eventsOf("provider_turn.updated").at(-1)?.providerTurn.nativeTurnRef;
        assert.equal(stored?.nativeId, prompts.at(-1)?.id);
        yield* TestClock.adjust("1 second");
      }
      assert.lengthOf(prompts, 2);
      assert.notEqual(prompts[0]?.id, prompts[1]?.id);
    }),
  );

  // regression: #65216
  it.effect("ends a turn on Stop when OpenCode dropped it without an event", () =>
    Effect.gen(function* () {
      const { thread } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        ...interruptSeq(SESSION, false),
        ...activeSeq(),
        ...activeSeq(),
        ...promptSeq(),
        execStart(),
        execOk(),
      ]);
      const turn = yield* thread.startTurn("hi");
      yield* turn.interrupt();
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
    }),
  );

  it.effect.each([
    { child: "also let go", listed: {} },
    { child: "still running", listed: { [CHILD]: { type: "running" } } },
  ])(
    "starts the next turn once OpenCode has let go of a stopped one without an event, its subagent $child",
    ({ listed }) =>
      Effect.gen(function* () {
        const { harness, thread, session } = yield* openResumed([
          ...promptSeq(),
          execStart(),
          ...subagentStart(SESSION, "call-child", CHILD, "Sleep", false),
          execStart(CHILD),
          modelSel(CHILD, "started"),
          ...interruptSeq(),
          ...activeSeq({ [SESSION]: { type: "running" } }),
          ...activeSeq(listed),
          ...activeSeq(listed),
          ...promptSeq(),
          // The missing end can still arrive, and belongs to the stopped turn.
          execInt(),
          execStart(),
          execOk(),
        ]);
        const turn = yield* thread.startTurn("hi");
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/started",
        );
        yield* turn.interrupt();
        assert.isTrue(Exit.isFailure(yield* thread.startTurn("hi").pipe(Effect.exit)));
        const next = yield* thread.turn("hi");
        assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
        assert.equal(next.terminal.status, "completed");
        assert.equal(
          yield* session.hasPendingBackgroundWorkForThread!(thread.currentProviderThread()),
          CHILD in listed,
        );
      }),
  );

  it.effect("keeps a turn open on Stop while its prompt has not started", () =>
    Effect.gen(function* () {
      const { thread } = yield* openResumed([
        ...promptSeq(),
        ...interruptSeq(SESSION, false),
        ...interruptSeq(),
        execStart(),
        execInt(),
      ]);
      const turn = yield* thread.startTurn("hi");
      assert.isTrue(Exit.isFailure(yield* turn.interrupt().pipe(Effect.exit)));
      yield* turn.interrupt();
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
    }),
  );

  // regression: #69280
  it.effect("ends a turn on Stop when Stop cut off the sending of its prompt", () =>
    Effect.gen(function* () {
      const sending = yield* Deferred.make<void>();
      const { harness, thread } = yield* openResumed(
        [...promptSeq(), ...interruptSeq(SESSION, false)],
        {
          beforeResponse: (path) =>
            path.endsWith("/prompt")
              ? Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
        },
      );
      const starting = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
      yield* Deferred.await(sending);
      const { providerTurn } = yield* harness.awaitEventOf("provider_turn.updated");
      yield* Fiber.interrupt(starting);
      yield* harness.session.interruptTurn({
        providerThread: thread.currentProviderThread(),
        providerTurnId: providerTurn.id,
      });
      assert.equal((yield* harness.awaitEventOf("turn.terminal")).status, "interrupted");
    }),
  );

  it.effect.each([
    {
      text: "/compact",
      path: "/compact",
      sends: reqData(
        "session.compact",
        { sessionID: SESSION },
        {
          id: PROMPT_ID,
          sessionID: SESSION,
          time: { created: 1790656601410 },
          type: "compaction",
          payload: {},
          delivery: "steer",
        },
      ),
    },
    {
      text: "/goal pause",
      path: "/command",
      sends: [
        ...req("command.list", "<any>", dirResp([{ name: "goal" }])),
        ...msgList([]),
        ...req("session.command", { sessionID: SESSION, name: "goal", text: "pause" }, null),
      ],
    },
  ])("ends a turn on Stop when Stop cut off the sending of $text", ({ text, path, sends }) =>
    Effect.gen(function* () {
      const sending = yield* Deferred.make<void>();
      const { harness, thread } = yield* openResumed([...sends, ...interruptSeq(SESSION, false)], {
        // Native goals, whose controls start no execution.
        version: "2.2.5",
        beforeResponse: (requested) =>
          requested.startsWith(`/api/session/${SESSION}`) && requested.endsWith(path)
            ? Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never))
            : Effect.void,
      });
      const starting = yield* thread.startTurn(text).pipe(Effect.forkScoped);
      yield* Deferred.await(sending);
      const { providerTurn } = yield* harness.awaitEventOf("provider_turn.updated");
      yield* Fiber.interrupt(starting);
      yield* harness.session.interruptTurn({
        providerThread: thread.currentProviderThread(),
        providerTurnId: providerTurn.id,
      });
      assert.equal((yield* harness.awaitEventOf("turn.terminal")).status, "interrupted");
    }),
  );

  it.effect("stops the run of a prompt that reached OpenCode after Stop cut off its sending", () =>
    Effect.gen(function* () {
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const sending = yield* Deferred.make<void>();
      const gate = makeProviderReplayGate(["arrived"]);
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq(),
          ...interruptSeq(SESSION, false),
          ev(
            "session.inbox.enqueued",
            {
              inboxID: turnNativeId(1, yield* DateTime.now),
              sessionID: SESSION,
              item: { type: "user", payload: { text: "hi", files: [] }, delivery: "steer" },
            },
            "arrived",
          ),
          execStart(),
          ...interruptSeq(),
          execInt(),
          modelSel(SESSION, "after"),
        ],
        {
          replayGate: gate,
          beforeResponse: (path) =>
            path.endsWith("/prompt")
              ? Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never))
              : Effect.void,
        },
      ).pipe(offerLayer((r) => Effect.sync(() => void offers.push(r))));
      const starting = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
      yield* Deferred.await(sending);
      const { providerTurn } = yield* harness.awaitEventOf("provider_turn.updated");
      yield* Fiber.interrupt(starting);
      yield* harness.session.interruptTurn({
        providerThread: thread.currentProviderThread(),
        providerTurnId: providerTurn.id,
      });
      assert.equal((yield* harness.awaitEventOf("turn.terminal")).status, "interrupted");
      gate.release("arrived");
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/after",
      );
      assert.lengthOf(offers, 0);
    }),
  );

  it.effect(
    "keeps a turn open on Stop when OpenCode queued its prompt before the send was cut off",
    () =>
      Effect.gen(function* () {
        const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
        const sending = yield* Deferred.make<void>();
        const gate = makeProviderReplayGate(["queued"]);
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq(),
            ev(
              "session.inbox.enqueued",
              {
                inboxID: turnNativeId(1, yield* DateTime.now),
                sessionID: SESSION,
                item: { type: "user", payload: { text: "hi", files: [] }, delivery: "steer" },
              },
              "queued",
            ),
            modelSel(SESSION, "queued"),
            ...interruptSeq(SESSION, false),
            execStart(),
            ...interruptSeq(),
            execInt(),
          ],
          {
            replayGate: gate,
            beforeResponse: (path) =>
              path.endsWith("/prompt")
                ? Deferred.succeed(sending, undefined).pipe(Effect.andThen(Effect.never))
                : Effect.void,
          },
        ).pipe(offerLayer((r) => Effect.sync(() => void offers.push(r))));
        const starting = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
        yield* Deferred.await(sending);
        const { providerTurn } = yield* harness.awaitEventOf("provider_turn.updated");
        gate.release("queued");
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/queued",
        );
        yield* Fiber.interrupt(starting);
        const stop = harness.session.interruptTurn({
          providerThread: thread.currentProviderThread(),
          providerTurnId: providerTurn.id,
        });
        assert.isTrue(Exit.isFailure(yield* Effect.exit(stop)));
        yield* stop;
        assert.equal((yield* harness.awaitEventOf("turn.terminal")).status, "interrupted");
        assert.lengthOf(offers, 0);
      }),
  );

  it.effect("checks server after prompt 502 and reports still-stopping on next turn", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...req(
          "session.prompt",
          { sessionID: SESSION, text: "<any>" },
          { status: 502, body: { _tag: "UnknownError", message: "bad gateway" } },
        ),
        ...activeSeq({ [SESSION]: { type: "running" } }),
        ...req(
          "session.interrupt",
          { sessionID: SESSION },
          { status: 502, body: { _tag: "UnknownError", message: "bad gateway" } },
        ),
      ]);
      yield* thread.startTurn("hi").pipe(Effect.ignore);
      assert.equal(
        (yield* harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 1)).status,
        "failed",
      );
      assert.equal((yield* thread.turn("hi")).terminal.failure?.message, OPENCODE_2_STILL_STOPPING);
    }),
  );

  it.effect.each([
    {
      when: "the interrupt fails",
      stop: req(
        "session.interrupt",
        { sessionID: SESSION },
        { status: 502, body: { _tag: "UnknownError", message: "bad gateway" } },
      ),
    },
    {
      when: "the last check fails",
      stop: [
        ...interruptSeq(),
        ...req("session.active", undefined, {
          status: 502,
          body: { _tag: "UnknownError", message: "bad gateway" },
        }),
      ],
    },
    {
      when: "the last check stalls",
      stop: [...interruptSeq(), ...req("session.active", undefined, "<hang>")],
    },
    {
      when: "the run outlasts the wait",
      stop: [...interruptSeq(), ...activeSeq({ [SESSION]: { type: "running" } })],
    },
  ])("marks the prompt dropped when OpenCode is still stopping and $when", ({ stop }) =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...req(
          "session.prompt",
          { sessionID: SESSION, text: "<any>" },
          { status: 502, body: { _tag: "UnknownError", message: "bad gateway" } },
        ),
        ...activeSeq({ [SESSION]: { type: "running" } }),
        ...stop,
      ]);
      yield* thread.startTurn("hi").pipe(Effect.ignore);
      yield* harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 1);
      const next = yield* thread.turn("hi").pipe(Effect.forkScoped);
      yield* TestClock.adjust("5 seconds");
      const { terminal } = yield* Fiber.join(next);
      assert.equal(terminal.failure?.message, OPENCODE_2_STILL_STOPPING);
      assert.isTrue(terminal.promptDropped);
    }),
  );

  it.effect("sends the next prompt once OpenCode has stopped the run it still had", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["ended"]);
      const { harness, thread } = yield* openResumed(
        [
          ...req(
            "session.prompt",
            { sessionID: SESSION, text: "<any>" },
            { status: 502, body: { _tag: "UnknownError", message: "bad gateway" } },
          ),
          ...activeSeq({ [SESSION]: { type: "running" } }),
          ...interruptSeq(),
          ev("session.execution.interrupted", { sessionID: SESSION }, "ended"),
          modelSel(SESSION, "ended"),
          ...req("session.switchModel"),
          ...promptSeq(),
          execStart(),
          execOk(),
        ],
        { replayGate: gate },
      );
      yield* thread.startTurn("hi").pipe(Effect.ignore);
      const next = yield* thread.turn("hi").pipe(Effect.forkScoped);
      yield* TestClock.adjust("1 second");
      gate.release("ended");
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/ended",
      );
      yield* TestClock.adjust("50 millis");
      assert.equal((yield* Fiber.join(next)).terminal.status, "completed");
    }),
  );

  it.effect("moves session on worktree change and forgets thread when deleted outside T3", () =>
    Effect.gen(function* () {
      const target = "/work/opencode2-feature";
      const h = yield* openHarness(
        withInstructions([
          ...opening,
          ...dirModels(target),
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...openRequests(),
          ...activeSeq(),
          ...req("session.move", { sessionID: SESSION, directory: target }),
          ...launchedAndRunning,
          ev("form.created", { form: { ...colorForm, sessionID: CHILD } }),
          execOk(),
          ...req("session.update", { sessionID: CHILD, permissions: "<any>" }),
          ...req(
            "session.prompt",
            { sessionID: SESSION, text: "<any>" },
            {
              status: 404,
              body: {
                _tag: "SessionNotFoundError",
                sessionID: SESSION,
                message: `Session not found: ${SESSION}`,
              },
            },
          ),
        ]),
      );
      const thread = yield* h.ensureThread({
        existingProviderThread: baseProviderThread(yield* DateTime.now),
        runtimePolicy: policy("full-access", target),
      });
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      assert.equal(h.subagents()[0]?.status, "running");
      yield* thread.startTurn("hi").pipe(Effect.ignore);
      assert.deepInclude(yield* h.awaitEventOf("turn.terminal", (e) => e.status === "failed"), {
        threadDisposition: "broken",
      });
      assert.equal(h.subagents()[0]?.status, "failed");
      assert.deepEqual(
        h.requests().map((request) => request.status),
        ["cancelled"],
      );
      const again = yield* thread.startTurn("hi").pipe(Effect.flip);
      assert.equal(again._tag, "ProviderAdapterProtocolError");
      assert.include(again.message, "not registered");
    }),
  );

  it.effect.each([
    {
      name: "approval",
      request: ev("permission.asked", shellAsk),
      method: "permission.reply",
      body: { sessionID: SESSION, requestID: shellAsk.id, decision: "once" },
      response: { decision: "accept" as const },
      outcome: "Success",
    },
    {
      name: "form",
      request: ev("form.created", { form: colorForm }),
      method: "session.form.reply",
      body: { sessionID: SESSION, formID: colorForm.id, answer: { q0: "Red" } },
      response: { answers: { q0: "Red" } },
      outcome: "Failure",
    },
  ] as const)("ends the turn when the $name response cannot be delivered", (s) =>
    Effect.gen(function* () {
      const fail = { status: 500, body: { _tag: "UnknownError", message: "reply failed" } };
      const { thread } = yield* openResumed(
        [
          ...promptSeq(),
          s.request,
          ...req(s.method, s.body, fail),
          ...req(s.method, s.body, fail),
          ...interruptSeq(),
        ],
        { supervised: true },
      );
      const turn = yield* thread.startTurn("hi", { runtimePolicy: policy("approval-required") });
      const r = yield* turn.awaitRequest();
      const response = yield* turn.respond({ requestId: r.id, ...s.response }).pipe(Effect.result);
      const ended = yield* turn.awaitTerminal();
      assert.equal(ended.status, "failed");
      assert.equal(
        ended.failure?.message,
        "OpenCode is waiting on a request T3 Code couldn't answer.",
      );
      assert.equal(response._tag, s.outcome);
    }),
  );

  it.effect(
    "cancels unsupported forms, routes subagent approvals, and keeps session-scoped allows in rules",
    () =>
      Effect.gen(function* () {
        const child = "ses_f0e5aa64cffelFnoQRL0DAA9BH";
        const { thread } = yield* openResumed(
          [
            ...promptSeq(),
            ev(
              "session.created",
              childCreated(child, { title: "Echo", permissions: supervisedRules }),
            ),
            ...instructionsPut(child),
            ev("permission.asked", { ...shellAsk, sessionID: child }),
            ...permReply(shellAsk.id, child),
            ev("permission.replied", { sessionID: child, requestID: shellAsk.id, reply: "once" }),
            ev("permission.asked", shellAsk),
            ...req("session.update", {
              sessionID: SESSION,
              permissions: [
                ...supervisedRules.slice(0, 3),
                rule("shell", "echo *", "allow"),
                ...supervisedRules.slice(3),
              ],
            }),
            ...permReply(shellAsk.id),
            ev("form.created", {
              form: {
                id: colorForm.id,
                sessionID: SESSION,
                title: "MCP auth",
                metadata: { kind: "mcp" },
                fields: [
                  {
                    key: "authorization",
                    type: "external",
                    url: "https://example.com/authorize",
                    title: "Authorize",
                  },
                ],
              },
            }),
            ...req("session.form.cancel", { sessionID: SESSION, formID: colorForm.id }),
          ],
          { supervised: true },
        );
        const turn = yield* thread.startTurn("hi", { runtimePolicy: policy("approval-required") });
        const r1 = yield* turn.awaitRequest();
        assert.equal(r1.nativeRequestRef?.nativeId, shellAsk.id);
        yield* turn.respond({ requestId: r1.id, decision: "accept" });
        yield* turn.respond({
          requestId: (yield* turn.awaitRequest((r) => r.id !== r1.id)).id,
          decision: "acceptForSession",
        });
        const term = yield* turn.awaitTerminal();
        assert.equal(term.status, "failed");
        assert.include(term.failure?.message ?? "", "asked for a link to open");
      }),
  );

  it.effect("reads own attachments without asking and keeps asking for another thread's", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-oc2-own-" });
      const attachmentsDir = `${root}/attachments`;
      yield* fs.makeDirectory(attachmentsDir);
      yield* fs.symlink(attachmentsDir, `${root}/link`);
      const own = "11111111-1111-4111-8111-111111111111";
      const other = "22222222-2222-4222-8222-222222222222";
      const readAsk = Effect.fnUntraced(function* (id: string, thread: string, folder: string) {
        const path = `${folder}/${thread}-45678901-1234-1234-1234-123456789abc-csv.csv`;
        yield* fs.writeFileString(path, "a,b");
        const t = toolOf(SESSION, `call_${id}`);
        return [
          ev("session.tool.input.started", { ...t, name: "read" }),
          ev("session.tool.called", { ...t, name: "read", input: { path }, executed: false }),
          ev("permission.asked", {
            id,
            sessionID: SESSION,
            action: "external_directory",
            resources: [`${folder}/*`],
            save: [`${folder}/*`],
            source: { type: "tool", messageID: "msg_assistant", id: t.id },
          }),
          ...permReply(id),
        ];
      });
      const { thread } = yield* openResumed(
        [
          ...promptSeq(),
          ...(yield* readAsk("per_own", own, attachmentsDir)),
          // OpenCode repeats the path the model wrote, here through a link.
          ...(yield* readAsk("per_other", other, `${root}/link`)),
          execOk(),
        ],
        { supervised: true, attachmentsDir, appThreadId: ThreadId.make(own) },
      );
      const turn = yield* thread.startTurn("hi", { runtimePolicy: policy("approval-required") });
      const request = yield* turn.awaitRequest();
      assert.equal(request.nativeRequestRef?.nativeId, "per_other");
      // Were the shared folder saved for the session, the next expected frame would not match.
      yield* turn.respond({ requestId: request.id, decision: "acceptForSession" });
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
    }),
  );

  it.effect("allows a thread's extra roots except ones matching siblings", () =>
    Effect.gen(function* () {
      const permissions = [
        ...supervisedRules.slice(0, 3),
        rule("external_directory", "/repos/api/*", "allow"),
        ...supervisedRules.slice(3),
      ];
      const h = yield* openHarness([
        ...opening,
        ...req("agent.list", "<any>", agentList),
        ...reqData(
          "session.create",
          {
            location: { directory: WORK },
            model: { providerID: "opencode", id: "big-pickle" },
            permissions,
          },
          sessionInfo({ permissions }),
        ),
      ]);
      const created = yield* h.ensureThread({
        runtimePolicy: {
          ...policy("approval-required"),
          workspace: { folders: [], extraRoots: ["/repos/api/", "/repos/api?", "/repos/a*"] },
        },
      });
      assert.equal(created.currentProviderThread().nativeThreadRef?.nativeId, SESSION);
    }),
  );

  it.effect.each(["unread", "delivered", "cancelled"] as const)(
    "reports whether OpenCode read a steer before Stop (%s)",
    (receipt) =>
      Effect.gen(function* () {
        const { harness, thread } = yield* openResumed([
          ...promptSeq(),
          execStart(),
          ...steerSeq(STEER_ID, "follow up"),
          ...(receipt === "delivered" ? [delivered(STEER_ID)] : []),
          ...interruptSeq(),
          ...(receipt === "cancelled"
            ? [ev("session.inbox.cancelled", { sessionID: SESSION, inboxID: STEER_ID })]
            : []),
          execInt(),
        ]);
        const turn = yield* thread.startTurn("hi");
        const messageId = yield* turn.steer("follow up");
        yield* turn.interrupt();
        assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
        assert.deepEqual(
          harness.eventsOf("steer.updated").map((e) => [e.messageId, e.status]),
          receipt === "delivered"
            ? [
                [messageId, "pending"],
                [messageId, "completed"],
              ]
            : [[messageId, "pending"]],
        );
      }),
  );

  it.effect("keeps a steer accepted when moving a Code Mode script fails", () =>
    Effect.gen(function* () {
      const script = toolOk("call-script", "execute", { code: "work()" }, [
        { type: "text", text: "Done" },
      ]);
      const { harness, thread } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        ...script.slice(0, 2),
        ev("session.tool.progress", {
          ...toolOf(SESSION, "call-script"),
          metadata: { background: true },
        }),
        textEnded(ASSISTANT, "Working"),
        ...steerSeq(STEER_ID, "follow up"),
        ...req(
          "session.background",
          { sessionID: SESSION },
          {
            status: 500,
            body: { _tag: "UnknownError", message: "Move failed" },
          },
        ),
        ...script.slice(2),
        delivered(STEER_ID),
        execOk(),
      ]);
      const turn = yield* thread.startTurn("hi");
      yield* harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "assistant_message" && e.turnItem.text === "Working",
      );
      yield* turn.steer("follow up");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(
        harness.eventsOf("steer.updated").map((e) => e.status),
        ["pending", "completed"],
      );
    }),
  );

  it.effect("moves a command to the background when it starts with a steer still unread", () =>
    Effect.gen(function* () {
      const shell = toolOk("call-shell", "shell", { command: "sleep 90" }, [
        { type: "text", text: "Done" },
      ]);
      const { harness, thread } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        ...steerSeq(STEER_ID, "follow up"),
        ...shell.slice(0, 2),
        ev("session.tool.progress", {
          ...toolOf(SESSION, "call-shell"),
          metadata: { shellID: "sh_1" },
        }),
        ...req("session.background", { sessionID: SESSION }),
        ...shell.slice(2),
        delivered(STEER_ID),
        execOk(),
      ]);
      const turn = yield* thread.startTurn("hi");
      yield* turn.steer("follow up");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(
        harness.eventsOf("steer.updated").map((e) => e.status),
        ["pending", "completed"],
      );
    }),
  );

  it.effect("keeps waiting on a command that a steer moved to the background", () =>
    Effect.gen(function* () {
      const shell = toolOk(
        "call-shell",
        "shell",
        { command: "sleep 90" },
        [{ type: "text", text: "Moved to the background" }],
        { shellID: "sh_1", status: "running" },
      );
      const { thread } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        ...steerSeq(STEER_ID, "follow up"),
        ...shell.slice(0, 2),
        ev("session.tool.progress", {
          ...toolOf(SESSION, "call-shell"),
          metadata: { shellID: "sh_1" },
        }),
        ...req("session.background", { sessionID: SESSION }),
        ...shell.slice(2),
        ...shellOut("", 0),
        delivered(STEER_ID),
        execOk(),
      ]);
      const turn = yield* thread.startTurn("hi");
      yield* turn.steer("follow up");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks, [
        { taskId: "sh_1", kind: "command", description: "sleep 90", awaited: true },
      ]);
    }),
  );

  it.effect("gives up moving a command when OpenCode never answers", () =>
    Effect.gen(function* () {
      const asked = yield* Deferred.make<void>();
      const gaveUp = yield* Deferred.make<void>();
      const shell = toolOk("call-shell", "shell", { command: "sleep 90" }, [
        { type: "text", text: "Done" },
      ]);
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          ...steerSeq(STEER_ID, "follow up"),
          ...shell.slice(0, 2),
          ev("session.tool.progress", {
            ...toolOf(SESSION, "call-shell"),
            metadata: { shellID: "sh_1" },
          }),
          ...req("session.background", { sessionID: SESSION }),
          ...shell.slice(2),
          delivered(STEER_ID),
          execOk(),
        ],
        {
          beforeResponse: (path) =>
            path.endsWith("/background")
              ? Deferred.succeed(asked, undefined).pipe(
                  Effect.andThen(Effect.never),
                  Effect.onInterrupt(() => Deferred.succeed(gaveUp, undefined)),
                )
              : Effect.void,
        },
      );
      const turn = yield* thread.startTurn("hi");
      yield* turn.steer("follow up");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      yield* Deferred.await(asked);
      yield* harness.session.unloadThread!({ providerThread: thread.currentProviderThread() });
      // The replayed event stream has no heartbeats, so it reconnects after 45 seconds.
      yield* TestClock.adjust("40 seconds");
      assert.isTrue(yield* Deferred.isDone(gaveUp), "session.background is still open");
    }),
  );

  it.effect("settles a command that ends while a steer moves it to the background", () =>
    Effect.gen(function* () {
      const cases = [
        { label: "exit, report, launch", exitAt: "before-report", report: {} },
        { label: "report with its exit, launch", exitAt: "never", report: { exit: 7 } },
        { label: "report, exit, launch", exitAt: "after-report", report: {} },
        { label: "report, launch, exit in the turn", exitAt: "after-launch", report: {} },
        { label: "report, launch, exit after the turn", exitAt: "after-turn", report: {} },
      ];
      for (const { label, exitAt, report } of cases) {
        const gate = makeProviderReplayGate(["late-exit"]);
        const shell = toolOk(
          "call-shell",
          "shell",
          { command: "touch a" },
          [{ type: "text", text: "Moved to the background" }],
          { shellID: "sh_1", status: "running" },
        );
        const exited = (at: string) =>
          exitAt === at
            ? [
                ev(
                  "shell.exited",
                  { id: "sh_1", exit: 7, status: "exited" },
                  at === "after-turn" ? "late-exit" : undefined,
                ),
              ]
            : [];
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...steerSeq(STEER_ID, "follow up"),
            ...shell.slice(0, 2),
            ev("shell.created", {
              info: {
                id: "sh_1",
                status: "running",
                command: "touch a",
                cwd: WORK,
                shell: "/bin/zsh",
                file: "/tmp/sh_1.out",
                metadata: { sessionID: SESSION, callID: "call-shell" },
                time: { started: 1 },
              },
            }),
            ev("session.tool.progress", {
              ...toolOf(SESSION, "call-shell"),
              metadata: { shellID: "sh_1" },
            }),
            ...req("session.background", { sessionID: SESSION }),
            ...exited("before-report"),
            ev("session.inbox.enqueued", {
              inboxID: "msg_shell_report",
              sessionID: SESSION,
              item: {
                type: "synthetic",
                payload: {
                  text: "Exit code: 7",
                  description: "touch a",
                  metadata: { source: "shell", shellID: "sh_1", state: "completed", ...report },
                },
                delivery: "steer",
              },
            }),
            ...exited("after-report"),
            ...shell.slice(2),
            ...shellOut("", 0),
            ...exited("after-launch"),
            delivered(STEER_ID),
            delivered("msg_shell_report"),
            execOk(),
            ...exited("after-turn"),
          ],
          { replayGate: gate },
        );
        const turn = yield* thread.startTurn("hi");
        yield* turn.steer("follow up");
        assert.equal((yield* turn.awaitTerminal()).status, "completed", label);
        assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks ?? [], [], label);
        gate.release("late-exit");
        const failed = yield* harness.awaitEventOf(
          "turn_item.updated",
          ({ turnItem }) => turnItem.type === "command_execution" && turnItem.status === "failed",
        );
        assert.equal(
          failed.turnItem.type === "command_execution" ? failed.turnItem.exitCode : undefined,
          7,
          label,
        );
        // Only a finished run stops listening; a live one must see the correction in order.
        assert.equal(failed.sessionScoped === true, exitAt === "after-turn", label);
      }
    }),
  );

  it.effect("keeps waiting on a command that a steer moved while the connection was lost", () =>
    Effect.gen(function* () {
      const { thread } = yield* openResumed(
        [
          ...promptSeq("<any>", PROMPT_ID),
          execStart(),
          ...steerSeq(STEER_ID, "follow up"),
          ev("session.tool.input.started", { ...toolOf(SESSION, "call-shell"), name: "shell" }),
          ev("session.tool.called", {
            ...toolOf(SESSION, "call-shell"),
            name: "shell",
            input: { command: "sleep 600" },
            executed: false,
          }),
          ev("session.tool.progress", {
            ...toolOf(SESSION, "call-shell"),
            metadata: { shellID: "sh_1" },
          }),
          ...req("session.background", { sessionID: SESSION }),
          // The connection drops before session.tool.success arrives.
          ...reconnected(
            { [SESSION]: { type: "running" } },
            undefined,
            {
              id: "msg_assistant",
              finish: undefined,
              content: [
                {
                  type: "tool",
                  id: "call-shell",
                  name: "shell",
                  executed: false,
                  state: {
                    status: "completed",
                    input: { command: "sleep 600" },
                    content: [{ type: "text", text: "Moved to the background" }],
                    metadata: { shellID: "sh_1", status: "running" },
                  },
                  time: { created: 2, ran: 2, completed: 2 },
                },
              ],
            },
            [],
            [
              ...req("shell.list", "<any>", dirResp([shellInfo("sh_1")])),
              ...req("shell.get", { id: "sh_1" }, dirResp(shellInfo("sh_1"))),
              ...shellOut("", 0),
            ],
          ),
          ...openRequests(),
          delivered(STEER_ID),
          execOk(),
        ],
        { version: "2.2.1" },
      );
      const turn = yield* thread.startTurn("hi");
      yield* turn.steer("follow up");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks, [
        { taskId: "sh_1", kind: "command", description: "sleep 600", awaited: true },
      ]);
    }),
  );

  it.effect.each([
    { status: "running", server: "still has" },
    { status: "failed", server: "still has" },
    { status: "failed", server: "forgot" },
    { status: "failed", server: "first fails to look up" },
  ] as const)(
    "[#70341] shows one $status row for a background command that started while the connection was lost and OpenCode $server",
    ({ status, server }) =>
      Effect.gen(function* () {
        const command = "sleep 1; echo broken; exit 3";
        const assistant = (id: string, content: ReadonlyArray<unknown>) => ({
          id,
          time: { created: 2 },
          type: "assistant",
          agent: "build",
          model: defaultModel,
          content,
          finish: "stop",
        });
        const launch = assistant("msg_assistant", [
          {
            type: "tool",
            id: "call-shell",
            name: "shell",
            executed: false,
            state: {
              status: "completed",
              input: { command, background: true },
              content: [{ type: "text", text: "Command moved to the background" }],
              metadata: { shellID: "sh_1", status: "running" },
            },
            time: { created: 2, ran: 2, completed: 2 },
          },
        ]);
        const report = {
          id: "msg_report",
          time: { created: 3 },
          type: "synthetic",
          text: '<background-result kind="shell" id="sh_1" state="completed">\nbroken\n\nExit code: 3\n</background-result>',
          metadata: { source: "shell", shellID: "sh_1", state: "completed", exit: 3 },
        };
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq("<any>", PROMPT_ID),
            execStart(),
            ev("session.tool.input.started", { ...toolOf(SESSION, "call-shell"), name: "shell" }),
            { type: "runtime_exit", status: "success" },
            out("event.subscribe"),
            ...(status === "running"
              ? [
                  ...req("shell.list", "<any>", dirResp([shellInfo("sh_1", { command })])),
                  ...req("shell.get", { id: "sh_1" }, dirResp(shellInfo("sh_1", { command }))),
                  ...shellOut("", 0),
                ]
              : emptyShells),
            ...activeSeq(),
            ...msgList(
              [
                idleMsg("msg_idle_gap", "succeeded", 4),
                ...(status === "failed" && server !== "first fails to look up"
                  ? [assistant("msg_answer", [{ type: "text", text: "It failed." }]), report]
                  : []),
                launch,
                userMsg(PROMPT_ID, "hi"),
              ],
              { limit: "50" },
            ),
            ...(server === "forgot"
              ? [
                  ...req(
                    "shell.get",
                    { id: "sh_1" },
                    {
                      status: 404,
                      body: { _tag: "ShellNotFoundError", id: "sh_1", message: "Not found" },
                    },
                  ),
                  ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
                ]
              : status === "failed"
                ? [
                    ...(server === "first fails to look up"
                      ? req("shell.get", { id: "sh_1" }, { status: 503, body: { message: "Busy" } })
                      : []),
                    ...req(
                      "shell.get",
                      { id: "sh_1" },
                      dirResp(shellInfo("sh_1", { command, status: "exited", exit: 3 })),
                    ),
                    ...shellOut("broken\n", 7),
                  ]
                : []),
          ],
          { version: "2.2.1" },
        );
        yield* thread.turn("hi");
        if (server === "first fails to look up") {
          yield* TestClock.adjust("2 seconds");
          const late = yield* harness.awaitEventOf(
            "turn_item.updated",
            ({ turnItem }) => turnItem.type === "command_execution" && turnItem.status === "failed",
          );
          // The run has ended, so only a session-scoped row is still stored.
          assert.isTrue(late.sessionScoped);
        }
        const rows = new Map(
          harness
            .eventsOf("turn_item.updated")
            .flatMap(({ turnItem }) =>
              turnItem.type === "command_execution"
                ? [[turnItem.id, { status: turnItem.status, exitCode: turnItem.exitCode }]]
                : [],
            ),
        );
        assert.deepEqual(
          [...rows.values()],
          [{ status, exitCode: status === "failed" ? 3 : undefined }],
        );
      }),
  );

  it.effect.each(["report", "stop"] as const)(
    "keeps a background script without a shell alive after its turn until %s",
    (end) =>
      Effect.gen(function* () {
        const jobID = "cm_script";
        const gate = makeProviderReplayGate(["script-result"]);
        const offer =
          yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
        const { thread, session } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...toolOk(
              "call-script",
              "execute",
              { code: "work()" },
              [{ type: "text", text: "Running" }],
              { jobID },
            ),
            execOk(),
            ...(end === "stop"
              ? req("job.cancel", { id: jobID })
              : [
                  ev(
                    "session.inbox.enqueued",
                    {
                      sessionID: SESSION,
                      inboxID: "msg_script",
                      item: {
                        type: "synthetic",
                        delivery: "steer",
                        payload: {
                          text: "Script done",
                          metadata: { source: "codemode", jobID, state: "completed" },
                        },
                      },
                    },
                    "script-result",
                  ),
                  execStart(),
                  delivered("msg_script"),
                  textEnded("msg_reply", "All done"),
                  execOk(),
                ]),
          ],
          { replayGate: gate },
        ).pipe(offerLayer((request) => Deferred.succeed(offer, request).pipe(Effect.asVoid)));
        const { turn } = yield* thread.turn("hi");
        const providerThread = thread.currentProviderThread();
        yield* session.unloadThread!({ providerThread });
        assert.isTrue(yield* session.hasPendingBackgroundWorkForThread!(providerThread));
        assert.deepEqual(
          providerThread.pendingBackgroundTasks?.map((task) => task.taskId),
          [jobID],
        );
        if (end === "stop") yield* turn.interrupt({ requestRuntimeRestart: true });
        else {
          gate.release("script-result");
          const continuation = yield* startContinuation(thread, yield* Deferred.await(offer));
          assert.equal((yield* continuation.awaitTerminal()).status, "completed");
        }
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
      }),
  );

  it.effect("stops waiting for a background script the agent cancelled itself", () =>
    Effect.gen(function* () {
      const jobID = "cm_script";
      const { thread, session } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        ...toolOk(
          "call-script",
          "execute",
          { code: "work()" },
          [{ type: "text", text: "Running" }],
          { jobID },
        ),
        ...toolOk("call-cancel", "cancel", { ids: [jobID] }, [
          { type: "text", text: `Cancelled ${jobID}.` },
        ]),
        execOk(),
      ]);
      yield* thread.turn("hi");
      assert.deepEqual(thread.currentProviderThread().pendingBackgroundTasks ?? [], []);
      assert.isFalse(yield* session.hasPendingBackgroundWork!);
    }),
  );

  it.effect("retains a thread across failed script discovery on resume and reconnect", () =>
    Effect.gen(function* () {
      const query = { sessionID: SESSION, kind: "codemode", status: "running" };
      const unavailable = req("job.list", query, { status: 503, body: {} });
      const job = { kind: "codemode", sessionID: SESSION, status: "running" };
      const gate = makeProviderReplayGate(["disconnect"]);
      const inventory = [
        ...req("rpc.call", "<any>", { output: null }),
        ...reqData("job.list", { kind: "shell" }, []),
      ];
      const harness = yield* openHarness(
        [
          ...opening,
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...openRequests(),
          ...activeSeq(),
          ...inventory,
          ...unavailable,
          ...unavailable,
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...reqData("job.list", query, [
            { ...job, id: "cm_done" },
            { ...job, id: "cm_running" },
            { ...job, id: "cm_other", sessionID: CHILD },
          ]),
          ev("session.inbox.delivered", { sessionID: SESSION, inboxID: "msg_prior" }, "disconnect"),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...inventory,
          ...activeSeq(),
          ...unavailable,
          ...reqData("job.list", query, [{ ...job, id: "cm_running" }]),
          ...req("job.cancel", { id: "cm_running" }),
        ],
        { version: "2.3.1", replayGate: gate },
      );
      const { session } = harness;
      const thread = yield* harness.ensureThread({
        existingProviderThread: baseProviderThread(yield* DateTime.now),
      });
      const unresolved = thread.currentProviderThread();
      yield* session.unloadThread!({ providerThread: unresolved });
      assert.isTrue(yield* session.hasPendingBackgroundWorkForThread!(unresolved));
      const isTaskRunning = yield* session.backgroundTaskProbeAfterStop!({
        ...unresolved,
        pendingBackgroundTasks: [
          { taskId: "cm_running", kind: "background_task" },
          { taskId: "stopped", kind: "subagent" },
        ],
      });
      assert.isTrue(isTaskRunning("cm_running"));
      assert.isFalse(isTaskRunning("stopped"));
      const providerThread = yield* session.resumeThread({ providerThread: unresolved });
      assert.deepEqual(
        providerThread.pendingBackgroundTasks?.map((t) => t.taskId),
        ["cm_done", "cm_running"],
      );
      yield* session.unloadThread!({ providerThread });
      assert.isTrue(yield* session.hasPendingBackgroundWork!);
      gate.release("disconnect");
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (event) =>
          event.sessionScoped === true &&
          event.providerThread.pendingBackgroundTasks?.length === 1 &&
          event.providerThread.pendingBackgroundTasks[0]?.taskId === "cm_running",
      );
      yield* session.stopTask!({ providerThread, taskId: "cm_running" });
      assert.isFalse(yield* session.hasPendingBackgroundWork!);
    }),
  );

  it.effect("keeps a rejected steer unconfirmed through Stop", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        ...req("session.prompt", "<any>", {
          status: 400,
          body: { _tag: "InvalidRequestError", message: "Invalid prompt" },
        }),
        ...interruptSeq(),
        execInt(),
      ]);
      const turn = yield* thread.startTurn("hi");
      const result = yield* turn.steer("follow up").pipe(Effect.exit);
      assert.isTrue(Exit.isFailure(result));
      yield* turn.interrupt();
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      assert.deepEqual(
        harness.eventsOf("steer.updated").map((e) => e.status),
        ["pending"],
      );
    }),
  );

  it.effect.each(["before", "during"] as const)(
    "skips a retry when delivery arrives %s its skill lookup",
    (timing) =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>();
        const gate = makeProviderReplayGate(["late-receipt"]);
        const skill = {
          id: "greet",
          name: "greet",
          path: `${WORK}/.opencode/skills/greet/SKILL.md`,
          content: "Say hello.",
        };
        const skills = req("skill.list", { "location[directory]": WORK }, dirResp([skill]));
        let lookups = 0;
        const prompts: Array<unknown> = [];
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...skills,
            ...req("session.prompt", "<any>", {
              status: 500,
              body: { _tag: "UnknownError", message: "Lost reply" },
            }),
            ...(timing === "during" ? skills : []),
            ev(
              "session.inbox.delivered",
              { sessionID: SESSION, inboxID: STEER_ID },
              "late-receipt",
            ),
            textEnded(ASSISTANT, "Got it"),
            ...interruptSeq(),
            execInt(),
          ],
          {
            replayGate: gate,
            onPrompt: (input) => prompts.push(input),
            beforeResponse: (path) =>
              path === "/api/skill" && ++lookups === 2 ? Deferred.await(release) : Effect.void,
          },
        );
        const turn = yield* thread.startTurn("hi");
        const send = turn.steer("$greet again", { messageId: STEER_MSG_ID });
        assert.isTrue(Exit.isFailure(yield* Effect.exit(send)));
        const retry = timing === "during" ? yield* Effect.forkScoped(send) : undefined;
        gate.releaseAll();
        yield* harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "assistant_message" && e.turnItem.text === "Got it",
        );
        yield* Deferred.succeed(release, undefined);
        if (retry) yield* Fiber.join(retry);
        else yield* send;
        yield* turn.interrupt();
        yield* turn.awaitTerminal();
        assert.lengthOf(prompts, 2);
        assert.deepEqual(
          harness.eventsOf("steer.updated").map((e) => e.status),
          ["pending", "completed"],
        );
      }),
  );

  it.effect.each(["delivered", "answered", "pending", "cancelled"] as const)(
    "reconciles a %s steer after reconnect without losing its execution",
    (delivery) =>
      Effect.gen(function* () {
        const nextId = MessageId.make(`message:${threadId}:steer:2`);
        const nextInbox = `msg_t3_steer_${SESSION}:${nextId}`;
        const reconnect = reconnected(
          {},
          "succeeded",
          {},
          delivery === "delivered" || delivery === "answered" ? [STEER_ID, nextInbox] : [],
        );
        const atPromptStart = delivery === "delivered" || delivery === "pending" ? true : undefined;
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq("<any>", PROMPT_ID),
            ...(delivery === "pending" ? [goalEv(nativeGoal("active"))] : []),
            ...steerSeq(STEER_ID, "steered"),
            ...steerSeq(nextInbox, "steered"),
            ...(delivery === "answered"
              ? [textEnded("msg_assistant_gap", "Sent while down.")]
              : []),
            ...reconnect.slice(0, 2),
            ...(delivery === "pending"
              ? [...req("rpc.call", "<any>", { output: { unreadable: true } }), ...emptyShells]
              : []),
            ...reconnect.slice(2),
            ...(delivery === "cancelled"
              ? [
                  out("session.inbox.list", { sessionID: SESSION }),
                  reply("session.inbox.list", { data: [] }),
                  out("message.list", { sessionID: SESSION, order: "desc", limit: "50" }),
                  reply("message.list", {
                    data: [
                      {
                        id: "msg_idle_gap",
                        time: { created: 3 },
                        type: "idle",
                        outcome: "succeeded",
                      },
                    ],
                    cursor: {},
                  }),
                ]
              : []),
            ...(delivery === "pending"
              ? [
                  execStart(),
                  delivered(STEER_ID),
                  delivered(nextInbox),
                  textEnded("msg_delayed_steer", "Steer processed"),
                  execOk(),
                ]
              : []),
          ],
          // Only a server that kept running starts on a pending steer.
          delivery === "pending" ? { version: "2.2.5", processExit: Effect.never } : undefined,
        );
        const turn = yield* thread.startTurn("hi");
        yield* turn.steer("steered");
        yield* turn.steer("steered", { messageId: nextId });
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        assert.deepEqual(
          harness.eventsOf("steer.updated").map((e) => [e.messageId, e.status, e.atPromptStart]),
          [
            [STEER_MSG_ID, "pending", undefined],
            [nextId, "pending", undefined],
            [STEER_MSG_ID, delivery === "cancelled" ? "cancelled" : "completed", atPromptStart],
            [nextId, delivery === "cancelled" ? "cancelled" : "completed", atPromptStart],
          ],
        );
        if (delivery === "pending") assert.include(asstTexts(harness), "Steer processed");
      }),
  );

  it.effect.each([
    "missing cancellation",
    "pending steer",
    "newer execution",
    "stalled prompt reply",
    "missing inbox events",
    "failed execution",
  ] as const)("settles a steered turn with a %s", (scenario) =>
    Effect.gen(function* () {
      const steerId = STEER_ID;
      const steer = {
        id: steerId,
        sessionID: SESSION,
        time: { created: 2 },
        type: "user",
        payload: { text: "steered" },
        delivery: "steer",
      };
      const inboxRequest = out("session.inbox.list", { sessionID: SESSION });
      const historyRequest = out("message.list", {
        sessionID: SESSION,
        order: "desc",
        limit: "50",
      });
      const inboxReads = yield* Queue.unbounded<void>();
      const retryDelays = [2, 4, 8, 16, 30, 30, 30];
      let reads = 0;
      const cancelled = scenario === "missing cancellation";
      const pending = scenario === "pending steer";
      const delayed = scenario === "stalled prompt reply";
      const missingEvents = scenario === "missing inbox events";
      const failed = scenario === "failed execution";
      const continues = pending || scenario === "newer execution";
      let holdPromptResponse = false;
      const gate = makeProviderReplayGate(["next-execution"]);
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq("<any>", PROMPT_ID),
          execStart(),
          out("session.prompt", { sessionID: SESSION, id: steerId, text: "steered" }),
          reply("session.prompt", { data: steer }),
          ...(delayed
            ? [
                ev("session.inbox.enqueued", {
                  sessionID: SESSION,
                  inboxID: steerId,
                  item: { type: "user", delivery: "steer", payload: { text: "steered" } },
                }),
              ]
            : []),
          failed
            ? ev("session.execution.failed", {
                sessionID: SESSION,
                error: { type: "provider.unknown", message: "Execution failed" },
              })
            : execOk(),
          ...(cancelled
            ? [
                inboxRequest,
                reply("session.inbox.list", { data: [steer] }),
                ...retryDelays.flatMap(() => [
                  inboxRequest,
                  reply("session.inbox.list", { data: [] }),
                  ev("server.heartbeat", {}),
                ]),
              ]
            : []),
          ...(failed
            ? []
            : [inboxRequest, reply("session.inbox.list", { data: pending ? [steer] : [] })]),
          ...(pending || failed
            ? []
            : [
                historyRequest,
                reply("message.list", {
                  data: [
                    ...(scenario === "newer execution"
                      ? [{ id: steerId, time: { created: 5 }, type: "user", text: "steered" }]
                      : []),
                    {
                      id: "msg_sessionexecutionsucceeded0000",
                      time: { created: 4 },
                      type: "idle",
                      outcome: "succeeded",
                    },
                    ...(missingEvents
                      ? [{ id: steerId, time: { created: 2 }, type: "user", text: "steered" }]
                      : []),
                  ],
                  cursor: {},
                }),
              ]),
          ...(continues
            ? [
                ev("session.execution.started", { sessionID: SESSION }, "next-execution"),
                ev("session.inbox.delivered", { sessionID: SESSION, inboxID: steerId }),
                ev("session.text.ended", {
                  sessionID: SESSION,
                  assistantMessageID: "msg_pending_steer_reply",
                  ordinal: 0,
                  text: "Pending steer processed",
                }),
                execOk(),
              ]
            : []),
        ],
        {
          replayGate: gate,
          beforeResponse: (path) => {
            if (holdPromptResponse && path === `/api/session/${SESSION}/prompt`) {
              return Effect.never;
            }
            if (cancelled && path === `/api/session/${SESSION}/inbox`) {
              reads += 1;
              const stalled = reads > 1 && reads <= 1 + retryDelays.length;
              const respond = stalled ? Effect.never : Effect.void;
              return Queue.offer(inboxReads, undefined).pipe(Effect.andThen(respond));
            }
            return Effect.void;
          },
        },
      );
      const turn = yield* thread.startTurn("hi");
      holdPromptResponse = delayed || missingEvents || cancelled || failed;
      const steering = yield* turn.steer("steered").pipe(Effect.result, Effect.forkScoped);
      if (cancelled) {
        yield* Queue.take(inboxReads);
        assert.deepInclude(yield* Fiber.join(steering), { _tag: "Success" });
        yield* TestClock.adjust("2 seconds");
        for (const delay of retryDelays) {
          yield* Queue.take(inboxReads);
          // The stalled read times out after five seconds, then the backoff runs.
          yield* TestClock.adjust(`${5 + delay} seconds`);
        }
      } else if (continues) {
        yield* Effect.promise(() => gate.waitForReached("next-execution"));
        yield* TestClock.adjust(0);
        gate.release("next-execution");
      }
      const terminal = yield* turn.awaitTerminal();
      assert.deepInclude(yield* Fiber.join(steering), { _tag: failed ? "Failure" : "Success" });
      assert.deepInclude(terminal, { status: failed ? "failed" : "completed" });
      if (continues) {
        assert.include(asstTexts(harness), "Pending steer processed");
        assert.deepEqual(
          harness.eventsOf("steer.updated").map((event) => event.status),
          ["pending", "completed"],
        );
      }
    }),
  );

  it.effect.each(["still in the inbox", "read but not answered"] as const)(
    "interrupts a turn when the server exits after its first run with a steer %s",
    (steer) =>
      Effect.gen(function* () {
        const read = steer === "read but not answered";
        const { thread } = yield* openResumed([
          ...promptSeq("<any>", PROMPT_ID),
          execStart(),
          ...steerSeq(STEER_ID, "steered"),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...activeSeq(),
          ...msgList(
            [
              ...(read ? [userMsg(STEER_ID, "steered", 4)] : []),
              idleMsg("msg_idle_gap", "succeeded", 3),
              userMsg(PROMPT_ID, "hi"),
            ],
            { limit: "50" },
          ),
          ...(read
            ? []
            : reqData("session.inbox.list", { sessionID: SESSION }, [
                {
                  id: STEER_ID,
                  sessionID: SESSION,
                  time: { created: 4 },
                  type: "user",
                  payload: { text: "steered" },
                  delivery: "steer",
                },
              ])),
        ]);
        const turn = yield* thread.startTurn("hi");
        yield* turn.steer("steered");
        assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      }),
  );

  it.effect(
    "runs a steer sent to the new server after the old one exited on an earlier steer",
    () =>
      Effect.gen(function* () {
        const nextId = MessageId.make(`message:${threadId}:steer:2`);
        const nextInbox = `msg_t3_steer_${SESSION}:${nextId}`;
        const [reading, resume, lookingUp, release] = [
          yield* Deferred.make<void>(),
          yield* Deferred.make<void>(),
          yield* Deferred.make<void>(),
          yield* Deferred.make<void>(),
        ];
        const skill = {
          id: "greet",
          name: "greet",
          path: `${WORK}/.opencode/skills/greet/SKILL.md`,
          content: "Say hello.",
        };
        let subscriptions = 0;
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq("<any>", PROMPT_ID),
            execStart(),
            ...steerSeq(STEER_ID, "steered"),
            { type: "runtime_exit", status: "success" },
            out("event.subscribe"),
            ...activeSeq(),
            ...req("skill.list", { "location[directory]": WORK }, dirResp([skill])),
            ...msgList(
              [
                userMsg(STEER_ID, "steered", 4),
                idleMsg("msg_idle_gap", "succeeded", 3),
                userMsg(PROMPT_ID, "hi"),
              ],
              { limit: "50" },
            ),
            modelSel(SESSION, "after"),
            ...steerSeq(nextInbox, "$greet"),
            execStart(),
            delivered(nextInbox),
            textEnded(ASSISTANT, "Both answered"),
            execOk(),
          ],
          {
            beforeResponse: (path) => {
              if (path === "/api/event") subscriptions += 1;
              if (path === "/api/skill")
                return Deferred.succeed(lookingUp, undefined).pipe(
                  Effect.andThen(Deferred.await(release)),
                );
              return subscriptions === 2 && path === "/api/session/active"
                ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)))
                : Effect.void;
            },
          },
        );
        const turn = yield* thread.startTurn("hi");
        yield* turn.steer("steered");
        yield* Deferred.await(reading);
        const next = yield* turn.steer("$greet", { messageId: nextId }).pipe(Effect.forkScoped);
        yield* Deferred.await(lookingUp);
        yield* Deferred.succeed(resume, undefined);
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/after",
        );
        yield* Deferred.succeed(release, undefined);
        yield* Fiber.join(next);
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        assert.include(asstTexts(harness), "Both answered");
      }),
  );

  it.effect("does not place a steer found in history after the answer it already got", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq("<any>", PROMPT_ID),
        execStart(),
        ...steerSeq(STEER_ID, "steered"),
        textEnded("msg_steer_reply", "Steer processed"),
        execOk(),
        out("session.inbox.list", { sessionID: SESSION }),
        reply("session.inbox.list", { data: [] }),
        out("message.list", { sessionID: SESSION, order: "desc", limit: "50" }),
        reply("message.list", {
          data: [
            {
              id: "msg_sessionexecutionsucceeded0000",
              time: { created: 4 },
              type: "idle",
              outcome: "succeeded",
            },
            { id: STEER_ID, time: { created: 2 }, type: "user", text: "steered" },
          ],
          cursor: {},
        }),
      ]);
      const turn = yield* thread.startTurn("hi");
      yield* turn.steer("steered");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.include(asstTexts(harness), "Steer processed");
      assert.deepEqual(
        harness.eventsOf("steer.updated").map((e) => [e.status, e.atPromptStart]),
        [
          ["pending", undefined],
          ["completed", undefined],
        ],
      );
    }),
  );

  it.effect("finds a steer OpenCode read before a restart without opening a session", () =>
    Effect.gen(function* () {
      const adapter = yield* openCode2ReplayAdapter(
        reqData(
          "session.message.get",
          { sessionID: SESSION, messageID: STEER_ID },
          userMsg(STEER_ID, "steered"),
        ),
      );
      const read = yield* (
        adapter.readSteers?.({
          cwd: WORK,
          providerThread: baseProviderThread(yield* DateTime.now),
          steers: [{ providerTurnId: ProviderTurnId.make("turn:cut"), messageId: STEER_MSG_ID }],
        }) ?? Effect.succeed([])
      );
      assert.deepEqual(read, [STEER_MSG_ID]);
    }),
  );

  it.effect.each([
    { answer: "refused", status: 400, tag: "InvalidRequestError" },
    { answer: "lost", status: 502, tag: "UnknownError" },
  ])("ends a turn whose first steer was $answer and second was read unseen", ({ status, tag }) =>
    Effect.gen(function* () {
      const lostMessage = MessageId.make("message:opencode2-adapter:lost-steer");
      const { harness, thread } = yield* openResumed([
        ...promptSeq("<any>", PROMPT_ID),
        execStart(),
        ...req("session.prompt", "<any>", { status, body: { _tag: tag, message: "failed" } }),
        ...steerSeq(STEER_ID, "steered"),
        execOk(),
        ...reqData("session.inbox.list", { sessionID: SESSION }, []),
        ...msgList(
          [
            {
              id: "msg_sessionexecutionsucceeded0000",
              time: { created: 4 },
              type: "idle",
              outcome: "succeeded",
            },
            { id: STEER_ID, time: { created: 2 }, type: "user", text: "steered" },
          ],
          { limit: "50" },
        ),
      ]);
      const turn = yield* thread.startTurn("hi");
      const lost = yield* turn.steer("lost", { messageId: lostMessage }).pipe(Effect.result);
      assert.deepInclude(lost, { _tag: "Failure" });
      yield* turn.steer("steered");
      yield* harness
        .awaitEventOf(
          "steer.updated",
          (event) => event.messageId === STEER_MSG_ID && event.status === "completed",
        )
        .pipe(Effect.timeout("5 seconds"), TestClock.withLive);
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
    }),
  );

  it.effect("reports a steer read when OpenCode answers it after a failed execution", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq("<any>", PROMPT_ID),
        execStart(),
        ...steerSeq(STEER_ID, "steered"),
        execFail({ type: "provider.unknown", message: "Execution failed" }),
        execStart(),
        delivered(STEER_ID),
        textEnded("msg_steer_reply", "Steer processed"),
        execOk(),
      ]);
      const turn = yield* thread.startTurn("hi");
      yield* turn.steer("steered");
      yield* turn.awaitTerminal();
      // The server queues a steer again when its turn ends before this report.
      assert.deepEqual(
        harness.eventsOf("steer.updated").map((e) => e.status),
        ["pending", "completed"],
      );
      assert.deepEqual(
        harness
          .eventsOf("turn_item.updated")
          .flatMap(({ turnItem }) => (turnItem.type === "error" ? [turnItem.failure.message] : [])),
        ["Execution failed"],
      );
    }),
  );

  it.effect("keeps a failure when its steer was answered while the connection was lost", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq("<any>", PROMPT_ID),
          execStart(),
          ...steerSeq(STEER_ID, "steered"),
          execFail({ type: "provider.unknown", message: "Execution failed" }),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...activeSeq(),
          ...msgList(
            [
              idleMsg("msg_idle_gap", "succeeded", 6),
              {
                id: "msg_steer_reply",
                time: { created: 5 },
                type: "assistant",
                agent: "build",
                model: defaultModel,
                content: [{ type: "text", text: "Steer processed" }],
                finish: "stop",
              },
              userMsg(STEER_ID, "steered", 4),
              idleMsg("msg_sessionexecutionfailed0000", "failed", 3),
              userMsg(PROMPT_ID, "hi"),
            ],
            { limit: "50" },
          ),
        ],
        { processExit: Effect.never },
      );
      const turn = yield* thread.startTurn("hi");
      yield* turn.steer("steered");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(
        harness.events().flatMap((e) => {
          if (e.type === "steer.updated") return [`steer ${e.status}`];
          if (e.type !== "turn_item.updated") return [];
          if (e.turnItem.type === "error") return [e.turnItem.failure.message];
          return e.turnItem.type === "assistant_message" && e.turnItem.status === "completed"
            ? [e.turnItem.text]
            : [];
        }),
        ["steer pending", "Execution failed", "steer completed", "Steer processed"],
      );
    }),
  );

  it.effect("fails a turn when OpenCode goes idle with its steer unread", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq("<any>", PROMPT_ID),
        execStart(),
        ...steerSeq(STEER_ID, "steered"),
        execFail({ type: "provider.unknown", message: "Execution failed" }),
        modelSel(SESSION, "after"),
        ...activeSeq(),
        ...reqData("session.inbox.list", { sessionID: SESSION }, [
          {
            id: STEER_ID,
            sessionID: SESSION,
            time: { created: 2 },
            type: "user",
            payload: { text: "steered" },
            delivery: "steer",
          },
        ]),
      ]);
      const turn = yield* thread.startTurn("hi");
      yield* turn.steer("steered");
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/after",
      );
      assert.lengthOf(harness.eventsOf("turn.terminal"), 0);
      yield* TestClock.adjust("100 millis");
      const terminal = yield* turn.awaitTerminal();
      assert.equal(terminal.status, "failed");
      assert.equal(terminal.failure?.message, "Execution failed");
      assert.deepEqual(
        harness.eventsOf("steer.updated").map((e) => e.status),
        ["pending"],
      );
    }),
  );

  it.effect("checks a second steer without restarting the current inbox read", () =>
    Effect.gen(function* () {
      const inboxRead = yield* Deferred.make<void>();
      const releaseInbox = yield* Deferred.make<void>();
      const firstMessage = MessageId.make("message:opencode2-adapter:first-steer");
      const secondMessage = MessageId.make("message:opencode2-adapter:second-steer");
      const inbox = [
        out("session.inbox.list", { sessionID: SESSION }),
        reply("session.inbox.list", { data: [] }),
      ];
      const history = [
        out("message.list", { sessionID: SESSION, order: "desc", limit: "50" }),
        reply("message.list", {
          data: [
            {
              id: "msg_sessionexecutionsucceeded0000",
              time: { created: 4 },
              type: "idle",
              outcome: "succeeded",
            },
          ],
          cursor: {},
        }),
      ];
      const { thread } = yield* openResumed(
        [
          ...promptSeq("<any>", PROMPT_ID),
          execStart(),
          ...steerSeq(`msg_t3_steer_${SESSION}:${firstMessage}`, "steered"),
          execOk(),
          ...inbox,
          ...steerSeq(`msg_t3_steer_${SESSION}:${secondMessage}`, "steered"),
          ...history,
          ...inbox,
          ...history,
        ],
        {
          beforeResponse: (path) =>
            path !== `/api/session/${SESSION}/inbox`
              ? Effect.void
              : Deferred.succeed(inboxRead, undefined).pipe(
                  Effect.andThen(Deferred.await(releaseInbox)),
                ),
        },
      );
      const turn = yield* thread.startTurn("hi");
      const send = (messageId: MessageId) => turn.steer("steered", { messageId });
      yield* send(firstMessage);
      yield* Deferred.await(inboxRead);
      yield* send(secondMessage);
      yield* Deferred.succeed(releaseInbox, undefined);
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
    }),
  );

  it.effect(
    "ends a turn finished during disconnect with the server's outcome and partial usage",
    () =>
      Effect.gen(function* () {
        const { harness, thread } = yield* openResumed([
          ...promptSeq("<any>", PROMPT_ID),
          stepStarted("msg_before_gap"),
          stepEnded(
            { input: 100, output: 10, reasoning: 0, cache: { read: 0, write: 0 } },
            "tool-calls",
            "msg_before_gap",
          ),
          ...reconnected({}, "succeeded"),
        ]);
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
        assert.includeMembers(turnItemTags(harness), [
          "assistant_message:completed",
          "command_execution:completed",
        ]);
        const usage = harness
          .providerTurns()
          .findLast((t) => t.completedAt !== null)?.turnTokenUsage;
        assert.deepInclude(usage, { usageStatus: "partial", inputTokens: 100, outputTokens: 10 });
        assert.notProperty(usage, "models");
      }),
  );

  it.effect(
    "keeps the usage limit and its reset time when the turn failed while disconnected",
    () =>
      Effect.gen(function* () {
        const error = {
          type: "provider.quota",
          message: "The usage limit has been reached",
          status: 429,
          response: {
            body: JSON.stringify({ error: { type: "usage_limit_reached", resets_at: 1793114741 } }),
          },
        };
        const { thread } = yield* openResumed([
          ...promptSeq("<any>", PROMPT_ID),
          ...reconnected({}, "failed", { content: [], finish: "error", error }),
        ]);
        const { terminal } = yield* thread.turn("hi");
        assert.equal(terminal.status, "failed");
        assert.deepInclude(terminal.failure, {
          class: "usage_limit",
          message: error.message,
          code: error.type,
          resetAt: "2026-10-27T15:25:41.000Z",
        });
      }),
  );

  it.effect("shows a tool aborted during disconnect as interrupted, as the live stream does", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq("<any>", PROMPT_ID),
        ...reconnected({}, undefined, {
          content: [
            {
              type: "tool",
              id: "call_gap",
              name: "webfetch",
              executed: false,
              state: {
                status: "error",
                input: { url: "http://127.0.0.1/slow", format: "text" },
                error: { type: "aborted", message: "Tool execution interrupted" },
              },
              time: { created: 2, ran: 2, completed: 2 },
            },
          ],
          finish: undefined,
        }),
      ]);
      assert.equal((yield* thread.turn("hi")).terminal.status, "interrupted");
      assert.deepEqual(
        harness
          .eventsOf("turn_item.updated")
          .filter((e) => e.turnItem.nativeItemRef?.nativeId?.endsWith(":call_gap"))
          .map((e) => e.turnItem.status),
        ["interrupted"],
      );
    }),
  );

  it.effect("[#70081] adds no tool row for an answered question after a reconnect", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq("<any>", PROMPT_ID),
        ...reconnected({}, "succeeded", {
          content: [
            {
              type: "tool",
              id: "call_question",
              name: "question",
              executed: false,
              state: {
                status: "completed",
                input: { questions: [{ question: "Which color?", header: "Color", options: [] }] },
                content: [{ type: "text", text: "User has answered your questions: Red" }],
                metadata: {},
              },
              time: { created: 2, ran: 2, completed: 2 },
            },
            { type: "text", text: "Red it is." },
          ],
        }),
      ]);
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      assert.deepEqual(asstTexts(harness), ["Red it is."]);
      assert.deepEqual(
        harness
          .turnItems()
          .filter((item) => item.nativeItemRef?.nativeId?.endsWith(":call_question"))
          .map((item) => item.type),
        [],
      );
    }),
  );

  it.effect(
    "reports a background subagent lost with the OpenCode server after its parent's turn",
    () =>
      Effect.gen(function* () {
        const { harness, thread } = yield* openResumed([
          ...launchedAndRunning,
          execOk(),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...activeSeq(),
          ...dirModels(WORK),
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...promptSeq(),
          execOk(),
        ]);
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
        yield* harness.awaitEventOf("subagent.updated", (e) => e.subagent.status === "interrupted");
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
        assert.deepEqual(
          harness
            .eventsOf("background_work.lost")
            .flatMap((e) => e.tasks.map((task) => [e.threadId, task.taskId])),
          [[threadId, `attempt:${threadId}:1:call-background`]],
        );
      }),
  );

  it.effect.each(["exited", "dropped"] as const)(
    "reports a background command lost with the OpenCode server only if it exited: %s",
    (server) =>
      Effect.gen(function* () {
        const id = "sh_lost";
        const gate = makeProviderReplayGate(["server-gone"]);
        const { harness, thread, session } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...toolOk(
              "call-shell",
              "shell",
              { command: "sleep 600", background: true },
              [{ type: "text", text: "Launched" }],
              { shellID: id },
            ),
            ...shellOut("", 0),
            execOk(),
            ev("session.execution.succeeded", { sessionID: "ses_unrelated" }, "server-gone"),
            { type: "runtime_exit", status: "success" },
            out("event.subscribe"),
            ...emptyShells,
            ...req(
              "shell.get",
              { id },
              { status: 404, body: { _tag: "ShellNotFoundError", id, message: "Not found" } },
            ),
            ...(server === "exited" ? [...activeSeq(), ...dirModels(WORK)] : []),
            ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
            ...promptSeq(),
            execOk(),
          ],
          {
            version: "2.2.1",
            replayGate: gate,
            ...(server === "dropped" ? { processExit: Effect.never } : {}),
          },
        );
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
        yield* session.awaitBackgroundTasks!({
          providerThread: thread.currentProviderThread(),
          taskIds: [id],
          awaited: true,
        });
        gate.release("server-gone");
        yield* harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "command_execution" && e.turnItem.status === "interrupted",
        );
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
        assert.deepEqual(
          harness
            .eventsOf("background_work.lost")
            .flatMap((e) =>
              e.tasks.map((task) => [e.threadId, task.taskId, task.awaited === true]),
            ),
          server === "exited" ? [[threadId, id, true]] : [],
        );
        if (server === "exited") {
          // A delegated task whose run no longer lists the work ends before the loss can hold it.
          const events = harness.events();
          const listed = events.findLastIndex(
            (e) =>
              e.type === "provider_thread.updated" &&
              e.providerThread.pendingBackgroundTasks?.some((task) => task.taskId === id) === true,
          );
          const cleared = events.findIndex(
            (e, index) =>
              index > listed &&
              e.type === "provider_thread.updated" &&
              e.providerThread.pendingBackgroundTasks?.length === 0,
          );
          assert.isAbove(
            cleared,
            events.findIndex((e) => e.type === "background_work.lost"),
          );
        }
      }),
  );

  it.effect("keeps a thread loaded until its recovered command is reported lost", () =>
    Effect.gen(function* () {
      const id = "sh_lost";
      const runId = RunId.make("run:build");
      const info = shellInfo(id);
      const attempts = yield* Queue.unbounded<void>();
      const { harness, thread, session } = yield* openResumed(
        [
          ...promptSeq(),
          execOk(),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...emptyShells,
          ...req(
            "shell.get",
            { id },
            { status: 404, body: { _tag: "ShellNotFoundError", id, message: "Not found" } },
          ),
          ...req("session.active", undefined, { status: 503, body: { message: "Recovering" } }),
          ...activeSeq(),
        ],
        {
          version: "2.2.1",
          lastRunOrdinal: 4,
          pendingBackgroundTasks: [{ taskId: id, kind: "command", runId, awaited: true }],
          shellRecovery: [
            ...req("shell.list", "<any>", dirResp([info])),
            ...req("shell.get", { id }, dirResp(info)),
            ...shellOut("", 0),
          ],
          beforeResponse: (p) =>
            p === "/api/session/active"
              ? Queue.offer(attempts, undefined).pipe(Effect.asVoid)
              : Effect.void,
        },
      );
      yield* Queue.take(attempts);
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      const providerThread = thread.currentProviderThread();
      yield* Queue.take(attempts);
      assert.isTrue(yield* session.hasPendingBackgroundWorkForThread!(providerThread));
      assert.isTrue(yield* session.hasPendingBackgroundWork!);
      yield* session.unloadThread!({ providerThread });
      yield* TestClock.adjust("30 seconds");
      const lost = yield* harness.awaitEventOf("background_work.lost", () => true);
      assert.deepEqual(
        lost.tasks.map((task) => [task.taskId, task.runId, task.awaited]),
        [[id, runId, true]],
      );
      const interrupted = yield* harness.awaitEventOf(
        "turn_item.updated",
        (event) =>
          event.turnItem.type === "command_execution" && event.turnItem.status === "interrupted",
      );
      assert.equal(interrupted.turnItem.runId, runId);
      assert.isFalse(yield* session.hasPendingBackgroundWorkForThread!(providerThread));
    }),
  );

  it.effect("reports no lost subagent when only the event stream dropped", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed(
        [
          ...launchedAndRunning,
          execOk(),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...activeSeq(),
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...promptSeq(),
          execOk(),
        ],
        { processExit: Effect.never },
      );
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      yield* harness.awaitEventOf("subagent.updated", (e) => e.subagent.status === "interrupted");
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      assert.deepEqual(harness.eventsOf("background_work.lost"), []);
    }),
  );

  it.effect.each([200, 503] as const)(
    "finishes a workspace command with no execution after HTTP %s status check",
    (status) =>
      Effect.gen(function* () {
        const before = [idleMsg("msg_idle_before", "succeeded", 1)];
        const { thread, session } = yield* openResumed([
          ...commandSeq("noop", "", before),
          ...(status === 200
            ? [...activeSeq(), ...msgList(before)]
            : req("session.active", undefined, { status, body: { message: "Unavailable" } })),
        ]);
        const turn = yield* thread.startTurn("/noop");
        assert.notEqual(session.providerSession.status, "running");
        assert.equal((yield* turn.awaitTerminal()).status, status === 200 ? "completed" : "failed");
      }),
  );

  it.effect(
    "handles post-reply command failures and rescans $skills once OpenCode finishes scanning",
    () =>
      Effect.gen(function* () {
        const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
        const prompts: Array<unknown> = [];
        const greet = {
          id: "greet",
          name: "greet",
          path: `${WORK}/.opencode/skills/greet/SKILL.md`,
          content: "Say hello.",
        };
        const { thread, session } = yield* openResumed(
          [
            ...commandSeq("quick"),
            ...activeSeq(),
            ...msgList([
              idleMsg("msg_idle_quick", "failed"),
              userMsg("msg_user_quick", "Answer quickly"),
            ]),
            execStart(),
            execFail({ type: "provider", message: "The model failed." }),
            ...req("skill.list", { "location[directory]": WORK }, dirResp([])),
            ...dirModels(WORK),
            ...req("skill.list", { "location[directory]": WORK }, dirResp([greet])),
            ...promptSeq(),
            execOk(),
          ],
          { onPrompt: (i) => prompts.push(i) },
        ).pipe(offerLayer((r) => Effect.sync(() => void offers.push(r))));
        assert.equal((yield* thread.turn("/quick")).terminal.status, "failed");
        assert.lengthOf(offers, 0);
        assert.isFalse(
          yield* session.hasPendingBackgroundWorkForThread!(thread.currentProviderThread()),
        );
        assert.equal((yield* thread.turn("$greet again")).terminal.status, "completed");
        assert.deepInclude(prompts[0], { skills: [{ id: "greet" }] });
      }),
  );

  it.effect.each(["listed", "unlisted", "unavailable"] as const)(
    "[#65641] holds pending context back only from a grouped command that runs: %s",
    (state) =>
      Effect.gen(function* () {
        const listed = state === "listed";
        const text = "Earlier history\n\nUser message:\n/git/hello WORLD";
        const { thread, harness } = yield* openResumed(
          listed
            ? [...commandSeq("git/hello", "WORLD"), ...activeSeq(), ...msgList([])]
            : [
                ...req(
                  "command.list",
                  "<any>",
                  state === "unlisted"
                    ? dirResp([])
                    : { status: 503, body: { message: "Unavailable" } },
                ),
                ...promptSeq(text),
                execOk(),
              ],
        );
        const steps: Array<string> = [];
        const { terminal } = yield* thread.turn(text, {
          onPromptOffer: Effect.sync(() => void steps.push("context")),
          bareCommand: {
            text: "/git/hello WORLD",
            onSend: Effect.sync(() => void steps.push("bare")),
          },
        });
        assert.equal(terminal.status, "completed");
        assert.deepEqual(steps, [listed ? "bare" : "context"]);
        assert.equal(
          harness.eventsOf("provider_turn.updated").at(-1)?.providerTurn.contextDeferred,
          listed ? true : undefined,
        );
      }),
  );

  it.effect("loads only the $skills the user's own message mentions", () =>
    Effect.gen(function* () {
      const prompts: Array<unknown> = [];
      const skill = (id: string) => ({
        id,
        name: id,
        path: `${WORK}/.opencode/skills/${id}/SKILL.md`,
        content: "Say hello.",
      });
      const { thread } = yield* openResumed(
        [
          ...req(
            "skill.list",
            { "location[directory]": WORK },
            dirResp([skill("greet"), skill("review")]),
          ),
          ...promptSeq(),
          execOk(),
        ],
        { onPrompt: (input) => prompts.push(input) },
      );
      const userText = "$review this";
      const text = `Earlier conversation:\nUser: $greet everyone\n\nUser message:\n${userText}`;
      const { terminal } = yield* thread.turn(text, {
        inlineContextLength: text.length - userText.length,
      });
      assert.equal(terminal.status, "completed");
      assert.deepInclude(prompts[0], { text, skills: [{ id: "review" }] });
    }),
  );

  it.effect("[#67446] loads the $skill a citation's comment names, not one in the cited text", () =>
    Effect.gen(function* () {
      const prompts: Array<unknown> = [];
      const skill = (id: string) => ({
        id,
        name: id,
        path: `${WORK}/.opencode/skills/${id}/SKILL.md`,
        content: "Say hello.",
      });
      const { thread } = yield* openResumed(
        [
          ...req(
            "skill.list",
            { "location[directory]": WORK },
            dirResp([skill("greet"), skill("review")]),
          ),
          ...promptSeq(),
          execOk(),
        ],
        { onPrompt: (input) => prompts.push(input) },
      );
      const cited = "My attempt to invoke $greet was blocked.";
      const text = expandAssistantCitationsForProvider(
        serializeAssistantCitation({
          version: 1,
          environmentId: EnvironmentId.make("environment:cited"),
          threadId,
          messageId: MessageId.make("message:cited"),
          text: cited,
          start: 0,
          end: cited.length,
          prefix: "",
          suffix: "",
          comment: "$review why",
        }),
      );
      const { terminal } = yield* thread.turn(text);
      assert.equal(terminal.status, "completed");
      assert.deepInclude(prompts[0], { text, skills: [{ id: "review" }] });
    }),
  );

  it.effect("[#69157] loads the $skill a review comment names, not one in the quoted lines", () =>
    Effect.gen(function* () {
      const prompts: Array<unknown> = [];
      const skill = (id: string) => ({
        id,
        name: id,
        path: `${WORK}/.opencode/skills/${id}/SKILL.md`,
        content: "Say hello.",
      });
      const { thread } = yield* openResumed(
        [
          ...req(
            "skill.list",
            { "location[directory]": WORK },
            dirResp([skill("greet"), skill("review")]),
          ),
          ...promptSeq(),
          execOk(),
        ],
        { onPrompt: (input) => prompts.push(input) },
      );
      const text = projectComposerContextForProvider({
        text: "[run.sh L3](t3-context://v1/review-comment/ctx_c)",
        records: [
          {
            version: 1,
            kind: "review-comment",
            contextId: ComposerContextId.make("ctx_c"),
            label: "run.sh L3",
            sectionId: "file:run.sh",
            sectionTitle: "File comment",
            filePath: "run.sh",
            startIndex: 2,
            endIndex: 2,
            rangeLabel: "L3",
            text: "$review what does this line do?",
            diff: "echo $greet",
            fenceLanguage: "sh",
          },
        ],
      });
      const { terminal } = yield* thread.turn(text);
      assert.equal(terminal.status, "completed");
      assert.deepInclude(prompts[0], { skills: [{ id: "review" }] });
    }),
  );

  it.effect("recovers an owned server after more than five HTTP 503 reconciliation replies", () =>
    Effect.gen(function* () {
      const allow = yield* Deferred.make<void>();
      const attempts = yield* Queue.unbounded<void>();
      let attempt = 0;
      const { thread } = yield* openResumed(
        [
          ...promptSeq(),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...Array.from({ length: 6 }, () =>
            req("session.active", undefined, { status: 503, body: { message: "Recovering" } }),
          ).flat(),
          ...reconnected({ [SESSION]: { type: "running" } }).slice(2),
          ...openRequests(),
          execOk(),
        ],
        {
          beforeResponse: (p) =>
            p === "/api/session/active"
              ? Queue.offer(attempts, undefined).pipe(
                  Effect.andThen(++attempt === 8 ? Deferred.await(allow) : Effect.void),
                )
              : Effect.void,
        },
      );
      yield* Queue.take(attempts);
      const turn = yield* thread.startTurn("hi");
      for (let i = 0; i < 6; i += 1) {
        yield* Queue.take(attempts);
        yield* TestClock.adjust("30 seconds");
      }
      yield* Queue.take(attempts);
      yield* Deferred.succeed(allow, undefined);
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
    }),
  );

  it.effect("waits longer before each reconnect while new event streams end at once", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq(),
        ...Array.from({ length: 4 }, () => [
          ...reconnected({ [SESSION]: { type: "running" } }),
          ...openRequests(),
        ]).flat(),
        execOk(),
      ]);
      const start = DateTime.toEpochMillis(yield* DateTime.now);
      const turn = yield* thread.startTurn("hi");
      for (const [lost, seconds] of [
        [2, 2],
        [3, 4],
        [4, 8],
      ] as const) {
        yield* harness.awaitEventOf(
          "provider_session.updated",
          () => reconnectsOf(harness).length >= lost,
        );
        yield* TestClock.adjust(Duration.seconds(seconds));
      }
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(
        reconnectsOf(harness).map(
          (e) => DateTime.toEpochMillis(e.providerSession.updatedAt) - start,
        ),
        [0, 0, 2000, 6000],
      );
    }),
  );

  it.effect("reconnects at once for a message sent while it waits to reconnect", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed(
        [
          ...Array.from({ length: 2 }, () => [
            { type: "runtime_exit" as const, status: "success" as const },
            out("event.subscribe"),
          ]).flat(),
          ...reqData(
            "session.get",
            { sessionID: SESSION },
            sessionInfo({ permissions: externalT3Rules }),
          ),
          ...promptSeq(),
          execOk(),
        ],
        { external: true },
      );
      yield* harness.awaitEventOf(
        "provider_session.updated",
        () => reconnectsOf(harness).length === 2,
      );
      // The test clock stands still, so only the message can end the wait.
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
    }),
  );

  it.effect("sends a message when the reopened event stream ends during its setup", () =>
    Effect.gen(function* () {
      const directoryRead = reqData(
        "session.get",
        { sessionID: SESSION },
        sessionInfo({ permissions: externalT3Rules }),
      );
      const ended = [
        { type: "runtime_exit" as const, status: "success" as const },
        out("event.subscribe"),
      ];
      const reopenedAgain = yield* Deferred.make<void>();
      let subscribes = 0;
      const { thread } = yield* openResumed(
        [...ended, ...directoryRead, ...ended, ...directoryRead, ...promptSeq(), execOk()],
        {
          external: true,
          beforeResponse: (path) => {
            if (path === "/api/event" && ++subscribes === 3)
              return Deferred.succeed(reopenedAgain, undefined).pipe(Effect.asVoid);
            return path.endsWith(SESSION) && subscribes > 1
              ? Deferred.await(reopenedAgain)
              : Effect.void;
          },
        },
      );
      // The test clock stands still, so a pause before the second reconnect would never end.
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
    }),
  );

  it.effect.each([
    { name: "external 503s", external: true, status: 503, tries: 5 },
    { name: "owned 401", external: false, status: 401, tries: 1 },
  ])("bounds recovery on $name", ({ external, status, tries }) =>
    Effect.gen(function* () {
      const q = yield* Queue.unbounded<void>();
      const { thread } = yield* openResumed(
        [
          ...promptSeq(),
          { type: "runtime_exit", status: "success" },
          ...Array.from({ length: tries }, () => [
            out("event.subscribe"),
            ...req("session.active", undefined, { status, body: { message: "Unavailable" } }),
          ]).flat(),
        ],
        {
          external,
          beforeResponse: (p) =>
            p === "/api/session/active"
              ? Queue.offer(q, undefined).pipe(Effect.asVoid)
              : Effect.void,
        },
      );
      if (!external) yield* Queue.take(q);
      const turn = yield* thread.startTurn("hi");
      for (let i = 1; i < tries; i += 1) {
        yield* Queue.take(q);
        yield* TestClock.adjust("2 seconds");
      }
      yield* Queue.take(q);
      assert.equal((yield* turn.awaitTerminal()).status, "failed");
    }),
  );

  it.effect("[#70649] ends the turn when borrowing the server to reconnect dies", () =>
    Effect.gen(function* () {
      const reborrowed = yield* Deferred.make<void>();
      let borrows = 0;
      const { thread } = yield* openResumed(
        [...promptSeq(), execStart(), { type: "runtime_exit", status: "success" }],
        {
          processExit: Effect.never,
          beforeLend: Effect.suspend(() =>
            ++borrows === 1
              ? Effect.void
              : Deferred.succeed(reborrowed, undefined).pipe(
                  Effect.andThen(Effect.die(new Error("borrow died"))),
                ),
          ),
        },
      );
      const turn = yield* thread.startTurn("hi");
      const terminal = yield* turn
        .awaitTerminal()
        .pipe(Effect.timeoutOption("2 minutes"), Effect.forkScoped);
      yield* Deferred.await(reborrowed);
      yield* TestClock.adjust("2 minutes");
      assert.equal(Option.getOrUndefined(yield* Fiber.join(terminal))?.status, "failed");
    }),
  );

  it.effect("[#70649] keeps polling command output after one poll dies", () =>
    Effect.gen(function* () {
      const requests = yield* Queue.unbounded<number>();
      let count = 0;
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          ...toolOk(
            "call-shell",
            "shell",
            { command: "sleep 600", background: true },
            [{ type: "text", text: "Launched" }],
            { shellID: "sh_polled" },
          ),
          ...shellOut("", 0),
          ...shellOut("lost\n", 5),
          ...shellOut("later\n", 6),
        ],
        {
          beforeResponse: (path) =>
            path.endsWith("/output")
              ? Queue.offer(requests, ++count).pipe(
                  Effect.andThen(count === 2 ? Effect.die(new Error("poll died")) : Effect.void),
                )
              : Effect.void,
        },
      );
      yield* thread.startTurn("hi");
      assert.equal(yield* Queue.take(requests), 1);
      yield* TestClock.adjust("2 seconds");
      assert.equal(yield* Queue.take(requests), 2);
      yield* TestClock.adjust("2 seconds");
      // Real time, so a poll that never comes fails here instead of hanging the test.
      const next = yield* TestClock.withLive(
        Queue.take(requests).pipe(Effect.timeoutOption("5 seconds")),
      );
      assert.equal(Option.getOrUndefined(next), 3);
      yield* harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "command_execution" && e.turnItem.output === "later\n",
      );
    }),
  );

  it.effect.each(["lists", "stream"] as const)(
    "restores approvals and questions from %s after slow recovery",
    (source) =>
      Effect.gen(function* () {
        const form = {
          ...colorForm,
          fields: [
            ...colorForm.fields,
            {
              key: "pair",
              type: "multiselect",
              required: true,
              minItems: 2,
              maxItems: 2,
              options: ["red", "blue", "green"].map((value) => ({ value, label: value })),
            },
            {
              key: "tone",
              type: "string",
              required: true,
              custom: true,
              options: [{ value: "", label: "Default" }],
            },
          ],
        };
        const answers = { q0: "Red", pair: ["red", "blue"], tone: "" };
        const gate = makeProviderReplayGate(["late-permission"]);
        let holdReads = false;
        const [reading, resume] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq("<any>", PROMPT_ID),
            ...reconnected({ [SESSION]: { type: "running" } }),
            ...openRequests(source === "lists" ? [shellAsk] : [], source === "lists" ? [form] : []),
            ...(source === "stream"
              ? [ev("permission.asked", shellAsk, "late-permission"), ev("form.created", { form })]
              : []),
            ...permReply(shellAsk.id),
            ...formReply(form.id, answers),
            execOk(),
          ],
          {
            supervised: true,
            replayGate: gate,
            beforeResponse: (p) =>
              holdReads && p.endsWith(source === "stream" ? "/form" : "/message")
                ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)))
                : Effect.void,
          },
        );
        holdReads = true;
        const turn = yield* thread.startTurn("hi", { runtimePolicy: policy("approval-required") });
        yield* Deferred.await(reading);
        if (source === "stream") {
          yield* Effect.promise(() => gate.waitForReached("late-permission"));
          gate.release("late-permission");
        }
        yield* TestClock.adjust("2 minutes");
        assert.equal(harness.requests().length, 0);
        yield* Deferred.succeed(resume, undefined);
        yield* turn.respond({
          requestId: (yield* turn.awaitRequest((r) => r.kind !== "user_input")).id,
          decision: "accept",
        });
        yield* turn.respond({
          requestId: (yield* turn.awaitRequest((r) => r.kind === "user_input")).id,
          answers,
        });
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        const item = harness.turnItems(turn).find((entry) => entry.type === "user_input_request");
        assert.deepInclude(item?.questions[1], {
          id: "pair",
          required: true,
          minSelections: 2,
          maxSelections: 2,
        });
      }),
  );

  it.effect("honors confirmed Stop during recovery and ignores its late backfill", () =>
    Effect.gen(function* () {
      const [reading, resume] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const { harness, thread, session } = yield* openResumed(
        [
          ...promptSeq(),
          ...reconnected({ [SESSION]: { type: "running" } }),
          ...interruptSeq(),
          ...openRequests(),
          execInt(),
          modelSel(SESSION, "recovered"),
        ],
        {
          beforeResponse: (p) =>
            p.endsWith("/message")
              ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)))
              : Effect.void,
        },
      );
      const turn = yield* thread.startTurn("hi");
      yield* Deferred.await(reading);
      yield* turn.interrupt();
      assert.equal(session.providerSession.status, "ready");
      yield* turn.awaitTerminal();
      yield* Deferred.succeed(resume, undefined);
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/recovered",
      );
      assert.deepEqual(
        harness.terminals().map((t) => t.status),
        ["interrupted"],
      );
      assert.deepEqual(asstTexts(harness), []);
    }),
  );

  it.effect.each([
    { listed: "running", active: { [SESSION]: { type: "running" } }, requests: openRequests() },
    { listed: "idle", active: {}, requests: [] },
  ])(
    "asks for no run when a stopped prompt's start arrives after a reconnect that found it $listed",
    ({ active, requests }) =>
      Effect.gen(function* () {
        const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
        let subscriptions = 0;
        const [reading, resume] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq(),
            { type: "runtime_exit", status: "success" },
            out("event.subscribe"),
            ...activeSeq(active),
            ...interruptSeq(),
            ...requests,
            execStart(),
            execInt(),
            modelSel(SESSION, "after"),
          ],
          {
            beforeResponse: (path) => {
              if (path.endsWith("/event")) subscriptions += 1;
              return subscriptions === 2 && path.endsWith("/session/active")
                ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)))
                : Effect.void;
            },
          },
        ).pipe(offerLayer((r) => Effect.sync(() => void offers.push(r))));
        const turn = yield* thread.startTurn("hi");
        yield* Deferred.await(reading);
        yield* turn.interrupt();
        assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
        yield* Deferred.succeed(resume, undefined);
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/after",
        );
        assert.lengthOf(offers, 0);
      }),
  );

  it.effect(
    "offers a new run when the stopped prompt's events were lost before the reconnect",
    () =>
      Effect.gen(function* () {
        const offered = yield* Deferred.make<void>();
        let subscriptions = 0;
        const [opening, resume] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const { thread } = yield* openResumed(
          [
            ...promptSeq(),
            { type: "runtime_exit", status: "success" },
            out("event.subscribe"),
            ...interruptSeq(),
            ...activeSeq(),
            execStart(),
          ],
          {
            beforeResponse: (path) => {
              if (!path.endsWith("/event")) return Effect.void;
              subscriptions += 1;
              return subscriptions === 2
                ? Deferred.succeed(opening, undefined).pipe(Effect.andThen(Deferred.await(resume)))
                : Effect.void;
            },
          },
        ).pipe(offerLayer(() => Deferred.succeed(offered, undefined).pipe(Effect.asVoid)));
        const turn = yield* thread.startTurn("hi");
        yield* Deferred.await(opening);
        yield* turn.interrupt();
        assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
        yield* Deferred.succeed(resume, undefined);
        yield* Deferred.await(offered);
      }),
  );

  it.effect("[#70641] completes a turn whose prompt is still being sent during a reconnect", () =>
    Effect.gen(function* () {
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const recovered = yield* Deferred.make<void>();
      const gate = makeProviderReplayGate(["after-reconnect"]);
      const [sent, accepted] = promptSeq("<any>", PROMPT_ID);
      const { harness, thread } = yield* openResumed(
        [
          sent!,
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...activeSeq(),
          ...msgList([], { limit: "50" }),
          modelSel(SESSION, "recovered"),
          accepted!,
          ev("session.execution.started", { sessionID: SESSION }, "after-reconnect"),
          textEnded(ASSISTANT, "Hello"),
          execOk(),
          modelSel(SESSION, "after"),
        ],
        {
          replayGate: gate,
          beforeResponse: (path) =>
            path.endsWith("/prompt") ? Deferred.await(recovered) : Effect.void,
        },
      ).pipe(offerLayer((r) => Effect.sync(() => void offers.push(r))));
      const modelIs = (model: string) =>
        harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.nativeMetadata?.modelSelection?.model === model,
        );
      const starting = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
      yield* modelIs("opencode/recovered");
      yield* Deferred.succeed(recovered, undefined);
      const turn = yield* Fiber.join(starting);
      gate.release("after-reconnect");
      yield* modelIs("opencode/after");
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      assert.deepEqual(asstTexts(harness), ["Hello"]);
      assert.lengthOf(offers, 0);
    }),
  );

  it.effect.each(["completed", "failed"] as const)(
    "retains a background child's question past a %s parent turn and lets cancel carry on",
    (status) =>
      Effect.gen(function* () {
        const form = { ...colorForm, sessionID: CHILD };
        const { harness, thread } = yield* openResumed([
          ...launchedAndRunning,
          ev("form.created", { form }),
          status === "failed" ? execFail({ type: "provider", message: "failed" }) : execOk(),
          ...req("session.form.cancel", { sessionID: CHILD, formID: form.id, message: "<string>" }),
        ]);
        const turn = yield* thread.startTurn("hi");
        const r = yield* harness.awaitRequest();
        assert.equal(r.nativeRequestRef?.nativeId, form.id);
        const terminal = yield* turn.awaitTerminal();
        assert.equal(terminal.status, status);
        assert.deepEqual(terminal.retainedRuntimeRequestIds, [r.id]);
        if (terminal.status === "failed") assert.isTrue(terminal.childTurnsContinue);
        assert.equal(harness.subagents()[0]?.status, "running");
        assert.deepEqual(
          (yield* harness.awaitEventOf(
            "provider_turn.updated",
            (e) => e.providerTurn.status === status,
          )).retainedRuntimeRequestIds,
          [r.id],
        );
        yield* turn.respond({ requestId: r.id, decision: "cancel" });
      }),
  );

  it.effect.each(["background", "foreground"] as const)(
    "shows a nested background child's question after its %s launcher failed",
    (launcher) =>
      Effect.gen(function* () {
        const form = { ...colorForm, sessionID: DEEP };
        const { harness, thread } = yield* openResumed([
          ...(launcher === "background"
            ? launchedAndRunning
            : [
                ...promptSeq(),
                execStart(),
                ...subagentStart(SESSION, "call-background", CHILD, "Sleep", false),
                execStart(CHILD),
              ]),
          ...subagentStart(CHILD, "call-deep", DEEP, "Deep"),
          returnedRunning("call-deep", DEEP, CHILD),
          execStart(DEEP),
          execFail({ type: "provider", message: "failed" }, CHILD),
          ...(launcher === "background"
            ? []
            : [
                ev(
                  "session.tool.failed",
                  {
                    ...toolOf(SESSION, "call-background"),
                    error: { type: "unknown", message: "failed" },
                    executed: false,
                  },
                  undefined,
                  2,
                ),
              ]),
          execOk(),
          ev("form.created", { form }),
        ]);
        yield* thread.startTurn("hi");
        const asked = yield* harness.awaitEventOf("runtime_request.updated");
        assert.equal(asked.runtimeRequest.nativeRequestRef?.nativeId, form.id);
        assert.equal(asked.threadId, threadId);
        assert.deepEqual(
          harness.subagents().map((s) => [s.title, s.status]),
          [
            ["Sleep", "failed"],
            ["Deep", "running"],
          ],
        );
      }),
  );

  it.effect("lets a child left from an expired session carry on without its requests", () =>
    Effect.gen(function* () {
      const form = { ...colorForm, sessionID: CHILD };
      const lookup = reqData(
        "session.get",
        { sessionID: CHILD },
        sessionInfo({ id: CHILD, parentID: SESSION, time: { created: -1, updated: -1 } }),
      );
      const decline = (id: string) => [
        ...lookup,
        ...req("session.synthetic", {
          sessionID: CHILD,
          text: "<string>",
          delivery: "steer",
          resume: false,
        }),
        ...req("permission.reply", {
          sessionID: CHILD,
          requestID: id,
          decision: "reject",
          message: "<string>",
        }),
      ];
      const entries: ReadonlyArray<ProviderReplayEntry> = [
        ...opening,
        ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
        ...openRequests(),
        ...activeSeq({ [CHILD]: { type: "running" } }),
        ...openRequests([{ ...shellAsk, sessionID: CHILD }], [form], CHILD),
        ...decline(shellAsk.id),
        ...lookup,
        ...req("session.form.cancel", { sessionID: CHILD, formID: form.id, message: "<string>" }),
        ...withInstructions([
          ...promptSeq(),
          ev("permission.asked", { ...shellAsk, id: "per_later", sessionID: CHILD }),
          ...decline("per_later"),
          execOk(),
        ]),
        ...activeSeq(),
        ...req(
          "message.list",
          { sessionID: CHILD, order: "desc", limit: "100" },
          { data: [idleMsg("msg_idle_later", "failed", 9)], cursor: { next: "older" } },
        ),
        ...req(
          "message.list",
          { sessionID: CHILD, limit: "100", cursor: "older" },
          {
            data: [
              idleMsg("msg_idle_first", "succeeded", 3),
              {
                id: "msg_answer",
                time: { created: 2 },
                type: "assistant",
                agent: "build",
                model: defaultModel,
                content: [{ type: "text", text: "CHILD_OK" }],
              },
            ],
            cursor: {},
          },
        ),
      ];
      const [reading, resume] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const harness = yield* openHarness(entries, {
        beforeResponse: (path) =>
          path === `/api/session/${CHILD}/message`
            ? Deferred.succeed(reading, undefined).pipe(Effect.andThen(Deferred.await(resume)))
            : Effect.void,
      });
      const thread = yield* harness.ensureThread({
        existingProviderThread: baseProviderThread(yield* DateTime.now),
      });
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      const providerThread = thread.currentProviderThread();
      const ids = yield* IdAllocator.IdAllocatorV2;
      const subagentId = ids.derive.nodeFromProviderItem({
        driver: providerThread.driver,
        nativeItemId: "leftover",
      });
      const checking = yield* harness.session.subagentOutcome!({
        providerThread,
        subagentId,
        nativeThreadId: CHILD,
        startedAt: DateTime.makeUnsafe(1),
      }).pipe(Effect.forkChild);
      yield* Deferred.await(reading);
      const isTaskRunning = yield* harness.session.backgroundTaskProbeAfterStop!(providerThread);
      assert.isTrue(isTaskRunning("leftover"));
      assert.isFalse(isTaskRunning("another"));
      yield* Deferred.succeed(resume, undefined);
      const outcome = yield* Fiber.join(checking);
      assert.deepInclude(outcome, { status: "completed", result: "CHILD_OK" });
      assert.isFalse(
        (yield* harness.session.backgroundTaskProbeAfterStop!(providerThread))("leftover"),
      );
    }),
  );

  it.effect.each(["completed-gap", "streaming-delta"] as const)(
    "resumes %s text across reconnect",
    (mode) =>
      Effect.gen(function* () {
        const delta = (d: string) =>
          ev("session.text.delta", {
            sessionID: SESSION,
            assistantMessageID: "msg_assistant_gap",
            ordinal: 0,
            delta: d,
          });
        const { harness, thread } = yield* openResumed(
          mode === "completed-gap"
            ? [
                ...promptSeq("<any>", PROMPT_ID),
                ...reconnected({ [SESSION]: { type: "running" } }),
                ...openRequests(),
                textEnded("msg_assistant_after", "Arrived after."),
                execOk(),
              ]
            : [
                ...promptSeq("<any>", PROMPT_ID),
                delta("Before"),
                ...reconnected({ [SESSION]: { type: "running" } }, undefined, {
                  content: [{ type: "text", text: "" }],
                  finish: undefined,
                }),
                ...openRequests(),
                delta(" and after."),
                execOk(),
              ],
        );
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
        if (mode === "completed-gap") {
          assert.includeMembers(asstTexts(harness), ["Sent while down.", "Arrived after."]);
          assert.deepEqual(
            harness
              .eventsOf("provider_session.updated")
              .map((e) => e.providerSession.startupPhase ?? null),
            [null, "connecting", null, null],
          );
        } else {
          assert.deepEqual(
            harness
              .eventsOf("turn_item.updated")
              .flatMap((e) => (e.turnItem.type === "assistant_message" ? [e.turnItem.text] : [])),
            ["Before", "Before", "Before and after.", "Before and after."],
          );
        }
      }),
  );

  it.effect("keeps blocks completed by history closed when the new stream catches up", () =>
    Effect.gen(function* () {
      const id = "msg_assistant_gap";
      const call = toolOf(SESSION, "call_read", id);
      const input = { path: "note.txt" };
      const output = { content: [{ type: "text", text: "Read." }], metadata: {} };
      const { harness, thread } = yield* openResumed([
        ...promptSeq("<any>", PROMPT_ID),
        ...reconnected({ [SESSION]: { type: "running" } }, undefined, {
          time: { created: 2, streamed: 3 },
          content: [
            { type: "reasoning", text: "First thought." },
            {
              type: "tool",
              id: call.id,
              name: "read",
              executed: false,
              state: { status: "completed", input, ...output },
              time: { created: 2, ran: 2, completed: 3 },
            },
            { type: "text", text: "All done." },
          ],
        }),
        ...openRequests(),
        reasoningEv("delta", 0, { delta: "thought." }),
        reasoningEv("ended", 0, { text: "First thought." }),
        ev("session.tool.input.started", { ...call, name: "read" }),
        ev("session.tool.called", { ...call, input, executed: false }),
        ev("session.tool.success", { ...call, ...output, executed: false }, undefined, 2),
        ev("session.text.delta", {
          sessionID: SESSION,
          assistantMessageID: id,
          ordinal: 0,
          delta: "done.",
        }),
        textEnded(id, "All done."),
        subagentReport("msg_report", "Task completed."),
        delivered("msg_report"),
        textEnded("msg_next", "Next reply."),
        execOk(),
      ]);
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      assert.deepEqual(
        harness
          .eventsOf("turn_item.updated")
          .flatMap(({ turnItem }) =>
            turnItem.type === "assistant_message"
              ? [[turnItem.text, turnItem.phase ?? turnItem.status]]
              : turnItem.type === "reasoning"
                ? [[turnItem.text, turnItem.status]]
                : [],
          ),
        [
          ["First thought.", "completed"],
          ["All done.", "completed"],
          ["All done.", "final_answer"],
          ["Next reply.", "completed"],
        ],
      );
    }),
  );

  it.effect("shows a reply retried under the message ID of an attempt without output", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq("<any>", PROMPT_ID),
        ...reconnected({ [SESSION]: { type: "running" } }, undefined, {
          time: { created: 2, streamed: 3 },
          content: [],
          finish: undefined,
        }),
        ...openRequests(),
        textEnded("msg_assistant_gap", "Retried reply."),
        execOk(),
      ]);
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      assert.deepEqual(asstTexts(harness), ["Retried reply."]);
    }),
  );

  it.effect("does not emit items again that settled before a reconnect", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq("<any>", PROMPT_ID),
        ...subagentStart(SESSION, "call_subagent", CHILD, "Work", false),
        ev(
          "session.tool.success",
          {
            ...toolOf(SESSION, "call_subagent"),
            content: [{ type: "text", text: "Done." }],
            metadata: { sessionID: CHILD, status: "completed" },
            executed: true,
          },
          undefined,
          2,
        ),
        textEnded("msg_assistant_gap", "Before the gap."),
        ...toolOk("call_before", "shell", { command: "echo BEFORE" }, [
          { type: "text", text: "BEFORE" },
        ]),
        ...reconnected({ [SESSION]: { type: "running" } }, undefined, {
          content: [
            {
              type: "tool",
              id: "call_subagent",
              name: "subagent",
              executed: true,
              state: {
                status: "completed",
                input: { description: "Work", prompt: "work" },
                content: [{ type: "text", text: "Done." }],
                metadata: { sessionID: CHILD, status: "completed" },
              },
              time: { created: 2, ran: 2, completed: 2 },
            },
            { type: "text", text: "Before the gap." },
            {
              type: "tool",
              id: "call_before",
              name: "shell",
              executed: false,
              state: {
                status: "completed",
                input: { command: "echo BEFORE" },
                content: [{ type: "text", text: "BEFORE" }],
                metadata: {},
              },
              time: { created: 2, ran: 2, completed: 2 },
            },
          ],
        }),
        ...openRequests(),
        textEnded("msg_assistant_after", "Arrived after."),
        execOk(),
      ]);
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      const settled = harness
        .eventsOf("turn_item.updated")
        .flatMap(({ turnItem }) =>
          turnItem.status !== "completed"
            ? []
            : turnItem.type === "assistant_message"
              ? [turnItem.text]
              : turnItem.type === "command_execution"
                ? [turnItem.input]
                : [turnItem.type],
        );
      assert.deepEqual(settled, ["subagent", "Before the gap.", "echo BEFORE", "Arrived after."]);
    }),
  );

  it.effect("closes every streamed block when the server died mid-response", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq("<any>", PROMPT_ID),
        reasoningEv("delta", 0, { delta: "Thinking" }),
        ev("session.text.delta", {
          sessionID: SESSION,
          assistantMessageID: "msg_assistant_gap",
          ordinal: 0,
          delta: "Answer",
        }),
        ...reconnected({}, undefined, {
          content: [
            { type: "reasoning", text: "" },
            { type: "text", text: "" },
          ],
          finish: undefined,
        }),
      ]);
      assert.equal((yield* thread.turn("hi")).terminal.status, "interrupted");
      const last = (type: "assistant_message" | "reasoning") =>
        harness
          .eventsOf("turn_item.updated")
          .flatMap((e) => (e.turnItem.type === type ? [e.turnItem] : []))
          .at(-1);
      assert.deepInclude(last("assistant_message"), { text: "Answer", status: "completed" });
      assert.deepInclude(last("reasoning"), { text: "Thinking", status: "completed" });
    }),
  );

  it.effect("publishes one running node per reasoning block and every text update", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq(),
        ...["Is ", "391 ", "prime?"].map((delta) => reasoningEv("delta", 0, { delta })),
        reasoningEv("ended", 0, { text: "Is 391 prime?" }),
        ...["No: ", "17 × 23."].map((delta) => reasoningEv("delta", 1, { delta })),
        reasoningEv("ended", 1, { text: "No: 17 × 23." }),
        execOk(),
      ]);
      yield* thread.turn("hi");
      assert.deepEqual(
        harness
          .eventsOf("node.updated")
          .flatMap((e) => (e.node.kind === "reasoning" ? [e.node.status] : [])),
        ["running", "completed", "running", "completed"],
      );
      assert.deepEqual(
        harness
          .eventsOf("turn_item.updated")
          .flatMap((e) => (e.turnItem.type === "reasoning" ? [e.turnItem.text] : [])),
        [
          "Is ",
          "Is 391 ",
          "Is 391 prime?",
          "Is 391 prime?",
          "No: ",
          "No: 17 × 23.",
          "No: 17 × 23.",
        ],
      );
    }),
  );

  it.effect("reports the child's model on a call that resumes it without naming one", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...launchedAndRunning,
        ...callAgain(),
        execOk(CHILD),
        execOk(),
      ]);
      yield* thread.turn("hi");
      const models = (title: string) =>
        harness
          .eventsOf("subagent.updated")
          .flatMap((e) => (e.subagent.title === title ? [e.subagent.model] : []));
      assert.isString(models("Sleep").at(-1));
      assert.equal(models("Again").at(-1), models("Sleep").at(-1));
    }),
  );

  it.effect("reports the model a child resumed after a restart runs on", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        // It was never announced here, so the call that names it instructs it.
        ...callAgain(
          "call-again",
          true,
          instructionsPut(CHILD, buildRuntimeInstructions({ harness: "OpenCode" })),
        ),
        execStart(CHILD),
        ev("session.step.started", {
          sessionID: CHILD,
          assistantMessageID: "msg_child",
          agent: "general",
          model: defaultModel,
          started: 1,
        }),
        execOk(CHILD),
        execOk(),
      ]);
      yield* thread.turn("hi");
      assert.equal(
        harness.eventsOf("subagent.updated").at(-1)?.subagent.model,
        `${defaultModel.providerID}/${defaultModel.id}`,
      );
    }),
  );

  it.effect("republishes a running child's reasoning node for the call that takes it over", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed([
        ...launchedAndRunning,
        reasoningEv("delta", 0, { delta: "One" }, CHILD),
        ...callAgain(),
        reasoningEv("delta", 0, { delta: " two" }, CHILD),
        reasoningEv("ended", 0, { text: "One two" }, CHILD),
        execOk(CHILD),
        execOk(),
      ]);
      yield* thread.turn("hi");
      const events = harness.events();
      const takenOver = events.findIndex(
        (e) => e.type === "subagent.updated" && e.subagent.title === "Again",
      );
      assert.isAtLeast(takenOver, 0);
      assert.isTrue(
        events
          .slice(takenOver)
          .some(
            (e) =>
              e.type === "node.updated" &&
              e.node.kind === "reasoning" &&
              e.node.status === "running",
          ),
      );
    }),
  );

  it.effect.each(["html_preview", "mcp__acme__edit_document", "t3u-1a2b3c4d-github_search_issues"])(
    "keeps MCP %s as a dynamic tool through its lifecycle",
    (toolName) =>
      Effect.gen(function* () {
        const name = toolName === "html_preview" ? `t3-code-web_${toolName}` : toolName;
        const input = { html: "<p>Preview</p>" };
        const { harness, thread } = yield* openResumed([
          ...promptSeq(),
          ...toolOk(
            "call-wait",
            name,
            input,
            [
              { type: "text", text: "Reviewed" },
              { type: "file", uri: "data:image/png;base64,iVBORw0KGgo=", mime: "image/png" },
            ],
            {},
            true,
          ),
          execOk(),
        ]);
        yield* thread.turn("hi");
        const items = harness
          .eventsOf("turn_item.updated")
          .flatMap((e) =>
            e.turnItem.nativeItemRef?.nativeId?.endsWith("call-wait") ? [e.turnItem] : [],
          );
        assert.deepEqual(
          items.map((i) => [i.type, i.status]),
          [
            ["dynamic_tool", "running"],
            ["dynamic_tool", "running"],
            ["dynamic_tool", "completed"],
          ],
        );
        const last = items.at(-1);
        assert.equal(last?.type === "dynamic_tool" ? last.toolName : null, name);
        assert.deepEqual(last?.type === "dynamic_tool" ? last.input : null, input);
        assert.deepEqual(toolOutputImages(last?.type === "dynamic_tool" ? last.output : null), [
          { mimeType: "image/png", data: "iVBORw0KGgo=" },
        ]);
      }),
  );

  it.effect.each(["completed", "error", "cancelled"] as const)(
    "retains native image job %s after its launch returns",
    (outcome) =>
      Effect.gen(function* () {
        const notice = (sid: string) =>
          ev("session.inbox.enqueued", {
            sessionID: sid,
            inboxID: `msg_image_${sid}`,
            item: {
              type: "synthetic",
              delivery: "steer",
              payload: {
                description: "Image generation",
                text:
                  outcome === "completed"
                    ? "Image outcome retained. Saved image: /work/opencode2/image.png (test/image)."
                    : "Image outcome retained",
                metadata: {
                  source: "experimental_image_generate",
                  jobID: "image_test",
                  state: outcome,
                  path: "/work/opencode2/image",
                },
              },
            },
          });
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq(),
            ...toolOk(
              "call-image",
              "experimental_image_generate",
              { prompt: "A tree" },
              [{ type: "text", text: "Job launched" }],
              { jobID: "image_test", path: "/work/opencode2/image", model: "test/image" },
            ),
            execOk(),
            notice("ses_other"),
            notice(SESSION),
            ...(outcome === "completed"
              ? req(
                  "image.read",
                  { path: "/api/fs/read/image.png", "location[directory]": WORK },
                  { imageBase64: "iVBORw0KGgo=" },
                )
              : []),
          ],
          { external: true },
        );
        yield* thread.startTurn("hi");
        const pendingEvent = yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) =>
            e.providerThread.pendingBackgroundTasks?.some((t) => t.taskId === "image_test") ===
            true,
        );
        const pendingIndex = harness.events().indexOf(pendingEvent);
        yield* harness.awaitEventOf(
          "provider_thread.updated",
          (e) => harness.events().indexOf(e) > pendingIndex && e.pendingBackgroundWork === false,
        );
        const items = harness
          .eventsOf("turn_item.updated")
          .flatMap((e) =>
            e.turnItem.nativeItemRef?.nativeId?.endsWith(":call-image") ? [e.turnItem] : [],
          );
        assert.deepEqual(
          items.map((i) => i.status),
          [
            "running",
            "running",
            "running",
            outcome === "error" ? "failed" : outcome === "cancelled" ? "interrupted" : "completed",
          ],
        );
        assert.include(JSON.stringify(items.at(-1)), "Image outcome retained");
        if (outcome === "completed") {
          const last = items.at(-1);
          assert.deepEqual(last?.type === "dynamic_tool" ? toolOutputImages(last.output) : [], [
            { mimeType: "image/png", data: "iVBORw0KGgo=" },
          ]);
        }
        assert.deepEqual(
          harness.eventsOf("provider_thread.updated").at(-1)?.providerThread
            .pendingBackgroundTasks ?? [],
          [],
        );
      }),
  );

  it.effect(
    "projects native todos, surfaces Code Mode outputs, and marks failed and timed-out shells failed",
    () =>
      Effect.gen(function* () {
        const mcp = yield* McpProviderSessions.McpProviderSessions;
        yield* Effect.addFinalizer(() => mcp.clear(threadId));
        const server = "t3-code-c26f2f1fb6fbbcc2";
        const pages = [
          { html: "<p>orbits</p>", title: "Orbits", height: 480 },
          { html: "<p>scale</p>", title: "Scale", height: 1490 },
        ];
        const refs = pages.map((p, i) => ({
          attachmentId: `thread_opencode2-adapter-0000000${i}-0000-4000-8000-000000000000-html`,
          title: p.title,
          height: p.height,
        }));
        yield* Effect.forEach(pages, (p, i) => mcp.recordHtmlRender(threadId, p, refs[i]!));
        const msgs = ["First mid-turn note", "Second mid-turn note"];
        yield* Effect.forEach(msgs, (m) =>
          mcp.recordToolResult(threadId, "send_to_user", { message: m }, { sentMessage: m }),
        );
        const td = (content: string, status: string) => ({ content, status });
        const tc = (tool: string, input: Record<string, unknown>) => ({
          tool,
          status: "completed",
          input,
        });
        const updates = [
          [
            td(" Inspect code ", "completed"),
            td("Implement", "in_progress"),
            td("Verify", "pending"),
            td("Abandoned", "cancelled"),
          ],
          [td("Inspect code", "completed")],
          [td("Abandoned", "cancelled")],
          [],
          [td("Follow up", "pending")],
        ];
        const { harness, thread } = yield* openResumed([
          ...promptSeq(),
          execStart(),
          ev("session.tool.input.started", {
            ...toolOf(SESSION, "call-denied"),
            name: "todowrite",
          }),
          ev("session.tool.called", {
            ...toolOf(SESSION, "call-denied"),
            input: { todos: [td("Not saved", "pending")] },
            executed: false,
          }),
          ev(
            "session.tool.failed",
            {
              ...toolOf(SESSION, "call-denied"),
              error: { type: "unknown", message: "Unable" },
              executed: false,
            },
            undefined,
            2,
          ),
          ...toolOk(
            "call-malformed",
            "todowrite",
            { todos: [td("Not saved", "pending")] },
            [{ type: "text", text: "Unrecognized" }],
            { todos: [td("Unknown", "new-status")] },
          ),
          ...updates.flatMap((todos, i) =>
            toolOk(`call-todo-${i}`, "todowrite", { todos }, [{ type: "text", text: "Updated" }], {
              todos,
            }),
          ),
          ...toolOk(
            "call-execute",
            "execute",
            { code: "<script>" },
            [{ type: "text", text: JSON.stringify({ htmlRender: refs[0] }) }],
            {
              toolCalls: [
                tc("search", { query: "html" }),
                tc(`${server}.html_preview`, { html: pages[0]!.html, width: 728 }),
                tc(`${server}.html_render`, pages[0]!),
                tc("t3-code-thread_other.html_render", pages[1]!),
                tc(`${server}.html_render`, pages[1]!),
              ],
              truncated: false,
            },
            true,
          ),
          ...toolOk(
            "call-execute-send",
            "execute",
            { code: "<script>" },
            [
              {
                type: "text",
                text: JSON.stringify({
                  content: [
                    { type: "text", text: JSON.stringify({ sentMessage: msgs[1], note: "keep" }) },
                  ],
                  structuredContent: { sentMessage: msgs[1] },
                }),
              },
              { type: "file", uri: "data:image/png;base64,iVBORw0KGgo=", mime: "image/png" },
            ],
            {
              toolCalls: msgs.map((m) => tc(`${server}.send_to_user`, { message: m })),
              truncated: false,
            },
            true,
          ),
          ...toolOk(
            "call-exit",
            "shell",
            { command: "vp test" },
            [{ type: "text", text: "1 failed\n" }],
            { status: "completed", truncated: false, exit: 1 },
          ),
          ...toolOk(
            "call-timeout",
            "shell",
            { command: "sleep 30" },
            [{ type: "text", text: "Command timed out" }],
            {
              status: "timeout",
              truncated: false,
              signal: "SIGTERM",
              timeout: true,
              shellID: "sh_t",
            },
          ),
          textEnded("msg_answer", "The screenshot is at shots/home.png"),
          ev("session.inbox.enqueued", {
            inboxID: "msg_shell_report",
            sessionID: SESSION,
            item: {
              type: "synthetic",
              payload: {
                text: '<shell id="sh_dev" state="completed">stopped</shell>',
                description: "Dev server",
                metadata: { source: "shell", shellID: "sh_dev", state: "completed" },
              },
              delivery: "steer",
            },
          }),
          delivered("msg_shell_report"),
          textEnded("msg_note_reply", "The dev server stopped."),
          execOk(),
        ]);
        yield* thread.turn("hi");
        const plans = harness
          .eventsOf("plan.updated")
          .flatMap((e) => (e.plan.kind === "todo_list" ? [e.plan] : []));
        assert.deepEqual(
          plans.map((p) => p.steps.map((s) => [s.text, s.status])),
          [
            [
              ["Inspect code", "completed"],
              ["Implement", "running"],
              ["Verify", "pending"],
            ],
            [["Inspect code", "completed"]],
            [],
            [],
            [["Follow up", "pending"]],
          ],
        );
        assert.equal(new Set(plans.map((p) => p.id)).size, 1);
        assert.equal(plans[0]?.steps[0]?.id, plans[1]?.steps[0]?.id);
        assert.deepEqual(
          plans.map((p) => p.status),
          ["active", "completed", "completed", "completed", "active"],
        );
        const all = harness.eventsOf("turn_item.updated").map((e) => e.turnItem);
        const lists = all.filter((i) => i.type === "todo_list");
        assert.equal(new Set(lists.map((i) => i.id)).size, 1);
        assert.deepEqual(
          lists.map((i) => i.steps),
          plans.map((p) => p.steps),
        );
        assert.isFalse(
          all.some(
            (i) => i.type === "dynamic_tool" && i.nativeItemRef?.nativeId?.includes("call-todo-"),
          ),
        );
        assert.deepInclude(
          all.find((i) => i.nativeItemRef?.nativeId?.endsWith(":call-denied")),
          { type: "dynamic_tool", status: "failed" },
        );
        assert.deepInclude(
          all.find((i) => i.nativeItemRef?.nativeId?.endsWith(":call-malformed")),
          { type: "dynamic_tool", status: "completed" },
        );
        const dyn = all.filter((i) => i.type === "dynamic_tool");
        assert.deepEqual(
          dyn.flatMap((i) => {
            const r = htmlRenderFromToolItem(i);
            return r ? [r] : [];
          }),
          refs,
        );
        assert.deepEqual(
          dyn.flatMap((i) => {
            const m = sentMessageFromToolItem(i);
            return m ? [m] : [];
          }),
          msgs,
        );
        const execSend = dyn.findLast((i) => i.toolName === "execute");
        assert.deepEqual(toolOutputImages(execSend?.output), [
          { mimeType: "image/png", data: "iVBORw0KGgo=" },
        ]);
        assert.include(JSON.stringify(execSend?.output), "keep");
        const items = harness.turnItems();
        for (const [call, result] of [
          ["call-exit", { status: "failed", exitCode: 1 }],
          ["call-timeout", { status: "failed" }],
        ] as const) {
          const cmd = items.find((i) => i.nativeItemRef?.nativeId?.endsWith(call));
          assert.deepInclude(cmd, { type: "command_execution", ...result });
          assert.equal(
            harness.eventsOf("node.updated").findLast((e) => e.node.id === cmd?.nodeId)?.node
              .status,
            "failed",
          );
        }
        assert.isTrue(items.some((i) => i.type === "notification"));
        const answer = items.find(
          (i) => i.type === "assistant_message" && i.text === "The screenshot is at shots/home.png",
        );
        assert.equal(answer?.type === "assistant_message" ? answer.phase : null, "final_answer");
      }),
  );

  it.effect(
    "re-registers T3 MCP each turn, drops instructions on failure, and names servers within limits",
    () =>
      Effect.gen(function* () {
        const mcp = yield* McpProviderSessions.McpProviderSessions;
        yield* Effect.addFinalizer(() => mcp.clear(threadId));
        yield* setMcpSession(mcp);
        const server = "t3-code-c26f2f1fb6fbbcc2";
        const addT3 = out("mcp.add", {
          server,
          "location[directory]": WORK,
          config: {
            type: "remote",
            url: "http://127.0.0.1:3773/mcp",
            headers: { Authorization: "Bearer thread-credential" },
            oauth: false,
          },
        });
        const prompts: Array<unknown> = [];
        const { thread } = yield* openResumed(
          [
            addT3,
            reply("mcp.add", null),
            ...listMcp(server, "connected"),
            ...promptSeq(),
            execOk(),
            addT3,
            reply("mcp.add", { status: 500, body: { message: "MCP unavailable" } }),
            ...req("session.instructions.entry.put", {
              sessionID: SESSION,
              key: "t3-code",
              value: buildRuntimeInstructions({ harness: "OpenCode", model: bigPickle.model }),
            }),
            ...promptSeq(),
            execOk(),
            ...req("mcp.remove", { server, "location[directory]": WORK }),
          ],
          { onPrompt: (i) => prompts.push(i) },
        );
        for (let i = 0; i < 2; i++) {
          const started = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
          if (i === 0) {
            yield* TestClock.adjust("249 millis");
            assert.lengthOf(prompts, 0);
            yield* TestClock.adjust("1 millis");
          }
          assert.equal((yield* (yield* Fiber.join(started)).awaitTerminal()).status, "completed");
        }
        const ids = [
          "thread:project:ce04e4e2-6c29-4ff0-a1d7-b089dd63e258:d3b2d715-c4a1-4b63-bb65-1634c3a3a8c4",
          "thread:project:ce04e4e2-6c29-4ff0-a1d7-b089dd63e258:d3b2d715-c4a1-4b63-bb65-1634c3a3a8c5",
          "d4ecfe87-382d-47a5-80cc-e86859fc985e",
        ];
        const names = yield* Effect.forEach(ids, t3McpServerName);
        for (const name of names) {
          assert.match(name, /^t3-code-[0-9a-f]{16}$/);
          for (const tool of T3_MCP_TOOL_NAMES) assert.isAtMost(`${name}_${tool}`.length, 64);
        }
        assert.equal(new Set(names).size, ids.length);
        assert.equal(names[0], "t3-code-63abb5df2b188bdd");
        assert.equal(yield* t3McpServerName(threadId), server);
      }),
  );

  it.effect("reconnects T3 MCP that OpenCode left failed before prompting", () =>
    Effect.gen(function* () {
      const mcp = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => mcp.clear(threadId));
      yield* setMcpSession(mcp);
      const target = { server: "t3-code-c26f2f1fb6fbbcc2", "location[directory]": WORK };
      const { thread } = yield* openResumed(
        [
          // OpenCode ignores an unchanged config, so the add succeeds and the server stays failed.
          ...req("mcp.add", { ...target, config: "<any>" }),
          ...listMcp(target.server, "failed"),
          ...req("mcp.connect", target),
          ...listMcp(target.server, "connected"),
          ...promptSeq(),
          ev("mcp.status.changed", { server: target.server }),
          execOk(),
          // Connecting succeeds even when the server fails again, so the agent is not told of its tools.
          ...req("mcp.add", { ...target, config: "<any>" }),
          ...listMcp(target.server, "failed"),
          ...req("mcp.connect", target),
          ...listMcp(target.server, "failed"),
          ...req("session.instructions.entry.put", {
            sessionID: SESSION,
            key: "t3-code",
            value: buildRuntimeInstructions({ harness: "OpenCode", model: bigPickle.model }),
          }),
          ...promptSeq(),
          execOk(),
          ...req("mcp.remove", target),
        ],
        { version: "2.2.6" },
      );
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
    }),
  );

  it.effect("keeps MCP servers that sessions of one thread share until the last one unloads", () =>
    Effect.gen(function* () {
      const mcp = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => mcp.clear(threadId));
      const setDocs = (url: string) =>
        setMcpSession(mcp, {
          servers: [{ name: "docs", transport: { type: "http" as const, url, headers: [] } }],
          disabledSkills: [],
          fingerprint: url,
        });
      yield* setDocs("https://docs.example/mcp");
      const t3 = { server: "t3-code-c26f2f1fb6fbbcc2", "location[directory]": WORK };
      const docs = { server: "t3u-c26f2f1f-docs", "location[directory]": WORK };
      const freshSession = "ses_fresh_context";
      const turnOf = (sid: string, docsList = listMcp(docs.server, "connected")) => [
        ...reqData("session.get", { sessionID: sid }, sessionInfo({ id: sid })),
        ...openRequests([], [], sid),
        ...activeSeq(),
        ...req("rpc.call", "<any>", { output: null }),
        ...req("job.list", { kind: "shell" }, { data: [] }),
        ...req("session.update", "<any>"),
        ...req("mcp.add", { ...t3, config: "<any>" }),
        ...listMcp(t3.server, "connected"),
        ...req("mcp.add", { ...docs, config: "<any>" }),
        ...docsList,
        ...req("session.instructions.entry.put", {
          sessionID: sid,
          key: "t3-code",
          value: "<any>",
        }),
        ...promptSeq("<any>", undefined, sid),
        execOk(sid),
      ];
      const requested: Array<string> = [];
      const retrying = yield* Deferred.make<Fiber.Fiber<unknown, unknown>>();
      const resume = yield* Deferred.make<void>();
      const clock = yield* Clock.Clock;
      // A retry without delay still yields on the real clock. Holds it there.
      const heldRetry: typeof clock = Object.assign(Object.create(clock), {
        sleep: (duration: Duration.Duration) =>
          Duration.isZero(duration)
            ? Effect.withFiber((fiber) => Deferred.succeed(retrying, fiber)).pipe(
                Effect.andThen(Deferred.await(resume)),
              )
            : clock.sleep(duration),
      });
      const harness = yield* openHarness(
        [
          ...opening,
          ...turnOf(SESSION, req("mcp.list", "<any>", { status: 500, body: { message: "busy" } })),
          ...turnOf(freshSession),
          ...req("mcp.remove", t3),
          ...req("mcp.remove", docs),
          ...turnOf(freshSession),
          // The old session's late retry sends nothing before these, at shutdown.
          ...req("mcp.remove", t3),
          ...req("mcp.remove", docs),
        ],
        {
          version: "2.2.6",
          beforeResponse: (path) => Effect.sync(() => void requested.push(path)),
        },
      );
      const now = yield* DateTime.now;
      const old = yield* harness.ensureThread({
        threadId,
        existingProviderThread: baseProviderThread(now),
      });
      const started = yield* old
        .startTurn("hi")
        .pipe(Effect.provideService(Clock.Clock, heldRetry), Effect.forkScoped);
      const retry = yield* Deferred.await(retrying);
      yield* TestClock.adjust("6 seconds");
      assert.equal((yield* (yield* Fiber.join(started)).awaitTerminal()).status, "completed");
      const openFresh = harness.ensureThread({
        threadId,
        existingProviderThread: baseProviderThread(now, {
          id: ProviderThreadId.make("provider-thread:fresh-context"),
          nativeThreadRef: {
            driver: OPENCODE_PROVIDER,
            nativeId: freshSession,
            strength: "strong",
          },
        }),
      });
      const fresh = yield* openFresh;
      assert.equal((yield* fresh.turn("hi")).terminal.status, "completed");
      requested.length = 0;
      yield* harness.session.unloadThread!({ providerThread: old.currentProviderThread() });
      assert.deepEqual(requested, []);
      yield* harness.session.unloadThread!({ providerThread: fresh.currentProviderThread() });
      assert.lengthOf(requested, 2);
      yield* setDocs("https://docs.example/edited");
      assert.equal((yield* (yield* openFresh).turn("hi")).terminal.status, "completed");
      yield* Deferred.succeed(resume, undefined);
      yield* Fiber.await(retry);
    }),
  );

  it.effect("registers T3 MCP where the agent moved its session", () =>
    Effect.gen(function* () {
      const mcp = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => mcp.clear(threadId));
      yield* setMcpSession(mcp);
      const server = "t3-code-c26f2f1fb6fbbcc2";
      const moved = "/work/opencode2-moved";
      const addT3 = (directory: string) => [
        ...req("mcp.add", { server, "location[directory]": directory, config: "<any>" }),
        ...listMcp(server, "connected", directory),
      ];
      const { thread } = yield* openResumed(
        [
          ...addT3(WORK),
          ...promptSeq(),
          ev("session.moved", {
            sessionID: SESSION,
            location: { directory: moved },
            projectID: "global",
          }),
          execOk(),
          ...req("mcp.remove", { server, "location[directory]": WORK }),
          ...addT3(moved),
          ...promptSeq(),
          execOk(),
          ...req("mcp.remove", { server, "location[directory]": moved }),
        ],
        { version: "2.2.6" },
      );
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
    }),
  );

  it.effect("registers T3 MCP where the session moved while the event stream was down", () =>
    Effect.gen(function* () {
      const mcp = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => mcp.clear(threadId));
      yield* setMcpSession(mcp);
      const server = "t3-code-c26f2f1fb6fbbcc2";
      const moved = "/work/opencode2-moved";
      const addT3 = (directory: string) => [
        ...req("mcp.add", { server, "location[directory]": directory, config: "<any>" }),
        ...listMcp(server, "connected", directory),
      ];
      const inventory = [
        ...req("rpc.call", "<any>", { output: null }),
        ...reqData("job.list", { kind: "shell" }, []),
      ];
      const reconnectedAgain = yield* Deferred.make<void>();
      let refreshing = false;
      const { thread } = yield* openResumed(
        [
          ...addT3(WORK),
          ...promptSeq("<any>", PROMPT_ID),
          ...reconnected({}, "succeeded", {}, [], inventory),
          // A second gap hides the move while the first directory read is in flight.
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          { type: "runtime_exit", status: "success" },
          out("event.subscribe"),
          ...inventory,
          ...reqData(
            "session.get",
            { sessionID: SESSION },
            sessionInfo({ location: { directory: moved } }),
          ),
          ...addT3(moved),
          ...promptSeq(),
          execOk(),
          ...req("mcp.remove", { server, "location[directory]": moved }),
        ],
        {
          version: "2.2.6",
          processExit: Effect.never,
          beforeResponse: (path) => {
            if (!refreshing) return Effect.void;
            if (path.endsWith("/job"))
              return Deferred.succeed(reconnectedAgain, undefined).pipe(Effect.asVoid);
            return path.endsWith(SESSION) ? Deferred.await(reconnectedAgain) : Effect.void;
          },
        },
      );
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      // The reopened stream lasts, so its loss is a new one and reconnects at once.
      yield* TestClock.adjust("2 seconds");
      refreshing = true;
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
    }),
  );

  it.effect("keeps a thread's own MCP servers and skill switches in step with settings", () =>
    Effect.gen(function* () {
      const mcp = yield* McpProviderSessions.McpProviderSessions;
      yield* Effect.addFinalizer(() => mcp.clear(threadId));
      const uMcp = (s: string) => `t3u-c26f2f1f-${s}`;
      const setTools = (servers: ReadonlyArray<string>, disabledSkills: ReadonlyArray<string>) =>
        setMcpSession(mcp, {
          servers: servers.map((name) => ({
            name,
            transport: { type: "http" as const, url: `https://${name}.example/mcp`, headers: [] },
          })),
          disabledSkills,
          fingerprint: [...servers, ...disabledSkills].join(","),
        });
      const rulesOut = (
        servers: ReadonlyArray<string>,
        disabled: ReadonlyArray<string>,
        stale: ReadonlyArray<string> = [],
      ) =>
        req("session.update", {
          sessionID: SESSION,
          permissions: [
            ...externalT3Rules,
            ...[
              ...servers.map((s) => rule(`${uMcp(s)}_*`, "*", "allow")),
              ...stale.map((s) => rule(`${uMcp(s)}_*`, "*", "deny")),
            ].toSorted((x, y) => x.action.length - y.action.length),
            ...disabled.map((s) => rule("skill", s, "deny")),
          ],
        });
      const addMcp = (s: string, res?: unknown) =>
        req(
          "mcp.add",
          {
            server: uMcp(s),
            "location[directory]": WORK,
            config: { type: "remote", url: `https://${s}.example/mcp`, disabled: true },
          },
          res,
        );
      const rmMcp = (s: string, res: unknown = null) =>
        req("mcp.remove", { server: uMcp(s), "location[directory]": WORK }, res);
      yield* setTools(["docs", "docs_wiki"], ["grill-me"]);
      const harness = yield* openHarness(
        [
          ...opening,
          ...reqData(
            "session.get",
            { sessionID: SESSION },
            sessionInfo({ permissions: externalT3Rules }),
          ),
          ...openRequests(),
          ...rulesOut(["docs", "docs_wiki"], ["grill-me"]),
          ...addMcp("docs"),
          ...addMcp("docs_wiki"),
          ...listMcp(uMcp("docs"), "disabled"),
          // Still up from before T3 restarted. Connecting it would restart it.
          ...listMcp(uMcp("docs_wiki"), "connected"),
          ...req("mcp.connect", { server: uMcp("docs"), "location[directory]": WORK }),
          ...req("session.instructions.entry.put", {
            sessionID: SESSION,
            key: "t3-code",
            value: "<any>",
          }),
          ...promptSeq(),
          execOk(),
          ...rulesOut(["docs"], ["grill-me"], ["docs_wiki"]),
          ...rmMcp("docs_wiki", { status: 500, body: { message: "busy" } }),
          ...addMcp("docs"),
          ...listMcp(uMcp("docs"), "failed"),
          ...req("mcp.connect", { server: uMcp("docs"), "location[directory]": WORK }),
          ...promptSeq("<any>", PROMPT_ID),
          ...reconnected({}, "succeeded"),
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...rmMcp("docs_wiki"),
          // One lost answer to an add and one to a list do not leave the server disabled.
          ...addMcp("docs", { status: 500, body: { message: "busy" } }),
          ...addMcp("docs"),
          ...req("mcp.list", "<any>", { status: 500, body: { message: "busy" } }),
          ...addMcp("docs"),
          ...listMcp(uMcp("docs"), "disabled"),
          ...req("mcp.connect", { server: uMcp("docs"), "location[directory]": WORK }),
          ...promptSeq(),
          execOk(),
          ...rmMcp("docs", { status: 500, body: { message: "busy" } }),
          ...rmMcp("docs"),
        ],
        { external: true },
      );
      const thread = yield* harness.ensureThread({
        existingProviderThread: baseProviderThread(yield* DateTime.now),
      });
      for (const servers of [["docs", "docs_wiki"], ["docs"], ["docs"]]) {
        yield* setTools(servers, ["grill-me"]);
        const started = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
        yield* TestClock.adjust("250 millis");
        assert.equal((yield* (yield* Fiber.join(started)).awaitTerminal()).status, "completed");
      }
      yield* harness.session.unloadThread!({ providerThread: thread.currentProviderThread() });
    }),
  );

  it.effect(
    "starts each user MCP server on its own, so one that hangs holds up no other and only one turn",
    () =>
      Effect.gen(function* () {
        const mcp = yield* McpProviderSessions.McpProviderSessions;
        yield* Effect.addFinalizer(() => mcp.clear(threadId));
        const uMcp = (s: string) => `t3u-c26f2f1f-${s}`;
        const servers = ["alpha", "beta", "gamma"];
        yield* setMcpSession(mcp, {
          servers: servers.map((name) => ({
            name,
            transport: { type: "http" as const, url: `https://${name}.example/mcp`, headers: [] },
          })),
          disabledSkills: [],
          fingerprint: servers.join(","),
        });
        const target = (s: string) => ({ server: uMcp(s), "location[directory]": WORK });
        const add = (s: string) =>
          req("mcp.add", {
            ...target(s),
            config: { type: "remote", url: `https://${s}.example/mcp`, disabled: true },
          });
        const addAlpha = yield* Deferred.make<void>();
        const othersRemoved = yield* Deferred.make<void>();
        let unloading = false;
        const harness = yield* openHarness(
          [
            ...opening,
            ...reqData(
              "session.get",
              { sessionID: SESSION },
              sessionInfo({ permissions: externalT3Rules }),
            ),
            ...openRequests(),
            ...req("session.update", {
              sessionID: SESSION,
              permissions: [
                ...externalT3Rules,
                ...servers
                  .map((s) => rule(`${uMcp(s)}_*`, "*", "allow"))
                  .toSorted((x, y) => x.action.length - y.action.length),
              ],
            }),
            // OpenCode is slow to add alpha, and beta hangs.
            ...servers.flatMap((s) => add(s)),
            ...listMcp(uMcp("beta"), "disabled"),
            ...listMcp(uMcp("gamma"), "disabled"),
            ...req("mcp.connect", target("beta"), "<hang>"),
            ...req("mcp.connect", target("gamma")),
            ...req("session.instructions.entry.put", {
              sessionID: SESSION,
              key: "t3-code",
              value: "<any>",
            }),
            ...promptSeq(),
            execOk(),
            // Alpha and beta are still starting.
            ...add("gamma"),
            ...listMcp(uMcp("gamma"), "connected"),
            ...promptSeq(),
            execOk(),
            // OpenCode answers 404 to a removal that overtakes the add and then registers alpha,
            // so alpha's removal waits for its add.
            ...["beta", "gamma", "alpha"].flatMap((s) => req("mcp.remove", target(s))),
          ],
          {
            external: true,
            beforeResponse: (path) =>
              path.endsWith("/t3u-c26f2f1f-alpha")
                ? Deferred.await(addAlpha)
                : unloading && path.endsWith("/t3u-c26f2f1f-gamma")
                  ? Deferred.succeed(othersRemoved, undefined)
                  : Effect.void,
          },
        );
        const thread = yield* harness.ensureThread({
          existingProviderThread: baseProviderThread(yield* DateTime.now),
        });
        for (const wait of ["6 seconds", "0 millis"] as const) {
          const started = yield* thread.startTurn("hi").pipe(Effect.forkScoped);
          yield* TestClock.adjust(wait);
          assert.equal((yield* (yield* Fiber.join(started)).awaitTerminal()).status, "completed");
        }
        unloading = true;
        const unloaded = yield* harness.session.unloadThread!({
          providerThread: thread.currentProviderThread(),
        }).pipe(Effect.forkScoped({ startImmediately: true }));
        yield* Deferred.await(othersRemoved);
        yield* Deferred.succeed(addAlpha, undefined);
        yield* Fiber.join(unloaded);
      }),
  );

  it.effect.each([false, true])(
    "formats turn and steer attachment paths and local file URLs (external=%s)",
    (external) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3 oc2 #images-" });
        const [screenshot, chart, missing, unsupported] = [
          imgAttach("12345678", "screen shot.png"),
          imgAttach("abcdefab", "chart.webp", "image/webp"),
          imgAttach("23456789", "missing.png"),
          imgAttach("34567890", "diagram.svg", "image/svg+xml"),
        ];
        const doc = ChatFileAttachment.make({
          type: "file",
          id: ChatAttachmentId.make(
            "thread-opencode2-adapter-45678901-1234-1234-1234-123456789abc",
          ),
          name: "requirements.pdf",
          mimeType: "application/pdf",
          sizeBytes: 4,
        });
        for (const a of [screenshot, chart, unsupported, doc])
          yield* fs.writeFileString(
            resolveAttachmentPath({ attachmentsDir, attachment: a })!,
            "data",
          );
        const prompts: Array<unknown> = [];
        const steerId = "msg_recorded_steer_image";
        const { thread, session } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...steerSeq(steerId, "And this one?", {
              sessionID: SESSION,
              id: steerId,
              delivery: "steer",
            }),
            delivered(steerId),
            execOk(),
          ],
          { attachmentsDir, external, onPrompt: (i) => prompts.push(i) },
        );
        const turn = yield* thread.startTurn("What is in this image?", {
          attachments: [screenshot, missing, unsupported, doc],
        });
        yield* session.steerTurn({
          threadId,
          runId: turn.runId,
          providerThread: thread.currentProviderThread(),
          providerTurnId: (yield* turn.awaitStarted()).id,
          message: AdapterHarness.turnMessage("And this one?", {
            messageId: STEER_MSG_ID,
            attachments: [chart, missing, unsupported, doc],
          }),
        });
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        assert.equal(prompts.length, 2);
        for (const [i, attachment] of [screenshot, chart].entries()) {
          const path = resolveAttachmentPath({ attachmentsDir, attachment })!;
          assert.deepInclude(prompts[i], {
            text: [
              i === 0 ? "What is in this image?" : "And this one?",
              `[Attached image "${attachment.name}" is saved at: ${path}]`,
              `[Attached image "missing.png" is saved at: ${attachmentsDir}/${missing.id}.png]`,
              `[Attached image "diagram.svg" is saved at: ${attachmentsDir}/${unsupported.id}.svg]`,
              `[Attached file "requirements.pdf" is saved at: ${attachmentsDir}/${doc.id}.pdf]`,
            ].join("\n\n"),
          });
          if (external) assert.notProperty(prompts[i], "files");
          else
            assert.deepInclude(prompts[i], {
              files: [{ uri: NodeURL.pathToFileURL(path).href, name: attachment.name }],
            });
        }
      }),
  );

  it.effect("runs a turn without an attached image OpenCode cannot decode", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-oc2-damaged-image-" });
      const good = imgAttach("12345678", "good.png");
      const damaged = imgAttach("abcdefab", "damaged.png");
      const paste = imgAttach("23456789", "image.png");
      const damagedPaste = imgAttach("34567890", "image.png");
      for (const attachment of [good, damaged, paste, damagedPaste])
        yield* fs.writeFileString(resolveAttachmentPath({ attachmentsDir, attachment })!, "data");
      const prompts: Array<unknown> = [];
      const { thread, session } = yield* openResumed(
        [
          ...undecodable("damaged.png"),
          ...promptSeq(),
          execStart(),
          ...undecodable("image.png"),
          ...undecodable(resolveAttachmentPath({ attachmentsDir, attachment: damagedPaste })!),
          ...steerSeq(STEER_ID, "And these?"),
          delivered(STEER_ID),
          execOk(),
        ],
        { attachmentsDir, onPrompt: (input) => prompts.push(input) },
      );
      const turn = yield* thread.startTurn("What is in these images?", {
        attachments: [good, damaged],
      });
      yield* session.steerTurn({
        threadId,
        runId: turn.runId,
        providerThread: thread.currentProviderThread(),
        providerTurnId: (yield* turn.awaitStarted()).id,
        message: AdapterHarness.turnMessage("And these?", {
          messageId: STEER_MSG_ID,
          attachments: [paste, damagedPaste],
        }),
      });
      assert.equal((yield* turn.awaitTerminal()).status, "completed");
      const pathOf = (attachment: typeof good) =>
        resolveAttachmentPath({ attachmentsDir, attachment })!;
      const leftOut = (attachment: typeof good) =>
        `[The image saved at ${pathOf(attachment)} was left out of this message because it could not be decoded.]`;
      assert.equal(prompts.length, 5);
      assert.include((prompts[1] as { text: string }).text, leftOut(damaged));
      assert.include((prompts[4] as { text: string }).text, leftOut(damagedPaste));
      // The refusal does not say which image.png is damaged, so the good one must survive it.
      assert.deepInclude(prompts[4], {
        files: [{ uri: NodeURL.pathToFileURL(pathOf(paste)).href, name: pathOf(paste) }],
      });
      assert.deepInclude(prompts[1], {
        files: [
          {
            uri: NodeURL.pathToFileURL(resolveAttachmentPath({ attachmentsDir, attachment: good })!)
              .href,
            name: "good.png",
          },
        ],
      });
    }),
  );

  it.effect.each([false, true])(
    "does not send a refused prompt again once Stop is pressed (Stop answered first=%s)",
    (stopAnsweredFirst) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const attachmentsDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-oc2-refused-stop-",
        });
        const damaged = imgAttach("abcdefab", "damaged.png");
        yield* fs.writeFileString(
          resolveAttachmentPath({ attachmentsDir, attachment: damaged })!,
          "data",
        );
        const refused = yield* Deferred.make<void>();
        const stopping = yield* Deferred.make<void>();
        const ended = yield* Deferred.make<void>();
        const { harness, thread, session } = yield* openResumed(
          [...undecodable("damaged.png"), ...interruptSeq(SESSION, false)],
          {
            attachmentsDir,
            beforeResponse: (path) =>
              path.endsWith("/prompt")
                ? Deferred.succeed(refused, undefined).pipe(
                    Effect.andThen(Deferred.await(stopping)),
                  )
                : path.endsWith("/interrupt") && !stopAnsweredFirst
                  ? Deferred.succeed(stopping, undefined).pipe(
                      Effect.andThen(Deferred.await(ended)),
                    )
                  : Effect.void,
          },
        );
        const starting = yield* thread
          .startTurn("What is this?", { attachments: [damaged] })
          .pipe(Effect.forkScoped);
        const { providerTurn } = yield* harness.awaitEventOf("provider_turn.updated");
        yield* Deferred.await(refused);
        const stop = yield* session
          .interruptTurn({
            providerThread: thread.currentProviderThread(),
            providerTurnId: providerTurn.id,
          })
          .pipe(Effect.exit, Effect.forkScoped);
        if (stopAnsweredFirst) {
          assert.isTrue(Exit.isFailure(yield* Fiber.join(stop)));
          yield* Deferred.succeed(stopping, undefined);
        }
        const turn = yield* Fiber.join(starting);
        assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
        yield* Deferred.succeed(ended, undefined);
        assert.equal(Exit.isFailure(yield* Fiber.join(stop)), stopAnsweredFirst);
      }),
  );

  it.effect.each([
    [false, "image", false],
    [true, "text", false],
    [true, "image", true],
  ] as const)(
    "rejects a steer stopped during attachment resolution (heldEnd=%s, lookup=%s, cancel=%s)",
    ([heldEnd, lookup, cancel]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const attachmentsDir = yield* fs.makeTempDirectoryScoped({
          prefix: "t3-oc2-stopped-image-",
        });
        const image = imgAttach("12345678", "screen.png");
        const path = resolveAttachmentPath({ attachmentsDir, attachment: image })!;
        yield* fs.writeFileString(path, "data");
        const [resolving, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
        const gate = makeProviderReplayGate(["execution-end", "interrupt-reply"]);
        const prompts: Array<unknown> = [];
        const hold = Deferred.succeed(resolving, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
        );
        const { harness, thread, session } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            ...(heldEnd
              ? [
                  ev("session.execution.succeeded", { sessionID: SESSION }, "execution-end"),
                  textEnded("msg_finished_before_stop", "Finished before Stop."),
                ]
              : []),
            ...(cancel
              ? []
              : [
                  out("session.interrupt", { sessionID: SESSION }),
                  ...(heldEnd
                    ? [ev("session.usage.updated", { sessionID: SESSION }, "interrupt-reply")]
                    : []),
                  reply("session.interrupt", { interrupted: !heldEnd }),
                  ...(heldEnd ? [] : [execInt()]),
                ]),
            ...promptSeq(),
            execStart(),
            execOk(),
          ],
          {
            attachmentsDir,
            replayGate: gate,
            onPrompt: (i) => prompts.push(i),
            ...(lookup === "text"
              ? { resolveExtractedTextPath: () => hold.pipe(Effect.as(undefined)) }
              : {}),
            fileSystem: {
              ...fs,
              exists: (f) =>
                lookup === "image" && f === path
                  ? hold.pipe(Effect.andThen(fs.exists(f)))
                  : fs.exists(f),
            },
          },
        );
        const turn = yield* thread.startTurn("hi");
        const started = yield* turn.awaitStarted();
        const steer = yield* session
          .steerTurn({
            threadId,
            runId: turn.runId,
            providerThread: thread.currentProviderThread(),
            providerTurnId: started.id,
            message: AdapterHarness.turnMessage("Do not send", {
              messageId: STEER_MSG_ID,
              attachments: [image],
            }),
          })
          .pipe(Effect.exit, Effect.forkScoped);
        yield* Deferred.await(resolving);
        if (heldEnd) {
          gate.release("execution-end");
          yield* harness.awaitEventOf(
            "turn_item.updated",
            (e) =>
              e.turnItem.type === "assistant_message" &&
              e.turnItem.text === "Finished before Stop.",
          );
        }
        if (cancel) yield* Fiber.interrupt(steer);
        const interrupt = cancel
          ? undefined
          : yield* turn.interrupt({ providerTurnId: started.id }).pipe(Effect.forkScoped);
        if (!cancel && heldEnd)
          assert.isTrue(yield* Effect.promise(() => gate.waitForReached("interrupt-reply")));
        else if (!cancel) yield* turn.awaitTerminal();
        yield* Deferred.succeed(release, undefined);
        assert.lengthOf(prompts, 1);
        if (cancel) assert.isTrue(Exit.isFailure(yield* Fiber.await(steer)));
        else {
          const res = yield* Fiber.join(steer);
          assert.isTrue(Exit.isFailure(res));
          if (Exit.isFailure(res))
            assert.deepInclude(Cause.squash(res.cause), { _tag: "ProviderAdapterProtocolError" });
        }
        yield* turn.awaitTerminal();
        gate.release("interrupt-reply");
        if (interrupt) yield* Fiber.join(interrupt);
        yield* thread.turn("hi");
        assert.lengthOf(prompts, 2);
        assert.deepEqual(
          harness.terminals().map((t) => t.status),
          [cancel ? "completed" : "interrupted", "completed"],
        );
      }),
  );

  it.effect("does not prompt after Stop when a steer waits on the adapter lock", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const attachmentsDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-oc2-stop-lock-" });
      const image = imgAttach("12345678", "screen.png");
      const path = resolveAttachmentPath({ attachmentsDir, attachment: image })!;
      yield* fs.writeFileString(path, "data");
      const [resolving, release] = [yield* Deferred.make<void>(), yield* Deferred.make<void>()];
      const gate = makeProviderReplayGate(["removing"]);
      const prompts: Array<unknown> = [];
      const shellID = "sh_background";
      const { harness, thread, session } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          ...toolOk(
            "call-shell",
            "shell",
            { command: "sleep 600", background: true },
            [{ type: "text", text: "Launched" }],
            { shellID },
          ),
          ...shellOut("", 0),
          // The shell stays where it started when its session moves.
          ev("session.moved", {
            sessionID: SESSION,
            location: { directory: "/work/opencode2-moved" },
            projectID: "global",
          }),
          ...shellOut("", 0),
          out("shell.remove", { id: shellID, "location[directory]": WORK }),
          ev("session.usage.updated", { sessionID: SESSION }, "removing"),
          out("session.interrupt", { sessionID: SESSION }),
          reply("shell.remove", null),
          reply("session.interrupt", { interrupted: true }),
          execInt(),
        ],
        {
          attachmentsDir,
          replayGate: gate,
          onPrompt: (i) => prompts.push(i),
          // The last wait before the steer takes the adapter lock.
          resolveExtractedTextPath: () =>
            Deferred.succeed(resolving, undefined).pipe(
              Effect.andThen(Deferred.await(release)),
              Effect.as(undefined),
            ),
        },
      );
      const turn = yield* thread.startTurn("hi");
      const started = yield* turn.awaitStarted();
      yield* harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "command_execution",
      );
      const steer = yield* session
        .steerTurn({
          threadId,
          runId: turn.runId,
          providerThread: thread.currentProviderThread(),
          providerTurnId: started.id,
          message: AdapterHarness.turnMessage("Do not send", {
            messageId: STEER_MSG_ID,
            attachments: [image],
          }),
        })
        .pipe(Effect.exit, Effect.forkScoped);
      yield* Deferred.await(resolving);
      const stopping = yield* session.stopTask!({
        providerThread: thread.currentProviderThread(),
        taskId: shellID,
      }).pipe(Effect.forkScoped);
      // The shell stop holds the adapter lock; the steer finishes preparing and queues behind it.
      assert.isTrue(yield* Effect.promise(() => gate.waitForReached("removing")));
      yield* Deferred.succeed(release, undefined);
      for (let i = 0; i < 10; i++) yield* Effect.yieldNow;
      gate.release("removing");
      // Stop interrupts without the lock, before the steer gets it.
      yield* turn.interrupt({ providerTurnId: started.id });
      yield* Fiber.join(stopping);
      const res = yield* Fiber.join(steer);
      assert.isTrue(Exit.isFailure(res));
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
      assert.lengthOf(prompts, 1);
    }),
  );

  it.effect("reads snapshot history and reports cache writes as cache creation", () =>
    Effect.gen(function* () {
      const history = {
        data: [
          userMsg("msg_user_1", "Is 391 prime?"),
          {
            id: "msg_asst_1",
            time: { created: 2, streamed: 3, completed: 4 },
            type: "assistant",
            agent: "build",
            model: { id: "space-bunny-free", providerID: "opencode", variant: "high" },
            content: [
              { type: "reasoning", text: "Check." },
              { type: "text", text: "391 is 17 × 23." },
            ],
            finish: "stop",
            cost: 0,
            tokens: { input: 8701, output: 113, reasoning: 147, cache: { read: 489, write: 0 } },
          },
          idleMsg("msg_idle_1", "succeeded", 5),
        ],
        cursor: {},
      };
      const { harness, thread } = yield* openResumed([
        ...req("message.list", { sessionID: SESSION, order: "asc", limit: "100" }, history),
        ...promptSeq(),
        stepStarted(),
        stepEnded({ input: 1200, output: 40, reasoning: 0, cache: { read: 300, write: 2500 } }),
        stepStarted(),
        stepEnded({ input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }),
        execOk(),
      ]);
      const snap = yield* thread.readSnapshot();
      assert.deepEqual(
        snap.messages.map((m) => [m.role, m.text]),
        [
          ["user", "Is 391 prime?"],
          ["assistant", "391 is 17 × 23."],
        ],
      );
      assert.equal(snap.providerThread.nativeConversationHeadRef?.nativeId, "msg_user_1");
      yield* thread.turn("hi");
      const ended = harness.providerTurns().findLast((t) => t.completedAt !== null);
      assert.deepInclude(ended?.turnTokenUsage, {
        usageStatus: "complete",
        inputTokens: 4000,
        cachedInputTokens: 300,
        cacheCreationTokens: 2500,
        outputTokens: 40,
      });
      assert.equal(ended?.tokenUsage?.usedTokens, 4040);
    }),
  );

  it.effect("records the last executed model, also when its step started during a reconnect", () =>
    Effect.gen(function* () {
      const routed = { providerID: "openrouter", id: "meta/muse-ember-1.1", variant: "max" };
      const step = (assistantMessageID: string, model: typeof defaultModel) =>
        ev("session.step.started", {
          sessionID: SESSION,
          assistantMessageID,
          agent: "build",
          model,
          started: 1,
        });
      const executedModel = Effect.fn(function* (entries: ReadonlyArray<ProviderReplayEntry>) {
        const { harness, thread } = yield* openResumed(entries);
        yield* thread.turn("hi");
        return harness.providerTurns().findLast((turn) => turn.completedAt !== null)?.model;
      });
      assert.equal(
        yield* executedModel([
          ...promptSeq(),
          step("msg_a1", defaultModel),
          step("msg_a2", routed),
          execOk(),
        ]),
        "openrouter/meta/muse-ember-1.1",
      );
      assert.equal(
        yield* executedModel([
          ...promptSeq("<any>", PROMPT_ID),
          step("msg_a1", defaultModel),
          ...reconnected({}, "succeeded", { model: routed }),
        ]),
        "openrouter/meta/muse-ember-1.1",
      );
    }),
  );

  // regression: #69424
  it.effect.each(["model.updated", "stop", "turn-settlement"] as const)(
    "holds a prompt only while its model may still be discovered: %s",
    (trigger) =>
      Effect.gen(function* () {
        const partial = dirResp([
          { ...modelCatalog.data[0]!, id: "other-model", modelID: "other-model" },
        ]);
        const step = stepEnded({
          input: 1200,
          output: 40,
          reasoning: 0,
          cache: { read: 300, write: 0 },
        });
        const mu = (dir: string): ProviderReplayEntry => ({
          type: "emit_inbound",
          frame: {
            type: "sdk.event",
            event: {
              id: `evt_mu_${dir.replaceAll(/[^a-z0-9]/gi, "")}`,
              created: 1,
              type: "model.updated",
              location: { directory: dir },
              data: {},
            },
          },
          ...(dir === WORK ? { label: "discovered" } : {}),
        });
        const gate = makeProviderReplayGate(["discovered"]);
        const listed = yield* Queue.unbounded<void>();
        const entries = [
          out("event.subscribe"),
          ...req("model.list", "<any>", trigger === "turn-settlement" ? dirResp([]) : partial),
          ...(trigger === "turn-settlement"
            ? req("model.list", { "location[directory]": WORK }, partial)
            : []),
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...openRequests(),
          ...activeSeq(),
          ...(trigger === "turn-settlement"
            ? [...instructionsPut(SESSION), ...promptSeq(), step, ...dirModels(WORK), execOk()]
            : req("model.list", { "location[directory]": WORK }, partial)),
          ...(trigger === "model.updated"
            ? [
                mu(WORK),
                ...dirModels(WORK),
                mu("/work/unrelated"),
                ...instructionsPut(SESSION),
                ...promptSeq(),
                step,
                execOk(),
              ]
            : []),
        ];
        const harness = yield* openHarness(entries, {
          replayGate: gate,
          beforeResponse: (path) =>
            path === "/api/model" ? Queue.offer(listed, undefined) : Effect.void,
        });
        const thread = yield* harness.ensureThread({
          existingProviderThread: baseProviderThread(yield* DateTime.now),
        });
        yield* Queue.takeN(listed, trigger === "turn-settlement" ? 2 : 1);
        if (trigger === "turn-settlement") yield* TestClock.adjust("20 seconds");
        const turn = yield* thread.turn("hi").pipe(Effect.forkScoped);
        if (trigger !== "turn-settlement") {
          yield* TestClock.adjust("1 second");
          yield* Queue.take(listed);
          // The orchestrator cancels a start on Stop only while no provider turn is announced.
          assert.lengthOf(harness.providerTurns(), 0);
          if (trigger === "stop") return yield* Fiber.interrupt(turn);
          gate.release("discovered");
        }
        yield* Fiber.join(turn);
        assert.equal(
          harness.providerTurns().findLast((t) => t.completedAt !== null)?.tokenUsage?.maxTokens,
          160_000,
        );
        assert.equal(harness.session.getModelContextWindow?.(bigPickle, WORK), 160_000);
      }),
  );

  it.effect("publishes a text block only once it holds more than whitespace", () =>
    Effect.gen(function* () {
      const text = (type: string, msg: string, extra: Record<string, unknown> = {}) =>
        ev(`session.text.${type}`, {
          sessionID: SESSION,
          assistantMessageID: msg,
          ordinal: 0,
          ...extra,
        });
      const { harness, thread } = yield* openResumed([
        ...promptSeq(),
        execStart(),
        // Some models send a "\n\n" text block between reasoning and each tool call.
        text("started", "msg_assistant_blank"),
        text("delta", "msg_assistant_blank", { delta: "\n\n" }),
        textEnded("msg_assistant_blank", "\n\n"),
        // Left open, so turn settlement would publish it if unguarded.
        text("started", "msg_assistant_open"),
        text("delta", "msg_assistant_open", { delta: "\n" }),
        text("started", ASSISTANT),
        text("delta", ASSISTANT, { delta: "\n\n" }),
        text("delta", ASSISTANT, { delta: "Hello" }),
        textEnded(ASSISTANT, "\n\nHello"),
        // A block that is already published still completes if its final update turns blank.
        text("started", "msg_assistant_shown"),
        text("delta", "msg_assistant_shown", { delta: "Draft" }),
        textEnded("msg_assistant_shown", " "),
        // A whitespace block after a real answer must not clobber closingText before a report.
        textEnded("msg_assistant_closing", "Real answer"),
        textEnded("msg_assistant_trailing_blank", "\n\n"),
        ev("session.inbox.enqueued", {
          inboxID: "msg_shell_report",
          sessionID: SESSION,
          item: {
            type: "synthetic",
            payload: {
              text: '<shell id="sh_dev" state="completed">done</shell>',
              description: "Dev server",
              metadata: { source: "shell", shellID: "sh_dev", state: "completed" },
            },
            delivery: "steer",
          },
        }),
        delivered("msg_shell_report"),
        execOk(),
      ]);
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      const items = harness
        .eventsOf("turn_item.updated")
        .flatMap(({ turnItem: i }) =>
          i.type === "assistant_message" ? [[i.nativeItemRef?.nativeId, i.text, i.status]] : [],
        );
      assert.deepEqual(items, [
        [`${ASSISTANT}:text:0`, "\n\nHello", "running"],
        [`${ASSISTANT}:text:0`, "\n\nHello", "completed"],
        ["msg_assistant_shown:text:0", "Draft", "running"],
        ["msg_assistant_shown:text:0", " ", "completed"],
        ["msg_assistant_closing:text:0", "Real answer", "completed"],
        ["msg_assistant_closing:text:0", "Real answer", "completed"],
      ]);
      const closing = harness
        .turnItems()
        .find((i) => i.type === "assistant_message" && i.text === "Real answer");
      assert.equal(closing?.type === "assistant_message" ? closing.phase : null, "final_answer");
      const messages = harness
        .eventsOf("message.updated")
        .flatMap((e) => (e.message.role === "assistant" ? [e.message.text] : []));
      assert.notInclude(messages, "\n\n");
      assert.notInclude(messages, "\n");
    }),
  );

  it.effect("matches a whitespace-only subagent report after an earlier lost report", () =>
    Effect.gen(function* () {
      const childTool = (id: string) =>
        toolOk(id, "shell", { command: "echo hi" }, [], {}, false, CHILD);
      const { harness, thread } = yield* openResumed([
        ...launchedAndRunning,
        ...childTool("prompt"),
        ...childTool("root"),
        textEnded("msg_child_1", "FIRST_OK", CHILD),
        execOk(CHILD),
        ...callAgain(),
        execStart(CHILD),
        ...childTool("prompt"),
        textEnded("msg_child_draft", "Earlier text", CHILD),
        textEnded("msg_child_2", "\n\n", CHILD),
        subagentReport("msg_nested", "Done", { sid: CHILD, child: DEEP }),
        ev("session.inbox.delivered", { sessionID: CHILD, inboxID: "msg_nested" }),
        execOk(CHILD),
        execOk(),
        subagentReport("msg_report_2", "\n\n"),
      ]);
      yield* thread.startTurn("hi");
      const first = yield* harness.awaitEventOf(
        "subagent.updated",
        (e) => e.subagent.title === "Sleep" && e.subagent.status === "completed",
      );
      assert.equal(first.subagent.result, "FIRST_OK");
      const second = yield* harness.awaitEventOf(
        "subagent.updated",
        (e) => e.subagent.title === "Again" && e.subagent.status === "completed",
      );
      assert.equal(second.subagent.result, "\n\n");
      const childItems = harness
        .turnItems()
        .filter((i) => i.threadId === second.subagent.childThreadId);
      assert.lengthOf(
        childItems.filter((i) => i.type === "user_message"),
        2,
      );
      assert.lengthOf(
        childItems.filter((i) => i.type === "command_execution"),
        3,
      );
      assert.isFalse(
        harness.eventsOf("node.updated").some(({ node }) => node.parentNodeId === node.id),
      );
    }),
  );

  it.effect.each(["recovers", "fails"] as const)(
    "tracks provider retries when the turn %s",
    (outcome) =>
      Effect.gen(function* () {
        const rl = { type: "provider.rate-limit", message: "Rate limit exceeded.", status: 429 };
        const retrying: OrchestrationV2ProviderFailure = {
          class: "usage_limit",
          message: rl.message,
          code: rl.type,
          retryable: true,
        };
        const gate = makeProviderReplayGate(["second retry"]);
        const { harness, thread } = yield* openResumed(
          outcome === "recovers"
            ? [
                ...promptSeq(),
                execStart(),
                retryEv(2, 2_000, rl),
                ev("session.text.started", {
                  sessionID: SESSION,
                  assistantMessageID: ASSISTANT,
                  ordinal: 0,
                }),
                textEnded(ASSISTANT, "DONE"),
                execOk(),
              ]
            : [
                ...promptSeq(),
                execStart(),
                stepStarted(),
                retryEv(2, 2_000, rl),
                stepStarted(ASSISTANT, "second retry"),
                retryEv(3, 4_000, rl),
                stepStarted(),
                ev("session.step.failed", {
                  sessionID: SESSION,
                  assistantMessageID: ASSISTANT,
                  error: rl,
                }),
                execFail(rl),
              ],
          { replayGate: gate },
        );
        const turn = yield* thread.startTurn("hi");
        if (outcome === "fails") {
          yield* harness.awaitEventOf("turn_item.updated", (e) => e.turnItem.type === "error");
          yield* TestClock.adjust("5 seconds");
          gate.releaseAll();
        }
        const term = yield* turn.awaitTerminal();
        const rows = errorItems(harness);
        const summary = rows.map((r) => [
          r.id,
          r.status,
          r.title,
          r.failure?.retryable,
          r.retry?.attempt,
          r.retry?.retryDelayMs,
        ]);
        if (outcome === "recovers") {
          assert.deepEqual(turnItemTags(harness), [
            "error:running",
            "error:completed",
            "assistant_message:completed",
          ]);
          assert.deepEqual(summary, [
            [rows[0]!.id, "running", "Provider retry", true, 1, 2_000],
            [rows[0]!.id, "completed", "Provider recovered", true, 1, 2_000],
          ]);
          assert.deepInclude(term, { status: "completed", failure: null });
          return;
        }
        const lastRetry = { attempt: 2, maxAttempts: null, retryDelayMs: 4_000 };
        assert.deepEqual(summary, [
          [rows[0]!.id, "running", "Provider retry", true, 1, 2_000],
          [rows[0]!.id, "running", "Provider retry", true, 2, 4_000],
          [rows[0]!.id, "failed", "Usage limit reached", null, 2, 4_000],
        ]);
        const { startedAt, ordinal } = rows[0]!;
        assert.ok(startedAt);
        assert.isTrue(rows.every((r) => r.startedAt === startedAt && r.ordinal === ordinal));
        assert.isAtLeast(
          DateTime.toEpochMillis(rows[2]!.updatedAt) - DateTime.toEpochMillis(startedAt),
          5_000,
        );
        assert.deepInclude(term, {
          status: "failed",
          failure: { ...retrying, retryable: null },
          failureItemOrdinal: ordinal,
          retry: lastRetry,
          retryStartedAt: startedAt,
        });
      }),
  );

  // regression: #65650
  it.effect("fails a turn whose provider retries outlast the retry budget", () =>
    Effect.gen(function* () {
      const error = {
        type: "provider.transport",
        message: "Can't reach llm-proxy.invalid. Check the network connection.",
      };
      const retryDelayMs = 30_000;
      const attempts = Array.from(
        { length: PROVIDER_RETRY_BUDGET_MS / retryDelayMs },
        (_, index) => index + 1,
      );
      const gate = makeProviderReplayGate(attempts.map((attempt) => `retry ${attempt}`));
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          ...attempts.flatMap((attempt) => [
            stepStarted(ASSISTANT, `retry ${attempt}`),
            retryEv(attempt + 1, retryDelayMs, error),
          ]),
          ...interruptSeq(),
          execInt(),
        ],
        { replayGate: gate },
      );
      const turn = yield* thread.startTurn("hi");
      for (const attempt of attempts) {
        gate.release(`retry ${attempt}`);
        yield* harness.awaitEventOf(
          "turn_item.updated",
          ({ turnItem }) => turnItem.type === "error" && turnItem.retry?.attempt === attempt,
        );
        assert.lengthOf(harness.terminals(), 0);
        yield* TestClock.adjust(retryDelayMs);
      }
      const terminal = yield* turn
        .awaitTerminal()
        .pipe(Effect.timeoutOption("5 seconds"), TestClock.withLive);
      assert.isTrue(Option.isSome(terminal), "the turn is still retrying after the retry budget");
      assert.deepInclude(Option.getOrThrow(terminal), { status: "failed" });
    }),
  );

  // regression: #67454
  it.effect("does not count host sleep toward the retry budget", () =>
    Effect.gen(function* () {
      const testClock = yield* TestClock.testClockWith(Effect.succeed);
      const awake = yield* Latch.make(true);
      const hostClock: TestClock.TestClock = {
        ...testClock,
        sleep: (d) => testClock.sleep(d).pipe(Effect.andThen(awake.await)),
      };
      yield* Effect.gen(function* () {
        const tickMs = 30_000;
        const asleep = Array.from(
          { length: PROVIDER_RETRY_BUDGET_MS / tickMs + 4 },
          (_, index) => `asleep ${index}`,
        );
        const gate = makeProviderReplayGate([...asleep, "next attempt"]);
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            retryEv(2, 5_000, { type: "provider.transport", message: "Can't reach the provider." }),
            ...asleep.map((label) => ev("server.heartbeat", {}, label)),
            ev(
              "session.text.ended",
              { sessionID: SESSION, assistantMessageID: ASSISTANT, ordinal: 0, text: "DONE" },
              "next attempt",
            ),
            execOk(),
          ],
          { replayGate: gate },
        );
        const turn = yield* thread.startTurn("hi");
        yield* harness.awaitEventOf("turn_item.updated", (e) => e.turnItem.type === "error");
        yield* awake.close;
        // Heartbeats only keep the replayed event stream from reconnecting.
        for (const [index, label] of asleep.entries()) {
          yield* TestClock.adjust(tickMs);
          gate.release(label);
          yield* Effect.promise(() => gate.waitForReached(asleep[index + 1] ?? "next attempt"));
        }
        yield* awake.open;
        yield* TestClock.adjust("1 second");
        assert.lengthOf(harness.terminals(), 0, "the turn ended on wake");
        gate.release("next attempt");
        assert.deepInclude(yield* turn.awaitTerminal(), { status: "completed", failure: null });
      }).pipe(Effect.provideService(Clock.Clock, hostClock));
    }),
  );

  it.effect("keeps a turn through an announced wait past the retry budget and a recovery", () =>
    Effect.gen(function* () {
      const error = { type: "provider.rate-limit", message: "Rate limit exceeded.", status: 429 };
      const tickMs = 30_000;
      const budgetTicks = PROVIDER_RETRY_BUDGET_MS / tickMs;
      // The announced wait, then all but the last tick of the budget its attempt gets.
      const waiting = Array.from({ length: 2 * budgetTicks - 1 }, (_, index) => `wait ${index}`);
      const quiet = Array.from({ length: budgetTicks + 1 }, (_, index) => `quiet ${index}`);
      const gate = makeProviderReplayGate([...waiting, "recovered", ...quiet, "done"]);
      const heartbeats = (labels: ReadonlyArray<string>) =>
        labels.map((label) => ev("server.heartbeat", {}, label));
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          retryEv(2, PROVIDER_RETRY_BUDGET_MS, error),
          ...heartbeats(waiting),
          ev(
            "session.text.started",
            { sessionID: SESSION, assistantMessageID: ASSISTANT, ordinal: 0 },
            "recovered",
          ),
          ...heartbeats(quiet),
          ev(
            "session.text.ended",
            { sessionID: SESSION, assistantMessageID: ASSISTANT, ordinal: 0, text: "DONE" },
            "done",
          ),
          execOk(),
        ],
        { replayGate: gate },
      );
      // Heartbeats keep the event stream from reconnecting; the replay has no interrupt to answer.
      const pass = Effect.fnUntraced(function* (labels: ReadonlyArray<string>, next: string) {
        for (const [index, label] of labels.entries()) {
          yield* TestClock.adjust(tickMs);
          gate.release(label);
          yield* Effect.promise(() => gate.waitForReached(labels[index + 1] ?? next));
        }
        assert.lengthOf(harness.terminals(), 0);
      });
      const turn = yield* thread.startTurn("hi");
      yield* harness.awaitEventOf("turn_item.updated", (e) => e.turnItem.type === "error");
      yield* pass(waiting, "recovered");
      gate.release("recovered");
      yield* harness.awaitEventOf(
        "turn_item.updated",
        (e) => e.turnItem.type === "error" && e.turnItem.status === "completed",
      );
      yield* pass(quiet, "done");
      gate.release("done");
      assert.deepInclude(yield* turn.awaitTerminal(), { status: "completed", failure: null });
    }),
  );

  it.effect(
    "rolls back live turns, skips missing prompts, serializes turns, and clears failed commits",
    () =>
      Effect.gen(function* () {
        const now = yield* DateTime.now;
        const dropped = "msg_t3_turn_run-attempt:dropped:1";
        const rollbackHeld = yield* Deferred.make<void>();
        const releaseRollback = yield* Deferred.make<void>();
        let listCount = 0;
        let promptRequests = 0;
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq(),
            execStart(),
            execOk(),
            ...promptSeq(),
            execStart(),
            execOk(),
            ...messageGet(turnNativeId(2, now)),
            ...revertSeq(turnNativeId(2, now), turnNativeId(1, now)),
            ...messageGet("msg_lost", "missing"),
            ...messageGet("msg_next"),
            ...revertSeq("msg_next", "msg_kept"),
            ...messageGet("msg_earlier"),
            ...revertSeq("msg_earlier", null),
            ...promptSeq("<any>", "<any>"),
            execStart(),
            execOk(),
            ...messageGet(dropped),
            ...reqData(
              "session.revert.stage",
              { sessionID: SESSION, messageID: dropped, files: false },
              { messageID: dropped, files: [] },
            ),
            ...req(
              "session.revert.commit",
              { sessionID: SESSION },
              { status: 500, body: { _tag: "UnknownError", message: "disk I/O error" } },
            ),
            ...req(
              "session.revert.clear",
              { sessionID: SESSION },
              { status: 500, body: { _tag: "UnknownError", message: "busy" } },
            ),
            ...req("session.revert.clear", { sessionID: SESSION }),
            execStart(),
            execOk(),
            ...promptSeq("<any>", "<any>"),
            execStart(),
            execOk(),
          ],
          {
            beforeResponse: (p) => {
              if (p.includes("/prompt")) promptRequests++;
              return p.endsWith("/message") && ++listCount === 3
                ? Deferred.succeed(rollbackHeld, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseRollback)),
                  )
                : Effect.void;
            },
          },
        );
        yield* thread.turn("hi");
        yield* thread.turn("hi");
        const [first, second] = harness.providerTurns();
        const snap = yield* thread.rollback(turnTarget("cp:first", first!), [first!, second!]);
        assert.equal(snap.providerThread.nativeConversationHeadRef?.nativeId, turnNativeId(1, now));
        assert.deepEqual(snap.messages, []);
        const ptId = thread.currentProviderThread().id;
        const skipTurns = ["msg_kept", "msg_lost", "msg_next"].map((id, i) =>
          recordedTurn(ptId, `skip-${i}`, i + 1, id, now),
        );
        yield* thread.rollback(turnTarget("cp:skip", skipTurns[0]!), skipTurns);
        const rb = yield* thread
          .rollback(
            { type: "thread_start", checkpointId: CheckpointId.make("cp:start"), appRunOrdinal: 0 },
            [recordedTurn(ptId, "earlier", 1, "msg_earlier", now)],
          )
          .pipe(Effect.forkScoped);
        yield* Deferred.await(rollbackHeld);
        const turnsBefore = harness.providerTurns().length;
        const promptsBefore = promptRequests;
        const competingTurn = yield* thread
          .startTurn("hi", { providerTurnOrdinal: 1 })
          .pipe(Effect.forkScoped);
        yield* Effect.yieldNow;
        assert.isUndefined(competingTurn.pollUnsafe());
        assert.equal(harness.providerTurns().length, turnsBefore);
        assert.equal(promptRequests, promptsBefore);
        yield* Deferred.succeed(releaseRollback, undefined);
        yield* Fiber.join(rb);
        const turn = yield* Fiber.join(competingTurn);
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        const failTurns = [
          recordedTurn(ptId, "kept", 1, "msg_kept_c", now),
          recordedTurn(ptId, "dropped", 2, dropped, now),
        ];
        assert.isTrue(
          Exit.isFailure(
            yield* thread
              .rollback(turnTarget("cp:kept", failTurns[0]!), failTurns)
              .pipe(Effect.exit),
          ),
        );
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      }),
  );

  it.effect("reverts an unloaded session without ensuring the thread first", () =>
    Effect.gen(function* () {
      const now = yield* DateTime.now;
      const [tFirst, tSecond] = [
        `msg_t3_turn_${SESSION}:attempt:first`,
        `msg_t3_turn_${SESSION}:attempt:second`,
      ];
      const harness = yield* openHarness([
        ...opening,
        ...activeSeq(),
        ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
        ...openRequests(),
        ...activeSeq(),
        ...messageGet(tSecond),
        ...revertSeq(tSecond, tFirst),
      ]);
      const pt = baseProviderThread(now);
      const kept = recordedTurn(pt.id, "first", 1, tFirst, now);
      yield* harness.session.rollbackThread({
        providerThread: pt,
        target: turnTarget("cp:unloaded", kept),
        providerThreadTurns: [kept, recordedTurn(pt.id, "second", 2, tSecond, now)],
      });
    }),
  );

  it.effect.each(["head", "lookup", "cursor"] as const)(
    "handles stalled rollback (%s) then starts the next turn",
    (stalled) =>
      Effect.gen(function* () {
        const { thread } = yield* openResumed([
          ...(stalled === "lookup"
            ? req("session.message.get", { sessionID: SESSION, messageID: "msg_dropped" }, "<hang>")
            : stalled === "cursor"
              ? req("message.list", { sessionID: SESSION, order: "asc", limit: "1" }, "<hang>")
              : [
                  ...messageGet("msg_dropped"),
                  ...reqData(
                    "session.revert.stage",
                    { sessionID: SESSION, messageID: "msg_dropped", files: false },
                    { messageID: "msg_dropped", files: [] },
                  ),
                  ...req("session.revert.commit", { sessionID: SESSION }),
                  ...req(
                    "message.list",
                    { sessionID: SESSION, type: "user", order: "desc", limit: "1" },
                    "<hang>",
                  ),
                ]),
          ...promptSeq(),
          execStart(),
          execOk(),
        ]);
        const now = yield* DateTime.now;
        const turns = ["msg_kept", stalled === "cursor" ? "command-cursor:" : "msg_dropped"].map(
          (id, i) => recordedTurn(thread.currentProviderThread().id, `stall-${i}`, i + 1, id, now),
        );
        const rb = yield* thread
          .rollback(turnTarget("cp:stall", turns[0]!), turns)
          .pipe(Effect.exit, Effect.forkScoped);
        yield* TestClock.adjust("11 seconds");
        const exit = yield* Fiber.join(rb);
        if (stalled === "head") {
          assert.isTrue(Exit.isSuccess(exit));
          assert.isNull(
            Exit.isSuccess(exit) ? exit.value.providerThread.nativeConversationHeadRef : 0,
          );
        } else
          assert.equal(
            (Exit.isFailure(exit) ? (Cause.squash(exit.cause) as { _tag?: string }) : undefined)
              ?._tag,
            "ProviderAdapterRollbackThreadError",
          );
        assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      }),
  );

  it.effect("clears work lost with the server before the turn ends, then reports it once", () =>
    Effect.gen(function* () {
      const launchShell = (id: string, sid: string) => [
        ...toolOk(
          `call-${id}`,
          "shell",
          { command: "sleep 600", background: true },
          [{ type: "text", text: "Launched" }],
          { shellID: id },
          false,
          sid,
        ),
        ...shellOut("", 0),
      ];
      const shellGone = (id: string) =>
        req(
          "shell.get",
          { id },
          { status: 404, body: { _tag: "ShellNotFoundError", id, message: "Not found" } },
        );
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq("<any>", PROMPT_ID),
          ...launchedAndRunning.slice(promptSeq().length),
          ...launchShell("sh_root", SESSION),
          ...launchShell("sh_child", CHILD),
          ...reconnected(
            {},
            undefined,
            { content: [], finish: undefined },
            [],
            // One inventory for the thread, then one for its subagent.
            [...emptyShells, ...shellGone("sh_root"), ...shellGone("sh_child"), ...emptyShells],
          ),
          ...dirModels(WORK),
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...promptSeq(),
          execOk(),
        ],
        { version: "2.2.1" },
      );
      assert.equal((yield* thread.turn("hi")).terminal.status, "interrupted");
      // A run stops reading provider events at an interrupted terminal, so later updates are lost.
      const events = harness.events();
      const end = events.findIndex((e) => e.type === "turn.terminal");
      const listed = events
        .slice(0, end)
        .flatMap((e) =>
          e.type === "provider_thread.updated" && e.providerThread.appThreadId === threadId
            ? [e.providerThread.pendingBackgroundTasks ?? []]
            : [],
        );
      assert.isTrue(listed.some((tasks) => tasks.length === 1));
      assert.lengthOf(listed.at(-1) ?? [], 0);
      const lost = events
        .slice(0, end)
        .flatMap((e) => (e.type === "subagent.updated" ? [e.subagent] : []))
        .at(-1);
      assert.equal(lost?.status, "interrupted");
      assert.include(lost?.result ?? "", "lost its connection to OpenCode");
      // The next turn reads events only after recovery ends, so a second report would show.
      yield* harness.awaitEventOf("background_work.lost", () => true);
      assert.equal((yield* thread.turn("hi")).terminal.status, "completed");
      assert.deepEqual(
        harness
          .events()
          .flatMap((e, index) =>
            e.type === "background_work.lost"
              ? [[index > end, e.threadId, e.tasks.map((task) => [task.taskId, task.parentTaskId])]]
              : [],
          ),
        [
          [
            true,
            threadId,
            [
              [`attempt:${threadId}:1:call-background`, undefined],
              ["sh_root", undefined],
              ["sh_child", `attempt:${threadId}:1:call-background`],
            ],
          ],
        ],
      );
    }),
  );

  it.effect("reports shared session status only when it changes", () =>
    Effect.gen(function* () {
      const OTHER = "ses_f148ca2deffeOtherSession000";
      const { harness, thread } = yield* openResumed([
        ...reqData("session.get", { sessionID: OTHER }, sessionInfo({ id: OTHER })),
        ...openRequests([], [], OTHER),
        ...activeSeq(),
        ...promptSeq("<any>", "msg_recorded_turn_a", SESSION),
        ...req("session.instructions.entry.put", {
          sessionID: OTHER,
          key: "t3-code",
          value: "<any>",
        }),
        ...promptSeq("<any>", "msg_recorded_turn_b", OTHER),
        execOk(SESSION),
        execOk(OTHER),
      ]);
      const other = yield* harness.ensureThread({
        threadId,
        existingProviderThread: {
          ...thread.currentProviderThread(),
          id: ProviderThreadId.make("provider-thread:opencode2-adapter:other"),
          nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: OTHER, strength: "strong" },
        },
      });
      const [t1, t2] = [yield* thread.startTurn("hi"), yield* other.startTurn("hi")];
      yield* t1.awaitTerminal();
      yield* t2.awaitTerminal();
      assert.deepEqual(
        harness.eventsOf("provider_session.updated").map((e) => e.providerSession.status),
        ["running", "ready"],
      );
    }),
  );

  it.effect(
    "forks stopped sessions missing interrupted event and moves forks into target worktree",
    () =>
      Effect.gen(function* () {
        const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
        const target = "/work/opencode2-fork-target";
        const { thread } = yield* openResumed([
          ...promptSeq(),
          execStart(),
          ...interruptSeq(),
          ...activeSeq(),
          ...reqData("session.fork", { sessionID: SESSION }, sessionInfo({ id: FORK })),
          ...req("session.update", {
            sessionID: FORK,
            permissions: [
              rule("*", "*", "allow"),
              rule("t3-code-*", "*", "deny"),
              rule("t3-code-7c81f4ba96860743_*", "*", "allow"),
              rule("t3u-*", "*", "deny"),
              browserRule,
              ...automationRules,
            ],
          }),
          ...req("session.move", { sessionID: FORK, directory: target }),
          ...activeSeq(),
          ...promptSeq(),
          execInt(),
          execStart(),
          execFail({ type: "provider", message: "second turn failed" }),
        ]);
        const ft1 = yield* thread.startTurn("hi");
        yield* ft1.interrupt();
        assert.equal(
          (yield* thread.fork({
            targetThreadId: ThreadId.make("thread:opencode2-adapter:fork"),
            runtimePolicy: policy("full-access", target),
          })).nativeThreadRef?.nativeId,
          FORK,
        );
        const ft2 = (yield* thread.turn("hi")).terminal;
        assert.equal((yield* ft1.awaitTerminal()).status, "interrupted");
        assert.equal(ft2.failure?.message, "second turn failed");
      }),
  );

  it.effect("settles a script that reports while the turn that launched it is still held", () =>
    Effect.gen(function* () {
      const gate = makeProviderReplayGate(["script-result"]);
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const codemodeReport = (inboxID: string, jobID: string, label?: string) =>
        ev(
          "session.inbox.enqueued",
          {
            sessionID: SESSION,
            inboxID,
            item: {
              type: "synthetic",
              delivery: "steer",
              payload: {
                text: `${jobID} done`,
                metadata: { source: "codemode", jobID, state: "completed" },
              },
            },
          },
          label,
        );
      const { harness, thread, session } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          execOk(),
          // OpenCode starts a turn on its own; that turn moves a script to the background.
          codemodeReport("msg_earlier", "cm_earlier"),
          execStart(),
          delivered("msg_earlier"),
          ...toolOk(
            "call-script",
            "execute",
            { code: "work()" },
            [{ type: "text", text: "Running" }],
            { jobID: "cm_script" },
          ),
          execOk(),
          modelSel(SESSION, "held"),
          // The script finishes and OpenCode starts the next turn.
          codemodeReport("msg_script", "cm_script", "script-result"),
          execStart(),
          delivered("msg_script"),
          textEnded("msg_reply", "All done"),
          execOk(),
          modelSel(SESSION, "reported"),
        ],
        { replayGate: gate },
      ).pipe(offerLayer((request) => Effect.sync(() => void offers.push(request))));
      const seen = (model: string) =>
        harness.awaitEventOf(
          "provider_thread.updated",
          (e) => e.providerThread.nativeMetadata?.modelSelection?.model === `opencode/${model}`,
        );
      const admit = (index: number) =>
        Effect.gen(function* () {
          const turn = yield* startContinuation(thread, offers[index]!, `wake-${index}`);
          assert.equal((yield* turn.awaitTerminal()).status, "completed");
        });
      yield* thread.turn("hi");
      yield* seen("held");
      gate.release("script-result");
      yield* seen("reported");
      yield* admit(0);
      yield* admit(1);
      assert.deepEqual(
        thread.currentProviderThread().pendingBackgroundTasks?.map((task) => task.taskId) ?? [],
        [],
      );
      assert.isFalse(yield* session.hasPendingBackgroundWork!);
    }),
  );

  it.effect("replays only its own background reply into a continuation turn", () =>
    Effect.gen(function* () {
      const CHILD_B = "ses_f1485c529ffeBBBBBBBBBBBBBB";
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const both = yield* Deferred.make<void>();
      const { harness, thread, session } = yield* openResumed([
        ...bgLaunch(CHILD),
        ...subagentStart(SESSION, "call-b", CHILD_B, "Sleep"),
        execOk(),
        ...bgWake("msg_report_a", "A_OK", CHILD),
        textEnded("msg_reply_a", "REPLY_A"),
        execOk(),
        ...bgWake("msg_report_b", "B_OK", CHILD_B),
        textEnded("msg_reply_b", "REPLY_B"),
        execOk(),
      ]).pipe(
        offerLayer((r) =>
          Effect.suspend(() =>
            offers.push(r) === 2
              ? Deferred.succeed(both, undefined).pipe(Effect.asVoid)
              : Effect.void,
          ),
        ),
      );
      yield* thread.startTurn("hi");
      yield* Deferred.await(both);
      const contTerm = yield* (yield* startContinuation(
        thread,
        offers[1]!,
        "wake-b",
      )).awaitTerminal();
      assert.deepEqual(asstTexts(harness, contTerm.providerTurnId), ["REPLY_B"]);
      assert.isFalse(yield* session.hasPendingBackgroundWork!);
    }),
  );

  it.effect("shows external prompts sent while a continuation was pending", () =>
    Effect.gen(function* () {
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const inboxPrompt = (inboxID: string, text: string) =>
        ev("session.inbox.enqueued", {
          inboxID,
          sessionID: SESSION,
          item: { type: "user", payload: { text, files: [] }, delivery: "steer" },
        });
      const late = `msg_t3_turn_${SESSION}:attempt:late`;
      const { harness, thread } = yield* openResumed([
        inboxPrompt(late, "mine"),
        inboxPrompt("msg_external_a", "first?"),
        execStart(),
        delivered(late),
        delivered("msg_external_a"),
        inboxPrompt("msg_external_b", "second?"),
        delivered("msg_external_b"),
        textEnded("msg_external_reply", "Both!"),
        execOk(),
        modelSel(SESSION, "buffered"),
      ]).pipe(offerLayer((r) => Effect.sync(() => void offers.push(r))));
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/buffered",
      );
      yield* (yield* startContinuation(thread, offers[0]!)).awaitTerminal();
      assert.deepEqual(
        harness
          .eventsOf("turn_item.updated")
          .flatMap((e) =>
            e.turnItem.type === "user_message" || e.turnItem.type === "assistant_message"
              ? [`${e.turnItem.type}: ${e.turnItem.text}`]
              : [],
          ),
        ["user_message: first?", "user_message: second?", "assistant_message: Both!"],
      );
      assert.deepEqual(
        [
          ...new Set(
            harness.eventsOf("message.updated").map((e) => `${e.message.role}: ${e.message.text}`),
          ),
        ],
        ["user: first?", "user: second?", "assistant: Both!"],
      );
    }),
  );

  it.effect("shows wake questions and settles a steered follow-up turn exactly once", () =>
    Effect.gen(function* () {
      const OTHER = "ses_other00000000000000000000";
      const gate = makeProviderReplayGate(["continued"]);
      const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
      const offered =
        yield* Deferred.make<ProviderContinuationRequests.ProviderContinuationRequest>();
      const { harness, thread } = yield* openResumed(
        [
          ...reqData("session.get", { sessionID: OTHER }, sessionInfo({ id: OTHER })),
          ...openRequests([], [], OTHER),
          ...activeSeq(),
          ...bgLaunch(CHILD),
          execOk(),
          ...bgWake("msg_report", "CHILD_OK", CHILD, childReport),
          ev("form.created", { form: colorForm }),
          modelSel(OTHER, "big-pickle", "none"),
          modelSel(OTHER, "big-pickle", "thinking", "continued"),
          ...formReply(colorForm.id, { q0: "Red" }),
          ...steerSeq(STEER_ID, "Also say STEERED.", {
            sessionID: SESSION,
            id: STEER_ID,
            text: "<any>",
            delivery: "steer",
          }),
          delivered(STEER_ID),
          textEnded("msg_followup", "CHILD_OK STEERED"),
          execOk(),
        ],
        { replayGate: gate },
      ).pipe(
        offerLayer((r) =>
          Effect.sync(() => void offers.push(r)).pipe(
            Effect.andThen(Deferred.succeed(offered, r)),
            Effect.asVoid,
          ),
        ),
      );
      yield* harness.ensureThread({
        threadId,
        existingProviderThread: {
          ...thread.currentProviderThread(),
          id: ProviderThreadId.make("provider-thread:opencode2-adapter:other"),
          nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: OTHER, strength: "strong" },
        },
      });
      yield* thread.startTurn("hi");
      const offer = yield* Deferred.await(offered);
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (e) =>
          e.providerThread.nativeThreadRef?.nativeId === OTHER &&
          e.providerThread.nativeMetadata?.modelSelection?.options?.[0]?.value === "none",
      );
      const contTurn = yield* startContinuation(thread, offer);
      gate.release("continued");
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (e) =>
          e.providerThread.nativeThreadRef?.nativeId === OTHER &&
          e.providerThread.nativeMetadata?.modelSelection?.options?.[0]?.value === "thinking",
      );
      const pending = harness.requests().filter((r) => r.status === "pending");
      assert.deepEqual(
        pending.map((r) => r.nativeRequestRef?.nativeId),
        [colorForm.id],
      );
      yield* contTurn.respond({ requestId: pending[0]!.id, answers: { q0: "Red" } });
      yield* contTurn.steer("Also say STEERED.");
      yield* contTurn.awaitTerminal();
      yield* Effect.yieldNow;
      assert.deepEqual(
        harness.terminals().map((t) => t.status),
        ["completed", "completed"],
      );
      assert.lengthOf(offers, 1);
    }),
  );

  it.effect("preserves legacy /goal command", () =>
    Effect.gen(function* () {
      const { harness, thread } = yield* openResumed(
        [
          ...commandSeq("goal", "Write proof.txt"),
          ...activeSeq({ [SESSION]: { type: "running" } }),
          textEnded("msg_legacy_goal", "Legacy finished"),
          execOk(),
        ],
        { goal: { objective: "Saved before downgrade", status: "active" } },
      );
      assert.isFalse(harness.capabilities.turns.supportsNativeGoals);
      assert.equal((yield* thread.turn("/goal Write proof.txt")).terminal.status, "completed");
      assert.include(asstTexts(harness), "Legacy finished");
    }),
  );

  it.effect("reads OpenCode 2.2.5 goal on resume and settles /goal show and clear", () =>
    Effect.gen(function* () {
      const harness = yield* openHarness(
        [
          ...opening,
          ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
          ...openRequests(),
          ...activeSeq(),
          ...req(
            "rpc.call",
            {
              rpcID: "opencode.goal",
              method: "get",
              "location[directory]": WORK,
              input: { sessionID: SESSION },
            },
            { output: nativeGoal("paused") },
          ),
          ...emptyShells,
          ...withInstructions([
            ...req("rpc.call", "<any>", { output: nativeGoal("paused") }),
            ...req("command.list", "<any>", dirResp([{ name: "goal" }])),
            ...msgList([]),
            out("session.command", { sessionID: SESSION, name: "goal", text: "clear" }),
            goalEv(null),
            reply("session.command", null),
          ]),
        ],
        { version: "2.2.5" },
      );
      assert.isTrue(harness.capabilities.turns.supportsNativeGoals);
      const startedAt = DateTime.formatIso(yield* DateTime.now);
      const thread = yield* harness.ensureThread({
        existingProviderThread: baseProviderThread(yield* DateTime.now),
      });
      const goal = {
        objective: "Write proof.txt",
        status: "paused" as const,
        startedAt,
        checks: 2,
        lastCheck: "Checked proof.txt",
      };
      assert.deepEqual(thread.currentProviderThread().goal, goal);
      yield* TestClock.adjust("2 seconds");
      assert.equal((yield* thread.turn("/goal")).terminal.status, "completed");
      assert.deepEqual(
        harness.eventsOf("provider_thread.updated").at(-1)?.providerThread.goal,
        goal,
      );
      assert.equal((yield* thread.turn("/goal clear")).terminal.status, "completed");
      assert.isNull(
        harness.eventsOf("provider_thread.updated").at(-1)?.providerThread.goal ?? null,
      );
    }),
  );

  it.effect("forks natively from the turn before a bare /goal", () =>
    Effect.gen(function* () {
      const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
      const { thread } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          execOk(),
          ...req("rpc.call", "<any>", { output: null }),
          ...reqData("session.fork", { sessionID: SESSION }, sessionInfo({ id: FORK })),
          ...req("session.update", "<any>"),
        ],
        { version: "2.2.5" },
      );
      const first = yield* thread.turn("hi");
      assert.equal((yield* thread.turn("/goal")).terminal.status, "completed");
      const forked = yield* thread.fork({ providerTurnId: first.terminal.providerTurnId });
      assert.equal(forked.nativeThreadRef?.nativeId, FORK);
    }),
  );

  it.effect("forks before the wake that the next turn joined", () =>
    Effect.gen(function* () {
      const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
      const offered = yield* Deferred.make<void>();
      const { thread } = yield* openResumed([
        ...bgLaunch(CHILD),
        execOk(),
        ...bgWake("msg_report", "CHILD_OK"),
        ...promptSeq(),
        textEnded("msg_reply", "CHILD_OK"),
        execOk(),
        ...messageGet("msg_report", { text: "CHILD_OK", type: "synthetic" }),
        ...reqData(
          "session.fork",
          { sessionID: SESSION, before: "msg_report" },
          sessionInfo({ id: FORK }),
        ),
        ...req("session.update", "<any>"),
      ]).pipe(offerLayer(() => Deferred.succeed(offered, undefined).pipe(Effect.asVoid)));
      const first = yield* thread.turn("hi");
      yield* Deferred.await(offered);
      assert.equal((yield* thread.turn("next")).terminal.status, "completed");
      const forked = yield* thread.fork({ providerTurnId: first.terminal.providerTurnId });
      assert.equal(forked.nativeThreadRef?.nativeId, FORK);
    }),
  );

  it.effect("[#70789] sends a message whose skill lookup outlasts a background report's run", () =>
    Effect.gen(function* () {
      const release = yield* Deferred.make<void>();
      const prompts: Array<unknown> = [];
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          execOk(),
          ...req(
            "skill.list",
            "<any>",
            dirResp([{ id: "greet", name: "greet", path: "/greet/SKILL.md", content: "Hi." }]),
          ),
          ev("session.inbox.enqueued", {
            inboxID: "msg_report",
            sessionID: SESSION,
            item: {
              type: "synthetic",
              payload: {
                text: '<shell id="sh_1" state="completed">\npassed\n</shell>',
                metadata: { source: "shell", shellID: "sh_1", state: "completed" },
              },
              delivery: "steer",
            },
          }),
          execStart(),
          delivered("msg_report"),
          textEnded("msg_report_reply", "They passed."),
          execOk(),
          modelSel(SESSION, "after"),
          ...promptSeq(),
          execStart(),
          textEnded("msg_reply", "Hello"),
          execOk(),
        ],
        {
          onPrompt: (input) => prompts.push(input),
          beforeResponse: (path) => (path === "/api/skill" ? Deferred.await(release) : Effect.void),
        },
      );
      yield* thread.turn("hi");
      const next = yield* thread.turn("$greet next").pipe(Effect.forkChild);
      // Comes after the end of the report's run.
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/after",
      );
      yield* Deferred.succeed(release, undefined);
      assert.equal((yield* Fiber.join(next)).terminal.status, "completed");
      assert.lengthOf(prompts, 2);
      assert.include(asstTexts(harness), "Hello");
    }),
  );

  it.effect("[#70919] keeps the answer when a background run ends before the prompt arrives", () =>
    Effect.gen(function* () {
      const offered = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      let prompts = 0;
      const { harness, thread } = yield* openResumed(
        [
          ...bgLaunch(CHILD),
          execOk(),
          ...bgWake("msg_report", "CHILD_OK"),
          ...promptSeq("next", PROMPT_ID),
          textEnded("msg_report_reply", "They passed."),
          execOk(),
          ev("session.inbox.enqueued", {
            inboxID: PROMPT_ID,
            sessionID: SESSION,
            item: { type: "user", payload: { text: "next", files: [] }, delivery: "steer" },
          }),
          execStart(),
          delivered(PROMPT_ID),
          textEnded("msg_reply", "Hello"),
          execOk(),
          modelSel(SESSION, "after"),
        ],
        {
          beforeResponse: (path) =>
            path.endsWith("/prompt") && ++prompts === 2 ? Deferred.await(release) : Effect.void,
        },
      ).pipe(offerLayer(() => Deferred.succeed(offered, undefined).pipe(Effect.asVoid)));
      yield* thread.turn("hi");
      yield* Deferred.await(offered);
      const next = yield* thread.turn("next").pipe(Effect.forkChild);
      // Both runs finish on the event stream before the second POST returns.
      yield* harness.awaitEventOf(
        "provider_thread.updated",
        (e) => e.providerThread.nativeMetadata?.modelSelection?.model === "opencode/after",
      );
      yield* Deferred.succeed(release, undefined);
      const { terminal } = yield* Fiber.join(next);
      assert.equal(terminal.status, "completed");
      assert.deepEqual(asstTexts(harness, terminal.providerTurnId), ["They passed.", "Hello"]);
    }),
  );

  it.effect.each(["an autonomous run", "the stopped run's late start"] as const)(
    "[#70865] finishes a turn that meets %s while preparing after Stop",
    (met) =>
      Effect.gen(function* () {
        const reconciling = yield* Deferred.make<void>();
        const releaseReconcile = yield* Deferred.make<void>();
        const wakeOffered = yield* Deferred.make<void>();
        const late = met === "the stopped run's late start";
        let activeCalls = 0;
        const { harness, thread } = yield* openResumed(
          [
            ...promptSeq(),
            ...(late ? [] : [execStart()]),
            { type: "runtime_exit", status: "success" },
            out("event.subscribe"),
            ...activeSeq(),
            ...interruptSeq(),
            ...activeSeq(),
            ...(late
              ? []
              : [
                  execInt(),
                  ev("session.inbox.enqueued", {
                    inboxID: "msg_report",
                    sessionID: SESSION,
                    item: {
                      type: "synthetic",
                      payload: {
                        text: '<shell id="sh_1" state="completed">\npassed\n</shell>',
                        metadata: { source: "shell", shellID: "sh_1", state: "completed" },
                      },
                      delivery: "steer",
                    },
                  }),
                  execStart(),
                  delivered("msg_report"),
                ]),
            ...reqData("session.get", { sessionID: SESSION }, sessionInfo()),
            ...(late ? [execStart()] : []),
            ...promptSeq(),
            ...(late ? [execInt(), execStart()] : []),
            textEnded("msg_reply", "To this one."),
            execOk(),
          ],
          {
            external: true,
            beforeResponse: (path) => {
              if (path === "/api/session/active") {
                const call = ++activeCalls;
                // Call 1 is reconnect's reconcile; call 2 is Turn 2's unsettled check.
                if (call === 1) {
                  return Deferred.succeed(reconciling, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseReconcile)),
                  );
                }
                // The late start is read only after OpenCode has answered that it is idle.
                if (call === 2 && !late) return Deferred.await(wakeOffered);
              }
              if (late && activeCalls === 2 && path.endsWith(SESSION))
                return Deferred.await(wakeOffered);
              return Effect.void;
            },
          },
        ).pipe(offerLayer(() => Deferred.succeed(wakeOffered, undefined).pipe(Effect.asVoid)));
        const first = yield* thread.startTurn("hi");
        yield* Deferred.await(reconciling);
        yield* first.interrupt({ requestRuntimeRestart: true });
        assert.equal((yield* first.awaitTerminal()).status, "interrupted");
        yield* Deferred.succeed(releaseReconcile, undefined);
        const second = yield* thread.turn("next");
        assert.equal(second.terminal.status, "completed");
        assert.include(asstTexts(harness), "To this one.");
      }),
  );

  it.effect("forks before a steer that reached OpenCode ahead of the next turn's prompt", () =>
    Effect.gen(function* () {
      const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
      const looking = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          execOk(),
          ...req(
            "skill.list",
            "<any>",
            dirResp([{ id: "greet", name: "greet", path: "/greet/SKILL.md", content: "Hi." }]),
          ),
          ...steerSeq(STEER_ID, "early"),
          execStart(),
          delivered(STEER_ID),
          ...promptSeq(),
          textEnded("msg_reply", "Done"),
          execOk(),
          ...messageGet(STEER_ID, { text: "early", type: "user" }),
          ...reqData(
            "session.fork",
            { sessionID: SESSION, before: STEER_ID },
            sessionInfo({ id: FORK }),
          ),
          ...req("session.update", "<any>"),
        ],
        {
          beforeResponse: (path) =>
            path === "/api/skill"
              ? Deferred.succeed(looking, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
        },
      );
      const first = yield* thread.turn("hi");
      const next = yield* thread.turn("$greet next").pipe(Effect.forkChild);
      const { providerTurn } = yield* harness.awaitEventOf(
        "provider_turn.updated",
        (e) => e.providerTurn.ordinal === 2,
      );
      yield* Deferred.await(looking);
      yield* harness.session.steerTurn({
        threadId,
        runId: RunId.make("run:early"),
        providerThread: thread.currentProviderThread(),
        providerTurnId: providerTurn.id,
        message: AdapterHarness.turnMessage("early", { messageId: STEER_MSG_ID }),
      });
      yield* Deferred.succeed(release, undefined);
      assert.equal((yield* Fiber.join(next)).terminal.status, "completed");
      const forked = yield* thread.fork({ providerTurnId: first.terminal.providerTurnId });
      assert.equal(forked.nativeThreadRef?.nativeId, FORK);
    }),
  );

  it.effect("forks before the wake that a slash command joined", () =>
    Effect.gen(function* () {
      const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
      const offered = yield* Deferred.make<void>();
      const { thread } = yield* openResumed([
        ...bgLaunch(CHILD),
        execOk(),
        ...bgWake("msg_report", "CHILD_OK"),
        ...commandSeq("quick"),
        textEnded("msg_reply", "Done"),
        execOk(),
        ...messageGet("msg_report", { text: "CHILD_OK", type: "synthetic" }),
        ...reqData(
          "session.fork",
          { sessionID: SESSION, before: "msg_report" },
          sessionInfo({ id: FORK }),
        ),
        ...req("session.update", "<any>"),
      ]).pipe(offerLayer(() => Deferred.succeed(offered, undefined).pipe(Effect.asVoid)));
      const first = yield* thread.turn("hi");
      yield* Deferred.await(offered);
      assert.equal((yield* thread.turn("/quick")).terminal.status, "completed");
      const forked = yield* thread.fork({ providerTurnId: first.terminal.providerTurnId });
      assert.equal(forked.nativeThreadRef?.nativeId, FORK);
    }),
  );

  it.effect("forks before a report delivered to a turn stopped ahead of its prompt", () =>
    Effect.gen(function* () {
      const FORK = "ses_f1484db83ffeLGtrRCFimo1H0e";
      const looking = yield* Deferred.make<void>();
      const release = yield* Deferred.make<void>();
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          execOk(),
          ...req(
            "skill.list",
            "<any>",
            dirResp([{ id: "greet", name: "greet", path: "/greet/SKILL.md", content: "Hi." }]),
          ),
          ...interruptSeq(),
          subagentReport("msg_report", "CHILD_OK"),
          execStart(),
          delivered("msg_report"),
          execInt(),
          ...messageGet("msg_report", { text: "CHILD_OK", type: "synthetic" }),
          ...reqData(
            "session.fork",
            { sessionID: SESSION, before: "msg_report" },
            sessionInfo({ id: FORK }),
          ),
          ...req("session.update", "<any>"),
        ],
        {
          beforeResponse: (path) =>
            path === "/api/skill"
              ? Deferred.succeed(looking, undefined).pipe(Effect.andThen(Deferred.await(release)))
              : Effect.void,
        },
      );
      const first = yield* thread.turn("hi");
      const next = yield* thread.turn("$greet next").pipe(Effect.forkChild);
      const { providerTurn } = yield* harness.awaitEventOf(
        "provider_turn.updated",
        (e) => e.providerTurn.ordinal === 2,
      );
      yield* Deferred.await(looking);
      yield* harness.session.interruptTurn({
        providerThread: thread.currentProviderThread(),
        providerTurnId: providerTurn.id,
      });
      const stopped = yield* harness.awaitEventOf(
        "provider_turn.updated",
        (e) => e.providerTurn.id === providerTurn.id && e.providerTurn.status === "interrupted",
      );
      assert.isTrue(stopped.providerTurn.promptDropped);
      yield* Deferred.succeed(release, undefined);
      yield* Fiber.join(next);
      const forked = yield* thread.fork({ providerTurnId: first.terminal.providerTurnId });
      assert.equal(forked.nativeThreadRef?.nativeId, FORK);
    }),
  );

  it.effect.each(["complete", "paused"] as const)(
    "keeps an OpenCode 2.2.5 goal turn open until %s",
    (status) =>
      Effect.gen(function* () {
        const { harness, thread } = yield* openResumed(
          [
            ...commandSeq("goal", "Write proof.txt"),
            ...activeSeq({ [SESSION]: { type: "running" } }),
            goalEv(nativeGoal("active")),
            execOk(),
            ...req("rpc.call", "<any>", { output: nativeGoal("active") }),
            ...(status === "complete" ? [execStart()] : []),
            goalEv(nativeGoal(status)),
            ...(status === "complete"
              ? [textEnded("msg_goal_final", "Final goal output"), execOk()]
              : []),
          ],
          { version: "2.2.5" },
        );
        const startedAt = DateTime.formatIso(yield* DateTime.now);
        const { terminal } = yield* thread.turn("/goal Write proof.txt");
        assert.equal(terminal.status, "completed");
        const allEvents = harness.events();
        const terminalIndex = allEvents.indexOf(terminal);
        assert.isAtLeast(terminalIndex, 0);
        const preTerminal = allEvents.slice(0, terminalIndex);
        const goal = {
          objective: "Write proof.txt",
          startedAt,
          checks: 2,
          lastCheck: "Checked proof.txt",
        };
        assert.includeDeepMembers(
          preTerminal.flatMap((e) =>
            e.type === "provider_thread.updated" && e.providerThread.goal
              ? [e.providerThread.goal]
              : [],
          ),
          [
            { ...goal, status: "active" },
            { ...goal, status },
          ],
        );
        if (status === "complete") {
          assert.include(
            preTerminal.flatMap((e) =>
              e.type === "turn_item.updated" && e.turnItem.type === "assistant_message"
                ? [e.turnItem.text]
                : [],
            ),
            "Final goal output",
          );
        }
      }),
  );

  it.effect("marks an edit stopped at an unanswered permission, but not one approved first", () =>
    Effect.gen(function* () {
      const editTool = (id: string) => [
        ev("session.tool.input.started", {
          sessionID: SESSION,
          assistantMessageID: ASSISTANT,
          id,
          name: "edit",
        }),
        ev("session.tool.called", {
          sessionID: SESSION,
          assistantMessageID: ASSISTANT,
          id,
          name: "edit",
          input: { filePath: `${WORK}/a.ts`, oldString: "a", newString: "b" },
        }),
      ];
      const editAsk = (id: string, toolId: string) => ({
        id,
        sessionID: SESSION,
        action: "edit",
        resources: [`${WORK}/a.ts`],
        save: [] as Array<string>,
        source: { type: "tool", messageID: ASSISTANT, id: toolId },
      });
      const { harness, thread } = yield* openResumed(
        [
          ...promptSeq(),
          execStart(),
          ...editTool("call_unanswered"),
          ev("permission.asked", editAsk("per_unanswered", "call_unanswered")),
          ...interruptSeq(),
          execInt(),
          ...promptSeq(),
          execStart(),
          ...editTool("call_approved"),
          ev("permission.asked", editAsk("per_approved", "call_approved")),
          ...permReply("per_approved", SESSION, "once"),
          ...interruptSeq(),
          execInt(),
        ],
        { supervised: true },
      );

      const first = yield* thread.startTurn("hi", { runtimePolicy: policy("approval-required") });
      yield* first.awaitRequest();
      yield* first.interrupt();
      assert.equal((yield* first.awaitTerminal()).status, "interrupted");

      const second = yield* thread.startTurn("hi", { runtimePolicy: policy("approval-required") });
      const approved = yield* second.awaitRequest();
      yield* second.respond({ requestId: approved.id, decision: "accept" });
      yield* second.interrupt();
      assert.equal((yield* second.awaitTerminal()).status, "interrupted");

      const stoppedEdits = harness
        .events()
        .flatMap((e) =>
          e.type === "turn_item.updated" &&
          e.turnItem.type === "file_change" &&
          e.turnItem.status === "interrupted"
            ? [e.turnItem.toolNonExecutionKind]
            : [],
        );
      assert.deepEqual(stoppedEdits, [TOOL_STOPPED_AWAITING_APPROVAL, undefined]);
    }),
  );
});
