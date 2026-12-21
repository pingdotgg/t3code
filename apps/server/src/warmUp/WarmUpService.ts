import {
  DEFAULT_MODEL_BY_PROVIDER,
  DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER,
  isProviderTextGenerationCapable,
  WARM_UP_DEFAULT_PROMPT,
  WARM_UP_INTERVAL_MS,
  WarmUpEntryId,
  WarmUpEntryStatus,
  WarmUpError,
  type ProviderDriverKind,
  type ServerProvider,
  type WarmUpDeleteEntryInput,
  type WarmUpEntry,
  type WarmUpRunNowInput,
  type WarmUpRunNowResult,
  type WarmUpSetAllSelectedInput,
  type WarmUpSetPromptInput,
  type WarmUpSnapshot,
  type WarmUpUpsertEntryInput,
} from "@t3tools/contracts";
import * as Cause from "effect/Cause";
import * as Context from "effect/Context";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as PubSub from "effect/PubSub";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ProviderInstanceRegistry from "../provider/ProviderInstanceRegistry.ts";
import * as Scheduler from "../scheduling/Scheduler.ts";

const WARM_UP_RESPONSE_TIMEOUT = "90 seconds" as const;
const WARM_UP_CONCURRENCY = 3;
const WARM_UP_MAX_ERROR_CHARS = 500;
const RETRY_BACKOFF_SCHEDULE_MS = [
  5 * 60 * 1000,
  15 * 60 * 1000,
  30 * 60 * 1000,
  60 * 60 * 1000,
] as const;

export function warmUpRetryBackoffMs(consecutiveFailures: number): number {
  const index = Math.max(
    0,
    Math.min(consecutiveFailures - 1, RETRY_BACKOFF_SCHEDULE_MS.length - 1),
  );
  return RETRY_BACKOFF_SCHEDULE_MS[index] ?? RETRY_BACKOFF_SCHEDULE_MS[0];
}

export function resolveDefaultWarmUpModel(
  driver: ProviderDriverKind,
  models: ReadonlyArray<{ readonly slug: string; readonly isDefault?: boolean | undefined }>,
  fallbackModel?: string | undefined,
): string | undefined {
  const preferred = DEFAULT_TEXT_GENERATION_MODEL_BY_PROVIDER[driver];
  if (preferred !== undefined && models.some((model) => model.slug === preferred)) {
    return preferred;
  }
  const advertisedDefault = models.find((model) => model.isDefault)?.slug;
  if (advertisedDefault !== undefined) return advertisedDefault;
  const firstModel = models[0]?.slug;
  if (firstModel !== undefined) return firstModel;
  return fallbackModel ?? DEFAULT_MODEL_BY_PROVIDER[driver];
}

function resolveEligibility(
  snapshot: ServerProvider | undefined,
  model: string,
): {
  readonly unsupportedReason?: string;
  readonly disabled?: boolean;
  readonly missing?: boolean;
} {
  if (snapshot === undefined) {
    return { missing: true, unsupportedReason: "Provider account is no longer configured." };
  }
  if (snapshot.enabled === false) {
    return { disabled: true, unsupportedReason: "Provider account is disabled." };
  }
  if (snapshot.driver === "fx" || snapshot.driver === "kiro") {
    return {
      unsupportedReason: "This provider does not support one-shot warm-up requests.",
    };
  }
  if (snapshot.driver === "antigravity" && snapshot.supportsTextGeneration === false) {
    if (snapshot.auth.status === "unauthenticated") {
      return { unsupportedReason: "Sign in to this Antigravity account before warming it up." };
    }
    if (!snapshot.installed) {
      return {
        unsupportedReason:
          snapshot.status === "error"
            ? (snapshot.message ?? "Antigravity runtime is not installed.")
            : "Checking Antigravity availability.",
      };
    }
    return {
      unsupportedReason: "Antigravity one-shot text generation is unavailable for this account.",
    };
  }
  if (!isProviderTextGenerationCapable(snapshot)) {
    return {
      unsupportedReason: "This provider account does not support one-shot text generation.",
    };
  }
  if (snapshot.models.find((entry) => entry.slug === model)?.supportsTextGeneration === false) {
    return { unsupportedReason: "This model does not support one-shot text generation." };
  }
  return {};
}

