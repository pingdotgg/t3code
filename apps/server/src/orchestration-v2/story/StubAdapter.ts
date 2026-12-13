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

import { CodexProviderCapabilitiesV2 } from "../Adapters/CodexAdapterV2.ts";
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
  readonly scriptResumeThread?: boolean;
  readonly supportsResumeTurn?: boolean;
  readonly continuationKey?: string;
  readonly planSelectionTransition?: ProviderAdapter.ProviderAdapterV2["Service"]["planSelectionTransition"];
  readonly needsOwnTurn?: ProviderAdapter.ProviderAdapterV2["Service"]["needsOwnTurn"];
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
  readonly attemptId: ProviderAdapter.ProviderAdapterV2TurnInput["attemptId"];
  readonly rootNodeId: NodeId;
  readonly ordinal: number;
  readonly runOrdinal: number;
  readonly startedAt: DateTime.Utc;
  /** Ending or failing it ends the session's event stream, as a provider process exit does. */
  readonly session: Queue.Queue<
    ProviderAdapter.ProviderAdapterV2Event,
    ProviderAdapter.ProviderAdapterV2Error | Cause.Done
  >;
  /** The turn this one replaced on the thread, so a story can replay its late events. */
  readonly previous: StubTurn | undefined;
  readonly carriedSteerMessageIds: ReadonlyArray<MessageId>;
}

const capabilitiesOf = (config: StoryProviderConfig): OrchestrationV2ProviderCapabilities => ({
  ...CodexProviderCapabilitiesV2,
  ...config.capabilities,
  sessions: { ...CodexProviderCapabilitiesV2.sessions, ...config.capabilities?.sessions },
  threads: { ...CodexProviderCapabilitiesV2.threads, ...config.capabilities?.threads },
  turns: { ...CodexProviderCapabilitiesV2.turns, ...config.capabilities?.turns },
});

/** A provider whose every operation parks as a pending call until the story answers it. */
export const make = (input: {
  readonly key: string;
  readonly config: StoryProviderConfig;
  readonly calls: Calls;
  readonly turns: Map<ThreadId, StubTurn>;
}): ProviderAdapter.ProviderAdapterV2["Service"] => {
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
        ProviderAdapter.ProviderAdapterV2Event,
        ProviderAdapter.ProviderAdapterV2Error | Cause.Done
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
          | ProviderAdapter.ProviderAdapterV2TurnInput
          | ProviderAdapter.ProviderAdapterV2ResumeTurnInput,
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
        supportsRestartSteerReceipts: () => driver === "codex",
        events: Stream.fromQueue(events),
        ensureThread: ({ threadId }) => Effect.succeed(newProviderThread(threadId, now, null)),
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
                turn: ProviderAdapter.ProviderAdapterV2ResumeTurnInput,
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
        stopCommand: ({ providerThread, nativeItemId }) =>
          calls
            .suspend("stopCommand", { ...threadOf(providerThread), nativeItemId })
            .pipe(Effect.map((outcome) => outcome ?? "stopped")),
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
