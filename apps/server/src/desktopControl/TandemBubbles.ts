/**
 * How a bubble gets its thread: one of kind `bubble` in the scratch project, taken from the spare the
 * session keeps ready.
 */
import {
  CommandId,
  MessageId,
  type ProjectId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import {
  TANDEM_DRAFT_MESSAGE_ID_PREFIX,
  TANDEM_MESSAGE_ID_PREFIX,
} from "@t3tools/contracts/desktopControl";
import {
  isBubbleThread,
  type OrchestrationV2RunStatus,
  type OrchestrationV2ThreadShell,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts/orchestrationV2";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { modelSelectionsEqual } from "@t3tools/shared/model";
import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SecureRandom from "effect/crypto/SecureRandom";

import * as Orchestrator from "../orchestration-v2/Orchestrator.ts";
import * as ProviderAdapterRegistry from "../orchestration-v2/ProviderAdapterRegistry.ts";
import * as ProviderSessionManager from "../orchestration-v2/ProviderSessionManager.ts";
import * as RuntimePolicy from "../orchestration-v2/RuntimePolicy.ts";
import * as ThreadLaunchService from "../orchestration-v2/ThreadLaunchService.ts";
import * as ThreadManagementService from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import { ServerSettingsService } from "../serverSettings.ts";
import * as TeamRelay from "../teamRelay/TeamRelay.ts";
import { isWithinRoot } from "../workspace/KnownWorkspaces.ts";
import { pillRules } from "./PillRules.ts";
import { sendOnce } from "./SendOnce.ts";
import { TANDEM_BUBBLE_RULES, TANDEM_PING_RULE } from "./TandemRules.ts";
import * as TandemTaskLedger from "./TandemTaskLedger.ts";

export class TandemBubbleError extends Schema.TaggedError<TandemBubbleError>()(
  "TandemBubbleError",
  {
    reason: Schema.String,
    cause: Schema.optional(Schema.Defect()),
  },
) {
  override get message() {
    return this.reason;
  }
}

export type BubbleEvent =
  /** A run began; `own` when a message from here asked for it. */
  | { readonly kind: "started"; readonly threadId: ThreadId; readonly own: boolean }
  /** It edited files that are neither scratch files nor its agent's own, which makes it lasting work. */
  | { readonly kind: "changed-code"; readonly threadId: ThreadId }
  | { readonly kind: "promoted"; readonly threadId: ThreadId }
  | {
      readonly kind: "needs-user";
      readonly threadId: ThreadId;
      readonly what: "answer" | "approval";
    }
  | { readonly kind: "stepped"; readonly threadId: ThreadId }
  | {
      readonly kind: "run";
      readonly threadId: ThreadId;
      readonly runId: RunId;
      readonly status: OrchestrationV2RunStatus;
      /** It failed because the model's usage limit is reached. */
      readonly limit?: { readonly resetAt: string | null };
    };

/** The spare has no goal to be named after yet. */
const SPARE_TITLE = "Tandem bubble";

const titleOf = (goal: string) => goal.slice(0, 80);

type FileChange = Extract<OrchestrationV2TurnItem, { readonly type: "file_change" }>;

/** A card in the bubble's transcript that waits for the user. */
const asksUser = (item: OrchestrationV2TurnItem) =>
  (item.type === "secret_request" && item.secretStatus === "pending") ||
  (item.type === "link_request" && item.linkStatus === "pending") ||
  (item.type === "feedback_request" && item.feedbackStatus === "pending");

const REPLACEABLE: ReadonlySet<string> = new Set(["completed", "interrupted", "cancelled"]);

/**
 * Another run waits or already works: a correction, or a message the ended one had not read. Words
 * that waited for a turn to start leave a cancelled run of their own once they joined it.
 */
export const wasReplaced = (
  event: Extract<BubbleEvent, { readonly kind: "run" }>,
  shell: Pick<OrchestrationV2ThreadShell, "latestRunId"> | null,
) => REPLACEABLE.has(event.status) && shell !== null && shell.latestRunId !== event.runId;

/** Whether a file change reaches past the folders a bubble may write in, given as each of their paths. */
export const editsOutside = (
  path: Path.Path,
  { fileName, changes = [] }: Pick<FileChange, "fileName" | "changes">,
  roots: ReadonlyArray<string>,
) =>
  [fileName, ...changes.flatMap((change) => [change.path, change.oldPath ?? change.path])].some(
    (file) =>
      !roots.some((root) => isWithinRoot(path, path.resolve(root, file), path.resolve(root))),
  );

export class TandemBubbles extends Context.Service<
  TandemBubbles,
  {
    /** Gets the spare bubble and its provider ready, so the next goal starts at once. */
    readonly warm: Effect.Effect<void>;
    readonly launch: (input: {
      readonly goal: string;
      /** The user's own words, or a step they approved, which it may pass on as the user. */
      readonly finished: boolean;
      /** What it may do that can't be undone. */
      readonly approved?: string;
      /** What was on screen, read for this very request. */
      readonly screen?: { readonly summary: string; readonly secondsAgo: number } | undefined;
    }) => Effect.Effect<ThreadId, TandemBubbleError>;
    readonly send: (input: {
      readonly threadId: ThreadId;
      readonly text: string;
      /** Cancels the running turn, which was working from words this replaces. */
      readonly restart: boolean;
      readonly finished: boolean;
      /** What the bubble works on from now, where that changed. */
      readonly goal?: string;
    }) => Effect.Effect<void, TandemBubbleError>;
    /**
     * Finds every turn the bubble has now, also those that wait; none once it is a normal thread.
     * `cancel` ends them, and can take as long as the provider does. Not `known`: they could not be
     * read, so it only tries to end the one at work.
     */
    readonly interrupt: (
      threadId: ThreadId,
      reason: string,
    ) => Effect.Effect<{ readonly known: boolean; readonly cancel: Effect.Effect<void> }>;
    /** Makes the bubble's thread a normal one; nothing if it already is. */
    readonly promote: (threadId: ThreadId) => Effect.Effect<void, TandemBubbleError>;
    /** Stops the bubble's work and puts its thread away; nothing once it is a normal thread. */
    readonly end: (threadId: ThreadId, reason: string) => Effect.Effect<void>;
    /** Whether the thread is a bubble, also one from before the server restarted. */
    readonly isBubble: (threadId: ThreadId) => Effect.Effect<boolean>;
    /** Every thread's steps and runs; the session keeps those of its own bubbles. */
    readonly events: Stream.Stream<BubbleEvent>;
  }
>()("t3/desktopControl/TandemBubbles") {}

const make = Effect.gen(function* () {
  const threads = yield* ThreadManagementService.ThreadManagementService;
  const launches = yield* ThreadLaunchService.ThreadLaunchService;
  const folders = yield* ManagedProjectFolders.ManagedProjectFolders;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const orchestrator = yield* Orchestrator.OrchestratorV2;
  const settings = yield* ServerSettingsService;
  const random = yield* SecureRandom.SecureRandom;
  const ledger = yield* TandemTaskLedger.TandemTaskLedger;
  const instances = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const adapters = yield* ProviderAdapterRegistry.ProviderAdapterRegistryV2;
  const sessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const policies = yield* RuntimePolicy.RuntimePolicyV2;
  const ids = yield* IdAllocator.IdAllocatorV2;
  const scope = yield* Effect.scope;
  const spare = yield* Ref.make<ThreadId | undefined>(undefined);
  // One at a time, so two goals never take the same spare.
  const spareLock = yield* Semaphore.make(1);

  const failed = (reason: string) => (cause: unknown) => new TandemBubbleError({ reason, cause });
  const shellOf = (threadId: ThreadId) =>
    threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
  const warn = (what: string, threadId: ThreadId) =>
    Effect.catchCause((cause) =>
      Effect.logWarning(`Tandem could not ${what} a bubble`, { threadId, cause }),
    );
  const messageIds = Effect.fn("TandemBubbles.messageIds")(function* (finished: boolean) {
    const id = `${finished ? TANDEM_MESSAGE_ID_PREFIX : TANDEM_DRAFT_MESSAGE_ID_PREFIX}${yield* random.uuidV4().pipe(Effect.orDie)}`;
    return { commandId: CommandId.make(id), messageId: MessageId.make(id) };
  });
  const uniqueId = (what: string) =>
    random.uuidV4().pipe(
      Effect.orDie,
      Effect.map((id) => CommandId.make(`tandem-bubble:${what}:${id}`)),
    );

  const interrupt: TandemBubbles["Service"]["interrupt"] = Effect.fn("TandemBubbles.interrupt")(
    function* (threadId, reason) {
      const read = yield* threads.getThreadShell(threadId).pipe(Effect.option);
      const shell = Option.getOrNull(read);
      if (shell === null || !isBubbleThread(shell)) {
        return { known: Option.isSome(read), cancel: Effect.void };
      }
      const { projectId } = shell;
      const cancelRun = Effect.fnUntraced(function* (runId?: RunId) {
        const commandId = yield* uniqueId("stop");
        yield* threads
          .interruptThread({
            projectId,
            threadId,
            commandId,
            reason,
            ...(runId === undefined ? {} : { runId }),
          })
          .pipe(warn("stop", threadId));
      });
      const found = yield* threads
        .getThreadRecords(threadId, ["runs"], {
          runStatuses: ["queued", ...ThreadManagementService.ACTIVE_RUN_STATUSES],
        })
        .pipe(Effect.option);
      if (Option.isNone(found)) return { known: false, cancel: cancelRun() };
      const { runs } = found.value;
      const waits = (status: string) => status === "queued";
      // Those that wait first, or the next would start as the turn before it ends. By their ids, so
      // a turn the user starts once this is a normal thread is not among them.
      const cancel = Effect.forEach(
        [
          ...runs.filter(({ status }) => waits(status)),
          ...runs.filter(({ status }) => !waits(status)),
        ],
        ({ id }) => cancelRun(id),
        { discard: true },
      );
      return { known: true, cancel };
    },
  );

  /** What a bubble started now runs with. */
  const setup = Effect.fn("TandemBubbles.setup")(function* () {
    const current = yield* settings.getSettings.pipe(
      Effect.mapError(failed("The Hub could not read its settings.")),
    );
    const latest = yield* threads.listProjectThreads({ includeSubagents: false }).pipe(
      Effect.map((all) => all[0]?.id),
      Effect.orElseSucceed(() => undefined),
    );
    const like = latest === undefined ? null : yield* shellOf(latest);
    const modelSelection =
      current.desktopControlPlannerModelSelection ??
      current.defaultModelSelection ??
      like?.modelSelection;
    if (modelSelection === undefined) {
      return yield* new TandemBubbleError({
        reason: "Start a thread in The Hub once so Tandem knows which model to use.",
      });
    }
    return { current, modelSelection, runtimeMode: like?.runtimeMode ?? "full-access" };
  });
  type Setup = Effect.Success<ReturnType<typeof setup>>;

  const create = Effect.fn("TandemBubbles.create")(function* (
    { modelSelection, runtimeMode }: Setup,
    title: string,
  ) {
    const { projectId } = yield* folders.ensureScratchProject.pipe(
      Effect.mapError(failed("The Hub could not prepare a project for the bubble.")),
    );
    const launched = yield* launches
      .launch({
        commandId: yield* uniqueId("create"),
        projectId,
        title,
        kind: "bubble",
        modelSelection,
        runtimeMode,
        interactionMode: "default",
        workspaceStrategy: { type: "root" },
        createdBy: "user",
        creationSource: "server",
      })
      .pipe(Effect.mapError(failed("The Hub could not start the bubble's thread.")));
    return launched.threadId;
  });

  /** A server that stopped left its spare behind, which is as good as a new one. */
  const adoptSpare = yield* Effect.cached(
    Effect.gen(function* () {
      const threadIds = yield* threads.listBubbleThreadIds();
      if (threadIds.length === 0) return;
      const { threads: shells } = yield* threads.getShellSnapshot({
        location: "active",
        threadIds,
      });
      const unused = shells.find(
        (shell) =>
          isBubbleThread(shell) &&
          shell.latestRunId === null &&
          shell.lineage.parentThreadId === null,
      );
      if (unused !== undefined) yield* Ref.set(spare, unused.id);
    }).pipe(
      Effect.catchCause((cause) =>
        Effect.logWarning("Tandem could not look for a spare bubble", { cause }),
      ),
    ),
  );

  /** The spare, if there is one and it still fits the settings. */
  const takeSpare = Effect.fn("TandemBubbles.takeSpare")(function* (wanted: Setup) {
    yield* adoptSpare;
    const threadId = yield* Ref.getAndSet(spare, undefined);
    const shell = threadId === undefined ? null : yield* shellOf(threadId);
    if (threadId === undefined || shell === null || !isBubbleThread(shell)) return undefined;
    if (
      shell.latestRunId === null &&
      shell.archivedAt === null &&
      shell.runtimeMode === wanted.runtimeMode &&
      modelSelectionsEqual(shell.modelSelection, wanted.modelSelection)
    ) {
      return threadId;
    }
    yield* threads
      .dispatch({
        type: "thread.delete",
        commandId: yield* uniqueId("drop-spare"),
        threadId,
        onlyIfUnused: true,
      })
      .pipe(warn("remove", threadId));
    return undefined;
  });

  /**
   * Starts the provider's process ahead of the first message, where its threads share one. The others
   * start theirs with the turn, so for them only the thread is ready.
   */
  const warmProvider = Effect.fn("TandemBubbles.warmProvider")(function* (
    threadId: ThreadId,
    { modelSelection }: Setup,
  ) {
    const adapter = yield* adapters.get(modelSelection.instanceId);
    const { sessions: supports } = yield* adapter.getCapabilities();
    if (!supports.supportsMultipleProviderThreadsPerSession) return;
    const { thread } = yield* threads.getThreadRecords(threadId, []);
    yield* sessions
      .open({
        threadId,
        providerSessionId: ids.derive.providerSession({
          providerInstanceId: modelSelection.instanceId,
        }),
        modelSelection,
        runtimePolicy: yield* policies.resolve({ thread, modelSelection, messageId: null }),
        expectedDriver: adapter.driver,
      })
      .pipe(Effect.scoped);
  });

  const relay = yield* Effect.serviceOption(TeamRelay.TeamRelay);
  const hasPing = yield* Ref.make(false);
  /** Asks the relay, so ahead of a goal and on the side, never while one waits to start. */
  const lookForPing = Option.match(relay, {
    onNone: () => Effect.void,
    onSome: ({ status }) =>
      status.pipe(
        Effect.map(({ state }) => state === "connected"),
        Effect.orElseSucceed(() => false),
        Effect.flatMap((connected) => Ref.set(hasPing, connected)),
      ),
  });

  const warm: TandemBubbles["Service"]["warm"] = Effect.gen(function* () {
    yield* Effect.forkIn(lookForPing, scope, { startImmediately: true });
    const wanted = yield* setup();
    const threadId = (yield* takeSpare(wanted)) ?? (yield* create(wanted, SPARE_TITLE));
    yield* Ref.set(spare, threadId);
    yield* warmProvider(threadId, wanted);
  }).pipe(
    spareLock.withPermits(1),
    Effect.catchCause((cause) =>
      Effect.logWarning("Tandem could not get a spare bubble ready", { cause }),
    ),
  );

  const say = Effect.fn("TandemBubbles.say")(function* (input: {
    readonly threadId: ThreadId;
    readonly projectId: ProjectId;
    readonly text: string;
    readonly notes: ReadonlyArray<string>;
    readonly commandId: CommandId;
    readonly messageId: MessageId;
    readonly mode: "auto" | "restart";
  }) {
    yield* threads.sendToThread({
      projectId: input.projectId,
      commandId: input.commandId,
      messageId: input.messageId,
      threadId: input.threadId,
      text: input.text,
      ...(input.notes.length === 0
        ? {}
        : { context: { version: 1, records: [], agentNote: input.notes.join("\n\n") } }),
      attachments: [],
      mode: input.mode,
      ...(input.mode === "restart" ? { keepProcess: true as const } : {}),
      createdBy: "user",
      creationSource: "server",
    });
  });

  /** A bubble's title is its goal, until promotion writes a real one. */
  const name = Effect.fn("TandemBubbles.name")(function* (threadId: ThreadId, goal: string) {
    yield* threads
      .dispatch({
        type: "thread.metadata.update",
        commandId: yield* uniqueId("goal"),
        threadId,
        title: titleOf(goal),
      })
      .pipe(warn("name", threadId));
  });

  const changedCode = Effect.fn("TandemBubbles.changedCode")(function* (item: FileChange) {
    const shell = yield* shellOf(item.threadId);
    if (shell === null || !isBubbleThread(shell)) return false;
    const provider = yield* instances.getInstance(shell.providerInstanceId);
    const roots = [
      ...Option.toArray(yield* folders.scratchRoot),
      ...(provider?.homePaths ?? []),
      yield* HostProcess.TemporaryDirectory,
      // Claude Code on macOS keeps its temporary files here whatever TMPDIR says.
      ...((yield* HostProcess.isWindows) ? [] : ["/tmp"]),
    ];
    // Providers report either the folder as set or where its symlinks lead.
    const real = yield* Effect.forEach(roots, (root) =>
      fs.realPath(root).pipe(Effect.orElseSucceed(() => root)),
    );
    return editsOutside(path, item, [...roots, ...real]);
  });

  // The board only has bubbles launched here, and reading any other thread is work for nothing.
  const launched = new Set<ThreadId>();
  const shellOfEnded = (event: BubbleEvent) =>
    event.kind === "run" && launched.has(event.threadId)
      ? shellOf(event.threadId)
      : Effect.succeed(null);

  return TandemBubbles.of({
    warm,
    launch: Effect.fn("TandemBubbles.launch")(function* ({ goal, finished, approved, screen }) {
      const wanted = yield* setup();
      const threadId = yield* Effect.gen(function* () {
        const ready = yield* takeSpare(wanted);
        if (ready === undefined) return yield* create(wanted, titleOf(goal));
        yield* name(ready, goal);
        return ready;
      }).pipe(spareLock.withPermits(1));
      launched.add(threadId);
      const { current } = wanted;
      const rules = pillRules(
        false,
        current.tandemAnswerOnScreen,
        false,
        current.tandemTaskLedgerEnabled ? { summary: yield* ledger.summaryForPrompt } : undefined,
        current.tandemRoutinesEnabled,
      );
      const { projectId } = yield* folders.ensureScratchProject.pipe(
        Effect.mapError(failed("The Hub could not prepare a project for the bubble.")),
      );
      const ids = yield* messageIds(finished);
      const ping = yield* Ref.get(hasPing);
      yield* sendOnce(threads, threadId, ids.commandId, (commandId) =>
        say({
          threadId,
          projectId,
          text: goal,
          notes: [
            rules,
            TANDEM_BUBBLE_RULES,
            ...(ping ? [TANDEM_PING_RULE] : []),
            ...(screen === undefined
              ? []
              : [`[On my screen ${screen.secondsAgo} seconds ago] ${screen.summary}`]),
            ...(approved === undefined ? [] : [approved]),
          ],
          commandId,
          messageId: ids.messageId,
          mode: "auto",
        }),
      ).pipe(Effect.mapError(failed("The Hub could not start the bubble's thread.")));
      yield* Effect.forkIn(warm, scope);
      return threadId;
    }),
    send: Effect.fn("TandemBubbles.send")(function* ({ threadId, text, restart, finished, goal }) {
      const shell = yield* shellOf(threadId);
      if (shell === null) {
        return yield* new TandemBubbleError({ reason: "The bubble's thread is gone." });
      }
      if (goal !== undefined && isBubbleThread(shell)) yield* name(threadId, goal);
      const ids = yield* messageIds(finished);
      const { messageId } = ids;
      const { projectId, activeRunId } = shell;
      const dispatch = (mode: "auto" | "restart") => (commandId: CommandId) =>
        say({ threadId, projectId, text, notes: [], commandId, messageId, mode });
      // `auto` makes words for a turn that is still starting a turn of their own after it.
      const join = (targetRunId: RunId) => (commandId: CommandId) =>
        threads.dispatch({
          type: "message.dispatch",
          commandId,
          messageId,
          threadId,
          text,
          attachments: [],
          dispatchMode: { type: "steer_active", targetRunId },
          deliveryIntent: "steer",
          createdBy: "user",
          creationSource: "server",
        });
      const auto = dispatch("auto");
      yield* (
        activeRunId === null
          ? sendOnce(threads, threadId, ids.commandId, auto)
          : restart
            ? sendOnce(
                threads,
                threadId,
                ids.commandId,
                dispatch("restart"),
                join(activeRunId),
                auto,
              )
            : sendOnce(threads, threadId, ids.commandId, join(activeRunId), auto)
      ).pipe(Effect.mapError(failed("The Hub could not send to the bubble's thread.")));
    }),
    interrupt,
    isBubble: Effect.fn("TandemBubbles.isBubble")((threadId) =>
      Effect.map(shellOf(threadId), (shell) => shell !== null && isBubbleThread(shell)),
    ),
    promote: Effect.fn("TandemBubbles.promote")(function* (threadId) {
      yield* threads
        .dispatch({ type: "thread.promote", commandId: yield* uniqueId("promote"), threadId })
        .pipe(Effect.mapError(failed("The Hub could not make the bubble a normal thread.")));
    }),
    end: Effect.fn("TandemBubbles.end")(function* (threadId, reason) {
      // It may have become a normal thread before the board heard.
      const shell = yield* shellOf(threadId);
      if (shell === null || !isBubbleThread(shell)) return;
      yield* (yield* interrupt(threadId, reason)).cancel;
      yield* threads
        .dispatch({
          type: "thread.archive",
          commandId: yield* uniqueId("archive"),
          threadId,
        })
        .pipe(warn("archive", threadId));
    }),
    events: orchestrator.streamDomainEvents.pipe(
      Stream.flatMap((event): Stream.Stream<BubbleEvent> => {
        switch (event.type) {
          case "run.created": {
            const { threadId, userMessageId } = event.payload;
            const own = [TANDEM_MESSAGE_ID_PREFIX, TANDEM_DRAFT_MESSAGE_ID_PREFIX].some((prefix) =>
              userMessageId.startsWith(prefix),
            );
            return Stream.succeed({ kind: "started", threadId, own });
          }
          case "run.updated": {
            const { id: runId, threadId, status } = event.payload;
            return Stream.succeed({ kind: "run", threadId, runId, status });
          }
          case "turn-item.updated": {
            const item = event.payload;
            const { type, threadId } = item;
            if (asksUser(item)) {
              return Stream.succeed({ kind: "needs-user", threadId, what: "answer" });
            }
            if (type === "user_message" || type === "reasoning") return Stream.empty;
            const stepped = { kind: "stepped", threadId } as const;
            if (item.type !== "file_change") return Stream.succeed(stepped);
            return Stream.unwrap(
              Effect.map(changedCode(item), (changed) =>
                changed
                  ? Stream.make(stepped, { kind: "changed-code", threadId } as const)
                  : Stream.succeed(stepped),
              ),
            );
          }
          case "runtime-request.updated":
            return event.payload.status === "pending"
              ? Stream.succeed({
                  kind: "needs-user",
                  threadId: event.threadId,
                  what: event.payload.kind === "user_input" ? "answer" : "approval",
                })
              : Stream.empty;
          case "thread.metadata-updated":
          case "thread.unarchived":
            // Only a promotion writes this kind; other threads have none.
            return event.payload.kind === "thread"
              ? Stream.succeed({ kind: "promoted", threadId: event.threadId })
              : Stream.empty;
          default:
            return Stream.empty;
        }
      }),
      Stream.filterEffect((event) =>
        event.kind === "run" && REPLACEABLE.has(event.status)
          ? Effect.map(shellOfEnded(event), (shell) => !wasReplaced(event, shell))
          : Effect.succeed(true),
      ),
      Stream.mapEffect((event) =>
        event.kind === "run" && event.status === "failed"
          ? Effect.map(shellOfEnded(event), (shell) =>
              shell?.lastErrorClass === "usage_limit"
                ? { ...event, limit: { resetAt: shell.usageLimitResetAt ?? null } }
                : event,
            )
          : Effect.succeed(event),
      ),
      Stream.catchCause(() => Stream.empty),
    ),
  });
});

export const layer = Layer.effect(TandemBubbles, make).pipe(Layer.provide(IdAllocator.layer));
