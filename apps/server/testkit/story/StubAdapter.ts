import {
  type MessageId,
  type NodeId,
  type ProviderSessionId,
  type RunId,
  type ThreadId,
  ProviderThreadId,
  ProviderTurnId,
} from "@t3tools/contracts/baseSchemas";
import type {
  OrchestrationV2ProviderCapabilities,
  OrchestrationV2ProviderThread,
} from "@t3tools/contracts/orchestrationV2";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Stream from "effect/Stream";

import { CodexProviderCapabilities } from "../../src/orchestration-v2/Adapters/CodexAdapterSupport.ts";
import type { Calls } from "./Calls.ts";
import { makeProviderSession, makeProviderThread } from "../PersistenceFixtures.ts";

export interface StoryProviderConfig {
  readonly enabled?: boolean;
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
  readonly scriptNativeTurnKept?: boolean;
  readonly supportsResumeTurn?: boolean;
  readonly reportsSteerAcceptance?: boolean;
  readonly reportsLaunchNoticeReads?: boolean;
  readonly prefersMessageReferences?: boolean;
  readonly backgroundTasksEndWithProcess?: true;
  readonly rollbackKeepsBackgroundWork?: true;
  /** Commands the provider has when a turn starts, read as OpenCode reads its live list. */
  readonly commands?: ReadonlyArray<string>;
  readonly hasPendingBackgroundWork?: Effect.Effect<boolean>;
  readonly hasRunningDetachedCommand?: Effect.Effect<boolean>;
  readonly owesBackgroundWake?: ProviderAdapter.ProviderAdapterSessionRuntime["owesBackgroundWake"];
  readonly backgroundTaskProbeAfterStop?: ProviderAdapter.ProviderAdapterSessionRuntime["backgroundTaskProbeAfterStop"];
  readonly processExit?: Effect.Effect<void>;
  readonly idleTimeoutMs?: number;
  readonly continuationKey?: string;
  readonly planSelectionTransition?: ProviderAdapter.ProviderAdapter["Service"]["planSelectionTransition"];
  readonly needsOwnTurn?: ProviderAdapter.ProviderAdapter["Service"]["needsOwnTurn"];
  /** Sessions offer background compaction; the stub never expects it to be called. */
  readonly prepareCompaction?: true;
  /** Accepts native history injection, as Codex does. */
  readonly injectsHistory?: boolean;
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
  readonly contextDeferred?: true;
}

const capabilitiesOf = (config: StoryProviderConfig): OrchestrationV2ProviderCapabilities => ({
  ...CodexProviderCapabilities,
  ...config.capabilities,
  sessions: { ...CodexProviderCapabilities.sessions, ...config.capabilities?.sessions },
  threads: { ...CodexProviderCapabilities.threads, ...config.capabilities?.threads },
  turns: { ...CodexProviderCapabilities.turns, ...config.capabilities?.turns },
});

