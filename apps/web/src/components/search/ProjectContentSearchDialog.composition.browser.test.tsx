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
    await using _screen = await render(
      <ProjectContentSearchDialog onOpenChange={vi.fn()} escapeLabel="Close" />,
    );
    expect(page.getByText(/results? in/).element().textContent).toBe(status);
  } finally {
    Object.assign(search, previous);
  }
});

it("ignores composing keys in the search", async () => {
  using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile").mockImplementation(() => {});
  const onOpenChange = vi.fn();
  await using _screen = await render(
    <ProjectContentSearchDialog onOpenChange={onOpenChange} escapeLabel="Back" />,
  );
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
  await using _screen = await render(
    <ProjectContentSearchDialog onOpenChange={vi.fn()} escapeLabel="Close" />,
  );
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

it("does not scroll the results when the pointer lands on a partly hidden row", async () => {
  const previous = { ...search };
  search.matches = Array.from({ length: 40 }, (_, index) => ({
    path: "a.ts",
    lineNumber: index + 1,
    lineContent: `const value${index} = ${index};`,
    matchRanges: [],
  }));

  try {
    await using screen = await render(
      <div className="flex h-105 flex-col overflow-hidden" data-testid="search-host">
        <ProjectContentSearchDialog onOpenChange={vi.fn()} escapeLabel="Close" />
      </div>,
    );

    const host = screen.getByTestId("search-host");
    const viewport = screen.container.querySelector<HTMLElement>(
      '[data-slot="scroll-area-viewport"]',
    );
    if (!viewport) throw new Error("Expected scroll-area-viewport");
    expect(viewport.scrollTop).toBe(0);

    const rows = Array.from(
      viewport.querySelectorAll<HTMLButtonElement>("section button[type='button']"),
    );
    const viewportBottom = viewport.getBoundingClientRect().bottom;
    const clippedIndex = rows.findIndex((row) => {
      const rect = row.getBoundingClientRect();
      // The redesign's rows can leave exactly 4px of one in view; that is still partly hidden.
      return rect.top < viewportBottom - 2 && rect.bottom > viewportBottom;
    });
    expect(clippedIndex).toBeGreaterThan(0);

    const clippedRow = rows[clippedIndex]!;
    await userEvent.hover(host, {
      position: {
        x: 24,
        y: Math.floor(
          (clippedRow.getBoundingClientRect().top + viewportBottom) / 2 -
            host.element().getBoundingClientRect().top,
        ),
      },
    });
    expect(clippedRow.classList.contains("bg-(--search-hit-fill)")).toBe(true);
    expect(viewport.scrollTop).toBe(0);

    await userEvent.hover(page.getByRole("combobox"));
    await userEvent.keyboard("{ArrowDown}");
    expect(rows[clippedIndex + 1]!.classList.contains("bg-(--search-hit-fill)")).toBe(true);
    expect(viewport.scrollTop).toBeGreaterThan(0);
  } finally {
    Object.assign(search, previous);
  }
});
