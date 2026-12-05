import { expect } from "e2e";

import { test, WEB } from "./l3.ts";

test(
  "A seeded thread opens by its link and shows its history",
  WEB,
  async ({ l3, app, screen }) => {
    const project = await l3.project("demo");
    const thread = await l3.thread({
      project,
      title: "Earlier work",
      messages: ["first", "second"],
    });
    await l3.open(thread);

    await expect(screen.getByText("second fixture turn complete", { exact: false })).toBeVisible();
    await app.screenshot("thread");
  },
);
