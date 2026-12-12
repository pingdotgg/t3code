/// <reference lib="dom" />
import { expect } from "e2e";
import { test, WEB } from "./t3.ts";

test("Clicking the Linear label opens details", WEB, async ({ t3, app, screen, browser }) => {
  await t3.project("demo");
  await t3.open("/settings/source-control");
  await screen.getByText("GitHub", { exact: true }).waitFor();
  const label = screen.getByText("Linear", { exact: true });
  await label.scrollIntoView();
  // Click where the label is painted, even when the disclosure covers it.
  const box = (await label.boundingBox())!;
  await browser.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await browser.mouse.down();
  await browser.mouse.up();
  try {
    await expect(screen.getByText("Personal API key", { exact: true })).toBeVisible();
  } finally {
    await browser.evaluate(async () => {
      await new Promise<void>((resolve) =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      const motions = document
        .getAnimations()
        .filter((motion) => motion.effect?.getTiming().iterations !== Infinity);
      await Promise.allSettled(motions.map((motion) => motion.finished));
      return null;
    });
    await app.screenshot("linear-header-clicked");
  }
});
