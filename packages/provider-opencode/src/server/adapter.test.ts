// oxlint-disable-next-line effecttsgo/node-builtin-import -- Exercise HTTP authentication with the real SDK.
import * as NodeHttp from "node:http";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { ToolPart } from "@opencode-ai/sdk/v2";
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
import type { ProviderOptionSelection } from "@t3tools/contracts/model";
import type {
  OrchestrationV2ProviderThread,
  OrchestrationV2ProviderTurn,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import {
  EMPTY_MCP_PROVIDER_SESSION_TOOLS,
  type McpProviderSessionTools,
} from "@t3tools/provider-core/server/mcpSession";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderContinuationRequests from "@t3tools/provider-core/server/ProviderContinuationRequests";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as AdapterHarness from "@t3tools/provider-testing/adapterHarness";
import { toolOutputImages } from "@t3tools/shared/toolOutput";
import * as Digest from "effect/crypto/Digest";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as TestClock from "effect/testing/TestClock";

import { OpenCodeSettings } from "../settings.ts";
import {
  advanceOpenCodePromptAdmission,
  makeOpenCodeAdapter,
  makeOpenCodeProtocolLogger,
  openCodeBoundaryAfterProviderTurn,
  openCodeChildPermissionRules,
  openCodePermissionRules,
  OPENCODE_PROVIDER,
} from "./adapter.ts";
import * as OpenCodeRuntime from "./OpenCodeRuntime.ts";
import * as OpenCodeServerLedger from "./OpenCodeServerLedger.ts";

const encodeJson = Schema.encodeUnknownSync(Schema.fromJsonString(Schema.Unknown));
const decodeSettings = Schema.decodeEffect(OpenCodeSettings);
const TEST_SETTINGS = Schema.decodeSync(OpenCodeSettings)({ serverUrl: "http://test.invalid" });
const MODEL = { providerID: "anthropic", modelID: "claude-sonnet" };
const testLayer = AdapterHarness.testLayer();

const ok = <A>(data: A) => ({ data });
const sess = (id: string, extra: Record<string, unknown> = {}) => ({
  id,
  time: { created: 1, updated: 1 },
  ...extra,
});
const gate = <A>() => {
  let resolve!: (v: A) => void;
  const promise = new Promise<A>((r) => (resolve = r));
  return { promise, resolve };
};
const wait = <A>(g: { promise: Promise<A> }) => Effect.promise(() => g.promise);
const waitAbort = (sig?: AbortSignal, rejOnAbort = false) =>
  new Promise<void>((res, rej) => {
    const done = () => (rejOnAbort ? rej(sig?.reason) : res());
    if (sig?.aborted) done();
    else sig?.addEventListener("abort", done, { once: true });
  });

function asyncEventStream() {
  const q: Array<{ value: unknown; h: ReturnType<typeof gate<void>> }> = [];
  const w: Array<(v: IteratorResult<unknown>) => void> = [];
  let prev: ReturnType<typeof gate<void>> | undefined;
  let closed = false;
  return {
    close() {
      closed = true;
      for (const fn of w.splice(0)) fn({ done: true, value: undefined });
    },
    push(value: unknown) {
      const h = gate<void>();
      const fn = w.shift();
      if (fn) {
        prev = h;
        fn({ done: false, value });
      } else q.push({ value, h });
      return h.promise;
    },
    stream: {
      [Symbol.asyncIterator]: () => ({
        next: () => {
          prev?.resolve();
          if (closed) return Promise.resolve({ done: true as const, value: undefined });
          const e = q.shift();
          if (e !== undefined) {
            prev = e.h;
            return Promise.resolve({ done: false as const, value: e.value });
          }
          return new Promise<IteratorResult<unknown>>((r) => w.push(r));
        },
      }),
    },
  };
}

type Policy = ProviderAdapter.ProviderAdapterRuntimePolicy;
type Rules = ReturnType<typeof openCodePermissionRules>;
const policyOf = (runtimeMode: Policy["runtimeMode"], ov: Partial<Policy> = {}) =>
  ProviderAdapter.ProviderAdapterRuntimePolicy.make({
    runtimeMode,
    interactionMode: "default",
    cwd: null,
    ...ov,
  });
const permAction = (rules: Rules, p: string) =>
  rules.findLast((r) => r.permission === "*" || r.permission === p)?.action;
const checkPerms = (rules: Rules, exp: Record<string, string>) => {
  for (const [p, a] of Object.entries(exp)) assert.equal(permAction(rules, p), a, p);
};
const skillAction = (rules: Rules, s: string) =>
  rules.findLast(
    (r) =>
      (r.permission === "*" || r.permission === "skill") && (r.pattern === "*" || r.pattern === s),
  )?.action;
const asstTexts = (h: AdapterHarness.AdapterHarness, tid?: ProviderTurnId) =>
  h
    .turnItems()
    .flatMap((i) =>
      i.type === "assistant_message" && (!tid || i.providerTurnId === tid) ? [i.text] : [],
    );
const isErrSess = (e: { providerSession: { status: string } }) =>
  e.providerSession.status === "error";

const setUserTools = Effect.fn("setUserTools")(function* (
  threadId: ThreadId,
  tools: Partial<McpProviderSessionTools>,
) {
  yield* (yield* McpProviderSessions.McpProviderSessions).set({
    environmentId: EnvironmentId.make("environment-opencode-test"),
    threadId,
    providerSessionId: `mcp-${threadId}`,
    providerInstanceId: ProviderInstanceId.make("opencode-test"),
    endpoint: "http://t3.invalid/mcp",
    authorizationHeader: "Bearer test",
    browserToolsAvailable: false,
    tools: { ...EMPTY_MCP_PROVIDER_SESSION_TOOLS, ...tools },
  });
});

const pTurn = (
  id: string,
  ordinal: number,
  nativeId: string | null,
): OrchestrationV2ProviderTurn => ({
  id: ProviderTurnId.make(id),
  providerThreadId: ProviderThreadId.make("provider-thread:opencode-test"),
  nodeId: NodeId.make(`node:${id}`),
  runAttemptId: null,
  nativeTurnRef:
    nativeId === null ? null : { driver: OPENCODE_PROVIDER, nativeId, strength: "weak" },
  ordinal,
  status: "completed",
  startedAt: null,
  completedAt: null,
});

const ev = {
  status: (type: "busy" | "idle", sessionID = "root") => ({
    type: "session.status",
    properties: { sessionID, status: { type } },
  }),
  idle: (sessionID = "root") => ({ type: "session.idle", properties: { sessionID } }),
  compacted: (sessionID = "root") => ({ type: "session.compacted", properties: { sessionID } }),
  error: (name: string, data: Record<string, unknown>, sessionID = "root") => ({
    type: "session.error",
    properties: { sessionID, error: { name, data } },
  }),
  user: (id: string, sessionID = "root", created = 1) => ({
    type: "message.updated",
    properties: { sessionID, info: { id, sessionID, role: "user", time: { created } } },
  }),
  asst: (id: string, sessionID = "root", parentID?: string, completed?: number, created = 1) => ({
    type: "message.updated",
    properties: {
      sessionID,
      info: {
        id,
        sessionID,
        role: "assistant",
        ...(parentID ? { parentID } : {}),
        time: { created, ...(completed !== undefined ? { completed } : {}) },
      },
    },
  }),
  text: (
    id: string,
    messageID: string,
    text: string,
    sessionID = "root",
    extra: Record<string, unknown> = {},
  ) => ({
    type: "message.part.updated",
    properties: { sessionID, part: { id, sessionID, messageID, type: "text", text, ...extra } },
  }),
  tool: (
    callID: string,
    tool: string,
    state: Record<string, unknown>,
    sessionID = "root",
    messageID = "msg_root_assistant",
    id = `part-${callID}`,
  ) => ({
    type: "message.part.updated",
    properties: {
      sessionID,
      part: { id, sessionID, messageID, type: "tool", callID, tool, state },
    },
  }),
  doneTool: (
    id: string,
    tool: string,
    input: Record<string, unknown>,
    output: string,
    title = tool,
  ) =>
    ev.tool(
      `call-${id}`,
      tool,
      { status: "completed", input, output, title, metadata: {}, time: { start: 1, end: 2 } },
      "root",
      "asst-msg",
      `part-${id}`,
    ),
  task: (
    id: string,
    status: "running" | "completed",
    child: string,
    o: { sid?: string; bg?: boolean; taskId?: string; out?: string; msg?: string } = {},
  ) =>
    ev.tool(
      `call_${id}`,
      "task",
      {
        status,
        input: {
          description: "Explore",
          prompt: "look",
          subagent_type: "general",
          ...(o.taskId ? { task_id: o.taskId } : {}),
        },
        title: "Explore",
        metadata: {
          parentSessionId: o.sid ?? "root",
          sessionId: child,
          ...(o.bg ? { background: true } : {}),
        },
        time: { start: 3, ...(status === "completed" ? { end: 4 } : {}) },
        ...(status === "completed" ? { output: o.out ?? "done" } : {}),
      },
      o.sid ?? "root",
      o.msg ?? "msg_root_assistant",
      id,
    ),
  step: (
    id: string,
    messageID = "assistant",
    tokens: Record<string, unknown> = {
      input: 10,
      output: 5,
      reasoning: 2,
      cache: { read: 3, write: 4 },
    },
  ) => ({
    type: "message.part.updated",
    properties: {
      part: {
        type: "step-finish",
        id,
        sessionID: "root",
        messageID,
        reason: "stop",
        cost: 0.01,
        tokens,
      },
    },
  }),
  created: (id: string, parentID = "root") => ({
    type: "session.created",
    properties: { sessionID: id, info: { id, parentID, time: { created: 2, updated: 2 } } },
  }),
  perm: (id: string, sessionID = "root", tool?: { messageID: string; callID: string }) => ({
    type: "permission.asked",
    properties: {
      id,
      sessionID,
      permission: "external_directory",
      patterns: ["/outside/*"],
      always: [],
      metadata: {},
      ...(tool ? { tool } : {}),
    },
  }),
  question: (id: string, sessionID = "root", extra: Record<string, unknown> = {}) => ({
    type: "question.asked",
    properties: {
      id,
      sessionID,
      questions: [
        {
          header: "Drinks",
          question: "Which?",
          options: [
            { label: "Tea", description: "Hot" },
            { label: "Water", description: "Cold" },
          ],
          ...extra,
        },
      ],
    },
  }),
};

const limitCatalog = (
  limit: { context: number; output: number } | null = { context: 200_000, output: 8_000 },
) => ({
  list: async () =>
    ok({
      all: [{ id: MODEL.providerID, models: { [MODEL.modelID]: { limit: limit ?? undefined } } }],
    }),
});

const openHarness = Effect.fn("openHarness")(function* (
  opts: {
    suffix?: string;
    sid?: string;
    model?: string;
    options?: ReadonlyArray<ProviderOptionSelection>;
    interactionMode?: Policy["interactionMode"];
    cwd?: string | null;
    exitCode?: Effect.Effect<number>;
    bgCompaction?: boolean | Effect.Effect<boolean>;
    skipEnsure?: boolean;
    host?: Partial<ProviderHost.ProviderHost["Service"]>;
    session?: Record<string, unknown>;
    sdk?: Record<string, Record<string, unknown>>;
  } = {},
) {
  const suffix = opts.suffix ?? "test";
  const sid = opts.sid ?? "root";
  const cwd = opts.cwd === undefined ? "/workspace" : opts.cwd;
  const nativeEvents = asyncEventStream();
  const promptIds: Array<string> = [];
  const offers: Array<ProviderContinuationRequests.ProviderContinuationRequest> = [];
  const client = {
    ...opts.sdk,
    event: {
      subscribe: async (_i?: unknown, o?: { signal?: AbortSignal }) => (
        o?.signal?.addEventListener("abort", () => nativeEvents.close(), { once: true }),
        { stream: nativeEvents.stream }
      ),
    },
    session: {
      create: async () => ok(sess(sid)),
      get: async ({ sessionID }: { sessionID: string }) =>
        ok(sess(sessionID, { directory: cwd ?? undefined })),
      update: async ({ sessionID }: { sessionID: string }) => ok(sess(sessionID)),
      messages: async () => ok([]),
      promptAsync: async (i: { messageID?: string }) => (
        i.messageID && promptIds.push(i.messageID),
        ok(true)
      ),
      abort: async () => ok(true),
      children: async () => ok([]),
      ...opts.session,
    },
  };
  const instanceId = ProviderInstanceId.make(`opencode-${suffix}`);
  const threadId = ThreadId.make(`thread-opencode-${suffix}`);
  const modelSelection = {
    instanceId,
    model: opts.model ?? "anthropic/claude-sonnet",
    options: opts.options ?? [],
  };
  const policy = policyOf("full-access", {
    cwd,
    interactionMode: opts.interactionMode ?? "default",
  });
  const baseHost = yield* ProviderHost.ProviderHost;
  const adapter = yield* makeOpenCodeAdapter({
    instanceId,
    settings: TEST_SETTINGS,
    environment: {},
  }).pipe(
    Effect.provideService(OpenCodeRuntime.OpenCodeRuntime, {
      connectToOpenCodeServer: () =>
        Effect.succeed({
          url: "http://test.invalid",
          version: "1.14.19",
          external: opts.exitCode === undefined,
          exitCode: opts.exitCode ?? null,
        }),
      createOpenCodeSdkClient: () => Effect.succeed(client),
    } as unknown as OpenCodeRuntime.OpenCodeRuntime["Service"]),
    Effect.provideService(ProviderHost.ProviderHost, {
      ...baseHost,
      paths: { ...baseHost.paths, cwd: cwd ?? "/workspace" },
      ...opts.host,
    }),
    Effect.provideService(ProviderContinuationRequests.ProviderContinuationRequests, {
      offer: (o) => Effect.sync(() => void offers.push(o)),
      take: Effect.never,
    }),
  );
  const harness = yield* AdapterHarness.open(adapter, {
    threadId,
    providerSessionId: ProviderSessionId.make(`session-opencode-${suffix}`),
    modelSelection,
    runtimePolicy: policy,
    backgroundCompaction: Effect.isEffect(opts.bgCompaction)
      ? opts.bgCompaction
      : Effect.succeed(opts.bgCompaction ?? false),
  });
  const thread = opts.skipEnsure
    ? undefined
    : yield* harness.ensureThread({
        threadId,
        title: suffix,
        modelSelection,
        runtimePolicy: policy,
      });
  const push = (...events: ReadonlyArray<unknown>) =>
    Effect.forEach(events, (e) => Effect.promise(() => nativeEvents.push(e)), { discard: true });
  return {
    harness,
    thread: thread!,
    session: harness.session,
    nativeEvents,
    push,
    promptIds,
    offers,
    threadId,
    modelSelection,
    policy,
  };
});

const nUser = (id: string, text: string, model = MODEL) => ({
  info: { id, role: "user", time: { created: 1 }, agent: "build", model },
  parts: [{ type: "text", text }],
});
const nAsst = (
  id: string,
  parts: ReadonlyArray<Record<string, unknown>>,
  info: Record<string, unknown> = {},
) => ({ info: { id, role: "assistant", time: { created: 1, completed: 2 }, ...info }, parts });
const BG_SOURCE = [
  nUser("msg-1", "remember the code"),
  nAsst("msg-2", [
    { type: "text", text: "ok" },
    { type: "file", mime: "image/png", url: "data:image/png;base64,AAAA" },
  ]),
  nUser("msg-3", "run the tests"),
  nAsst("msg-4", [{ type: "text", text: "running them" }]),
];
const compactedCopy = (prefix: string, copied: number, keptFrom?: number) => [
  ...BG_SOURCE.slice(0, copied).map(({ info, parts }, i) => ({
    info: { ...info, id: `${prefix}-${i}` },
    parts,
  })),
  {
    info: { id: `${prefix}-compaction`, role: "user", time: { created: 3 }, agent: "build" },
    parts: [
      {
        type: "compaction",
        auto: false,
        ...(keptFrom === undefined ? {} : { tail_start_id: `${prefix}-${keptFrom}` }),
      },
    ],
  },
  nAsst(`${prefix}-summary`, [{ type: "text", text: "summary" }], {
    summary: true,
    finish: "stop",
    tokens: { input: 100, output: 20, reasoning: 0, cache: { read: 0, write: 0 } },
  }),
];

const openBgCompaction = Effect.fn("openBgCompaction")(function* (
  suffix: string,
  fx: {
    source: ReadonlyArray<unknown>;
    copy: ReadonlyArray<unknown>;
    sourceRevert?: boolean;
    copyHasChild?: boolean;
    onCopyAbort?: (sessions: Map<string, ReadonlyArray<unknown>>, id: string) => void;
    onCopyDelete?: () => void;
    duringTurn?: boolean;
    onPrompt?: (
      events: ReturnType<typeof asyncEventStream>,
      part: { text: string; metadata?: unknown },
    ) => Promise<unknown>;
    limit?: { context: number; output: number } | null;
  },
) {
  const [sourceId, copyId] = [`bg-${suffix}`, `bg-${suffix}-copy`];
  const calls = {
    fork: [] as Array<unknown>,
    summarize: [] as Array<unknown>,
    prompt: [] as Array<{ sessionID: string; [k: string]: unknown }>,
    promptAsync: [] as Array<{ sessionID: string }>,
    abort: 0,
  };
  const sessions = new Map<string, ReadonlyArray<unknown>>([
    [sourceId, fx.duringTurn ? fx.source : BG_SOURCE],
    [copyId, fx.copy.slice(0, -2)],
  ]);
  let eventsRef!: ReturnType<typeof asyncEventStream>;
  const ctx = yield* openHarness({
    suffix,
    sid: sourceId,
    bgCompaction: true,
    sdk: {
      config: { get: async () => ok({}) },
      provider: limitCatalog(
        fx.limit === undefined ? { context: 200_000, output: 32_000 } : fx.limit,
      ),
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) =>
        ok(
          sess(
            sessionID,
            sessionID === sourceId && calls.summarize.length > 0 && fx.sourceRevert
              ? { revert: { messageID: "msg-3" } }
              : {},
          ),
        ),
      messages: async ({ sessionID }: { sessionID: string }) => ok(sessions.get(sessionID) ?? []),
      fork: async (i: { sessionID: string; messageID?: string }) => {
        calls.fork.push(i);
        if (calls.summarize.length === 0) return ok(sess(copyId));
        const id = `${sourceId}-fork-${calls.fork.length}`;
        const msgs = (sessions.get(i.sessionID) ?? []) as ReadonlyArray<{ info: { id: string } }>;
        const end = msgs.findIndex((m) => m.info.id === i.messageID);
        sessions.set(
          id,
          (end < 0 ? msgs : msgs.slice(0, end)).map((m, idx) => ({
            ...m,
            info: { ...m.info, id: `${id}-msg-${idx}` },
          })),
        );
        return ok(sess(id));
      },
      delete: async ({ sessionID }: { sessionID: string }) => {
        if (sessionID === copyId) fx.onCopyDelete?.();
        return ok(sessions.delete(sessionID));
      },
      summarize: async (i: unknown) => (
        calls.summarize.push(i),
        sessions.set(copyId, fx.copy),
        ok(true)
      ),
      prompt: async (i: {
        sessionID: string;
        messageID: string;
        parts: ReadonlyArray<{ text: string; metadata?: unknown }>;
      }) => {
        calls.prompt.push(i);
        await fx.onPrompt?.(eventsRef, i.parts[0]!);
        sessions.set(i.sessionID, [
          ...(sessions.get(i.sessionID) ?? []),
          { info: { id: i.messageID, role: "user", time: { created: 4 } }, parts: i.parts },
        ]);
        return ok({});
      },
      promptAsync: async (i: { sessionID: string }) => (calls.promptAsync.push(i), ok(true)),
      abort: async ({ sessionID }: { sessionID: string }) => {
        calls.abort += 1;
        if (sessionID === copyId) fx.onCopyAbort?.(sessions, copyId);
        return ok(true);
      },
      children: async ({ sessionID }: { sessionID: string }) =>
        ok(sessionID === copyId && fx.copyHasChild ? [{ id: "child" }] : []),
    },
  });
  eventsRef = ctx.nativeEvents;
  if (fx.duringTurn) yield* ctx.thread.startTurn("run the tests");
  const prepared = yield* ctx.session.prepareCompaction!({
    providerThread: ctx.thread.currentProviderThread(),
    modelSelection: ctx.modelSelection,
  });
  assert.isNotNull(prepared);
  sessions.set(sourceId, fx.source);
  if (!fx.duringTurn) calls.fork.length = 0;
  const apply = () =>
    ctx.session.applyPreparedCompaction!({
      providerThread: ctx.thread.currentProviderThread(),
      prepared,
      modelSelection: ctx.modelSelection,
    });
  return { ...ctx, calls, copyId, prepared, sessions, sourceId, apply };
});

