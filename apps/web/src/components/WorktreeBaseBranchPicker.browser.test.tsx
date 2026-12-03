import { EnvironmentId, type VcsRef } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

const mocks = vi.hoisted(() => ({
  resolvedQueries: new Set<string>(),
  fetchingNextPage: false,
  refreshLocalStatus: vi.fn(),
}));
const statusAtom = Atom.make<AsyncResult.AsyncResult<unknown, never>>(
  AsyncResult.initial(true),
).pipe(Atom.keepAlive);

vi.mock("../state/vcs", async (original) => {
  const actual = await original<typeof import("../state/vcs")>();
  return {
    ...actual,
    vcsEnvironment: { ...actual.vcsEnvironment, status: () => statusAtom },
  };
});

vi.mock(import("../state/use-atom-command"), () => ({
  useAtomCommand: () => mocks.refreshLocalStatus,
}));

const REFS: VcsRef[] = ["develop", "main", "origin/main", "origin/feature/main-nav"].map(
  (name) => ({ name, current: false, isDefault: false, worktreePath: null }),
);

// Like the real hook, a pending query keeps showing the last answered query's refs.
vi.mock(import("../state/queries"), async (original) => ({
  ...(await original()),
  usePaginatedBranches: (target) => {
    const query = target.query ?? "";
    const resolved = mocks.resolvedQueries.has(query);
    const shownQuery = resolved ? query : [...mocks.resolvedQueries].at(-1);
    const refs =
      shownQuery === undefined ? [] : REFS.filter((ref) => ref.name.includes(shownQuery));
    return {
      data:
        shownQuery === undefined
          ? null
          : {
              refs,
              isRepo: true,
              hasPrimaryRemote: true,
              nextCursor: mocks.fetchingNextPage ? 1 : null,
              totalCount: mocks.fetchingNextPage ? refs.length + 50 : refs.length,
            },
      refs,
      error: null,
      isPending: !resolved,
      isLoadingFirstPage: !resolved,
      isFetchingNextPage: mocks.fetchingNextPage,
      refresh: () => {},
      loadNext: () => {},
    };
  },
}));

import "~/index.css";
import { render } from "../../test/render";
import { appAtomRegistry, AppAtomRegistryProvider } from "../rpc/atomRegistry";
import { WorktreeBaseBranchPicker } from "./WorktreeBaseBranchPicker";

function setup() {
  mocks.resolvedQueries = new Set([""]);
  mocks.fetchingNextPage = false;
  mocks.refreshLocalStatus.mockReset();
  appAtomRegistry.set(statusAtom, AsyncResult.initial(true));
}

function renderPicker() {
  return render(
    <WorktreeBaseBranchPicker
      environmentId={EnvironmentId.make("primary")}
      cwd="/repo"
      value=""
      onValueChange={() => {}}
      startFromOrigin={false}
      onStartFromOriginChange={() => {}}
    />,
  );
}

