import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { runPromise, test, WEB } from "./t3.ts";

test(
  "The latest turn leaves out edits made while the thread was idle",
  WEB,
  async ({ t3, app, browser, screen }) => {
    const project = await t3.project("demo", { "notes.txt": "Original\n" });
    const thread = await t3.thread({ project, title: "Answer a question", messages: ["First"] });
    await t3.open(thread);
    await screen.getByRole("button", "Toggle right panel").tap();
    await screen.getByText("Diff", { exact: true }).tap();
    const scope = screen.getByRole("button", /^Diff scope:/);
    // Listed once its checkpoint exists, so the edit below lands between the two turns.
    await scope.tap();
    await screen.getByRole("menuitemradio", "Latest turn", { exact: true }).waitFor();
    await browser.keyboard.press("Escape");

    await runPromise(
      Effect.flatMap(FileSystem.FileSystem, (fs) =>
        fs.writeFileString(`${project}/notes.txt`, "Edited by hand\n"),
      ),
    );
    // The replayed answer uses no tools, so this turn edits nothing.
    const composer = screen.getByRole("textbox");
    await composer.fill("Second");
    await composer.press("Enter");
    await screen.getByText("second fixture turn complete", { exact: false }).waitFor();
    await scope.tap();
    await screen.getByRole("menuitem", "Turn", { exact: true }).tap();
    await screen.getByRole("menuitemradio", /^Turn 2\b/).tap();
    await screen.getByRole("button", "Diff scope: Latest turn", { exact: true }).waitFor();

    const edited = screen.getByRole("button", /^(Expand|Collapse) notes\.txt$/);
    const empty = screen.getByText("No net changes in this selection.", { exact: true });
    await edited.or(empty).first().waitFor();
    await app.screenshot("latest-turn-after-an-edit-by-hand");
    await expect(empty).toBeVisible();
  },
);
