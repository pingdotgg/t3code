/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "The Files tree dims an ignored file under a bracketed folder",
  WEB,
  async ({ dume, app, browser, screen }) => {
    const project = await dume.project("demo", {
      ".gitignore": "/\\[id\\]/page.tsx\nignored.txt\n",
      "i/page.tsx": "export const tracked = true;\n",
      "[id]/page.tsx": "export const ignored = true;\n",
      "[id]/ignored.txt": "also ignored\n",
    });
    const thread = await dume.thread({
      project,
      title: "Routes",
      messages: ["Inspect the routes"],
    });
    await dume.open(thread);
    await screen.getByRole("button", "Toggle right panel").tap();
    await screen.getByText("Files", { exact: true }).tap();

    await screen.getByRole("treeitem", "[id]", { exact: true }).tap();
    // The tree's rendered Git status is inside its shadow root.
    const status = (path: string) =>
      browser.evaluate((path) => {
        const root = document.querySelector("file-tree-container")?.shadowRoot;
        const row = root?.querySelector(`[data-item-path="${path}"]`);
        return row ? (row.getAttribute("data-item-git-status") ?? "unmarked") : "missing";
      }, path);
    await expect.poll(() => status("[id]/ignored.txt")).toBe("ignored");
    await app.screenshot("ignored-route-file");
    expect(await status("[id]/page.tsx")).toBe("ignored");
  },
);
