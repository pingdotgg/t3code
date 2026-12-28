import * as NodeSqlite from "node:sqlite";
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as Path from "effect/Path";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, rpcClient, runPromise, test, WEB } from "./t3.ts";

test(
  "A queued message being edited waits for the edit when the turn ends",
  WEB,
  async ({ t3, app, screen, browser }) => {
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
      // The edit opens once the server holds the message.
      await expect(screen.getByText("Editing in the composer")).toBeVisible();
      await screen.getByRole("textbox").fill("Edited queued message");

      await screen.getByRole("button", "Approve", { exact: true }).tap();
      await expect(screen.getByText("Agent is ready, waiting for your edit")).toBeVisible({
        timeout: 60_000,
      });
      await app.screenshot("turn-ended-during-queued-edit");

      // Enter saves the edit; the queued message must not have been sent with its old text.
      await screen.getByRole("textbox").tap();
      await browser.keyboard.press("Enter");
      // The edited message's own turn asks for approval.
      await expect(screen.getByRole("button", "Approve", { exact: true })).toBeVisible({
        timeout: 60_000,
      });
      const databasePath = await runPromise(
        Effect.map(Path.Path, (path) => path.join(T3_HOME, "userdata", "statev2.sqlite")),
      );
      using db = new NodeSqlite.DatabaseSync(databasePath, { readOnly: true });
      const userTexts = db
        .prepare(`
          SELECT json_extract(payload_json, '$.text') AS text
          FROM orchestration_v2_projection_messages
          WHERE thread_id = ? AND role = 'user' ORDER BY created_at
        `)
        .all(thread.threadId);
      expect(userTexts.map((row) => row.text)).toEqual([
        "Change the file",
        "Edited queued message",
      ]);
      await app.screenshot("saved-edit-sent");
    } finally {
      await updateRuntimeMode("full-access");
    }
  },
);
