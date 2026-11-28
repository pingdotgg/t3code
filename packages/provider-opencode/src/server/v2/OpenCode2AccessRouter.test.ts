import { assert, describe, it } from "@effect/vitest";
import {
  MessageId,
  NodeId,
  ProviderInstanceId,
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  RuntimeRequestId,
  ThreadId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderSession,
  type OrchestrationV2ProviderThread,
  type RuntimeMode,
} from "@t3tools/contracts";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";
import { OPENCODE_PROVIDER } from "../adapter.ts";
import * as OpenCode2AccessRouter from "./OpenCode2AccessRouter.ts";

type Access = OpenCode2AccessRouter.Access;
type Event = ProviderAdapter.ProviderAdapterV2Event;

const at = DateTime.makeUnsafe("2026-11-28T00:00:00.000Z");
const instanceId = ProviderInstanceId.make("opencode");
const providerSessionId = ProviderSessionId.make("provider-session:router");
const modelSelection = { instanceId, model: "opencode/big-pickle" };
const policy = (runtimeMode: RuntimeMode, cwd = "/work/a") => ({
  runtimeMode,
  interactionMode: "default" as const,
  cwd,
});

const thread = (name: string): OrchestrationV2ProviderThread => ({
  id: ProviderThreadId.make(`provider-thread:${name}`),
  driver: OPENCODE_PROVIDER,
  providerInstanceId: instanceId,
  providerSessionId,
  appThreadId: ThreadId.make(`thread:${name}`),
  ownerNodeId: null,
  nativeThreadRef: { driver: OPENCODE_PROVIDER, nativeId: `ses_${name}`, strength: "strong" },
  nativeConversationHeadRef: null,
  status: "idle",
  firstRunOrdinal: null,
  lastRunOrdinal: null,
  handoffIds: [],
  forkedFrom: null,
  createdAt: at,
  updatedAt: at,
});

const providerSession = (
  status: OrchestrationV2ProviderSession["status"],
): OrchestrationV2ProviderSession => ({
  id: providerSessionId,
  driver: OPENCODE_PROVIDER,
  providerInstanceId: instanceId,
  status,
  cwd: "/work/a",
  model: "opencode/big-pickle",
  // The router never reads capabilities; each server reports its own.
  capabilities: {} as OrchestrationV2ProviderSession["capabilities"],
  createdAt: at,
  updatedAt: at,
  lastError: null,
});

const turn = (providerThread: OrchestrationV2ProviderThread, runtimeMode: RuntimeMode) => ({
  appThread: {} as OrchestrationV2AppThread,
  threadId: providerThread.appThreadId!,
  runId: RunId.make("run:router"),
  runOrdinal: 1,
  providerTurnOrdinal: 1,
  attemptId: RunAttemptId.make("attempt:router"),
  rootNodeId: NodeId.make("node:router"),
  providerThread,
  message: {
    messageId: MessageId.make("message:router"),
    text: "hi",
    attachments: [],
    createdBy: "user" as const,
    creationSource: "web" as const,
  },
  modelSelection,
  runtimePolicy: policy(runtimeMode),
});

const interrupt = (providerThread: OrchestrationV2ProviderThread) => ({
  providerThread,
  providerTurnId: ProviderTurnId.make("provider-turn:router"),
});

const pendingRequest = (id: string) => ({
  id: RuntimeRequestId.make(id),
  nodeId: NodeId.make("node:router"),
  providerTurnId: null,
  nativeRequestRef: null,
  kind: "command" as const,
  status: "pending" as const,
  responseCapability: { type: "message" as const },
  createdAt: at,
  resolvedAt: null,
});

