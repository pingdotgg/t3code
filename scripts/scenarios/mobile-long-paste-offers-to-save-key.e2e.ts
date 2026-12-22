import { expect } from "e2e";

import { IOS, test } from "./t3-mobile.ts";

const KEY = "ghp_aB3dEF5gH7jK9mN1pQ2rS4tU6vW8xY0zAaB3";
const SETTINGS = Array.from(
  { length: 700 },
  (_, index) => `SETTING_${index}=synthetic value for a paste`,
);
// Over 32 KiB, where the native editor hands the paste to JS instead of inserting it.
const PASTE = [...SETTINGS, `GITHUB_TOKEN=${KEY}`, ...SETTINGS].join("\n");

test(
  "A paste over 32 KiB offers to save the API key it holds",
  IOS,
  async ({ t3, app, screen, device }) => {
    const project = await t3.project("demo");
    await t3.thread({ project, title: "Earlier work", messages: ["first"] });
    await t3.open();

    await screen.getByText("Earlier work", { exact: false }).first().tap({ timeout: 120_000 });
    const composer = screen.getByRole("textbox", "Ask anything");
    await composer.tap();
    await device.setClipboard(PASTE);
    await composer.longPress();
    await screen.getByRole("listitem", "Paste").tap();

    await app.screenshot("after-paste");
    await expect(screen.getByText("Save this key privately?")).toBeVisible();
  },
);
