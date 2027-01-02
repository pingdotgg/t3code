import type {
  ProviderSessionId,
  ProviderThreadId,
  ProviderTurnId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2DomainEvent } from "@t3tools/contracts/orchestrationV2";
import type * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FiberMap from "effect/FiberMap";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Stream from "effect/Stream";

import { forkParked } from "../serverActivation.ts";
import * as ServerSettings from "../serverSettings.ts";
import {
  invalidatesBackgroundCompaction,
  shouldPrepareBackgroundCompaction,
  type BackgroundCompactionSource,
  type BackgroundCompactionStart,
  type PreparedBackgroundCompaction,
} from "./BackgroundCompaction.ts";
import type { OrchestratorV2Shape } from "./Orchestrator.ts";
import * as ProjectionStore from "./ProjectionStore.ts";
import * as ProviderSessionManager from "./ProviderSessionManager.ts";

type Owner = Pick<
  ProviderAdapter.ProviderAdapterSessionRuntime,
  "discardPreparedCompaction" | "applyPreparedCompaction"
>;
type Skipped = { readonly attempt: RunAttemptId } & (
  | { readonly reason: "failed" }
  | { readonly reason: "pinned-head" }
  | { readonly reason: "no-cut"; readonly inputTokens: number }
);
type Copy = PreparedBackgroundCompaction & { readonly owner: Owner };
type Entry =
  | {
      readonly state: "starting";
      readonly source: BackgroundCompactionStart;
      readonly settled: Deferred.Deferred<void>;
    }
  | {
      readonly state: "preparing";
      readonly source: BackgroundCompactionSource;
      readonly settled: Deferred.Deferred<void>;
    }
  | ({ readonly state: "ready" | "applying" } & Copy);

/**
 * At most one background compaction per provider thread, in memory: a restart loses them and the
 * thread compacts as it did before. Turn start takes a ready one; the watcher fills and drops them.
 * A taken one stays while turn start applies it, so the watcher can still drop it.
 */
export class BackgroundCompactions extends Context.Service<
  BackgroundCompactions,
  {
    readonly ready: (providerThreadId: ProviderThreadId) => Effect.Effect<Copy | undefined>;
    /** Marks it applying; false when another caller took it or the watcher dropped it first. */
    readonly take: (compaction: PreparedBackgroundCompaction) => Effect.Effect<boolean>;
    /** Removes a taken one; false when the watcher dropped it while it was applied. */
    readonly release: (compaction: PreparedBackgroundCompaction) => Effect.Effect<boolean>;
    /** Puts a taken one back for a later turn; false when the watcher dropped it meanwhile. */
    readonly restore: (compaction: PreparedBackgroundCompaction) => Effect.Effect<boolean>;
    /** Registers a prepare before its first read, so every invalidation reaches it. */
    readonly reserve: (start: BackgroundCompactionStart) => Effect.Effect<boolean>;
    /** False when the reserved start was dropped meanwhile. */
    readonly begin: (
      start: BackgroundCompactionStart,
      source: BackgroundCompactionSource,
    ) => Effect.Effect<boolean>;
    /** False when the entry was dropped while it was being prepared. */
    readonly finish: (
      source: BackgroundCompactionSource,
      prepared: ProviderAdapter.ProviderAdapterPreparedCompaction,
      owner: Owner,
    ) => Effect.Effect<boolean>;
    readonly forFollowUp: (
      sessionId: ProviderSessionId,
      id: ProviderThreadId | null,
    ) => Effect.Effect<boolean>;
    readonly has: (providerThreadId: ProviderThreadId) => Effect.Effect<boolean>;
    /** Waits until a copy being prepared is ready or dropped; false at once when none is. */
    readonly settled: (providerThreadId: ProviderThreadId) => Effect.Effect<boolean>;
    readonly dropWhere: (
      predicate: (source: BackgroundCompactionSource | BackgroundCompactionStart) => boolean,
    ) => Effect.Effect<ReadonlyArray<Entry>>;
  }
>()("t3/orchestration-v2/BackgroundCompactionService/BackgroundCompactions") {}

const sourceOf = (entry: Entry): BackgroundCompactionSource | BackgroundCompactionStart =>
  entry.state === "starting" || entry.state === "preparing" ? entry.source : entry;

