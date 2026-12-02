import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";

import { MOBILE, MOBILE_T3_HOME } from "../e2e.config.ts";
import { makeState, runPromise } from "./t3.ts";
import { IOS, test } from "./t3-mobile.ts";

const SettingsJson = Schema.fromJsonString(Schema.Record(Schema.String, Schema.Unknown));
const decodeSettings = Schema.decodeEffect(SettingsJson);
const encodeSettings = Schema.encodeEffect(SettingsJson);

const threadRuntimeSettings = Effect.gen(function* () {
  const fs = yield* FileSystem.FileSystem;
  const settingsPath = (yield* Path.Path).join(MOBILE_T3_HOME, "userdata/settings.json");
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
  "The iOS app does not send a queued message being edited when the running turn ends",
  IOS,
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
      const { cli } = makeState(MOBILE_T3_HOME, { T3CODE_PORT: String(MOBILE.serverPort) });
      await runPromise(cli(["thread", "send", thread.threadId, "Queued message"]));
      // A local simulator keeps the last run's pairing.
      await app.clearState().catch(() => {});
      await t3.open();

      await screen.getByText("Waiting work", { exact: false }).first().tap({ timeout: 120_000 });
      await screen.getByRole("button", "Open queue, 1 message").tap({ timeout: 60_000 });
      await screen.getByRole("button", "Queued message").tap();
      const composer = screen.getByRole("textbox", "Ask anything");
      await expect(composer).toHaveText("Queued message", { timeout: 30_000 });
      await composer.fill("Queued message with more detail");

      await screen.getByRole("button", "Allow once").tap();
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
      await expect(composer).toHaveText("Queued message with more detail");
    } finally {
      await runPromise(settings.restore);
    }
  },
);
