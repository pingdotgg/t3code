import { createMemoryHistory } from "@tanstack/react-router";
import { DEFAULT_CLIENT_SETTINGS } from "@t3tools/contracts/settings";
import type * as Context from "effect/Context";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import { AppRoot } from "~/AppRoot";
import { SearchMatchHintLine, ThreadSearchMatchExcerpt } from "~/components/ThreadSearchMatch";
import { __setClientSettingsForTests } from "~/hooks/useSettings";
import * as primaryAuth from "~/environments/primary/auth";
import { getRouter } from "~/router";
import { useSearchQueryHistoryStore } from "~/searchQueryHistoryStore";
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

const first = {
  ...threadWithHistory("search-first", 1),
  title: "search-first נפתח עם תיקון חשוב.",
};
const second = threadWithHistory("search-second", 1);
const storageKey = "t3code:thread-search-history:v1";

// Mounts the whole app on the second thread with `history` as the saved recent searches.
// Each test mounts its own app: one long flow overran the per-test timeout on slow CI runners.
async function openSearchApp(history: ReadonlyArray<string> = []) {
  await using stack = new AsyncDisposableStack();
  const searchHistory = useSearchQueryHistoryStore.getState();
  searchHistory.clear();
  for (const query of history) searchHistory.remember(query);
  stack.use(installFakeEnvironment([first, second]));
  __setClientSettingsForTests({
    ...DEFAULT_CLIENT_SETTINGS,
    onboardingCompletedAt: "2026-01-01T00:00:00.000Z",
  });
  stack.use(
    vi
      .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
      .mockResolvedValue({ status: "authenticated" }),
  );
  await page.viewport(1400, 900);
  const router = getRouter(
    createMemoryHistory({ initialEntries: [`/${ENVIRONMENT_ID}/${second.id}`] }),
  );
  await router.load();
  // AppRoot owns the application router.
  const screen = stack.use(await render(<AppRoot router={router} />, { router: false }));
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`);
  });
  return {
    app: stack.move(),
    router,
    search: screen.getByRole("combobox", { name: "Search threads" }),
    results: screen.getByRole("listbox", { name: "Thread search results" }),
    recent: screen.getByRole("button", { name: "Recent searches" }),
    clearSearch: screen.getByRole("button", { name: "Clear thread search" }),
  };
}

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

const menuItem = (name: string) => page.getByRole("menuitem", { name, exact: true });

it("keeps the search query and results after opening a result", async () => {
  const { app, router, search, results } = await openSearchApp();
  await using _app = app;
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
});

it("reopens and clears recent searches", async () => {
  const { app, search, results, recent, clearSearch } = await openSearchApp(["search-"]);
  await using _app = app;
  await userEvent.fill(search, "no matching thread");
  await search.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await recent.click();
  await expect.element(menuItem("no matching thread")).toBeVisible();
  await menuItem("search-").click();
  await expect.element(search).toHaveValue("search-");
  await expect.element(search).toHaveFocus();
  await expect.element(results.getByRole("option")).toHaveLength(2);
  await clearSearch.click();
  await recent.click();
  await expect.element(menuItem("search-")).toHaveLength(1);
  await menuItem("search-").click();
  await recent.click();
  await page.getByRole("menuitem", { name: "Clear search history" }).click();
  await expect.element(search).toHaveValue("");
  await search.click();
  await userEvent.keyboard("{Escape}");
  await expect.element(recent).not.toBeInTheDocument();
});

it("shares recent searches across tabs and keeps them for the session when storage is full", async () => {
  const { app, router, search, results, recent } = await openSearchApp();
  await using _app = app;
  localStorage.setItem(
    storageKey,
    JSON.stringify({ state: { queries: ["other tab"] }, version: 0 }),
  );
  await userEvent.fill(search, "current tab");
  await userEvent.keyboard("{Escape}");
  await recent.click();
  await expect.element(menuItem("other tab")).toBeVisible();
  await menuItem("current tab").click();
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
  await results.getByRole("option", { name: new RegExp(first.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  });
  await userEvent.fill(search, "session only");
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await recent.click();
  await expect.element(menuItem("search-")).toBeVisible();
  await expect.element(menuItem("session only")).toBeVisible();
  await page.getByRole("menuitem", { name: "Clear search history" }).click();
  await expect.element(recent).not.toBeInTheDocument();
});

it("widens the header icon buttons' touch targets without covering each other", async () => {
  const touch = async (enabled: boolean) => {
    await cdp().send("Emulation.setTouchEmulationEnabled", { enabled, maxTouchPoints: 1 });
  };
  await touch(true);
  await using _touch = { [Symbol.asyncDispose]: () => touch(false) };
  const { app } = await openSearchApp();
  await using _app = app;
  const projectsLocator = page.getByRole("combobox", { name: "Projects" });
  await expect.element(projectsLocator).toBeVisible();
  const projects = projectsLocator.element();
  const newThread = page.getByRole("button", { name: "New thread" }).element();
  const hit = (x: number, y: number) => document.elementFromPoint(x, y)?.closest("button");
  const box = newThread.getBoundingClientRect();
  expect(hit(box.left + box.width / 2, box.bottom + 8)).toBe(newThread);
  const edge = projects.getBoundingClientRect();
  expect(hit(edge.right - 2, edge.top + edge.height / 2)).toBe(projects);
});
