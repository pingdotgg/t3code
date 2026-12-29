import { it as effectIt } from "@effect/vitest";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  TerminalWriteInput,
  type TerminalAttachInput,
  type TerminalAttachStreamEvent,
  type TerminalCloseInput,
  type TerminalObserveInput,
  type TerminalOpenInput,
  type TerminalResizeInput,
  type TerminalSessionSnapshot,
  type TerminalMetadataStreamEvent,
  type TerminalSummary,
} from "@t3tools/contracts/terminal";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { mSource } from "gt-i18n";
import { expect, it } from "vite-plus/test";

import {
  AVAILABLE_CONNECTION_STATE,
  PrimaryConnectionTarget,
  type PreparedConnection,
  type SupervisorConnectionState,
} from "../connection/model.ts";
import * as EnvironmentRegistry from "../connection/registry.ts";
import * as EnvironmentSupervisor from "../connection/supervisor.ts";
import type * as RpcSession from "../rpc/session.ts";
import {
  createTerminalEnvironmentAtoms,
  createTerminalSession,
  INITIAL_TERMINAL_LIFECYCLE,
  resolveThreadArchiveQuestion,
  transitionTerminalLifecycle,
  type TerminalLifecycleEvent,
  type TerminalSessionMode,
} from "./terminal.ts";
import { environmentConnectionAtom, runAtomCommand } from "./runtime.ts";
import {
  EMPTY_TERMINAL_BUFFER_STATE,
  terminalOutputText,
  type TerminalBufferState,
} from "./terminalSession.ts";

function run(events: ReadonlyArray<TerminalLifecycleEvent>) {
  let state = INITIAL_TERMINAL_LIFECYCLE;
  const commands: Array<string> = [];
  for (const event of events) {
    const step = transitionTerminalLifecycle(state, event);
    state = step.state;
    if (step.command !== null) commands.push(step.command);
  }
  return commands;
}

const status = (value: TerminalBufferState["status"], version = 1): TerminalLifecycleEvent => ({
  type: "status",
  status: value,
  version,
});

it("reopens an ended terminal on an explicit visit, once until it runs again", () => {
  expect(run([status("exited"), status("exited", 2)])).toEqual(["reopen"]);
  expect(run([status("exited"), status("running", 3), status("exited", 4)])).toEqual([
    "reopen",
    "exit",
  ]);
  expect(run([status("exited"), { type: "reopen-failed" }, status("exited", 2)])).toEqual([
    "reopen",
    "reopen",
  ]);
});

const environmentId = EnvironmentId.make("environment");
const threadId = ThreadId.make("thread");
const isTerminalWriteInput = Schema.is(TerminalWriteInput);

type CommandInput =
  | TerminalOpenInput
  | TerminalResizeInput
  | TerminalWriteInput
  | TerminalCloseInput;

function setup(
  options: {
    readonly initialInput?: string;
    readonly beforeCommand?: (name: string, input: CommandInput) => Promise<void>;
    readonly resizeFailure?: () => boolean;
  } = {},
) {
  // Tests flush the registry's scheduled work to control when driver finalizers run.
  const scheduled: Array<() => void> = [];
  const registry = AtomRegistry.make({
    scheduleTask: (task) => {
      scheduled.push(task);
      return () => {};
    },
  });
  const flush = () => {
    for (const task of scheduled.splice(0)) task();
  };
  const attachment = Atom.make<AsyncResult.AsyncResult<TerminalBufferState, unknown>>(
    AsyncResult.initial(true),
  );
  const observation = Atom.make<AsyncResult.AsyncResult<TerminalBufferState, unknown>>(
    AsyncResult.initial(true),
  );
  const access = { canOperate: true };
  const calls: Array<{ readonly command: string; readonly input: CommandInput }> = [];
  const pending: Promise<unknown>[] = [];
  const command = (name: string) => ({
    label: name,
    run: (_registry: AtomRegistry.AtomRegistry, value: { readonly input: CommandInput }) => {
      const settled = Promise.withResolvers<void>();
      pending.push(settled.promise);
      return Effect.promise(async () => {
        calls.push({ command: name, input: value.input });
        if (options.beforeCommand) await options.beforeCommand(name, value.input);
      }).pipe(
        Effect.flatMap(() =>
          name === "resize" && options.resizeFailure?.()
            ? Effect.fail("resize rejected")
            : Effect.void,
        ),
        Effect.ensuring(Effect.sync(settled.resolve)),
      );
    },
  });
  const write = command("write");
  // Await command completion, then a normal input receipt through the same command runner.
  const completeCommands = async (count = pending.length) => {
    await Promise.all(pending.slice(0, count));
    await runAtomCommand(registry, write, {
      input: { threadId, terminalId: "term-1", data: "typed" },
    });
  };
  const exits: Array<true> = [];
  const live: Array<boolean> = [];
  const session = createTerminalSession(
    {
      attach: () => attachment,
      observe: () => observation,
      open: command("open"),
      resize: command("resize"),
      write,
      close: command("close"),
    },
    {
      target: { environmentId, threadId, terminalId: "term-1" },
      gridSize: { cols: 120, rows: 40 },
      initialInput: options.initialInput,
      canOperate: () => access.canOperate,
      onExit: () => exits.push(true),
      onLiveChange: (value) => live.push(value),
    },
  );
  const attached: TerminalSessionMode = {
    kind: "attached",
    input: { threadId, terminalId: "term-1", cwd: "/repo", cols: 80, rows: 24 },
  };
  const snapshot = (state: Partial<TerminalBufferState> & { readonly generation?: number }) => {
    const { generation = 1, ...rest } = state;
    return AsyncResult.success({
      ...EMPTY_TERMINAL_BUFFER_STATE,
      output: { ...EMPTY_TERMINAL_BUFFER_STATE.output, generation },
      ...rest,
    });
  };
  const emit = (state: Partial<TerminalBufferState> & { readonly generation?: number }) =>
    registry.set(attachment, snapshot(state));
  // A new attach subscription starts from an empty seed.
  const detach = () => registry.set(attachment, AsyncResult.initial(true));
  const observe = (state: Partial<TerminalBufferState>) =>
    registry.set(observation, snapshot(state));
  const mount = (mode: TerminalSessionMode) => registry.mount(session.driver(mode));
  const of = (name: string) => calls.filter((call) => call.command === name).map((c) => c.input);
  return {
    session,
    attached,
    access,
    flush,
    detach,
    emit,
    observe,
    mount,
    calls,
    of,
    exits,
    live,
    completeCommands,
  };
}