const open = Effect.fnUntraced(function* (mode: RuntimeMode) {
  const log: Array<string> = [];
  const opened: Array<{
    readonly access: Access;
    readonly input: ProviderAdapter.ProviderAdapterV2OpenSessionInput;
  }> = [];
  const servers = new Map<
    Access,
    {
      readonly events: Queue.Queue<Event, ProviderAdapter.ProviderAdapterV2Error | Cause.Done>;
      readonly busy: Set<string>;
    }
  >();
  const router = yield* OpenCode2AccessRouter.make({
    input: {
      threadId: ThreadId.make("thread:opener"),
      providerSessionId,
      modelSelection,
      runtimePolicy: policy(mode),
    },
    open: (access, input) =>
      Effect.gen(function* () {
        opened.push({ access, input });
        const events = yield* Queue.unbounded<
          Event,
          ProviderAdapter.ProviderAdapterV2Error | Cause.Done
        >();
        const busy = new Set<string>();
        servers.set(access, { events, busy });
        const call = (name: string, providerThread: OrchestrationV2ProviderThread) =>
          Effect.sync(() => {
            log.push(`${access} ${name} ${providerThread.id}`);
          });
        const runtime: OpenCode2AccessRouter.AccessRuntime = {
          instanceId,
          driver: OPENCODE_PROVIDER,
          providerSessionId,
          providerSession: providerSession("ready"),
          events: Stream.fromQueue(events),
          hasPendingBackgroundWork: Effect.sync(() => busy.size > 0),
          hasPendingBackgroundWorkForThread: (providerThread) =>
            Effect.sync(() => busy.has(providerThread.id)),
          getModelContextWindow: () => (access === "fullAccess" ? 2 : 1),
          ensureThread: (input) =>
            Effect.sync(() => {
              const created = thread(`created-on-${access}`);
              log.push(`${access} ensureThread ${created.id} ${input.runtimePolicy.runtimeMode}`);
              return created;
            }),
          resumeThread: (input) =>
            call("resumeThread", input.providerThread).pipe(Effect.as(input.providerThread)),
          startTurn: (input) => call("startTurn", input.providerThread),
          resumeTurn: (input) => call("resumeTurn", input.providerThread),
          compactThread: (input) => call("compactThread", input.providerThread),
          steerTurn: (input) => call("steerTurn", input.providerThread),
          interruptTurn: (input) => call("interruptTurn", input.providerThread),
          awaitBackgroundTasks: (input) =>
            call("awaitBackgroundTasks", input.providerThread).pipe(Effect.as({ matched: [] })),
          stopTask: (input) => call("stopTask", input.providerThread),
          unloadThread: (input) => call("unloadThread", input.providerThread),
          respondToRuntimeRequest: (input) =>
            Effect.sync(() => {
              log.push(`${access} respond ${input.requestId}`);
            }),
          readThreadSnapshot: () => Effect.die("unused"),
          rollbackThread: () => Effect.die("unused"),
          forkThread: (input) =>
            call("forkThread", input.sourceProviderThread).pipe(
              Effect.as(thread(`fork-on-${access}`)),
            ),
        };
        return {
          runtime,
          release: (providerThread) =>
            Effect.sync(() => {
              log.push(`${access} release ${providerThread.id}`);
              return !busy.has(providerThread.id);
            }),
          ensureQuiet: (providerThread) => call("ensureQuiet", providerThread),
        } satisfies OpenCode2AccessRouter.AccessSession;
      }),
  });
  const server = (access: Access) => {
    const found = servers.get(access);
    assert.isDefined(found, `${access} server is open`);
    return found!;
  };
  return { router, log, opened, server };
});

