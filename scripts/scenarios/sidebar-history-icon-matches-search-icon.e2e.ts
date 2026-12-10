/// <reference lib="dom" />
import { expect } from "e2e";

import { test, WEB } from "./t3.ts";

test(
  "The recent searches icon is the same size as the search icon",
  WEB,
  async ({ t3, app, browser, screen }) => {
    await t3.project("demo");
    await t3.open();

    const search = screen.getByRole("combobox", "Search threads");
    await search.waitFor({ timeout: 60_000 });
    await search.fill("zzz-no-such-thread");
    await search.press("Enter");
    await screen.getByRole("button", "Clear thread search", { exact: true }).tap();
    await screen.getByRole("button", "Recent searches", { exact: true }).waitFor();

    const sizes = await browser.evaluate(() => {
      const size = (element: Element | null | undefined) => {
        const box = element?.getBoundingClientRect();
        return box ? { width: box.width, height: box.height } : null;
      };
      const field = document
        .querySelector<HTMLElement>('[role="combobox"][aria-label="Search threads"]')
        ?.closest("div");
      return {
        search: size(field?.querySelector(":scope > svg")),
        history: size(
          document.querySelector('button[aria-label="Recent searches"] svg') ?? undefined,
        ),
      };
    });
    await app.screenshot("search-history-icon");
    expect(sizes.search).not.toBeNull();
    expect(sizes.history).toEqual(sizes.search);
  },
);