const ConfigRow = Schema.Struct({
  prompt: Schema.String,
  updatedAt: Schema.String,
});

const EntryRow = Schema.Struct({
  entryId: WarmUpEntryId,
  instanceId: Schema.String,
  model: Schema.String,
  selected: Schema.Number,
  warmOnStart: Schema.Number,
  warmEvery5h: Schema.Number,
  sortOrder: Schema.Number,
  lastRunAt: Schema.NullOr(Schema.String),
  lastSuccessAt: Schema.NullOr(Schema.String),
  lastStatus: WarmUpEntryStatus,
  lastError: Schema.NullOr(Schema.String),
  nextRunAt: Schema.NullOr(Schema.String),
  consecutiveFailures: Schema.Number,
  createdAt: Schema.String,
  updatedAt: Schema.String,
});

const decodeConfigRows = Schema.decodeUnknownEffect(Schema.Array(ConfigRow));
const decodeEntryRows = Schema.decodeUnknownEffect(Schema.Array(EntryRow));

const toErrorMessage = (error: unknown): string => {
  const raw =
    error !== null &&
    typeof error === "object" &&
    "detail" in error &&
    typeof error.detail === "string"
      ? error.detail
      : error instanceof Error
        ? error.message
        : String(error);
  const trimmed = raw.trim();
  if (trimmed.length === 0) return "Warm-up request failed.";
  return trimmed.length > WARM_UP_MAX_ERROR_CHARS
    ? `${trimmed.slice(0, WARM_UP_MAX_ERROR_CHARS - 1)}…`
    : trimmed;
};

const parseEpochMs = (iso: string | null): number | null => {
  if (iso === null) return null;
  const parsed = Date.parse(iso);
  return Number.isFinite(parsed) ? parsed : null;
};

const fail = (message: string, cause?: unknown) =>
  new WarmUpError({ message, ...(cause === undefined ? {} : { cause }) });

export interface WarmUpServiceShape {
  readonly getState: () => Effect.Effect<WarmUpSnapshot, WarmUpError>;
  readonly subscribe: () => Stream.Stream<WarmUpSnapshot, WarmUpError>;
  readonly setPrompt: (input: WarmUpSetPromptInput) => Effect.Effect<WarmUpSnapshot, WarmUpError>;
  readonly upsertEntry: (
    input: WarmUpUpsertEntryInput,
  ) => Effect.Effect<WarmUpSnapshot, WarmUpError>;
  readonly deleteEntry: (
    input: WarmUpDeleteEntryInput,
  ) => Effect.Effect<WarmUpSnapshot, WarmUpError>;
  readonly setAllSelected: (
    input: WarmUpSetAllSelectedInput,
  ) => Effect.Effect<WarmUpSnapshot, WarmUpError>;
  readonly runNow: (input: WarmUpRunNowInput) => Effect.Effect<WarmUpRunNowResult, WarmUpError>;
}

export class WarmUpService extends Context.Service<WarmUpService, WarmUpServiceShape>()(
  "t3/warmUp/WarmUpService",
) {}

