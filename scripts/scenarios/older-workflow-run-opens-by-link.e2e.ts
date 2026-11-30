// @effect-diagnostics nodeBuiltinImport:off - Seed persisted run history in the isolated scenario database.
import * as NodeSqlite from "node:sqlite";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { rpcClient, runPromise, test, WEB } from "./t3.ts";

const RUN_ID = "older-workflow-run-scenario-0";
const RUN_TITLE = "Publish the June release notes";

test("A saved link opens an older workflow run", WEB, async ({ t3, app, screen }) => {
  await t3.project("demo");
  const workflowsOn = (on: boolean) =>
    runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["server.updateSettings"]({ patch: { workflowsEnabled: on } });
      }).pipe(Effect.scoped),
    );
  const dbPath = await runPromise(
    Effect.map(Path.Path, (path) => path.join(T3_HOME, "userdata", "statev2.sqlite")),
  );
  const db = new NodeSqlite.DatabaseSync(dbPath);
  try {
    db.prepare(`
      WITH RECURSIVE history(n) AS (
        SELECT 0 UNION ALL SELECT n + 1 FROM history WHERE n < 500
      )
      INSERT INTO workflow_runs (
        run_id, workflow, version, engine_tag, idempotency_key, title, status,
        started_at, updated_at, ended_at, engine_pruned_at
      )
      SELECT 'older-workflow-run-scenario-' || n, 'publish-notes', 1, 'publish-notes@1',
        'release-' || n, CASE WHEN n = 0 THEN ? ELSE 'Later release ' || n END, 'completed',
        CASE WHEN n = 0 THEN '2026-06-01T10:00:00.000Z' ELSE '2026-07-01T10:00:00.000Z' END,
        '2026-07-01T10:01:00.000Z', '2026-07-01T10:01:00.000Z', '2026-07-02T10:00:00.000Z'
      FROM history
    `).run(RUN_TITLE);
    await workflowsOn(true);
    await runPromise(
      Effect.gen(function* () {
        const client = yield* rpcClient(T3_HOME, app.baseUrl ?? "");
        yield* client["workflows.get"]({ runId: RUN_ID });
      }).pipe(Effect.scoped),
    );
    await t3.open(`/workflows?run=${RUN_ID}`);
    await screen.getByRole("navigation", "Workflow runs").waitFor();
    await app.screenshot("older-run-opened-from-link");
    await expect(screen.getByRole("heading", RUN_TITLE)).toBeVisible();
  } finally {
    db.exec("DELETE FROM workflow_runs WHERE run_id GLOB 'older-workflow-run-scenario-*'");
    db.close();
    await workflowsOn(false);
  }
});
