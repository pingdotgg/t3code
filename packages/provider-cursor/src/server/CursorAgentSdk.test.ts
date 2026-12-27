import type { ListRunsOptions, SDKAgent } from "@cursor/sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type * as Cause from "effect/Cause";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as Queue from "effect/Queue";
import * as Scope from "effect/Scope";
import * as Sink from "effect/Sink";
import * as Stdio from "effect/Stdio";
import * as Stream from "effect/Stream";
import { vi } from "vite-plus/test";

import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import * as CursorSdk from "./CursorSdk.ts";
import { runCursorSdkWorkerWithStdio } from "./CursorAgentSdkWorker.ts";
import { encodeWorkerFrame } from "./CursorAgentSdkWorkerProtocol.ts";

const cursorSdkMock = vi.hoisted(() => {
  const closeExecutionOrder: Array<string> = [];
  const runOperations: Array<string> = [];
  let agentCloseFailure: unknown;
  // The local store lists runs oldest first, like the real SDK.
  let storedRuns: Array<{ readonly id: string; readonly status: string }> = [];
  const runWait = vi.fn(async () => ({
    id: "run-cursor-agent-sdk-test",
    requestId: "request-cursor-agent-sdk-test",
    status: "finished",
    result: "ok",
    model: { id: "default" },
    durationMs: 1,
  }));
  const runCancel = vi.fn(async () => {});
  const runSteer = vi.fn(async () => "complete_delivered" as const);
  const agentClose = vi.fn(() => {
    closeExecutionOrder.push("sdk:agent.close");
    if (agentCloseFailure !== undefined) {
      throw agentCloseFailure;
    }
  });
  const send = vi.fn(
    async (
      _message: unknown,
      options: { readonly onDelta?: (input: { readonly update: unknown }) => Promise<void> },
    ) => {
      runOperations.push("run.start");
      if (storedRuns.some((run) => run.status === "running")) {
        throw new Error("Agent agent-cursor-agent-sdk-test already has active run");
      }
      await options.onDelta?.({
        update: {
          type: "assistant-message-chunk",
          text: "hello",
        },
      });
      return {
        id: "run-cursor-agent-sdk-test",
        agentId: "agent-cursor-agent-sdk-test",
        wait: runWait,
        cancel: runCancel,
        steer: runSteer as typeof runSteer | undefined,
      };
    },
  );
  const summarize = vi.fn(async () => ({
    id: "run-cursor-agent-sdk-summarize",
    agentId: "agent-cursor-agent-sdk-test",
    wait: runWait,
    cancel: runCancel,
    steer: undefined,
  }));
  const create = vi.fn(async (_options?: unknown) => ({
    agentId: "agent-cursor-agent-sdk-test",
    send,
    summarize,
    close: agentClose,
  }));
  const resumeTurn = vi.fn<NonNullable<SDKAgent["resumeTurn"]>>();
  const resume = vi.fn(async () => ({
    agentId: "agent-cursor-agent-sdk-test",
    send,
    resumeTurn,
    close: agentClose,
  }));
  const listRuns = vi.fn(async (_agentId: string, options?: ListRunsOptions) => {
    runOperations.push("agent.listRuns");
    // Mirrors the SDK's opaque cursor pagination with its default page size of 50.
    const offset = options?.cursor === undefined ? 0 : Number(options.cursor);
    const end = offset + (options?.limit ?? 50);
    return {
      items: storedRuns.slice(offset, end),
      ...(end < storedRuns.length ? { nextCursor: String(end) } : {}),
    };
  });
  const cancelRun = vi.fn(async (runId: string) => {
    runOperations.push("agent.cancelRun");
    storedRuns = storedRuns.map((run) =>
      run.id === runId ? { ...run, status: "cancelled" } : run,
    );
  });

  const sqliteOpen = vi.fn<() => Promise<unknown>>(async () => undefined);
  const prewarmRelease = vi.fn(async () => {});
  const prewarmLocalWorkspace = vi.fn(
    async (_options: { readonly local?: { readonly sandboxOptions?: unknown } }) => prewarmRelease,
  );
  const createAgentPlatform = vi.fn(async () => ({ prewarmLocalWorkspace }));

  return {
    agentClose,
    cancelRun,
    closeExecutionOrder,
    create,
    listRuns,
    resume,
    resumeTurn,
    runOperations,
    runCancel,
    runSteer,
    runWait,
    send,
    summarize,
    createAgentPlatform,
    prewarmLocalWorkspace,
    prewarmRelease,
    sqliteOpen,
    setAgentCloseFailure: (failure: unknown) => {
      agentCloseFailure = failure;
    },
    setStoredRuns: (runs: Array<{ readonly id: string; readonly status: string }>) => {
      storedRuns = runs;
    },
  };
});