it("replays the measured grid on every new attachment generation", () => {
  const { session, attached, emit, mount, of } = setup();
  mount(attached);
  emit({ status: "running", version: 1 });
  expect(of("resize")).toEqual([{ threadId, terminalId: "term-1", cols: 120, rows: 40 }]);

  session.reportGridSize({ cols: 100, rows: 30 });
  expect(of("resize")).toHaveLength(2);
  session.reportGridSize({ cols: 100, rows: 30 });
  expect(of("resize")).toHaveLength(2);

  // A reconnect seeds an empty state first, then the new generation's snapshot.
  emit({ status: "running", version: 0, generation: 2 });
  expect(of("resize")).toHaveLength(2);
  emit({ status: "running", version: 1, generation: 2 });
  expect(of("resize")).toHaveLength(3);
  emit({ status: "running", version: 2, generation: 3 });
  expect(of("resize")).toEqual([
    { threadId, terminalId: "term-1", cols: 120, rows: 40 },
    { threadId, terminalId: "term-1", cols: 100, rows: 30 },
    { threadId, terminalId: "term-1", cols: 100, rows: 30 },
    { threadId, terminalId: "term-1", cols: 100, rows: 30 },
  ]);
});

it("writes the launch's initial input once, after the measured resize lands", async () => {
  const resize = Promise.withResolvers<void>();
  const latestResize = Promise.withResolvers<void>();
  const written = Promise.withResolvers<void>();
  let shellCols = 80;
  let resizes = 0;
  const commandWidths: number[] = [];
  const { session, attached, emit, mount, calls, of, completeCommands } = setup({
    initialInput: "stty size\r",
    beforeCommand: async (name, input) => {
      if (name === "resize") {
        await (++resizes === 1 ? resize : latestResize).promise;
        if ("cols" in input && input.cols !== undefined) shellCols = input.cols;
      }
      if (name === "write" && "data" in input && input.data === "stty size\r") {
        commandWidths.push(shellCols);
        written.resolve();
      }
    },
  });
  mount(attached);
  emit({ status: "running", version: 1 });
  emit({ status: "running", version: 2 });
  session.reportGridSize({ cols: 100, rows: 30 });
  resize.resolve();
  await completeCommands(1);
  expect(of("write")).toEqual([{ threadId, terminalId: "term-1", data: "typed" }]);
  latestResize.resolve();
  await written.promise;
  expect(commandWidths).toEqual([100]);
  expect(of("write")).toEqual([
    { threadId, terminalId: "term-1", data: "typed" },
    { threadId, terminalId: "term-1", data: "stty size\r" },
  ]);
  expect(calls.map((call) => call.command)).toEqual(["resize", "resize", "write", "write"]);
});

it("splits launch input longer than one write into framed writes", async () => {
  const command = `printf '%s\\n' '${"a".repeat(70_000)}'\r`;
  const ended = Promise.withResolvers<void>();
  const { session, attached, emit, mount, of } = setup({
    initialInput: command,
    beforeCommand: async (name, input) => {
      // The last write either ends the framed sequence or, unsplit, is the whole command.
      if (name === "write" && (!("plainWrite" in input) || input.plainWrite === "end")) {
        ended.resolve();
      }
    },
  });
  session.reportGridSize({ cols: 120, rows: 40 });
  mount(attached);
  emit({ status: "running", version: 1 });
  await ended.promise;
  const writes = of("write") as TerminalWriteInput[];
  expect(writes.map((write) => write.plainWrite)).toEqual(["start", "end"]);
  expect(writes.every(isTerminalWriteInput)).toBe(true);
  expect(writes.map((write) => write.data).join("")).toBe(command);
});

it.each(["failed resize", "starting snapshot", "unmeasured grid"] as const)(
  "keeps launch input pending after a %s until a running shell is successfully resized",
  async (scenario) => {
    let failResize = scenario === "failed resize";
    const written = Promise.withResolvers<void>();
    const { session, attached, emit, mount, of, completeCommands } = setup({
      initialInput: "pnpm dev\r",
      resizeFailure: () => failResize,
      beforeCommand: async (name, input) => {
        if (name === "write" && "data" in input && input.data === "pnpm dev\r") written.resolve();
      },
    });
    // The seeded grid is 120x40; only "unmeasured grid" never hears from the surface.
    if (scenario !== "unmeasured grid") session.reportGridSize({ cols: 120, rows: 40 });
    mount(attached);
    emit({ status: scenario === "starting snapshot" ? "starting" : "running", version: 1 });
    await completeCommands();
    expect(of("write")).toEqual([{ threadId, terminalId: "term-1", data: "typed" }]);
    // A failed resize is sent again once, and the retry fails too.
    expect(of("resize")).toHaveLength(
      { "failed resize": 2, "starting snapshot": 0, "unmeasured grid": 1 }[scenario],
    );

    failResize = false;
    session.reportGridSize(
      scenario === "unmeasured grid" ? { cols: 120, rows: 40 } : { cols: 100, rows: 30 },
    );
    emit({ status: "running", version: 2 });
    await written.promise;
    emit({ status: "running", version: 3 });
    await completeCommands();
    expect(of("write")).toEqual([
      { threadId, terminalId: "term-1", data: "typed" },
      { threadId, terminalId: "term-1", data: "pnpm dev\r" },
      { threadId, terminalId: "term-1", data: "typed" },
    ]);
  },
);

it("closes and reports a shell that exits while attached", () => {
  const { attached, emit, mount, of, exits, live } = setup();
  mount(attached);
  emit({ status: "running", version: 1, lifecycleVersion: 0 });
  emit({ status: "exited", version: 2 });
  expect(of("close")).toEqual([{ threadId, terminalId: "term-1" }]);
  expect(of("open")).toEqual([]);
  expect(exits).toHaveLength(1);
  expect(live).toEqual([true, false]);
});

it("does not reopen an ended shell after a viewer is granted operate", () => {
  const { attached, flush, access, emit, observe, mount, of } = setup();
  access.canOperate = false;
  const unmountViewer = mount({ kind: "observing" });
  observe({ status: "exited", version: 1 });
  access.canOperate = true;
  unmountViewer();
  flush();
  mount(attached);
  emit({ status: "exited", version: 1 });
  expect(of("open")).toEqual([]);
});

it("reopens instead of closing a shell that ended while detached", () => {
  const { attached, flush, detach, emit, mount, of, exits } = setup();
  const unmountAttached = mount(attached);
  emit({ status: "running", version: 1 });
  unmountAttached();
  flush();
  detach();
  mount(attached);
  emit({ status: "exited", version: 2 });
  expect(of("close")).toEqual([]);
  expect(exits).toEqual([]);
  expect(of("open")).toHaveLength(1);
});
it("forwards stopOnSettle and providerInstanceId when reopening an ended shell", () => {
  const providerInstanceId = ProviderInstanceId.make("claude-default");
  const { emit, mount, of } = setup();
  mount({
    kind: "attached",
    input: {
      threadId,
      terminalId: "term-1",
      cwd: "/repo",
      worktreePath: "/repo/.wt",
      cols: 80,
      rows: 24,
      env: { FOO: "bar" },
      providerInstanceId,
      stopOnSettle: true,
    },
  });
  emit({ status: "exited", version: 1 });
  expect(of("open")).toEqual([
    {
      threadId,
      terminalId: "term-1",
      cwd: "/repo",
      worktreePath: "/repo/.wt",
      cols: 80,
      rows: 24,
      env: { FOO: "bar" },
      providerInstanceId,
      stopOnSettle: true,
    },
  ]);
});
it("replays the measured grid on incremental re-attach when only attachGeneration advances", () => {
  const { attached, emit, mount, of } = setup();
  mount(attached);
  emit({ status: "running", version: 1, generation: 1, attachGeneration: 1 });
  expect(of("resize")).toHaveLength(1);

  // Incremental re-attach keeps output.generation stable while incrementing attachGeneration.
  emit({ status: "running", version: 2, generation: 1, attachGeneration: 2 });
  expect(of("resize")).toEqual([
    { threadId, terminalId: "term-1", cols: 120, rows: 40 },
    { threadId, terminalId: "term-1", cols: 120, rows: 40 },
  ]);
});

