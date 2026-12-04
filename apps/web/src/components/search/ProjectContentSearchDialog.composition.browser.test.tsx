import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { act, render } from "../../../test/render";
import { useRightPanelStore } from "../../rightPanelStore";
import { ProjectContentSearchDialog } from "./ProjectContentSearchDialog";

const threadRef = {
  environmentId: EnvironmentId.make("local"),
  threadId: ThreadId.make("thread"),
};

const { search } = vi.hoisted(() => ({
  search: {
    canReadFiles: true,
    isCheckingAccess: false,
    hasQuery: true,
    isPending: false,
    error: null,
    invalidRegex: false,
    truncated: false,
    matches: [
      { path: "a.ts", lineNumber: 1, lineContent: "計画", matchRanges: [] },
      { path: "b.ts", lineNumber: 2, lineContent: "計画", matchRanges: [] },
      { path: "c.ts", lineNumber: 3, lineContent: "計画", matchRanges: [] },
    ],
  },
}));

vi.mock("~/hooks/useActiveProjectTarget", () => ({
  useActiveProjectTarget: () => ({
    environmentId: threadRef.environmentId,
    cwd: "/workspace",
    projectName: "workspace",
    threadRef,
  }),
}));
vi.mock("~/hooks/useTheme", () => ({
  useRenderedAppearance: () => "light",
  useTheme: () => ({ theme: "t3-chat", resolvedTheme: "light", appearanceMode: "light" }),
}));
vi.mock("~/state/session", async (original) => ({
  ...(await original<typeof import("~/state/session")>()),
  readEnvironmentScope: () => true,
}));
vi.mock("~/state/queries", async (original) => ({
  ...(await original<typeof import("~/state/queries")>()),
  useProjectContentSearch: () => search,
}));

it.each([
  { lines: 1, truncated: false, status: "1 result in 1 file" },
  { lines: 2, truncated: false, status: "2 results in 1 file" },
  { lines: 2, truncated: true, status: "2+ results in 1 file" },
])("shows $status for matches in one file", async ({ lines, truncated, status }) => {
  const previous = { ...search };
  search.matches = search.matches.slice(0, lines).map((match) => ({ ...match, path: "a.ts" }));
  search.truncated = truncated;
  try {
    await using _screen = await render(<ProjectContentSearchDialog onOpenChange={vi.fn()} />);
    expect(page.getByText(/results? in/).element().textContent).toBe(status);
  } finally {
    Object.assign(search, previous);
  }
});

it("ignores composing keys in the search", async () => {
  using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile").mockImplementation(() => {});
  const onOpenChange = vi.fn();
  await using _screen = await render(<ProjectContentSearchDialog onOpenChange={onOpenChange} />);
  const input = page.getByRole("combobox");
  await input.fill("計画");

  for (const composition of [
    { key: "ArrowDown", isComposing: true, keyCode: 40 },
    { key: "ArrowDown", isComposing: false, keyCode: 229 },
    { key: "Enter", isComposing: true, keyCode: 13 },
    { key: "Enter", isComposing: false, keyCode: 229 },
  ]) {
    const event = new KeyboardEvent("keydown", { ...composition, bubbles: true, cancelable: true });
    await act(() => input.element().dispatchEvent(event));
  }
  expect(onOpenChange).not.toHaveBeenCalled();
  expect(openFile).not.toHaveBeenCalled();

  await userEvent.keyboard("{Enter}");
  expect(onOpenChange).toHaveBeenCalledExactlyOnceWith(false);
  expect(openFile).toHaveBeenCalledExactlyOnceWith(threadRef, "a.ts", 1);
});

it("keeps typing in the search after clicking an option toggle", async () => {
  await using _screen = await render(<ProjectContentSearchDialog onOpenChange={vi.fn()} />);
  const input = page.getByRole("combobox");
  const matchCase = page.getByRole("button", { name: "Match case" });

  await input.fill("alph");
  await userEvent.click(matchCase);
  await expect.element(matchCase).toHaveAttribute("aria-pressed", "true");
  await userEvent.keyboard("a");
  await expect.element(input).toHaveValue("alpha");

  await userEvent.tab();
  await expect.element(matchCase).toHaveFocus();
  await userEvent.keyboard(" ");
  await expect.element(matchCase).toHaveAttribute("aria-pressed", "false");
});

