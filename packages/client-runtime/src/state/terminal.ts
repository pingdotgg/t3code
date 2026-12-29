import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import {
  chunkTerminalWrite,
  DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
  terminalWritePhase,
  type TerminalAttachInput,
  type TerminalAttachStreamEvent,
  type TerminalCloseInput,
  type TerminalOpenInput,
  type TerminalResizeInput,
  type TerminalSummary,
  type TerminalWriteInput,
} from "@t3tools/contracts/terminal";
import { resolveTerminalSessionLabel } from "@t3tools/shared/terminalLabelsCopy";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { msg, type M } from "gt-i18n";

import {
  type AtomCommand,
  createAtomCommandScheduler,
  createEnvironmentRpcCommand,
  createEnvironmentSubscriptionAtomFamily,
  environmentConnectionAtom,
  isAtomCommandInterrupted,
  runAtomCommand,
} from "./runtime.ts";
import type { EnvironmentRegistry } from "../connection/registry.ts";
import type * as EnvironmentSupervisor from "../connection/supervisor.ts";
import {
  subscribeDynamicWithInput,
  subscribeDynamicWithSession,
  type EnvironmentRpcInput,
} from "../rpc/client.ts";
import type { RpcSession } from "../rpc/session.ts";
import {
  applyTerminalAttachStreamEvent,
  applyTerminalMetadataStreamEvent,
  EMPTY_TERMINAL_BUFFER_STATE,
  nextTerminalAttachSeedState,
  type TerminalBufferState,
} from "./terminalSession.ts";
import { terminalOutputText, withoutTerminalQueries } from "./terminalOutput.ts";

interface TerminalMetadataFeed {
  readonly terminals: ReadonlyArray<TerminalSummary>;
  readonly snapshotId: string | symbol;
  readonly session: RpcSession | null;
}

interface CachedTerminalBuffer {
  readonly buffer: TerminalBufferState;
  readonly attachSignature: string | undefined;
}