const TERMINAL_TEST_TARGET = new PrimaryConnectionTarget({
  environmentId,
  label: "Terminal test environment",
  httpBaseUrl: "https://terminal.example.test",
  wsBaseUrl: "wss://terminal.example.test",
});

const makeTerminalAtomsHarness = Effect.fnUntraced(function* (options?: {
  readonly attachStream?: (
    input: TerminalAttachInput,
    attempt: number,
  ) => Stream.Stream<TerminalAttachStreamEvent>;
  readonly observeStream?: (
    input: TerminalObserveInput,
    attempt: number,
  ) => Stream.Stream<TerminalAttachStreamEvent>;
  readonly metadataStream?: (attempt: number) => Stream.Stream<TerminalMetadataStreamEvent>;
  readonly onEmit?: (value: unknown) => Effect.Effect<void>;
  readonly open?: (input: TerminalOpenInput) => Effect.Effect<TerminalSessionSnapshot>;
}) {
  const attachInputs = yield* Queue.unbounded<TerminalAttachInput>();
  const observeInputs = yield* Queue.unbounded<TerminalObserveInput>();
  const events = yield* Queue.unbounded<TerminalAttachStreamEvent>();
  let attachAttempt = 0;
  let observeAttempt = 0;
  let metadataAttempt = 0;
  const makeClient = () =>
    ({
      [WS_METHODS.terminalOpen]: (input: TerminalOpenInput) =>
        options?.open?.(input) ?? Effect.succeed(makeSnapshot()),
      [WS_METHODS.terminalAttach]: (input: TerminalAttachInput) => {
        const attempt = ++attachAttempt;
        return Stream.fromEffect(Queue.offer(attachInputs, input)).pipe(
          Stream.drain,
          Stream.concat(
            options?.attachStream ? options.attachStream(input, attempt) : Stream.fromQueue(events),
          ),
        );
      },
      [WS_METHODS.subscribeTerminalMetadata]: () =>
        options?.metadataStream?.(++metadataAttempt) ?? Stream.never,
      [WS_METHODS.terminalObserve]: (input: TerminalObserveInput) => {
        const attempt = ++observeAttempt;
        return Stream.fromEffect(Queue.offer(observeInputs, input)).pipe(
          Stream.drain,
          Stream.concat(
            options?.observeStream
              ? options.observeStream(input, attempt)
              : Stream.fromQueue(events),
          ),
        );
      },
    }) as unknown as RpcSession.RpcSession["client"];
  const supervisorState = yield* SubscriptionRef.make<SupervisorConnectionState>({
    ...AVAILABLE_CONNECTION_STATE,
    desired: true,
    network: "online",
    phase: "connected",
    attempt: 1,
    generation: 1,
  });
  const supervisorSession = yield* SubscriptionRef.make(
    Option.some({ client: makeClient() } as RpcSession.RpcSession),
  );
  const streamGeneration = yield* SubscriptionRef.make(0);
  const supervisor = EnvironmentSupervisor.EnvironmentSupervisor.of({
    target: TERMINAL_TEST_TARGET,
    state: supervisorState,
    session: supervisorSession,
    prepared: yield* SubscriptionRef.make<Option.Option<PreparedConnection>>(Option.none()),
    connect: Effect.void,
    disconnect: Effect.void,
    retryNow: Effect.void,
  } satisfies EnvironmentSupervisor.EnvironmentSupervisor["Service"]);
  const run: EnvironmentRegistry.EnvironmentRegistry["Service"]["run"] = (_environmentId, effect) =>
    Effect.provideService(effect, EnvironmentSupervisor.EnvironmentSupervisor, supervisor);
  const followStream: EnvironmentRegistry.EnvironmentRegistry["Service"]["followStream"] = (
    _environmentId,
    stream,
  ) =>
    SubscriptionRef.changes(streamGeneration).pipe(
      Stream.switchMap(() =>
        Stream.provideService(
          options?.onEmit ? Stream.tap(stream, options.onEmit) : stream,
          EnvironmentSupervisor.EnvironmentSupervisor,
          supervisor,
        ),
      ),
    );
  const environmentRegistry = EnvironmentRegistry.EnvironmentRegistry.of({
    run,
    followStream,
    stateChanges: () => SubscriptionRef.changes(supervisorState),
  } as unknown as EnvironmentRegistry.EnvironmentRegistry["Service"]);
  const runtime = Atom.runtime(
    Layer.succeed(EnvironmentRegistry.EnvironmentRegistry, environmentRegistry),
  );
  return {
    runtime,
    atoms: createTerminalEnvironmentAtoms(runtime),
    attachInputs,
    observeInputs,
    events,
    streamGeneration,
    reconnectSession: () =>
      SubscriptionRef.set(
        supervisorSession,
        Option.some({ client: makeClient() } as RpcSession.RpcSession),
      ),
  };
});

function makeSnapshot(overrides: Partial<TerminalSessionSnapshot> = {}): TerminalSessionSnapshot {
  return {
    threadId,
    terminalId: "term-1",
    cwd: "/repo",
    worktreePath: null,
    status: "running",
    pid: 123,
    supportsConditionalWrites: true,
    history: "",
    exitCode: null,
    exitSignal: null,
    label: "Terminal 1",
    updatedAt: "2026-11-15T00:00:00.000Z",
    ...overrides,
  };
}

