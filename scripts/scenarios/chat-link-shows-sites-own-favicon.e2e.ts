/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test("a chat link shows the site's own favicon", WEB, async ({ t3, app, browser, screen }) => {
  const project = await t3.project("demo");
  const thread = await t3.thread({
    project,
    title: "Favicon",
    messages: ["See the [W3C](https://www.w3.org/) site."],
  });
  await t3.open(thread);
  // A message sent through the CLI shows collapsed under its sender.
  await screen.getByRole("button", /^Agent See/).tap();
  await screen.getByText("W3C", { exact: true }).waitFor({ timeout: 120_000 });

  const faviconSrc = await browser.evaluate(() => {
    const link = [...document.querySelectorAll<HTMLAnchorElement>("a")].find(
      (anchor) => anchor.textContent?.includes("W3C") && anchor.querySelector("img"),
    );
    return link?.querySelector("img")?.src ?? null;
  });
  await app.screenshot("chat-link-own-favicon");
  expect(faviconSrc, "the link icon comes from w3.org itself, not Google's favicon service").toBe(
    "https://www.w3.org/favicon.ico",
  );
});
