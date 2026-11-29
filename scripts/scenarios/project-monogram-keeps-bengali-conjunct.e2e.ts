import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "The automatic project icon keeps Bengali conjuncts intact",
  WEB,
  async ({ t3, app, browser }) => {
    await t3.project("ক্ষেত্র পরিকল্পনা");
    await t3.open();

    const monogram = browser.locator('[data-slot="project-monogram"] text').first();
    await monogram.waitFor();
    await app.screenshot("bengali-project-icon");
    expect(await monogram.textContent()).toBe("ক্ষেপ");
  },
);
