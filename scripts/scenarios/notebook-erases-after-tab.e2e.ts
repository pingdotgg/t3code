import { expect } from "e2e";

import { test, WEB } from "./t2.ts";

test(
  "A notebook stream erases the old status after a tab",
  WEB,
  async ({ t2, app, screen, browser }) => {
    const notebook = {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: { language_info: { name: "python" } },
      cells: [
        {
          id: "status",
          cell_type: "code",
          source: [],
          metadata: {},
          execution_count: 1,
          outputs: [
            {
              output_type: "stream",
              name: "stdout",
              text: "Step\twaiting\u001b[9G\u001b[Kdone",
            },
          ],
        },
      ],
    };
    await t2.project("demo", { "results.ipynb": JSON.stringify(notebook) });
    await t2.open();
    await screen.getByTestId("composer-editor").waitFor();
    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("results.ipynb");
    await screen.getByRole("option", "results.ipynb", { exact: false }).tap();

    const output = screen.getByText(/^Step.*done$/);
    await output.waitFor();
    await app.screenshot("saved-notebook-status");
    expect(await output.textContent()).toMatch(/^Step\s+done$/);
  },
);
