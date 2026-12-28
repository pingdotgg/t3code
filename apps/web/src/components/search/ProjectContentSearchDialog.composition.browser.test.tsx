import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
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

it("counts and announces every match of a file, not only the rendered ones", async () => {
  const matches = search.matches;
  search.matches = Array.from({ length: 150 }, (_, index) => ({
    path: "big.ts",
    lineNumber: index + 1,
    lineContent: "計画",
    matchRanges: [],
  }));
  try {
    await using _screen = await render(<ProjectContentSearchDialog onOpenChange={vi.fn()} />);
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

it("keeps the active descendant on arrow movement and resets it when results change", async () => {
  using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile").mockImplementation(() => {});
  const matches = search.matches;
  try {
    await using _screen = await render(<ProjectContentSearchDialog onOpenChange={vi.fn()} />);
    const input = page.getByRole("combobox");
    for (const query of ["計", "計画"]) {
      search.matches = [...matches];
      await input.fill(query);
      await expect
        .element(page.getByRole("option", { name: "1 計画", selected: true }))
        .toBeVisible();
      await expect
        .element(input)
        .toHaveAttribute(
          "aria-activedescendant",
          page.getByRole("option", { name: "1 計画", selected: true }).element().id,
        );
      await userEvent.keyboard("{ArrowDown}");
      const moved = page.getByRole("option", { name: "2 計画", selected: true });
      await expect.element(moved).toBeVisible();
      await expect.element(input).toHaveAttribute("aria-activedescendant", moved.element().id);
      await userEvent.keyboard("{Enter}");
    }
    expect(openFile.mock.calls.map(([, path]) => path)).toEqual(["b.ts", "b.ts"]);
  } finally {
    search.matches = matches;
  }
});
