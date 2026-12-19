import {
  type MessageId,
  type NodeId,
  type OrchestrationV2ProviderCapabilities,
  type OrchestrationV2ProviderThread,
  ProviderDriverKind,
  ProviderInstanceId,
  type ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  type RunId,
  type ThreadId,
} from "@t3tools/contracts";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import type * as ProviderProcesses from "../../src/process/providerProcesses.ts";
import { CodexProviderCapabilities } from "../../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import type { Calls } from "./Calls.ts";

export interface StoryProviderConfig {
  readonly driver?: string;
  readonly capabilities?: Partial<
    Omit<OrchestrationV2ProviderCapabilities, "turns" | "threads" | "sessions">
  > & {
    readonly turns?: Partial<OrchestrationV2ProviderCapabilities["turns"]>;
    readonly threads?: Partial<OrchestrationV2ProviderCapabilities["threads"]>;
    readonly sessions?: Partial<OrchestrationV2ProviderCapabilities["sessions"]>;
  };
  readonly scriptOpenSession?: boolean;
  readonly scriptEnsureThread?: boolean;
  readonly scriptResumeThread?: boolean;
  readonly supportsResumeTurn?: boolean;
  readonly prefersMessageReferences?: boolean;
  readonly backgroundTasksEndWithProcess?: true;
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  readonly continuationKey?: string;
  readonly planSelectionTransition?: ProviderAdapter.ProviderAdapter["Service"]["planSelectionTransition"];
  readonly needsOwnTurn?: ProviderAdapter.ProviderAdapter["Service"]["needsOwnTurn"];
  /** Sessions offer background compaction; the stub never expects it to be called. */
  readonly prepareCompaction?: true;
  /**
   * Give each session a recorded provider process and park its scope close until the story
   * answers it. A close that succeeds ends the process; one that fails leaves it running.
   */
  readonly scriptCloseSession?: boolean;
  /** The session's process ignores SIGKILL, as one stuck in the kernel does. */
  readonly processSurvivesKill?: boolean;
  /** The session's process record uses the old schema, without session or thread. */
  readonly legacyProcessRecord?: boolean;
  /** Report a provider thread's background task roster as live work in its session. */
  readonly reportsBackgroundWork?: boolean;
}

/** The latest turn a thread started; `Story.emit` sends provider events into its session. */
export interface StubTurn {
  readonly threadId: ThreadId;
  readonly instanceId: ProviderInstanceId;
  readonly driver: ProviderDriverKind;
  readonly providerSessionId: ProviderSessionId;
  readonly providerThreadId: ProviderThreadId;
  readonly providerTurnId: ProviderTurnId;
  readonly runId: RunId;
  readonly attemptId: ProviderAdapter.ProviderAdapterTurnInput["attemptId"];
  readonly rootNodeId: NodeId;
  readonly ordinal: number;
  readonly runOrdinal: number;
  readonly startedAt: DateTime.Utc;
  /** Ending or failing it ends the session's event stream, as a provider process exit does. */
  readonly session: Queue.Queue<
    ProviderAdapter.ProviderAdapterEvent,
    ProviderAdapter.ProviderAdapterError | Cause.Done
  >;
  /** The turn this one replaced on the thread, so a story can replay its late events. */
  readonly previous: StubTurn | undefined;
  readonly carriedSteerMessageIds: ReadonlyArray<MessageId>;
}

const capabilitiesOf = (config: StoryProviderConfig): OrchestrationV2ProviderCapabilities => ({
  ...CodexProviderCapabilities,
  ...config.capabilities,
  sessions: { ...CodexProviderCapabilities.sessions, ...config.capabilities?.sessions },
  threads: { ...CodexProviderCapabilities.threads, ...config.capabilities?.threads },
  turns: { ...CodexProviderCapabilities.turns, ...config.capabilities?.turns },
});

