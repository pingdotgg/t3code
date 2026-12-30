import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

test(
  "A seeded thread opens by its link and shows its history",
  WEB,
  async ({ dume, app, screen }) => {
    const project = await dume.project("demo");
    const thread = await dume.thread({
      project,
      title: "Earlier work",
      messages: ["first", "second"],
    });
    await dume.open(thread);

    await expect(screen.getByText("second fixture turn complete", { exact: false })).toBeVisible();
    await app.screenshot("thread");
  },
);