export const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const registry = yield* ProviderInstanceRegistry.ProviderInstanceRegistry;
  const scheduler = yield* Scheduler.Scheduler;
  const fs = yield* FileSystem.FileSystem;
  const random = yield* SecureRandom.SecureRandom;
  const serviceScope = yield* Effect.scope;

  const changes = yield* PubSub.unbounded<void>();
  const inFlight = yield* Ref.make(new Set<WarmUpEntryId>());
  const startupPending = yield* Ref.make(true);

  // Reset rows stranded in 'running' by an unclean shutdown before evaluating startup due work.
  yield* sql`
    UPDATE provider_warm_up_entries
    SET last_status = 'idle'
    WHERE last_status = 'running'
  `.pipe(Effect.ignore);

  const notifyChanged = PubSub.publish(changes, undefined).pipe(Effect.asVoid);

  const readSnapshotsByInstance = Effect.fn("WarmUpService.readSnapshotsByInstance")(function* () {
    const instances = yield* registry.listInstances;
    const snapshots = yield* Effect.forEach(instances, (instance) => instance.snapshot.getSnapshot);
    const unavailable = yield* registry.listUnavailable;
    const byId = new Map<string, ServerProvider>();
    for (const snapshot of snapshots) byId.set(snapshot.instanceId, snapshot);
    for (const snapshot of unavailable) {
      if (!byId.has(snapshot.instanceId)) byId.set(snapshot.instanceId, snapshot);
    }
    return byId;
  });

  const readConfigAndEntries = Effect.fn("WarmUpService.readConfigAndEntries")(function* () {
    const configRows = yield* sql`
      SELECT prompt, updated_at AS "updatedAt"
      FROM provider_warm_up_config
      WHERE id = 1
    `;
    const entryRows = yield* sql`
      SELECT entry_id AS "entryId", instance_id AS "instanceId", model,
        selected, warm_on_start AS "warmOnStart", warm_every_5h AS "warmEvery5h",
        sort_order AS "sortOrder", last_run_at AS "lastRunAt",
        last_success_at AS "lastSuccessAt", last_status AS "lastStatus",
        last_error AS "lastError", next_run_at AS "nextRunAt",
        consecutive_failures AS "consecutiveFailures",
        created_at AS "createdAt", updated_at AS "updatedAt"
      FROM provider_warm_up_entries
      ORDER BY sort_order ASC, created_at ASC
    `;
    const [configRow] = yield* decodeConfigRows(configRows);
    const decodedEntries = yield* decodeEntryRows(entryRows);
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    const config =
      configRow === undefined
        ? { prompt: WARM_UP_DEFAULT_PROMPT, updatedAt: nowIso }
        : { prompt: configRow.prompt, updatedAt: configRow.updatedAt };
    return { config, rows: decodedEntries };
  });

  const getState: WarmUpServiceShape["getState"] = Effect.fn("WarmUpService.getState")(
    function* () {
      const [{ config, rows }, snapshotsById] = yield* Effect.all([
        readConfigAndEntries().pipe(
          Effect.mapError((cause) => fail("Could not load warm-up configuration.", cause)),
        ),
        readSnapshotsByInstance(),
      ]);
      const entries: Array<WarmUpEntry> = rows.map((row) => {
        const snapshot = snapshotsById.get(row.instanceId);
        const eligibility = resolveEligibility(snapshot, row.model);
        return {
          entryId: row.entryId,
          instanceId: row.instanceId as WarmUpEntry["instanceId"],
          model: row.model,
          selected: row.selected !== 0,
          warmOnStart: row.warmOnStart !== 0,
          warmEvery5h: row.warmEvery5h !== 0,
          sortOrder: row.sortOrder,
          lastRunAt: row.lastRunAt,
          lastSuccessAt: row.lastSuccessAt,
          lastStatus: row.lastStatus,
          lastError: row.lastError,
          nextRunAt: row.nextRunAt,
          consecutiveFailures: row.consecutiveFailures,
          ...(eligibility.unsupportedReason === undefined
            ? {}
            : { unsupportedReason: eligibility.unsupportedReason }),
          ...(eligibility.disabled === undefined ? {} : { disabled: eligibility.disabled }),
          ...(eligibility.missing === undefined ? {} : { missing: eligibility.missing }),
          createdAt: row.createdAt,
          updatedAt: row.updatedAt,
        };
      });
      return { config, entries };
    },
  );

  const subscribe: WarmUpServiceShape["subscribe"] = () =>
    Stream.unwrap(
      Effect.gen(function* () {
        // Subscribe before reading so a change between the two is not lost.
        const subscription = yield* PubSub.subscribe(changes);
        return Stream.concat(
          Stream.fromEffect(getState()),
          Stream.fromSubscription(subscription).pipe(Stream.mapEffect(() => getState())),
        );
      }),
    );

  const setPrompt: WarmUpServiceShape["setPrompt"] = Effect.fn("WarmUpService.setPrompt")(
    function* (input) {
      const nowIso = DateTime.formatIso(yield* DateTime.now);
      yield* sql`
        INSERT INTO provider_warm_up_config (id, prompt, updated_at)
        VALUES (1, ${input.prompt}, ${nowIso})
        ON CONFLICT(id) DO UPDATE SET prompt = excluded.prompt, updated_at = excluded.updated_at
      `.pipe(Effect.mapError((cause) => fail("Could not save warm-up prompt.", cause)));
      yield* notifyChanged;
      return yield* getState();
    },
  );

  const upsertEntry: WarmUpServiceShape["upsertEntry"] = Effect.fn("WarmUpService.upsertEntry")(
    function* (input) {
      const now = yield* DateTime.now;
      const nowIso = DateTime.formatIso(now);
      const snapshotsById = yield* readSnapshotsByInstance();
      const snapshot = snapshotsById.get(input.instanceId);
      const { rows } = yield* readConfigAndEntries().pipe(
        Effect.mapError((cause) => fail("Could not read warm-up entries.", cause)),
      );
      const existing =
        input.entryId === undefined ? undefined : rows.find((row) => row.entryId === input.entryId);

      const resolvedModel =
        input.model ??
        existing?.model ??
        (snapshot === undefined
          ? undefined
          : resolveDefaultWarmUpModel(snapshot.driver, snapshot.models));
      if (resolvedModel === undefined) {
        return yield* fail(
          "Select a model for this provider account or wait for its model list to load.",
        );
      }

      if (existing !== undefined) {
        const modelOrInstanceChanged =
          existing.instanceId !== input.instanceId || existing.model !== resolvedModel;
        const selected = input.selected ?? existing.selected !== 0;
        const warmOnStart = input.warmOnStart ?? existing.warmOnStart !== 0;
        const warmEvery5h = input.warmEvery5h ?? existing.warmEvery5h !== 0;
        const consecutiveFailures = modelOrInstanceChanged ? 0 : existing.consecutiveFailures;
        const nextRunAt = warmEvery5h
          ? (existing.nextRunAt ??
            (existing.lastSuccessAt === null
              ? nowIso
              : DateTime.formatIso(
                  DateTime.add(DateTime.makeUnsafe(existing.lastSuccessAt), {
                    milliseconds: WARM_UP_INTERVAL_MS,
                  }),
                )))
          : null;
        yield* sql`
          UPDATE provider_warm_up_entries
          SET instance_id = ${input.instanceId},
              model = ${resolvedModel},
              selected = ${selected ? 1 : 0},
              warm_on_start = ${warmOnStart ? 1 : 0},
              warm_every_5h = ${warmEvery5h ? 1 : 0},
              consecutive_failures = ${consecutiveFailures},
              next_run_at = ${nextRunAt},
              updated_at = ${nowIso}
          WHERE entry_id = ${existing.entryId}
        `.pipe(Effect.mapError((cause) => fail("Could not update warm-up entry.", cause)));
      } else {
        const entryId = input.entryId ?? WarmUpEntryId.make(`warmup:${yield* random.uuidV4()}`);
        const sortOrder = rows.reduce((max, row) => Math.max(max, row.sortOrder), -1) + 1;
        const selected = input.selected ?? true;
        const warmOnStart = input.warmOnStart ?? false;
        const warmEvery5h = input.warmEvery5h ?? false;
        const nextRunAt = warmEvery5h ? nowIso : null;
        yield* sql`
          INSERT INTO provider_warm_up_entries (
            entry_id, instance_id, model, selected, warm_on_start, warm_every_5h,
            sort_order, last_status, next_run_at, consecutive_failures, created_at, updated_at
          )
          VALUES (
            ${entryId}, ${input.instanceId}, ${resolvedModel}, ${selected ? 1 : 0},
            ${warmOnStart ? 1 : 0}, ${warmEvery5h ? 1 : 0}, ${sortOrder},
            'idle', ${nextRunAt}, 0, ${nowIso}, ${nowIso}
          )
        `.pipe(Effect.mapError((cause) => fail("Could not add warm-up entry.", cause)));
      }
      yield* notifyChanged;
      return yield* getState();
    },
  );

  const deleteEntry: WarmUpServiceShape["deleteEntry"] = Effect.fn("WarmUpService.deleteEntry")(
    function* (input) {
      yield* sql`
        DELETE FROM provider_warm_up_entries
        WHERE entry_id = ${input.entryId}
      `.pipe(Effect.mapError((cause) => fail("Could not delete warm-up entry.", cause)));
      yield* notifyChanged;
      return yield* getState();
    },
  );

  const setAllSelected: WarmUpServiceShape["setAllSelected"] = Effect.fn(
    "WarmUpService.setAllSelected",
  )(function* (input) {
    const nowIso = DateTime.formatIso(yield* DateTime.now);
    yield* sql`
      UPDATE provider_warm_up_entries
      SET selected = ${input.selected ? 1 : 0}, updated_at = ${nowIso}
    `.pipe(Effect.mapError((cause) => fail("Could not update warm-up selection.", cause)));
    yield* notifyChanged;
    return yield* getState();
  });

  const executeEntry = Effect.fn("WarmUpService.executeEntry")(function* (
    entry: WarmUpEntry,
    prompt: string,
    trigger: "manual" | "startup" | "scheduled",
  ) {
    yield* Effect.ensuring(
      Effect.gen(function* () {
        const instance = yield* registry.getInstance(entry.instanceId);
        if (instance === undefined) return;
        const snapshot = yield* instance.snapshot.getSnapshot;
        const eligibility = resolveEligibility(snapshot, entry.model);
        if (eligibility.unsupportedReason !== undefined) return;

        const startedAt = yield* DateTime.now;
        const startedIso = DateTime.formatIso(startedAt);
        yield* sql`
          UPDATE provider_warm_up_entries
          SET last_status = 'running', last_run_at = ${startedIso}, updated_at = ${startedIso}
          WHERE entry_id = ${entry.entryId}
        `.pipe(Effect.ignore);
        yield* notifyChanged;

        const runResult = yield* Effect.scoped(
          Effect.gen(function* () {
            const tempCwd = yield* fs.makeTempDirectoryScoped({ prefix: "t3-warm-up-" });
            return yield* instance.textGeneration.generateWarmUp({
              cwd: tempCwd,
              prompt,
              modelSelection: {
                instanceId: entry.instanceId,
                model: entry.model,
                options: [],
              },
              responseTimeout: WARM_UP_RESPONSE_TIMEOUT,
            });
          }),
        ).pipe(
          Effect.map(() => ({ ok: true as const })),
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.succeed({
                  ok: false as const,
                  message: toErrorMessage(Cause.squash(cause)),
                }),
          ),
        );

        const finishedAt = yield* DateTime.now;
        const finishedIso = DateTime.formatIso(finishedAt);
        if (runResult.ok) {
          const nextRunIso = entry.warmEvery5h
            ? DateTime.formatIso(DateTime.add(finishedAt, { milliseconds: WARM_UP_INTERVAL_MS }))
            : null;
          yield* sql`
            UPDATE provider_warm_up_entries
            SET last_status = 'succeeded',
                last_run_at = ${finishedIso},
                last_success_at = ${finishedIso},
                last_error = NULL,
                consecutive_failures = 0,
                next_run_at = ${nextRunIso},
                updated_at = ${finishedIso}
            WHERE entry_id = ${entry.entryId}
          `.pipe(Effect.ignore);
        } else {
          const failures = entry.consecutiveFailures + 1;
          const nextRunIso =
            trigger !== "manual" && entry.warmEvery5h
              ? DateTime.formatIso(
                  DateTime.add(finishedAt, { milliseconds: warmUpRetryBackoffMs(failures) }),
                )
              : entry.nextRunAt;
          yield* sql`
            UPDATE provider_warm_up_entries
            SET last_status = 'failed',
                last_run_at = ${finishedIso},
                last_error = ${runResult.message},
                consecutive_failures = ${failures},
                next_run_at = ${nextRunIso},
                updated_at = ${finishedIso}
            WHERE entry_id = ${entry.entryId}
          `.pipe(Effect.ignore);
        }
        yield* notifyChanged;
      }),
      Ref.update(inFlight, (current) => {
        const next = new Set(current);
        next.delete(entry.entryId);
        return next;
      }),
    );
  });

  const claimEntries = (candidates: ReadonlyArray<WarmUpEntry>) =>
    Ref.modify(inFlight, (current) => {
      const next = new Set(current);
      const claimed: Array<WarmUpEntry> = [];
      for (const entry of candidates) {
        if (next.has(entry.entryId)) continue;
        next.add(entry.entryId);
        claimed.push(entry);
      }
      return [claimed, next] as const;
    });

  const launchBatch = (
    entries: ReadonlyArray<WarmUpEntry>,
    prompt: string,
    trigger: "manual" | "startup" | "scheduled",
  ) =>
    Effect.forEach(entries, (entry) => executeEntry(entry, prompt, trigger), {
      concurrency: WARM_UP_CONCURRENCY,
      discard: true,
    }).pipe(
      Effect.catchCause((cause) =>
        Cause.hasInterruptsOnly(cause)
          ? Effect.void
          : Effect.logWarning("Warm-up batch failed", { trigger, cause }),
      ),
      Effect.forkIn(serviceScope),
      Effect.asVoid,
    );

  const runNow: WarmUpServiceShape["runNow"] = Effect.fn("WarmUpService.runNow")(function* (input) {
    const state = yield* getState();
    const prompt = state.config.prompt.trim();
    if (prompt.length === 0) {
      return yield* fail("Set a warm-up prompt before sending.");
    }
    const targetIds = input.entryIds === undefined ? null : new Set(input.entryIds);
    const eligible = state.entries.filter(
      (entry) =>
        (targetIds === null ? entry.selected : targetIds.has(entry.entryId)) &&
        entry.unsupportedReason === undefined &&
        entry.disabled !== true &&
        entry.missing !== true,
    );
    const targets = yield* claimEntries(eligible);
    if (targets.length > 0) {
      yield* launchBatch(targets, prompt, "manual");
    }
    const refreshed = yield* getState();
    return { startedEntryIds: targets.map((entry) => entry.entryId), snapshot: refreshed };
  });

  const runDueWork = Effect.fn("WarmUpService.runDueWork")(function* () {
    const isStartup = yield* Ref.getAndSet(startupPending, false);
    const state = yield* getState().pipe(Effect.orElseSucceed(() => null));
    if (state === null) return;
    const prompt = state.config.prompt.trim();
    if (prompt.length === 0) return;
    const nowMs = DateTime.toEpochMillis(yield* DateTime.now);
    const startupCandidates: Array<WarmUpEntry> = [];
    const scheduledCandidates: Array<WarmUpEntry> = [];
    for (const entry of state.entries) {
      if (
        entry.unsupportedReason !== undefined ||
        entry.disabled === true ||
        entry.missing === true
      ) {
        continue;
      }
      const lastSuccessMs = parseEpochMs(entry.lastSuccessAt);
      const recentlyWarmed = lastSuccessMs !== null && nowMs - lastSuccessMs < WARM_UP_INTERVAL_MS;
      if (isStartup && entry.warmOnStart && !recentlyWarmed) {
        startupCandidates.push(entry);
        continue;
      }
      if (!entry.warmEvery5h) continue;
      const nextRunMs = parseEpochMs(entry.nextRunAt);
      const due = nextRunMs !== null ? nowMs >= nextRunMs : !recentlyWarmed;
      if (due) scheduledCandidates.push(entry);
    }
    const startupTargets = yield* claimEntries(startupCandidates);
    const scheduledTargets = yield* claimEntries(scheduledCandidates);
    if (startupTargets.length > 0) yield* launchBatch(startupTargets, prompt, "startup");
    if (scheduledTargets.length > 0) yield* launchBatch(scheduledTargets, prompt, "scheduled");
  });

  yield* scheduler.register("warm-up", runDueWork());

  const registryChanges = yield* registry.subscribeChanges;
  yield* Stream.fromSubscription(registryChanges).pipe(
    Stream.runForEach(() => notifyChanged),
    Effect.forkIn(serviceScope),
  );

  return WarmUpService.of({
    getState,
    subscribe,
    setPrompt,
    upsertEntry,
    deleteEntry,
    setAllSelected,
    runNow,
  });
});

export const layer = Layer.effect(WarmUpService, make);