vi.mock("./sdk.ts", () => ({
  loadCursorSdk: () => ({
    Agent: {
      create: cursorSdkMock.create,
      resume: cursorSdkMock.resume,
      listRuns: cursorSdkMock.listRuns,
      cancelRun: cursorSdkMock.cancelRun,
      messages: {
        list: vi.fn(async () => []),
      },
    },
    createAgentPlatform: cursorSdkMock.createAgentPlatform,
  }),
  loadCursorSqlite: () => ({ SqliteLocalAgentStore: { open: cursorSdkMock.sqliteOpen } }),
}));

const layerTest = CursorAgentSdk.layer.pipe(
  Layer.provide(
    Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, {
      native: {
        filePath: "cursor-agent-sdk-test.log",
        write: (event: unknown) =>
          Effect.sync(() => {
            if (
              typeof event === "object" &&
              event !== null &&
              Reflect.get(Reflect.get(event, "event"), "payload")?.type === "agent.close"
            ) {
              cursorSdkMock.closeExecutionOrder.push("protocol:agent.close");
            }
          }),
        close: () => Effect.void,
      },
      canonical: undefined,
    }),
  ),
  Layer.provide(CursorSdk.layer),
  Layer.provide(NodeServices.layer),
);

// The SDK reads its catalog env when Agent.create or agent.send validates the model.
function recordCatalogEnvAtSend() {
  const envKey = "CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON";
  const prev = process.env[envKey];
  delete process.env[envKey];
  const sendImpl = cursorSdkMock.send.getMockImplementation()!;
  const summarizeImpl = cursorSdkMock.summarize.getMockImplementation()!;
  const seen: Array<string | undefined> = [];
  cursorSdkMock.send.mockImplementation(async (message, options) => {
    seen.push(process.env[envKey]);
    return sendImpl(message, options);
  });
  cursorSdkMock.summarize.mockImplementation(async () => {
    seen.push(process.env[envKey]);
    return summarizeImpl();
  });
  return {
    seen,
    restore: () => {
      cursorSdkMock.send.mockImplementation(sendImpl);
      cursorSdkMock.summarize.mockImplementation(summarizeImpl);
      if (prev === undefined) delete process.env[envKey];
      else process.env[envKey] = prev;
    },
  };
}

function recordCatalogEnvAtCreate() {
  const envKey = "CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON";
  const prev = process.env[envKey];
  delete process.env[envKey];
  const createImpl = cursorSdkMock.create.getMockImplementation()!;
  const seen: Array<string | undefined> = [];
  cursorSdkMock.create.mockImplementation(async (options) => {
    seen.push(process.env[envKey]);
    return createImpl(options);
  });
  cursorSdkMock.sqliteOpen.mockImplementation(async () => ({ dispose: async () => {} }));
  return {
    seen,
    restore: () => {
      cursorSdkMock.create.mockImplementation(createImpl);
      cursorSdkMock.sqliteOpen.mockImplementation(async () => undefined);
      if (prev === undefined) delete process.env[envKey];
      else process.env[envKey] = prev;
    },
  };
}

