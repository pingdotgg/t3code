import { assert, it } from "@effect/vitest";
import { KinOrgId, KinPersonId } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as SqlClient from "effect/sql/SqlClient";
import * as TestClock from "effect/testing/TestClock";

import { KinRefreshObserver } from "../chat/KinRefreshHub.ts";
import { DAY_MS } from "../durations.ts";
import * as KinEventQueue from "../lead/KinEventQueue.ts";
import { makeMigratedSqliteLayer } from "../persistence/migratedSqlite.testkit.ts";
import * as Work from "../work/KinRecords.ts";
import { emptyWorld, FakeGitHub } from "./fakeGitHub.ts";
import { KinGitHubApi } from "./GitHubWatch.ts";
import { checksAt, checksFollowUp, checksLine } from "./headChecks.ts";

const orgId = KinOrgId.make("invented-org");
const ownerId = KinPersonId.make("rhea");
const agentId = "engineering";
const repo = "tidewater/dispatch";
const sha = "1234567890";
const settings = `repos/${repo}/actions/permissions`;
const checksPath = `repos/${repo}/commits/${sha}/check-runs?per_page=100`;
const statusesPath = `repos/${repo}/commits/${sha}/status?per_page=100`;
const database = makeMigratedSqliteLayer();
const recordsLayer = Work.layer.pipe(
  Layer.provideMerge(KinEventQueue.layer),
  Layer.provide(Layer.succeed(KinRefreshObserver, { touch: () => Effect.void })),
  Layer.provideMerge(database),
);
const seed = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  const at = "2026-11-01T00:00:00Z";
  yield* sql`INSERT INTO kin_orgs VALUES (${orgId}, 'Tidewater Freight', ${at})`;
  yield* sql`INSERT INTO kin_people (person_id, org_id, handle, display_name, created_at)
    VALUES (${ownerId}, ${orgId}, 'rhea', 'Rhea', ${at})`;
  yield* sql`INSERT INTO kin_agents (agent_id, org_id, display_name, role, owner_person_id, created_at)
    VALUES (${agentId}, ${orgId}, 'Engineering', 'lead', ${ownerId}, ${at})`;
});

const ok = (body: unknown) => ({ status: 200, headers: {}, body, text: "" });
const run = (name: string, conclusion: string | null, status = "completed") => ({
  name,
  status,
  conclusion,
});
const none = { _tag: "none" } as const;
const running = { _tag: "running", done: 0, total: 1 } as const;
const tasks = Effect.gen(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql<{
    key: string;
    title: string;
    state: string;
    notes: string;
    owner: string;
    maker: string;
  }>`
    SELECT key, title, state, notes, owner_id AS owner, created_by_kind AS maker FROM kin_records
    WHERE org_id = ${orgId} AND origin_key = ${`checks-off:${repo}`}`;
});
const follow = (checks: typeof none | typeof running, repoName = repo) =>
  checksFollowUp({ orgId, agentId, repo: repoName, headSha: sha, checks });
const fakeApi = (actions: 403 | 404 | boolean) => {
  const github = new FakeGitHub(emptyWorld("rhea", 0));
  github.addRepo({ full_name: repo });
  return Layer.succeed(KinGitHubApi, {
    connected: () => Effect.succeed({ login: "rhea", orgs: ["tidewater"] }),
    call: ({ path }) =>
      Effect.sync(() => {
        if (path === settings)
          return typeof actions === "number"
            ? { ...ok({ enabled: false }), status: actions }
            : ok({ enabled: actions });
        return { ...github.handle("GET", path, {}, {}), text: "" };
      }),
  });
};

it.effect("done, running, none and unavailable map to their lines", () =>
  Effect.gen(function* () {
    for (const { answer, line } of [
      {
        answer: ok({ check_runs: [run("dispatch", "success"), run("unused", "skipped")] }),
        line: "Checks at 1234567: 1 passed.",
      },
      {
        answer: ok({
          check_runs: [
            run("dispatch", "success"),
            run("types", "timed_out"),
            run("unit", "failure"),
          ],
        }),
        line: "Checks at 1234567: 1 passed, 2 failed (types, unit).",
      },
      {
        answer: ok({ check_runs: [run("dispatch", "success"), run("unit", null, "in_progress")] }),
        line: "Checks at 1234567: 1 of 2 finished; this review didn't wait for the rest.",
      },
      {
        answer: ok({ check_runs: [run(`unit ${"x".repeat(100)}`, "failure")] }),
        line: `Checks at 1234567: 0 passed, 1 failed (unit ${"x".repeat(74)}…).`,
      },
      { answer: ok({ check_runs: [] }), line: "Checks at 1234567: none ran on this change." },
      ...[
        { ...ok({ check_runs: [] }), status: 403 },
        ok({ check_runs: [{ name: "dispatch" }] }),
        ok({ total_count: 101, check_runs: [run("dispatch", "success")] }),
      ].map((answer) => ({ answer, line: "Checks at 1234567: Avalon Flow couldn't read them." })),
    ]) {
      const result = yield* checksAt(orgId, repo, sha).pipe(
        Effect.provideService(KinGitHubApi, {
          connected: () => Effect.die("not needed to read checks"),
          call: ({ path }) =>
            Effect.sync(() => {
              assert.include([checksPath, statusesPath], path);
              return path === checksPath ? answer : ok({ total_count: 0, statuses: [] });
            }),
        }),
      );
      assert.strictEqual(checksLine(result, sha, true), line);
    }
    const capped = yield* checksAt(orgId, repo, sha).pipe(
      Effect.provideService(KinGitHubApi, {
        connected: () => Effect.die("not needed to read checks"),
        call: ({ path }) =>
          Effect.succeed(
            path === checksPath
              ? ok({
                  check_runs: Array.from({ length: 21 }, (_, i) => run(`test-${i}`, "failure")),
                })
              : ok({ total_count: 0, statuses: [] }),
          ),
      }),
    );
    assert(capped._tag === "done");
    assert.lengthOf(capped.failed, 20);
    assert.include(checksLine(capped, sha, true), "21 failed");
  }),
);

