import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ProjectContentMatch } from "@t3tools/contracts/project";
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
    ] as ReadonlyArray<ProjectContentMatch>,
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

/** The palette's fixed height, which is what makes a long list scroll. */
function paletteContainer() {
  const container = document.createElement("div");
  container.className = "flex h-105 flex-col";
  return container;
}

const longResult = (count: number, matchesPerFile: number) =>
  Array.from({ length: count }, (_, index) => ({
    path: `src/file-${Math.floor(index / matchesPerFile)}.ts`,
    lineNumber: index + 1,
    lineContent: "計画",
    matchRanges: [],
  }));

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

it("counts and highlights every match of a file, not only the rendered ones", async () => {
  const matches = search.matches;
  search.matches = longResult(150, 150);
  try {
    await using _screen = await render(<ProjectContentSearchDialog onOpenChange={vi.fn()} />, {
      container: paletteContainer(),
    });
    await page.getByRole("combobox").fill("計画");
    await expect.element(page.getByText("150", { exact: true })).toBeVisible();

    // Wrapping to the last match goes past the first rendered rows.
    await userEvent.keyboard("{ArrowUp}");
    const highlighted = page.getByRole("option", { name: "150 計画", selected: true });
    await expect.element(highlighted).toBeVisible();
    const input = page.getByRole("combobox");
    await expect
      .element(input)
      .toHaveAttribute("aria-controls", page.getByRole("listbox").element().id);
    await expect.element(input).toHaveAttribute("aria-activedescendant", highlighted.element().id);
  } finally {
    search.matches = matches;
  }
});

it("selects the first match again each time the results change", async () => {
  using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile").mockImplementation(() => {});
  const matches = search.matches;
  try {
    await using _screen = await render(<ProjectContentSearchDialog onOpenChange={vi.fn()} />);
    const input = page.getByRole("combobox");
    for (const query of ["計", "計画"]) {
      search.matches = [...matches];
      await input.fill(query);
      const first = page.getByRole("option", { name: "1 計画", selected: true });
      await expect.element(first).toBeVisible();
      await expect.element(input).toHaveAttribute("aria-activedescendant", first.element().id);
      await userEvent.keyboard("{ArrowDown}{Enter}");
    }
    expect(openFile.mock.calls.map(([, path]) => path)).toEqual(["b.ts", "b.ts"]);

    // A surviving hit moves up and shows its wider match without remounting its row.
    const hit = (lineNumber: number, end: number) => ({
      path: "a.ts",
      lineNumber,
      lineContent: "const totals = 1;",
      matchRanges: [{ start: 6, end }],
    });
    search.matches = [hit(3, 9), hit(7, 9)];
    await input.fill("tot");
    const survivor = page.getByRole("option", { name: "7 const totals = 1;" });
    await expect.element(survivor).toHaveAttribute("aria-selected", "false");
    const survivorRow = survivor.element();
    expect(survivorRow.querySelector("mark")?.textContent).toBe("tot");

    search.matches = [hit(7, 12)];
    await input.fill("totals");
    await expect.element(survivor).toHaveAttribute("aria-selected", "true");
    expect(survivor.element(), "surviving search row").toBe(survivorRow);
    expect(survivorRow.querySelector("mark")?.textContent).toBe("totals");
    await expect.element(input).toHaveAttribute("aria-activedescendant", survivorRow.id);
    await userEvent.keyboard("{Enter}");
    expect(openFile).toHaveBeenLastCalledWith(threadRef, "a.ts", 7);
  } finally {
    search.matches = matches;
  }
});

it("mounts only the rows near the viewport of a long result", async () => {
  const matches = search.matches;
  search.matches = longResult(500, 12);
  try {
    await using _screen = await render(<ProjectContentSearchDialog onOpenChange={vi.fn()} />, {
      container: paletteContainer(),
    });
    const rows = page.getByRole("option");
    await page.getByRole("combobox").fill("計画");
    await expect
      .element(page.getByRole("option", { name: "1 計画", selected: true }))
      .toBeVisible();
    expect(rows.elements().length, "mounted search rows").toBeLessThan(40);

    await userEvent.keyboard("{ArrowUp}");
    await expect
      .element(page.getByRole("option", { name: "500 計画", selected: true }))
      .toBeInViewport();
    await expect.element(page.getByRole("option", { name: "495 計画" })).toBeInViewport();
    expect(rows.elements().length, "mounted search rows").toBeLessThan(40);
  } finally {
    search.matches = matches;
  }
});

it("keeps the selected match while scrolled away and starts new results at the top", async () => {
  using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile").mockImplementation(() => {});
  const matches = search.matches;
  search.matches = longResult(500, 12);
  try {
    await using _screen = await render(<ProjectContentSearchDialog onOpenChange={vi.fn()} />, {
      container: paletteContainer(),
    });
    const input = page.getByRole("combobox");
    await input.fill("計");
    await userEvent.keyboard("{ArrowDown}{ArrowDown}");
    const viewport = page
      .getByRole("listbox")
      .element()
      .closest('[data-slot="scroll-area-viewport"]')!;
    viewport.scrollTop = viewport.scrollHeight / 2;
    await expect.element(page.getByRole("option", { name: "255 計画" })).toBeInViewport();
    const selected = page.getByRole("option", { selected: true });
    await expect.element(selected).toHaveAccessibleName("3 計画");
    await expect.element(selected).not.toBeInViewport();
    await expect.element(input).toHaveAttribute("aria-activedescendant", selected.element().id);
    await userEvent.keyboard("{Enter}");
    expect(openFile).toHaveBeenLastCalledWith(threadRef, "src/file-0.ts", 3);

    search.matches = longResult(300, 12);
    await input.fill("計画");
    await expect
      .element(page.getByRole("option", { name: "1 計画", selected: true }))
      .toBeInViewport();
    expect(viewport.scrollTop).toBe(0);
  } finally {
    search.matches = matches;
  }
});
