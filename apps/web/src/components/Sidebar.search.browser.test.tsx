import { ProjectId } from "@t3tools/contracts/baseSchemas";
import { ORCHESTRATION_V2_WS_METHODS } from "@t3tools/contracts/orchestrationV2";
import type * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import { expect, it, vi } from "vite-plus/test";
import { cdp, page, userEvent } from "vite-plus/test/browser";

import "~/index.css";

import * as primaryAuth from "~/environments/primary/auth";
import { useSearchQueryHistoryStore } from "~/searchQueryHistoryStore";
import {
  answerRpc,
  ENVIRONMENT_ID,
  installFakeEnvironment,
  PROJECT_ID,
  threadWithHistory,
  type FakeDriver,
  type FakeThread,
} from "../../test/fakeEnvironment";
import { openApp } from "../../test/openApp";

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

const first = threadWithHistory("search-first", 1);
const second = threadWithHistory("search-second", 1);
// More title matches than the 50 a search lists.
const manyMatches = Array.from({ length: 60 }, (_, index) =>
  threadWithHistory(`search-many-${index}`, 1),
);
const linked: FakeThread = {
  ...threadWithHistory("linked", 1),
  pullRequests: [
    {
      host: "github.com",
      repository: "acme/render",
      number: 4821,
      url: "https://github.com/acme/render/pull/4821",
      source: "manual",
      linkedAt: "2026-03-17T19:12:28.000Z",
      snapshot: null,
      stack: null,
    },
  ],
};
const storageKey = "t3code:thread-search-history:v1";