it.effect(
  "combines commit status contexts with check runs and fails closed on incomplete reads",
  () =>
    Effect.gen(function* () {
      const contexts = {
        total_count: 3,
        statuses: [
          { context: "deploy", state: "success" },
          { context: "dispatch", state: "failure" },
          { context: "integration", state: "error" },
        ],
      };
      const empty = ok({ check_runs: [] });
      for (const { runs, statuses, line } of [
        {
          runs: empty,
          statuses: ok(contexts),
          line: "Checks at 1234567: 1 passed, 2 failed (dispatch, integration).",
        },
        {
          runs: ok({ check_runs: [run("lint", "success")] }),
          statuses: ok(contexts),
          line: "Checks at 1234567: 2 passed, 2 failed (dispatch, integration).",
        },
        {
          runs: ok({ check_runs: [run("lint", "success")] }),
          statuses: ok({ total_count: 1, statuses: [{ context: "dispatch", state: "pending" }] }),
          line: "Checks at 1234567: 1 of 2 finished; this review didn't wait for the rest.",
        },
        ...[
          { runs: empty, statuses: { ...ok(contexts), status: 502 } },
          { runs: empty, statuses: { ...ok(contexts), truncated: true as const } },
          { runs: empty, statuses: ok({ ...contexts, total_count: 101 }) },
          {
            runs: empty,
            statuses: ok({ total_count: 1, statuses: [{ context: "dispatch", state: "unknown" }] }),
          },
          { runs: { ...empty, truncated: true as const }, statuses: ok(contexts) },
        ].map((result) => ({
          ...result,
          line: "Checks at 1234567: Avalon Flow couldn't read them.",
        })),
      ]) {
        const requested: string[] = [];
        const checks = yield* checksAt(orgId, repo, sha).pipe(
          Effect.provideService(KinGitHubApi, {
            connected: () => Effect.die("not needed to read checks"),
            call: ({ path }) =>
              Effect.sync(() => {
                requested.push(path);
                return path === checksPath ? runs : statuses;
              }),
          }),
        );
        assert.strictEqual(checksLine(checks, sha, true), line);
        assert.sameMembers(requested, [checksPath, statusesPath]);
      }
    }),
);

it.effect.each([403, 404] as const)("a %s on Actions is unknown, not disabled", (status) =>
  Effect.gen(function* () {
    yield* seed;
    assert.isTrue(yield* follow(none));
    assert.deepStrictEqual(yield* tasks, []);
  }).pipe(Effect.provide(Layer.merge(recordsLayer, fakeApi(status)))),
);

it.effect("eight days without checks opens one task, never for a repo with no checks seen", () =>
  Effect.gen(function* () {
    yield* seed;
    assert.isFalse(yield* follow(running));
    yield* TestClock.adjust(7 * DAY_MS);
    assert.isFalse(yield* follow(none));
    assert.deepStrictEqual(yield* tasks, []);
    yield* TestClock.adjust(DAY_MS);
    assert.isFalse(yield* follow(none));
    assert.isFalse(yield* follow(none, "Tidewater/Dispatch"));
    const [task] = yield* tasks;
    assert.include(task, {
      owner: ownerId,
      maker: "system",
      state: "open",
      title: `Checks are off on ${repo}: tests aren't running on changes`,
    });
    assert.lengthOf(yield* tasks, 1);
    const sql = yield* SqlClient.SqlClient;
    const links = yield* sql`SELECT target FROM kin_record_links WHERE org_id = ${orgId}`;
    assert.deepStrictEqual(links, [{ target: `https://github.com/${repo}/settings/actions` }]);
    assert.isTrue(yield* follow(none, "tidewater/notes"));
    const allWork = yield* sql`SELECT key FROM kin_records WHERE org_id = ${orgId}`;
    assert.lengthOf(allWork, 1);
  }).pipe(Effect.provide(Layer.merge(recordsLayer, fakeApi(true)))),
);

it.effect(
  "Actions disabled opens one task, checks close it, and a new outage reopens the same task",
  () =>
    Effect.gen(function* () {
      yield* seed;
      assert.isFalse(yield* follow(none));
      const [opened] = yield* tasks;
      assert.strictEqual(opened?.state, "open");
      yield* follow(running);
      assert.include((yield* tasks)[0], { state: "done", notes: "Checks ran again on 1234567." });
      yield* Effect.all([follow(none), follow(none, "Tidewater/Dispatch")], { concurrency: 2 });
      const [reopened] = yield* tasks;
      assert.include(reopened, { key: opened!.key, state: "open", owner: ownerId });
      assert.lengthOf(yield* tasks, 1);
    }).pipe(Effect.provide(Layer.merge(recordsLayer, fakeApi(false)))),
);

it.effect.each(["done", "dropped"] as const)("a person's %s task is not reopened", (state) =>
  Effect.gen(function* () {
    yield* seed;
    yield* follow(none);
    const [task] = yield* tasks;
    yield* (yield* Work.KinRecords).update(
      orgId,
      { actor: { _tag: "person", personId: ownerId }, via: "owner" },
      task!.key,
      { state, notes: "Set aside during the dispatch pilot." },
    );
    yield* follow(none);
    yield* follow(running);
    assert.lengthOf(yield* tasks, 1);
    assert.include((yield* tasks)[0], { state, notes: "Set aside during the dispatch pilot." });
  }).pipe(Effect.provide(Layer.merge(recordsLayer, fakeApi(false)))),
);
