import { expect, it } from "@effect/vitest";

import { readNotebook } from "./NotebookPreview.ts";

it("removes erased spinner text from saved notebook output, as apps/web (#59254)", () => {
  const notebook = readNotebook(
    JSON.stringify({
      nbformat: 4,
      metadata: {},
      cells: [
        {
          cell_type: "code",
          source: "install()",
          outputs: [
            {
              output_type: "stream",
              name: "stdout",
              text: "Before\nInstalling dependencies with npm\r\u001b[JInstalled\nAfter\n",
            },
          ],
        },
      ],
    }),
  );
  expect("cells" in notebook && notebook.cells[0]?.outputs.map((output) => output.text)).toEqual([
    "Before\nInstalled\nAfter\n",
  ]);
});