export function createTerminalEnvironmentAtoms<R, E>(
  runtime: Atom.AtomRuntime<EnvironmentRegistry | R, E>,
) {
  const lifecycleScheduler = createAtomCommandScheduler();
  const resizeScheduler = createAtomCommandScheduler();
  const terminalThreadKey = ({
    environmentId,
    input,
  }: {
    readonly environmentId: string;
    readonly input: { readonly threadId: string; readonly terminalId?: string | undefined };
  }) => JSON.stringify([environmentId, input.threadId]);
  const terminalSessionKey = ({
    environmentId,
    input,
  }: {
    readonly environmentId: string;
    readonly input: { readonly threadId: string; readonly terminalId?: string | undefined };
  }) => JSON.stringify([environmentId, input.threadId, input.terminalId ?? null]);
  const lifecycleConcurrency = { mode: "serial" as const, key: terminalThreadKey };
  const MAX_CACHED_TERMINAL_BUFFERS = 64;
  const cachedBuffers = new Map<string, CachedTerminalBuffer>();
  const attachLaunchSignature = (
    input: EnvironmentRpcInput<typeof WS_METHODS.terminalAttach>,
  ): string => {
    const envEntries =
      input.env === undefined
        ? undefined
        : Object.entries(input.env).sort(([left], [right]) =>
            left < right ? -1 : left > right ? 1 : 0,
          );
    return JSON.stringify({
      cwd: input.cwd,
      worktreePath: input.worktreePath,
      env: envEntries && envEntries.length > 0 ? envEntries : undefined,
      providerInstanceId: input.providerInstanceId,
      stopOnSettle: input.stopOnSettle,
      restartIfNotRunning: input.restartIfNotRunning,
    });
  };
  const readCachedBuffer = (key: string): CachedTerminalBuffer | undefined => {
    const cached = cachedBuffers.get(key);
    if (!cached) return undefined;
    cachedBuffers.delete(key);
    cachedBuffers.set(key, cached);
    return {
      ...cached,
      buffer: { ...cached.buffer, output: withoutTerminalQueries(cached.buffer.output) },
    };
  };
  const writeCachedBuffer = (
    key: string,
    buffer: TerminalBufferState,
    attachSignature?: string,
  ) => {
    const existingSignature = cachedBuffers.get(key)?.attachSignature;
    cachedBuffers.delete(key);
    if (buffer.version === 0 || buffer.status === "closed") return;
    cachedBuffers.set(key, {
      buffer,
      attachSignature: attachSignature ?? existingSignature,
    });
    if (cachedBuffers.size > MAX_CACHED_TERMINAL_BUFFERS) {
      const oldest = cachedBuffers.keys().next().value;
      if (oldest !== undefined) cachedBuffers.delete(oldest);
    }
  };
  const incrementalCursor = (buffer: TerminalBufferState) =>
    buffer.sessionGeneration !== null && buffer.lastSequence !== null
      ? {
          sessionGeneration: buffer.sessionGeneration,
          afterSequence: buffer.lastSequence,
        }
      : {};
  // An attach that reaches the server before a pending open is answered from the session that
  // open replaces. An ended one reads as a shell that just exited, and the viewer closes the launch.
  const pendingOpens = new Map<string, Set<Deferred.Deferred<void>>>();
  const awaitPendingOpens = (key: string) =>
    Effect.suspend(() =>
      Effect.forEach(pendingOpens.get(key) ?? [], (opened) => Deferred.await(opened), {
        discard: true,
      }),
    );
  const openCommand = createEnvironmentRpcCommand(runtime, {
    label: "environment-data:terminal:open",
    tag: WS_METHODS.terminalOpen,
    scheduler: lifecycleScheduler,
    concurrency: lifecycleConcurrency,
  });
  const open: typeof openCommand = {
    ...openCommand,
    run: (registry, target) =>
      Effect.suspend(() => {
        const key = terminalSessionKey(target);
        const opened = Deferred.makeUnsafe<void>();
        const pending = pendingOpens.get(key) ?? new Set();
        pendingOpens.set(key, pending.add(opened));
        return openCommand.run(registry, target).pipe(
          Effect.ensuring(
            Effect.sync(() => {
              pending.delete(opened);
              if (pending.size === 0) pendingOpens.delete(key);
              Deferred.doneUnsafe(opened, Effect.void);
            }),
          ),
        );
      }),
  };
  const subscribeTerminalBuffer = <Input, StreamError>(
    cacheKey: string,
    resumable: TerminalBufferState | undefined,
    buildInput: (latest: TerminalBufferState) => Input,
    subscribeAttempts: (
      makeInput: () => Effect.Effect<Input>,
    ) => Stream.Stream<
      readonly [attempt: unknown, event: TerminalAttachStreamEvent],
      StreamError,
      EnvironmentSupervisor.EnvironmentSupervisor
    >,
    options?: {
      readonly attachSignature?: string;
      readonly onReply?: () => void;
    },
  ) => {
    let latest = resumable ?? nextTerminalAttachSeedState();
    // Drop queued events from replaced attempts so a reconnect cannot apply them after sampling `latest`.
    let activeAttempt: unknown;
    const updates = subscribeAttempts(() =>
      Effect.sync(() => {
        const attempt = buildInput(latest);
        activeAttempt = attempt;
        return attempt;
      }),
    ).pipe(
      Stream.filterMap(([attempt, event]) => {
        if (attempt !== activeAttempt) return Result.failVoid;
        options?.onReply?.();
        const next = applyTerminalAttachStreamEvent(latest, event);
        latest = next;
        writeCachedBuffer(cacheKey, next, options?.attachSignature);
        return Result.succeed(next);
      }),
    );
    // Do not emit a cached pre-detach buffer as authoritative before the server responds.
    return resumable === undefined
      ? Stream.concat(Stream.fromEffect(Effect.sync(() => latest)), updates)
      : updates;
  };
  const metadataFeedOptions = {
    label: "environment-data:terminal:metadata",
    subscribe: (_input: null) =>
      subscribeDynamicWithSession(WS_METHODS.subscribeTerminalMetadata, () =>
        Effect.succeed({}),
      ).pipe(
        Stream.scan(
          (): TerminalMetadataFeed => ({ terminals: [], snapshotId: Symbol(), session: null }),
          (feed, [session, event]): TerminalMetadataFeed => ({
            session,
            terminals: applyTerminalMetadataStreamEvent(feed.terminals, event),
            snapshotId: event.type === "snapshot" ? (event.managerId ?? Symbol()) : feed.snapshotId,
          }),
        ),
        // The scan seed is not an authoritative empty server snapshot.
        Stream.drop(1),
      ),
  };
  const metadataFeed = createEnvironmentSubscriptionAtomFamily(runtime, metadataFeedOptions);
  const metadataRead = createEnvironmentSubscriptionAtomFamily(runtime, {
    ...metadataFeedOptions,
    label: "environment-data:terminal:metadata-read",
    idleTtlMs: 0,
  });
  const terminalMetadataSummaries = Atom.family((feed: ReturnType<typeof metadataFeed>) =>
    Atom.mapResult(feed, ({ terminals }) => terminals),
  );
  const metadataForRead = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) => {
    const target = { environmentId, input: null };
    // Peeks: reading the feed itself would keep an idle one subscribed for longer.
    const held = registry.getNodes().get(metadataFeed(target))?.valueOption() as
      | Option.Option<Atom.Type<ReturnType<typeof metadataFeed>>>
      | undefined;
    const feed = held === undefined ? undefined : Option.getOrUndefined(held);
    const connection = AsyncResult.getOrElse(
      registry.get(environmentConnectionAtom(runtime, environmentId)),
      () => null,
    );
    const session = connection === null ? undefined : Option.getOrUndefined(connection[1]);
    return feed !== undefined && AsyncResult.isSuccess(feed) && feed.value.session === session
      ? Atom.make(feed)
      : metadataRead(target);
  };
  const sessionMetadata = (registry: AtomRegistry.AtomRegistry, environmentId: EnvironmentId) =>
    Atom.mapResult(metadataForRead(registry, environmentId), ({ terminals }) => terminals).pipe(
      Atom.setIdleTTL(0),
    );
  const atoms = {
    observe: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:terminal:observe",
      idleTtlMs: 0,
      subscribe: (
        input: EnvironmentRpcInput<typeof WS_METHODS.terminalObserve>,
        environmentId: EnvironmentId,
      ) => {
        const cacheKey = terminalSessionKey({ environmentId, input });
        const cached = readCachedBuffer(cacheKey)?.buffer;
        const resumable =
          cached !== undefined && cached.version > 0 && cached.status !== "closed"
            ? cached
            : undefined;
        return subscribeTerminalBuffer(
          cacheKey,
          resumable,
          (latest) => ({
            ...input,
            maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
            ...incrementalCursor(latest),
            supportsSnapshotSequenceState: true,
          }),
          (makeInput) => subscribeDynamicWithInput(WS_METHODS.terminalObserve, makeInput),
        );
      },
    }),
    attach: createEnvironmentSubscriptionAtomFamily(runtime, {
      label: "environment-data:terminal:attach",
      // The server sizes the PTY to every attached viewer, so a closed view must detach now.
      idleTtlMs: 0,
      subscribe: (
        input: EnvironmentRpcInput<typeof WS_METHODS.terminalAttach>,
        environmentId: EnvironmentId,
      ) => {
        const cacheKey = terminalSessionKey({ environmentId, input });
        const launchSignature = attachLaunchSignature(input);
        const cached = readCachedBuffer(cacheKey);
        const resumable =
          cached !== undefined && cached.buffer.version > 0 && cached.buffer.status !== "closed"
            ? cached.buffer
            : undefined;
        // Retry an unanswered first attach unchanged so it can still open or configure the shell;
        // only resume a prior matching attachment so fresh launches keep restartIfNotRunning and stopOnSettle.
        let replied =
          resumable !== undefined &&
          cached !== undefined &&
          cached.attachSignature !== undefined &&
          cached.attachSignature === launchSignature &&
          !(
            input.restartIfNotRunning === true &&
            resumable.status !== "running" &&
            resumable.status !== "starting"
          );
        return subscribeTerminalBuffer(
          cacheKey,
          resumable,
          (latest) => ({
            ...input,
            ...(replied ? { resume: true } : {}),
            ...incrementalCursor(latest),
            maxHistoryBytes: DEFAULT_MAX_TERMINAL_BUFFER_BYTES,
            supportsSnapshotSequenceState: true,
          }),
          (makeInput) =>
            subscribeDynamicWithInput(WS_METHODS.terminalAttach, () =>
              Effect.andThen(awaitPendingOpens(cacheKey), makeInput()),
            ),
          {
            attachSignature: launchSignature,
            onReply: () => {
              replied = true;
            },
          },
        );
      },
    }),
    metadataFeed,
    metadata: (target: { readonly environmentId: EnvironmentId; readonly input: null }) =>
      terminalMetadataSummaries(metadataFeed(target)),
    /**
     * The terminals for one read: the open feed's list, or without one from the current session a
     * subscription that closes when the read is done.
     */
    sessionMetadata,
    open,
    write: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:terminal:write",
      tag: WS_METHODS.terminalWrite,
    }),
    resize: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:terminal:resize",
      tag: WS_METHODS.terminalResize,
      scheduler: resizeScheduler,
      concurrency: { mode: "latest", key: terminalSessionKey },
    }),
    clear: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:terminal:clear",
      tag: WS_METHODS.terminalClear,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
    close: createEnvironmentRpcCommand(runtime, {
      label: "environment-data:terminal:close",
      tag: WS_METHODS.terminalClose,
      scheduler: lifecycleScheduler,
      concurrency: lifecycleConcurrency,
    }),
  };
  return {
    ...atoms,
    createSession: (options: TerminalSessionOptions) => createTerminalSession(atoms, options),
  };
}

