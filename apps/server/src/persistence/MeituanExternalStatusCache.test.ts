import { assert, describe, it } from "@effect/vitest";
import type { ThreadPullRequestLink } from "@t3tools/contracts";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as SqlClient from "effect/sql/SqlClient";
import { TestClock } from "effect/testing";

import * as Settings from "../serverSettings.ts";
import {
  canonicalPullRequestKeyFromUrl,
  pullRequestUrlMatchesLink,
  pullRequestUrlsMatch,
} from "../sourceControl/threadPullRequests.ts";
import * as MeituanCache from "./MeituanExternalStatusCache.ts";
import * as SqlitePersistence from "./Sqlite.ts";

type SettingsOverrides = Parameters<typeof Settings.ServerSettingsService.layerTest>[0];

const countingSqlLayer = (counter: { queries: number }) =>
  Layer.effect(
    SqlClient.SqlClient,
    Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      return new Proxy(sql, {
        apply(target, thisArg, args) {
          counter.queries += 1;
          return Reflect.apply(target, thisArg, args);
        },
      });
    }),
  );

const makeTestLayer = (overrides: SettingsOverrides = {}) => {
  const counter = { queries: 0 };
  const sqlite = SqlitePersistence.layerMemory;
  const settings = Settings.ServerSettingsService.layerTest(overrides);
  const countedSql = countingSqlLayer(counter).pipe(Layer.provide(sqlite));
  const cache = MeituanCache.layer.pipe(Layer.provide(settings), Layer.provide(countedSql));
  return { counter, layer: Layer.mergeAll(cache, settings, sqlite) };
};

const noThrow = <A>(option: Option.Option<A>): A => Option.getOrThrow(option);

