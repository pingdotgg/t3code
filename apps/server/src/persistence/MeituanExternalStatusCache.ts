import { isMeituanServiceEnabled } from "@t3tools/contracts";
import * as NodeSqliteClient from "@t3tools/shared/nodeSqliteClient";
import { routineSpan } from "@t3tools/shared/routineSpan";
import * as Cause from "effect/Cause";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schedule from "effect/Schedule";
import * as SqlClient from "effect/sql/SqlClient";

import { forkParked } from "../serverActivation.ts";
import * as Settings from "../serverSettings.ts";

export type MeituanExternalStatusKind =
  | "pr"
  | "pr_branch"
  | "mcm_plan"
  | "mep_issue"
  | "mep_tracker_issue";

export type MeituanCacheService = "sourceControl" | "requirements";

export interface MeituanExternalStatusEntry {
  readonly kind: MeituanExternalStatusKind;
  readonly canonicalKey: string;
  readonly state: string;
  readonly isTerminal: boolean;
  readonly payloadJson: string;
  readonly fetchedAt: number;
  readonly lastAccessedAt: number;
}

export const MEITUAN_CACHE_RETENTION_MS = 90 * 24 * 60 * 60 * 1000;
export const MEITUAN_CACHE_TOUCH_INTERVAL_MS = 6 * 60 * 60 * 1000;
export const MEITUAN_PR_OPEN_TTL_MS = 60 * 1000;
export const MEITUAN_PR_CLOSED_TTL_MS = 24 * 60 * 60 * 1000;
export const MEITUAN_MCM_NON_TERMINAL_TTL_MS = 45 * 1000;
export const MEITUAN_MEP_ISSUE_NON_TERMINAL_TTL_MS = 45 * 1000;
export const MEITUAN_MEP_ISSUE_DONE_TTL_MS = 10 * 60 * 1000;

const TOUCH_MEMORY_CAPACITY = 2048;

export const meituanPrCacheKey = ({
  host,
  repository,
  number,
}: {
  readonly host: string;
  readonly repository: string;
  readonly number: number;
}) =>
  `${host.trim().toLowerCase()}/${repository
    .trim()
    .toLowerCase()
    .replace(/^scm\//u, "")
    .replace(/\.git$/iu, "")}#${number}`;

export const meituanPrBranchCacheKey = ({
  repositoryKey,
  branch,
  headSha,
}: {
  readonly repositoryKey: string;
  readonly branch: string;
  readonly headSha: string;
}) => `${repositoryKey.trim().toLowerCase()}\0${branch.trim()}\0${headSha.trim().toLowerCase()}`;

export const meituanMcmPlanCacheKey = (planId: string) => planId.trim();

export const meituanMepIssueCacheKey = ({
  scope,
  id,
  includeTransitions,
}: {
  readonly scope: string;
  readonly id: string;
  readonly includeTransitions: boolean;
}) => `${scope.trim()}:${id.trim()}:${includeTransitions ? "transitions" : "basic"}`;

export const meituanMepTrackerIssueCacheKey = ({
  scope,
  id,
}: {
  readonly scope: string;
  readonly id: string;
}) => `${scope.trim()}:${id.trim()}`;

export const meituanMepIssueInvalidationEntries = (
  scope: string,
  id: string,
): ReadonlyArray<{
  readonly kind: MeituanExternalStatusKind;
  readonly canonicalKey: string;
}> => [
  {
    kind: "mep_issue",
    canonicalKey: meituanMepIssueCacheKey({ scope, id, includeTransitions: false }),
  },
  {
    kind: "mep_issue",
    canonicalKey: meituanMepIssueCacheKey({ scope, id, includeTransitions: true }),
  },
  {
    kind: "mep_tracker_issue",
    canonicalKey: meituanMepTrackerIssueCacheKey({ scope, id }),
  },
];

const touchKey = (kind: MeituanExternalStatusKind, canonicalKey: string) =>
  `${kind}\0${canonicalKey}`;

export class MeituanExternalStatusCache extends Context.Service<
  MeituanExternalStatusCache,
  {
    readonly get: (options: {
      readonly service: MeituanCacheService;
      readonly kind: MeituanExternalStatusKind;
      readonly canonicalKey: string;
      readonly ttlMs: number | ((entry: MeituanExternalStatusEntry) => number);
    }) => Effect.Effect<Option.Option<MeituanExternalStatusEntry>>;
    readonly put: (input: {
      readonly service: MeituanCacheService;
      readonly kind: MeituanExternalStatusKind;
      readonly canonicalKey: string;
      readonly state: string;
      readonly isTerminal: boolean;
      readonly payloadJson: string;
    }) => Effect.Effect<void>;
    readonly invalidate: (
      entries: ReadonlyArray<{
        readonly kind: MeituanExternalStatusKind;
        readonly canonicalKey: string;
      }>,
    ) => Effect.Effect<void>;
    readonly invalidateNonTerminal: (
      kinds: ReadonlyArray<MeituanExternalStatusKind>,
    ) => Effect.Effect<void>;
    readonly pruneStale: () => Effect.Effect<number>;
  }