type TerminalMetadataAtom<E> = Atom.Atom<
  AsyncResult.AsyncResult<ReadonlyArray<TerminalSummary>, E>
>;

/** Null when the terminals cannot be read. */
const readTerminalSummaries = <E>(
  registry: AtomRegistry.AtomRegistry,
  atom: TerminalMetadataAtom<E>,
) =>
  Effect.scoped(
    AtomRegistry.mount(registry, atom).pipe(Effect.andThen(AtomRegistry.getResult(registry, atom))),
  ).pipe(
    // An environment that does not answer must not hold up the question.
    Effect.timeout("2 seconds"),
    Effect.catchCause(() => Effect.succeed(null)),
  );

let lastQuestion: Promise<unknown> = Promise.resolve();

/** Shows one dialog after another: on Android a new one closes the open one unanswered. */
export function askInTurn(ask: () => Promise<boolean>): Promise<boolean> {
  const answer = lastQuestion.then(ask, ask);
  lastQuestion = answer;
  return answer;
}

export interface ThreadArchiveQuestion {
  /** What archiving stops, or null when no running terminal is known. */
  readonly consequence: string | null;
  readonly destructive: boolean;
}

/**
 * What to ask before archiving, which closes the threads' terminals; null archives without asking.
 * Terminals that cannot be read count as possibly running.
 */
