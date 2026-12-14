import * as Effect from "effect/Effect";
import * as Migrator from "effect/sql/Migrator";
import * as SqlClient from "effect/sql/SqlClient";

import PullRequestFilesViewed from "./Migrations/053_PullRequestFilesViewed.ts";
import AutoSettleDisabledAt from "./Migrations/054_ProjectionThreadsAutoSettleDisabledAt.ts";
import DropUnusedNodeAndTurnItemIndexes from "./Migrations/136_DropUnusedNodeAndTurnItemIndexes.ts";
import EffectClaimIndex from "./Migrations/137_EffectClaimIndex.ts";
import ActiveShellIndexDelegatedFrom from "./Migrations/138_ActiveShellIndexDelegatedFrom.ts";
import LimitRecoveryWakeIndex from "./Migrations/140_LimitRecoveryWakeIndex.ts";

type MigrationRow = { readonly id: number; readonly name: string };

// Drafts of the remote launch table ran it at 136, 137, 138 or 140, ids main later gave these.
// No draft shipped it at 139 or 141, so those histories stay refused.
const draftLaunchIds = new Map([
  [136, { name: "DropUnusedNodeAndTurnItemIndexes", migration: DropUnusedNodeAndTurnItemIndexes }],
  [137, { name: "EffectClaimIndex", migration: EffectClaimIndex }],
  [138, { name: "ActiveShellIndexDelegatedFrom", migration: ActiveShellIndexDelegatedFrom }],
  [140, { name: "LimitRecoveryWakeIndex", migration: LimitRecoveryWakeIndex }],
]);

// Only known preview histories can move. Unexpected later migrations still block startup.
function v2PreviewId(history: ReadonlyArray<MigrationRow>): number | "invalid" | undefined {
  const later = history.filter((row) => row.id >= 53);
  const legacy = later.find(
    (row) => row.name === "OrchestrationV2" && (row.id === 53 || row.id === 54),
  );
  if (!legacy) {
    const last = later.at(-1);
    return last?.name === "PeerDelegationLaunches" && draftLaunchIds.has(last.id)
      ? last.id
      : undefined;
  }
  const valid = later.every(
    (row) =>
      row === legacy ||
      (legacy.id === 54 &&
        ((row.id === 53 && row.name === "PullRequestFilesViewed") ||
          (row.id === 55 && row.name === "RemoveRedundantProjectionIndexes"))),
  );
  return valid ? legacy.id : "invalid";
}

/** The history as startup's preview reconciliation leaves it, or null when startup rejects it. */
export function reconciledV2PreviewHistory(
  history: ReadonlyArray<MigrationRow>,
  throughId: number,
): ReadonlyArray<MigrationRow> | null {
  const previewId = v2PreviewId(history);
  if (previewId === undefined) return history;
  if (previewId === "invalid") return null;
  const draft = draftLaunchIds.get(previewId);
  if (draft !== undefined) {
    return throughId < previewId
      ? history
      : [...history.slice(0, -1), { id: previewId, name: draft.name }];
  }
  return [
    ...history.filter((row) => row.id < 53),
    { id: 53, name: "PullRequestFilesViewed" },
    { id: 54, name: "ProjectionThreadsAutoSettleDisabledAt" },
    { id: 55, name: "OrchestrationV2" },
    ...(history.some((row) => row.id === 55)
      ? [{ id: 56, name: "RemoveRedundantProjectionIndexes" }]
      : []),
  ];
}

export const reconcileV2PreviewMigration = Effect.fn("reconcileV2PreviewMigration")(function* () {
  const sql = yield* SqlClient.SqlClient;
  return yield* sql.withTransaction(
    Effect.gen(function* () {
      const tables = yield* sql`
        SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'effect_sql_migrations'
      `;
      if (tables.length === 0) return [];
      const history = yield* sql<{ readonly migration_id: number; readonly name: string }>`
        SELECT migration_id, name FROM effect_sql_migrations WHERE migration_id >= 53 ORDER BY migration_id
      `;
      const previewId = v2PreviewId(
        history.map((row) => ({ id: row.migration_id, name: row.name })),
      );
      if (previewId === undefined) return [];
      if (previewId === "invalid") {
        return yield* new Migrator.MigrationError({
          kind: "BadState",
          message: "Cannot upgrade V2 preview with unexpected later migrations.",
        });
      }
      const executed: Array<readonly [number, string]> = [];
      const draft = draftLaunchIds.get(previewId);
      if (draft !== undefined) {
        // Apply main's migration for the draft's id atomically with the history correction.
        // The idempotent 142 then keeps the existing launch rows.
        yield* draft.migration;
        yield* sql`UPDATE effect_sql_migrations SET name = ${draft.name}
          WHERE migration_id = ${previewId} AND name = 'PeerDelegationLaunches'`;
        executed.push([previewId, draft.name]);
        return executed;
      }
      if (previewId === 53) {
        yield* PullRequestFilesViewed;
        executed.push([53, "PullRequestFilesViewed"]);
      }
      yield* AutoSettleDisabledAt;
      executed.push([54, "ProjectionThreadsAutoSettleDisabledAt"]);
      // Move the later entry first to avoid a primary-key collision.
      yield* sql`UPDATE effect_sql_migrations SET migration_id = 56 WHERE migration_id = 55 AND name = 'RemoveRedundantProjectionIndexes'`;
      yield* sql`UPDATE effect_sql_migrations SET migration_id = 55 WHERE migration_id = ${previewId} AND name = 'OrchestrationV2'`;
      if (previewId === 53) {
        yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (53, 'PullRequestFilesViewed')`;
      }
      yield* sql`INSERT INTO effect_sql_migrations (migration_id, name) VALUES (54, 'ProjectionThreadsAutoSettleDisabledAt')`;
      return executed;
    }),
  );
});
