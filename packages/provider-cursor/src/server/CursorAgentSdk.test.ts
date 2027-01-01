import type { AgentOptions, ListRunsOptions, SDKAgent, SendOptions } from "@cursor/sdk";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderSessionId, ThreadId } from "@t3tools/contracts/baseSchemas";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Exit from "effect/Exit";
import * as Scope from "effect/Scope";
import { vi } from "vite-plus/test";

import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as CursorAgentSdk from "./CursorAgentSdk.ts";
import * as CursorSdk from "./CursorSdk.ts";
import { cursorStoreRoot } from "./workerEnvironment.ts";
import { type CursorStartupRequests, withCursorStartupRequests } from "./startupRequests.ts";

const readStartupRequests = () =>
  (
    Reflect.get(globalThis, Symbol.for("@cursor/sdk.startupRequests")) as
      | (() => CursorStartupRequests | undefined)
      | undefined
  )?.();

class PluginReply {
  readonly names: Array<string>;

  constructor(names: Array<string>) {
    this.names = names;
  }

  clone(): PluginReply {
    return new PluginReply([...this.names]);
  }
}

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
  const create = vi.fn(async (_options?: unknown) => ({
    agentId: "agent-cursor-agent-sdk-test",
    send,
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
    createAgentPlatform: vi.fn(),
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

describe("CursorAgentSdkRunner", () => {
  it("isolates concurrent startup reads and clones each consumer's plugin reply", async () => {
    const transport = {};
    const ready = Promise.withResolvers<void>();
    let preparing = 0;
    await Promise.all(
      ["first", "second"].map((name) =>
        withCursorStartupRequests(new AbortController().signal, async () => {
          const requests = readStartupRequests()!;
          const original = new PluginReply([name]);
          const load = vi.fn(async () => original);
          const replies = Promise.all([
            requests.plugins(transport, load),
            requests.plugins(transport, load),
          ]);
          if (++preparing === 2) ready.resolve();
          await ready.promise;
          assert.strictEqual(readStartupRequests(), requests);
          const [first, second] = await replies;
          assert.equal(load.mock.calls.length, 1);
          first.names.push("changed");
          assert.deepStrictEqual(second.names, [name]);
          assert.deepStrictEqual(original.names, [name]);
          await requests.plugins({}, load);
          assert.equal(load.mock.calls.length, 2);
        }),
      ),
    );
    assert.isUndefined(readStartupRequests());
  });

  it("retries rejected startup reads and keeps a refreshed read after an older failure", async () => {
    await withCursorStartupRequests(new AbortController().signal, async () => {
      const requests = readStartupRequests()!;
      const transport = {};
      const failed = new Error("dashboard unavailable");
      const load = vi.fn(async () => new PluginReply(["retried"]));
      load.mockRejectedValueOnce(failed);
      const failures = await Promise.allSettled([
        requests.plugins(transport, load),
        requests.plugins(transport, load),
      ]);
      assert.deepStrictEqual(failures, [
        { status: "rejected", reason: failed },
        { status: "rejected", reason: failed },
      ]);
      assert.deepStrictEqual((await requests.plugins(transport, load)).names, ["retried"]);
      assert.equal(load.mock.calls.length, 2);

      const older = Promise.withResolvers<PluginReply>();
      const oldRead = requests.plugins(transport, () => older.promise, true);
      const oldFailure = Promise.allSettled([oldRead]);
      const refresh = vi.fn(async () => new PluginReply(["refreshed"]));
      assert.deepStrictEqual((await requests.plugins(transport, refresh, true)).names, [
        "refreshed",
      ]);
      older.reject(failed);
      await oldFailure;
      assert.deepStrictEqual((await requests.plugins(transport, refresh)).names, ["refreshed"]);
      assert.equal(refresh.mock.calls.length, 1);
    });
  });

  it("closes startup reads on abort, completion and failure, including inherited async work", async () => {
    for (const outcome of ["abort", "complete", "fail"]) {
      const controller = new AbortController();
      const afterStartup = Promise.withResolvers<void>();
      let inherited: Promise<void> | undefined;
      const failure = new Error("startup failed");
      const result = await Promise.allSettled([
        withCursorStartupRequests(controller.signal, async () => {
          const requests = readStartupRequests()!;
          inherited = afterStartup.promise.then(async () => {
            assert.isUndefined(readStartupRequests());
            assert.isTrue(requests.signal.aborted);
            const load = vi.fn(async () => new PluginReply(["fresh"]));
            await requests.plugins(controller, load);
            await requests.plugins(controller, load);
            assert.equal(load.mock.calls.length, 2);
          });
          if (outcome === "abort") {
            controller.abort();
            assert.isTrue(requests.signal.aborted);
            assert.isUndefined(readStartupRequests());
          }
          if (outcome === "fail") throw failure;
        }),
      ]);
      assert.equal(result[0]!.status, outcome === "fail" ? "rejected" : "fulfilled");
      afterStartup.resolve();
      await inherited;
    }
  });

  it.effect("closes local startup requests before promptReady, even without a callback", () =>
    Effect.gen(function* () {
      const runner = yield* CursorAgentSdk.CursorAgentSdkRunner;
      for (const local of [true, false]) {
        const session = yield* runner.open({
          operation: "create",
          options: local ? { local: { cwd: process.cwd() } } : {},
          threadId: ThreadId.make("startup-requests"),
          providerSessionId: ProviderSessionId.make("startup-requests"),
        });
        for (const callback of [true, false]) {
          const send = cursorSdkMock.send.getMockImplementation()!;
          cursorSdkMock.send.mockImplementationOnce(async (message, options) => {
            assert.equal(readStartupRequests() !== undefined, local);
            const promptReady = Reflect.get(
              globalThis,
              Symbol.for("@cursor/sdk.promptReady"),
            ) as () => Promise<void> | undefined;
            await promptReady();
            assert.isUndefined(readStartupRequests());
            return send(message, options);
          });
          const run = yield* session.send({
            message: "go",
            ...(callback
              ? { onPromptReady: Effect.sync(() => assert.isUndefined(readStartupRequests())) }
              : {}),
          });
          yield* run.wait;
        }
        yield* session.close;
      }
    }).pipe(Effect.provide(layerTest)),
  );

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

  it.effect("resumes from the store home when the process runs with another home", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const storeHome = yield* fileSystem.makeTempDirectoryScoped({ prefix: "cursor-store-" });
      const loaders = yield* Effect.promise(() =>
        vi.importActual<typeof import("./sdk.ts")>("./sdk.ts"),
      );
      const cwd = `${storeHome}/checkout`;
      const stateRoot = cursorStoreRoot(
        loaders.loadCursorSdk().getDefaultSdkStateRoot,
        storeHome,
        cwd,
        yield* HostProcess.Platform,
      );
      assert.isTrue(stateRoot.startsWith(storeHome));
      const store = yield* Effect.promise(() =>
        loaders.loadCursorSqlite().SqliteLocalAgentStore.open({ workspaceRef: cwd, stateRoot }),
      );
      const agentId = yield* Effect.promise(async () => {
        const platform = await loaders
          .loadCursorSdk()
          .createAgentPlatform({ localStore: store, workspaceRef: cwd });
        const { agent } = await platform.store.createAgent({
          agentId: "agent-pinned",
          workspaceRef: cwd,
        });
        await store.dispose();
        return agent.agentId;
      });
      const runner = yield* CursorAgentSdk.makeCursorAgentSdkRunner(
        () => undefined,
        storeHome,
      ).pipe(
        Effect.provideService(CursorSdk.CursorSdk, {
          load: loaders.loadCursorSdk,
          loadSqlite: loaders.loadCursorSqlite,
        }),
      );
      const session = yield* runner.open({
        operation: "resume",
        agentId,
        storeCwd: cwd,
        options: { apiKey: "synthetic-cursor-key", local: { cwd } },
        threadId: ThreadId.make("pinned-store"),
        providerSessionId: ProviderSessionId.make("pinned-store"),
      });
      assert.equal(session.agentId, agentId);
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

  it.effect("bridges tool approvals and refuses them once the run ends or aborts", () =>
    Effect.gen(function* () {
      const runner = yield* CursorAgentSdk.CursorAgentSdkRunner;
      const session = yield* runner.open({
        operation: "create",
        options: {},
        threadId: ThreadId.make("thread-cursor-agent-sdk-approval"),
        providerSessionId: ProviderSessionId.make("provider-session-cursor-agent-sdk-approval"),
      });
      const request = { kind: "delete", path: "/workspace/old.txt" } as const;
      const live = { signal: yield* Effect.abortSignal };
      let answers = 0;
      const run = yield* session.send({
        message: "go",
        onToolApproval: () =>
          ++answers === 1 ? Effect.succeed({ kind: "approved" as const }) : Effect.never,
      });
      const ask = (cursorSdkMock.send.mock.lastCall![1] as SendOptions).local!.onToolApproval!;
      assert.deepEqual(yield* Effect.promise(() => ask(request, live)), { kind: "approved" });

      const scope = yield* Scope.make();
      const aborted = ask(request, { signal: yield* Scope.provide(Effect.abortSignal, scope) });
      yield* Scope.close(scope, Exit.void);
      assert.equal((yield* Effect.promise(() => aborted)).kind, "rejected");

      const outlived = ask(request, live);
      yield* run.wait;
      assert.equal((yield* Effect.promise(() => outlived)).kind, "rejected");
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

  it.effect("passes on the summaries and reconnects the SDK leaves out of onDelta", () =>
    Effect.gen(function* () {
      const runner = yield* CursorAgentSdk.CursorAgentSdkRunner;
      const session = yield* runner.open({
        operation: "create",
        options: {},
        threadId: ThreadId.make("thread-cursor-agent-sdk-summary"),
        providerSessionId: ProviderSessionId.make("provider-session-cursor-agent-sdk-summary"),
      });
      const options = cursorSdkMock.create.mock.lastCall?.[0] as AgentOptions;
      cursorSdkMock.send.mockImplementationOnce(async () => {
        options.local?.onConnectionStateChange?.({ state: "reconnecting", attempt: 1 });
        options.local?.onConnectionStateChange?.({ state: "connected" });
        const ended = Promise.withResolvers<void>();
        cursorSdkMock.runWait.mockImplementationOnce(async () => {
          ended.resolve();
          return { ...(await cursorSdkMock.runWait()), id: "run-with-summary" };
        });
        const run = {
          id: "run-with-summary",
          agentId: "agent-cursor-agent-sdk-test",
          wait: cursorSdkMock.runWait,
          cancel: cursorSdkMock.runCancel,
          steer: undefined,
          // The SDK closes the stream only after the run has ended.
          stream: async function* () {
            const ids = { agent_id: "agent", run_id: "run-with-summary" };
            yield { type: "status", status: "RUNNING", ...ids };
            yield { type: "summary", status: "running", ...ids };
            yield { type: "summary", status: "error", ...ids };
            await ended.promise;
            yield { type: "summary", status: "completed", fallback: true, ...ids };
            throw new Error("Live run event buffer overflow");
          },
        };
        return run;
      });
      const updates: Array<CursorAgentSdk.CursorAgentSdkUpdate> = [];
      const run = yield* session.send({
        message: "continue",
        onDelta: (update) => Effect.sync(() => void updates.push(update)),
      });
      assert.equal((yield* run.wait).status, "finished");
      assert.deepStrictEqual(updates, [
        { type: "connection-state", state: "reconnecting", attempt: 1 },
        { type: "connection-state", state: "connected" },
        { type: "summary-started" },
        { type: "summary-completed", failed: true },
        { type: "summary-completed", fallback: true },
      ]);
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
});