const openWakeFixture = Effect.fn("openWakeFixture")(function* (
  opts: {
    active?: boolean;
    holdAbort?: boolean;
    failAbort?: boolean;
    ownedExit?: boolean;
    busy?: boolean;
  } = {},
) {
  const aborted: Array<string> = [];
  const replies: Array<unknown> = [];
  const nativeExit = yield* Deferred.make<number>();
  const [routeStarted, routeFinished, abortStarted, abortFinished] = [
    gate<void>(),
    gate<void>(),
    gate<void>(),
    gate<void>(),
  ];
  const stats = { aborting: false, submittedWhileAborting: false, summaries: 0 };
  const sessionScope = yield* Scope.make();
  yield* Effect.addFinalizer(() => Scope.close(sessionScope, Exit.void));

  const ctx = yield* openHarness({
    suffix: "root-background-wake",
    ...(opts.ownedExit ? { exitCode: Deferred.await(nativeExit) } : {}),
    sdk: {
      permission: { reply: async (i: unknown) => (replies.push(i), ok(true)) },
      question: { reply: async (i: unknown) => (replies.push(i), ok(true)) },
    },
    session: {
      get: async ({ sessionID }: { sessionID: string }) => {
        if (sessionID === "ses_unrelated" || sessionID === "ses_replay_child") {
          routeStarted.resolve();
          await routeFinished.promise;
        }
        return ok(sess(sessionID, sessionID === "ses_held_child" ? { parentID: "root" } : {}));
      },
      summarize: async () => ((stats.summaries += 1), ok(true)),
      promptAsync: async ({ messageID }: { messageID: string }) => (
        (stats.submittedWhileAborting ||= stats.aborting),
        ctx.promptIds.push(messageID),
        ok(true)
      ),
      children: async ({ sessionID }: { sessionID: string }) =>
        ok(sessionID === "root" ? [{ id: "ses_descendant" }] : []),
      abort: async ({ sessionID }: { sessionID: string }) => {
        aborted.push(sessionID);
        if (sessionID === "root" && opts.holdAbort) {
          stats.aborting = true;
          abortStarted.resolve();
          await abortFinished.promise;
          stats.aborting = false;
          if (opts.failAbort) throw new Error("root abort failed");
        }
        return ok(true);
      },
    },
  }).pipe(Effect.provideService(Scope.Scope, sessionScope));

  const initialTurn = yield* ctx.thread.startTurn("hello");
  yield* ctx.push(ev.user(ctx.promptIds[0]!), ev.status("busy"));
  if (!opts.active) {
    yield* ctx.push(ev.status("idle"));
    yield* initialTurn.awaitTerminal();
  }
  yield* ctx.push(
    ev.user("msg_background_result"),
    ev.text(
      "prt_result",
      "msg_background_result",
      '<task id="ses_child" state="completed">\n<summary>Done</summary>\n<task_result>\nCHILD_OK\n</task_result>\n</task>',
      "root",
      { synthetic: true },
    ),
  );
  if (opts.busy !== false) {
    yield* ctx.push(ev.status("busy"));
    assert.equal(ctx.offers.length, opts.active ? 0 : 1);
  }
  return {
    ...ctx,
    aborted,
    replies,
    nativeExit,
    routeStarted,
    routeFinished,
    abortStarted,
    abortFinished,
    sessionScope,
    stats,
    pushWakeOutput: () =>
      ctx.push(
        ev.asst("msg_wake_assistant", "root", "msg_background_result", undefined, 2),
        ev.text("prt_wake", "msg_wake_assistant", "WAKE_OK", "root", {
          time: { start: 2, end: 3 },
        }),
        ev.asst("msg_wake_assistant", "root", "msg_background_result", 3, 2),
      ),
    stopSettled: () =>
      ctx.session.interruptTurn({
        providerThread: ctx.thread.currentProviderThread(),
        providerTurnId: ProviderTurnId.make("provider-turn:settled"),
        requestRuntimeRestart: true,
      }),
    cancelOffer: () => ctx.offers[0]!.onRunEndedWithoutStarting!(),
    dispatchOffer: () => ctx.offers[0]!.dispatchIfCurrent!(Effect.succeed("run")),
    startContinuation: (o: AdapterHarness.StartTurnOptions = {}) =>
      ctx.thread.startTurn("", { createdBy: "agent", creationSource: "provider", ...o }),
  };
});