effectIt.effect("attach waits for a pending open of the same terminal", () =>
  Effect.gen(function* () {
    const order: Array<string> = [];
    const openReceived = yield* Deferred.make<void>();
    const releaseOpen = yield* Deferred.make<void>();
    const harness = yield* makeTerminalAtomsHarness({
      open: () =>
        Effect.gen(function* () {
          order.push("open received");
          yield* Deferred.succeed(openReceived, undefined);
          yield* Deferred.await(releaseOpen);
          order.push("open answered");
          return makeSnapshot();
        }),
      attachStream: () => {
        order.push("attach");
        return Stream.never;
      },
    });
    const registry = AtomRegistry.make();
    const opened = runAtomCommand(registry, harness.atoms.open, {
      environmentId,
      input: { threadId, terminalId: "term-1", cwd: "/repo" },
    });
    yield* Deferred.await(openReceived);
    const unmount = registry.subscribe(
      harness.atoms.attach({ environmentId, input: { threadId, terminalId: "term-1" } }),
      () => {},
      { immediate: true },
    );
    yield* Effect.addFinalizer(() =>
      Effect.sync(() => {
        unmount();
        registry.dispose();
      }),
    );
    // Another terminal's attach is not held, and completes while the open is still pending.
    const unmountOther = registry.subscribe(
      harness.atoms.attach({ environmentId, input: { threadId, terminalId: "term-2" } }),
      () => {},
      { immediate: true },
    );
    yield* Effect.addFinalizer(() => Effect.sync(unmountOther));
    expect((yield* Queue.take(harness.attachInputs)).terminalId).toBe("term-2");

    yield* Deferred.succeed(releaseOpen, undefined);
    expect((yield* Effect.promise(() => opened))._tag).toBe("Success");
    expect((yield* Queue.take(harness.attachInputs)).terminalId).toBe("term-1");
    expect(order).toEqual(["open received", "attach", "open answered", "attach"]);
  }),
);

effectIt.effect(
  "attach resumes cached live sessions incrementally across remounts and stream generations, and clears resume after close",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeTerminalAtomsHarness();
      const input = {
        threadId,
        terminalId: "term-1",
        cwd: "/repo",
        restartIfNotRunning: true,
      };
      const sent = {
        ...input,
        maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        supportsSnapshotSequenceState: true,
      };
      const atom = harness.atoms.attach({ environmentId, input });

      const waitForVersion = Effect.fnUntraced(function* (
        registry: AtomRegistry.AtomRegistry,
        minVersion: number,
      ) {
        const ready = yield* Deferred.make<TerminalBufferState>();
        const unsubscribe = registry.subscribe(
          atom,
          (result) => {
            if (AsyncResult.isSuccess(result) && result.value.version >= minVersion) {
              Deferred.doneUnsafe(ready, Exit.succeed(result.value));
            }
          },
          { immediate: true },
        );
        yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
        return yield* Deferred.await(ready);
      });

      const firstRegistry = AtomRegistry.make();
      const unmountFirst = firstRegistry.subscribe(atom, () => {}, { immediate: true });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountFirst();
          firstRegistry.dispose();
        }),
      );

      expect(yield* Queue.take(harness.attachInputs)).toEqual(sent);
      const afterSnapshot = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Queue.offer(harness.events, {
            type: "snapshot",
            snapshot: makeSnapshot({
              history: "hello\r\n",
              sessionGeneration: "gen-1",
              sequence: 2,
            }),
          });
          return yield* waitForVersion(firstRegistry, 1);
        }),
      );
      const afterOutput = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Queue.offer(harness.events, {
            type: "output",
            threadId,
            terminalId: "term-1",
            data: "\u001b]11;?\u001b\\\u001b[6nworld\r\n",
            sequence: 3,
          });
          return yield* waitForVersion(firstRegistry, 2);
        }),
      );
      expect(afterOutput.sessionGeneration).toBe("gen-1");
      expect(afterOutput.lastSequence).toBe(3);

      // Catalog replacements rerun through followStream's switchMap and keep resume + cursor.
      yield* SubscriptionRef.update(harness.streamGeneration, (generation) => generation + 1);
      expect(yield* Queue.take(harness.attachInputs)).toEqual({
        ...sent,
        resume: true,
        sessionGeneration: "gen-1",
        afterSequence: 3,
      });

      // Unmount (e.g. hidden drawer) and remount: Stream.drop(1) holds initial until server replies,
      // and the request carries resume: true + the cached incremental cursor.
      unmountFirst();
      firstRegistry.dispose();

      const secondRegistry = AtomRegistry.make();
      const unmountSecond = secondRegistry.subscribe(atom, () => {}, { immediate: true });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountSecond();
          secondRegistry.dispose();
        }),
      );
      expect(yield* Queue.take(harness.attachInputs)).toEqual({
        ...sent,
        resume: true,
        sessionGeneration: "gen-1",
        afterSequence: 3,
      });
      expect(AsyncResult.isInitial(secondRegistry.get(atom))).toBe(true);

      const afterIncremental = yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Queue.offer(harness.events, {
            type: "snapshot",
            snapshot: makeSnapshot({
              history: "missed\r\n",
              incremental: true,
              sessionGeneration: "gen-1",
              sequence: 4,
            }),
          });
          return yield* waitForVersion(secondRegistry, 3);
        }),
      );
      // Replaying a query the first view answered would type its reply into the shell.
      expect(terminalOutputText(afterIncremental.output)).toBe(
        `hello\r\n${"\u0018".repeat(12)}world\r\nmissed\r\n`,
      );
      expect(afterIncremental.output.generation).toBe(afterSnapshot.output.generation);
      expect(afterIncremental.attachGeneration).toBe(afterSnapshot.attachGeneration + 1);

      // Closing clears the resumable cache so a later explicit remount opens fresh without resume.
      yield* Effect.scoped(
        Effect.gen(function* () {
          yield* Queue.offer(harness.events, {
            type: "closed",
            threadId,
            terminalId: "term-1",
          });
          return yield* waitForVersion(secondRegistry, 4);
        }),
      );
      unmountSecond();
      secondRegistry.dispose();

      const thirdRegistry = AtomRegistry.make();
      const unmountThird = thirdRegistry.subscribe(atom, () => {}, { immediate: true });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountThird();
          thirdRegistry.dispose();
        }),
      );
      expect(yield* Queue.take(harness.attachInputs)).toEqual(sent);
    }),
);

