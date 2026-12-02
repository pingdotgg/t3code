// The downtime-recovery ledger: missed and interrupted runs land here collapsed
// to the last occurrence. Nothing replays itself; the entry flips to resumed
// before the run starts so a crash or second click can never fire it twice.
import {
  BotError,
  computeLastMissedOccurrence,
  DowntimeRecoveryError,
  type DowntimeRecoveryCancelInput,
  type DowntimeRecoveryCancelResult,
  type DowntimeRecoveryListInput,
  type DowntimeRecoveryListResult,
  type DowntimeRecoveryResumeInput,
  type DowntimeRecoveryResumeResult,
  makeOccurrenceKey,
  RecoveryLedgerEntry,
  type RecoveryMissedReason,
} from "@t3tools/contracts";
import type { ScheduledTask } from "@t3tools/contracts";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";

import * as ServerConfig from "../config.ts";
import { ScheduledTaskService } from "../scheduledTasks/ScheduledTaskService.ts";
import * as ServerSettings from "../serverSettings.ts";
import * as CollectionStore from "./collectionStore.ts";

const MAX_ENTRIES = 200;

const decodeEntry = Schema.decodeUnknownEffect(RecoveryLedgerEntry);

/** A missed run the user may still catch up, or one already interrupted mid-run. */
export interface DowntimeRecoveryServiceShape {
  readonly list: (
    input: DowntimeRecoveryListInput,
  ) => Effect.Effect<DowntimeRecoveryListResult, DowntimeRecoveryError>;
  readonly subscribeList: (
    input: DowntimeRecoveryListInput,
  ) => Stream.Stream<DowntimeRecoveryListResult, DowntimeRecoveryError>;
  readonly recordMissedOccurrence: (input: {
    readonly task: ScheduledTask;
    readonly dueAtMs: number;
    readonly nowMs: number;
    readonly reason?: RecoveryMissedReason;
  }) => Effect.Effect<void, BotError>;
  readonly recordInterruptedOnRestart: (input: {
    readonly task: ScheduledTask;
    readonly startedAtIso: string;
    readonly nowMs: number;
  }) => Effect.Effect<void, BotError>;
  // The requirement lands on the caller (the ws handler has the full server context),
  // which keeps the layer graph acyclic: the recovery hook feeds this service, and
  // only a deliberate resume reaches back into the scheduled-task service.
  readonly resume: (
    input: DowntimeRecoveryResumeInput,
  ) => Effect.Effect<DowntimeRecoveryResumeResult, DowntimeRecoveryError, ScheduledTaskService>;
  readonly cancel: (
    input: DowntimeRecoveryCancelInput,
  ) => Effect.Effect<DowntimeRecoveryCancelResult, DowntimeRecoveryError>;
}

export class DowntimeRecoveryService extends Context.Service<
  DowntimeRecoveryService,
  DowntimeRecoveryServiceShape
>()("simplycode/bots/DowntimeRecoveryService") {}

const nowIso = () => DateTime.formatIso(DateTime.nowUnsafe());

const serviceError = (message: string, entryId?: string, cause?: unknown) =>
  new DowntimeRecoveryError({
    message,
    ...(entryId === undefined ? {} : { entryId }),
    ...(cause === undefined ? {} : { cause }),
  });