/** A provider whose every operation parks as a pending call until the story answers it. */
export const make = (input: {
  readonly key: string;
  readonly config: StoryProviderConfig;
  readonly calls: Calls;
  readonly turns: Map<ThreadId, StubTurn>;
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
      let freshThreads = 0;
      const newProviderThread = (
        threadId: ThreadId,
        at: DateTime.Utc,
        forkedFrom: OrchestrationV2ProviderThread["forkedFrom"],
      ): OrchestrationV2ProviderThread =>
        makeProviderThread(threadId, providerThreadIdOf(threadId), at, {
          driver,
          providerInstanceId: instanceId,
          providerSessionId: session.providerSessionId,
          nativeThreadRef: {
            driver,
            nativeId: `native:${forkedFrom === null ? "" : "fork:"}${instanceId}:${threadId}`,
            strength: "strong",
          },
          firstRunOrdinal: null,
          lastRunOrdinal: null,
          forkedFrom,
        });

      const rememberTurn = (
        turn:
          | ProviderAdapter.ProviderAdapterTurnInput
          | ProviderAdapter.ProviderAdapterResumeTurnInput,
        startedAt: DateTime.Utc,
        contextDeferred = false,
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
          ...(contextDeferred ? { contextDeferred: true } : {}),
          previous: replaced === undefined ? undefined : { ...replaced, previous: undefined },
        });
      };

      return {
        instanceId,
        driver,
        providerSessionId: session.providerSessionId,
        providerSession: makeProviderSession(session.providerSessionId, now, {
          driver,
          providerInstanceId: instanceId,
          cwd: session.runtimePolicy.cwd ?? "/story",
          model: session.modelSelection.model,
          capabilities,
        }),
        prefersMessageReferences: input.config.prefersMessageReferences === true,
        supportsRestartSteerReceipts: () => driver === "codex",
        reportsSteerAcceptance: input.config.reportsSteerAcceptance === true,
        reportsLaunchNoticeReads: input.config.reportsLaunchNoticeReads === true,
        ...(input.config.backgroundTasksEndWithProcess === true
          ? { backgroundTasksEndWithProcess: true as const }
          : {}),
        ...(input.config.hasPendingBackgroundWork === undefined
          ? {}
          : { hasPendingBackgroundWork: input.config.hasPendingBackgroundWork }),
        ...(input.config.hasRunningDetachedCommand === undefined
          ? {}
          : { hasRunningDetachedCommand: input.config.hasRunningDetachedCommand }),
        ...(input.config.owesBackgroundWake === undefined
          ? {}
          : { owesBackgroundWake: input.config.owesBackgroundWake }),
        ...(input.config.processExit === undefined
          ? {}
          : { processExit: input.config.processExit }),
        ...(input.config.backgroundTaskProbeAfterStop === undefined
          ? {}
          : { backgroundTaskProbeAfterStop: input.config.backgroundTaskProbeAfterStop }),
        ...(input.config.idleTimeoutMs === undefined
          ? {}
          : { idleTimeoutMs: input.config.idleTimeoutMs }),
        ...(input.config.prepareCompaction === true
          ? { prepareCompaction: () => Effect.die("unexpected prepareCompaction") }
          : {}),
        ...(input.config.injectsHistory === true
          ? { injectHistory: () => Effect.succeed(true) }
          : {}),
        events: Stream.fromQueue(events),
        ensureThread: Effect.fn("Story.StubAdapter.ensureThread")(function* ({
          threadId,
          forceNewNativeThread,
        }) {
          if (input.config.scriptEnsureThread) {
            yield* calls.suspend("ensureThread", { ...base, threadId });
          }
          const thread = newProviderThread(threadId, now, null);
          return forceNewNativeThread === true && thread.nativeThreadRef !== null
            ? {
                ...thread,
                nativeThreadRef: {
                  ...thread.nativeThreadRef,
                  nativeId: `${thread.nativeThreadRef.nativeId}:fresh-${++freshThreads}`,
                },
              }
            : thread;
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
        ...(input.config.scriptNativeTurnKept
          ? {
              nativeTurnKept: ({ providerThread, nativeTurnId }) =>
                calls
                  .suspend("nativeTurnKept", { ...threadOf(providerThread), nativeTurnId })
                  .pipe(Effect.map((kept) => kept ?? true)),
            }
          : {}),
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
          const name = /^\/(\S+)/u.exec(turn.bareCommand?.text ?? "")?.[1];
          const command =
            name !== undefined && input.config.commands?.includes(name)
              ? turn.bareCommand
              : undefined;
          yield* calls.suspend("startTurn", {
            ...base,
            threadId: turn.threadId,
            runId: turn.runId,
            messageId: turn.message.messageId,
            text: command?.text ?? turn.message.text,
            attachments:
              command === undefined
                ? turn.message.attachments.map((attachment) => attachment.name)
                : [],
            model: turn.modelSelection.model,
            cwd: turn.runtimePolicy.cwd,
            providerThreadId: turn.providerThread.id,
            pendingBackgroundTaskIds: (turn.providerThread.pendingBackgroundTasks ?? []).map(
              (task) => task.taskId,
            ),
            raw: turn,
          });
          yield* command?.onSend ?? turn.onPromptOffer ?? Effect.void;
          rememberTurn(turn, startedAt, command !== undefined);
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
              requeuedIfUnread: steer.requeuedIfUnread === true,
              delegatedCompletion: steer.message.delegatedCompletion !== undefined,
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
                    providerThread: {
                      ...rollback.providerThread,
                      ...(input.config.rollbackKeepsBackgroundWork === true
                        ? { rollbackKeptBackgroundWork: true as const }
                        : {}),
                    },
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