effectIt.effect(
  "observe sends cached incremental cursor on remount without emitting stale state",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeTerminalAtomsHarness();
      const input = { threadId, terminalId: "term-obs" };
      const atom = harness.atoms.observe({ environmentId, input });

      const firstRegistry = AtomRegistry.make();
      const firstReady = yield* Deferred.make<TerminalBufferState>();
      const unmountFirst = firstRegistry.subscribe(
        atom,
        (result) => {
          if (AsyncResult.isSuccess(result) && result.value.version >= 1) {
            Deferred.doneUnsafe(firstReady, Exit.succeed(result.value));
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountFirst();
          firstRegistry.dispose();
        }),
      );

      expect(yield* Queue.take(harness.observeInputs)).toEqual({
        ...input,
        maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        supportsSnapshotSequenceState: true,
      });
      yield* Queue.offer(harness.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: "term-obs",
          history: "one\r\n",
          sessionGeneration: "gen-obs",
          sequence: 5,
        }),
      });
      const first = yield* Deferred.await(firstReady);
      unmountFirst();
      firstRegistry.dispose();

      const secondRegistry = AtomRegistry.make();
      const secondReady = yield* Deferred.make<TerminalBufferState>();
      const unmountSecond = secondRegistry.subscribe(
        atom,
        (result) => {
          if (AsyncResult.isSuccess(result) && result.value.version >= 2) {
            Deferred.doneUnsafe(secondReady, Exit.succeed(result.value));
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountSecond();
          secondRegistry.dispose();
        }),
      );

      expect(yield* Queue.take(harness.observeInputs)).toEqual({
        ...input,
        maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        sessionGeneration: "gen-obs",
        afterSequence: 5,
        supportsSnapshotSequenceState: true,
      });
      expect(AsyncResult.isInitial(secondRegistry.get(atom))).toBe(true);

      yield* Queue.offer(harness.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: "term-obs",
          history: "two\r\n",
          incremental: true,
          sessionGeneration: "gen-obs",
          sequence: 6,
        }),
      });
      const second = yield* Deferred.await(secondReady);
      expect(terminalOutputText(second.output)).toBe("one\r\ntwo\r\n");
      expect(second.output.generation).toBe(first.output.generation);

      // An observe-only cache entry keeps the incremental cursor for a first attach without pre-setting resume.
      unmountSecond();
      secondRegistry.dispose();

      const attachInput = { threadId, terminalId: "term-obs", cwd: "/repo" };
      const attachAtom = harness.atoms.attach({ environmentId, input: attachInput });
      const attachRegistry = AtomRegistry.make();
      const attachReady = yield* Deferred.make<TerminalBufferState>();
      const unmountAttach = attachRegistry.subscribe(
        attachAtom,
        (result) => {
          if (AsyncResult.isSuccess(result) && result.value.version >= 3) {
            Deferred.doneUnsafe(attachReady, Exit.succeed(result.value));
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountAttach();
          attachRegistry.dispose();
        }),
      );

      expect(yield* Queue.take(harness.attachInputs)).toEqual({
        ...attachInput,
        sessionGeneration: "gen-obs",
        afterSequence: 6,
        maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        supportsSnapshotSequenceState: true,
      });
      yield* Queue.offer(harness.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: "term-obs",
          history: "three\r\n",
          incremental: true,
          sessionGeneration: "gen-obs",
          sequence: 7,
        }),
      });
      const attached = yield* Deferred.await(attachReady);
      expect(terminalOutputText(attached.output)).toBe("one\r\ntwo\r\nthree\r\n");
      unmountAttach();
      attachRegistry.dispose();

      // A later observe updates the cached buffer while preserving the prior attach signature.
      const thirdObserveRegistry = AtomRegistry.make();
      const thirdObserveReady = yield* Deferred.make<TerminalBufferState>();
      const unmountThirdObserve = thirdObserveRegistry.subscribe(
        atom,
        (result) => {
          if (AsyncResult.isSuccess(result) && result.value.version >= 4) {
            Deferred.doneUnsafe(thirdObserveReady, Exit.succeed(result.value));
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountThirdObserve();
          thirdObserveRegistry.dispose();
        }),
      );
      expect(yield* Queue.take(harness.observeInputs)).toEqual({
        ...input,
        maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        sessionGeneration: "gen-obs",
        afterSequence: 7,
        supportsSnapshotSequenceState: true,
      });
      yield* Queue.offer(harness.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: "term-obs",
          history: "four\r\n",
          incremental: true,
          sessionGeneration: "gen-obs",
          sequence: 8,
        }),
      });
      yield* Deferred.await(thirdObserveReady);
      unmountThirdObserve();
      thirdObserveRegistry.dispose();

      const reattachRegistry = AtomRegistry.make();
      const unmountReattach = reattachRegistry.subscribe(attachAtom, () => {}, { immediate: true });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountReattach();
          reattachRegistry.dispose();
        }),
      );
      expect(yield* Queue.take(harness.attachInputs)).toEqual({
        ...attachInput,
        resume: true,
        sessionGeneration: "gen-obs",
        afterSequence: 8,
        maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        supportsSnapshotSequenceState: true,
      });
    }),
);

effectIt.effect(
  "does not lose output when an activity event with a higher sequence arrives before detach and reattach",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeTerminalAtomsHarness();
      const input = {
        threadId,
        terminalId: "term-activity-race",
        cwd: "/repo",
        restartIfNotRunning: true,
      };
      const atom = harness.atoms.attach({ environmentId, input });

      const firstRegistry = AtomRegistry.make();
      const snapshotReady = yield* Deferred.make<TerminalBufferState>();
      const resizedReady = yield* Deferred.make<TerminalBufferState>();
      const unmountFirst = firstRegistry.subscribe(
        atom,
        (result) => {
          if (!AsyncResult.isSuccess(result)) return;
          if (result.value.version >= 1) {
            Deferred.doneUnsafe(snapshotReady, Exit.succeed(result.value));
          }
          if (result.value.grid?.cols === 100 && result.value.grid.rows === 40) {
            Deferred.doneUnsafe(resizedReady, Exit.succeed(result.value));
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountFirst();
          firstRegistry.dispose();
        }),
      );

      yield* Queue.take(harness.attachInputs);
      yield* Queue.offer(harness.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: "term-activity-race",
          history: "first\r\n",
          sessionGeneration: "gen-race",
          sequence: 2,
          cols: 80,
          rows: 24,
        }),
      });
      const initial = yield* Deferred.await(snapshotReady);
      expect(initial.lastSequence).toBe(2);

      // Simulate server emitting activity(sequence=4) while output(sequence=3) is still awaiting queuePersist.
      yield* Queue.offer(harness.events, {
        type: "activity",
        threadId,
        terminalId: "term-activity-race",
        hasRunningSubprocess: true,
        label: "node",
        cols: 100,
        rows: 40,
        sequence: 4,
      });
      const afterActivity = yield* Deferred.await(resizedReady);
      expect(afterActivity.lastSequence).toBe(2);

      // Detach before output(sequence=3) reaches the client, then reattach.
      unmountFirst();
      firstRegistry.dispose();

      const secondRegistry = AtomRegistry.make();
      const reattachedReady = yield* Deferred.make<TerminalBufferState>();
      const unmountSecond = secondRegistry.subscribe(
        atom,
        (result) => {
          if (AsyncResult.isSuccess(result) && result.value.version >= 2) {
            Deferred.doneUnsafe(reattachedReady, Exit.succeed(result.value));
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountSecond();
          secondRegistry.dispose();
        }),
      );

      // Reattach must request afterSequence: 2 (not 4), so output(sequence=3) is replayed.
      expect(yield* Queue.take(harness.attachInputs)).toEqual({
        ...input,
        resume: true,
        sessionGeneration: "gen-race",
        afterSequence: 2,
        maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        supportsSnapshotSequenceState: true,
      });

      yield* Queue.offer(harness.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: "term-activity-race",
          history: "never-lost\r\n",
          incremental: true,
          sessionGeneration: "gen-race",
          sequence: 4,
        }),
      });
      const reattached = yield* Deferred.await(reattachedReady);
      expect(terminalOutputText(reattached.output)).toBe("first\r\nnever-lost\r\n");
      expect(reattached.lastSequence).toBe(4);
    }),
);

