import { expect } from "e2e";

import { test, WEB } from "./t2.ts";

test(
  "A saved notebook stream keeps a combining mark written at the start of a redraw",
  WEB,
  async ({ t2, app, screen }) => {
    const notebook = {
      nbformat: 4,
      nbformat_minor: 5,
      metadata: { language_info: { name: "python" } },
      cells: [
        {
          id: "status",
          cell_type: "code",
          source: ["print('a\\r\\u0301\\ra done')"],
          metadata: {},
          execution_count: 1,
          outputs: [{ output_type: "stream", name: "stdout", text: "a\r\u0301\ra done" }],
        },
      ],
    };
    const project = await t2.project("demo", { "results.ipynb": JSON.stringify(notebook) });
    const thread = await t2.thread({
      project,
      title: "Review results",
      messages: ['See :codex-file-citation{path="results.ipynb"}'],
    });
    await t2.open(thread);
    await screen.getByRole("button", /^Agent See/).tap();
    await screen.getByRole("link", /^results\.ipynb/).tap();

    const output = screen.getByText(/a done$/);
    await output.waitFor();
    await app.screenshot("saved-notebook-redraw");
    expect(await output.textContent()).toBe("\u0301a done");
  },
);