describe("WorktreeBaseBranchPicker", () => {
  it.each([
    { keys: "{Enter}", selected: "main" },
    { keys: "{ArrowDown}{Enter}", selected: "origin/main" },
  ])(
    "$keys selects $selected when each keystroke's results arrive before the next",
    async ({ keys, selected }) => {
      setup();
      const onValueChange = vi.fn();
      const picker = () => (
        <WorktreeBaseBranchPicker
          environmentId={EnvironmentId.make("primary")}
          cwd="/repo"
          value=""
          onValueChange={onValueChange}
          startFromOrigin={false}
          onStartFromOriginChange={() => {}}
        />
      );
      await using screen = await render(picker());

      await userEvent.click(screen.getByRole("combobox"));
      let query = "";
      for (const char of "main") {
        await userEvent.type(page.getByPlaceholder("Search refs..."), char);
        query += char;
        mocks.resolvedQueries.add(query);
        await screen.rerender(picker());
      }

      await expect
        .element(page.getByRole("option", { name: "main", exact: true }))
        .toHaveAttribute("data-highlighted");
      await userEvent.keyboard(keys);
      expect(onValueChange).toHaveBeenCalledExactlyOnceWith(selected);
    },
  );

  it("does not offer a non-matching retained ref while a search is pending", async () => {
    setup();
    const onValueChange = vi.fn();
    const picker = () => (
      <WorktreeBaseBranchPicker
        environmentId={EnvironmentId.make("primary")}
        cwd="/repo"
        value=""
        onValueChange={onValueChange}
        startFromOrigin={false}
        onStartFromOriginChange={() => {}}
      />
    );
    await using screen = await render(picker());
    await userEvent.click(screen.getByRole("combobox"));
    await expect.element(page.getByRole("option", { name: "develop" })).toBeInTheDocument();

    await userEvent.type(page.getByPlaceholder("Search refs..."), "main");
    await screen.rerender(picker());

    await expect.element(page.getByRole("option", { name: "develop" })).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("option", { name: "main", exact: true }))
      .toHaveAttribute("data-highlighted");
    await userEvent.keyboard("{Enter}");
    expect(onValueChange).toHaveBeenCalledExactlyOnceWith("main");
  });

  it("shows loading in the empty slot, not as an extra row, until the first page arrives", async () => {
    setup();
    mocks.resolvedQueries = new Set();
    await using screen = await renderPicker();
    await userEvent.click(screen.getByRole("combobox"));

    await expect.element(page.getByText("Loading refs...")).toBeVisible();
    await expect.element(page.getByRole("status", { name: "Loading" })).toBeVisible();
    await expect.element(page.getByText("No refs found.")).not.toBeInTheDocument();
  });

  it("keeps an empty result distinct from loading", async () => {
    setup();
    await using screen = await renderPicker();
    await userEvent.click(screen.getByRole("combobox"));
    await userEvent.type(page.getByPlaceholder("Search refs..."), "zzz");
    mocks.resolvedQueries.add("zzz");
    await screen.rerender(
      <WorktreeBaseBranchPicker
        environmentId={EnvironmentId.make("primary")}
        cwd="/repo"
        value=""
        onValueChange={() => {}}
        startFromOrigin={false}
        onStartFromOriginChange={() => {}}
      />,
    );

    await expect.element(page.getByText("No refs found.")).toBeVisible();
    await expect.element(page.getByRole("status", { name: "Loading" })).not.toBeInTheDocument();
  });

  it("swaps the ref count for loading while the next page loads", async () => {
    setup();
    mocks.fetchingNextPage = true;
    await using screen = await renderPicker();
    await userEvent.click(screen.getByRole("combobox"));

    await expect.element(page.getByText("Loading more refs...")).toBeVisible();
    await expect.element(page.getByText(/^Showing /)).not.toBeInTheDocument();
    await expect.element(page.getByRole("status", { name: "Loading" })).toBeVisible();
    await expect.element(page.getByRole("option", { name: "develop" })).toBeVisible();
  });

  it("stays closed after being disabled while open", async () => {
    setup();
    const picker = (disabled: boolean) => (
      <WorktreeBaseBranchPicker
        environmentId={EnvironmentId.make("primary")}
        cwd="/repo"
        value=""
        onValueChange={() => {}}
        startFromOrigin={false}
        onStartFromOriginChange={() => {}}
        disabled={disabled}
        id="base-ref"
      />
    );
    await using screen = await render(picker(false));
    await userEvent.click(screen.getByRole("combobox"));
    await userEvent.type(page.getByPlaceholder("Search refs..."), "main");

    await screen.rerender(picker(true));
    await expect.element(page.getByPlaceholder("Search refs...")).not.toBeInTheDocument();
    await screen.rerender(picker(false));

    expect(document.getElementById("base-ref")?.getAttribute("aria-expanded")).toBe("false");
    await userEvent.click(screen.getByRole("combobox"));
    await expect.element(page.getByPlaceholder("Search refs...")).toHaveValue("");
  });

  it("reconciles refs only after the open menu's status stream has its first snapshot", async () => {
    setup();
    await using screen = await render(
      <AppAtomRegistryProvider>
        <WorktreeBaseBranchPicker
          environmentId={EnvironmentId.make("primary")}
          cwd="/repo"
          value=""
          onValueChange={() => {}}
          startFromOrigin={false}
          onStartFromOriginChange={() => {}}
        />
      </AppAtomRegistryProvider>,
    );
    await userEvent.click(screen.getByRole("combobox"));
    await expect.element(page.getByPlaceholder("Search refs...")).toBeInTheDocument();
    expect(mocks.refreshLocalStatus).not.toHaveBeenCalled();

    appAtomRegistry.set(statusAtom, AsyncResult.success({}));

    await expect
      .poll(() => mocks.refreshLocalStatus.mock.calls)
      .toEqual([[{ environmentId: "primary", input: { cwd: "/repo" } }]]);
  });
});