it("keeps scroll steady on pointer hover while keyboard navigation and new results scroll into view", async () => {
  const previous = { ...search };
  const makeMatches = (prefix: string) =>
    Array.from({ length: 40 }, (_, index) => ({
      path: "a.ts",
      lineNumber: index + 1,
      lineContent: `${prefix} value${index} = ${index};`,
      matchRanges: [],
    }));
  search.matches = makeMatches("const");

  try {
    await using screen = await render(
      <div className="flex h-105 flex-col overflow-hidden" data-testid="search-host">
        <ProjectContentSearchDialog onOpenChange={vi.fn()} />
      </div>,
    );

    const host = screen.getByTestId("search-host");
    const hostRect = host.element().getBoundingClientRect();
    const viewport = screen.container.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    );
    if (!viewport) throw new Error("Expected scroll-area-viewport");
    expect(viewport.scrollHeight).toBeGreaterThan(viewport.clientHeight);
    expect(viewport.scrollTop).toBe(0);

    const rows = () =>
      Array.from(viewport.querySelectorAll<HTMLButtonElement>("section button[type='button']"));
    const viewportRect = viewport.getBoundingClientRect();
    const bottomClippedIndex = rows().findIndex((row) => {
      const rect = row.getBoundingClientRect();
      return rect.top < viewportRect.bottom - 4 && rect.bottom > viewportRect.bottom;
    });
    expect(bottomClippedIndex).toBeGreaterThan(0);

    const bottomClippedRow = rows()[bottomClippedIndex]!;
    const bottomRowRect = bottomClippedRow.getBoundingClientRect();
    await userEvent.hover(host, {
      position: {
        x: 24,
        y: Math.floor((bottomRowRect.top + viewportRect.bottom) / 2 - hostRect.top),
      },
    });
    expect(bottomClippedRow.classList.contains("bg-accent")).toBe(true);
    expect(viewport.scrollTop).toBe(0);

    await userEvent.hover(page.getByRole("combobox"));
    await userEvent.keyboard("{ArrowDown}");
    const afterArrowDownRow = rows()[bottomClippedIndex + 1]!;
    expect(afterArrowDownRow.classList.contains("bg-accent")).toBe(true);
    expect(viewport.scrollTop).toBeGreaterThan(0);
    expect(afterArrowDownRow.getBoundingClientRect().bottom).toBeLessThanOrEqual(
      viewport.getBoundingClientRect().bottom,
    );

    const stickyHeader = viewport.querySelector<HTMLElement>("section > div");
    if (!stickyHeader) throw new Error("Expected sticky file header");
    const scrolledDownTop = 280;
    viewport.scrollTop = scrolledDownTop;
    const headerBottom = stickyHeader.getBoundingClientRect().bottom;
    const topClippedIndex = rows().findIndex((row) => {
      const rect = row.getBoundingClientRect();
      return rect.top < headerBottom && rect.bottom > headerBottom + 4;
    });
    expect(topClippedIndex).toBeGreaterThan(0);

    const topClippedRow = rows()[topClippedIndex]!;
    const topRowRect = topClippedRow.getBoundingClientRect();
    await userEvent.hover(host, {
      position: {
        x: 24,
        y: Math.floor((headerBottom + topRowRect.bottom) / 2 - hostRect.top),
      },
    });
    expect(topClippedRow.classList.contains("bg-accent")).toBe(true);
    expect(viewport.scrollTop).toBe(scrolledDownTop);

    await userEvent.hover(page.getByRole("combobox"));
    await userEvent.keyboard("{ArrowUp}");
    const afterArrowUpRow = rows()[topClippedIndex - 1]!;
    expect(afterArrowUpRow.classList.contains("bg-accent")).toBe(true);
    expect(viewport.scrollTop).toBeLessThan(scrolledDownTop);
    expect(afterArrowUpRow.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      stickyHeader.getBoundingClientRect().bottom,
    );

    const hoveredAfterArrowUp = rows()[topClippedIndex]!;
    await userEvent.hover(hoveredAfterArrowUp);
    await userEvent.hover(page.getByRole("combobox"));
    const beforeNewResultsTop = viewport.scrollTop;
    expect(beforeNewResultsTop).toBeGreaterThan(100);
    search.matches = makeMatches("let");
    await screen.rerender(
      <div className="flex h-105 flex-col overflow-hidden" data-testid="search-host">
        <ProjectContentSearchDialog onOpenChange={vi.fn()} />
      </div>,
    );
    expect(rows()[0]!.classList.contains("bg-accent")).toBe(true);
    expect(viewport.scrollTop).toBeLessThan(beforeNewResultsTop);
    expect(rows()[0]!.getBoundingClientRect().top).toBeGreaterThanOrEqual(
      stickyHeader.getBoundingClientRect().bottom,
    );
  } finally {
    Object.assign(search, previous);
  }
});