export async function resolveThreadArchiveQuestion<E>(input: {
  readonly registry: AtomRegistry.AtomRegistry;
  readonly threads: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
  }>;
  /** Null when the connection may not read the environment's terminals. */
  readonly metadata: (environmentId: EnvironmentId) => TerminalMetadataAtom<E> | null;
  readonly settings: {
    readonly confirmThreadArchive: boolean;
    readonly confirmTerminalClose: boolean;
  };
  readonly resolve: M;
}): Promise<ThreadArchiveQuestion | null> {
  const { registry, threads, metadata, settings, resolve } = input;
  if (settings.confirmTerminalClose) {
    const threadIdsByEnvironment = new Map<EnvironmentId, Set<string>>();
    for (const { environmentId, threadId } of threads) {
      const threadIds = threadIdsByEnvironment.get(environmentId);
      if (threadIds) threadIds.add(threadId);
      else threadIdsByEnvironment.set(environmentId, new Set([threadId]));
    }
    const environments = await Promise.all(
      Array.from(threadIdsByEnvironment, async ([environmentId, threadIds]) => {
        const atom = metadata(environmentId);
        const summaries =
          atom === null ? null : await Effect.runPromise(readTerminalSummaries(registry, atom));
        return (
          summaries?.filter(
            (summary) => summary.hasRunningSubprocess && threadIds.has(summary.threadId),
          ) ?? null
        );
      }),
    );
    const running = environments.flatMap((summaries) => summaries ?? []);
    if (running.length > 0) {
      const labels = running
        .map((summary) => `"${resolveTerminalSessionLabel(summary.terminalId, summary, resolve)}"`)
        .join(", ");
      return {
        consequence: resolve(
          msg`This stops running terminal processes and clears their histories: ${{ labels }}.`,
        ),
        destructive: true,
      };
    }
    if (environments.includes(null)) return { consequence: null, destructive: true };
  }
  return settings.confirmThreadArchive ? { consequence: null, destructive: false } : null;
}