it.layer(testLayer)("OpenCodeAdapter", (it) => {
  it.effect.each([
    ["empty", "prompt"],
    ["unsupported", "command"],
    ["supported", "command"],
    ["unknown", "prompt"],
    ["failure", "prompt"],
    ["unset", "prompt"],
    ["unset", "resume"],
  ] as const)("normalizes reasoning variants for %s inventory at %s dispatch", ([kind, request]) =>
    Effect.gen(function* () {
      const inputs: Array<Record<string, unknown>> = [];
      let invCalls = 0;
      const receive = async (i: Record<string, unknown>) => (inputs.push(i), ok(true));
      const { thread, session, modelSelection, policy } = yield* openHarness({
        suffix: `variant-${kind}-${request}`,
        model: "opencode/big-pickle",
        options: [
          ...(kind === "unset" ? [] : [{ id: "variant", value: "medium" }]),
          { id: "agent", value: "plan" },
        ],
        sdk: {
          provider: {
            list: async () => {
              invCalls++;
              if (kind === "failure") throw new Error("inventory unavailable");
              const variants =
                kind === "supported" ? { medium: {} } : kind === "unsupported" ? { high: {} } : {};
              return ok({
                all: [
                  {
                    id: "opencode",
                    models:
                      kind === "unknown" ? {} : { "big-pickle": { id: "big-pickle", variants } },
                  },
                ],
              });
            },
          },
          command: { list: async () => ok([{ name: "review" }]) },
        },
        session: { promptAsync: receive, command: receive },
      });
      if (request === "resume") {
        yield* session.resumeTurn!({
          appThread: thread.appThread,
          threadId: thread.threadId,
          runId: RunId.make(`run:${thread.threadId}:1`),
          runOrdinal: 1,
          providerTurnOrdinal: 1,
          attemptId: RunAttemptId.make(`attempt:${thread.threadId}:1`),
          rootNodeId: NodeId.make(`node:${thread.threadId}:1`),
          providerThread: thread.currentProviderThread(),
          messageId: MessageId.make(`message:${thread.threadId}:1`),
          modelSelection,
          runtimePolicy: policy,
        });
      } else yield* thread.startTurn(request === "command" ? "/review staged changes" : "hello");
      const p = inputs[0]!;
      assert.equal(inputs.length, 1);
      assert.equal(p.agent, "plan");
      if (request === "resume") assert.deepEqual(p.parts, []);
      if (kind === "supported" || kind === "unknown" || kind === "failure")
        assert.equal(p.variant, "medium");
      else assert.isFalse(Object.hasOwn(p, "variant"));
      if (request !== "command") {
        assert.equal(
          String(p.system).includes("with medium reasoning effort"),
          Object.hasOwn(p, "variant"),
        );
      }
      if (kind === "unset") assert.equal(invCalls, 0);
    }),
  );

  it.effect.each(["busy", "output"] as const)(
    "shows OpenCode's retry while it waits, and settles it on the next %s",
    (recovery) =>
      Effect.gen(function* () {
        const { harness, thread, push, promptIds } = yield* openHarness({
          suffix: `retry-${recovery}`,
        });
        const turn = yield* thread.startTurn("hello");
        const now = DateTime.toEpochMillis(yield* DateTime.now);
        yield* push(ev.user(promptIds[0]!), ev.status("busy"), {
          type: "session.status",
          properties: {
            sessionID: "root",
            status: {
              type: "retry",
              attempt: 2,
              message: "Provider is overloaded",
              next: now + 4_000,
            },
          },
        });
        if (recovery === "busy") yield* push(ev.status("busy"));
        yield* push(
          ev.asst("msg_answer", "root", promptIds[0]!, undefined, 2),
          ev.text("prt_answer", "msg_answer", "Recovered answer", "root", { time: { start: 2 } }),
          ev.asst("msg_answer", "root", promptIds[0]!, 3, 2),
          ev.status("idle"),
        );
        assert.equal((yield* turn.awaitTerminal()).status, "completed");

        const events = harness.events();
        const retries = events.flatMap((event) =>
          event.type === "turn_item.updated" && event.turnItem.type === "error"
            ? [event.turnItem]
            : [],
        );
        assert.deepEqual(
          retries.map((item) => item.status),
          ["running", "completed"],
        );
        // The row settles once OpenCode works again, not when the turn ends.
        const settledAt = events.findIndex(
          (event) =>
            event.type === "turn_item.updated" &&
            event.turnItem.type === "error" &&
            event.turnItem.status === "completed",
        );
        const answeredAt = events.findIndex(
          (event) =>
            event.type === "turn_item.updated" && event.turnItem.type === "assistant_message",
        );
        assert.isAbove(answeredAt, -1);
        assert.isBelow(settledAt, answeredAt);
        assert.deepEqual(retries[0]?.retry, { attempt: 2, maxAttempts: null, retryDelayMs: 4_000 });
        assert.equal(retries[0]?.failure.message, "Provider is overloaded.");
      }),
  );

  it.effect("ends the turn with a usage limit when OpenCode's free limit is reached", () =>
    Effect.gen(function* () {
      const aborted: Array<string> = [];
      const ctx = yield* openHarness({
        suffix: "free-limit",
        session: {
          abort: async ({ sessionID }: { sessionID: string }) => {
            aborted.push(sessionID);
            await ctx.nativeEvents.push(ev.status("idle"));
            return ok(true);
          },
        },
      });
      const turn = yield* ctx.thread.startTurn("hello");
      const next = DateTime.toEpochMillis(yield* DateTime.now) + 10 * 60 * 60 * 1_000;
      yield* ctx.push(ev.user(ctx.promptIds[0]!), {
        type: "session.status",
        properties: {
          sessionID: "root",
          status: {
            type: "retry",
            attempt: 1,
            message: "Free usage exceeded, subscribe to Go",
            action: {
              reason: "free_tier_limit",
              provider: "opencode",
              title: "Free limit reached",
              message: "Subscribe to OpenCode Go to keep going.",
              label: "Subscribe",
              link: "https://opencode.ai/go",
            },
            next,
          },
        },
      });
      const terminal = yield* turn.awaitTerminal();
      // OpenCode would otherwise retry hours later, unasked.
      assert.deepEqual(aborted, ["root"]);
      assert.equal(terminal.status, "failed");
      assert.equal(terminal.failure?.class, "usage_limit");
      assert.equal(terminal.failure?.resetAt, DateTime.formatIso(DateTime.makeUnsafe(next)));
      assert.equal(
        terminal.failure?.message,
        "OpenCode's free limit is reached. Switch to another provider to keep working now, or upgrade at https://opencode.ai/go.",
      );
    }),
  );

  it.effect.each(["full-access", "approval-required"] as const)(
    "answers OpenCode's doom-loop ask, which skips session rules, only when approvals are off (%s)",
    (runtimeMode) =>
      Effect.gen(function* () {
        const replies: Array<unknown> = [];
        const bothReplied = gate<void>();
        const { thread, push } = yield* openHarness({
          suffix: `doom-loop-${runtimeMode}`,
          session: {
            get: async ({ sessionID }: { sessionID: string }) =>
              ok(
                sessionID === "root"
                  ? sess(sessionID, { directory: "/workspace" })
                  : sess(sessionID, { parentID: "root" }),
              ),
          },
          sdk: {
            permission: {
              reply: async (i: unknown) => {
                if (replies.push(i) === 2) bothReplied.resolve();
                return ok(true);
              },
            },
          },
        });
        const turn = yield* thread.startTurn("hello", {
          runtimePolicy: policyOf(runtimeMode, { cwd: "/workspace" }),
        });
        const doomLoop = (id: string, sessionID: string, pattern: string) => ({
          type: "permission.asked",
          properties: {
            id,
            sessionID,
            permission: "doom_loop",
            patterns: [pattern],
            always: [pattern],
            metadata: {},
          },
        });
        yield* push(doomLoop("per_doom", "root", "t3-code_task_status"));
        // A task child's ask belongs to the root turn's policy.
        if (runtimeMode === "full-access")
          yield* push(doomLoop("per_child_doom", "ses_child", "read"));
        yield* push({
          type: "question.asked",
          properties: {
            id: "question",
            sessionID: "root",
            questions: [{ header: "Next", question: "Next?", options: [] }],
          },
        });
        const request = yield* turn.awaitRequest();
        if (runtimeMode === "full-access") {
          yield* wait(bothReplied);
          // Once, not always: OpenCode keeps "always" grants for every session of the server.
          assert.deepEqual(replies, [
            { requestID: "per_doom", reply: "once" },
            { requestID: "per_child_doom", reply: "once" },
          ]);
          assert.equal(request.kind, "user_input", "the guard never surfaces");
          return;
        }
        // Supervised keeps the guard: a person is there to approve another identical call.
        assert.equal(request.kind, "command");
      }),
  );

  const DECLINED = "Continue without it, or ask the user how to proceed.";
  it.effect.each([
    ["decline", "Use rg instead", false, [{ reply: "reject", message: "Use rg instead" }]],
    ["decline", undefined, false, [{ reply: "reject", message: DECLINED }]],
    ["cancel", undefined, false, [{ reply: "reject" }]],
    // OpenCode's reject also drops the session's other pending asks; only the target is answered.
    ["decline", "Use rg instead", true, [{ reply: "reject", message: "Use rg instead" }]],
    ["decline", undefined, true, [{ reply: "reject", message: DECLINED }]],
    ["cancel", undefined, true, [{ reply: "reject" }]],
  ] as const)(
    "a %s with feedback %s (pending sibling: %s) reaches the model as OpenCode's rejection message",
    ([decision, feedback, sibling, expected]) =>
      Effect.gen(function* () {
        const replies: Array<unknown> = [];
        const pendingAsks = new Set<string>();
        const { harness, thread, push } = yield* openHarness({
          suffix: `decline-${decision}-${feedback === undefined ? "plain" : "feedback"}-${sibling}`,
          sdk: {
            permission: {
              // Like OpenCode 1.x: an unknown id is NotFound, and a reject drops every pending ask
              // of the session.
              reply: async (i: { requestID: string; reply: string }) => {
                if (!pendingAsks.has(i.requestID)) {
                  throw new Error(`PermissionNotFoundError: ${i.requestID}`);
                }
                replies.push(i);
                if (i.reply === "reject") pendingAsks.clear();
                else pendingAsks.delete(i.requestID);
                return ok(true);
              },
            },
          },
        });
        const turn = yield* thread.startTurn("hello", {
          runtimePolicy: policyOf("approval-required", { cwd: "/workspace" }),
        });
        const ask = (id: string, command: string) => {
          pendingAsks.add(id);
          return push({
            type: "permission.asked",
            properties: {
              id,
              sessionID: "root",
              permission: "bash",
              patterns: [command],
              always: ["rm *"],
              metadata: {},
            },
          });
        };
        yield* ask("per_bash", "rm -rf build");
        if (sibling) yield* ask("per_sibling", "rm -rf dist");
        yield* harness.awaitMatchingEvent(
          () => harness.requests().length >= (sibling ? 2 : 1),
          "every approval surfaced",
        );
        const request = harness.requests()[0]!;
        assert.deepInclude(request.responseCapability, { type: "live", supportsFeedback: true });
        yield* turn.respond({
          requestId: request.id,
          decision,
          ...(feedback === undefined ? {} : { feedback }),
        });
        assert.deepEqual(
          replies,
          expected.map((reply) => ({ requestID: "per_bash", ...reply })),
        );
      }),
  );

  it.effect("a declined doom-loop guard stops the run and leaves a redirect for the next run", () =>
    Effect.gen(function* () {
      const replies: Array<unknown> = [];
      const { thread, push, promptIds } = yield* openHarness({
        suffix: "doom-loop-decline",
        sdk: { permission: { reply: async (i: unknown) => (replies.push(i), ok(true)) } },
      });
      const turn = yield* thread.startTurn("hello", {
        runtimePolicy: policyOf("approval-required", { cwd: "/workspace" }),
      });
      yield* push({
        type: "permission.asked",
        properties: {
          id: "per_doom",
          sessionID: "root",
          permission: "doom_loop",
          patterns: ["t3-code_task_status"],
          always: ["t3-code_task_status"],
          metadata: {},
        },
      });
      const request = yield* turn.awaitRequest();
      // OpenCode ends the run on any doom-loop rejection, so a message there never reaches the model.
      assert.notProperty(request.responseCapability, "supportsFeedback");
      yield* turn.respond({ requestId: request.id, decision: "decline" });
      assert.deepEqual(replies, [{ requestID: "per_doom", reply: "reject" }]);
      const providerTurnId = request.providerTurnId;
      if (providerTurnId === null) throw new Error("Approval has no turn");
      const steer = yield* turn
        .steer("Stop polling and write the report", {
          messageId: MessageId.make("message-opencode-redirect"),
          providerTurnId,
        })
        .pipe(Effect.flip);
      assert.equal(steer._tag, "ProviderAdapterSteerDeclinedError");
      assert.equal(promptIds.length, 1, "the redirect is not sent into the stopping run");
      yield* push(
        ev.error("UnknownError", {
          message: "The user rejected permission to use this specific tool call.",
        }),
      );
      assert.deepInclude(yield* turn.awaitTerminal(), { status: "interrupted", failure: null });
    }),
  );

  it.effect("an MCP tool approval names the tool and its arguments, not the wildcard", () =>
    Effect.gen(function* () {
      const { harness, thread, push } = yield* openHarness({ suffix: "mcp-approval" });
      yield* thread.startTurn("hello");
      yield* push(
        ev.tool(
          "mcp-call",
          "t3-code_task_get",
          { status: "pending", input: {}, raw: "" },
          "root",
          "assistant",
          "mcp-part",
        ),
        {
          type: "permission.asked",
          properties: {
            id: "request",
            sessionID: "root",
            permission: "t3-code_task_get",
            patterns: ["*"],
            always: ["*"],
            metadata: {},
            tool: { messageID: "assistant", callID: "mcp-call" },
          },
        },
        ev.tool(
          "mcp-call",
          "t3-code_task_get",
          {
            status: "running",
            input: { id: "task-1" },
            title: "task_get",
            metadata: {},
            time: { start: 1 },
          },
          "root",
          "assistant",
          "mcp-part",
        ),
      );
      const prompts = () =>
        harness
          .eventsOf("turn_item.updated")
          .flatMap((e) => (e.turnItem.type === "approval_request" ? [e.turnItem.prompt] : []));
      yield* harness.awaitMatchingEvent(() => prompts().length >= 2, "approval refreshed");
      // OpenCode asks before the part carries its arguments; the waiting card gains them.
      assert.deepEqual(prompts().slice(0, 2), ["t3-code_task_get", "t3-code_task_get\nid: task-1"]);
    }),
  );

  it.effect.each([true, false])(
    "sends the orchestration block in the system prompt only when wanted (%s)",
    (orchestrationInstructions) =>
      Effect.gen(function* () {
        const suffix = `orchestration-${orchestrationInstructions}`;
        const threadId = ThreadId.make(`thread-opencode-${suffix}`);
        const mcpSessions = yield* McpProviderSessions.McpProviderSessions;
        yield* mcpSessions.set({
          environmentId: EnvironmentId.make("environment-opencode"),
          threadId,
          providerSessionId: `mcp-session-${suffix}`,
          providerInstanceId: ProviderInstanceId.make(`opencode-${suffix}`),
          endpoint: "http://127.0.0.1:43123/mcp",
          authorizationHeader: "Bearer secret-opencode-token",
          browserToolsAvailable: true,
          orchestrationInstructions,
        });
        yield* Effect.addFinalizer(() => mcpSessions.clear(threadId));
        const prompted = gate<{ readonly system?: string }>();
        let mcpAdded = false;
        const { thread } = yield* openHarness({
          suffix,
          // An owned server, so the t3-code MCP server is added.
          exitCode: Effect.never,
          sdk: { mcp: { add: async () => ((mcpAdded = true), ok({})) } },
          session: {
            promptAsync: async (i: { readonly system?: string }) => (prompted.resolve(i), ok(true)),
          },
        });
        yield* thread.startTurn("hello");
        const { system } = yield* wait(prompted);

        assert.isTrue(mcpAdded);
        assert.include(system ?? "", "<runtime_info>");
        if (orchestrationInstructions) assert.include(system ?? "", "Cue orchestration");
        else assert.notInclude(system ?? "", "Cue orchestration");
      }),
  );

  it.effect.each([
    [
      { message: "provider says no", statusCode: 503, responseBody: "<title>Unavailable</title>" },
      // Cue wraps the provider's words in its plain-language sentence.
      "OpenCode reported an error: provider says no. Send the message again.",
      undefined,
    ],
    [
      {
        message: "<none>",
        statusCode: 503,
        responseBody: "<title>https://user:secret@example.com/error?token=secret</title>",
      },
      "OpenCode reported an error: https://example.com/error (HTTP 503). Send the message again.",
      undefined,
    ],
    [
      { message: "Provider rejected request", statusCode: 429, isRetryable: true },
      "OpenCode usage limit reached (provider rejected request). Switch to another model or provider to keep working now.",
      "usage_limit",
    ],
  ] as const)(
    "reports sanitized and classified APIError failures (%s)",
    ([data, expected, failureClass]) =>
      Effect.gen(function* () {
        const { harness, thread, push } = yield* openHarness({ suffix: "provider-error" });
        const turn = yield* thread.startTurn("hello");
        yield* push(ev.error("APIError", data));
        const terminal = yield* turn.awaitTerminal();
        assert.equal(terminal.status, "failed");
        assert.strictEqual(
          harness.eventsOf("provider_session.updated").at(-1)?.providerSession.lastError,
          expected,
        );
        assert.strictEqual(terminal.failure?.message, expected);
        if (failureClass !== undefined) assert.equal(terminal.failure?.class, failureClass);
      }),
  );

  it.effect(
    "sends a streaming part's running node once per change, keeping every text update",
    () =>
      Effect.gen(function* () {
        const { harness, thread, push, promptIds } = yield* openHarness({ suffix: "delta-nodes" });
        const turn = yield* thread.startTurn("hello");
        const prompt = promptIds[0]!;
        const part = (id: string, text: string, start: number) => ({
          type: "message.part.updated",
          properties: {
            sessionID: "root",
            part: {
              id,
              sessionID: "root",
              messageID: "msg_a",
              type: id === "r" ? "reasoning" : "text",
              text,
              time: { start },
            },
          },
        });
        const delta = (partID: string, text: string) => ({
          type: "message.part.delta",
          properties: { sessionID: "root", messageID: "msg_a", partID, field: "text", delta: text },
        });
        yield* push(ev.user(prompt), ev.status("busy"), ev.asst("msg_a", "root", prompt));
        yield* push(part("r", "a", 2), delta("r", "b"), part("r", "ab", 5), part("t", "x", 3));
        yield* push(delta("r", "c"), delta("t", "y"), delta("t", "z"));
        yield* push(ev.asst("msg_a", "root", prompt, 9), delta("t", "!"), delta("t", "?"));
        yield* push(ev.status("idle"));
        yield* turn.awaitTerminal();

        assert.deepEqual(
          harness
            .eventsOf("node.updated")
            .map((e) => e.node)
            .filter((n) => n.kind === "reasoning" || n.kind === "assistant_message")
            .map(
              (n) =>
                `${n.nativeItemRef?.nativeId} ${n.status} ${DateTime.toEpochMillis(n.startedAt!)}`,
            ),
          [
            "r running 2",
            "r running 5",
            "t running 3",
            "r running 5",
            "t running 3",
            "r completed 5",
            "t completed 3",
            "t running 3",
            "r completed 5",
            "t completed 3",
          ],
        );
        assert.deepEqual(
          harness
            .eventsOf("turn_item.updated")
            .flatMap(({ turnItem: i }) =>
              i.type === "reasoning" || i.type === "assistant_message"
                ? [`${i.type} ${i.text} ${i.status}`]
                : [],
            ),
          [
            "reasoning a running",
            "reasoning ab running",
            "reasoning ab running",
            "assistant_message x running",
            "reasoning abc running",
            "assistant_message xy running",
            "assistant_message xyz running",
            "reasoning abc completed",
            "assistant_message xyz completed",
            "assistant_message xyz! running",
            "assistant_message xyz!? running",
            "reasoning abc completed",
            "assistant_message xyz!? completed",
          ],
        );
      }),
  );

  it.effect("publishes a streaming part's running text once per window, not once per delta", () =>
    Effect.gen(function* () {
      const { harness, thread, push, promptIds } = yield* openHarness({ suffix: "delta-window" });
      const turn = yield* thread.startTurn("hello");
      const prompt = promptIds[0]!;
      const delta = (text: string) => ({
        type: "message.part.delta",
        properties: {
          sessionID: "root",
          messageID: "msg_a",
          partID: "t",
          field: "text",
          delta: text,
        },
      });
      // A build touching watched files interleaves notifications that emit nothing.
      const watcher = {
        type: "file.watcher.updated",
        properties: { file: "/repo/src/index.ts", event: "change" },
      };
      const burst = (count: number) =>
        push(...Array.from({ length: count }, () => [delta("chunk "), watcher]).flat());
      const running = (text: string) =>
        harness.awaitEventOf(
          "turn_item.updated",
          ({ turnItem: i }) => i.type === "assistant_message" && i.text === text,
        );
      yield* push(ev.user(prompt), ev.status("busy"), ev.asst("msg_a", "root", prompt));
      yield* push(ev.text("t", "msg_a", "a", "root", { time: { start: 3 } }));
      yield* burst(200);
      yield* TestClock.adjust("50 millis");
      yield* running(`a${"chunk ".repeat(200)}`);
      // A quiet window lets the flusher exit; the next burst starts another.
      yield* TestClock.adjust("50 millis");
      yield* burst(200);
      yield* TestClock.adjust("50 millis");
      yield* running(`a${"chunk ".repeat(400)}`);
      yield* burst(100);
      yield* push(ev.status("idle"));
      yield* turn.awaitTerminal();
      yield* TestClock.adjust("200 millis");

      const items = harness
        .eventsOf("turn_item.updated")
        .flatMap(({ turnItem: i }) => (i.type === "assistant_message" ? [i] : []));
      const messages = harness.eventsOf("message.updated").map((e) => e.message);
      const full = `a${"chunk ".repeat(500)}`;
      assert.deepEqual(
        items.map((i) => [i.status, i.text.length]),
        [
          ["running", 1],
          ["running", 1 + 6 * 200],
          ["running", 1 + 6 * 400],
          ["running", full.length],
          ["completed", full.length],
        ],
        "coalesced running text snapshots",
      );
      assert.deepEqual(
        messages.map((m) => [m.streaming, m.text]),
        items.map((i) => [i.status === "running", i.text]),
      );
      assert.equal(items.at(-1)?.text, full);
    }),
  );

  it.effect(
    "surfaces usage-limit retries with their reset time and keeps them on terminal failure",
    () =>
      Effect.gen(function* () {
        const { harness, thread, push, promptIds } = yield* openHarness({
          suffix: "usage-limit-retry",
        });
        const freeTierMessage =
          "You've used today's free messages. They reset at Dec 19, 2026, 10:21 PM.";
        const retryEvent = (
          message: string,
          next: number,
          attempt: number,
          action?: Record<string, string>,
        ) => ({
          type: "session.status",
          properties: {
            sessionID: "root",
            status: { type: "retry", attempt, message, next, action },
          },
        });
        const turn = yield* thread.startTurn("hello");
        const next = DateTime.toEpochMillis(yield* DateTime.now) + 3_600_000;
        yield* push(
          ev.user(promptIds[0]!),
          ev.status("busy"),
          retryEvent(freeTierMessage, next, 2),
        );
        const runningEvent = yield* harness.awaitEventOf(
          "turn_item.updated",
          (event) => event.turnItem.type === "error" && event.turnItem.status === "running",
        );
        const running =
          runningEvent.turnItem.type === "error"
            ? runningEvent.turnItem
            : assert.fail("expected running error turn item");
        assert.equal(running.status, "running");
        assert.equal(running.failure.class, "usage_limit");
        assert.equal(running.failure.message, freeTierMessage);
        assert.isUndefined(running.failure.resetAt);
        assert.equal(running.retry?.attempt, 2);
        assert.isAbove(running.retry?.retryDelayMs ?? 0, 3_500_000);

        yield* push(ev.text("part-recovered", "msg-assistant", "Recovered"));
        const recoveredEvent = yield* harness.awaitEventOf(
          "turn_item.updated",
          (event) => event.turnItem.type === "error" && event.turnItem.status === "completed",
        );
        const recovered =
          recoveredEvent.turnItem.type === "error"
            ? recoveredEvent.turnItem
            : assert.fail("expected completed error turn item");
        assert.equal(recovered.id, running.id);
        yield* push(ev.status("idle"));
        assert.equal((yield* turn.awaitTerminal()).status, "completed");

        const failedTurn = yield* thread.startTurn("second");
        const expectedRetryResetAt = "2026-12-19T22:21:00.000Z";
        yield* push(
          ev.user(promptIds[1]!),
          ev.status("busy"),
          ev.text("part-before-retry", "msg-before", "Starting"),
          retryEvent("You've hit your session limit · Resets at 2026-12-19T21:00:00Z", next, 1),
          retryEvent(
            "You've hit your session limit · Resets at 2026-12-19T16:21:00-06:00",
            next,
            2,
          ),
          retryEvent("Rate limit exceeded", next, 3),
          ev.text("part-empty", "msg-retry", ""),
          ev.error("APIError", { message: "Rate limit exceeded" }),
        );
        const terminal = yield* failedTurn.awaitTerminal();
        assert.equal(terminal.status, "failed");
        if (terminal.status === "failed") {
          assert.equal(terminal.failure.class, "usage_limit");
          assert.equal(terminal.failure.resetAt, expectedRetryResetAt);
          assert.equal(terminal.retry?.attempt, 3);
          assert.isDefined(terminal.retryStartedAt);
        }
        const failedEvent = yield* harness.awaitEventOf(
          "turn_item.updated",
          (event) => event.turnItem.type === "error" && event.turnItem.status === "failed",
        );
        const failed =
          failedEvent.turnItem.type === "error"
            ? failedEvent.turnItem
            : assert.fail("expected failed error turn item");
        assert.equal(failed.retry?.attempt, 3);
        assert.equal(failed.failure.resetAt, expectedRetryResetAt);

        const goTurn = yield* thread.startTurn("third");
        const goMessage = "Usage limit reached. It will reset in 1 hour.";
        yield* push(
          ev.user(promptIds[2]!),
          ev.status("busy"),
          retryEvent(goMessage, DateTime.toEpochMillis(yield* DateTime.now) + 60_000, 1, {
            reason: "account_rate_limit",
            provider: "opencode-go",
            title: "Go limit reached",
            message: goMessage,
            label: "open settings",
          }),
          ev.error("UnknownError", { message: "too_many_requests" }),
        );
        const goTerminal = yield* goTurn.awaitTerminal();
        assert.equal(goTerminal.status, "failed");
        if (goTerminal.status === "failed") {
          assert.equal(goTerminal.failure.class, "usage_limit");
          assert.isUndefined(goTerminal.failure.resetAt);
          assert.equal(goTerminal.retry?.retryDelayMs, 60_000);
        }
      }),
  );

  it.effect(
    "keeps first-line indentation, applies policy changes, and moves session on worktree handoff",
    () =>
      Effect.gen(function* () {
        const fragment = '    if ready:\n        print("go")';
        const sent: Array<unknown> = [];
        const a = yield* openHarness({
          suffix: "indent",
          session: { promptAsync: async (i: { parts: unknown }) => (sent.push(i.parts), ok(true)) },
        });
        yield* a.thread.startTurn(`\n${fragment}\n`);
        assert.deepEqual(sent, [[{ type: "text", text: fragment }]]);

        const updates: Array<{ sessionID: string; permission: unknown }> = [];
        const [full, sup] = [
          policyOf("full-access", { cwd: "/workspace" }),
          policyOf("approval-required", { cwd: "/workspace" }),
        ];
        const b = yield* openHarness({
          suffix: "policy-change",
          session: {
            create: async (i: { permission: unknown }) =>
              ok(sess("root", { permission: i.permission })),
            get: async () =>
              ok(
                sess("root", {
                  directory: "/workspace",
                  permission: openCodePermissionRules(full),
                }),
              ),
            update: async (i: { sessionID: string; permission: unknown }) => (
              updates.push(i),
              ok(sess(i.sessionID))
            ),
          },
        });
        yield* b.thread.resume({ runtimePolicy: full });
        assert.deepStrictEqual(updates, []);
        yield* b.thread.resume({ runtimePolicy: sup });
        assert.deepStrictEqual(updates, [
          { sessionID: "root", permission: openCodePermissionRules(sup) },
        ]);
        yield* b.thread.startTurn("hello", { runtimePolicy: full });
        assert.deepStrictEqual(updates.slice(1), [
          { sessionID: "root", permission: openCodePermissionRules(full) },
        ]);

        const dirs = new Map<string, string>();
        const moved: Array<string> = [];
        const prompted: Array<string> = [];
        let n = 0;
        const c = yield* openHarness({
          suffix: "worktree-handoff",
          sdk: {
            path: { get: async () => ok({ directory: "/workspace" }) },
            client: {
              post: async (i: {
                url: string;
                body: { sessionID: string; destination: { directory: string } };
              }) => {
                assert.equal(i.url, "/experimental/control-plane/move-session");
                moved.push(i.body.sessionID);
                dirs.set(i.body.sessionID, i.body.destination.directory);
                return ok(undefined);
              },
            },
          },
          session: {
            create: async () => {
              const id = n++ === 0 ? "root" : `ses_wt_${n}`;
              dirs.set(id, id === "root" ? "/repo" : "/workspace");
              return ok(sess(id, { directory: dirs.get(id) }));
            },
            get: async ({ sessionID }: { sessionID: string }) =>
              ok(sess(sessionID, { directory: dirs.get(sessionID) })),
            promptAsync: async ({ sessionID }: { sessionID: string }) => (
              prompted.push(sessionID),
              ok(true)
            ),
          },
        });
        assert.equal(dirs.get("root"), "/repo");
        yield* c.thread.resume({ runtimePolicy: c.policy });
        yield* c.thread.startTurn("continue");
        assert.deepEqual(moved, ["root"]);
        assert.deepEqual(prompted, ["root"]);
        assert.deepEqual(
          prompted.map((id) => dirs.get(id)),
          ["/workspace"],
        );
      }),
  );

  it.effect("applies runtime policy changes to legacy and active subagent sessions", () =>
    Effect.gen(function* () {
      const [full, sup] = [
        policyOf("full-access", { cwd: "/workspace" }),
        policyOf("approval-required", { cwd: "/workspace" }),
      ];
      const [root, child] = ["ses_root", "ses_child"];
      const taskDeny = { permission: "task", pattern: "*", action: "deny" as const };
      const skillDeny = { permission: "skill", pattern: "grill-me", action: "deny" as const };

      const legacyPerms = new Map<string, Rules>([
        [child, [...openCodePermissionRules(sup), taskDeny]],
      ]);
      const legacy = yield* openHarness({
        suffix: "legacy-child",
        sid: root,
        session: {
          get: async ({ sessionID }: { sessionID: string }) =>
            ok(
              sess(sessionID, {
                directory: "/workspace",
                ...(sessionID === child ? { parentID: root } : {}),
                permission: legacyPerms.get(sessionID),
              }),
            ),
          update: async (i: { sessionID: string; permission: Rules }) => (
            legacyPerms.set(i.sessionID, [
              ...(legacyPerms.get(i.sessionID) ?? []),
              ...i.permission,
            ]),
            ok(sess(i.sessionID))
          ),
        },
      });
      yield* legacy.thread.startTurn("hello", { runtimePolicy: full });
      yield* legacy.push(ev.task("prt_resume", "running", child, { sid: root, taskId: child }));
      yield* legacy.thread.resume({ runtimePolicy: full });
      checkPerms(legacyPerms.get(child)!, { read: "allow", bash: "allow", task: "deny" });
      yield* legacy.thread.resume({ runtimePolicy: sup });
      checkPerms(legacyPerms.get(child)!, { bash: "ask", task: "deny" });

      const updates: Array<{ sessionID: string; permission: Rules }> = [];
      const perms = new Map<string, Rules>([
        [root, openCodePermissionRules(full)],
        [child, [skillDeny, taskDeny]],
      ]);
      let failNext = false;
      const { thread, threadId, push } = yield* openHarness({
        suffix: "child-policy",
        sid: root,
        session: {
          get: async ({ sessionID }: { sessionID: string }) =>
            ok(
              sess(sessionID, {
                directory: "/workspace",
                ...(sessionID === child ? { parentID: root } : {}),
                permission: perms.get(sessionID),
              }),
            ),
          update: async (i: { sessionID: string; permission: Rules }) => {
            if (i.sessionID === child && failNext) {
              failNext = false;
              throw new Error("child update failed");
            }
            updates.push(i);
            perms.set(i.sessionID, i.permission);
            return ok(sess(i.sessionID));
          },
        },
      });
      yield* setUserTools(threadId, { disabledSkills: ["grill-me"] });
      yield* thread.startTurn("hello", { runtimePolicy: full });
      yield* push(ev.task("prt_task", "running", child, { sid: root }));
      const childUpdates = () => updates.filter((u) => u.sessionID === child);
      assert.equal(permAction(childUpdates().at(-1)!.permission, "bash"), "allow");
      yield* thread.resume({ runtimePolicy: sup });
      assert.deepStrictEqual(
        childUpdates().at(-1)!.permission,
        openCodeChildPermissionRules(openCodePermissionRules(sup, ["grill-me"]), [taskDeny]),
      );
      yield* thread.resume({ runtimePolicy: full });
      assert.equal(permAction(perms.get(child)!, "bash"), "allow");
      assert.equal(skillAction(perms.get(child)!, "grill-me"), "deny");
      failNext = true;
      assert.isTrue(Exit.isFailure(yield* Effect.exit(thread.resume({ runtimePolicy: sup }))));
      yield* thread.resume({ runtimePolicy: sup });
      checkPerms(perms.get(child)!, { bash: "ask", task: "deny" });
      assert.equal(skillAction(perms.get(child)!, "grill-me"), "deny");
    }),
  );

  it.effect(
    "adds user MCP servers only to owned servers and normalizes running usage and overflow",
    () =>
      Effect.gen(function* () {
        const register = Effect.fn("register")(function* (suffix: string, owned: boolean) {
          const added: Array<string> = [];
          yield* setUserTools(ThreadId.make(`thread-opencode-${suffix}`), {
            servers: ["hangs", "reports"].map((name) => ({
              name,
              transport: { type: "stdio" as const, command: `${name}-mcp`, args: [], env: [] },
            })),
          });
          const opened = yield* openHarness({
            suffix,
            ...(owned ? { exitCode: Effect.never } : {}),
            sdk: {
              mcp: {
                add: async ({ name }: { name: string }) => {
                  added.push(name);
                  if (name === "hangs") await new Promise<never>(() => {});
                  return ok({ [name]: { status: "connected" } });
                },
              },
            },
          }).pipe(Effect.forkScoped);
          yield* TestClock.adjust("10 seconds");
          yield* Fiber.join(opened);
          return added;
        });
        assert.deepEqual(yield* register("mcp-owned", true), ["t3-code", "hangs", "reports"]);
        assert.deepEqual(yield* register("mcp-ext", false), []);

        const enabled = yield* Ref.make(true);
        const u = yield* openHarness({
          suffix: "usage-running",
          bgCompaction: Ref.get(enabled),
          sdk: { provider: limitCatalog() },
        });
        const uTurn = yield* u.thread.startTurn("hello");
        yield* u.push(
          ev.user(u.promptIds[0]!),
          ev.asst("assistant", "root", u.promptIds[0]!),
          ev.step("one", "assistant", {
            input: 150_000,
            output: 5,
            reasoning: 0,
            cache: { read: 0, write: 0 },
          }),
          ev.compacted(),
        );
        yield* Ref.set(enabled, false);
        yield* u.push(ev.status("busy"), ev.status("idle"));
        yield* uTurn.awaitTerminal();
        assert.isTrue(
          u.harness
            .eventsOf("provider_turn.updated")
            .some(
              (e) => e.providerTurn.status === "running" && e.providerTurn.tokenUsage !== undefined,
            ),
        );
        assert.isUndefined(
          u.harness.eventsOf("provider_turn.updated").at(-1)?.providerTurn.tokenUsage,
        );

        const o = yield* openHarness({ suffix: "overflow" });
        const oTurn = yield* o.thread.startTurn("hello");
        yield* o.push(
          ev.user(o.promptIds[0]!),
          ev.status("busy"),
          ev.error("ContextOverflowError", { message: "maximum context length exceeded" }),
          ev.compacted(),
          ev.status("busy"),
          ev.text("post-text", "post-asst", "Post-compaction step", "root", { time: { start: 2 } }),
          ev.asst("post-asst", "root", o.promptIds[0]!, 3, 2),
          ev.status("idle"),
        );
        assert.equal((yield* oTurn.awaitTerminal()).status, "completed");
        assert.include(asstTexts(o.harness), "Post-compaction step");
      }),
  );

  it.effect.each(["completed", "failed", "unavailable"] as const)(
    "normalizes OpenCode step usage for %s turns",
    (ending) =>
      Effect.gen(function* () {
        const { harness, thread, push, promptIds } = yield* openHarness({
          suffix: `usage-${ending}`,
          sdk: { provider: limitCatalog() },
        });
        const turn = yield* thread.startTurn("hello");
        const pid = promptIds[0]!;
        yield* push(
          ev.user(pid),
          ...(ending === "unavailable"
            ? []
            : [
                ev.step("one"),
                ev.asst("assistant", "root", pid),
                ev.step("one"),
                ev.step("two"),
                {
                  type: "message.part.removed",
                  properties: { sessionID: "root", messageID: "assistant", partID: "one" },
                },
                ev.asst("old-asst", "root", "old-prompt"),
                ev.step("old", "old-asst"),
              ]),
          ...(ending === "failed"
            ? [ev.error("UnknownError", { message: "failed" })]
            : [ev.status("busy"), ev.status("idle")]),
        );
        yield* turn.awaitTerminal();
        const completed = harness.eventsOf("provider_turn.updated").at(-1)?.providerTurn;
        assert.deepEqual(
          completed?.turnTokenUsage,
          ending === "unavailable"
            ? { usageStatus: "unavailable", usageScope: "main_agent", hasSubagents: false }
            : {
                usageStatus: ending === "completed" ? "complete" : "partial",
                usageScope: "main_agent",
                inputTokens: 34,
                cachedInputTokens: 6,
                cacheCreationTokens: 8,
                outputTokens: 14,
                reasoningTokens: 4,
                hasSubagents: false,
              },
        );
        if (ending === "completed")
          assert.deepInclude(completed?.tokenUsage, { usedTokens: 22, maxTokens: 200_000 });
      }),
  );

  it.effect(
    "preserves native question flags, tool lifecycle, approval kinds, and late assistant text",
    () =>
      Effect.gen(function* () {
        let delivered: unknown;
        const q = yield* openHarness({
          suffix: "question-flags",
          sdk: { question: { reply: async (i: unknown) => ((delivered = i), ok(true)) } },
        });
        const qTurn = yield* q.thread.startTurn("hello");
        yield* q.push(ev.question("question", "root", { multiple: true, custom: false }));
        const req = yield* qTurn.awaitRequest();
        assert.deepEqual(
          q.harness
            .events()
            .filter(
              (e) =>
                e.type === "runtime_request.updated" ||
                (e.type === "turn_item.updated" && e.turnItem.type === "user_input_request"),
            )
            .map((e) => e.type),
          ["turn_item.updated", "runtime_request.updated"],
        );
        assert.deepInclude(
          q.harness.turnItems().find((i) => i.type === "user_input_request")?.questions[0],
          { multiSelect: true, allowCustomAnswer: false },
        );
        yield* qTurn.respond({
          requestId: req.id,
          answers: { "question-0-drinks": ["Tea", "Water"] },
        });
        assert.deepInclude(delivered, { requestID: "question", answers: [["Tea", "Water"]] });

        const { harness, thread, push } = yield* openHarness({ suffix: "tool-lifecycle" });
        yield* thread.startTurn("hello");
        const errSt = (
          command: string,
          error: string,
          start: number,
          metadata?: Record<string, unknown>,
        ): ToolPart["state"] => ({
          status: "error",
          input: { command },
          error,
          ...(metadata ? { metadata } : {}),
          time: { start, end: start + 1 },
        });
        const states: ReadonlyArray<ToolPart["state"]> = [
          { status: "pending", input: { command: "pwd" }, raw: "" },
          {
            status: "running",
            input: { command: "pwd" },
            title: "Working dir",
            time: { start: 1 },
          },
          {
            status: "completed",
            input: { command: "pwd" },
            output: "/repo\n",
            title: "Working dir",
            metadata: {},
            time: { start: 1, end: 2 },
          },
          errSt("pwd", "Command failed", 3),
          errSt("sleep 60", "Interrupted", 5, { interrupted: true }),
          errSt("sleep 90", "Tool execution aborted", 6),
        ];
        yield* push(
          ...states.map((s) =>
            ev.tool(
              s.status === "error" ? `call-ended-${s.time.start}` : "call-working",
              "bash",
              s,
              "root",
              "late-asst",
            ),
          ),
          ...["Task cancelled", "Task failed"].map((error) =>
            ev.tool(
              `call-${error}`,
              "task",
              {
                status: "error",
                input: { description: "Sleep", prompt: "sleep", subagent_type: "general" },
                error,
                time: { start: 7, end: 8 },
              },
              "root",
              "late-asst",
              `part-${error}`,
            ),
          ),
          ev.tool(
            "call-exit",
            "bash",
            {
              status: "completed",
              input: { command: "vp test" },
              output: "1 failed\n",
              title: "Run tests",
              metadata: { output: "1 failed\n", exit: 1, truncated: false },
              time: { start: 4, end: 5 },
            },
            "root",
            "late-asst",
            "part-exit",
          ),
          ev.tool(
            "call-read",
            "read",
            { status: "pending", input: { filePath: "/outside/file" }, raw: "" },
            "root",
            "late-asst",
            "part-read",
          ),
          ev.perm("read-permission", "root", { messageID: "late-asst", callID: "call-read" }),
          ev.text("part-text", "late-asst", "Tool results received", "root", {
            time: { start: 4 },
          }),
          ev.asst("late-asst", "root", undefined, 4),
          ev.compacted(),
        );
        yield* harness.awaitEventOf("turn_item.updated", (e) => e.turnItem.type === "compaction");
        const items = harness.eventsOf("turn_item.updated").map((e) => e.turnItem);
        const cmds = items.filter((i) => i.type === "command_execution");
        assert.deepEqual(
          cmds.map((i) => i.status),
          ["pending", "running", "completed", "failed", "interrupted", "interrupted", "failed"],
        );
        assert.deepEqual(
          cmds.map((i) => i.input),
          ["pwd", "pwd", "pwd", "pwd", "sleep 60", "sleep 90", "vp test"],
        );
        assert.equal(cmds[2]?.output, "/repo\n");
        assert.equal(cmds[3]?.output, "Command failed");
        assert.equal(cmds[6]?.exitCode, 1);
        assert.equal(
          harness.eventsOf("node.updated").findLast((e) => e.node.id === cmds[6]?.nodeId)?.node
            .status,
          "failed",
        );
        assert.deepEqual(
          items.filter((i) => i.type === "subagent").map((i) => i.status),
          ["interrupted", "failed"],
        );
        assert.deepEqual(
          harness.eventsOf("subagent.updated").map((e) => e.subagent.status),
          ["interrupted", "failed"],
        );
        assert.isTrue(harness.requests().some((r) => r.kind === "file-read"));
        assert.deepInclude(items.filter((i) => i.type === "assistant_message").at(-1), {
          text: "Tool results received",
          status: "completed",
        });
      }),
  );

  describe("root background wake routing (OpenCode 1.19.5)", () => {
    it.effect(
      "keeps active wakes quiet, ignores pre-busy terminals, handles retry and cancelled wakes",
      () =>
        Effect.gen(function* () {
          const active = yield* openWakeFixture({ active: true });
          yield* active.pushWakeOutput();
          yield* active.push(
            ev.status("idle"),
            ev.idle(),
            ev.user("msg_background_result"),
            ev.status("idle"),
          );
          assert.equal(active.offers.length, 0);

          for (const sig of ["idle", "error"] as const) {
            const fx = yield* openWakeFixture({ busy: false });
            yield* fx.push(
              sig === "idle"
                ? ev.idle()
                : ev.error("UnknownError", { message: "failed before busy" }),
            );
            assert.isFalse(yield* fx.session.hasPendingBackgroundWork!);
            yield* fx.push(ev.status("busy"));
            assert.equal(fx.offers.length, 0);
          }

          const retry = yield* openWakeFixture({ busy: false });
          yield* retry.push(
            {
              type: "session.status",
              properties: {
                sessionID: "root",
                status: { type: "retry", attempt: 1, message: "retry", next: 100 },
              },
            },
            ev.status("busy"),
            ev.status("idle"),
          );
          assert.equal(retry.offers.length, 1);
          yield* (yield* retry.startContinuation()).awaitTerminal();
          assert.equal(retry.promptIds.length, 1);

          const none = yield* openWakeFixture();
          yield* none.cancelOffer();
          assert.equal(
            (yield* (yield* none.startContinuation()).awaitTerminal()).status,
            "completed",
          );
          assert.equal(none.promptIds.length, 1);
        }),
    );

    it.effect.each([
      ["foreground", "busy"],
      ["foreground", "timeout"],
      ["stop", "busy"],
      ["stop", "timeout"],
    ] as const)("handles %s started before native registration (%s)", ([action, event]) =>
      Effect.gen(function* () {
        const fx = yield* openWakeFixture({ busy: false });
        const pending = yield* (
          action === "stop" ? fx.stopSettled() : fx.thread.startTurn("follow up")
        ).pipe(Effect.exit, Effect.forkScoped);
        yield* TestClock.adjust(0);
        assert.equal(fx.promptIds.length, 1);
        if (event === "busy") {
          yield* fx.push(ev.status("busy"));
          if (action === "foreground") {
            assert.equal(fx.promptIds.length, 1);
            yield* fx.push(ev.status("idle"));
          } else assert.equal(fx.offers.length, 0);
        } else yield* TestClock.adjust("10 seconds");
        assert.isTrue(Exit.isSuccess(yield* Fiber.join(pending)));
        assert.equal(fx.promptIds.length, action === "stop" ? 1 : 2);
        if (action === "stop") {
          assert.deepEqual(fx.aborted, ["root", "ses_descendant"]);
          assert.isFalse(yield* fx.session.hasPendingBackgroundWork!);
          if (event === "timeout") {
            yield* fx.thread.startTurn("after uncertain cancellation");
            assert.equal(fx.promptIds.length, 2);
          }
        }
      }),
    );

    it.effect.each(["stop", "cancelled"] as const)(
      "cleans up settled wake on %s while replacement waits",
      (kind) =>
        Effect.gen(function* () {
          const fx = yield* openWakeFixture({ holdAbort: true, failAbort: true });
          yield* fx.pushWakeOutput();
          yield* fx.push(ev.status("idle"), ev.idle());
          const stopping = yield* (kind === "stop" ? fx.stopSettled() : fx.cancelOffer()).pipe(
            Effect.exit,
            Effect.forkScoped,
          );
          yield* wait(fx.abortStarted);
          const replacement = yield* fx.thread
            .startTurn("replacement")
            .pipe(Effect.exit, Effect.forkScoped);
          const duringAbort = yield* TestClock.adjust(0).pipe(
            Effect.andThen(Effect.sync(() => fx.promptIds.length)),
            Effect.ensuring(Effect.sync(() => fx.abortFinished.resolve())),
          );
          assert.equal(Exit.isFailure(yield* Fiber.join(stopping)), kind === "stop");
          assert.isTrue(Exit.isSuccess(yield* Fiber.join(replacement)));
          assert.isFalse(fx.stats.submittedWhileAborting);
          assert.equal(duringAbort, 1);
          assert.deepEqual(fx.aborted, ["root", "ses_descendant"]);
          assert.isTrue(Option.isNone(yield* fx.dispatchOffer()));
        }),
    );

    it.effect.each(["stop", "idle"] as const)("handles busy abort failure (%s)", (mode) =>
      Effect.gen(function* () {
        const fx = yield* openWakeFixture({ holdAbort: true, failAbort: true });
        const stopping = yield* fx.stopSettled().pipe(Effect.exit, Effect.forkScoped);
        yield* wait(fx.abortStarted);
        if (mode === "idle") yield* fx.push(ev.status("idle"));
        fx.abortFinished.resolve();
        assert.isTrue(Exit.isFailure(yield* Fiber.join(stopping)));
        assert.equal(
          Exit.isSuccess(yield* fx.thread.startTurn("replacement").pipe(Effect.exit)),
          mode === "idle",
        );
        assert.equal(fx.promptIds.length, mode === "idle" ? 2 : 1);
        if (mode === "stop") {
          assert.deepEqual(fx.aborted, ["root", "ses_descendant"]);
          assert.include(
            (yield* fx.harness.awaitEventOf("provider_session.updated", isErrSess)).providerSession
              .lastError ?? "",
            "reconnect",
          );
          assert.isFalse(yield* fx.session.hasPendingBackgroundWork!);
        }
      }),
    );

    it.effect.each(["foreground", "foreground-buffered-error"] as const)(
      "carries wake output into %s takeover turn",
      (mode) =>
        Effect.gen(function* () {
          const fx = yield* openWakeFixture();
          const fgFiber =
            mode === "foreground"
              ? yield* fx.thread.startTurn("follow up").pipe(Effect.forkScoped)
              : null;
          if (fgFiber !== null) {
            yield* TestClock.adjust(0);
            assert.equal(fx.promptIds.length, 1);
          }
          yield* fx.pushWakeOutput();
          if (mode === "foreground-buffered-error")
            yield* fx.push(ev.error("UnknownError", { message: "wake failed" }));
          yield* fx.push(ev.status("idle"), ev.idle());
          const fgTurn =
            fgFiber !== null ? yield* Fiber.join(fgFiber) : yield* fx.thread.startTurn("follow up");
          assert.equal(fx.promptIds.length, 2);
          yield* fgTurn.awaitStarted();
          yield* fx.push(
            ev.user(fx.promptIds[1]!),
            ev.text("prt_fg", "msg_fg", "FOREGROUND_OK", "root", { time: { start: 4, end: 5 } }),
            ev.asst("msg_fg", "root", fx.promptIds[1]!, 5, 4),
            ev.status("idle"),
          );
          const terminal = yield* fgTurn.awaitTerminal();
          assert.equal(terminal.status, "completed");
          assert.includeMembers(asstTexts(fx.harness, terminal.providerTurnId), [
            "WAKE_OK",
            "FOREGROUND_OK",
          ]);
          // Fork and rollback cut before the wake, whose output this turn shows.
          const turns = fx.harness.providerTurns();
          assert.equal(
            openCodeBoundaryAfterProviderTurn(turns, turns[0]!.id),
            "msg_background_result",
          );
          assert.deepEqual(fx.aborted, []);
          assert.isTrue(Option.isNone(yield* fx.dispatchOffer()));
        }),
    );

    it.effect.each(["error", "stop"] as const)(
      "never submits a waiting foreground prompt when wake ends by %s",
      (reason) =>
        Effect.gen(function* () {
          const fx = yield* openWakeFixture();
          const starting = yield* fx.thread.startTurn("follow up").pipe(Effect.forkScoped);
          yield* TestClock.adjust(0);
          assert.equal(fx.promptIds.length, 1);
          if (reason === "error") {
            yield* fx.push(ev.error("UnknownError", { message: "wake failed" }), ev.status("idle"));
            assert.equal((yield* (yield* Fiber.join(starting)).awaitTerminal()).status, "failed");
          } else {
            yield* fx.pushWakeOutput();
            const running = yield* fx.harness.awaitEventOf(
              "provider_turn.updated",
              (e) => e.providerTurn.status === "running" && e.providerTurn.ordinal === 2,
            );
            yield* fx.session.interruptTurn({
              providerThread: fx.thread.currentProviderThread(),
              providerTurnId: running.providerTurn.id,
              requestRuntimeRestart: true,
            });
            yield* Fiber.join(starting);
          }
          assert.equal(fx.promptIds.length, 1);
        }),
    );

    it.effect(
      "handles invalid continuation cleanup, compact takeover, sequential buffered wakes, and second-saved wake",
      () =>
        Effect.gen(function* () {
          const inv = yield* openWakeFixture();
          assert.isTrue(
            Exit.isFailure(
              yield* inv
                .startContinuation({ modelSelection: { ...inv.modelSelection, model: "invalid" } })
                .pipe(Effect.exit),
            ),
          );
          assert.isFalse(yield* inv.session.hasPendingBackgroundWork!);
          assert.deepEqual(inv.aborted, ["root", "ses_descendant"]);
          assert.isTrue(Option.isNone(yield* inv.dispatchOffer()));

          const cmp = yield* openWakeFixture();
          const cStart = yield* cmp.thread.startTurn("/compact").pipe(Effect.forkScoped);
          yield* TestClock.adjust(0);
          assert.equal(cmp.stats.summaries, 0);
          yield* cmp.push(ev.status("idle"));
          yield* (yield* Fiber.join(cStart)).awaitTerminal();
          assert.equal(cmp.stats.summaries, 1);

          const seq = yield* openWakeFixture();
          yield* seq.pushWakeOutput();
          yield* seq.push(
            ev.status("idle"),
            ev.idle(),
            ev.user("msg_second_bg"),
            ev.status("busy"),
            ev.text("prt_second", "msg_second_asst", "SECOND_WAKE_OK", "root", {
              time: { start: 4, end: 5 },
            }),
            ev.status("idle"),
          );
          yield* (yield* seq.startContinuation()).awaitTerminal();
          assert.equal(seq.offers.length, 2);
          const term = yield* (yield* seq.startContinuation()).awaitTerminal();
          assert.include(asstTexts(seq.harness, term.providerTurnId), "SECOND_WAKE_OK");
          assert.deepEqual(
            seq.harness.providerTurns().map((t) => t.status),
            ["completed", "completed", "completed"],
          );

          const saved = yield* openWakeFixture();
          yield* saved.pushWakeOutput();
          yield* saved.push(ev.status("idle"), ev.idle(), ev.user("msg_second_bg"));
          const fg = yield* saved.thread.startTurn("follow up").pipe(Effect.forkScoped);
          yield* TestClock.adjust(0);
          assert.equal(saved.promptIds.length, 1);
          yield* saved.push(
            ev.status("busy"),
            ev.asst("msg_second_asst", "root", "msg_second_bg", 5, 4),
          );
          assert.equal(saved.promptIds.length, 1);
          yield* saved.push(ev.status("idle"));
          const fgTurn = yield* Fiber.join(fg);
          assert.equal(saved.promptIds.length, 2);
          yield* saved.push(ev.idle());
          assert.equal((yield* fgTurn.awaitStarted()).status, "running");
        }),
    );

    it.effect(
      "replays held child, text, delta, plan, compaction, and requests on wake continuation",
      () =>
        Effect.gen(function* () {
          const fx = yield* openWakeFixture();
          yield* fx.push(
            ev.created("ses_held_child"),
            ev.task("held-task", "completed", "ses_held_child", {
              bg: true,
              out: "launched",
              msg: "msg_wake_assistant",
            }),
            ev.user("held-child-user", "ses_held_child"),
            ev.asst("held-child-msg", "ses_held_child", "held-child-user", undefined, 2),
            ev.text("held-child-text", "held-child-msg", "HELD_CHILD_OK", "ses_held_child", {
              time: { start: 2, end: 3 },
            }),
            ev.text("held-text", "msg_wake_assistant", "HELD", "root", { time: { start: 2 } }),
            {
              type: "message.part.delta",
              properties: {
                sessionID: "root",
                messageID: "msg_wake_assistant",
                partID: "held-text",
                field: "text",
                delta: "_DELTA",
              },
            },
            {
              type: "todo.updated",
              properties: {
                sessionID: "root",
                todos: [{ content: "Wake task", status: "in_progress", priority: "high" }],
              },
            },
            ev.compacted(),
            ev.perm("wake-permission"),
            ev.question("wake-question"),
          );
          assert.equal((yield* fx.thread.readSnapshot()).runtimeRequests.length, 0);
          const turn = yield* fx.startContinuation();
          yield* fx.harness.awaitRequest((r) => r.kind === "user_input");
          const contTurnId = yield* turn.providerTurnId;
          assert.isDefined(contTurnId);
          assert.include(asstTexts(fx.harness, contTurnId), "HELD_DELTA");
          assert.include(asstTexts(fx.harness), "HELD_CHILD_OK");
          assert.isTrue(fx.harness.eventsOf("plan.updated").length > 0);
          assert.isTrue(fx.harness.turnItems().some((i) => i.type === "compaction"));
          for (const r of fx.harness.requests())
            yield* turn.respond(
              r.kind === "user_input"
                ? { requestId: r.id, answers: { "question-0-drinks": ["Tea"] } }
                : { requestId: r.id, decision: "accept" },
            );
          assert.equal(fx.replies.length, 2);
          yield* fx.push(ev.status("idle"));
          yield* turn.awaitTerminal();
          assert.equal(fx.promptIds.length, 1);
        }),
    );

    it.effect(
      "breaks the session on wake replay timeout and bypasses stalled unrelated routing on Stop",
      () =>
        Effect.gen(function* () {
          const a = yield* openWakeFixture();
          yield* a.push(
            ev.task("prt_replay_task", "running", "ses_replay_child", {
              bg: true,
              msg: "msg_wake_assistant",
            }),
          );
          const starting = yield* a.startContinuation().pipe(Effect.exit, Effect.forkScoped);
          yield* wait(a.routeStarted);
          yield* TestClock.adjust("10 seconds");
          assert.isTrue(Exit.isFailure(yield* Fiber.join(starting)));
          assert.deepInclude(
            yield* a.harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 2),
            { status: "failed", threadDisposition: "broken" },
          );
          assert.deepEqual(a.aborted, ["root", "ses_descendant"]);
          assert.isTrue(Exit.isFailure(yield* a.thread.startTurn("replacement").pipe(Effect.exit)));
          a.routeFinished.resolve();
          yield* a.cancelOffer();
          assert.deepEqual(a.aborted, ["root", "ses_descendant"]);

          const b = yield* openWakeFixture();
          const routing = yield* b
            .push(ev.question("q_unrelated", "ses_unrelated"))
            .pipe(Effect.forkScoped);
          yield* wait(b.routeStarted);
          const stopping = yield* b.cancelOffer().pipe(Effect.forkScoped);
          yield* TestClock.adjust(0);
          const cleaned = [...b.aborted];
          let fgDone = false;
          const fg = yield* b.thread
            .startTurn("after Stop")
            .pipe(
              Effect.exit,
              Effect.ensuring(Effect.sync(() => (fgDone = true))),
              Effect.forkScoped,
            );
          yield* TestClock.adjust("10 seconds");
          assert.isFalse(fgDone);
          b.routeFinished.resolve();
          yield* Fiber.join(stopping);
          yield* Fiber.join(routing);
          assert.isTrue(Exit.isSuccess(yield* Fiber.join(fg)));
          assert.deepEqual(cleaned, ["root", "ses_descendant"]);
          assert.equal(b.promptIds.length, 2);
        }),
    );

    it.effect.each(["owned-exit", "closed"] as const)("isolates wake teardown on %s", (mode) =>
      Effect.gen(function* () {
        const fx = yield* openWakeFixture({ ownedExit: mode === "owned-exit" });
        if (mode === "owned-exit") {
          yield* Deferred.succeed(fx.nativeExit, 1);
          yield* fx.harness.awaitEventOf("provider_session.updated", isErrSess);
          yield* TestClock.adjust(0);
          // The session ends, so the next turn opens a fresh OpenCode server.
          const restart = yield* fx.thread.startTurn("again").pipe(Effect.flip);
          assert.instanceOf(restart, ProviderAdapter.ProviderAdapterTurnStartError);
          assert.instanceOf(restart.cause, ProviderAdapter.ProviderAdapterProtocolError);
          assert.equal(
            restart.cause.detail,
            "OpenCode's server stopped; it starts again with your next message",
          );
          assert.isFalse(yield* fx.session.hasPendingBackgroundWork!);
          yield* fx.cancelOffer();
          assert.deepEqual(fx.aborted, []);
          assert.isTrue(Option.isNone(yield* fx.dispatchOffer()));
          return;
        }
        yield* Scope.close(fx.sessionScope, Exit.void);
        const repAborts: Array<string> = [];
        const rep = yield* openHarness({
          suffix: "rep-root",
          sid: "ses_rep",
          session: {
            get: async () => ok(sess("root", { directory: "/workspace" })),
            messages: async () =>
              ok([
                {
                  info: {
                    id: "msg_background_result",
                    sessionID: "root",
                    role: "user",
                    time: { created: 1 },
                  },
                  parts: [],
                },
              ]),
            abort: async ({ sessionID }: { sessionID: string }) => (
              repAborts.push(sessionID),
              ok(true)
            ),
          },
        });
        const repTurn = yield* (yield* rep.harness.ensureThread({
          existingProviderThread: fx.thread.currentProviderThread(),
        })).startTurn("rep");
        yield* rep.push(ev.user("msg_background_result"), ev.status("busy"));
        assert.equal(rep.offers.length, 0);
        const before = [...fx.aborted];
        yield* fx.cancelOffer();
        assert.deepEqual(fx.aborted, before);
        assert.deepEqual(repAborts, []);
        assert.equal((yield* repTurn.awaitStarted()).status, "running");
      }),
    );
  });

  it.effect.each([
    { case: "finishes", ending: "idle", outcome: "completed" },
    { case: "never starts and the thread is stopped", ending: "stop", outcome: "interrupted" },
  ] as const)(
    "keeps a background task's subagent running until its child $case",
    ({ ending, outcome }) =>
      Effect.gen(function* () {
        const child = "ses_child";
        const aborted: Array<string> = [];
        const { harness, thread, session, push, promptIds } = yield* openHarness({
          suffix: "bg-child",
          session: {
            get: async () => ok(sess(child, { parentID: "root", permission: [] })),
            update: async () => ok(sess(child, { parentID: "root" })),
            abort: async ({ sessionID }: { sessionID: string }) => (
              aborted.push(sessionID),
              ok(true)
            ),
            children: async ({ sessionID }: { sessionID: string }) =>
              ok(sessionID === "root" ? [{ id: child }] : []),
          },
        });
        yield* thread.startTurn("hello");
        const starts = ending !== "stop";
        yield* push(
          ev.user(promptIds[0]!),
          ev.status("busy"),
          ev.created(child),
          ev.task("prt_task", "running", child, { bg: true }),
          ...(starts ? [ev.user("msg_child_prompt", child, 2)] : []),
          ev.task("prt_task", "completed", child, { bg: true, out: "Started" }),
          ...(starts ? [ev.status("busy", child)] : []),
          ev.status("idle"),
        );
        assert.equal(yield* session.hasPendingBackgroundWork!, starts);
        if (ending === "stop") {
          yield* session.interruptTurn({
            providerThread: thread.currentProviderThread(),
            providerTurnId: ProviderTurnId.make("provider-turn:settled"),
            requestRuntimeRestart: true,
          });
          assert.include(aborted, child);
        } else yield* push(ev.status("idle", child), ev.idle(child));
        yield* harness.awaitEventOf(
          "turn_item.updated",
          (e) => e.turnItem.type === "subagent" && e.turnItem.status !== "running",
        );
        assert.isFalse(yield* session.hasPendingBackgroundWork!);
        assert.deepEqual(
          harness
            .events()
            .flatMap((e) =>
              e.type === "subagent.updated"
                ? [`subagent ${e.subagent.status}`]
                : e.type === "turn.terminal"
                  ? [`root turn ${e.status}`]
                  : [],
            ),
          ["subagent running", "subagent running", "root turn completed", `subagent ${outcome}`],
        );
      }),
  );

  it.effect.each([false, true])(
    "appends a resumed task child's turn after its earlier turns (restarted=%s)",
    (restarted) =>
      Effect.gen(function* () {
        const child = "ses_child";
        const { harness, thread, push, promptIds } = yield* openHarness({
          suffix: "resumed-child",
          session: {
            get: async () => ok(sess(child, { parentID: "root", permission: [] })),
            update: async () => ok(sess(child, { parentID: "root" })),
            messages: async () =>
              ok([
                { info: { id: "msg_child_first", role: "user" }, parts: [] },
                { info: { id: "msg_child_resume", role: "user" }, parts: [] },
              ]),
          },
        });
        yield* thread.startTurn("hello");
        yield* push(
          ev.user(promptIds[0]!),
          ev.status("busy"),
          ...(!restarted
            ? [
                ev.task("prt_first", "running", child),
                ev.user("msg_child_first", child, 3),
                ev.status("busy", child),
                ev.status("idle", child),
                ev.idle(child),
                ev.task("prt_first", "completed", child),
              ]
            : []),
          ev.task("prt_resume", "running", child, { taskId: child }),
          ev.user("msg_child_resume", child, 5),
          ev.status("busy", child),
        );
        yield* harness.awaitEventOf(
          "provider_turn.updated",
          (e) =>
            e.providerTurn.status === "running" &&
            e.providerTurn.providerThreadId.includes(child) &&
            e.providerTurn.ordinal === 2,
        );
        const turns = harness
          .eventsOf("provider_turn.updated")
          .map((e) => e.providerTurn)
          .filter((t) => t.status === "running" && t.providerThreadId.includes(child));
        assert.equal(new Set(turns.map((t) => t.providerThreadId)).size, 1);
        assert.deepEqual(
          turns.map((t) => t.ordinal),
          restarted ? [2] : [1, 2],
        );
      }),
  );

  it.effect("projects OpenCode read output, search titles, and MCP calls accurately", () =>
    Effect.gen(function* () {
      const dirOut =
        "<path>/workspace/src</path>\n<type>directory</type>\n<entries>\nenv.ts\nlib/\n\n(2 entries)\n</entries>";
      const fileOut =
        "<path>/workspace/src/env.ts</path>\n<type>file</type>\n<content>\n1: hello\n2: </content> literal\n3: world\n</content>";
      const fileInstr =
        "<path>/workspace/src/env.ts</path>\n<type>file</type>\n<content>1: hello\n\n(End of file - total 1 lines)\n</content>\n\n<system-reminder>\nProject instructions\n</system-reminder>";
      const a = yield* openHarness({
        suffix: "search-proj",
        sdk: { mcp: { status: async () => ok({}) } },
      });
      yield* a.thread.startTurn("hello");
      const calls = [
        ["read", { filePath: "src/env.ts" }, "---\nfile body"],
        ["read", { filePath: "/workspace/src" }, dirOut],
        ["read", { filePath: "/workspace/src/env.ts" }, fileOut],
        ["read", { filePath: "/workspace/src/env.ts" }, fileInstr],
        ["custom_read", { filePath: "/workspace/src" }, dirOut],
        ["grep", { pattern: "TODO", path: "apps/web" }, "---\nfile body"],
        ["websearch", { query: "OpenCode documentation" }, "---\nfile body"],
        ["glob", { pattern: "missing", path: "apps/web" }, ""],
        ["codesearch", {}, " \n\t"],
      ] as const;
      yield* a.push(
        ...calls.map(([tool, input, output], i) => ev.doneTool(`${i}`, tool, input, output)),
        ev.compacted(),
      );
      yield* a.harness.awaitEventOf("turn_item.updated", (e) => e.turnItem.type === "compaction");
      const aItems = a.harness.turnItems();
      const reads = aItems.filter((i) => i.type === "dynamic_tool");
      assert.equal(reads[0]?.title, "Read src/env.ts");
      assert.deepEqual(
        reads.map((i) => [i.toolName, i.output]),
        [
          ["read", "---\nfile body"],
          ["read", "env.ts\nlib/\n\n(2 entries)"],
          ["read", "1: hello\n2: </content> literal\n3: world"],
          [
            "read",
            "1: hello\n\n(End of file - total 1 lines)\n\n<system-reminder>\nProject instructions\n</system-reminder>",
          ],
          ["custom_read", dirOut],
        ],
      );
      const fsItems = aItems.filter((i) => i.type === "file_search");
      const wsItems = aItems.filter((i) => i.type === "web_search");
      assert.deepInclude(fsItems[0], {
        title: "Searched TODO in web",
        pattern: "TODO",
        results: [{ fileName: "apps/web", preview: "---\nfile body" }],
      });
      assert.deepInclude(wsItems[0], {
        patterns: ["OpenCode documentation"],
        results: [{ snippet: "---\nfile body" }],
      });
      const emptyFs = fsItems.find((i) => i.pattern === "missing");
      assert.isDefined(emptyFs);
      assert.isUndefined(emptyFs?.results);
      const emptyWs = wsItems.find((i) => i.patterns === undefined);
      assert.isDefined(emptyWs);
      assert.isUndefined(emptyWs?.results);

      let statusReads = 0;
      const b = yield* openHarness({
        suffix: "mcp-pres",
        sdk: {
          mcp: {
            status: async () => (
              (statusReads += 1),
              ok({
                "my.server_with_underscores": { status: "connected" },
                ambiguous: { status: "connected" },
                ambiguous_server: { status: "connected" },
                code: { status: "connected" },
                apply: { status: "connected" },
              })
            ),
          },
        },
      });
      yield* b.thread.startTurn("hello");
      yield* b.push(
        ...(["running", "completed", "error"] as const).map((status) =>
          ev.tool(
            "mcp-call",
            "my_server_with_underscores_edit_document",
            {
              status,
              input: { document: "remote-doc" },
              title: "Edit remote document",
              metadata: {},
              output: dirOut,
              attachments: [
                { type: "file", mime: "image/png", url: "data:image/png;base64,iVBORw0KGgo=" },
              ],
              error: "failed",
              time: { start: 1, end: 2 },
            },
            "root",
            "mcp-asst",
            "mcp-part",
          ),
        ),
        ev.doneTool("ambig", "ambiguous_server_edit_document", {}, "", "Ambiguous tool"),
        ev.doneTool("code", "code_search", { query: "needle" }, "done", "Native code_search"),
        ev.doneTool("patch", "apply_patch", { filePath: "local.ts" }, "done", "Native apply_patch"),
        ev.compacted(),
      );
      yield* b.harness.awaitEventOf("turn_item.updated", (e) => e.turnItem.type === "compaction");
      const all = b.harness.eventsOf("turn_item.updated").map((e) => e.turnItem);
      assert.equal(all.find((i) => i.title === "Native code_search")?.type, "web_search");
      assert.equal(all.find((i) => i.title === "Native apply_patch")?.type, "file_change");
      const dyn = all.filter((i) => i.type === "dynamic_tool");
      assert.deepEqual(
        dyn.slice(0, 3).map((i) => [i.status, i.title]),
        [
          ["running", "Edit remote document"],
          ["completed", "Edit remote document"],
          ["failed", "edit document"],
        ],
      );
      assert.deepEqual(dyn[1]?.toolSource, {
        key: "mcp:my.server_with_underscores",
        name: "my.server with underscores",
        kind: "integration",
      });
      assert.deepEqual(toolOutputImages(dyn[1]?.output), [
        { mimeType: "image/png", data: "iVBORw0KGgo=" },
      ]);
      assert.equal(dyn[3]?.toolName, "ambiguous_server_edit_document");
      assert.isUndefined(dyn[3]?.toolSource);
      assert.equal(statusReads, 1);
    }),
  );

  it.effect(
    "admits native commands on receipt, survives HTTP timeouts, and compacts via summarize",
    () =>
      Effect.gen(function* () {
        const release = gate<void>();
        const calls = yield* Queue.unbounded<{
          messageID: string;
          command: string;
          arguments: string;
          model: string;
          parts: ReadonlyArray<{ filename: string }>;
        }>();
        let promptCalls = 0;
        const a = yield* openHarness({
          suffix: "native-cmd",
          host: { resolveAttachmentPath: () => "/workspace/review-notes.txt" },
          sdk: { command: { list: async () => ok([{ name: "git/review" }]) } },
          session: {
            command: async (i: {
              messageID: string;
              command: string;
              arguments: string;
              model: string;
              parts: ReadonlyArray<{ filename: string }>;
            }) => (Queue.offerUnsafe(calls, i), await release.promise, ok(true)),
            promptAsync: async () => ((promptCalls += 1), ok(true)),
          },
        });
        const start = yield* a.thread
          .startTurn("/git/review staged changes", {
            attachments: [
              {
                type: "file",
                id: "notes",
                name: "review-notes.txt",
                mimeType: "text/plain",
                sizeBytes: 24,
              },
            ],
          })
          .pipe(Effect.forkScoped);
        const call = yield* Queue.take(calls);
        assert.deepInclude(call, {
          command: "git/review",
          arguments: "staged changes",
          model: "anthropic/claude-sonnet",
        });
        assert.deepEqual(
          call.parts.map((p) => p.filename),
          ["review-notes.txt"],
        );
        yield* a.push(ev.user(call.messageID, "root", DateTime.toEpochMillis(yield* DateTime.now)));
        yield* Fiber.join(start);
        assert.equal(promptCalls, 0);
        release.resolve();

        const cmdCalled = gate<string>();
        let rejectCmd!: (c: unknown) => void;
        const cmdResp = new Promise<never>((_, rej) => (rejectCmd = rej));
        const b = yield* openHarness({
          suffix: "cmd-timeout",
          sdk: { command: { list: async () => ok([{ name: "review" }]) } },
          session: {
            command: (i: { messageID: string }) => (cmdCalled.resolve(i.messageID), cmdResp),
          },
        });
        const bStart = yield* b.thread.startTurn("/review staged changes").pipe(Effect.forkScoped);
        yield* b.push(
          ev.user(yield* wait(cmdCalled), "root", DateTime.toEpochMillis(yield* DateTime.now)),
        );
        const bTurn = yield* Fiber.join(bStart);
        rejectCmd(
          new TypeError("fetch failed", {
            cause: Object.assign(new Error("Headers Timeout Error"), {
              name: "HeadersTimeoutError",
              code: "UND_ERR_HEADERS_TIMEOUT",
            }),
          }),
        );
        yield* b.push(ev.status("busy"), ev.idle());
        assert.equal((yield* bTurn.awaitTerminal()).status, "completed");

        const summarizeCalls: Array<unknown> = [];
        let compactPrompts = 0;
        const c = yield* openHarness({
          suffix: "compact",
          session: {
            summarize: async (i: unknown) => (summarizeCalls.push(i), ok(true)),
            promptAsync: async () => ((compactPrompts += 1), ok(true)),
          },
        });
        const { turn, terminal } = yield* c.thread.turn("/compact");
        assert.deepEqual(summarizeCalls, [{ sessionID: "root", ...MODEL, auto: false }]);
        assert.equal(compactPrompts, 0);
        assert.equal(
          c.harness.turnItems().filter((i) => i.type === "compaction" && i.status === "completed")
            .length,
          1,
        );
        assert.equal(terminal.status, "completed");
        const forkedRow = {
          ...c.thread.currentProviderThread(),
          id: ProviderThreadId.make("provider-thread:opencode-test:forked-run-row"),
        };
        yield* c.session.startTurn({
          ...turn.input,
          runOrdinal: 2,
          providerTurnOrdinal: 2,
          providerThread: forkedRow,
        });
        assert.equal(
          (yield* c.harness.awaitEventOf("turn.terminal", (e) => e.runOrdinal === 2))
            .providerThreadId,
          forkedRow.id,
        );
      }),
  );

  it.effect("prepares, discards, and validates background compaction forks while turns run", () =>
    Effect.gen(function* () {
      const h = yield* openBgCompaction("prepare", {
        source: [
          ...BG_SOURCE,
          { info: { id: "msg-5", role: "assistant", time: { created: 3 } }, parts: [] },
        ],
        copy: compactedCopy("copy", 4),
        duringTurn: true,
      });
      assert.equal(h.prepared.nativeThreadId, h.copyId);
      assert.deepEqual(h.calls.fork, [{ sessionID: h.sourceId, messageID: "msg-5" }]);
      assert.deepEqual(h.calls.summarize, [{ sessionID: h.copyId, ...MODEL, auto: false }]);
      assert.equal(h.calls.abort, 0);
      assert.deepEqual(
        h.calls.promptAsync.map((c) => c.sessionID),
        [h.sourceId],
      );
      assert.propertyVal(
        (yield* h.thread.startTurn("again").pipe(Effect.flip)).cause,
        "reason",
        "previous_turn_active",
      );

      const continued = [...h.sessions.get(h.copyId)!, nUser("msg-7", "keep me")];
      h.sessions.set(h.copyId, continued);
      yield* h.session.discardPreparedCompaction!(h.prepared);
      assert.deepEqual(h.sessions.get(h.copyId), continued);

      assert.propertyVal(
        yield* openBgCompaction("edited-at-creation", {
          source: BG_SOURCE,
          copy: compactedCopy("copy", 4).with(0, nUser("copy-0", "edited")),
        }).pipe(Effect.flip),
        "detail",
        "OpenCode's copy does not match the cut",
      );
      assert.propertyVal(
        yield* openBgCompaction("empty-summary", {
          source: BG_SOURCE,
          copy: [
            ...compactedCopy("copy", 4).slice(0, -1),
            nAsst("summary", [], { summary: true, finish: "stop" }),
          ],
        }).pipe(Effect.flip),
        "detail",
        "OpenCode did not compact the copy",
      );

      const u = yield* openBgCompaction("uncommitted", {
        source: BG_SOURCE,
        copy: compactedCopy("copy", 4),
      });
      assert.equal((yield* u.apply())?.nativeThreadRef?.nativeId, u.copyId);
      assert.isDefined(yield* u.session.compactionThreshold!(u.copyId));
      yield* u.session.discardPreparedCompaction!(u.prepared);
      assert.isFalse(u.sessions.has(u.copyId));
      assert.isUndefined(yield* u.session.compactionThreshold!(u.copyId));
      yield* u.thread.startTurn("next");
      assert.deepEqual(
        u.calls.promptAsync.map((c) => c.sessionID),
        [u.sourceId],
      );
    }),
  );

  it.effect.each(["streaming", "completed", "edited", "replaced"])(
    "retries a failed abort on close only for our own summary (%s)",
    (outcome) =>
      Effect.gen(function* () {
        let attempts = 0;
        let sessions: Map<string, ReadonlyArray<unknown>> | undefined;
        const copy = [
          ...compactedCopy("copy", 4).slice(0, -1),
          nAsst("summary", [], {
            summary: true,
            parentID: "copy-compaction",
            time: { created: 4 },
          }),
        ];
        yield* Effect.scoped(
          openBgCompaction("retry", {
            source: BG_SOURCE,
            copy,
            onCopyAbort: (stored, id) => {
              sessions = stored;
              if (++attempts === 1) {
                if (outcome === "edited") stored.set(id, [...copy, nUser("new", "keep this")]);
                else {
                  const completed = outcome === "completed";
                  stored.set(id, [
                    ...compactedCopy("copy", 4, completed ? 2 : undefined).slice(0, -1),
                    nAsst("summary", [{ type: "text", text: "new text" }], {
                      summary: true,
                      parentID: "copy-compaction",
                      time: { created: 4, ...(completed ? { completed: 5 } : {}) },
                    }),
                  ]);
                }
                throw new Error("abort failed");
              }
              if (outcome === "replaced") {
                stored.set(id, [
                  ...copy.slice(0, -1),
                  nAsst("replacement", [], {
                    summary: true,
                    parentID: "copy-compaction",
                  }),
                ]);
              }
            },
          }).pipe(Effect.flip),
        );
        const edited = outcome === "edited";
        assert.equal(attempts, edited ? 1 : 2);
        assert.isTrue(sessions?.has("bg-retry"));
        assert.equal(sessions?.has("bg-retry-copy"), edited || outcome === "replaced");
      }),
  );

  it.effect("releases only unused compaction forks before the provider disconnects", () =>
    Effect.gen(function* () {
      for (const action of ["idle", "discard", "apply", "reject", "retry", "edited"]) {
        const harness = yield* Effect.scoped(
          Effect.gen(function* () {
            let failDelete = action === "retry" || action === "edited";
            const h = yield* openBgCompaction("idle", {
              source: BG_SOURCE,
              copy: compactedCopy("copy", 4),
              sourceRevert: action === "reject",
              onCopyDelete: () => {
                if (!failDelete) return;
                failDelete = false;
                throw new Error("delete failed");
              },
            });
            if (action === "discard") {
              yield* Effect.forkChild(h.session.discardPreparedCompaction!(h.prepared), {
                startImmediately: true,
              });
            } else if (failDelete) {
              yield* h.session.discardPreparedCompaction!(h.prepared);
              assert.isTrue(h.sessions.has(h.copyId));
              if (action === "edited")
                h.sessions.set(h.copyId, [...compactedCopy("copy", 4), nUser("new", "keep this")]);
            }
            if (action === "apply" || action === "reject" || action === "retry") {
              const moved = yield* h.apply();
              if (action === "apply") assert.equal(moved?.nativeThreadRef?.nativeId, h.copyId);
              else assert.isNull(moved);
            }
            return h;
          }),
        );
        assert.isTrue(harness.sessions.has(harness.sourceId));
        assert.equal(
          harness.sessions.has(harness.copyId),
          action === "apply" || action === "edited",
        );
      }
    }),
  );

  it.effect("moves the thread to the compacted copy with the work done since the cut", () =>
    Effect.gen(function* () {
      const h = yield* openBgCompaction("apply", {
        source: [
          ...BG_SOURCE,
          nAsst("msg-5", [
            {
              type: "tool",
              tool: "bash",
              callID: "call-1",
              state: {
                status: "completed",
                input: { command: "echo TAIL" },
                output: "TAIL-OUTPUT",
                title: "echo",
                metadata: {},
                time: { start: 1, end: 2 },
              },
            },
          ]),
          nAsst("msg-6", [{ type: "text", text: "The tests print TAIL-OUTPUT." }]),
        ],
        copy: compactedCopy("copy", 4),
      });
      const moved = yield* h.apply();
      assert.equal(moved?.nativeThreadRef?.nativeId, h.copyId);
      const [tail] = h.calls.prompt;
      assert.deepInclude(tail, {
        sessionID: h.copyId,
        model: MODEL,
        agent: "build",
        noReply: true,
      });
      const [part] = (tail?.["parts"] ?? []) as ReadonlyArray<{
        synthetic?: boolean;
        text: string;
      }>;
      assert.isTrue(part?.synthetic);
      for (const exp of [
        'Assistant called bash with {"command":"echo TAIL"}',
        "bash returned: TAIL-OUTPUT",
        "Assistant: The tests print TAIL-OUTPUT.",
      ])
        assert.include(part?.text ?? "", exp);
      assert.notInclude(part?.text ?? "", "running them");

      yield* h.push(ev.status("busy", h.sourceId), ev.status("busy", h.copyId));
      assert.equal(
        (yield* h.harness.awaitEventOf("provider_thread.updated")).providerThread.nativeThreadRef
          ?.nativeId,
        h.copyId,
      );

      const turns = [pTurn("turn-1", 1, "msg-1"), pTurn("turn-2", 2, "msg-3")];
      const original = h.sessions.get(h.sourceId)!;
      h.sessions.set(h.sourceId, [...original, nUser("later", "more work")]);
      const forkFrom = (
        pt: OrchestrationV2ProviderThread,
        pts: ReadonlyArray<OrchestrationV2ProviderTurn>,
        id: ProviderTurnId,
        target: string,
      ) =>
        h.session.forkThread({
          sourceProviderThread: pt,
          sourceProviderTurns: pts,
          providerTurnId: id,
          targetThreadId: ThreadId.make(`thread-opencode-bg-${target}`),
        });
      const rewound = yield* h.session.rollbackThread({
        providerThread: moved!,
        target: {
          type: "provider_turn",
          checkpointId: CheckpointId.make("bg-rewind"),
          appRunOrdinal: 1,
          providerTurn: turns[0]!,
        },
        providerThreadTurns: turns,
      });
      assert.equal(rewound.providerThread.nativeThreadRef?.nativeId, `${h.sourceId}-fork-1`);
      assert.equal(
        (yield* forkFrom(moved!, turns, turns[0]!.id, "fork")).nativeThreadRef?.nativeId,
        `${h.sourceId}-fork-2`,
      );
      assert.equal(
        (yield* forkFrom(
          moved!,
          [...turns, pTurn("turn-3", 3, "msg-gone")],
          turns[1]!.id,
          "lost",
        ).pipe(Effect.flip))._tag,
        "ProviderAdapterForkThreadError",
      );
      h.sessions.set(h.sourceId, original.with(0, nUser("msg-1", "edited")));
      assert.equal(
        (yield* forkFrom(moved!, turns, turns[0]!.id, "edited").pipe(Effect.flip))._tag,
        "ProviderAdapterForkThreadError",
      );
      h.sessions.set(h.sourceId, original);

      let head = h.copyId;
      for (let i = 2; i <= 9; i += 1) {
        const next = `${h.copyId}-${i}`;
        const msgs = h.sessions.get(head)!;
        const snapshot = yield* Digest.Digest.use((d) =>
          d.digestHex(Digest.sha256, new TextEncoder().encode(encodeJson(msgs))),
        ).pipe(Effect.provide(Digest.layerWebCrypto));
        h.sessions.set(next, [
          {
            info: { id: `${next}-tail`, role: "user", time: { created: 5 } },
            parts: [
              {
                type: "text",
                text: "since",
                synthetic: true,
                metadata: { t3CompactedFrom: { id: head, count: msgs.length, snapshot } },
              },
            ],
          },
        ]);
        head = next;
      }
      yield* forkFrom(
        { ...moved!, nativeThreadRef: { ...moved!.nativeThreadRef!, nativeId: head } },
        turns,
        turns[0]!.id,
        "deep",
      );
      assert.deepEqual(h.calls.fork.at(-1), { sessionID: h.sourceId, messageID: "msg-3" });
      yield* h.thread.startTurn("next");
      assert.deepEqual(
        h.calls.promptAsync.map((c) => c.sessionID),
        [h.copyId],
      );
    }),
  );

  it.effect.each(["gains a message", "rewinds", "rewrites the tail", "receives a wake"] as const)(
    "keeps the source when a client or plugin %s while the copy is being written",
    (change) =>
      Effect.gen(function* () {
        const source =
          change === "receives a wake"
            ? BG_SOURCE
            : [...BG_SOURCE, nAsst("msg-5", [{ type: "text", text: "first answer" }])];
        let mutate = () => {};
        const fixture = {
          source,
          copy: compactedCopy("copy", 4),
          sourceRevert: false,
          onPrompt: async (events: ReturnType<typeof asyncEventStream>, part: { text: string }) => {
            if (change === "receives a wake")
              await events.push(ev.user("msg-late", "bg-late-receives-a-wake", 5));
            else if (change === "rewrites the tail") part.text = "edited";
            else mutate();
          },
        };
        const h = yield* openBgCompaction(`late-${change.replaceAll(" ", "-")}`, fixture);
        mutate = () => {
          if (change === "rewinds") fixture.sourceRevert = true;
          else h.sessions.set(h.sourceId, [...source, nUser("msg-6", "one more thing")]);
        };
        assert.isNull(yield* h.apply());
        if (change === "gains a message") {
          yield* h.thread.startTurn("next");
          assert.equal(h.calls.promptAsync.at(-1)?.sessionID, h.sourceId);
        }
      }),
  );

  it.effect.each([
    ["pending revert", { sourceRevert: true }],
    ["cut gone", { source: BG_SOURCE.slice(0, 3) }],
    [
      "tail attachment",
      {
        source: [
          ...BG_SOURCE,
          nAsst("msg-5", [{ type: "file", mime: "image/png", url: "data:image/png;base64,AAAA" }]),
        ],
      },
    ],
    ["self-compacted", { source: [...BG_SOURCE, ...compactedCopy("source", 0)] }],
    [
      "model changed",
      {
        source: [
          ...BG_SOURCE,
          nUser("msg-5", "go", { providerID: "anthropic", modelID: "claude-opus" }),
        ],
      },
    ],
    ["copy edited", { changedCopy: compactedCopy("copy", 4).with(0, nUser("copy-0", "edited")) }],
    ["active turn", { startTurn: true }],
    ["copy has child", { copyHasChild: true }],
    ["copy keeps attachment", { copy: compactedCopy("copy", 4, 0) }],
    ["no room", { copy: compactedCopy("copy", 4, 2), limit: { context: 55, output: 10 } }],
    ["unknown limit", { limit: null }],
  ] as const)("keeps the source when %s", ([, ov]) =>
    Effect.gen(function* () {
      const h = yield* openBgCompaction("stale", {
        source: "source" in ov ? ov.source : BG_SOURCE,
        copy: "copy" in ov ? ov.copy : compactedCopy("copy", 4),
        sourceRevert: "sourceRevert" in ov,
        copyHasChild: "copyHasChild" in ov,
        ...("limit" in ov ? { limit: ov.limit } : {}),
      });
      if ("changedCopy" in ov) h.sessions.set(h.copyId, ov.changedCopy);
      if ("startTurn" in ov) yield* h.thread.startTurn("still working");
      const moved = yield* h.apply();
      if ("copyHasChild" in ov) {
        yield* h.session.discardPreparedCompaction!(h.prepared);
        assert.isTrue(h.sessions.has(h.copyId));
      }
      assert.isNull(moved);
      assert.deepEqual(h.calls.prompt, []);
    }),
  );

  it.effect("filters reverted snapshot messages and preserves steer settings and app notes", () =>
    Effect.gen(function* () {
      const msg = (id: string, role: "user" | "assistant", text: string, created: number) => ({
        info: {
          id,
          sessionID: "root",
          role,
          time: role === "assistant" ? { created, completed: created + 1 } : { created },
        },
        parts: [{ type: "text", text }],
      });
      const a = yield* openHarness({
        suffix: "reverted-snap",
        session: {
          get: async () => ok(sess("root", { revert: { messageID: "user-reverted" } })),
          messages: async () =>
            ok([
              msg("user-kept", "user", "keep prompt", 1),
              msg("asst-kept", "assistant", "keep answer", 2),
              msg("user-reverted", "user", "drop", 4),
              msg("asst-reverted", "assistant", "drop", 5),
            ]),
        },
      });
      const snap = yield* a.thread.readSnapshot();
      assert.deepEqual(
        snap.messages.map((m) => m.text),
        ["keep prompt", "keep answer"],
      );
      assert.deepEqual(
        (snap.providerPayload as ReadonlyArray<{ info: { id: string } }>).map((e) => e.info.id),
        ["user-kept", "asst-kept"],
      );
      assert.equal(snap.providerThread.nativeConversationHeadRef?.nativeId, "user-kept");

      interface PromptInput {
        agent?: string;
        variant?: string;
        system?: string;
        parts?: ReadonlyArray<{ text?: string }>;
      }
      const promptInputs: Array<PromptInput> = [];
      const b = yield* openHarness({
        suffix: "steer-agent",
        options: [{ id: "variant", value: "high" }],
        interactionMode: "plan",
        session: {
          promptAsync: async (i: PromptInput) => (promptInputs.push(i), ok(true)),
        },
      });
      const blue = { key: "mcp_app_item-1", text: "The user picked BLUE" };
      const red = { key: "mcp_app_item-2", text: "The user picked RED" };
      yield* (yield* b.thread.startTurn("hello", { appContext: [blue] })).steer(
        "also cover README",
        { appContext: [blue, red] },
      );
      const [start, steer] = promptInputs;
      assert.deepEqual(
        promptInputs.map((prompt) => prompt.parts?.map((part) => part.text)),
        [
          ["<external_mcp_app_item-1>The user picked BLUE</external_mcp_app_item-1>", "hello"],
          [
            "<external_mcp_app_item-2>The user picked RED</external_mcp_app_item-2>",
            "also cover README",
          ],
        ],
      );
      assert.deepInclude(start, { agent: "plan", variant: "high" });
      assert.include(start?.system ?? "", "OpenCode");
      assert.deepEqual(
        { agent: steer?.agent, variant: steer?.variant, system: steer?.system },
        { agent: start?.agent, variant: start?.variant, system: start?.system },
      );
    }),
  );

  it.effect("keeps a newly admitted prompt alive across stale idle and delayed busy evidence", () =>
    Effect.gen(function* () {
      const [p, pStart, sp, spStart, stopStart, stCalled, steerStCalled, abortCalled] = Array.from(
        { length: 8 },
        () => gate<void>(),
      );
      let [promptCalls, statusCalls] = [0, 0];
      const promptInputs: Array<{ messageID?: string }> = [];
      const { thread, push } = yield* openHarness({
        suffix: "admission-race",
        sdk: { mcp: { add: async () => ok(true) } },
        session: {
          promptAsync: async (input: { messageID?: string }, o?: { signal?: AbortSignal }) => {
            promptInputs.push(input);
            if (++promptCalls === 1) {
              pStart!.resolve();
              await p!.promise;
            } else if (promptCalls === 2) {
              spStart!.resolve();
              await sp!.promise;
            } else {
              stopStart!.resolve();
              await waitAbort(o?.signal, true);
            }
            return ok(true);
          },
          status: async () => (
            (++statusCalls === 1 ? stCalled! : steerStCalled!).resolve(),
            ok({ root: { type: "busy" } })
          ),
          abort: async () => (abortCalled!.resolve(), ok(true)),
        },
      });
      const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
      const start = yield* thread.startTurn("hello").pipe(Effect.forkScoped);
      yield* wait(pStart!);
      yield* push(ev.status("idle"));
      p!.resolve();
      const turn = yield* Fiber.join(start);
      assert.match(promptInputs[0]?.messageID ?? "", /^msg_[0-9a-f]{12}[0-9A-Za-z]{28}$/);
      yield* push(ev.status("busy"), ev.user("stale-user-message", "root", nowMs));
      assert.equal(statusCalls, 0);
      yield* push(ev.status("idle"), ev.user(promptInputs[0]!.messageID!, "root", nowMs));
      yield* wait(stCalled!);
      assert.equal((yield* turn.awaitStarted()).status, "running");

      const steer = yield* turn.steer("follow up").pipe(Effect.forkScoped);
      yield* wait(spStart!);
      assert.notEqual(promptInputs[1]?.messageID, promptInputs[0]?.messageID);
      sp!.resolve();
      yield* Fiber.join(steer);
      yield* push(
        ev.status("busy"),
        ev.user(promptInputs[0]!.messageID!, "root", nowMs),
        ev.status("idle"),
        ev.user(promptInputs[1]!.messageID!, "root", nowMs),
      );
      yield* wait(steerStCalled!);

      const pendingSteer = yield* turn
        .steer("pending when stopped")
        .pipe(Effect.exit, Effect.forkScoped);
      yield* wait(stopStart!);
      const interrupt = yield* turn.interrupt().pipe(Effect.forkScoped);
      yield* wait(abortCalled!);
      yield* Fiber.join(interrupt);
      assert.isTrue(Exit.isFailure(yield* Fiber.join(pendingSteer)));
      assert.isTrue(Exit.isFailure(yield* Effect.exit(turn.steer("must not pass pending stop"))));
      assert.equal(promptCalls, 3);
      yield* push(ev.status("idle"));
      assert.equal((yield* turn.awaitTerminal()).status, "interrupted");
    }),
  );

  it.effect.each(["during", "idle-during-status", "busy-during-status"] as const)(
    "completes the turn when the session goes idle %s a rejected steer",
    (timing) =>
      Effect.gen(function* () {
        const [statusRead, statusRechecked] = [gate<void>(), gate<void>()];
        let statusCalls = 0;
        let eventsRef!: ReturnType<typeof asyncEventStream>;
        const promptIds: Array<string> = [];
        const { harness, thread, push, nativeEvents } = yield* openHarness({
          suffix: `steer-rejected-${timing}`,
          session: {
            status: async () => {
              statusCalls++;
              statusRead.resolve();
              if (timing === "busy-during-status") {
                if (statusCalls === 1)
                  return (await eventsRef.push(ev.status("busy")), ok({ root: { type: "idle" } }));
                statusRechecked.resolve();
                return ok({ root: { type: statusCalls === 2 ? "busy" : "idle" } });
              }
              if (timing === "idle-during-status" && statusCalls === 1)
                return (await eventsRef.push(ev.status("idle")), ok({ root: { type: "busy" } }));
              return ok({ root: { type: "idle" } });
            },
            promptAsync: async (i: { messageID: string }) => {
              promptIds.push(i.messageID);
              if (promptIds.length === 1) return ok(true);
              if (timing === "during") await eventsRef.push(ev.status("idle"));
              throw new Error("steer rejected", { cause: { body: "steer rejected", status: 503 } });
            },
          },
        });
        eventsRef = nativeEvents;
        const turn = yield* thread.startTurn("hello");
        yield* push(ev.user(promptIds[0]!, "root", DateTime.toEpochMillis(yield* DateTime.now)));
        yield* turn.awaitStarted();
        assert.isTrue(Exit.isFailure(yield* Effect.exit(turn.steer("also cover README"))));
        yield* wait(statusRead);
        if (timing === "busy-during-status") {
          assert.equal(
            yield* Effect.raceFirst(
              wait(statusRechecked).pipe(Effect.as("rechecked")),
              turn.awaitTerminal().pipe(Effect.as("completed")),
            ),
            "rechecked",
          );
          assert.equal(harness.providerTurns().at(-1)?.status, "running");
          yield* push(ev.status("idle"));
        }
        assert.equal((yield* turn.awaitTerminal()).status, "completed");
        if (timing !== "busy-during-status")
          assert.equal(statusCalls, timing === "idle-during-status" ? 2 : 1);
      }),
  );

  it.effect.each(["preparing", "submitted"] as const)("stops a pending prompt (%s)", (stage) =>
    Effect.gen(function* () {
      const [promptStarted, abortCalled] = [gate<void>(), gate<void>()];
      let [abortCalls, promptCalls] = [0, 0];
      const { harness, thread, push } = yield* openHarness({
        suffix: "initial-stop",
        sdk: {
          mcp: { add: async () => ok(true) },
          command: {
            list: async (_i: unknown, o?: { signal?: AbortSignal }) => (
              promptStarted.resolve(),
              await waitAbort(o?.signal),
              ok([])
            ),
          },
        },
        session: {
          promptAsync: async (_i: unknown, o?: { signal?: AbortSignal }) => (
            (promptCalls += 1),
            promptStarted.resolve(),
            await waitAbort(o?.signal, true),
            ok(true)
          ),
          status: async () => ok({ root: { type: "idle" as const } }),
          message: async () => ({ response: { status: 404 }, error: { name: "NotFoundError" } }),
          abort: async () => ((abortCalls += 1), abortCalled.resolve(), ok(true)),
        },
      });
      const start = yield* thread
        .startTurn(stage === "preparing" ? "/hello" : "hello")
        .pipe(Effect.forkScoped);
      yield* wait(promptStarted);
      const started = yield* harness.awaitEventOf("provider_turn.updated");
      const interrupt = yield* harness.session
        .interruptTurn({
          providerThread: thread.currentProviderThread(),
          providerTurnId: started.providerTurn.id,
        })
        .pipe(Effect.forkScoped);
      yield* wait(abortCalled);
      const turn = yield* Fiber.join(start);
      yield* Fiber.join(interrupt);
      yield* push(ev.status("idle"));
      const terminal = yield* turn.awaitTerminal();
      assert.equal(abortCalls, 1);
      assert.equal(promptCalls, stage === "preparing" ? 0 : 1);
      assert.lengthOf(harness.terminals(), 1);
      assert.deepInclude(terminal, { status: "interrupted", failure: null });
      assert.equal(terminal.promptDropped, stage === "preparing" ? true : undefined);
      assert.isFalse(harness.eventsOf("provider_session.updated").some(isErrSess));
    }),
  );

  it.effect(
    "reports abort timeout, fails active turn on EOF, logs redacted diagnostics, and adopts identity",
    () =>
      Effect.gen(function* () {
        const abortCalled = gate<void>();
        let abortCalls = 0;
        const a = yield* openHarness({
          suffix: "abort-timeout",
          sdk: { mcp: { add: async () => ok(true) } },
          session: {
            status: async () => ok({ root: { type: "busy" } }),
            abort: async (_i: unknown, o?: { signal?: AbortSignal }) =>
              ++abortCalls > 1
                ? ok(true)
                : (abortCalled.resolve(), await waitAbort(o?.signal, true), ok(true)),
          },
        });
        const aTurn = yield* a.thread.startTurn("hello");
        const started = yield* aTurn.awaitStarted();
        const interrupt = yield* aTurn
          .interrupt({ providerTurnId: started.id })
          .pipe(Effect.flip, Effect.forkScoped);
        yield* wait(abortCalled);
        yield* TestClock.adjust("10 seconds");
        assert.deepInclude(yield* Fiber.join(interrupt), {
          _tag: "ProviderAdapterInterruptTimeoutError",
          providerThreadId: a.thread.currentProviderThread().id,
          providerTurnId: started.id,
        });

        const b = yield* openHarness({ suffix: "clean-event-eof" });
        const bTurn = yield* b.thread.startTurn("hello");
        b.nativeEvents.close();
        const terminal = yield* bTurn.awaitTerminal();
        yield* b.harness.awaitStreamExit();
        assert.isTrue(b.harness.eventsOf("provider_session.updated").some(isErrSess));
        assert.deepInclude(terminal, { status: "failed", threadDisposition: "broken" });
        assert.equal(terminal.failure?.class, "transport_error");
        assert.equal((yield* Effect.exit(b.thread.startTurn("again")))._tag, "Failure");

        const records: Array<unknown> = [];
        const log = makeOpenCodeProtocolLogger({
          nativeEventLogger: {
            filePath: "/tmp/provider-native.ndjson",
            write: (e) => Effect.sync(() => void records.push(e)),
            close: () => Effect.void,
          },
          idAllocator: yield* IdAllocator.IdAllocatorV2,
          providerInstanceId: ProviderInstanceId.make("opencode-test"),
          providerSessionId: ProviderSessionId.make("provider-session-opencode-test"),
          threadId: ThreadId.make("thread-opencode-test"),
        });
        const secret = "secret-opencode-prompt";
        yield* log({
          direction: "outgoing",
          messageKind: "request",
          method: "session.prompt",
          payload: { prompt: secret, nested: { token: secret } },
        });
        yield* log({
          direction: "incoming",
          messageKind: "notification",
          method: "message.part.delta",
          payload: { type: "message.part.delta", properties: { delta: secret } },
        });
        assert.lengthOf(records, 1);
        const serialized = encodeJson(records);
        assert.notInclude(serialized, secret);
        for (const exp of [
          '"protocol":"opencode-sdk.sse"',
          '"method":"session.prompt"',
          '"fieldCount":2',
        ])
          assert.include(serialized, exp);

        let n = 0;
        const createInputs: Array<unknown> = [];
        const c = yield* openHarness({
          suffix: "adopt",
          cwd: null,
          skipEnsure: true,
          session: {
            create: async (i: unknown) => (createInputs.push(i), ok(sess(`ses_native_${++n}`))),
          },
        });
        const now = yield* DateTime.now;
        const placeholder: OrchestrationV2ProviderThread = {
          id: ProviderThreadId.make("thread:provider:opencode:native-thread:pending:run:adopt:1"),
          driver: OPENCODE_PROVIDER,
          providerInstanceId: c.modelSelection.instanceId,
          providerSessionId: null,
          appThreadId: c.threadId,
          ownerNodeId: null,
          nativeThreadRef: null,
          nativeConversationHeadRef: null,
          status: "not_loaded",
          firstRunOrdinal: 1,
          lastRunOrdinal: 1,
          handoffIds: [],
          forkedFrom: null,
          createdAt: now,
          updatedAt: now,
        };
        const adopted = (yield* c.harness.ensureThread({
          threadId: c.threadId,
          existingProviderThread: placeholder,
        })).currentProviderThread();
        assert.equal(adopted.id, placeholder.id);
        assert.equal(adopted.nativeThreadRef?.nativeId, "ses_native_1");
        const minted = (yield* c.harness.ensureThread({
          threadId: c.threadId,
        })).currentProviderThread();
        assert.notEqual(minted.id, placeholder.id);
        assert.equal(minted.nativeThreadRef?.nativeId, "ses_native_2");
        for (const input of createInputs) assert.notProperty(input, "title");
      }),
  );

  it.effect("rewinding a native fork to its start keeps the inherited conversation", () =>
    Effect.gen(function* () {
      const history = [
        nUser("parent", "remember this"),
        nAsst("reply", [{ type: "text", text: "remembered" }]),
        nUser("child", "edit this"),
      ];
      let retained = history;
      const { session, thread } = yield* openHarness({
        session: {
          messages: async ({ sessionID }: { sessionID: string }) =>
            ok(sessionID === "rewound" ? retained : history),
          fork: async ({ messageID }: { messageID?: string }) => {
            if (messageID === undefined) return ok(sess("fork"));
            retained = history.slice(
              0,
              history.findIndex(({ info }) => info.id === messageID),
            );
            return ok(sess("rewound"));
          },
        },
      });
      const providerThread = yield* session.forkThread({
        sourceProviderThread: thread.currentProviderThread(),
        targetThreadId: ThreadId.make("child-thread"),
      });
      const dropped = { ...pTurn("dropped-turn", 1, "never-sent"), promptDropped: true as const };
      const rewind = (...turns: ReadonlyArray<OrchestrationV2ProviderTurn>) =>
        session.rollbackThread({
          providerThread,
          target: {
            type: "thread_start",
            checkpointId: CheckpointId.make("child-start"),
            appRunOrdinal: 0,
          },
          providerThreadTurns: turns.map((turn) => ({
            ...turn,
            providerThreadId: providerThread.id,
          })),
        });
      const result = yield* rewind(dropped, pTurn("child-turn", 2, "child"));
      assert.deepEqual(
        result.messages.map((message) => message.text),
        ["remember this", "remembered"],
      );
      assert.equal(
        (yield* rewind(pTurn("child-turn", 1, null)).pipe(Effect.flip))._tag,
        "ProviderAdapterRollbackThreadError",
      );
      assert.equal(
        (yield* rewind(dropped)).providerThread.nativeThreadRef?.nativeId,
        providerThread.nativeThreadRef?.nativeId,
      );
    }),
  );

  it.effect.each([false, true])(
    "rewinds by forking history and validating the retained boundary (invalid=%s)",
    (invalid) =>
      Effect.gen(function* () {
        const [sid, forkId] = ["rewind-source", "rewind-fork"];
        const calls: Array<string> = [];
        const removed = {
          info: { id: "first-user", sessionID: sid, role: "user", time: { created: 1 } },
          parts: [],
        };
        const { thread } = yield* openHarness({
          suffix: "rewind-fork",
          sid,
          session: {
            messages: async ({ sessionID }: { sessionID: string }) =>
              ok(sessionID === sid || invalid ? [removed] : []),
            fork: async ({ sessionID, messageID }: { sessionID: string; messageID: string }) => {
              assert.equal(sessionID, sid);
              assert.equal(messageID, "first-user");
              calls.push("fork");
              return ok(sess(forkId));
            },
            update: async () => (calls.push("permissions"), ok({})),
            revert: async () => {
              throw new Error("Native revert would change workspace files");
            },
          },
        });
        const effect = thread.rollback(
          {
            type: "thread_start",
            checkpointId: CheckpointId.make("rewind-checkpoint"),
            appRunOrdinal: 0,
          },
          [],
        );
        if (invalid) {
          assert.equal(
            (yield* effect.pipe(Effect.flip))._tag,
            "ProviderAdapterRollbackThreadError",
          );
          assert.deepEqual(calls, ["fork"]);
        } else {
          const result = yield* effect;
          assert.equal(result.providerThread.nativeThreadRef?.nativeId, forkId);
          assert.equal(result.messages.length, 0);
          assert.deepEqual(calls, ["fork", "permissions"]);
        }
      }),
  );

  it("maps runtime modes, sandbox policies, child bounds, admission, and revert boundaries", () => {
    const rOf = (m: Policy["runtimeMode"], ov: Partial<Policy> = {}) =>
      openCodePermissionRules(policyOf(m, ov));
    const approval = rOf("approval-required");
    const full = rOf("full-access");
    const ro = rOf("full-access", {
      approvalPolicy: "never",
      sandboxPolicy: { type: "readOnly", access: { type: "fullAccess" }, networkAccess: false },
    });
    const ws = rOf("auto-accept-edits", {
      approvalPolicy: "never",
      sandboxPolicy: {
        type: "workspaceWrite",
        writableRoots: ["/tmp/opencode-workspace"],
        networkAccess: true,
      },
    });
    const multi = rOf("approval-required", {
      workspace: { folders: [], extraRoots: ["/repos/api/", "/repos/api?", "/repos/a*"] },
    });
    checkPerms(approval, {
      read: "allow",
      edit: "ask",
      bash: "ask",
      doom_loop: "ask",
      unknown_plugin_tool: "ask",
      question: "allow",
    });
    checkPerms(rOf("auto-accept-edits"), { edit: "allow", bash: "ask" });
    checkPerms(full, { bash: "allow", edit: "allow" });
    checkPerms(
      rOf("full-access", { approvalPolicy: { granular: { request_permissions: true } } }),
      { bash: "ask", read: "allow" },
    );
    checkPerms(
      rOf("approval-required", {
        sandboxPolicy: {
          type: "workspaceWrite",
          writableRoots: ["/tmp/opencode-workspace"],
          networkAccess: false,
        },
      }),
      { edit: "ask" },
    );
    checkPerms(ro, {
      read: "allow",
      edit: "deny",
      bash: "deny",
      webfetch: "deny",
      doom_loop: "deny",
      unknown_plugin_tool: "deny",
      external_directory: "allow",
    });
    checkPerms(ws, { edit: "allow", bash: "deny", webfetch: "allow" });
    checkPerms(multi, { edit: "ask" });

    assert.equal(
      permAction(
        full.filter((r) => r.permission === "external_directory" || r.action === "deny"),
        "external_directory",
      ),
      "allow",
    );
    assert.deepEqual(
      multi
        .filter((r) => r.permission === "external_directory" && r.action === "allow")
        .map((r) => r.pattern),
      ["/repos/api/*"],
    );
    assert.notDeepInclude(approval, {
      permission: "external_directory",
      pattern: "/repos/api/*",
      action: "allow",
    });
    assert.deepInclude(ws, {
      permission: "external_directory",
      pattern: "/tmp/opencode-workspace/*",
      action: "allow",
    });

    const td = { permission: "task", pattern: "*", action: "deny" as const };
    const allows = ["bash", "edit", "*"].map((permission) => ({
      permission,
      pattern: "*",
      action: "allow" as const,
    }));
    const child = openCodeChildPermissionRules;
    const fc = child(full, [td]);
    const ic = approval.filter((r) => r.permission === "external_directory" || r.action === "deny");
    checkPerms(fc, { read: "allow", bash: "allow", task: "deny" });
    checkPerms(ic, { bash: "deny", edit: "deny", unknown_plugin_tool: "deny" });
    checkPerms(child(approval, [...ic, td]), { bash: "ask", task: "deny" });
    checkPerms(child(approval, fc, full), { bash: "ask", task: "deny" });
    checkPerms(child(approval, [...allows, td]), {
      bash: "ask",
      edit: "ask",
      unknown_plugin_tool: "ask",
      task: "deny",
    });
    checkPerms(child(ro, [...allows, td]), { bash: "deny", edit: "deny", task: "deny" });
    checkPerms(child(approval, fc), {
      bash: "ask",
      edit: "ask",
      external_directory: "ask",
      task: "deny",
    });
    checkPerms(child(full, child(approval, [td])), {
      read: "allow",
      bash: "allow",
      edit: "allow",
      task: "deny",
    });
    for (const prev of [[], full])
      checkPerms(child(approval, [...full, td], prev), {
        bash: "ask",
        external_directory: "ask",
        task: "deny",
      });

    const adm = {
      admissionPending: true,
      admissionAccepted: false,
      admissionMessageObserved: false,
      idleDuringAdmission: true,
    };
    assert.equal(advanceOpenCodePromptAdmission(adm, "assistant-completed"), "release");
    assert.deepEqual(adm, {
      admissionPending: false,
      admissionAccepted: true,
      admissionMessageObserved: true,
      idleDuringAdmission: true,
    });

    const [t1, syn, t3] = [
      pTurn("turn:1", 1, "msg-user-1"),
      pTurn("turn:2", 2, null),
      pTurn("turn:3", 3, "msg-user-3"),
    ];
    assert.equal(openCodeBoundaryAfterProviderTurn([t3, t1, syn], t1.id), "msg-user-3");
    assert.isUndefined(openCodeBoundaryAfterProviderTurn([t1, syn, t3], t3.id));
  });
});

