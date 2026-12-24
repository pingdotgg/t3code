import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { startSecondServer } from "./second-server.ts";
import { runPromise, test, WEB } from "./t3.ts";

test(
  "Run on still lists a connected machine that cannot host threads without a project",
  WEB,
  async ({ t3, app, screen, browser }) => {
    // The app's own home is inside this Git checkout, so its server turns scratch off. The second
    // server's home is outside any repository, so it can host the thread.
    const home = await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.makeTempDirectory({ prefix: "t3-scenario-second-" }),
      ),
    );
    await t3.project("demo");
    const server = startSecondServer(app.baseUrl ?? "", home);
    try {
      const { host, token } = await server.ready;
      await t3.open();
      await screen.getByRole("textbox").fill("Plan the next change");
      const draftPath = new URL(await browser.url()).pathname;

      await app.open("/settings/connections");
      await screen.getByRole("button", "Add environment").tap();
      const dialog = screen.getByRole("dialog");
      await dialog.getByPlaceholder("backend.example.com").fill(host);
      await dialog.getByPlaceholder("PAIRCODE").fill(token);
      await dialog.getByRole("button", "Add environment").tap();
      await screen.getByRole("button", "List", { exact: true }).tap();
      await screen.getByRole("button", "More actions for Scenario").waitFor({ timeout: 60_000 });

      await app.open(draftPath);
      await screen.getByRole("button", "or start without a project").tap();
      await screen.getByRole("combobox", "No project", { exact: true }).waitFor();

      await app.screenshot("run-on-without-a-project");
      const runOn = screen.getByRole("combobox", "Run on", { exact: true });
      await expect(runOn).toBeVisible();
      await runOn.tap();
      await expect(screen.getByRole("option", /Scenario/)).toHaveCount(2);
      await expect(screen.getByRole("option", /is inside the Git repository/)).toHaveCount(1);
      await app.screenshot("run-on-options");
    } finally {
      await server.stop();
      await runPromise(
        Effect.flatMap(FileSystem.FileSystem, (fs) => fs.remove(home, { recursive: true })),
      );
    }
  },
);
