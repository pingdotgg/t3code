import "~/index.css";

import { EnvironmentId, ThreadId } from "@t3tools/contracts";
import type { ReactElement } from "react";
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

/** Bounds the results to a fixed height, as the command palette popup does. */
const renderInPalette = (dialog: ReactElement) =>
  render(<div style={{ display: "flex", flexDirection: "column", height: 448 }}>{dialog}</div>);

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

it("counts every match of a file, not only the rendered ones", async () => {
  const matches = search.matches;
  search.matches = Array.from({ length: 150 }, (_, index) => ({
    path: "big.ts",
    lineNumber: index + 1,
    lineContent: "計画",
    matchRanges: [],
  }));
  try {
    await using _screen = await renderInPalette(
      <ProjectContentSearchDialog onOpenChange={vi.fn()} />,
    );
    await page.getByRole("combobox").fill("計画");
    await expect.element(page.getByText("150", { exact: true })).toBeVisible();
  } finally {
    search.matches = matches;
  }
});

// The default search cap: 500 lines over 39 files, as a common identifier returns.
const cappedMatches = Array.from({ length: 500 }, (_, index) => ({
  path: `src/file${String(Math.floor(index / 13)).padStart(2, "0")}.ts`,
  lineNumber: (index % 13) * 10 + 1,
  lineContent: `export const value${index} = ${index};`,
  matchRanges: [],
}));

async function renderCappedResults() {
  const matches = search.matches;
  search.matches = cappedMatches;
  const screen = await renderInPalette(<ProjectContentSearchDialog onOpenChange={vi.fn()} />);
  await page.getByRole("combobox").fill("value");
  await expect.element(page.getByText("value0", { exact: false })).toBeVisible();
  return {
    resultRows: () => document.querySelectorAll('[data-slot="scroll-area-viewport"] button'),
    viewport: () => document.querySelector<HTMLElement>('[data-slot="scroll-area-viewport"]')!,
    [Symbol.asyncDispose]: async () => {
      await screen[Symbol.asyncDispose]();
      search.matches = matches;
    },
  };
}

it("mounts only the rows near the viewport when wrapping to the last match", async () => {
  await using results = await renderCappedResults();
  await userEvent.keyboard("{ArrowUp}");
  await expect.element(page.getByText("value499", { exact: false })).toBeInViewport();
  expect(
    results.resultRows().length,
    "result rows mounted after wrapping to the last match",
  ).toBeLessThan(40);
});

it("walks, scrolls and opens every match of a capped result list", async () => {
  using openFile = vi.spyOn(useRightPanelStore.getState(), "openFile").mockImplementation(() => {});
  await using results = await renderCappedResults();
  await expect.element(page.getByText("13", { exact: true }).first()).toBeVisible();

  await userEvent.keyboard("{ArrowUp}");
  const last = page.getByRole("button", { name: /value499\b/ });
  await expect.element(last).toBeInViewport();
  await expect.element(last).toHaveClass(/bg-accent/);
  await userEvent.keyboard("{ArrowUp}{ArrowUp}{Enter}");
  expect(openFile).toHaveBeenLastCalledWith(threadRef, "src/file38.ts", 31);

  await userEvent.keyboard("{ArrowDown}{ArrowDown}{ArrowDown}");
  await expect.element(page.getByRole("button", { name: /value0\b/ })).toBeInViewport();
  for (let step = 0; step < 14; step++) await userEvent.keyboard("{ArrowDown}");
  const crossed = page.getByRole("button", { name: /value14\b/ });
  await expect.element(crossed).toBeInViewport();
  await expect.element(crossed).toHaveClass(/bg-accent/);

  const viewport = results.viewport();
  viewport.scrollTop = viewport.scrollHeight / 2;
  const middle = page.getByRole("button", { name: /value250\b/ });
  await expect.element(middle).toBeInViewport();
  await userEvent.hover(middle);
  await expect.element(middle).toHaveClass(/bg-accent/);
  await userEvent.click(middle);
  expect(openFile).toHaveBeenLastCalledWith(threadRef, "src/file19.ts", 31);
});
