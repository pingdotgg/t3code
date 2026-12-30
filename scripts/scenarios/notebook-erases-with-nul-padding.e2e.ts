import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "A notebook stream erases the old status when the erase sequence contains NUL padding",
  WEB,
  async ({ dume, app, screen, browser }) => {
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
              text: "Processing…\r\u001b[2\u0000KDone",
            },
          ],
        },
      ],
    };
    await dume.project("demo", { "results.ipynb": JSON.stringify(notebook) });
    await dume.open();
    await screen.getByTestId("composer-editor").waitFor();
    await browser.keyboard.press("Control+p");
    const readme = screen.getByRole("option", /^README\.md/);
    await readme.waitFor();
    await screen.getByPlaceholder("Search files…").fill("results.ipynb");
    await readme.waitFor({ state: "detached" });
    await screen.getByRole("option", "results.ipynb", { exact: false }).tap();

    const output = screen.getByText(/Done/);
    await output.waitFor();
    await app.screenshot("saved-notebook-status");
    expect(await output.textContent()).toBe("Done");
  },
);
