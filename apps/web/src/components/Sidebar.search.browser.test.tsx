import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import { SearchMatchHintLine, ThreadSearchMatchExcerpt } from "~/components/ThreadSearchMatch";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import * as primaryAuth from "~/environments/primary/auth";
import { getRouter } from "~/router";
import {
  ENVIRONMENT_ID,
  installFakeEnvironment,
  threadWithHistory,
  type FakeDriver,
} from "../../test/fakeEnvironment";
import { render } from "../../test/render";

vi.mock("~/environments/primary/auth", { spy: true });
vi.mock("~/components/ThreadRouteView", () => ({ ThreadRouteView: () => null }));

vi.mock("../../../../packages/client-runtime/src/connection/driver.ts", async (importOriginal) => {
  const [actual, { fakeDriver }, Layer] = await Promise.all([
    importOriginal<{ readonly ConnectionDriver: Context.Key<unknown, FakeDriver> }>(),
    import("../../test/fakeEnvironment"),
    import("effect/Layer"),
  ]);
  return { ...actual, layer: Layer.succeed(actual.ConnectionDriver, fakeDriver) };
});

function wordBounds(container: Element, word: string): DOMRect {
  const texts = document.createTreeWalker(container, NodeFilter.SHOW_TEXT);
  for (let node = texts.nextNode(); node; node = texts.nextNode()) {
    const start = node.textContent?.indexOf(word) ?? -1;
    if (start < 0) continue;
    const range = document.createRange();
    range.setStart(node, start);
    range.setEnd(node, start + word.length);
    return range.getBoundingClientRect();
  }
  throw new Error(`Could not find "${word}" in search result`);
}

it("uses the message prose direction without counting its URL", async () => {
  const snippet = "Review https://example.com/foo בבקשה בדוק";
  await using screen = await render(
    <ThreadSearchMatchExcerpt match={{ source: "user", query: "בבקשה", snippet }} />,
  );
  const hit = screen.getByText("בבקשה", { exact: true }).element();
  expect(hit.tagName).toBe("MARK");
  expect(getComputedStyle(hit).direction).toBe("rtl");
});

it.each(["excerpt", "hint"] as const)(
  "keeps the label and beginning of a clipped RTL %s visible",
  async (kind) => {
    const text = "Review בבקשה בדוק את כל השינויים לפני שנמשיך, כולל התיקון האחרון.";
    const query = "בבקשה";
    const start = text.indexOf(query);
    const label = kind === "excerpt" ? "You:" : "Project:";
    await using screen = await render(
      <div className="w-56">
        {kind === "excerpt" ? (
          <ThreadSearchMatchExcerpt match={{ source: "user", query, snippet: text }} />
        ) : (
          <SearchMatchHintLine
            hint={{
              field: "project",
              label: "Project",
              text,
              ranges: [{ start, end: start + query.length }],
            }}
          />
        )}
      </div>,
    );
    const labelElement = screen.getByText(label, { exact: true }).element();
    const line = labelElement.parentElement!;
    const opening = wordBounds(line, "Review");
    const hit = screen.getByText(query, { exact: true }).element().getBoundingClientRect();
    expect(hit.left).toBeGreaterThan(labelElement.getBoundingClientRect().right);
    expect(opening.left).toBeGreaterThan(hit.right);
    expect(opening.right).toBeLessThanOrEqual(line.getBoundingClientRect().right);
  },
);

it("keeps the search query and results after opening a result", async () => {
  const first = {
    ...threadWithHistory("search-first", 1),
    title: "search-first נפתח עם תיקון חשוב.",
  };
  const second = threadWithHistory("search-second", 1);
  using _environment = installFakeEnvironment([first, second]);
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  using _auth = vi
    .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
    .mockResolvedValue({ status: "authenticated" });
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${second.id}`] }),
  );
  await router.load();
  // AppRoot owns the application router.
  await using screen = await render(<AppRoot router={router} />, { router: false });
  const search = screen.getByRole("combobox", { name: "Search threads" });
  const results = screen.getByRole("listbox", { name: "Thread search results" });
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`);
  });
  await userEvent.fill(search, "search-");
  await expect.element(results.getByRole("option")).toHaveLength(2);

  const result = results.getByRole("option", { name: new RegExp(first.title) });
  const title = result.getByText(first.title, { exact: true }).element();
  expect(wordBounds(title, ".").right).toBeLessThan(wordBounds(title, "search-first").left);

  await result.click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  });
  await expect.element(search).toHaveValue("search-");
  await expect.element(results.getByRole("option")).toHaveLength(2);

  await userEvent.fill(search, "no matching thread");
  await search.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  const recent = screen.getByRole("button", { name: "Recent searches" });
  await recent.click();
  await expect
    .element(page.getByRole("menuitem", { name: "no matching thread", exact: true }))
    .toBeVisible();
  await page.getByRole("menuitem", { name: "search-", exact: true }).click();
  await expect.element(search).toHaveValue("search-");
  await expect.element(search).toHaveFocus();
  await expect.element(results.getByRole("option")).toHaveLength(2);
  await screen.getByRole("button", { name: "Clear thread search" }).click();
  await recent.click();
  await expect
    .element(page.getByRole("menuitem", { name: "search-", exact: true }))
    .toHaveLength(1);
  await page.getByRole("menuitem", { name: "search-", exact: true }).click();
  await recent.click();
  await page.getByRole("menuitem", { name: "Clear search history" }).click();
  await expect.element(search).toHaveValue("");
  await search.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(recent).not.toBeInTheDocument();

  const storageKey = "t3code:thread-search-history:v1";
  localStorage.setItem(
    storageKey,
    JSON.stringify({ state: { queries: ["other tab"] }, version: 0 }),
  );
  await userEvent.fill(search, "current tab");
  await userEvent.keyboard("{Escape}");
  await recent.click();
  await expect
    .element(page.getByRole("menuitem", { name: "other tab", exact: true }))
    .toBeVisible();
  await page.getByRole("menuitem", { name: "current tab", exact: true }).click();
  localStorage.removeItem(storageKey);
  window.dispatchEvent(new StorageEvent("storage", { key: storageKey, storageArea: localStorage }));
  await expect.element(recent).not.toBeInTheDocument();

  const setItem = Storage.prototype.setItem;
  using _quota = vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (
    this: Storage,
    key,
    value,
  ) {
    if (key === storageKey) throw new DOMException("Storage is full", "QuotaExceededError");
    setItem.call(this, key, value);
  });
  await userEvent.fill(search, "search-");
  await results.getByRole("option", { name: new RegExp(second.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`);
  });
  await userEvent.fill(search, "session only");
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await recent.click();
  await expect.element(page.getByRole("menuitem", { name: "search-", exact: true })).toBeVisible();
  await expect
    .element(page.getByRole("menuitem", { name: "session only", exact: true }))
    .toBeVisible();
  await page.getByRole("menuitem", { name: "Clear search history" }).click();
  await expect.element(recent).not.toBeInTheDocument();
});
