import { expect } from "e2e";

import { test, WEB } from "./dume.ts";

const CHAPTERS = String.raw`{\rtf1\ansi\pard Introduction\par
{\pagebb Chapter opening\par}
Closing note\par}`;

test(
  "An RTF page break stays inside the paragraph formatting group",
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
    await body.getByText("Introduction").waitFor({ timeout: 120_000 });
    await screen.getByRole("button", "Next page", { exact: true }).tap();
    await body.getByText("Chapter opening", { exact: false }).waitFor();
    await app.screenshot("second-page-of-chapters");
    await expect(body).toHaveText("Chapter opening Closing note");
  },
);