>()("t3/persistence/MeituanExternalStatusCache") {}

const make = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const settings = yield* Settings.ServerSettingsService;

  const currentSettings = settings.getSettings.pipe(Effect.orElseSucceed(() => null));
  const serviceEnabled = (service: MeituanCacheService) =>
    currentSettings.pipe(Effect.map((current) => isMeituanServiceEnabled(current, service)));
  const integrationEnabled = currentSettings.pipe(
    Effect.map((current) => current?.meituanIntegrationEnabled === true),
  );

  const touchedAt = new Map<string, number>();
  const boundTouchMemory = () => {
    while (touchedAt.size > TOUCH_MEMORY_CAPACITY) {
      const oldest = touchedAt.keys().next().value;
      if (oldest === undefined) break;
      touchedAt.delete(oldest);
    }
  };
  const rememberTouch = (key: string, at: number) => {
    touchedAt.delete(key);
    touchedAt.set(key, at);
    boundTouchMemory();
  };
  const claimTouch = (key: string, at: number) => {
    const previous = touchedAt.get(key);
    if (previous !== undefined && at - previous < MEITUAN_CACHE_TOUCH_INTERVAL_MS) return false;
    rememberTouch(key, at);
    return true;
  };
  const forgetKind = (kind: MeituanExternalStatusKind) => {
    for (const key of touchedAt.keys()) {
      if (key.startsWith(`${kind}\0`)) touchedAt.delete(key);
    }
  };

  const get = Effect.fn("MeituanExternalStatusCache.get")(function* (options: {
    readonly service: MeituanCacheService;
    readonly kind: MeituanExternalStatusKind;
    readonly canonicalKey: string;
    readonly ttlMs: number | ((entry: MeituanExternalStatusEntry) => number);
  }) {
    if (!(yield* serviceEnabled(options.service))) {
      return Option.none<MeituanExternalStatusEntry>();
    }
    const now = yield* Clock.currentTimeMillis;
    const entry = yield* Effect.gen(function* () {
      const rows = yield* sql<{
        readonly state: string;
        readonly isTerminal: number;
        readonly payloadJson: string;
        readonly fetchedAt: number;
        readonly lastAccessedAt: number;
      }>`
        SELECT
          state,
          is_terminal AS "isTerminal",
          payload_json AS "payloadJson",
          fetched_at AS "fetchedAt",
          last_accessed_at AS "lastAccessedAt"
        FROM meituan_external_status_cache
        WHERE kind = ${options.kind} AND canonical_key = ${options.canonicalKey}
        LIMIT 1
      `.pipe(NodeSqliteClient.readOnly);
      const row = rows[0];
      if (row === undefined) return Option.none<MeituanExternalStatusEntry>();
      const found: MeituanExternalStatusEntry = {
        kind: options.kind,
        canonicalKey: options.canonicalKey,
        state: row.state,
        isTerminal: row.isTerminal !== 0,
        payloadJson: row.payloadJson,
        fetchedAt: row.fetchedAt,
        lastAccessedAt: row.lastAccessedAt,
      };
      const effectiveTerminal =
        found.isTerminal && options.kind !== "mep_issue" && options.kind !== "mep_tracker_issue";
      if (!effectiveTerminal) {
        const ttlMs = typeof options.ttlMs === "function" ? options.ttlMs(found) : options.ttlMs;
        if (ttlMs <= 0 || now - found.fetchedAt >= ttlMs) {
          return Option.none<MeituanExternalStatusEntry>();
        }
      }
      return Option.some(found);
    }).pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to read Meituan external status cache", {
          kind: options.kind,
          cause,
        }).pipe(Effect.as(Option.none<MeituanExternalStatusEntry>())),
      ),
    );
    if (Option.isNone(entry)) return Option.none<MeituanExternalStatusEntry>();

    const hit = entry.value;
    const memoryKey = touchKey(options.kind, options.canonicalKey);
    if (now - hit.lastAccessedAt >= MEITUAN_CACHE_TOUCH_INTERVAL_MS && claimTouch(memoryKey, now)) {
      yield* sql`
        UPDATE meituan_external_status_cache
        SET last_accessed_at = ${now}
        WHERE kind = ${options.kind}
          AND canonical_key = ${options.canonicalKey}
          AND last_accessed_at <= ${now - MEITUAN_CACHE_TOUCH_INTERVAL_MS}
      `.pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Failed to touch Meituan external status cache entry", {
            kind: options.kind,
            cause,
          }),
        ),
      );
    }
    return entry;
  });

  const put = Effect.fn("MeituanExternalStatusCache.put")(function* (input: {
    readonly service: MeituanCacheService;
    readonly kind: MeituanExternalStatusKind;
    readonly canonicalKey: string;
    readonly state: string;
    readonly isTerminal: boolean;
    readonly payloadJson: string;
  }) {
    if (!(yield* serviceEnabled(input.service))) return;
    const now = yield* Clock.currentTimeMillis;
    yield* sql`
      INSERT INTO meituan_external_status_cache (
        kind,
        canonical_key,
        state,
        is_terminal,
        payload_json,
        fetched_at,
        last_accessed_at
      )
      VALUES (
        ${input.kind},
        ${input.canonicalKey},
        ${input.state},
        ${input.isTerminal ? 1 : 0},
        ${input.payloadJson},
        ${now},
        ${now}
      )
      ON CONFLICT (kind, canonical_key) DO UPDATE SET
        state = excluded.state,
        is_terminal = excluded.is_terminal,
        payload_json = excluded.payload_json,
        fetched_at = excluded.fetched_at,
        last_accessed_at = excluded.last_accessed_at
    `.pipe(
      Effect.tap(() =>
        Effect.sync(() => rememberTouch(touchKey(input.kind, input.canonicalKey), now)),
      ),
      Effect.catch((cause) =>
        Effect.logWarning("Failed to write Meituan external status cache", {
          kind: input.kind,
          cause,
        }),
      ),
    );
  });

  const invalidate = Effect.fn("MeituanExternalStatusCache.invalidate")(function* (
    entries: ReadonlyArray<{
      readonly kind: MeituanExternalStatusKind;
      readonly canonicalKey: string;
    }>,
  ) {
    if (entries.length === 0) return;
    if (!(yield* integrationEnabled)) return;
    yield* Effect.forEach(
      entries,
      (entry) =>
        sql`
          DELETE FROM meituan_external_status_cache
          WHERE kind = ${entry.kind} AND canonical_key = ${entry.canonicalKey}
        `.pipe(
          Effect.tap(() =>
            Effect.sync(() => {
              touchedAt.delete(touchKey(entry.kind, entry.canonicalKey));
            }),
          ),
          Effect.catch((cause) =>
            Effect.logWarning("Failed to invalidate Meituan external status cache entry", {
              kind: entry.kind,
              cause,
            }),
          ),
        ),
      { discard: true },
    );
  });

  const invalidateNonTerminal = Effect.fn("MeituanExternalStatusCache.invalidateNonTerminal")(
    function* (kinds: ReadonlyArray<MeituanExternalStatusKind>) {
      if (kinds.length === 0) return;
      if (!(yield* integrationEnabled)) return;
      yield* Effect.forEach(
        kinds,
        (kind) =>
          sql`
            DELETE FROM meituan_external_status_cache
            WHERE kind = ${kind} AND is_terminal = 0
          `.pipe(
            Effect.tap(() => Effect.sync(() => forgetKind(kind))),
            Effect.catch((cause) =>
              Effect.logWarning("Failed to invalidate non-terminal Meituan status cache", {
                kind,
                cause,
              }),
            ),
          ),
        { discard: true },
      );
    },
  );

  const pruneStale = Effect.fn("MeituanExternalStatusCache.pruneStale", {
    attributes: routineSpan,
  })(function* () {
    if (!(yield* integrationEnabled)) return 0;
    const now = yield* Clock.currentTimeMillis;
    const rows = yield* sql<{ readonly kind: MeituanExternalStatusKind }>`
      DELETE FROM meituan_external_status_cache
      WHERE last_accessed_at < ${now - MEITUAN_CACHE_RETENTION_MS}
      RETURNING kind
    `.pipe(
      Effect.catch((cause) =>
        Effect.logWarning("Failed to prune Meituan external status cache", { cause }).pipe(
          Effect.as([] as ReadonlyArray<{ readonly kind: MeituanExternalStatusKind }>),
        ),
      ),
    );
    const deletedKinds = new Set(rows.map((row) => row.kind));
    for (const kind of deletedKinds) forgetKind(kind);
    return rows.length;
  });

  const pruneOnce = pruneStale().pipe(
    Effect.catchCauseIf(
      (cause) => !Cause.hasInterruptsOnly(cause),
      (cause) => Effect.logWarning("Meituan external status cache prune failed", { cause }),
    ),
    Effect.asVoid,
  );
  yield* forkParked(
    Effect.sleep(Duration.minutes(5)).pipe(
      Effect.andThen(pruneOnce.pipe(Effect.repeat(Schedule.spaced(Duration.hours(24))))),
    ),
  );

  return MeituanExternalStatusCache.of({
    get,
    put,
    invalidate,
    invalidateNonTerminal,
    pruneStale,
  });
});

export const layer = Layer.effect(MeituanExternalStatusCache, make);
