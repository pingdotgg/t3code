import {
  type ServerProvider,
  type ServerProviderUsageLimits,
  type UsageLimitHistoryInput,
  type UsageLimitHistorySample,
  type UsageLimitHistoryTarget,
  type UsageLimitSourceSnapshot,
  UsageReadError,
} from "@t3tools/contracts";
import { limitCycle, providersWithLimits } from "@t3tools/shared/usageLimits";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import type * as Scope from "effect/Scope";
import * as SqlClient from "effect/sql/SqlClient";
import * as Stream from "effect/Stream";

import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as UsageLimitSources from "./UsageLimitSources.ts";

const MINUTE = 60_000;
const RETENTION = 14 * 24 * 60 * 60_000;
const CLAUDE_RESET_JITTER = 1_000;
const encoder = new TextEncoder();

type LiveAccount = {
  readonly target: UsageLimitHistoryTarget;
  readonly driver: ServerProvider["driver"];
  readonly identity: string;
  readonly limits: ServerProviderUsageLimits;
};

// A week keeps its original half-hour buckets; other lengths scale to the same point count.
function historyBucket(cycle: {
  readonly start: number;
  readonly end: number;
  readonly at: number;
}) {
  return Math.floor(cycle.at / Math.max(5 * MINUTE, Math.round((cycle.end - cycle.start) / 336)));
}

function historyCycleEnd(driver: LiveAccount["driver"], reset: number) {
  // Claude's reported resets can drift to either side of the same minute across probes.
  const minute = Math.round(reset / 60_000) * 60_000;
  return driver === "claudeAgent" && Math.abs(reset - minute) <= CLAUDE_RESET_JITTER
    ? { end: minute, jitter: CLAUDE_RESET_JITTER }
    : { end: reset, jitter: 0 };
}

function providerAccounts(providers: readonly ServerProvider[]): readonly LiveAccount[] {
  return providersWithLimits(providers).flatMap((provider) => {
    const limits = provider.usageLimits;
    if (!limits || limits.unavailable || limits.needsUsageAccess) return [];
    const { instanceId, auth, driver } = provider;
    return [
      {
        target: { kind: "provider", instanceId },
        driver,
        identity: JSON.stringify([
          "provider",
          instanceId,
          driver,
          auth.email?.toLowerCase(),
          auth.workspaceId,
          limits.credentialFingerprint,
        ]),
        limits,
      },
    ];
  });
}

function sourceAccounts(sources: readonly UsageLimitSourceSnapshot[]): readonly LiveAccount[] {
  return sources.flatMap((source) =>
    source.accounts.flatMap((account) => {
      const limits = account.usageLimits;
      if (limits.unavailable || limits.needsUsageAccess) return [];
      return [
        {
          target: { kind: "source", sourceId: source.id, accountId: account.id },
          driver: account.driver,
          identity: JSON.stringify([
            "source",
            source.id,
            source.endpoint ?? source.origin,
            account.id,
            account.driver,
            account.email?.toLowerCase(),
            account.workspaceId,
            limits.credentialFingerprint,
          ]),
          limits,
        },
      ];
    }),
  );
}

export class UsageLimitHistory extends Context.Service<
  UsageLimitHistory,
  {
    readonly read: (
      input: UsageLimitHistoryInput,
    ) => Effect.Effect<readonly UsageLimitHistorySample[], UsageReadError>;
    readonly record: Effect.Effect<void, never, Scope.Scope>;
  }
>()("t3/usage/UsageLimitHistory") {}