export interface TerminalLifecycleState {
  readonly wasRunning: boolean;
  /** The user has seen this terminal without operate permission. */
  readonly observed: boolean;
  readonly reopened: boolean;
}

export const INITIAL_TERMINAL_LIFECYCLE: TerminalLifecycleState = {
  wasRunning: false,
  observed: false,
  reopened: false,
};

export type TerminalLifecycleEvent =
  /** A viewer without operate permission is following this terminal. */
  | { readonly type: "observed" }
  | { readonly type: "detached"; readonly canOperate: boolean }
  | {
      readonly type: "status";
      readonly status: TerminalBufferState["status"];
      readonly version: number;
    }
  | { readonly type: "reopen-failed" };

export type TerminalLifecycleCommand = "exit" | "reopen" | null;

export function transitionTerminalLifecycle(
  state: TerminalLifecycleState,
  event: TerminalLifecycleEvent,
): { readonly state: TerminalLifecycleState; readonly command: TerminalLifecycleCommand } {
  switch (event.type) {
    case "observed":
      return { state: { ...state, observed: true }, command: null };
    case "detached":
      return {
        state: {
          ...state,
          // Losing operate while the shell runs leaves the viewer reading its history.
          observed: state.observed || (!event.canOperate && state.wasRunning),
          wasRunning: false,
        },
        command: null,
      };
    case "reopen-failed":
      return { state: { ...state, reopened: false }, command: null };
    case "status": {
      if (event.version === 0) return { state, command: null };
      if (event.status === "running" || event.status === "starting") {
        return { state: { ...state, wasRunning: true, reopened: false }, command: null };
      }
      if (event.status !== "closed" && event.status !== "exited") return { state, command: null };
      if (state.wasRunning) {
        return { state: { ...state, wasRunning: false, reopened: true }, command: "exit" };
      }
      // An explicit visit can reopen a cached ended session. Granting a viewer
      // operate permission must leave the history they were reading intact.
      if (state.observed || state.reopened) return { state, command: null };
      return { state: { ...state, reopened: true }, command: "reopen" };
    }
  }
}

export interface TerminalGridSize {
  readonly cols: number;
  readonly rows: number;
}

export type TerminalSessionMode =
  | { readonly kind: "observing" }
  | { readonly kind: "attached"; readonly input: TerminalAttachInput };

type EnvironmentCommand<Input> = AtomCommand<
  { readonly environmentId: EnvironmentId; readonly input: Input },
  unknown,
  unknown
>;

export interface TerminalSessionAtoms {
  readonly attach: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: TerminalAttachInput;
  }) => Atom.Atom<AsyncResult.AsyncResult<TerminalBufferState, unknown>>;
  readonly observe: (target: {
    readonly environmentId: EnvironmentId;
    readonly input: { readonly threadId: ThreadId; readonly terminalId: string };
  }) => Atom.Atom<AsyncResult.AsyncResult<TerminalBufferState, unknown>>;
  readonly open: EnvironmentCommand<TerminalOpenInput>;
  readonly resize: EnvironmentCommand<TerminalResizeInput>;
  readonly write: EnvironmentCommand<TerminalWriteInput>;
  readonly close: EnvironmentCommand<TerminalCloseInput>;
}

export interface TerminalSessionOptions {
  readonly target: {
    readonly environmentId: EnvironmentId;
    readonly threadId: ThreadId;
    readonly terminalId: string;
  };
  readonly gridSize: TerminalGridSize;
  /** Written once, after the first attachment snapshot lands and the shell has the measured grid. */
  readonly initialInput?: string | undefined;
  /** Read right before every command, so revoking operate stops them at once. */
  readonly canOperate: () => boolean;
  /** The shell ended while attached; the store has already closed it. */
  readonly onExit: () => void;
  /** Fires when the shell starts or stops accepting input, and on every restart. */
  readonly onLiveChange?: (live: boolean) => void;
  readonly debugLog?: (message: string, data: Record<string, unknown>) => void;
}