/** Stand-in for the server's provider process records; a story decides when a process exits. */
export const makeProcesses = () => {
  const live = new Map<number, ProviderProcesses.LiveProviderProcess & { killable: boolean }>();
  let lastPid = 1000;
  const unreadable: Array<string> = [];
  return {
    add: (
      owner: Partial<ProviderProcesses.ProviderProcessOwner>,
      options: { readonly killable: boolean; readonly fromPreviousServer?: boolean },
    ) => {
      const pid = ++lastPid;
      live.set(pid, { pid, pgid: pid, startTime: `story:${pid}`, ...owner, ...options });
      return () => void live.delete(pid);
    },
    unreadable,
    exitAll: () => {
      live.clear();
      unreadable.length = 0;
    },
    registry: {
      hasOtherLiveOwner: false,
      liveProcesses: () => ({
        processes: Array.from(live.values(), ({ killable: _killable, ...recorded }) => recorded),
        unreadable: [...unreadable],
      }),
      kill: (recorded: ProviderProcesses.LiveProviderProcess) => {
        if (live.get(recorded.pid)?.killable) live.delete(recorded.pid);
      },
    },
  };
};

/** A provider whose every operation parks as a pending call until the story answers it. */
export const make = (input: {
  readonly key: string;
  readonly config: StoryProviderConfig;
  readonly calls: Calls;
  readonly turns: Map<ThreadId, StubTurn>;
  readonly processes: ReturnType<typeof makeProcesses>;
}): ProviderAdapter.ProviderAdapter["Service"] => {
  const { calls, turns } = input;
  const instanceId = ProviderInstanceId.make(input.key);
  const driver = ProviderDriverKind.make(input.config.driver ?? input.key);
  const capabilities = capabilitiesOf(input.config);
  const providerThreadIdOf = (threadId: ThreadId) =>
    ProviderThreadId.make(`provider-thread:${instanceId}:${threadId}`);

  return {
    instanceId,
    driver,
    getCapabilities: () => Effect.succeed(capabilities),
    planSelectionTransition:
      input.config.planSelectionTransition ??
      (() => Effect.succeed({ type: "apply_on_next_turn" })),
    ...(input.config.needsOwnTurn === undefined ? {} : { needsOwnTurn: input.config.needsOwnTurn }),
    openSession: Effect.fn("Story.StubAdapter.openSession")(function* (session) {
      const base = { instanceId, driver };
      if (input.config.scriptOpenSession) {
        yield* calls.suspend("openSession", {
          ...base,
          threadId: session.threadId,
          providerSessionId: session.providerSessionId,
          model: session.modelSelection.model,
          cwd: session.runtimePolicy.cwd,
        });
      }
      if (input.config.scriptCloseSession) {
        const exit = input.processes.add(
          // A legacy record names neither; the server had not started tagging them.
          input.config.legacyProcessRecord === true
            ? {}
            : { providerSessionId: session.providerSessionId, threadId: session.threadId },
          { killable: input.config.processSurvivesKill !== true },
        );
        yield* Effect.addFinalizer(() =>
          calls
            .suspend("closeSession", {
              ...base,
              threadId: session.threadId,
              providerSessionId: session.providerSessionId,
            })
            .pipe(
              Effect.tap(() => Effect.sync(exit)),
              Effect.orDie,
            ),
        );
      }
      const now = yield* DateTime.now;
      const events = yield* Queue.unbounded<
        ProviderAdapter.ProviderAdapterEvent,
        ProviderAdapter.ProviderAdapterError | Cause.Done
      >();
      const threadOf = (providerThread: OrchestrationV2ProviderThread) => ({
        ...base,
        threadId: providerThread.appThreadId ?? session.threadId,
        providerThreadId: providerThread.id,
      });
      const newProviderThread = (
        threadId: ThreadId,
        at: DateTime.Utc,
        forkedFrom: OrchestrationV2ProviderThread["forkedFrom"],
      ): OrchestrationV2ProviderThread => ({
        id: providerThreadIdOf(threadId),
        driver,
        providerInstanceId: instanceId,
        providerSessionId: session.providerSessionId,
        appThreadId: threadId,
        ownerNodeId: null,
        nativeThreadRef: {
          driver,
          nativeId: `native:${forkedFrom === null ? "" : "fork:"}${instanceId}:${threadId}`,
          strength: "strong",
        },
        nativeConversationHeadRef: null,
        status: "idle",
        firstRunOrdinal: null,
        lastRunOrdinal: null,
        handoffIds: [],
        forkedFrom,
        createdAt: at,
        updatedAt: at,
      });

      const rememberTurn = (
        turn:
          | ProviderAdapter.ProviderAdapterTurnInput
          | ProviderAdapter.ProviderAdapterResumeTurnInput,
        startedAt: DateTime.Utc,
      ) => {
        const replaced = turns.get(turn.threadId);
        turns.set(turn.threadId, {
          threadId: turn.threadId,
          instanceId,
          driver,
          providerSessionId: session.providerSessionId,
          providerThreadId: turn.providerThread.id,
          providerTurnId: ProviderTurnId.make(`provider-turn:${turn.attemptId}`),
          runId: turn.runId,
          attemptId: turn.attemptId,
          rootNodeId: turn.rootNodeId,
          ordinal: turn.providerTurnOrdinal,
          runOrdinal: turn.runOrdinal,
          startedAt,
          session: events,
          carriedSteerMessageIds:
            "message" in turn ? (turn.message.carriedSteerMessageIds ?? []) : [],
          previous: replaced === undefined ? undefined : { ...replaced, previous: undefined },
        });
      };

      return {
        instanceId,
        driver,
        providerSessionId: session.providerSessionId,
        providerSession: {
          id: session.providerSessionId,
          driver,
          providerInstanceId: instanceId,
          status: "ready",
          cwd: session.runtimePolicy.cwd ?? "/story",
          model: session.modelSelection.model,
          capabilities,
          createdAt: now,
          updatedAt: now,
          lastError: null,
        },
        prefersMessageReferences: input.config.prefersMessageReferences === true,
        supportsRestartSteerReceipts: () => driver === "codex",
        ...(input.config.backgroundTasksEndWithProcess === true
          ? { backgroundTasksEndWithProcess: true as const }
          : {}),
        ...(input.config.hasPendingBackgroundWork === undefined
          ? {}
          : { hasPendingBackgroundWork: input.config.hasPendingBackgroundWork }),
        ...(input.config.prepareCompaction === true
          ? { prepareCompaction: () => Effect.die("unexpected prepareCompaction") }
          : {}),
        ...(input.config.reportsBackgroundWork
          ? {
              hasPendingBackgroundWorkForThread: (providerThread: OrchestrationV2ProviderThread) =>
                Effect.succeed((providerThread.pendingBackgroundTasks ?? []).length > 0),
            }
          : {}),
        events: Stream.fromQueue(events),
        ensureThread: Effect.fn("Story.StubAdapter.ensureThread")(function* ({ threadId }) {
          if (input.config.scriptEnsureThread) {
            yield* calls.suspend("ensureThread", { ...base, threadId });
          }
          return newProviderThread(threadId, now, null);
        }),
        resumeThread: Effect.fn("Story.StubAdapter.resumeThread")(function* ({ providerThread }) {
          if (input.config.scriptResumeThread) {
            yield* calls.suspend("resumeThread", {
              ...threadOf(providerThread),
              nativeThreadId: providerThread.nativeThreadRef?.nativeId ?? undefined,
            });
          }
          return providerThread;
        }),
        ...(input.config.supportsResumeTurn
          ? {
              resumeTurn: Effect.fn("Story.StubAdapter.resumeTurn")(function* (
                turn: ProviderAdapter.ProviderAdapterResumeTurnInput,
              ) {
                const startedAt = yield* DateTime.now;
                yield* calls.suspend("resumeTurn", threadOf(turn.providerThread));
                rememberTurn(turn, startedAt);
              }),
            }
          : {}),
        startTurn: Effect.fn("Story.StubAdapter.startTurn")(function* (turn) {
          const startedAt = yield* DateTime.now;
          yield* calls.suspend("startTurn", {
            ...base,
            threadId: turn.threadId,
            runId: turn.runId,
            messageId: turn.message.messageId,
            text: turn.message.text,
            model: turn.modelSelection.model,
            cwd: turn.runtimePolicy.cwd,
            providerThreadId: turn.providerThread.id,
            raw: turn,
          });
          rememberTurn(turn, startedAt);
        }),
        compactThread: Effect.fn("Story.StubAdapter.compactThread")(function* (turn) {
          const startedAt = yield* DateTime.now;
          yield* calls.suspend("compactThread", {
            ...base,
            threadId: turn.threadId,
            runId: turn.runId,
            text: turn.message.text,
            providerThreadId: turn.providerThread.id,
          });
          rememberTurn(turn, startedAt);
        }),
        steerTurn: (steer) =>
          calls
            .suspend("steerTurn", {
              ...base,
              threadId: steer.threadId,
              providerThreadId: steer.providerThread.id,
              providerTurnId: steer.providerTurnId,
              messageId: steer.message.messageId,
              text: steer.message.text,
              raw: steer,
            })
            .pipe(Effect.asVoid),
        interruptTurn: (interrupt) =>
          calls
            .suspend("interruptTurn", {
              ...threadOf(interrupt.providerThread),
              providerTurnId: interrupt.providerTurnId,
              requestRuntimeRestart: interrupt.requestRuntimeRestart,
              raw: interrupt,
            })
            .pipe(Effect.asVoid),
        respondToRuntimeRequest: (response) =>
          calls
            .suspend("respondToRuntimeRequest", {
              ...base,
              threadId: session.threadId,
              requestId: response.requestId,
              decision: response.decision,
              feedback: response.feedback,
              answers: response.answers,
            })
            .pipe(Effect.asVoid),
        applyModelSelection: ({ providerThread, modelSelection }) =>
          calls
            .suspend("applyModelSelection", {
              ...threadOf(providerThread),
              modelSelection,
              model: modelSelection.model,
            })
            .pipe(Effect.asVoid),
        applyThreadTitle: ({ providerThread, title }) =>
          calls
            .suspend("applyThreadTitle", { ...threadOf(providerThread), title })
            .pipe(Effect.asVoid),
        stopSubagent: ({ providerThread, nativeTaskId }) =>
          calls.suspend("stopSubagent", { ...threadOf(providerThread), nativeTaskId }),
        unloadThread: ({ providerThread, archive }) =>
          calls
            .suspend("unloadThread", { ...threadOf(providerThread), archive })
            .pipe(Effect.asVoid),
        readThreadSnapshot: () => Effect.die("readThreadSnapshot is not stubbed"),
        rollbackThread: (rollback) =>
          calls
            .suspend("rollbackThread", {
              ...threadOf(rollback.providerThread),
              target: rollback.target,
              turnCount: rollback.providerThreadTurns.length,
            })
            .pipe(
              Effect.map(
                (snapshot) =>
                  snapshot ?? {
                    providerThread: rollback.providerThread,
                    messages: [],
                    runtimeRequests: [],
                  },
              ),
            ),
        forkThread: Effect.fn("Story.StubAdapter.forkThread")(function* (fork) {
          const forkedAt = yield* DateTime.now;
          const forked = yield* calls.suspend("forkThread", {
            ...base,
            threadId: fork.targetThreadId,
            sourceProviderThreadId: fork.sourceProviderThread.id,
            sourceTurnOrdinal: fork.sourceProviderTurns?.find(
              (turn) => turn.id === fork.providerTurnId,
            )?.ordinal,
            sourceTurnOrdinals: (fork.sourceProviderTurns ?? []).map((turn) => turn.ordinal),
          });
          return (
            forked ??
            newProviderThread(fork.targetThreadId, forkedAt, {
              providerThreadId: fork.sourceProviderThread.id,
              ...(fork.providerTurnId === undefined ? {} : { providerTurnId: fork.providerTurnId }),
            })
          );
        }),
      };
    }),
  };
};