const make = Effect.gen(function* () {
  const providers = yield* ProviderRegistry.ProviderRegistry;
  const sources = yield* UsageLimitSources.UsageLimitSources;
  const sql = yield* SqlClient.SqlClient;
  const digest = yield* Digest.Digest;
  const accountKey = (identity: string) =>
    digest.digestHex(Digest.sha256, encoder.encode(identity)).pipe(Effect.orDie);

  const read = Effect.fn("UsageLimitHistory.read")(
    function* (input: UsageLimitHistoryInput) {
      const { target } = input;
      const accounts =
        target.kind === "provider"
          ? providerAccounts(yield* providers.getProviders)
          : sourceAccounts(yield* sources.current);
      const account = accounts.find(({ target: current }) =>
        current.kind === "provider"
          ? target.kind === "provider" && target.instanceId === current.instanceId
          : target.kind === "source" &&
            target.sourceId === current.sourceId &&
            target.accountId === current.accountId,
      );
      if (!account) return [];
      const requested = historyCycleEnd(account.driver, Date.parse(input.resetsAt));
      const window = account.limits.windows.find(
        (window) =>
          window.id === input.windowId &&
          window.resetsAt !== undefined &&
          historyCycleEnd(account.driver, Date.parse(window.resetsAt)).end === requested.end,
      );
      if (!window) return [];
      const cycle = limitCycle(window, account.limits.checkedAt);
      if (!cycle) return [];
      const { end, jitter } = requested;
      const key = yield* accountKey(account.identity);
      const rows = yield* sql<{ observed_at: number; used_percent: number }>`
        SELECT observed_at, used_percent FROM (
          SELECT bucket, observed_at, used_percent,
            ROW_NUMBER() OVER (PARTITION BY bucket ORDER BY observed_at DESC, cycle_end DESC) AS rank
          FROM usage_limit_history
          WHERE account_key = ${key} AND window_id = ${window.id}
            AND cycle_end BETWEEN ${end - jitter} AND ${end + jitter}
        )
        WHERE rank = 1
        ORDER BY bucket DESC LIMIT 512
      `;
      return rows.toReversed().map((row) => ({
        observedAt: DateTime.formatIso(DateTime.makeUnsafe(row.observed_at)),
        usedPercent: row.used_percent,
      }));
    },
    Effect.mapError(
      (cause) =>
        new UsageReadError({
          reason: "scanFailed",
          detail: "Could not read usage limit history.",
          cause,
        }),
    ),
  );

  const observe = Effect.fn("UsageLimitHistory.recordStream")(function* (
    stream: Stream.Stream<readonly LiveAccount[]>,
  ) {
    const seen = new Map<string, number>();
    yield* stream.pipe(
      Stream.runForEach(
        Effect.fn("UsageLimitHistory.observe")(
          function* (accounts) {
            const fresh = accounts.flatMap((account) =>
              account.limits.windows.flatMap((window) => {
                const cycle = limitCycle(window, account.limits.checkedAt);
                if (!cycle) return [];
                const { end } = historyCycleEnd(account.driver, cycle.end);
                return [
                  {
                    identity: account.identity,
                    window,
                    cycle,
                    end,
                    key: JSON.stringify([account.identity, window.id, end]),
                  },
                ];
              }),
            );
            const now = yield* Clock.currentTimeMillis;
            const withinRetention = fresh.filter(
              ({ cycle }) => cycle.at <= now && cycle.end >= now - RETENTION,
            );
            const active = new Set(withinRetention.map((sample) => sample.key));
            for (const key of seen.keys()) {
              if (!active.has(key)) seen.delete(key);
            }
            const changed = withinRetention.filter(
              ({ key, cycle }) => (seen.get(key) ?? -Infinity) < cycle.at,
            );
            if (!changed.length) return;
            yield* sql.withTransaction(
              Effect.forEach(
                changed,
                ({ identity, window, cycle, end }) =>
                  Effect.gen(function* () {
                    const key = yield* accountKey(identity);
                    yield* sql`
                INSERT INTO usage_limit_history (account_key, window_id, cycle_end, bucket, observed_at, used_percent)
                VALUES (${key}, ${window.id}, ${end}, ${historyBucket(cycle)}, ${cycle.at}, ${window.usedPercent})
                ON CONFLICT (account_key, window_id, cycle_end, bucket) DO UPDATE
                SET observed_at = excluded.observed_at, used_percent = excluded.used_percent
                WHERE excluded.observed_at > usage_limit_history.observed_at
              `;
                  }),
                { discard: true },
              ),
            );
            for (const { key, cycle } of changed) seen.set(key, cycle.at);
          },
          Effect.catch((error) => Effect.logWarning("Could not save usage limit readings", error)),
        ),
      ),
    );
  });

  const prune = Effect.fn("UsageLimitHistory.prune")(
    function* () {
      const now = yield* Clock.currentTimeMillis;
      yield* sql`DELETE FROM usage_limit_history WHERE cycle_end < ${now - RETENTION}`;
    },
    Effect.catch((error) => Effect.logWarning("Could not prune usage limit readings", error)),
  );
  const record = Effect.gen(function* () {
    yield* Effect.forkScoped(
      observe(
        Stream.merge(Stream.fromEffect(providers.getProviders), providers.streamChanges).pipe(
          Stream.map(providerAccounts),
        ),
      ),
    );
    yield* Effect.forkScoped(observe(sources.streamChanges.pipe(Stream.map(sourceAccounts))));
    yield* Effect.forkScoped(Effect.forever(prune().pipe(Effect.andThen(Effect.sleep("1 day")))));
  });
  return { read, record } satisfies UsageLimitHistory["Service"];
});

export const layer = Layer.effect(UsageLimitHistory, make).pipe(
  Layer.provide(NodeCrypto.layerDigest),
);

export const layerRecorder = Layer.effectDiscard(
  Effect.flatMap(UsageLimitHistory, (history) => history.record),
).pipe(Layer.provide(layer));
