import * as NodeSqlite from "node:sqlite";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A queued message being edited waits for the edit when the turn ends",
  WEB,
  async ({ t3, app, screen }) => {
    const updateRuntimeMode = (mode: "approval-required" | "full-access") =>
      runPromise(
        Effect.gen(function* () {
          const client = yield* rpcClient(T3_HOME, app.baseUrl);
          yield* client["server.updateSettings"]({ patch: { defaultRuntimeMode: mode } });
        }).pipe(Effect.scoped),
      );
    // Supervised mode makes the approval recording wait for an answer, which keeps the turn running.
    await updateRuntimeMode("approval-required");
    try {
      const project = await t3.project("queued-edit-hold");
      const thread = await t3.thread({
        project,
        title: "Edit while the turn ends",
        messages: ["Change the file"],
        model: "approval",
      });
      await runPromise(
        makeState(T3_HOME).cli(["thread", "send", thread.threadId, "Queued message"]),
      );
      await t3.open(thread);
      const editQueued = screen.getByRole("button", "Edit queued message");
      await expect(editQueued).toBeEnabled({ timeout: 60_000 });
      await editQueued.tap();
      await screen.getByRole("textbox").fill("Edited queued message");

      const databasePath = await runPromise(
        Effect.map(Path.Path, (path) => path.join(T3_HOME, "userdata", "statev2.sqlite")),
      );
      using db = new NodeSqlite.DatabaseSync(databasePath);
      const runStatus = db.prepare(`
        SELECT status FROM orchestration_v2_projection_runs WHERE thread_id = ? AND ordinal = ?
      `);
      const capture = db.prepare(`
        SELECT status FROM orchestration_v2_effect_outbox
        WHERE thread_id = ? AND effect_type = 'checkpoint.capture'
        ORDER BY created_at LIMIT 1
      `);
      await screen.getByRole("button", "Approve", { exact: true }).tap();
      await expect.poll(() => runStatus.get(thread.threadId, 1)?.status).toBe("completed");
      // The queue advances once the turn-end checkpoint capture settles.
      await expect
        .poll(() => capture.get(thread.threadId)?.status)
        .toMatch(/^(succeeded|failed)$/u);
      try {
        expect(runStatus.get(thread.threadId, 2)?.status).toBe("queued");
        await expect(screen.getByText("Editing in the composer")).toBeVisible();
      } finally {
        await app.screenshot("turn-ended-during-queued-edit");
      }

      await screen.getByRole("button", "Update queued message", { exact: false }).tap();
      await expect(screen.getByText("Edited queued message", { exact: true })).toBeVisible();
      await expect(screen.getByText("Queued message", { exact: true })).toHaveCount(0);
      await app.screenshot("saved-edit-sent");
    } finally {
      await updateRuntimeMode("full-access");
    }
  },
);
