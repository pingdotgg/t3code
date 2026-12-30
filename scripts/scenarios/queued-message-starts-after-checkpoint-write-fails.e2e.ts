import * as NodeSqlite from "node:sqlite";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { DUME_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./dume.ts";

test(
  "A queued message starts after checkpoint storage gives up",
  WEB,
  async ({ dume, app, screen }) => {
    const updateRuntimeMode = (mode: "approval-required" | "full-access") =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(DUME_HOME, app.baseUrl);
          yield* client["server.updateSettings"]({ patch: { defaultRuntimeMode: mode } });
        }).pipe(Effect.scoped),
      );
    await updateRuntimeMode("approval-required");
    try {
      const project = await dume.project("checkpoint-storage-failure");
      const thread = await dume.thread({
        project,
        title: "Follow-up after a checkpoint failure",
        messages: ["Change the file"],
        model: "approval",
      });
      await runPromise(
        makeState(DUME_HOME).cli(["thread", "send", thread.threadId, "Review the change"]),
      );
      await dume.open(thread);
      const queued = screen.getByRole("button", "Edit queued message");
      await queued.waitFor();

      const databasePath = await runPromise(
        Effect.map(Path.Path, (path) => path.join(DUME_HOME, "userdata", "statev2.sqlite")),
      );
      using db = new NodeSqlite.DatabaseSync(databasePath);
      db.exec(`
        CREATE TRIGGER reject_first_turn_checkpoint
        BEFORE INSERT ON orchestration_v2_projection_checkpoints
        WHEN NEW.app_run_ordinal = 1 AND NEW.thread_id = '${thread.threadId.replaceAll("'", "''")}'
        BEGIN SELECT RAISE(ABORT, 'Could not write checkpoint'); END;
      `);
      try {
        const capture = db.prepare(`
          SELECT status FROM orchestration_v2_effect_outbox
          WHERE thread_id = ? AND effect_type = 'checkpoint.capture'
          ORDER BY created_at LIMIT 1
        `);
        await screen.getByRole("button", "Approve", { exact: true }).tap();
        await expect.poll(() => capture.get(thread.threadId)?.status).toBe("failed");
        try {
          await expect(queued).toHaveCount(0);
          const followUp = db.prepare(`
            SELECT status FROM orchestration_v2_projection_runs
            WHERE thread_id = ? AND ordinal = 2
          `);
          await expect
            .poll(() => {
              const status = followUp.get(thread.threadId)?.status;
              return status !== undefined && status !== "queued" && status !== "cancelled";
            })
            .toBe(true);
        } finally {
          await app.screenshot("queued-follow-up-after-checkpoint-failure");
        }
      } finally {
        db.exec("DROP TRIGGER reject_first_turn_checkpoint");
      }
    } finally {
      await updateRuntimeMode("full-access");
    }
  },
);
