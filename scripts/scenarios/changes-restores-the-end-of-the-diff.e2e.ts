/// <reference lib="dom" />
import { expect } from "e2e";
import * as FileSystem from "effect/FileSystem";

import { runPromise, test, WEB } from "./dume.ts";

test("Changes restores the end of the diff", WEB, async ({ dume, app, browser, screen }) => {
  const lines = (label: string) =>
    Array.from({ length: 100 }, (_, index) => `${label} line ${index + 1}\n`).join("");
  const project = await dume.project("demo", { "notes.txt": lines("Original") });
  const thread = await dume.thread({ project, title: "Read a long diff", messages: ["Start"] });
  await runPromise(
    FileSystem.FileSystem.use((fs) => fs.writeFileString(`${project}/notes.txt`, lines("Changed"))),
  );

  await dume.open(thread);
  await screen.getByRole("button", "Toggle right panel").tap();
  await screen.getByText("Diff", { exact: true }).tap();
  await screen.getByRole("button", "Expand notes.txt").tap();

  const position = (goToEnd = false) =>
    browser.evaluate((goToEnd) => {
      const view = document.querySelector<HTMLElement>(".diff-render-surface");
      if (!view) return null;
      if (goToEnd) view.scrollTop = view.scrollHeight;
      return { top: view.scrollTop, end: view.scrollHeight - view.clientHeight };
    }, goToEnd);
  await expect.poll(async () => (await position())?.end ?? 0).toBeGreaterThan(500);
  await position(true);
  await expect
    .poll(async () => {
      const scroll = await position();
      return scroll && scroll.end - scroll.top;
    })
    .toBe(0);

  await screen.getByRole("button", "Diff scope: Changes").tap();
  await screen.getByRole("menuitemradio", "Uncommitted", { exact: true }).tap();
  await screen.getByRole("button", "Expand notes.txt").waitFor();
  await screen.getByRole("button", "Diff scope: Uncommitted").tap();
  await screen.getByRole("menuitemradio", "Changes", { exact: true }).tap();
  await screen.getByRole("button", "Collapse notes.txt").waitFor();
  await expect.poll(async () => (await position())?.top ?? 0).toBeGreaterThan(500);

  await app.screenshot("changes-reopened-at-the-end");
  const restored = await position();
  expect(restored && restored.end - restored.top).toBe(0);
});