effectIt.effect(
  "fresh project-script launch over a cached live buffer omits resume initially, then resumes on reconnect",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeTerminalAtomsHarness();
      const baseInput = {
        threadId,
        terminalId: "term-script",
        cwd: "/repo",
        worktreePath: null,
        cols: 80,
        rows: 24,
      };
      const baseAtom = harness.atoms.attach({ environmentId, input: baseInput });

      const firstRegistry = AtomRegistry.make();
      const firstReady = yield* Deferred.make<TerminalBufferState>();
      const unmountFirst = firstRegistry.subscribe(
        baseAtom,
        (result) => {
          if (AsyncResult.isSuccess(result) && result.value.version >= 1) {
            Deferred.doneUnsafe(firstReady, Exit.succeed(result.value));
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountFirst();
          firstRegistry.dispose();
        }),
      );

      expect(yield* Queue.take(harness.attachInputs)).toEqual({
        ...baseInput,
        maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        supportsSnapshotSequenceState: true,
      });
      yield* Queue.offer(harness.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: "term-script",
          history: "prompt$ ",
          sessionGeneration: "gen-1",
          sequence: 2,
        }),
      });
      yield* Deferred.await(firstReady);
      unmountFirst();
      firstRegistry.dispose();

      // Fresh project-script launch on the same terminalId must not pre-set resume: true.
      const scriptInput = {
        threadId,
        terminalId: "term-script",
        cwd: "/repo",
        worktreePath: null,
        cols: 100,
        rows: 30,
        env: { B: "2", A: "1" },
        stopOnSettle: true,
        restartIfNotRunning: true,
      };
      const scriptSent = {
        ...scriptInput,
        maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        supportsSnapshotSequenceState: true,
      };
      const scriptAtom = harness.atoms.attach({ environmentId, input: scriptInput });

      const secondRegistry = AtomRegistry.make();
      const secondReady = yield* Deferred.make<TerminalBufferState>();
      const unmountSecond = secondRegistry.subscribe(
        scriptAtom,
        (result) => {
          if (AsyncResult.isSuccess(result) && result.value.version >= 2) {
            Deferred.doneUnsafe(secondReady, Exit.succeed(result.value));
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountSecond();
          secondRegistry.dispose();
        }),
      );

      expect(yield* Queue.take(harness.attachInputs)).toEqual({
        ...scriptSent,
        sessionGeneration: "gen-1",
        afterSequence: 2,
      });
      expect(AsyncResult.isInitial(secondRegistry.get(scriptAtom))).toBe(true);

      yield* Queue.offer(harness.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: "term-script",
          history: "dev\r\n",
          incremental: true,
          sessionGeneration: "gen-1",
          sequence: 3,
        }),
      });
      const afterScriptAttach = yield* Deferred.await(secondReady);
      expect(terminalOutputText(afterScriptAttach.output)).toBe("prompt$ dev\r\n");
      expect(afterScriptAttach.lastSequence).toBe(3);

      // Reconnecting after the server replied sends resume: true with the updated cursor.
      yield* SubscriptionRef.update(harness.streamGeneration, (generation) => generation + 1);
      expect(yield* Queue.take(harness.attachInputs)).toEqual({
        ...scriptSent,
        resume: true,
        sessionGeneration: "gen-1",
        afterSequence: 3,
      });

      // Remounting the same live launch (ignoring transient cols/rows and env key order) still resumes.
      unmountSecond();
      secondRegistry.dispose();

      const remountedScriptInput = {
        ...scriptInput,
        cols: 120,
        rows: 40,
        env: { A: "1", B: "2" },
      };
      const remountedAtom = harness.atoms.attach({ environmentId, input: remountedScriptInput });
      const thirdRegistry = AtomRegistry.make();
      const unmountThird = thirdRegistry.subscribe(remountedAtom, () => {}, { immediate: true });
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountThird();
          thirdRegistry.dispose();
        }),
      );
      expect(yield* Queue.take(harness.attachInputs)).toEqual({
        ...remountedScriptInput,
        resume: true,
        sessionGeneration: "gen-1",
        afterSequence: 3,
        maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        supportsSnapshotSequenceState: true,
      });
    }),
);

effectIt.effect(
  "re-attaching an exited cached buffer with restartIfNotRunning omits resume so the server restarts it",
  () =>
    Effect.gen(function* () {
      const harness = yield* makeTerminalAtomsHarness();
      const input = {
        threadId,
        terminalId: "term-exited",
        cwd: "/repo",
        restartIfNotRunning: true,
        stopOnSettle: true,
      };
      const sent = {
        ...input,
        maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
        supportsSnapshotSequenceState: true,
      };
      const atom = harness.atoms.attach({ environmentId, input });

      const firstRegistry = AtomRegistry.make();
      const runningReady = yield* Deferred.make<TerminalBufferState>();
      const exitedReady = yield* Deferred.make<TerminalBufferState>();
      const unmountFirst = firstRegistry.subscribe(
        atom,
        (result) => {
          if (!AsyncResult.isSuccess(result)) return;
          if (result.value.version >= 1) {
            Deferred.doneUnsafe(runningReady, Exit.succeed(result.value));
          }
          if (result.value.status === "exited") {
            Deferred.doneUnsafe(exitedReady, Exit.succeed(result.value));
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountFirst();
          firstRegistry.dispose();
        }),
      );

      expect(yield* Queue.take(harness.attachInputs)).toEqual(sent);
      yield* Queue.offer(harness.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: "term-exited",
          history: "before exit\r\n",
          sessionGeneration: "gen-1",
          sequence: 2,
        }),
      });
      yield* Deferred.await(runningReady);

      yield* Queue.offer(harness.events, {
        type: "exited",
        threadId,
        terminalId: "term-exited",
        exitCode: 0,
        exitSignal: null,
        sequence: 3,
      });
      yield* Deferred.await(exitedReady);
      unmountFirst();
      firstRegistry.dispose();

      // Re-attaching with restartIfNotRunning: true after exit must omit resume: true.
      const secondRegistry = AtomRegistry.make();
      const restartedReady = yield* Deferred.make<TerminalBufferState>();
      const unmountSecond = secondRegistry.subscribe(
        atom,
        (result) => {
          if (AsyncResult.isSuccess(result) && result.value.version >= 3) {
            Deferred.doneUnsafe(restartedReady, Exit.succeed(result.value));
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountSecond();
          secondRegistry.dispose();
        }),
      );

      expect(yield* Queue.take(harness.attachInputs)).toEqual({
        ...sent,
        sessionGeneration: "gen-1",
        afterSequence: 2,
      });
      expect(AsyncResult.isInitial(secondRegistry.get(atom))).toBe(true);

      // Server restarts via openLocked and returns a full non-incremental snapshot on a new generation.
      yield* Queue.offer(harness.events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId: "term-exited",
          history: "fresh shell\r\n",
          sessionGeneration: "gen-2",
          sequence: 1,
        }),
      });
      const restarted = yield* Deferred.await(restartedReady);
      expect(restarted.status).toBe("running");
      expect(terminalOutputText(restarted.output)).toBe("fresh shell\r\n");
      expect(restarted.sessionGeneration).toBe("gen-2");
      expect(restarted.lastSequence).toBe(1);

      yield* SubscriptionRef.update(harness.streamGeneration, (generation) => generation + 1);
      expect(yield* Queue.take(harness.attachInputs)).toEqual({
        ...sent,
        resume: true,
        sessionGeneration: "gen-2",
        afterSequence: 1,
      });
    }),
);