describe("OpenCode2AccessRouter", () => {
  it.effect("opens the restricted server with the first restricted thread's own policy", () =>
    Effect.gen(function* () {
      const { router, log, opened } = yield* open("full-access");
      const supervised = thread("supervised");
      yield* router.resumeThread({
        providerThread: supervised,
        threadId: supervised.appThreadId!,
        modelSelection,
        runtimePolicy: policy("approval-required", "/work/b"),
      });
      assert.deepEqual(
        opened.map(({ access }) => access),
        ["fullAccess", "restricted"],
      );
      assert.deepInclude(opened[1]!.input, {
        threadId: supervised.appThreadId!,
        runtimePolicy: policy("approval-required", "/work/b"),
      });
      assert.deepEqual(log, [`restricted resumeThread ${supervised.id}`]);
    }),
  );

  it.effect("moves a thread to the server its new mode allows before its turn", () =>
    Effect.gen(function* () {
      const { router, log } = yield* open("approval-required");
      const moving = thread("moving");
      yield* router.resumeThread({ providerThread: moving, runtimePolicy: policy("auto") });
      yield* router.startTurn(turn(moving, "full-access"));
      yield* router.startTurn(turn(moving, "full-access"));
      yield* router.startTurn(turn(moving, "auto-accept-edits"));
      assert.deepEqual(log, [
        `restricted resumeThread ${moving.id}`,
        `restricted release ${moving.id}`,
        `fullAccess resumeThread ${moving.id}`,
        `fullAccess startTurn ${moving.id}`,
        `fullAccess startTurn ${moving.id}`,
        `fullAccess release ${moving.id}`,
        `restricted resumeThread ${moving.id}`,
        `restricted startTurn ${moving.id}`,
      ]);
    }),
  );

  it.effect("keeps a thread where it is while it still has work running", () =>
    Effect.gen(function* () {
      const { router, log, server } = yield* open("approval-required");
      const busy = thread("busy");
      yield* router.resumeThread({ providerThread: busy, runtimePolicy: policy("auto") });
      server("restricted").busy.add(busy.id);
      const exit = yield* Effect.exit(router.startTurn(turn(busy, "full-access")));
      assert.isTrue(Exit.isFailure(exit));
      assert.notInclude(log, `fullAccess startTurn ${busy.id}`);
      yield* router.interruptTurn(interrupt(busy));
      assert.include(log, `restricted interruptTurn ${busy.id}`);
    }),
  );

  it.effect("reaches a thread it never loaded only through the restricted server", () =>
    Effect.gen(function* () {
      const { router, log, opened } = yield* open("full-access");
      const unknown = thread("unknown");
      yield* router.interruptTurn(interrupt(unknown));
      assert.deepEqual(log, [`restricted interruptTurn ${unknown.id}`]);
      assert.equal(opened[1]!.input.runtimePolicy.runtimeMode, "approval-required");
    }),
  );

  it.effect("answers each approval on the server that asked for it", () =>
    Effect.gen(function* () {
      const { router, log, server } = yield* open("approval-required");
      yield* router.ensureThread({
        threadId: ThreadId.make("thread:full"),
        modelSelection,
        runtimePolicy: policy("full-access"),
      });
      yield* Queue.offer(server("fullAccess").events, {
        type: "runtime_request.updated",
        driver: OPENCODE_PROVIDER,
        runtimeRequest: pendingRequest("request:full"),
      });
      yield* router.events.pipe(Stream.take(1), Stream.runDrain);
      yield* router.respondToRuntimeRequest({ requestId: RuntimeRequestId.make("request:full") });
      assert.deepEqual(log.slice(-1), ["fullAccess respond request:full"]);
    }),
  );

  it.effect("learns where a subagent runs from the server that reports it", () =>
    Effect.gen(function* () {
      const { router, log, server } = yield* open("approval-required");
      yield* router.ensureThread({
        threadId: ThreadId.make("thread:full"),
        modelSelection,
        runtimePolicy: policy("full-access"),
      });
      const child = thread("child");
      yield* Queue.offer(server("fullAccess").events, {
        type: "provider_thread.updated",
        driver: OPENCODE_PROVIDER,
        providerThread: child,
      });
      yield* router.events.pipe(Stream.take(1), Stream.runDrain);
      yield* router.interruptTurn(interrupt(child));
      assert.deepEqual(log.slice(-1), [`fullAccess interruptTurn ${child.id}`]);
    }),
  );

  it.effect("reports the busiest server's status once per change", () =>
    Effect.gen(function* () {
      const { router, server } = yield* open("approval-required");
      yield* router.ensureThread({
        threadId: ThreadId.make("thread:full"),
        modelSelection,
        runtimePolicy: policy("full-access"),
      });
      const update = (access: Access, status: OrchestrationV2ProviderSession["status"]) =>
        Queue.offer(server(access).events, {
          type: "provider_session.updated",
          driver: OPENCODE_PROVIDER,
          providerSession: providerSession(status),
        });
      // A later event from the same server shows an update was forwarded as nothing.
      const marker = (access: Access) =>
        Queue.offer(server(access).events, {
          type: "provider_thread.updated",
          driver: OPENCODE_PROVIDER,
          providerThread: thread(`marker-${access}`),
        });
      const next = router.events.pipe(
        Stream.take(1),
        Stream.map((event) =>
          event.type === "provider_session.updated" ? event.providerSession.status : event.type,
        ),
        Stream.runCollect,
      );
      const seen: Array<string> = [];
      yield* update("fullAccess", "running");
      seen.push(...(yield* next));
      yield* update("restricted", "waiting");
      seen.push(...(yield* next));
      yield* update("fullAccess", "ready");
      yield* marker("fullAccess");
      seen.push(...(yield* next));
      yield* update("restricted", "ready");
      seen.push(...(yield* next));
      yield* update("restricted", "ready");
      yield* marker("restricted");
      seen.push(...(yield* next));
      assert.deepEqual(seen, [
        "running",
        "waiting",
        "provider_thread.updated",
        "ready",
        "provider_thread.updated",
      ]);
      assert.equal(router.providerSession.status, "ready");
    }),
  );

  it.effect("ends the session when either server's stream ends", () =>
    Effect.gen(function* () {
      const { router, server } = yield* open("approval-required");
      yield* router.ensureThread({
        threadId: ThreadId.make("thread:full"),
        modelSelection,
        runtimePolicy: policy("full-access"),
      });
      yield* Queue.end(server("fullAccess").events);
      yield* router.events.pipe(Stream.runDrain);
    }),
  );

  it.effect("forks onto the new thread's server after the source's server finds it quiet", () =>
    Effect.gen(function* () {
      const { router, log } = yield* open("full-access");
      const source = thread("source");
      yield* router.resumeThread({ providerThread: source, runtimePolicy: policy("full-access") });
      const fork = yield* router.forkThread({
        sourceProviderThread: source,
        targetThreadId: ThreadId.make("thread:fork"),
        modelSelection,
        runtimePolicy: policy("approval-required"),
      });
      yield* router.interruptTurn(interrupt(fork));
      assert.deepEqual(log, [
        `fullAccess resumeThread ${source.id}`,
        `fullAccess ensureQuiet ${source.id}`,
        `restricted forkThread ${source.id}`,
        `restricted interruptTurn ${fork.id}`,
      ]);
    }),
  );
});
