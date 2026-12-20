import { IssueTrackerKind } from "@t3tools/contracts";
import { expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as SqlClient from "effect/sql/SqlClient";
import * as Statement from "effect/sql/Statement";

import * as SqlitePersistence from "../persistence/Sqlite.ts";
import { listLinkedIssueThreads } from "./linkedThreads.ts";

const encodePayload = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

it.effect("finds every thread linked to exactly one issue, newest activity first", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const at = (day: number) => `2026-11-0${day}T00:00:00.000Z`;
    const issue = { tracker: "linear", host: "linear.app", scope: "eng", key: "ENG-7" };
    const fixtures = [
      { id: "older", day: 1, issues: [{ ...issue, key: "eng-7" }, issue] },
      { id: "newer", day: 2, issues: [{ ...issue, key: "ENG-8" }, issue] },
      { id: "settled", day: 3, issues: [issue], payload: { settledOverride: "settled" } },
      { id: "archived", day: 4, issues: [issue], archived: true },
      { id: "deleted", day: 5, issues: [issue], deleted: true },
      { id: "side-chat", day: 5, issues: [issue], payload: { lineage: { sideChat: true } } },
      { id: "other-key", day: 5, issues: [{ ...issue, key: "ENG-70" }] },
      { id: "other-scope", day: 5, issues: [{ ...issue, scope: "design" }] },
      { id: "other-tracker", day: 5, issues: [{ ...issue, tracker: "github" }] },
      { id: "unlinked", day: 5, issues: [] },
    ];
    for (const fixture of fixtures) {
      const payload = yield* encodePayload({ ...fixture.payload, issues: fixture.issues });
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          ${fixture.id}, 'project-1', ${fixture.id}, 'codex', 'full-access', 'default',
          ${at(1)}, ${at(fixture.day)}, ${fixture.archived ? at(fixture.day) : null},
          ${fixture.deleted ? at(fixture.day) : null}, ${payload}
        )
      `;
    }

    const statements: Array<readonly [string, ReadonlyArray<unknown>]> = [];
    const result = yield* listLinkedIssueThreads({
      tracker: IssueTrackerKind.make("linear"),
      host: "Linear.app",
      scope: "ENG",
      key: "ENG-7",
    }).pipe(
      Effect.provideService(Statement.CurrentTransformer, (statement) => {
        statements.push(statement.compile());
        return Effect.succeed(statement);
      }),
    );
    expect(result.threads.map((thread) => [thread.id, thread.settled, thread.archivedAt])).toEqual([
      ["archived", false, at(4)],
      ["settled", true, null],
      ["newer", false, null],
      ["older", false, null],
    ]);
    expect(statements).toHaveLength(1);
    const [query, params] = statements[0]!;
    const plan = (yield* sql.unsafe<{ readonly detail: string }>(
      `EXPLAIN QUERY PLAN ${query}`,
      params,
    ))
      .map((row) => row.detail)
      .join("\n");
    expect(plan).toContain("orchestration_v2_projection_threads_issues_idx");
    expect(plan).not.toContain("TEMP B-TREE");
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);

it.effect("finds threads by a non-ASCII key in any letter case", () =>
  Effect.gen(function* () {
    const sql = yield* SqlClient.SqlClient;
    const issue = { tracker: "linear", host: "linear.app", scope: "eng", key: "ÄB-1" };
    const fixtures = [
      { id: "lowercase", day: 1, key: "äb-1" },
      { id: "mixed", day: 2, key: "Äb-1" },
      { id: "umlaut", day: 3, key: "ÄB-1" },
    ];
    for (const fixture of fixtures) {
      const payload = yield* encodePayload({ issues: [{ ...issue, key: fixture.key }] });
      yield* sql`
        INSERT INTO orchestration_v2_projection_threads (
          thread_id, project_id, title, default_provider, runtime_mode, interaction_mode,
          created_at, updated_at, archived_at, deleted_at, payload_json
        ) VALUES (
          ${fixture.id}, 'project-1', ${fixture.id}, 'codex', 'full-access', 'default',
          '2026-11-01T00:00:00.000Z', ${`2026-11-0${fixture.day}T00:00:00.000Z`}, null, null,
          ${payload}
        )
      `;
    }

    for (const key of ["ÄB-1", "äb-1", "äB-1"]) {
      const result = yield* listLinkedIssueThreads({
        ...issue,
        key,
        tracker: IssueTrackerKind.make("linear"),
      });
      expect(result.threads.map((thread) => thread.id)).toEqual(["umlaut", "mixed", "lowercase"]);
    }
  }).pipe(Effect.provide(SqlitePersistence.layerMemory)),
);