it.live.each([true, false])("opens an authenticated OpenCode session (external=%s)", (external) =>
  Effect.gen(function* () {
    const password = external ? "settings-password" : "environment-password";
    const requests: Array<string> = [];
    const eventGate = gate<void>();
    const server = yield* Effect.acquireRelease(
      Effect.promise(
        () =>
          new Promise<ReturnType<typeof NodeHttp.createServer>>((resolve) => {
            const srv = NodeHttp.createServer((req, res) => {
              if (
                req.headers.authorization !==
                `Basic ${Buffer.from(`opencode:${password}`).toString("base64")}`
              )
                return void res.writeHead(401).end("Unauthorized");
              const { pathname } = new URL(req.url!, "http://localhost");
              requests.push(pathname);
              if (pathname === "/event") {
                res.writeHead(200, { "Content-Type": "text/event-stream" });
                res.write(": connected\n\n");
                return eventGate.resolve();
              }
              res.writeHead(200, { "Content-Type": "application/json" });
              res.end(
                JSON.stringify(
                  pathname.endsWith("/children")
                    ? []
                    : pathname === "/session"
                      ? sess("native-auth")
                      : { healthy: true, version: "1.14.19" },
                ),
              );
            });
            srv.listen(0, "127.0.0.1", () => resolve(srv));
          }),
      ),
      (srv) =>
        Effect.promise(
          () => new Promise<void>((r) => (srv.closeAllConnections(), srv.close(() => r()))),
        ),
    );
    const addr = server.address();
    if (!addr || typeof addr === "string") return assert.fail("expected tcp server address");
    const url = `http://127.0.0.1:${addr.port}`;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    let managedStarts = 0;
    const runtimeLayer = OpenCodeRuntime.layer.pipe(
      Layer.provide(
        Layer.succeed(
          ChildProcessSpawner.ChildProcessSpawner,
          ChildProcessSpawner.make((command) => {
            if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected pipeline");
            assert.include(command.args, "serve");
            assert.equal(command.options.env?.OPENCODE_SERVER_PASSWORD, password);
            managedStarts += 1;
            return spawner.spawn(
              ChildProcess.make(
                process.execPath,
                [
                  "-e",
                  `console.log("server listening on " + process.argv[1]); setInterval(() => {}, 1000)`,
                  url,
                ],
                command.options,
              ),
            );
          }),
        ),
      ),
      Layer.provide(OpenCodeServerLedger.layerTest),
      Layer.provideMerge(NodeServices.layer),
    );
    const instanceId = ProviderInstanceId.make("opencode-auth");
    const adapter = yield* makeOpenCodeAdapter({
      instanceId,
      settings: yield* decodeSettings({
        serverUrl: external ? url : "",
        ...(external ? { serverPassword: password } : {}),
      }),
      environment: { OPENCODE_SERVER_PASSWORD: "environment-password" },
    }).pipe(Effect.provide(runtimeLayer));
    const harness = yield* AdapterHarness.open(adapter, {
      threadId: ThreadId.make("thread-opencode-auth"),
      providerSessionId: ProviderSessionId.make("session-opencode-auth"),
      modelSelection: { instanceId, model: "anthropic/claude-sonnet", options: [] },
      runtimePolicy: { runtimeMode: "full-access", interactionMode: "default", cwd: null },
    });
    yield* harness.ensureThread();
    assert.include(requests, "/session");
    yield* wait(eventGate);
    assert.include(requests, "/event");
    assert.include(requests, "/global/health");
    assert.equal(managedStarts, external ? 0 : 1);
  }).pipe(Effect.scoped, Effect.provide(testLayer)),
);