// Mounts the whole app on the second thread with `history` as the saved recent searches.
// Each test mounts its own app: one long flow overran the per-test timeout on slow CI runners.
async function openSearchApp(
  history: ReadonlyArray<string> = [],
  options?: Parameters<typeof installFakeEnvironment>[1],
  extraThreads: ReadonlyArray<FakeThread> = [],
) {
  await using stack = new AsyncDisposableStack();
  const searchHistory = useSearchQueryHistoryStore.getState();
  searchHistory.clear();
  for (const query of history) searchHistory.remember(query);
  stack.use(installFakeEnvironment([first, second, ...extraThreads], options));
  stack.use(
    vi
      .spyOn(primaryAuth, "resolveInitialServerAuthGateState")
      .mockResolvedValue({ status: "authenticated" }),
  );
  await page.viewport(1400, 900);
  const screen = stack.use(await openApp(`/${ENVIRONMENT_ID}/${second.id}`));
  await vi.waitFor(() => {
    expect(screen.router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`);
  });
  return {
    app: stack.move(),
    router: screen.router,
    search: screen.getByRole("combobox", { name: "Search threads" }),
    results: screen.getByRole("listbox", { name: "Thread search results" }),
    recent: screen.getByRole("listbox", { name: "Recent searches" }),
    clearHistory: screen.getByRole("button", { name: "Clear search history" }),
    clearSearch: screen.getByRole("button", { name: "Clear thread search" }),
  };
}

it("keeps the search query and results after opening a result", async () => {
  const { app, router, search, results } = await openSearchApp([], undefined, [linked]);
  await using _app = app;
  // Only the number says why this thread matched, so it is both shown and read out.
  await userEvent.fill(search, "4821");
  const numbered = results.getByRole("option", { name: new RegExp(linked.title) });
  await expect.element(numbered.getByText("#4821")).toBeVisible();
  await expect.element(numbered).toHaveAccessibleDescription(/4821/);

  await userEvent.fill(search, "search-");
  await expect.element(results.getByRole("option")).toHaveLength(2);
  for (const option of results.getByRole("option").elements()) {
    const describedBy = option.getAttribute("aria-describedby");
    if (describedBy !== null) expect(document.getElementById(describedBy)).not.toBeNull();
  }

  await results.getByRole("option", { name: new RegExp(first.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${first.id}`);
  });
  await expect.element(search).toHaveValue("search-");
  await expect.element(results.getByRole("option")).toHaveLength(2);

  // The mounted second row moves up, and a click on it must use its new place and query.
  await userEvent.fill(search, "search-second");
  await expect.element(results.getByRole("option")).toHaveLength(1);
  await results.getByRole("option", { name: new RegExp(second.title) }).click();
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${second.id}`);
  });
  expect(useSearchQueryHistoryStore.getState().queries[0]).toBe("search-second");
});

const projectIcons = '[data-slot="project-monogram"]';

it("mounts project icons only for search results near the viewport", async () => {
  const { app, search, results } = await openSearchApp([], undefined, manyMatches);
  await using _app = app;
  await userEvent.fill(search, "se");
  await expect.element(results.getByRole("option")).toHaveLength(50);
  const list = results.element();
  // 900px holds 25 results at their minimum height, and the overscan adds a few more.
  expect(
    list.querySelectorAll(projectIcons).length,
    "project icons mounted for 50 search results",
  ).toBeLessThan(35);

  const last = results.getByRole("option").nth(49).element();
  last.scrollIntoView();
  await vi.waitFor(() => {
    expect(last.querySelector(projectIcons)).not.toBeNull();
  });
});

it("opens a result from below the fold after late message matches", async () => {
  const spoken = { ...threadWithHistory("spoken", 1), title: "Release plan" };
  const reply = Promise.withResolvers<void>();
  using _search = answerRpc(ORCHESTRATION_V2_WS_METHODS.searchThreads, () =>
    Effect.promise(() => reply.promise).pipe(
      Effect.as({
        matches: [
          {
            threadId: spoken.id,
            projectId: PROJECT_ID,
            source: "user",
            snippet: "we search the notes",
            messageCreatedAt: "2026-03-17T19:12:28.000Z",
          },
        ],
      }),
    ),
  );
  const { app, router, search, results } = await openSearchApp([], undefined, [
    ...manyMatches,
    spoken,
  ]);
  await using _app = app;
  await userEvent.fill(search, "search");
  const options = results.getByRole("option");
  await expect.element(options).toHaveLength(50);
  const last = options.nth(49).element();
  const height = last.getBoundingClientRect().height;
  const listed = manyMatches.find(
    (thread) => last.getAttribute("aria-label") === `${thread.title}, render`,
  )!;
  expect(last.textContent).toContain(listed.title);

  // Up from the first result wraps to the last, which gains its details on the same button.
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(options.nth(49)).toHaveAttribute("aria-selected", "true");
  await expect.element(search).toHaveAttribute("aria-activedescendant", last.id);
  expect(options.nth(49).element()).toBe(last);
  expect(last.querySelector(projectIcons)).not.toBeNull();
  expect(last.getBoundingClientRect().height).toBe(height);
  await expect.element(options.nth(49)).toBeInViewport();

  reply.resolve();
  await expect.element(options).toHaveLength(51);
  await expect.element(options.filter({ hasText: "we search the notes" })).toBeInTheDocument();
  expect(last.getAttribute("aria-selected")).toBe("true");
  await userEvent.keyboard("{Enter}");
  await vi.waitFor(() => {
    expect(router.state.location.pathname).toBe(`/${ENVIRONMENT_ID}/${listed.id}`);
  });
  await expect.element(search).toHaveValue("search");
});

it("finds threads by the project group's name their rows show", async () => {
  const repositoryIdentity = {
    canonicalKey: "github.com/acme/render",
    locator: {
      source: "git-remote" as const,
      remoteName: "origin",
      remoteUrl: "https://github.com/acme/render.git",
    },
    name: "render",
    displayName: "acme/render",
  };
  // A group takes the repository's name only once it holds a second copy.
  const { app, search, results } = await openSearchApp([], {
    repositoryIdentity,
    extraProjects: [
      { id: ProjectId.make("project-render-copy"), title: "render-copy", repositoryIdentity },
    ],
  });
  await using _app = app;
  await userEvent.fill(search, "acme");
  await expect.element(results.getByRole("option")).toHaveLength(2);
});

it("reopens and clears recent searches", async () => {
  const { app, search, results, recent, clearSearch, clearHistory } = await openSearchApp([
    "search-",
  ]);
  await using _app = app;
  await expect.element(recent).not.toBeInTheDocument();
  await search.click();
  const saved = recent.getByRole("option", { name: "search-", exact: true });
  await expect.element(saved).toBeVisible();
  await userEvent.fill(search, "no matching thread");
  await userEvent.keyboard("{Escape}");
  await expect.element(search).toHaveValue("");
  await expect.element(recent.getByRole("option", { name: "no matching thread" })).toBeVisible();
  await saved.click();
  await expect.element(search).toHaveValue("search-");
  await expect.element(search).toHaveFocus();
  await expect.element(results.getByRole("option")).toHaveLength(2);
  await clearSearch.click();
  await expect.element(saved).toHaveLength(1);
  await userEvent.keyboard("{ArrowDown}{Enter}");
  await expect.element(search).toHaveValue("search-");
  await userEvent.keyboard("{Escape}{Escape}");
  await expect.element(recent).not.toBeInTheDocument();
  await search.click();
  await clearHistory.click();
  await expect.element(search).toHaveFocus();
  await expect.element(search).toHaveValue("");
  await expect.element(recent).not.toBeInTheDocument();
});

it("shares recent searches across tabs and keeps them for the session when storage is full", async () => {
  const { app, router, search, results, recent, clearHistory } = await openSearchApp();
  await using _app = app;
  localStorage.setItem(
    storageKey,
    JSON.stringify({ state: { queries: ["other tab"] }, version: 0 }),
  );
  await userEvent.fill(search, "current tab");
  await userEvent.keyboard("{Escape}");
  await expect.element(recent.getByRole("option", { name: "other tab" })).toBeVisible();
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
  await expect.element(recent.getByRole("option", { name: "search-" })).toBeVisible();
  await expect.element(recent.getByRole("option", { name: "session only" })).toBeVisible();
  await clearHistory.click();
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