effectIt.effect(
  "attach drops stale queued output from a replaced attempt before applying incremental replay",
  () =>
    Effect.gen(function* () {
      const terminalId = "term-dedup";
      const attempt1Events = yield* Queue.unbounded<TerminalAttachStreamEvent>();
      const attempt2Events = yield* Queue.unbounded<TerminalAttachStreamEvent>();
      const attempt3Events = yield* Queue.unbounded<TerminalAttachStreamEvent>();
      const attempt4Events = yield* Queue.unbounded<TerminalAttachStreamEvent>();
      const snapshot1Landed = yield* Deferred.make<void>();
      const releaseAfterSnapshot1 = yield* Deferred.make<void>();
      const snapshot2Landed = yield* Deferred.make<void>();
      const releaseAfterSnapshot2 = yield* Deferred.make<void>();
      const attempt1Queued = yield* Deferred.make<void>();
      const attempt2Queued = yield* Deferred.make<void>();
      const attempt2StaleQueued = yield* Deferred.make<void>();
      const attempt3Queued = yield* Deferred.make<void>();

      const streamForAttempt = (attempt: number): Stream.Stream<TerminalAttachStreamEvent> => {
        if (attempt === 1) {
          return Stream.fromQueue(attempt1Events).pipe(
            Stream.take(2),
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(attempt1Queued, undefined)).pipe(
                Stream.drain,
                Stream.concat(Stream.never),
              ),
            ),
          );
        }
        if (attempt === 2) {
          return Stream.fromQueue(attempt2Events).pipe(
            Stream.take(1),
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(attempt2Queued, undefined)).pipe(
                Stream.drain,
                Stream.concat(
                  Stream.fromQueue(attempt2Events).pipe(
                    Stream.take(1),
                    Stream.concat(
                      Stream.fromEffect(Deferred.succeed(attempt2StaleQueued, undefined)).pipe(
                        Stream.drain,
                        Stream.concat(Stream.never),
                      ),
                    ),
                  ),
                ),
              ),
            ),
          );
        }
        if (attempt === 3) {
          return Stream.fromQueue(attempt3Events).pipe(
            Stream.take(1),
            Stream.concat(
              Stream.fromEffect(Deferred.succeed(attempt3Queued, undefined)).pipe(
                Stream.drain,
                Stream.concat(Stream.never),
              ),
            ),
          );
        }
        return Stream.fromQueue(attempt4Events);
      };

      const harness = yield* makeTerminalAtomsHarness({
        attachStream: (_input, attempt) => streamForAttempt(attempt),
        onEmit: (value) => {
          const buffer = value as TerminalBufferState;
          if (buffer.attachGeneration === 1 && buffer.lastSequence === 2) {
            return Deferred.succeed(snapshot1Landed, undefined).pipe(
              Effect.andThen(Deferred.await(releaseAfterSnapshot1)),
            );
          }
          if (buffer.attachGeneration === 2 && buffer.lastSequence === 3) {
            return Deferred.succeed(snapshot2Landed, undefined).pipe(
              Effect.andThen(Deferred.await(releaseAfterSnapshot2)),
            );
          }
          return Effect.void;
        },
      });

      const atom = harness.atoms.attach({
        environmentId,
        input: { threadId, terminalId, cwd: "/repo", restartIfNotRunning: true },
      });
      const inputs = harness.attachInputs;

      const firstRegistry = AtomRegistry.make();
      const afterExactReplay = yield* Deferred.make<TerminalBufferState>();
      const afterPartialReplay = yield* Deferred.make<TerminalBufferState>();
      const unmountFirst = firstRegistry.subscribe(
        atom,
        (result) => {
          if (!AsyncResult.isSuccess(result)) return;
          if (result.value.attachGeneration >= 2) {
            Deferred.doneUnsafe(afterExactReplay, Exit.succeed(result.value));
          }
          if (result.value.attachGeneration >= 3) {
            Deferred.doneUnsafe(afterPartialReplay, Exit.succeed(result.value));
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountFirst();
          firstRegistry.dispose();
        }),
      );

      // Attempt 1 delivers seq=2, then queues seq=3 in switchMap before downstream pulls it.
      yield* Queue.take(inputs);
      yield* Queue.offer(attempt1Events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId,
          history: "hello\r\n",
          sessionGeneration: "gen-1",
          sequence: 2,
        }),
      });
      yield* Deferred.await(snapshot1Landed);

      yield* Queue.offer(attempt1Events, {
        type: "output",
        threadId,
        terminalId,
        data: "dup\r\n",
        sequence: 3,
      });
      yield* Deferred.await(attempt1Queued);

      // Reconnect starts attempt 2 while attempt 1's output(seq=3) is still queued downstream.
      yield* harness.reconnectSession();
      const attempt2Input = yield* Queue.take(inputs);
      expect(attempt2Input).toMatchObject({
        sessionGeneration: "gen-1",
        afterSequence: 2,
        resume: true,
      });

      yield* Queue.offer(attempt2Events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId,
          history: "dup\r\n",
          incremental: true,
          sessionGeneration: "gen-1",
          sequence: 3,
        }),
      });
      yield* Deferred.await(attempt2Queued);

      // Release downstream: stale attempt 1 output(seq=3) must be dropped before attempt 2's replay.
      yield* Deferred.succeed(releaseAfterSnapshot1, undefined);
      yield* Deferred.await(snapshot2Landed);

      // Also exercise partial overlap: attempt 2 queues seq=4 before attempt 3 replays seq=4..5.
      yield* Queue.offer(attempt2Events, {
        type: "output",
        threadId,
        terminalId,
        data: "partial\r\n",
        sequence: 4,
      });
      yield* Deferred.await(attempt2StaleQueued);

      yield* harness.reconnectSession();
      const attempt3Input = yield* Queue.take(inputs);
      expect(attempt3Input).toMatchObject({
        sessionGeneration: "gen-1",
        afterSequence: 3,
        resume: true,
      });

      yield* Queue.offer(attempt3Events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId,
          history: "partial\r\ntail\r\n",
          incremental: true,
          sessionGeneration: "gen-1",
          sequence: 5,
        }),
      });
      yield* Deferred.await(attempt3Queued);
      yield* Deferred.succeed(releaseAfterSnapshot2, undefined);

      const exactReplayed = yield* Deferred.await(afterExactReplay);
      expect(terminalOutputText(exactReplayed.output)).toBe("hello\r\ndup\r\n");
      expect(exactReplayed.lastSequence).toBe(3);
      expect(exactReplayed.version).toBe(2);

      const partialReplayed = yield* Deferred.await(afterPartialReplay);
      expect(terminalOutputText(partialReplayed.output)).toBe(
        "hello\r\ndup\r\npartial\r\ntail\r\n",
      );
      expect(partialReplayed.lastSequence).toBe(5);
      expect(partialReplayed.version).toBe(3);

      // Verify the cached buffer also contains each chunk exactly once across remount.
      unmountFirst();
      firstRegistry.dispose();

      const secondRegistry = AtomRegistry.make();
      const afterRemount = yield* Deferred.make<TerminalBufferState>();
      const unmountSecond = secondRegistry.subscribe(
        atom,
        (result) => {
          if (AsyncResult.isSuccess(result) && result.value.attachGeneration >= 4) {
            Deferred.doneUnsafe(afterRemount, Exit.succeed(result.value));
          }
        },
        { immediate: true },
      );
      yield* Effect.addFinalizer(() =>
        Effect.sync(() => {
          unmountSecond();
          secondRegistry.dispose();
        }),
      );

      const remountInput = yield* Queue.take(inputs);
      expect(remountInput).toMatchObject({
        sessionGeneration: "gen-1",
        afterSequence: 5,
        resume: true,
      });
      yield* Queue.offer(attempt4Events, {
        type: "snapshot",
        snapshot: makeSnapshot({
          terminalId,
          history: "",
          incremental: true,
          sessionGeneration: "gen-1",
          sequence: 5,
        }),
      });
      const cached = yield* Deferred.await(afterRemount);
      expect(terminalOutputText(cached.output)).toBe("hello\r\ndup\r\npartial\r\ntail\r\n");
      expect(cached.lastSequence).toBe(5);
    }),
);