export const layer = Layer.effect(
  DowntimeRecoveryService,
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const settings = yield* ServerSettings.ServerSettingsService;
    const path = yield* Path.Path;
    const store = yield* CollectionStore.makeCollectionStore({
      directory: path.join(config.baseDir, "recovery-ledger"),
      kind: "recovery entry",
      decode: decodeEntry,
      decodeId: (value) => (value.trim().length > 0 ? value : undefined),
    });

    const enabled = Effect.map(
      settings.getSettings,
      (current) => current.botDowntimeRecoveryEnabled,
    ).pipe(Effect.orElseSucceed(() => false));

    const prune = Effect.fn("DowntimeRecoveryService.prune")(function* () {
      const items = yield* store.items();
      if (items.length <= MAX_ENTRIES) return;
      const oldestFirst = [...items].sort((a, b) =>
        a.detectedAt < b.detectedAt ? -1 : a.detectedAt > b.detectedAt ? 1 : 0,
      );
      for (const entry of oldestFirst.slice(0, items.length - MAX_ENTRIES)) {
        yield* store.remove(entry.id).pipe(Effect.ignore);
      }
    });

    const persistNew = Effect.fn("DowntimeRecoveryService.persistNew")(function* (
      fields: Omit<RecoveryLedgerEntry, "id" | "detectedAt" | "resolvedAt">,
    ) {
      const items = yield* store.items();
      const existing = items.find((entry) => entry.occurrenceKey === fields.occurrenceKey);
      if (existing !== undefined) return existing;
      const id = yield* store.allocateId("recovery");
      const entry: RecoveryLedgerEntry = {
        ...fields,
        id,
        detectedAt: nowIso(),
        resolvedAt: null,
      };
      yield* store.write(entry);
      yield* prune();
      return entry;
    });

    const visibleEntries = Effect.fn("DowntimeRecoveryService.visibleEntries")(function* (
      input: DowntimeRecoveryListInput,
    ) {
      const items = yield* store.items();
      const includeResolved = input.includeResolved === true;
      return {
        entries: items
          .filter((entry) => includeResolved || entry.status === "pending")
          .toSorted((a, b) =>
            a.detectedAt < b.detectedAt ? 1 : a.detectedAt > b.detectedAt ? -1 : 0,
          ),
      };
    });

    return DowntimeRecoveryService.of({
      list: Effect.fn("DowntimeRecoveryService.list")((input) =>
        visibleEntries(input).pipe(
          Effect.mapError((cause) =>
            serviceError("Could not list downtime recovery entries.", undefined, cause),
          ),
        ),
      ),

      subscribeList: (input) =>
        store.changes.pipe(
          Stream.mapEffect(() => visibleEntries(input)),
          Stream.mapError((cause) =>
            serviceError("Could not stream downtime recovery entries.", undefined, cause),
          ),
        ),

      recordMissedOccurrence: Effect.fn("DowntimeRecoveryService.recordMissedOccurrence")(
        function* ({ task, dueAtMs, nowMs, reason }) {
          if (!(yield* enabled)) return;
          const computed = computeLastMissedOccurrence({
            schedule: task.schedule,
            firstMissedAtMs: dueAtMs,
            nowMs,
          });
          if (computed === null) return;
          const lastMissedIso = DateTime.formatIso(DateTime.makeUnsafe(computed.lastMissedAtMs));
          const base = {
            occurrenceKey: makeOccurrenceKey(task.id, lastMissedIso),
            taskId: task.id,
            taskTitle: task.title,
            projectId: task.projectId,
            scheduledFor: lastMissedIso,
            missedCount: computed.missedCount,
          } as const;
          if (!computed.withinWindow) {
            yield* persistNew({
              ...base,
              reason: "outside_window",
              reasonDetail:
                "The last missed occurrence is outside the 12 hour catch-up window, so it is never resumed.",
              status: "skipped",
              safeToAutoCatchUp: false,
            });
            return;
          }
          yield* persistNew({
            ...base,
            reason: reason ?? "server_offline",
            reasonDetail:
              computed.missedCount > 1
                ? `The server missed ${computed.missedCount} occurrences; only the last one is offered for catch-up, never the whole backlog.`
                : "The server was not running when this occurrence came due.",
            status: "pending",
            safeToAutoCatchUp: true,
          });
        },
      ),

      recordInterruptedOnRestart: Effect.fn("DowntimeRecoveryService.recordInterruptedOnRestart")(
        function* ({ task, startedAtIso, nowMs: _nowMs }) {
          if (!(yield* enabled)) return;
          yield* persistNew({
            occurrenceKey: makeOccurrenceKey(task.id, startedAtIso),
            taskId: task.id,
            taskTitle: task.title,
            projectId: task.projectId,
            scheduledFor: startedAtIso,
            missedCount: 1,
            reason: "server_restarted",
            reasonDetail:
              "The server restarted while this run was in progress. External actions may have started already; resume only if safe to repeat.",
            status: "pending",
            safeToAutoCatchUp: false,
          });
        },
      ),

      resume: Effect.fn("DowntimeRecoveryService.resume")(function* (input) {
        if (!(yield* enabled)) {
          return yield* serviceError(
            "Downtime recovery is disabled in Settings -> Labs.",
            input.entryId,
          );
        }
        const entry = yield* store.find(input.entryId);
        if (entry === undefined) {
          return yield* serviceError("The recovery entry was not found.", input.entryId);
        }
        if (entry.status !== "pending") {
          return yield* serviceError(
            `This occurrence is already ${entry.status}; it never runs twice.`,
            input.entryId,
          );
        }
        // The flip to resumed lands first: a crash or a double click after this point
        // finds a non-pending entry and refuses, so the occurrence fires exactly once.
        const resumed: RecoveryLedgerEntry = {
          ...entry,
          status: "resumed",
          resolvedAt: nowIso(),
        };
        yield* store
          .write(resumed)
          .pipe(
            Effect.mapError((cause) =>
              serviceError(
                "Could not persist the recovery entry before resuming.",
                input.entryId,
                cause,
              ),
            ),
          );
        const tasks = yield* ScheduledTaskService;
        const ran = yield* tasks.runNow({ id: entry.taskId }).pipe(
          Effect.map((result) => ({ threadId: result.threadId })),
          Effect.mapError((cause) =>
            serviceError("The recovery run could not start.", input.entryId, cause),
          ),
        );
        const final: RecoveryLedgerEntry =
          ran.threadId === null ? resumed : { ...resumed, threadId: ran.threadId };
        if (ran.threadId !== null) {
          yield* store.write(final).pipe(Effect.ignore);
        }
        return { entry: final, threadId: ran.threadId };
      }),

      cancel: Effect.fn("DowntimeRecoveryService.cancel")(function* (input) {
        const entry = yield* store.find(input.entryId);
        if (entry === undefined) {
          return yield* serviceError("The recovery entry was not found.", input.entryId);
        }
        if (entry.status !== "pending") {
          return yield* serviceError(`This occurrence is already ${entry.status}.`, input.entryId);
        }
        const cancelled: RecoveryLedgerEntry = {
          ...entry,
          status: "cancelled",
          resolvedAt: nowIso(),
          ...(input.reason !== undefined && input.reason.trim().length > 0
            ? { reasonDetail: input.reason.trim() }
            : {}),
        };
        yield* store
          .write(cancelled)
          .pipe(
            Effect.mapError((cause) =>
              serviceError("Could not persist the recovery entry.", input.entryId, cause),
            ),
          );
        return { entry: cancelled };
      }),
    });
  }),
);