export const layer = Layer.sync(BackgroundCompactions, () => {
  // Each transition is synchronous. The previous object identifies its attempt.
  const entries = new Map<ProviderThreadId, Entry>();
  const current = (id: ProviderThreadId) => {
    const entry = entries.get(id);
    if (entry?.state === "ready" && entry.prepared.isInstalled?.() === false) {
      entries.delete(id);
      return undefined;
    }
    return entry;
  };
  return BackgroundCompactions.of({
    ready: Effect.fn("BackgroundCompactions.ready")((id) =>
      Effect.sync(() => {
        const entry = current(id);
        return entry?.state === "ready" ? entry : undefined;
      }),
    ),
    take: Effect.fn("BackgroundCompactions.take")((copy) =>
      Effect.sync(() => {
        const entry = entries.get(copy.providerThreadId);
        if (entry?.state !== "ready" || entry !== copy) return false;
        entries.set(copy.providerThreadId, { ...entry, state: "applying" });
        return true;
      }),
    ),
    release: Effect.fn("BackgroundCompactions.release")((copy) =>
      Effect.sync(() => {
        const entry = entries.get(copy.providerThreadId);
        return (
          entry?.state === "applying" &&
          entry.prepared === copy.prepared &&
          entries.delete(copy.providerThreadId)
        );
      }),
    ),
    restore: Effect.fn("BackgroundCompactions.restore")((copy) =>
      Effect.sync(() => {
        const entry = entries.get(copy.providerThreadId);
        if (entry?.state !== "applying" || entry.prepared !== copy.prepared) return false;
        entries.set(copy.providerThreadId, { ...entry, state: "ready" });
        return true;
      }),
    ),
    reserve: Effect.fn("BackgroundCompactions.reserve")((source) =>
      Effect.sync(() => {
        if (current(source.providerThreadId) !== undefined) return false;
        entries.set(source.providerThreadId, {
          state: "starting",
          source,
          settled: Deferred.makeUnsafe<void>(),
        });
        return true;
      }),
    ),
    begin: Effect.fn("BackgroundCompactions.begin")((start, source) =>
      Effect.sync(() => {
        const entry = entries.get(start.providerThreadId);
        if (entry?.state !== "starting" || entry.source !== start) return false;
        entries.set(source.providerThreadId, {
          state: "preparing",
          source,
          settled: entry.settled,
        });
        return true;
      }),
    ),
    finish: Effect.fn("BackgroundCompactions.finish")((source, prepared, owner) =>
      Effect.sync(() => {
        const entry = entries.get(source.providerThreadId);
        if (entry?.state !== "preparing" || entry.source !== source) return false;
        entries.set(source.providerThreadId, { state: "ready", ...source, prepared, owner });
        Deferred.doneUnsafe(entry.settled, Effect.void);
        return true;
      }),
    ),
    forFollowUp: Effect.fn("BackgroundCompactions.forFollowUp")((sessionId, id) =>
      Effect.sync(() => {
        const entry = id === null ? undefined : current(id);
        if (entry?.state === "preparing") return entry.source.providerSessionId === sessionId;
        return entry?.state === "ready" && entry.providerSessionId === sessionId;
      }),
    ),
    has: Effect.fn("BackgroundCompactions.has")((id) =>
      Effect.sync(() => current(id) !== undefined),
    ),
    settled: Effect.fn("BackgroundCompactions.settled")(function* (id) {
      const entry = entries.get(id);
      if (entry?.state !== "starting" && entry?.state !== "preparing") return false;
      yield* Deferred.await(entry.settled);
      return true;
    }),
    dropWhere: Effect.fnUntraced(function* (predicate) {
      return yield* Effect.sync(() => {
        const dropped: Entry[] = [];
        for (const [id, entry] of entries) {
          if (!predicate(sourceOf(entry))) continue;
          entries.delete(id);
          if (entry.state === "starting" || entry.state === "preparing") {
            Deferred.doneUnsafe(entry.settled, Effect.void);
          }
          dropped.push(entry);
        }
        return dropped;
      });
    }),
  });
});

/**
 * Prepares a provider's native compaction on a copy of a session while its turn keeps working,
 * once the session nears the provider's own compaction point. Turn start applies it.
 */
