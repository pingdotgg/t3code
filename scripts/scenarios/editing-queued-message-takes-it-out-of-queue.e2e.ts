import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { T3_HOME } from "../e2e.config.ts";
import { makeState, runPromise, test, WEB } from "./t3.ts";

const SettingsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeSettings = Schema.decodeEffect(SettingsJson);
const encodeSettings = Schema.encodeEffect(SettingsJson);

const threadRuntimeSettings = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const settingsPath = (yield* Path.Path).join(T3_HOME, "userdata/settings.json");
  const original = yield* fs.readFileString(settingsPath);
  const settings = yield* decodeSettings(original);
  return {
    supervise: fs.writeFileString(
      settingsPath,
      yield* encodeSettings({ ...settings, defaultRuntimeMode: "approval-required" }),
    ),
    restore: fs.writeFileString(settingsPath, original),
  };
});

const ACTIVE = new Set(["preparing", "queued", "starting", "running", "waiting"]);

test(
  "A queued message being edited is not sent when the running turn ends",
  WEB,
  async ({ t3, app, screen }) => {
    const settings = await runPromise(threadRuntimeSettings);
    try {
      // Supervised mode makes the approval recording wait for an answer, which holds its turn open.
      await runPromise(settings.supervise);
      const project = await t3.project("demo");
      const thread = await t3.thread({
        project,
        title: "Waiting work",
        messages: ["Change the file"],
        model: "approval",
      });
      const { cli } = makeState(T3_HOME);
      await runPromise(cli(["thread", "send", thread.threadId, "Queued message"]));
      await t3.open(thread);

      await screen.getByRole("button", "Edit queued message").tap();
      const composer = screen.getByRole("textbox");
      await expect(composer).toContainText("Queued message");
      await composer.press("End");
      await composer.pressSequentially(" with more detail");

      await screen.getByRole("button", "Approve", { exact: true }).tap();
      await expect
        .poll(
          async () => {
            const shown = await runPromise(cli(["thread", "show", thread.threadId, "--json"]));
            const result = JSON.parse(shown.stdout) as {
              thread: { status: string };
              messages: Array<{ role: string; text: string }>;
            };
            if (result.messages.some((message) => message.text.startsWith("Queued message")))
              return "sent";
            return ACTIVE.has(result.thread.status) ? null : "not sent";
          },
          { timeout: 60_000 },
        )
        .toBe("not sent");
      await app.screenshot("turn-ended-during-edit");
      await expect(composer).toContainText("Queued message with more detail");
    } finally {
      await runPromise(settings.restore);
    }
  },
);
