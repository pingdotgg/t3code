import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "Chat file links distinguish filenames with the same displayed spelling",
  WEB,
  async ({ t3, app, screen }) => {
    const project = await t3.project("demo", {
      "draft/Café.md": "Draft coffee notes",
      "published/Cafe\u0301.md": "Published coffee notes",
    });
    await t3.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).first().waitFor();
    const thread = await t3.thread({
      project,
      title: "Coffee notes",
      messages: [
        "Compare [Café.md](./draft/Caf%C3%A9.md) with [Cafe\u0301.md](./published/Cafe%CC%81.md).",
      ],
    });
    await t3.open(thread);
    await screen.getByRole("button", /^Agent Compare/).tap();

    const files = screen.getByRole("link", /^Café\.md/);
    await files.nth(1).waitFor();
    const labels = await Promise.all([files.nth(0).textContent(), files.nth(1).textContent()]);
    await app.screenshot("coffee-note-links");
    expect(new Set(labels).size).toBe(2);
    expect(labels[0]).toContain("/draft");
    expect(labels[1]).toContain("/published");
  },
);
