import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test("Saved notebook progress clears", WEB, async ({ t3, app, browser, screen }) => {
  const notebook = {
    nbformat: 4,
    nbformat_minor: 5,
    metadata: {},
    cells: [
      {
        id: "progress",
        cell_type: "code",
        source: [],
        metadata: {},
        execution_count: 1,
        outputs: [
          {
            output_type: "stream",
            name: "stdout",
            text: "Processing…\r\u001b[2KDone",
          },
        ],
      },
    ],
  };
  const project = await t3.project("demo", { "progress.ipynb": JSON.stringify(notebook) });
  const thread = await t3.thread({ project, title: "Check progress", messages: ["Start"] });
  await t3.open(thread);
  await screen.getByText("fixture turn complete", { exact: false }).waitFor();
  await browser.keyboard.press("Control+p");
  await screen.getByPlaceholder("Search files…").fill("progress.ipynb");
  await screen.getByRole("option", "progress.ipynb", { exact: false }).tap();

  const progress = screen.getByText(/^Done/);
  await progress.waitFor();
  await app.screenshot("saved-progress");
  await expect(progress).toHaveText("Done");
});