const terminalSummary = (thread: string, hasRunningSubprocess: boolean): TerminalSummary => ({
  threadId: thread,
  terminalId: "term-1",
  cwd: "/repo",
  worktreePath: null,
  status: "running",
  pid: 1,
  exitCode: null,
  exitSignal: null,
  hasRunningSubprocess,
  label: "npm run dev",
  updatedAt: "2026-04-01T00:00:00.000Z",
});

it("asks before archiving stops a running terminal, waiting for terminals nothing has read yet", async () => {
  const registry = AtomRegistry.make();
  const terminals = Atom.make<AsyncResult.AsyncResult<ReadonlyArray<TerminalSummary>, string>>(
    AsyncResult.initial(true),
  );
  const unreadable = EnvironmentId.make("unreadable");
  const ask = (environmentIds: ReadonlyArray<EnvironmentId>) =>
    resolveThreadArchiveQuestion({
      registry,
      threads: environmentIds.map((id) => ({ environmentId: id, threadId })),
      metadata: (id) => (id === unreadable ? null : terminals),
      settings: { confirmThreadArchive: false, confirmTerminalClose: true },
      resolve: mSource,
    });
  const running = {
    consequence: 'This stops running terminal processes and clears their histories: "npm run dev".',
    destructive: true,
  };

  const cold = ask([environmentId]);
  // The live feed stays `waiting` after its first snapshot.
  registry.set(
    terminals,
    AsyncResult.success([terminalSummary(threadId, true)], { waiting: true }),
  );
  expect(await cold).toEqual(running);
  expect(await ask([environmentId, unreadable])).toEqual(running);

  registry.set(
    terminals,
    AsyncResult.success([terminalSummary(threadId, false), terminalSummary("other", true)], {
      waiting: true,
    }),
  );
  expect(await ask([environmentId])).toBeNull();
  expect(await ask([environmentId, unreadable])).toEqual({ consequence: null, destructive: true });
  registry.dispose();
});

effectIt.effect("asks again about terminals started while the connection was down", () =>
  Effect.gen(function* () {
    const answered = yield* Deferred.make<void>();
    const readClosed = yield* Deferred.make<void>();
    let subscriptions = 0;
    const harness = yield* makeTerminalAtomsHarness({
      metadataStream: (attempt) => {
        subscriptions = attempt;
        return Stream.concat(
          attempt < 3 ? Stream.empty : Stream.drain(Stream.fromEffect(Deferred.await(answered))),
          Stream.concat(
            Stream.make<ReadonlyArray<TerminalMetadataStreamEvent>>({
              type: "snapshot",
              terminals: [terminalSummary(threadId, attempt >= 3)],
            }),
            Stream.never,
          ),
        ).pipe(
          Stream.ensuring(attempt === 1 ? Deferred.succeed(readClosed, undefined) : Effect.void),
        );
      },
    });
    const registry = AtomRegistry.make({ defaultIdleTTL: 60_000 });
    yield* Effect.addFinalizer(() => Effect.sync(() => registry.dispose()));
    const ask = () =>
      resolveThreadArchiveQuestion({
        registry,
        threads: [{ environmentId, threadId }],
        metadata: (id) => harness.atoms.sessionMetadata(registry, id),
        settings: { confirmThreadArchive: false, confirmTerminalClose: true },
        resolve: mSource,
      });
    expect(yield* Effect.promise(ask)).toBeNull();
    // Nothing else shows terminals, so the read must not leave a subscription behind.
    yield* Deferred.await(readClosed);

    const connection = environmentConnectionAtom(harness.runtime, environmentId);
    const metadata = harness.atoms.metadata({ environmentId, input: null });
    yield* AtomRegistry.mount(registry, connection);
    yield* AtomRegistry.mount(registry, metadata);
    yield* AtomRegistry.getResult(registry, connection);
    yield* AtomRegistry.getResult(registry, metadata);
    expect(yield* Effect.promise(ask)).toBeNull();
    // An open feed already has the answer.
    expect(subscriptions).toBe(2);

    const reconnected = yield* Deferred.make<void>();
    const unsubscribe = registry.subscribe(connection, () =>
      Deferred.doneUnsafe(reconnected, Exit.void),
    );
    yield* Effect.addFinalizer(() => Effect.sync(unsubscribe));
    yield* harness.reconnectSession();
    yield* Deferred.await(reconnected);
    const pending = ask();
    yield* Deferred.succeed(answered, undefined);
    expect((yield* Effect.promise(() => pending))?.consequence).toContain("npm run dev");
  }),
);
