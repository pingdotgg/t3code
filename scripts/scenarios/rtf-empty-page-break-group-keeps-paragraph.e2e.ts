import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

const CHAPTERS = String.raw`{\rtf1\ansi\pard Introduction\par
{\pagebb}Chapter opening\par
Closing note\par}`;

test(
  "An empty RTF formatting group does not start another page",
  WEB,
  async ({ dume, app, screen, browser }) => {
    await dume.project("demo", { "chapters.rtf": CHAPTERS });
    await dume.open();
    await screen.getByRole("button", "New thread in demo", { exact: true }).tap();
    await browser.keyboard.press("Control+p");
    await screen.getByPlaceholder("Search files…").fill("chapters.rtf");
    await screen.getByRole("option", "chapters.rtf", { exact: false }).tap();

    const document = browser.frameLocator('iframe[title^="chapters.rtf"]');
    const body = document.locator("body");
    await body.getByText("Introduction", { exact: false }).waitFor({ timeout: 120_000 });
    await app.screenshot("chapters-with-empty-formatting-group");
    await expect(body).toHaveText("Introduction Chapter opening Closing note");
  },
);