export interface TerminalSession {
  /**
   * Mount while the session follows a terminal: attached to operate it, or
   * observing it read-only. `null` follows nothing. A session keeps the first
   * attach input it is given; a different input needs a new session.
   */
  readonly driver: (mode: TerminalSessionMode | null) => Atom.Atom<void>;
  /** The surface measured a new grid; the shell is resized while it runs. */
  readonly reportGridSize: (size: TerminalGridSize) => void;
}

/**
 * Owns one shown terminal's lifecycle: it reopens an ended shell on an explicit
 * visit, closes and reports a shell that exits while attached, replays the
 * measured grid whenever the server starts a new output generation, and writes
 * the launch's initial input once that grid has reached the shell.
 */
export function createTerminalSession(
  atoms: TerminalSessionAtoms,
  options: TerminalSessionOptions,
): TerminalSession {
  const { environmentId, threadId, terminalId } = options.target;
  let lifecycle = INITIAL_TERMINAL_LIFECYCLE;
  let gridSize = options.gridSize;
  // The seeded grid is a cache or default guess; launch input waits for the surface's own measurement.
  let gridMeasured = false;
  let generation: string | null = null;
  let liveLifecycleVersion: number | null = null;
  let initialInputPending = Boolean(options.initialInput);
  let lastStatus: TerminalBufferState["status"] | null = null;
  let loggedFirstOutput = false;
  let commandRegistry: AtomRegistry.AtomRegistry | null = null;
  // Only a successful resize of the current measured grid may release initial input.
  let shellResized: ReturnType<typeof runAtomCommand> | null = null;

  const writeInitialInput = async (registry: AtomRegistry.AtomRegistry, data: string) => {
    const chunks = chunkTerminalWrite(data);
    for (const [index, chunk] of chunks.entries()) {
      const phase = terminalWritePhase(index, chunks.length);
      const result = await runAtomCommand(registry, atoms.write, {
        environmentId,
        input: { threadId, terminalId, data: chunk, ...(phase ? { plainWrite: phase } : {}) },
      });
      if (result._tag === "Success") continue;
      // A split write the server may have started must be closed, or later input waits behind it.
      if (phase) {
        void runAtomCommand(registry, atoms.write, {
          environmentId,
          input: { threadId, terminalId, data: "", plainWrite: "abort" },
        });
      }
      return;
    }
  };

  const sendResize = (retry = false) => {
    const registry = commandRegistry;
    if (generation === null || registry === null || !options.canOperate()) return;
    const resized = runAtomCommand(registry, atoms.resize, {
      environmentId,
      input: { threadId, terminalId, cols: gridSize.cols, rows: gridSize.rows },
    });
    shellResized = resized;
    void resized.then((result) => {
      // Only a new grid or generation sends again, so retry a failure once, unless a newer
      // resize already replaced this one.
      if (
        !retry &&
        resized === shellResized &&
        result._tag === "Failure" &&
        !isAtomCommandInterrupted(result)
      ) {
        sendResize(true);
        return;
      }
      const data = options.initialInput;
      if (
        result._tag !== "Success" ||
        resized !== shellResized ||
        !gridMeasured ||
        generation === null ||
        !initialInputPending ||
        !data ||
        !options.canOperate()
      )
        return;
      initialInputPending = false;
      void writeInitialInput(registry, data);
    });
  };

  const setLive = (next: number | null) => {
    if (next === liveLifecycleVersion) return;
    liveLifecycleVersion = next;
    options.onLiveChange?.(next !== null);
  };

  const apply = (
    event: TerminalLifecycleEvent,
    registry: AtomRegistry.AtomRegistry,
    input: TerminalAttachInput,
  ) => {
    const step = transitionTerminalLifecycle(lifecycle, event);
    lifecycle = step.state;
    if (step.command === "exit") {
      if (!options.canOperate()) return;
      void runAtomCommand(registry, atoms.close, {
        environmentId,
        input: { threadId, terminalId },
      });
      options.onExit();
      return;
    }
    if (step.command !== "reopen") return;
    const reopen = async () => {
      if (input.cwd === undefined || !options.canOperate()) return false;
      const result = await runAtomCommand(registry, atoms.open, {
        environmentId,
        input: {
          threadId,
          terminalId,
          cwd: input.cwd,
          worktreePath: input.worktreePath,
          cols: input.cols,
          rows: input.rows,
          ...(input.env ? { env: input.env } : {}),
          ...(input.providerInstanceId !== undefined
            ? { providerInstanceId: input.providerInstanceId }
            : {}),
          ...(input.stopOnSettle !== undefined ? { stopOnSettle: input.stopOnSettle } : {}),
        },
      });
      return result._tag === "Success";
    };
    void reopen().then((succeeded) => {
      if (!succeeded)
        lifecycle = transitionTerminalLifecycle(lifecycle, { type: "reopen-failed" }).state;
    });
  };

  const onAttachment = (
    registry: AtomRegistry.AtomRegistry,
    input: TerminalAttachInput,
    result: AsyncResult.AsyncResult<TerminalBufferState, unknown>,
  ) => {
    commandRegistry = registry;
    const buffer = AsyncResult.getOrElse(result, () => EMPTY_TERMINAL_BUFFER_STATE);
    const status = result._tag === "Failure" ? "error" : buffer.status;
    if (status !== lastStatus) {
      lastStatus = status;
      options.debugLog?.("session:status", {
        terminalId,
        status,
        error: buffer.error,
        version: buffer.version,
      });
    }
    if (!loggedFirstOutput && options.debugLog) {
      const text = terminalOutputText(buffer.output);
      if (text.length > 0) {
        loggedFirstOutput = true;
        options.debugLog("session:first-nonempty-buffer", {
          terminalId,
          length: text.length,
          preview: text.slice(0, 160),
        });
      }
    }

    setLive(status === "running" || status === "starting" ? buffer.lifecycleVersion : null);

    // Resize before the initial input so a launched command starts at the measured grid.
    const nextGeneration =
      buffer.version > 0 && status === "running"
        ? `${buffer.output.generation}:${buffer.attachGeneration}`
        : null;
    if (nextGeneration !== generation) {
      generation = nextGeneration;
      shellResized = null;
      sendResize();
    }

    apply({ type: "status", status, version: buffer.version }, registry, input);
  };

  const label = `terminal-session:${environmentId}:${threadId}:${terminalId}`;
  const idle = Atom.make<void>(undefined);
  // Viewing read-only counts as observed before the first snapshot lands, so a
  // grant that arrives early still leaves the ended shell's history alone.
  const observing = Atom.make((get) => {
    // `subscribe`, not `get`: a rebuild would resubscribe on every output chunk.
    get.subscribe(
      atoms.observe({ environmentId, input: { threadId, terminalId } }),
      () => {
        if (options.canOperate()) return;
        lifecycle = transitionTerminalLifecycle(lifecycle, { type: "observed" }).state;
      },
      { immediate: true },
    );
  }).pipe(Atom.withLabel(`${label}:observing`));
  const makeAttached = (input: TerminalAttachInput) =>
    Atom.make((get) => {
      const registry = get.registry;
      get.addFinalizer(() => {
        generation = null;
        shellResized = null;
        lastStatus = null;
        setLive(null);
        lifecycle = transitionTerminalLifecycle(lifecycle, {
          type: "detached",
          canOperate: options.canOperate(),
        }).state;
      });
      get.subscribe(
        atoms.attach({ environmentId, input }),
        (result) => onAttachment(registry, input, result),
        { immediate: true },
      );
    }).pipe(Atom.withLabel(`${label}:attached`));
  let attached: Atom.Atom<void> | null = null;

  return {
    driver: (mode) => {
      if (mode === null) return idle;
      if (mode.kind === "observing") return observing;
      attached ??= makeAttached(mode.input);
      return attached;
    },
    reportGridSize: (size) => {
      if (gridMeasured && size.cols === gridSize.cols && size.rows === gridSize.rows) return;
      gridMeasured = true;
      gridSize = size;
      sendResize();
    },
  };
}

export * from "./terminalSession.ts";
