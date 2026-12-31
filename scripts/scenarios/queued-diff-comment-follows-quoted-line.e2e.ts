/// <reference lib="dom" />
import { expect } from "e2e";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { runPromise, test, WEB } from "./dume.ts";

test(
  "A queued diff comment stays on the line it quotes after the diff refreshes",
  WEB,
  async ({ dume, app, browser, screen }) => {
    await browser.setViewport({ width: 1440, height: 1000 });
    const lines = ["line one", "line two", "line three", "line four", "line five"];
    const write = (inserted: ReadonlyArray<string>) =>
      runPromise(
        Effect.flatMap(FileSystem.FileSystem, (fs) =>
          fs.writeFileString(
            `${project}/notes.txt`,
            [...lines.slice(0, 3), ...inserted, ...lines.slice(3)].join("\n") + "\n",
          ),
        ),
      );
    const project = await dume.project("demo", { "notes.txt": lines.join("\n") + "\n" });
    const thread = await dume.thread({ project, title: "Review notes", messages: ["Start"] });
    await write(["QUOTED ADDITION"]);

    await dume.open(thread);
    await screen.getByRole("button", "Toggle right panel").tap();
    await screen.getByText("Diff", { exact: true }).tap();
    await screen.getByRole("button", "Expand notes.txt").tap();

    // The diff viewer puts the gutters and the comment control in a shadow root.
    const point = (selector: string) =>
      browser.evaluate((selector) => {
        const element = document
          .querySelector("diffs-container")
          ?.shadowRoot?.querySelector(selector);
        const box = element?.getBoundingClientRect();
        return box?.width && box.height
          ? { x: box.x + box.width / 2, y: box.y + box.height / 2 }
          : null;
      }, selector);
    const addedLine = '[data-column-number="4"][data-line-type="change-addition"]';
    await expect.poll(() => point(addedLine)).not.toBeNull();
    const line = await point(addedLine);
    if (!line) throw new Error("The added line must be visible");
    await browser.mouse.move(line.x, line.y);
    await expect.poll(() => point("[data-utility-button]")).not.toBeNull();
    const control = await point("[data-utility-button]");
    if (!control) throw new Error("The diff comment control is unavailable");
    await browser.mouse.move(control.x, control.y);
    await browser.mouse.down();
    await browser.mouse.up();

    await browser.locator('textarea[aria-label^="Comment on lines"]').focus();
    await browser.keyboard.type("REVIEW NOTE about QUOTED ADDITION");
    await screen.getByRole("button", "Comment").tap();

    // Each annotation is slotted next to its line as `annotation-<side>-<line>`.
    const noteSlot = () =>
      browser.evaluate(() =>
        Array.from(document.querySelectorAll("diffs-container [slot]"))
          .filter((element) => element.textContent?.includes("REVIEW NOTE"))
          .map((element) => element.getAttribute("slot"))
          .join(","),
      );
    await expect.poll(noteSlot).toBe("annotation-additions-4");

    await write(["INSERTED ABOVE", "QUOTED ADDITION"]);
    await screen.getByRole("button", "Refresh diff").tap();
    await expect
      .poll(() => point('[data-column-number="5"][data-line-type="change-addition"]'))
      .not.toBeNull();
    await expect.poll(noteSlot).toBe("annotation-additions-5");
    const chip = () =>
      browser.evaluate(() => /notes\.txt L\d+/.exec(document.body.innerText)?.[0] ?? null);
    await app.screenshot("after-refresh");
    await expect.poll(chip).toBe("notes.txt L5");
  },
);