export const make = Effect.gen(function* () {
  const projections = yield* ProjectionStore.ProjectionStoreV2;
  const providerSessions = yield* ProviderSessionManager.ProviderSessionManagerV2;
  const compactions = yield* BackgroundCompactions;
  const settings = yield* ServerSettings.ServerSettingsService;
  const enabled = settings.getSettings.pipe(
    Effect.map((current) => current.backgroundCompactionEnabled),
    Effect.orElseSucceed(() => false),
  );

  const prepare = Effect.fn("BackgroundCompactionService.prepare")(
    function* (input: {
      readonly start: BackgroundCompactionStart;
      readonly threadId: ThreadId;
      readonly runId: RunId | undefined;
      readonly runAttemptId: RunAttemptId;
      readonly providerThreadId: ProviderThreadId;
      readonly usedTokens: number;
      readonly unsupported: Map<ProviderThreadId, ProviderSessionId>;
      readonly skipped: Map<ProviderThreadId, Skipped>;
      readonly inputTokens: number;
    }) {
      // The reservation exists now, so turning the flag off from here on drops it; an earlier
      // turn-off found nothing to drop.
      if (!(yield* enabled)) return;
      const runId =
        input.runId ??
        (yield* projections.getThreadRecords(input.threadId, ["attempts"], {
          attemptIds: [input.runAttemptId],
        })).attempts.find((attempt) => attempt.id === input.runAttemptId)?.runId;
      const run =
        runId === undefined ? undefined : yield* projections.getRun(input.threadId, runId);
      if (
        run?.status !== "running" ||
        run.activeAttemptId !== input.runAttemptId ||
        run.providerThreadId !== input.providerThreadId
      )
        return;
      const { providerThreads } = yield* projections.getThreadRecords(
        input.threadId,
        ["providerThreads"],
        { providerThreadIds: [input.providerThreadId] },
      );
      const providerThread = providerThreads.find(
        (candidate) => candidate.id === input.providerThreadId,
      );
      const sourceNativeThreadId = providerThread?.nativeThreadRef?.nativeId;
      if (
        providerThread === undefined ||
        providerThread.providerSessionId === null ||
        sourceNativeThreadId == null
      )
        return;
      const session = yield* providerSessions.get(providerThread.providerSessionId);
      const prepareCompaction = Option.isSome(session)
        ? session.value.prepareCompaction
        : undefined;
      if (Option.isNone(session) || prepareCompaction === undefined) {
        input.unsupported.set(input.providerThreadId, providerThread.providerSessionId);
        return;
      }
      const source: BackgroundCompactionSource = {
        appThreadId: input.threadId,
        providerThreadId: providerThread.id,
        providerSessionId: providerThread.providerSessionId,
        providerInstanceId: run.providerInstanceId,
        sourceNativeThreadId,
        modelSelection: run.modelSelection,
        requiresUnpinnedHead: session.value.compactionRequiresUnpinnedHead === true,
        usedTokensAtCut: input.usedTokens,
      };
      if (source.requiresUnpinnedHead && providerThread.nativeConversationHeadRef !== null) {
        if ((yield* compactions.dropWhere((candidate) => candidate === input.start)).length > 0) {
          input.skipped.set(providerThread.id, {
            attempt: input.runAttemptId,
            reason: "pinned-head",
          });
        }
        return;
      }
      if (!(yield* compactions.begin(input.start, source))) return;
      yield* Effect.logInfo("background compaction started", {
        threadId: input.threadId,
        providerThreadId: providerThread.id,
      });
      const owner = session.value;
      yield* Effect.uninterruptibleMask((restore) =>
        Effect.gen(function* () {
          // Close the adapter scope before publishing the copy. An interrupted prepare still owns it.
          const result = yield* Effect.exit(
            Effect.scoped(
              restore(prepareCompaction({ providerThread, modelSelection: run.modelSelection })),
            ),
          );
          if (Exit.isFailure(result) || result.value === null) {
            const dropped = yield* compactions.dropWhere((candidate) => candidate === source);
            if (dropped.length === 0) return;
            if (Exit.isSuccess(result)) {
              input.skipped.set(providerThread.id, {
                attempt: input.runAttemptId,
                reason: "no-cut",
                inputTokens: input.inputTokens,
              });
            } else if (!Cause.hasInterruptsOnly(result.cause)) {
              input.skipped.set(providerThread.id, {
                attempt: input.runAttemptId,
                reason: "failed",
              });
              yield* Effect.logWarning("background compaction failed", {
                threadId: input.threadId,
                cause: Cause.pretty(result.cause),
              });
            }
            return;
          }
          if (yield* compactions.finish(source, result.value, owner)) {
            yield* Effect.logInfo("background compaction ready", {
              threadId: input.threadId,
              providerThreadId: providerThread.id,
            });
          } else {
            yield* owner.discardPreparedCompaction?.(result.value) ?? Effect.void;
          }
        }),
      );
    },
    (effect, input) =>
      effect.pipe(
        Effect.catchCauseIf(
          (cause) => !Cause.hasInterruptsOnly(cause),
          (cause) => Effect.logWarning("background compaction skipped", { cause }),
        ),
        // A prepare that stopped before it began leaves no start behind.
        Effect.ensuring(compactions.dropWhere((candidate) => candidate === input.start)),
      ),
  );

  const start = Effect.fn("BackgroundCompactionService.start")(function* (
    events: OrchestratorV2Shape["streamDomainEvents"],
  ) {
    const scope = yield* Effect.scope;
    // Registered before the workers so they stop first. Turn start owns any copy already taken.
    yield* Effect.addFinalizer(() =>
      Effect.flatMap(
        compactions.dropWhere(() => true),
        (entries) =>
          Effect.forEach(
            entries,
            (entry) =>
              entry.state === "ready"
                ? (entry.owner.discardPreparedCompaction?.(entry.prepared) ?? Effect.void)
                : Effect.void,
            { concurrency: "unbounded", discard: true },
          ),
      ),
    );
    const preparing = yield* FiberMap.make<ProviderThreadId>();
    // Provider threads whose session cannot prepare one, by that session: a change to that
    // session or a rebind to another may add the ability.
    const unsupported = new Map<ProviderThreadId, ProviderSessionId>();
    // Retry a missing cut when the input changes, never on each streaming output delta.
    const skipped = new Map<ProviderThreadId, Skipped>();
    // Native compaction invalidates the copy. Late usage from that turn can still
    // exceed the trigger, but preparing again would pay for a second summary.
    const compacted = new Set<ProviderTurnId>();
    // Where to ask for the compaction point when token usage leaves it out.
    const sessions = new Map<
      ProviderThreadId,
      { readonly providerSessionId: ProviderSessionId; readonly nativeThreadId: string }
    >();
    const sessionThreshold = Effect.fnUntraced(function* (
      threadId: ThreadId,
      providerThreadId: ProviderThreadId,
    ) {
      let target = sessions.get(providerThreadId);
      if (target === undefined) {
        const { providerThreads } = yield* projections.getThreadRecords(
          threadId,
          ["providerThreads"],
          { providerThreadIds: [providerThreadId] },
        );
        const providerThread = providerThreads.find(
          (candidate) => candidate.id === providerThreadId,
        );
        const nativeThreadId = providerThread?.nativeThreadRef?.nativeId;
        if (providerThread?.providerSessionId == null || nativeThreadId == null) return undefined;
        target = { providerSessionId: providerThread.providerSessionId, nativeThreadId };
        sessions.set(providerThreadId, target);
      }
      const session = yield* providerSessions.get(target.providerSessionId);
      if (Option.isNone(session) || session.value.prepareCompaction === undefined) {
        unsupported.set(providerThreadId, target.providerSessionId);
        return undefined;
      }
      return yield* session.value.compactionThreshold?.(target.nativeThreadId) ?? Effect.undefined;
    });
    const drop = Effect.fnUntraced(function* (
      predicate: (source: BackgroundCompactionSource | BackgroundCompactionStart) => boolean,
      reason: string,
      event?: OrchestrationV2DomainEvent,
    ) {
      for (const entry of yield* compactions.dropWhere(predicate)) {
        const { appThreadId, providerThreadId } = sourceOf(entry);
        const fiber = yield* FiberMap.get(preparing, providerThreadId);
        if (Option.isSome(fiber)) yield* Effect.forkIn(Fiber.interrupt(fiber.value), scope);
        // Forked: a busy harness can take seconds, and every thread's events wait on this loop.
        if (entry.state === "ready" && entry.owner.discardPreparedCompaction !== undefined) {
          // Pi consumes its own copy on this event. Clearing it now would race the extension.
          const consumed =
            event?.type === "turn-item.updated" &&
            event.payload.type === "compaction" &&
            entry.owner.applyPreparedCompaction === undefined;
          if (!consumed) {
            // Shutdown can detach the session before the watcher closes. Finish its cleanup.
            yield* Effect.forkIn(entry.owner.discardPreparedCompaction(entry.prepared), scope, {
              uninterruptible: true,
            });
          }
        }
        yield* Effect.logInfo("background compaction dropped", {
          threadId: appThreadId,
          providerThreadId,
          reason,
        });
      }
    });
    const onEvent = Effect.fnUntraced(function* (event: OrchestrationV2DomainEvent) {
      // Streamed message deltas arrive here; only a compaction item can invalidate an entry.
      if (event.type === "turn-item.updated" && event.payload.type !== "compaction") return;
      yield* drop((source) => invalidatesBackgroundCompaction(source, event), event.type, event);
      if (
        event.type === "provider-session.attached" ||
        event.type === "provider-session.updated" ||
        event.type === "provider-session.detached"
      ) {
        const sessionId =
          event.type === "provider-session.detached"
            ? event.payload.providerSessionId
            : event.payload.id;
        for (const [id, candidate] of unsupported) {
          if (candidate === sessionId) unsupported.delete(id);
        }
        for (const [id, target] of sessions) {
          if (target.providerSessionId === sessionId) sessions.delete(id);
        }
        return;
      }
      if (event.type === "turn-item.updated" && event.payload.type === "compaction") {
        const { providerTurnId, status } = event.payload;
        if (providerTurnId !== null && (status === "running" || status === "completed")) {
          compacted.add(providerTurnId);
        }
        return;
      }
      if (event.type === "provider-thread.updated") {
        sessions.delete(event.payload.id);
        if (unsupported.get(event.payload.id) !== event.payload.providerSessionId) {
          unsupported.delete(event.payload.id);
        }
        if (
          event.payload.nativeConversationHeadRef === null &&
          skipped.get(event.payload.id)?.reason === "pinned-head"
        ) {
          skipped.delete(event.payload.id);
        }
        return;
      }
      if (event.type !== "provider-turn.updated") return;
      if (event.payload.status !== "running") {
        compacted.delete(event.payload.id);
        return;
      }
      if (
        event.payload.runAttemptId === null ||
        compacted.has(event.payload.id) ||
        event.payload.tokenUsage === undefined ||
        unsupported.has(event.payload.providerThreadId) ||
        (yield* compactions.has(event.payload.providerThreadId)) ||
        !(yield* enabled)
      )
        return;
      const usage = event.payload.tokenUsage;
      // Some providers only send totals. Exclude known output deltas from the retry key.
      const inputTokens = usage.inputTokens ?? usage.usedTokens - (usage.outputTokens ?? 0);
      const last = skipped.get(event.payload.providerThreadId);
      if (
        last?.attempt === event.payload.runAttemptId &&
        (last.reason === "failed" ||
          last.reason === "pinned-head" ||
          last.inputTokens === inputTokens)
      )
        return;
      if (
        !shouldPrepareBackgroundCompaction(
          usage,
          usage.autoCompactThreshold === undefined
            ? yield* sessionThreshold(event.threadId, event.payload.providerThreadId).pipe(
                Effect.orElseSucceed(() => undefined),
              )
            : undefined,
        )
      )
        return;
      const start = {
        appThreadId: event.threadId,
        providerThreadId: event.payload.providerThreadId,
      };
      // A prepare still unwinding owns that thread until it ends; a reservation now would have
      // no fiber to remove it, since the run below skips while one is registered.
      if (yield* FiberMap.has(preparing, event.payload.providerThreadId)) return;
      if (!(yield* compactions.reserve(start))) return;
      skipped.delete(start.providerThreadId);
      yield* FiberMap.run(
        preparing,
        event.payload.providerThreadId,
        prepare({
          start,
          threadId: event.threadId,
          runId: event.runId,
          runAttemptId: event.payload.runAttemptId,
          providerThreadId: event.payload.providerThreadId,
          usedTokens: usage.usedTokens,
          unsupported,
          skipped,
          inputTokens,
        }),
        { onlyIfMissing: true },
      );
    });
    yield* forkParked(Stream.runForEach(events, onEvent));
    yield* forkParked(
      settings.streamChanges.pipe(
        Stream.map((current) => current.backgroundCompactionEnabled),
        Stream.changes,
        Stream.filter((on) => !on),
        Stream.runForEach(() => drop(() => true, "turned off")),
      ),
    );
  });

  return { start };
});