describe("MeituanExternalStatusCache", () => {
  it.effect("does not read, write, or prune SQLite when Meituan integration is disabled", () => {
    const { counter, layer } = makeTestLayer({ meituanIntegrationEnabled: false });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cache = yield* MeituanCache.MeituanExternalStatusCache;
      yield* sql`
        INSERT INTO meituan_external_status_cache (
          kind, canonical_key, state, is_terminal, payload_json, fetched_at, last_accessed_at
        ) VALUES ('pr', 'existing', 'open', 0, '{}', 0, 0)
      `;
      assert.isTrue(
        Option.isNone(
          yield* cache.get({
            service: "sourceControl",
            kind: "pr",
            canonicalKey: "existing",
            ttlMs: MeituanCache.MEITUAN_PR_OPEN_TTL_MS,
          }),
        ),
      );
      yield* cache.put({
        service: "sourceControl",
        kind: "pr",
        canonicalKey: "written",
        state: "open",
        isTerminal: false,
        payloadJson: '{"saved":true}',
      });
      assert.strictEqual(yield* cache.pruneStale(), 0);
      yield* Effect.yieldNow;
      yield* TestClock.adjust(Duration.days(100));
      const rows = yield* sql<{ readonly canonical_key: string; readonly payload_json: string }>`
        SELECT canonical_key, payload_json FROM meituan_external_status_cache ORDER BY canonical_key
      `;
      assert.deepStrictEqual(rows, [{ canonical_key: "existing", payload_json: "{}" }]);
      assert.strictEqual(counter.queries, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("skips SQLite for whichever individual Meituan service is disabled", () => {
    const { counter, layer } = makeTestLayer({
      meituanIntegrationEnabled: true,
      meituanSourceControlEnabled: false,
      meituanRequirementsEnabled: false,
    });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cache = yield* MeituanCache.MeituanExternalStatusCache;
      const settings = yield* Settings.ServerSettingsService;
      yield* cache.put({
        service: "sourceControl",
        kind: "pr",
        canonicalKey: "src",
        state: "open",
        isTerminal: false,
        payloadJson: "{}",
      });
      yield* cache.put({
        service: "requirements",
        kind: "mep_issue",
        canonicalKey: "req",
        state: "open",
        isTerminal: false,
        payloadJson: "{}",
      });
      assert.isTrue(
        Option.isNone(
          yield* cache.get({
            service: "sourceControl",
            kind: "pr",
            canonicalKey: "src",
            ttlMs: MeituanCache.MEITUAN_PR_OPEN_TTL_MS,
          }),
        ),
      );
      assert.isTrue(
        Option.isNone(
          yield* cache.get({
            service: "requirements",
            kind: "mep_issue",
            canonicalKey: "req",
            ttlMs: MeituanCache.MEITUAN_MEP_ISSUE_NON_TERMINAL_TTL_MS,
          }),
        ),
      );
      assert.deepStrictEqual(
        yield* sql`SELECT canonical_key FROM meituan_external_status_cache`,
        [],
      );
      assert.strictEqual(counter.queries, 0);

      yield* settings.updateSettings({ meituanSourceControlEnabled: true });
      yield* cache.put({
        service: "sourceControl",
        kind: "pr",
        canonicalKey: "src",
        state: "open",
        isTerminal: false,
        payloadJson: "{}",
      });
      const queriesAfterSourceControl = counter.queries;
      assert.isAbove(queriesAfterSourceControl, 0);
      yield* cache.put({
        service: "requirements",
        kind: "mep_issue",
        canonicalKey: "req",
        state: "open",
        isTerminal: false,
        payloadJson: "{}",
      });
      assert.strictEqual(counter.queries, queriesAfterSourceControl);
      assert.deepStrictEqual(yield* sql`SELECT canonical_key FROM meituan_external_status_cache`, [
        { canonical_key: "src" },
      ]);
    }).pipe(Effect.provide(layer));
  });

  it.effect(
    "serves terminal entries regardless of TTL and expires non-terminal entries by static or dynamic TTL",
    () => {
      const { layer } = makeTestLayer({ meituanIntegrationEnabled: true });
      return Effect.gen(function* () {
        const cache = yield* MeituanCache.MeituanExternalStatusCache;
        const openKey = MeituanCache.meituanPrCacheKey({
          host: " Git.Sankuai.com ",
          repository: " scm/SA/Web.git ",
          number: 22,
        });
        const closedKey = "closed";
        yield* cache.put({
          service: "sourceControl",
          kind: "pr",
          canonicalKey: openKey,
          state: "open",
          isTerminal: false,
          payloadJson: "{}",
        });
        yield* cache.put({
          service: "sourceControl",
          kind: "pr",
          canonicalKey: closedKey,
          state: "closed",
          isTerminal: false,
          payloadJson: "{}",
        });
        yield* cache.put({
          service: "sourceControl",
          kind: "pr",
          canonicalKey: "merged",
          state: "merged",
          isTerminal: true,
          payloadJson: "{}",
        });
        const dynamicTtl = (entry: MeituanCache.MeituanExternalStatusEntry) =>
          entry.state === "open"
            ? MeituanCache.MEITUAN_PR_OPEN_TTL_MS
            : MeituanCache.MEITUAN_PR_CLOSED_TTL_MS;
        const read = (
          canonicalKey: string,
          ttlMs: number | ((entry: MeituanCache.MeituanExternalStatusEntry) => number) = dynamicTtl,
        ) =>
          cache.get({
            service: "sourceControl",
            kind: "pr",
            canonicalKey,
            ttlMs,
          });

        assert.isTrue(Option.isSome(yield* read(openKey)));
        yield* TestClock.adjust(MeituanCache.MEITUAN_PR_OPEN_TTL_MS - 1);
        assert.isTrue(Option.isSome(yield* read(openKey)));
        yield* TestClock.adjust(1);
        assert.isTrue(Option.isNone(yield* read(openKey)));
        assert.isTrue(Option.isSome(yield* read(closedKey)));
        yield* TestClock.adjust(
          MeituanCache.MEITUAN_PR_CLOSED_TTL_MS - MeituanCache.MEITUAN_PR_OPEN_TTL_MS - 1,
        );
        assert.isTrue(Option.isSome(yield* read(closedKey)));
        yield* TestClock.adjust(1);
        assert.isTrue(Option.isNone(yield* read(closedKey)));

        const staticKey = "static";
        yield* cache.put({
          service: "sourceControl",
          kind: "pr",
          canonicalKey: staticKey,
          state: "open",
          isTerminal: false,
          payloadJson: "{}",
        });
        assert.isTrue(Option.isNone(yield* read(staticKey, 0)));
        yield* TestClock.adjust(10);
        assert.isTrue(Option.isNone(yield* read(staticKey, 10)));
        assert.isTrue(Option.isSome(yield* read(staticKey, 11)));

        const mcmKey = MeituanCache.meituanMcmPlanCacheKey("  plan-1  ");
        yield* cache.put({
          service: "requirements",
          kind: "mcm_plan",
          canonicalKey: mcmKey,
          state: "running",
          isTerminal: false,
          payloadJson: "{}",
        });
        assert.isTrue(
          Option.isSome(
            yield* cache.get({
              service: "requirements",
              kind: "mcm_plan",
              canonicalKey: mcmKey,
              ttlMs: MeituanCache.MEITUAN_MCM_NON_TERMINAL_TTL_MS,
            }),
          ),
        );
        yield* TestClock.adjust(MeituanCache.MEITUAN_MCM_NON_TERMINAL_TTL_MS);
        assert.isTrue(
          Option.isNone(
            yield* cache.get({
              service: "requirements",
              kind: "mcm_plan",
              canonicalKey: mcmKey,
              ttlMs: MeituanCache.MEITUAN_MCM_NON_TERMINAL_TTL_MS,
            }),
          ),
        );

        const mepBasic = MeituanCache.meituanMepIssueCacheKey({
          scope: " 100 ",
          id: " 7 ",
          includeTransitions: false,
        });
        const mepTransitions = MeituanCache.meituanMepIssueCacheKey({
          scope: "100",
          id: "7",
          includeTransitions: true,
        });
        yield* cache.put({
          service: "requirements",
          kind: "mep_issue",
          canonicalKey: mepBasic,
          state: "open",
          isTerminal: false,
          payloadJson: "{}",
        });
        assert.isTrue(
          Option.isSome(
            yield* cache.get({
              service: "requirements",
              kind: "mep_issue",
              canonicalKey: mepBasic,
              ttlMs: MeituanCache.MEITUAN_MEP_ISSUE_NON_TERMINAL_TTL_MS,
            }),
          ),
        );
        assert.isTrue(
          Option.isNone(
            yield* cache.get({
              service: "requirements",
              kind: "mep_issue",
              canonicalKey: mepTransitions,
              ttlMs: MeituanCache.MEITUAN_MEP_ISSUE_NON_TERMINAL_TTL_MS,
            }),
          ),
        );
        yield* TestClock.adjust(MeituanCache.MEITUAN_MEP_ISSUE_NON_TERMINAL_TTL_MS);
        assert.isTrue(
          Option.isNone(
            yield* cache.get({
              service: "requirements",
              kind: "mep_issue",
              canonicalKey: mepBasic,
              ttlMs: MeituanCache.MEITUAN_MEP_ISSUE_NON_TERMINAL_TTL_MS,
            }),
          ),
        );

        const mepDoneKey = MeituanCache.meituanMepIssueCacheKey({
          scope: "100",
          id: "8",
          includeTransitions: false,
        });
        const mepTrackerLegacyKey = MeituanCache.meituanMepTrackerIssueCacheKey({
          scope: "100",
          id: "8",
        });
        const mepDoneTtl = (entry: MeituanCache.MeituanExternalStatusEntry) =>
          entry.state === "done" || entry.state === "closed"
            ? MeituanCache.MEITUAN_MEP_ISSUE_DONE_TTL_MS
            : MeituanCache.MEITUAN_MEP_ISSUE_NON_TERMINAL_TTL_MS;
        yield* cache.put({
          service: "requirements",
          kind: "mep_issue",
          canonicalKey: mepDoneKey,
          state: "done",
          isTerminal: false,
          payloadJson: "{}",
        });
        // Legacy rows written by older builds with is_terminal = 1 must still expire by TTL.
        yield* cache.put({
          service: "requirements",
          kind: "mep_tracker_issue",
          canonicalKey: mepTrackerLegacyKey,
          state: "closed",
          isTerminal: true,
          payloadJson: "{}",
        });
        yield* TestClock.adjust(MeituanCache.MEITUAN_MEP_ISSUE_DONE_TTL_MS - 1);
        assert.isTrue(
          Option.isSome(
            yield* cache.get({
              service: "requirements",
              kind: "mep_issue",
              canonicalKey: mepDoneKey,
              ttlMs: mepDoneTtl,
            }),
          ),
        );
        assert.isTrue(
          Option.isSome(
            yield* cache.get({
              service: "requirements",
              kind: "mep_tracker_issue",
              canonicalKey: mepTrackerLegacyKey,
              ttlMs: mepDoneTtl,
            }),
          ),
        );
        yield* TestClock.adjust(1);
        assert.isTrue(
          Option.isNone(
            yield* cache.get({
              service: "requirements",
              kind: "mep_issue",
              canonicalKey: mepDoneKey,
              ttlMs: mepDoneTtl,
            }),
          ),
        );
        assert.isTrue(
          Option.isNone(
            yield* cache.get({
              service: "requirements",
              kind: "mep_tracker_issue",
              canonicalKey: mepTrackerLegacyKey,
              ttlMs: mepDoneTtl,
            }),
          ),
        );

        yield* TestClock.adjust(Duration.days(30));
        const merged = noThrow(yield* read("merged", 0));
        assert.isTrue(merged.isTerminal);
        assert.strictEqual(merged.state, "merged");
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect(
    "throttles last_accessed_at updates for six hours and extends retention when touched",
    () => {
      const { layer } = makeTestLayer({ meituanIntegrationEnabled: true });
      return Effect.gen(function* () {
        const sql = yield* SqlClient.SqlClient;
        const cache = yield* MeituanCache.MeituanExternalStatusCache;
        const key = "touch";
        yield* cache.put({
          service: "sourceControl",
          kind: "pr",
          canonicalKey: key,
          state: "merged",
          isTerminal: true,
          payloadJson: "{}",
        });
        const lastAccessed = Effect.gen(function* () {
          const rows = yield* sql<{ readonly last_accessed_at: number }>`
          SELECT last_accessed_at FROM meituan_external_status_cache
          WHERE canonical_key = ${key}
        `;
          return rows[0]?.last_accessed_at;
        });
        const read = () =>
          cache.get({ service: "sourceControl", kind: "pr", canonicalKey: key, ttlMs: 0 });

        assert.strictEqual(yield* lastAccessed, 0);
        yield* TestClock.adjust(Duration.hours(5));
        assert.isTrue(Option.isSome(yield* read()));
        yield* TestClock.adjust(Duration.minutes(59));
        assert.isTrue(Option.isSome(yield* read()));
        assert.strictEqual(yield* lastAccessed, 0);

        yield* TestClock.adjust(Duration.minutes(1));
        assert.isTrue(Option.isSome(yield* read()));
        const sixHours = MeituanCache.MEITUAN_CACHE_TOUCH_INTERVAL_MS;
        assert.strictEqual(yield* lastAccessed, sixHours);
        assert.isTrue(Option.isSome(yield* read()));
        assert.strictEqual(yield* lastAccessed, sixHours);
        yield* TestClock.adjust(Duration.hours(5));
        assert.isTrue(Option.isSome(yield* read()));
        assert.strictEqual(yield* lastAccessed, sixHours);

        const eightyDays = Duration.toMillis(Duration.days(80));
        yield* TestClock.adjust(
          Duration.millis(eightyDays - Duration.toMillis(Duration.hours(11))),
        );
        assert.isTrue(Option.isSome(yield* read()));
        assert.strictEqual(yield* lastAccessed, eightyDays);

        yield* TestClock.adjust(Duration.days(40));
        const survivors = yield* sql<{ readonly canonical_key: string }>`
        SELECT canonical_key FROM meituan_external_status_cache
        WHERE canonical_key = ${key}
      `;
        assert.deepStrictEqual(survivors, [{ canonical_key: key }]);
        assert.isTrue(Option.isSome(yield* read()));
      }).pipe(Effect.provide(layer));
    },
  );

  it.effect("prunes entries whose last access is older than ninety days", () => {
    const { layer } = makeTestLayer({ meituanIntegrationEnabled: true });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cache = yield* MeituanCache.MeituanExternalStatusCache;
      yield* TestClock.adjust(Duration.hours(1));
      const now = Duration.toMillis(Duration.hours(1));
      for (const key of ["old", "boundary", "recent"]) {
        yield* cache.put({
          service: "sourceControl",
          kind: "pr",
          canonicalKey: key,
          state: "merged",
          isTerminal: true,
          payloadJson: "{}",
        });
      }
      yield* sql`
        UPDATE meituan_external_status_cache
        SET last_accessed_at = ${now - MeituanCache.MEITUAN_CACHE_RETENTION_MS - 1}
        WHERE canonical_key = 'old'
      `;
      yield* sql`
        UPDATE meituan_external_status_cache
        SET last_accessed_at = ${now - MeituanCache.MEITUAN_CACHE_RETENTION_MS}
        WHERE canonical_key = 'boundary'
      `;
      yield* sql`
        UPDATE meituan_external_status_cache
        SET last_accessed_at = ${now - MeituanCache.MEITUAN_CACHE_RETENTION_MS + 1}
        WHERE canonical_key = 'recent'
      `;

      assert.strictEqual(yield* cache.pruneStale(), 1);
      const rows = yield* sql<{ readonly canonical_key: string }>`
        SELECT canonical_key FROM meituan_external_status_cache ORDER BY canonical_key
      `;
      assert.deepStrictEqual(rows, [{ canonical_key: "boundary" }, { canonical_key: "recent" }]);
    }).pipe(Effect.provide(layer));
  });

  it.effect("runs the parked background prune five minutes after start and then daily", () => {
    const { layer } = makeTestLayer({ meituanIntegrationEnabled: true });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      yield* Effect.yieldNow;
      const insertStale = (now: number) =>
        sql`
          INSERT INTO meituan_external_status_cache (
            kind, canonical_key, state, is_terminal, payload_json, fetched_at, last_accessed_at
          ) VALUES (
            'pr', 'stale-0', 'merged', 1, '{}', 0,
            ${now - MeituanCache.MEITUAN_CACHE_RETENTION_MS - 1}
          )
        `;
      const countRows = Effect.gen(function* () {
        const rows = yield* sql<{ readonly count: number }>`
          SELECT COUNT(*) AS count FROM meituan_external_status_cache
        `;
        return rows[0]?.count;
      });

      yield* insertStale(0);
      yield* TestClock.adjust(Duration.minutes(4));
      assert.strictEqual(yield* countRows, 1);
      yield* TestClock.adjust(Duration.minutes(1));
      assert.strictEqual(yield* countRows, 0);

      yield* insertStale(Duration.toMillis(Duration.minutes(5)));
      yield* TestClock.adjust(Duration.subtract(Duration.days(1), Duration.minutes(1)));
      assert.strictEqual(yield* countRows, 1);
      yield* TestClock.adjust(Duration.minutes(1));
      assert.strictEqual(yield* countRows, 0);
    }).pipe(Effect.provide(layer));
  });

  it.effect("invalidates exact entries and non-terminal entries by kind", () => {
    const { layer } = makeTestLayer({ meituanIntegrationEnabled: true });
    return Effect.gen(function* () {
      const sql = yield* SqlClient.SqlClient;
      const cache = yield* MeituanCache.MeituanExternalStatusCache;
      const settings = yield* Settings.ServerSettingsService;
      const keys = Effect.gen(function* () {
        const rows = yield* sql<{ readonly canonical_key: string }>`
          SELECT canonical_key FROM meituan_external_status_cache ORDER BY canonical_key
        `;
        return rows.map((row) => row.canonical_key);
      });
      const put = (
        service: MeituanCache.MeituanCacheService,
        kind: MeituanCache.MeituanExternalStatusKind,
        canonicalKey: string,
        isTerminal: boolean,
      ) =>
        cache.put({
          service,
          kind,
          canonicalKey,
          state: isTerminal ? "merged" : "open",
          isTerminal,
          payloadJson: "{}",
        });

      yield* put("sourceControl", "pr", "a", true);
      yield* put("sourceControl", "pr", "b", false);
      yield* put("sourceControl", "pr", "c", true);
      yield* put("requirements", "mcm_plan", "plan", false);
      yield* cache.invalidate([{ kind: "pr", canonicalKey: "a" }]);
      assert.deepStrictEqual(yield* keys, ["b", "c", "plan"]);

      yield* cache.invalidateNonTerminal(["pr", "mcm_plan"]);
      assert.deepStrictEqual(yield* keys, ["c"]);

      const mepEntries = MeituanCache.meituanMepIssueInvalidationEntries("scope", "12");
      for (const entry of mepEntries) {
        yield* put("requirements", entry.kind, entry.canonicalKey, true);
      }
      assert.strictEqual((yield* keys).length, 4);
      yield* cache.invalidate([]);
      yield* cache.invalidateNonTerminal([]);
      assert.strictEqual((yield* keys).length, 4);
      yield* cache.invalidate(mepEntries);
      assert.deepStrictEqual(yield* keys, ["c"]);

      yield* put("sourceControl", "pr", "d", false);
      yield* settings.updateSettings({ meituanIntegrationEnabled: false });
      yield* cache.invalidate([
        { kind: "pr", canonicalKey: "c" },
        { kind: "pr", canonicalKey: "d" },
      ]);
      yield* cache.invalidateNonTerminal(["pr"]);
      assert.deepStrictEqual(yield* keys, ["c", "d"]);
    }).pipe(Effect.provide(layer));
  });
});

describe("Meituan cache keys and PR URL matching", () => {
  const devUrl = "https://dev.sankuai.com/code/repo-detail/SA/Web/pr/22/overview?codeArea=mcode";
  const gitUrl = "https://git.sankuai.com/projects/SA/repos/Web/pull-requests/22";

  it("matches canonical PR URLs across host variants, query strings, and fragments", () => {
    assert.isTrue(pullRequestUrlsMatch(devUrl, gitUrl));
    assert.isTrue(pullRequestUrlsMatch(devUrl, `${devUrl}#files`));
    assert.isTrue(pullRequestUrlsMatch("not a url", "not a url"));
    assert.isFalse(
      pullRequestUrlsMatch(
        devUrl,
        "https://dev.sankuai.com/code/repo-detail/SA/Web/pr/23/overview",
      ),
    );
    assert.isFalse(pullRequestUrlsMatch(devUrl, "not a url"));
    assert.strictEqual(canonicalPullRequestKeyFromUrl(devUrl)?.host, "git.sankuai.com");
    assert.strictEqual(canonicalPullRequestKeyFromUrl(devUrl)?.repository, "sa/web");
    assert.strictEqual(canonicalPullRequestKeyFromUrl(devUrl)?.number, 22);
    assert.isNull(canonicalPullRequestKeyFromUrl("not a url"));
  });

  it("matches a linked PR against URL variants", () => {
    const link: ThreadPullRequestLink = {
      host: "git.sankuai.com",
      repository: "sa/web",
      number: 22,
      url: devUrl,
      source: "manual",
      linkedAt: "2026-01-01T00:00:00.000Z",
      snapshot: null,
      stack: null,
    };
    assert.isTrue(pullRequestUrlMatchesLink(devUrl, link));
    assert.isTrue(pullRequestUrlMatchesLink(gitUrl, link));
    assert.isTrue(pullRequestUrlMatchesLink(`${gitUrl}?x=1`, link));
    assert.isFalse(
      pullRequestUrlMatchesLink(
        "https://dev.sankuai.com/code/repo-detail/SA/Web/pr/99/overview",
        link,
      ),
    );
    assert.isFalse(pullRequestUrlMatchesLink("not a url", link));
  });

  it("normalizes cache keys", () => {
    assert.strictEqual(
      MeituanCache.meituanPrCacheKey({
        host: " Git.Sankuai.com ",
        repository: " scm/SA/Web.git ",
        number: 22,
      }),
      "git.sankuai.com/sa/web#22",
    );
    assert.strictEqual(
      MeituanCache.meituanPrBranchCacheKey({
        repositoryKey: " Git.Sankuai.com/SA/Web ",
        branch: " Feature/Login ",
        headSha: " ABCDEF ",
      }),
      "git.sankuai.com/sa/web\0Feature/Login\0abcdef",
    );
    assert.strictEqual(MeituanCache.meituanMcmPlanCacheKey(" plan-1 "), "plan-1");
    assert.strictEqual(
      MeituanCache.meituanMepIssueCacheKey({
        scope: " 100 ",
        id: " 7 ",
        includeTransitions: true,
      }),
      "100:7:transitions",
    );
    assert.strictEqual(
      MeituanCache.meituanMepIssueCacheKey({
        scope: "100",
        id: "7",
        includeTransitions: false,
      }),
      "100:7:basic",
    );
    assert.strictEqual(
      MeituanCache.meituanMepTrackerIssueCacheKey({ scope: " 100 ", id: " 7 " }),
      "100:7",
    );
    assert.deepStrictEqual(MeituanCache.meituanMepIssueInvalidationEntries("100", "7"), [
      { kind: "mep_issue", canonicalKey: "100:7:basic" },
      { kind: "mep_issue", canonicalKey: "100:7:transitions" },
      { kind: "mep_tracker_issue", canonicalKey: "100:7" },
    ]);
  });
});