describe("CursorAgentSdkRunner", () => {
  it.effect("resumes from the original store after the working directory changes", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-resume-" });
      const loaders = yield* Effect.promise(() =>
        vi.importActual<typeof import("./sdk.ts")>("./sdk.ts"),
      );
      const sdk = loaders.loadCursorSdk();
      const store = new sdk.JsonlLocalAgentStore(workspace);
      const storeCwd = `${workspace}/checkout`;
      const cwd = `${workspace}/worktree`;
      const platform = yield* Effect.promise(() =>
        sdk.createAgentPlatform({ localStore: store, workspaceRef: storeCwd }),
      );
      const { agent, run } = yield* Effect.promise(() =>
        platform.store.createAgent({ agentId: "agent-moved", workspaceRef: storeCwd }),
      );
      const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
        Effect.provideService(CursorSdk.CursorSdk, {
          load: loaders.loadCursorSdk,
          loadSqlite: loaders.loadCursorSqlite,
        }),
      );
      const session = yield* runner.open({
        operation: "resume",
        agentId: agent.agentId,
        storeCwd,
        options: { apiKey: "synthetic-cursor-key", local: { cwd, store } },
        threadId: ThreadId.make("moved-workspace"),
        providerSessionId: ProviderSessionId.make("moved-workspace"),
      });
      assert.equal(session.agentId, agent.agentId);
      assert.deepStrictEqual(yield* session.listMessages, []);
      assert.strictEqual(yield* session.readContextUsage!, undefined);

      // Cursor's conversation holds a run's request only once that run saved its own checkpoint.
      assert.isFalse(yield* session.runCheckpointed!());
      yield* Effect.promise(() => platform.store.markRunStarting(agent.agentId, run.runId));
      yield* Effect.promise(() =>
        platform.store.patchCheckpoint(agent.agentId, run.runId, {
          blobId: "checkpoint-1",
          storeKind: "local",
        }),
      );
      assert.isTrue(yield* session.runCheckpointed!());
      yield* Effect.promise(() =>
        platform.store.markRunTerminal(agent.agentId, run.runId, { status: "CANCELLED" }),
      );
      // This run predates resume metadata. Reaching model validation needs no Cursor account.
      const resumeFailure = yield* session.send({ message: "", resume: true }).pipe(Effect.flip);
      assert.match(String(resumeFailure.cause), /local SDK agents require an explicit `model`/i);
      const followUp = yield* Effect.promise(() =>
        platform.store.createFollowUpRun(agent.agentId, {}),
      );
      assert.isFalse(yield* session.runCheckpointed!(), "the follow-up has no checkpoint yet");
      assert.isTrue(yield* session.runCheckpointed!(run.runId));
      assert.isFalse(yield* session.runCheckpointed!(followUp.runId));
      yield* session.close;
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("rewinds the agent to the state its first unwound run started from", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const workspace = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-rewind-" });
      const loaders = yield* Effect.promise(() =>
        vi.importActual<typeof import("./sdk.ts")>("./sdk.ts"),
      );
      const sdk = loaders.loadCursorSdk();
      const store = new sdk.JsonlLocalAgentStore(workspace);
      const platform = yield* Effect.promise(() =>
        sdk.createAgentPlatform({ localStore: store, workspaceRef: workspace }),
      );
      const { agent, run: first } = yield* Effect.promise(() =>
        platform.store.createAgent({ agentId: "agent-rewind", workspaceRef: workspace }),
      );
      const finishRun = (runId: string, state: string) =>
        Effect.promise(async () => {
          const checkpoint = await platform.checkpointStore.saveCheckpoint(agent.agentId, {
            toBinary: () => new TextEncoder().encode(state),
          });
          await platform.store.patchCheckpoint(agent.agentId, runId, checkpoint);
          await platform.store.markRunTerminal(agent.agentId, runId, { status: "FINISHED" });
          return checkpoint.blobId;
        });
      const followUp = Effect.promise(() => platform.store.createFollowUpRun(agent.agentId, {}));
      const head = Effect.promise(
        async () => (await platform.store.getAgent(agent.agentId))?.latestCheckpointRef?.blobId,
      );

      const afterFirst = yield* finishRun(first.runId, "after first");
      const second = yield* followUp;
      yield* finishRun(second.runId, "after second");
      const third = yield* followUp;
      const afterThird = yield* finishRun(third.runId, "after third");

      const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(() => undefined).pipe(
        Effect.provideService(CursorSdk.CursorSdk, {
          load: loaders.loadCursorSdk,
          loadSqlite: loaders.loadCursorSqlite,
        }),
      );
      const session = yield* runner.open({
        operation: "resume",
        agentId: agent.agentId,
        storeCwd: workspace,
        options: { apiKey: "synthetic-cursor-key", local: { cwd: workspace, store } },
        threadId: ThreadId.make("rewind"),
        providerSessionId: ProviderSessionId.make("rewind"),
      });

      yield* session.rewindAfterRun!(third.runId);
      assert.strictEqual(yield* head, afterThird, "nothing ran after the kept run");
      yield* session.rewindAfterRun!(first.runId);
      assert.strictEqual(yield* head, afterFirst);
      yield* session.close;
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("recovers abandoned sends and leaves native resume conflicts to the SDK", () =>
    Effect.gen(function* () {
      cursorSdkMock.runOperations.length = 0;
      cursorSdkMock.listRuns.mockClear();
      cursorSdkMock.cancelRun.mockClear();
      cursorSdkMock.setStoredRuns([
        ...Array.from({ length: 50 }, (_, index) => ({
          id: `run-terminal-${index}`,
          status: index === 0 ? "cancelled" : "finished",
        })),
        { id: "run-stale", status: "running" },
      ]);

      const runner = yield* CursorAgentSdk.CursorAgentSdkRunner;
      const session = yield* runner.open({
        operation: "resume",
        agentId: "agent-cursor-agent-sdk-test",
        options: { model: { id: "default" }, mode: "agent", local: { cwd: process.cwd() } },
        threadId: ThreadId.make("thread-cursor-agent-sdk-stale-run-test"),
        providerSessionId: ProviderSessionId.make(
          "provider-session-cursor-agent-sdk-stale-run-test",
        ),
      });
      assert.deepStrictEqual(cursorSdkMock.runOperations, []);
      const busy = new Error("Agent agent-cursor-agent-sdk-test already has active run");
      cursorSdkMock.resumeTurn.mockRejectedValueOnce(busy);
      const failure = yield* session.send({ message: "", resume: true }).pipe(Effect.flip);
      assert.strictEqual(failure.cause, busy);
      assert.deepStrictEqual(cursorSdkMock.runOperations, []);

      const run = yield* session.send({ message: "continue" });
      yield* run.wait;

      assert.deepStrictEqual(cursorSdkMock.runOperations, [
        "run.start",
        "agent.listRuns",
        "agent.listRuns",
        "agent.cancelRun",
        "run.start",
      ]);
      assert.deepStrictEqual(cursorSdkMock.listRuns.mock.calls[0], [
        "agent-cursor-agent-sdk-test",
        { runtime: "local", cwd: process.cwd() },
      ]);
      assert.strictEqual(cursorSdkMock.listRuns.mock.calls.length, 2);
      assert.deepStrictEqual(cursorSdkMock.listRuns.mock.calls[1], [
        "agent-cursor-agent-sdk-test",
        { runtime: "local", cwd: process.cwd(), cursor: "50" },
      ]);
      assert.deepStrictEqual(cursorSdkMock.cancelRun.mock.calls[0], [
        "run-stale",
        {
          runtime: "local",
          cwd: process.cwd(),
        },
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("reports only the current agent’s background shell starts and exits in order", () =>
    Effect.gen(function* () {
      const start = (conversationId: string, id: number) => {
        let complete: (completion: object) => void = () => {};
        const abort = vi.fn();
        (Reflect.get(globalThis, Symbol.for("@cursor/sdk.backgroundShell")) as Function)({
          conversationId,
          command: "sleep 60",
          shell: {
            id,
            pid: id + 1,
            abort,
            onComplete: (listener: typeof complete) => (complete = listener),
          },
        });
        return { abort, complete: (completion: object) => complete(completion) };
      };
      const events: Array<object> = [];
      const stops: Array<() => void> = [];
      const reported = yield* Deferred.make<void>();
      const runner = yield* CursorAgentSdk.CursorAgentSdkRunner;
      const session = yield* runner.open({
        operation: "create",
        options: {},
        threadId: ThreadId.make("thread-cursor-agent-sdk-background"),
        providerSessionId: ProviderSessionId.make("provider-session-cursor-agent-sdk-background"),
      });
      const run = yield* session.send({
        message: "watch it",
        onBackgroundShell: (event) =>
          Effect.gen(function* () {
            if (event.type === "started") {
              const { stop, ...started } = event;
              stops.push(stop);
              events.push(started);
              return;
            }
            events.push(event);
            if (!event.stopped) yield* Deferred.succeed(reported, undefined);
          }),
      });
      yield* run.wait;

      const killed = start("agent-cursor-agent-sdk-test", 10);
      const finished = start("agent-cursor-agent-sdk-test", 20);
      start("agent-someone-else", 30);
      killed.complete({ code: null, aborted: true });
      finished.complete({ code: 3, aborted: false, outputPath: "/terminals/20.txt" });
      yield* Deferred.await(reported);
      stops[0]!();

      assert.strictEqual(killed.abort.mock.calls.length, 1);
      const shell = (id: string, pid: number) => ({ id, pid, command: "sleep 60" });
      assert.deepStrictEqual(events, [
        { ...shell("10", 11), type: "started" },
        { ...shell("20", 21), type: "started" },
        {
          ...shell("10", 11),
          type: "ended",
          stopped: true,
          exitCode: undefined,
          outputPath: undefined,
        },
        {
          ...shell("20", 21),
          type: "ended",
          stopped: false,
          exitCode: 3,
          outputPath: "/terminals/20.txt",
        },
      ]);
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect("forwards Run.steer and reports a missing method as a follow-up", () =>
    Effect.gen(function* () {
      cursorSdkMock.runSteer.mockClear();
      const runner = yield* CursorAgentSdk.CursorAgentSdkRunner;
      const session = yield* runner.open({
        operation: "create",
        options: {},
        threadId: ThreadId.make("thread-cursor-agent-sdk-steer"),
        providerSessionId: ProviderSessionId.make("provider-session-cursor-agent-sdk-steer"),
      });
      const run = yield* session.send({ message: "continue" });
      assert.equal(yield* run.steer!("keep going"), "complete_delivered");
      assert.deepStrictEqual(cursorSdkMock.runSteer.mock.calls, [["keep going"]]);

      cursorSdkMock.runSteer.mockImplementationOnce(async () => {
        throw new Error("steer transport failed");
      });
      const failed = yield* run.steer!("again").pipe(Effect.exit);
      assert(Exit.isFailure(failed));

      cursorSdkMock.send.mockImplementationOnce(async () => ({
        id: "run-without-steer",
        agentId: "agent-cursor-agent-sdk-test",
        wait: cursorSdkMock.runWait,
        cancel: cursorSdkMock.runCancel,
        steer: undefined,
      }));
      const plain = yield* session.send({ message: "plain" });
      assert.equal(yield* plain.steer!("later"), "revert_to_followup");
    }).pipe(Effect.provide(layerTest)),
  );

  it.effect(
    "ref-counts one disposable SqliteLocalAgentStore with run-event persistence disabled per workspace",
    () =>
      Effect.gen(function* () {
        const dispose = vi.fn(async () => {});
        const fakeStore = {
          persistRunEvents: true,
          agents: { get: vi.fn() },
          runs: { list: vi.fn() },
          checkpoints: { save: vi.fn() },
          runEvents: { append: vi.fn(), list: vi.fn(), delete: vi.fn() },
          retainAgent: vi.fn(),
          dispose,
        };
        cursorSdkMock.sqliteOpen.mockClear();
        cursorSdkMock.sqliteOpen.mockResolvedValueOnce(fakeStore);
        cursorSdkMock.create.mockClear();

        const runner = yield* CursorAgentSdk.CursorAgentSdkRunner;
        const session = yield* runner.open({
          operation: "create",
          options: { local: { cwd: "/workspace/cursor-store-test" } },
          threadId: ThreadId.make("thread-cursor-agent-sdk-store"),
          providerSessionId: ProviderSessionId.make("provider-session-cursor-agent-sdk-store"),
        });
        const peer = yield* runner.open({
          operation: "create",
          options: { local: { cwd: "/workspace/cursor-store-test" } },
          threadId: ThreadId.make("thread-cursor-agent-sdk-store-peer"),
          providerSessionId: ProviderSessionId.make("provider-session-cursor-agent-sdk-store-peer"),
        });

        assert.deepStrictEqual(cursorSdkMock.sqliteOpen.mock.calls, [
          [{ workspaceRef: "/workspace/cursor-store-test" }],
        ]);
        const passedOptions = cursorSdkMock.create.mock.calls[0]?.[0] as
          | { readonly local?: { readonly store?: { readonly persistRunEvents?: boolean } } }
          | undefined;
        const peerOptions = cursorSdkMock.create.mock.calls[1]?.[0] as typeof passedOptions;
        const passedStore = passedOptions?.local?.store;
        assert.strictEqual(passedStore, fakeStore);
        assert.strictEqual(peerOptions?.local?.store, passedStore);
        assert.strictEqual(passedStore?.persistRunEvents, false);
        assert.equal(dispose.mock.calls.length, 0);

        // Closing one session keeps the shared workspace store alive; repeated close does not double-release.
        yield* session.close;
        yield* session.close;
        assert.equal(dispose.mock.calls.length, 0);

        yield* peer.close;
        assert.equal(dispose.mock.calls.length, 1);

        // Failed open disposes the newly opened store instead of leaking SQLite FDs.
        const failingDispose = vi.fn(async () => {});
        cursorSdkMock.sqliteOpen.mockResolvedValueOnce({ ...fakeStore, dispose: failingDispose });
        cursorSdkMock.create.mockRejectedValueOnce(new Error("boom"));
        const failed = yield* runner
          .open({
            operation: "create",
            options: { local: { cwd: "/workspace/cursor-store-fail" } },
            threadId: ThreadId.make("thread-cursor-agent-sdk-store-fail"),
            providerSessionId: ProviderSessionId.make(
              "provider-session-cursor-agent-sdk-store-fail",
            ),
          })
          .pipe(Effect.exit);
        assert(Exit.isFailure(failed));
        assert.equal(failingDispose.mock.calls.length, 1);
      }).pipe(Effect.provide(layerTest)),
  );

  it("feeds the model catalog env only for known models of a single account", () => {
    const envKey = "CURSOR_SDK_LOCAL_MODEL_CATALOG_JSON";
    const prev = process.env[envKey];
    delete process.env[envKey];
    try {
      const catalog = [{ id: "gpt-5", displayName: "GPT-5", aliases: ["gpt5"] }];
      const catalogJson = JSON.stringify(catalog);

      const sync = CursorAgentSdk.makeLocalModelCatalogEnvSync();
      sync(catalog, { apiKey: "key-a", model: { id: "gpt5" } });
      assert.equal(process.env[envKey], catalogJson);
      // An unknown model must reach the SDK's live GET /v1/models check.
      sync(catalog, { apiKey: "key-a", model: { id: "brand-new-model" } });
      assert.equal(process.env[envKey], undefined);
      sync(catalog, { apiKey: "key-a", model: { id: "gpt-5" } });
      assert.equal(process.env[envKey], catalogJson);
      // The worker is shared, so a second account must never validate against the first's catalog.
      sync(catalog, { apiKey: "key-b", model: { id: "gpt-5" } });
      assert.equal(process.env[envKey], undefined);
      sync(catalog, { apiKey: "key-a", model: { id: "gpt-5" } });
      assert.equal(process.env[envKey], undefined);

      const userCatalog = JSON.stringify([{ id: "custom-only", displayName: "Custom" }]);
      process.env[envKey] = userCatalog;
      CursorAgentSdk.makeLocalModelCatalogEnvSync()(catalog, {
        apiKey: "key-a",
        model: { id: "gpt-5" },
      });
      assert.equal(process.env[envKey], userCatalog);
    } finally {
      if (prev === undefined) delete process.env[envKey];
      else process.env[envKey] = prev;
    }
  });

  it.effect(
    "prewarmWorkspace primes sandbox support and holds the lease until its scope closes",
    () =>
      Effect.gen(function* () {
        cursorSdkMock.createAgentPlatform.mockClear();
        cursorSdkMock.prewarmLocalWorkspace.mockClear();
        cursorSdkMock.prewarmRelease.mockClear();

        const runner = yield* CursorAgentSdk.CursorAgentSdkRunner;
        assert.isDefined(runner.prewarmWorkspace);

        const scope = yield* Scope.make();
        yield* Scope.provide(
          runner.prewarmWorkspace!({
            options: {
              apiKey: "test-key",
              local: {
                cwd: "/workspace/prewarm-test",
                settingSources: ["user", "team", "mdm"],
                sandboxOptions: { enabled: false },
              },
            },
          }),
          scope,
        );

        // A Full access prewarm must not be the first executor: the SDK caches sandbox support per process.
        const prewarmCalls = cursorSdkMock.prewarmLocalWorkspace.mock.calls;
        assert.equal(prewarmCalls.length, 2);
        assert.deepEqual(prewarmCalls[0]?.[0]?.local?.sandboxOptions, { enabled: true });
        assert.deepEqual(prewarmCalls[1]?.[0]?.local?.sandboxOptions, { enabled: false });
        assert.equal(cursorSdkMock.prewarmRelease.mock.calls.length, 1);

        yield* Scope.close(scope, Exit.void);
        assert.equal(cursorSdkMock.prewarmRelease.mock.calls.length, 2);
      }).pipe(Effect.provide(layerTest)),
  );
  it.effect(
    "text generation for a second account never validates against the first's catalog",
    () =>
      Effect.gen(function* () {
        const catalogSeenByCreate = yield* Effect.acquireRelease(
          Effect.sync(recordCatalogEnvAtCreate),
          (recording) => Effect.sync(recording.restore),
        ).pipe(Effect.map((recording) => recording.seen));

        const stdin = yield* Queue.unbounded<string, Cause.Done>();
        const responses = new Map<number, Deferred.Deferred<void>>();
        const responded = (id: number) => {
          const deferred = Deferred.makeUnsafe<void>();
          responses.set(id, deferred);
          return deferred;
        };
        const stdout = Sink.forEach((chunk: string | Uint8Array) =>
          Effect.sync(() => {
            for (const line of String(chunk).split("\n")) {
              if (line.trim() === "") continue;
              const message = JSON.parse(line);
              if (message.type !== "response") continue;
              const deferred = responses.get(message.id);
              if (deferred !== undefined) Deferred.doneUnsafe(deferred, Exit.void);
            }
          }),
        );
        const worker = yield* runCursorSdkWorkerWithStdio().pipe(
          Effect.scoped,
          Effect.provideService(
            Stdio.Stdio,
            Stdio.make({
              args: Effect.succeed([]),
              stdin: Stream.fromQueue(stdin).pipe(Stream.encodeText),
              stdout: () => stdout,
              stderr: () => Sink.drain,
            }),
          ),
          Effect.forkScoped,
        );

        const opened = responded(1);
        yield* Queue.offer(
          stdin,
          encodeWorkerFrame({
            id: 1,
            type: "open",
            operation: "create",
            options: { apiKey: "key-a", model: { id: "model-a" }, local: { cwd: "/workspace/a" } },
            localModelCatalog: [{ id: "model-a", displayName: "Model A" }],
            threadId: ThreadId.make("catalog-account-a"),
            providerSessionId: ProviderSessionId.make("catalog-account-a"),
          }),
        );
        yield* Deferred.await(opened);
        const generated = responded(2);
        yield* Queue.offer(
          stdin,
          encodeWorkerFrame({
            id: 2,
            type: "textGenerate",
            prompt: "Title this thread",
            apiKey: "key-b",
            model: { id: "model-b" },
            cwd: "/workspace/b",
            stateRoot: "/workspace/b/.state",
          }),
        );
        yield* Deferred.await(generated);
        yield* Queue.end(stdin);
        yield* Fiber.await(worker);

        assert.deepStrictEqual(catalogSeenByCreate, [
          JSON.stringify([{ id: "model-a", displayName: "Model A" }]),
          undefined,
        ]);
      }).pipe(
        Effect.scoped,
        Effect.provide(CursorSdk.layer.pipe(Layer.provideMerge(NodeServices.layer))),
      ),
  );

  it.effect("synchronizes the managed model catalog env before each send on a reused session", () =>
    Effect.gen(function* () {
      const catalogSeenBySend = yield* Effect.acquireRelease(
        Effect.sync(recordCatalogEnvAtSend),
        (recording) => Effect.sync(recording.restore),
      ).pipe(Effect.map((recording) => recording.seen));

      const runner = yield* CursorAgentSdk.CursorAgentSdkRunner;
      const initialCatalog = [{ id: "model-a", displayName: "Model A" }];
      const refreshedCatalog = [
        { id: "model-a", displayName: "Model A" },
        { id: "model-b", displayName: "Model B" },
      ];
      const session = yield* runner.open({
        operation: "create",
        options: { apiKey: "key-a", model: { id: "model-a" } },
        localModelCatalog: initialCatalog,
        threadId: ThreadId.make("reused-catalog-sync"),
        providerSessionId: ProviderSessionId.make("reused-catalog-sync"),
      });

      const firstRun = yield* session.send({
        message: "switch to refreshed model",
        options: { model: { id: "model-b" } },
        localModelCatalog: refreshedCatalog,
      });
      yield* firstRun.wait;

      // Summarize uses the SDK's retained model (model-b), not the open-time model (model-a).
      const summarizeRun = yield* session.send({
        message: "/compress",
        summarize: true,
        options: { model: { id: "model-a" } },
        localModelCatalog: initialCatalog,
      });
      yield* summarizeRun.wait;

      // A model-less send also uses the retained model (model-b), not the open-time model (model-a).
      const retainedRun = yield* session.send({
        message: "continue with retained model",
        localModelCatalog: initialCatalog,
      });
      yield* retainedRun.wait;

      const uncachedRun = yield* session.send({
        message: "switch to uncached model",
        options: { model: { id: "model-c" } },
        localModelCatalog: refreshedCatalog,
      });
      yield* uncachedRun.wait;

      yield* session.close;

      assert.deepStrictEqual(catalogSeenBySend, [
        JSON.stringify(refreshedCatalog),
        undefined,
        undefined,
        undefined,
      ]);
    }).pipe(Effect.provide(layerTest)),
  );
});
