import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SpaceBlockId, SpacePageId, type SpaceBlock } from "@t2code/contracts/spaces";

import { render } from "../../../test/render";
import { SpaceEditorAdapter, type SpaceEditorBatch } from "../adapter";
import { SpaceEditor } from "../SpaceEditor";
import { paragraph } from "../test/adapterHarness";
import { tableBlock } from "../test/tableFixtures";

const features = { tables: true, tableOfContents: true } as const;

function adapter(blocks: readonly SpaceBlock[]) {
  let sequence = 0;
  return new SpaceEditorAdapter({
    target: { environmentId: EnvironmentId.make("env"), pageId: SpacePageId.make("page") },
    window: { revision: 0, completeParents: [null], blocks },
    maxBlocks: 50,
    maxDepth: 8,
    maxTextLength: 10000,
    maxClipboardBytes: 20000,
    allocateId: () => SpaceBlockId.make(`new-${++sequence}`),
    allocateOrder: ({ before }) => `${before ?? ""}~${++sequence}`,
  });
}

const heading = (key: string, text: string, level: 1 | 2 | 3 = 1): SpaceBlock => ({
  ...paragraph(key, text),
  type: "heading",
  content: { level, runs: [{ text, marks: [] }] },
});

const lastMutations = (onBatch: ReturnType<typeof vi.fn>) =>
  (onBatch.mock.calls.at(-1)![0] as SpaceEditorBatch).mutations;

/** The saved table content as rows of cell text. */
function savedGrid(onBatch: ReturnType<typeof vi.fn>) {
  const block = lastMutations(onBatch).flatMap((mutation) =>
    "block" in mutation && mutation.block.type === "table" ? [mutation.block] : [],
  )[0];
  const content = block?.content as { rows: { text: string }[][][] } | undefined;
  return content?.rows.map((row) => row.map((cell) => cell.map((run) => run.text).join("")));
}

const twoByTwo = () =>
  tableBlock("t", [
    ["a", "b"],
    ["c", "d"],
  ]);

async function clickCell(text: string) {
  await userEvent.click(page.getByRole("cell", { name: text }));
  await userEvent.keyboard("{End}");
}

describe("Spaces table", () => {
  it("inserts a 3 by 3 table from the slash menu and saves one table block", async () => {
    const onBatch = vi.fn();
    await using screen = await render(
      <SpaceEditor
        adapter={adapter([paragraph("first", "")])}
        blockFeatures={features}
        onBatch={onBatch}
      />,
      { router: false },
    );
    await userEvent.click(screen.getByRole("textbox", { name: "Page editor" }));
    await userEvent.keyboard("/table");
    await userEvent.click(page.getByRole("option", { name: "Table", exact: true }));
    await expect.element(page.getByRole("cell").nth(8)).toBeVisible();
    await userEvent.keyboard("Name");
    expect(savedGrid(onBatch)).toEqual([
      ["Name", "", ""],
      ["", "", ""],
      ["", "", ""],
    ]);
    const inserted = onBatch.mock.calls.flatMap(([batch]) => (batch as SpaceEditorBatch).mutations);
    expect(
      inserted.filter((mutation) => mutation.kind === "insert" && mutation.block.type === "table"),
    ).toHaveLength(1);
  });

  it("moves with Tab and Shift+Tab, and adds a row from the last cell", async () => {
    const onBatch = vi.fn();
    await using _screen = await render(
      <SpaceEditor adapter={adapter([twoByTwo()])} blockFeatures={features} onBatch={onBatch} />,
      { router: false },
    );
    await clickCell("a");
    await userEvent.keyboard("1{Tab}2{Tab}3{Tab}4{Tab}5");
    expect(savedGrid(onBatch)).toEqual([
      ["a1", "b2"],
      ["c3", "d4"],
      ["5", ""],
    ]);
    await userEvent.keyboard("{Shift>}{Tab}{/Shift}6");
    expect(savedGrid(onBatch)?.[1]).toEqual(["c3", "d46"]);
  });

  it("moves down with Enter, adds a row on the last row, and keeps a newline on Shift+Enter", async () => {
    const onBatch = vi.fn();
    await using _screen = await render(
      <SpaceEditor adapter={adapter([twoByTwo()])} blockFeatures={features} onBatch={onBatch} />,
      { router: false },
    );
    await clickCell("b");
    await userEvent.keyboard("{Enter}x");
    expect(savedGrid(onBatch)).toEqual([
      ["a", "b"],
      ["c", "dx"],
    ]);
    await userEvent.keyboard("{Enter}y");
    expect(savedGrid(onBatch)).toEqual([
      ["a", "b"],
      ["c", "dx"],
      ["", "y"],
    ]);
    await userEvent.keyboard("{Shift>}{Enter}{/Shift}z");
    expect(savedGrid(onBatch)?.[2]).toEqual(["", "y\nz"]);
  });

  it("does nothing on Backspace at a cell start", async () => {
    const onBatch = vi.fn();
    await using _screen = await render(
      <SpaceEditor adapter={adapter([twoByTwo()])} blockFeatures={features} onBatch={onBatch} />,
      { router: false },
    );
    await clickCell("b");
    await userEvent.keyboard("{Home}{Backspace}");
    expect(page.getByRole("cell").elements()).toHaveLength(4);
    expect(onBatch).not.toHaveBeenCalled();
  });

  it("ignores the Enter that commits an IME composition", async () => {
    const onBatch = vi.fn();
    await using screen = await render(
      <SpaceEditor adapter={adapter([twoByTwo()])} blockFeatures={features} onBatch={onBatch} />,
      { router: false },
    );
    await clickCell("d");
    const editor = screen.getByRole("textbox", { name: "Page editor" }).element();
    editor.dispatchEvent(new CompositionEvent("compositionstart", { bubbles: true }));
    editor.dispatchEvent(
      new KeyboardEvent("keydown", {
        key: "Enter",
        keyCode: 229,
        isComposing: true,
        bubbles: true,
        cancelable: true,
      }),
    );
    expect(onBatch).not.toHaveBeenCalled();
    editor.dispatchEvent(new CompositionEvent("compositionend", { bubbles: true }));
  });

  it("changes rows, columns and the header from the block menu", async () => {
    const onBatch = vi.fn();
    await using _screen = await render(
      <SpaceEditor adapter={adapter([twoByTwo()])} blockFeatures={features} onBatch={onBatch} />,
      { router: false },
    );
    const menu = async (item: string, role: "menuitem" | "menuitemcheckbox" = "menuitem") => {
      await userEvent.hover(page.getByRole("table"));
      await userEvent.click(page.getByRole("button", { name: "Block menu" }));
      await userEvent.click(page.getByRole(role, { name: item }));
    };
    await clickCell("a");
    await menu("Add row");
    expect(savedGrid(onBatch)).toHaveLength(3);
    await clickCell("a");
    await menu("Add column");
    expect(savedGrid(onBatch)?.[0]).toEqual(["a", "", "b"]);
    await clickCell("a");
    await menu("Delete column");
    expect(savedGrid(onBatch)?.[0]).toEqual(["", "b"]);
    await clickCell("b");
    await menu("Delete row");
    expect(savedGrid(onBatch)).toHaveLength(2);
    await menu("Header row", "menuitemcheckbox");
    const block = lastMutations(onBatch).find((mutation) => "block" in mutation);
    expect(block && "block" in block && block.block.content).toMatchObject({ headerRow: false });
    await expect
      .element(page.getByRole("table").element().closest<HTMLElement>("[data-header-row]"))
      .toHaveAttribute("data-header-row", "false");
  });

  it("offers Table and Table of contents only where the server stores them", async () => {
    await using screen = await render(<SpaceEditor adapter={adapter([paragraph("first", "")])} />, {
      router: false,
    });
    await userEvent.click(screen.getByRole("textbox", { name: "Page editor" }));
    await userEvent.keyboard("/");
    await expect.element(page.getByRole("option", { name: "Heading 1" })).toBeVisible();
    await expect.element(page.getByRole("option", { name: "Table" })).not.toBeInTheDocument();
    await expect
      .element(page.getByRole("option", { name: "Table of contents" }))
      .not.toBeInTheDocument();
  });
});

describe("Spaces table of contents", () => {
  const toc = (): SpaceBlock => ({
    ...paragraph("toc", ""),
    type: "table_of_contents",
    content: {},
  });

  it("lists the headings, follows edits and moves the caret on click", async () => {
    const onBatch = vi.fn();
    await using screen = await render(
      <SpaceEditor
        adapter={adapter([
          toc(),
          heading("h1", "Intro"),
          { ...heading("h2", "Details", 2), order: "h2" },
          { ...paragraph("p", "Body"), order: "p" },
        ])}
        blockFeatures={features}
        onBatch={onBatch}
      />,
      { router: false },
    );
    const nav = page.getByRole("navigation", { name: "Table of contents" });
    await expect.element(nav.getByRole("button", { name: "Intro" })).toBeVisible();
    await expect.element(nav.getByRole("button", { name: "Details" })).toBeVisible();
    await userEvent.click(screen.getByText("Body"));
    await userEvent.keyboard("{Home}/h3{Enter}");
    await expect.element(nav.getByRole("button", { name: "Body" })).toBeVisible();
    await userEvent.click(nav.getByRole("button", { name: "Details" }));
    await userEvent.keyboard("Z");
    await expect.element(nav.getByRole("button", { name: "ZDetails" })).toBeVisible();
  });

  it("says what to do on a page without headings", async () => {
    await using _screen = await render(
      <SpaceEditor adapter={adapter([toc(), paragraph("p", "Body")])} blockFeatures={features} />,
      { router: false },
    );
    await expect.element(page.getByText("Add headings to see them here")).toBeVisible();
  });

  it("inserts from the slash menu", async () => {
    const onBatch = vi.fn();
    await using screen = await render(
      <SpaceEditor
        adapter={adapter([paragraph("first", "")])}
        blockFeatures={features}
        onBatch={onBatch}
      />,
      { router: false },
    );
    await userEvent.click(screen.getByRole("textbox", { name: "Page editor" }));
    await userEvent.keyboard("/toc{Enter}");
    await expect.element(page.getByRole("navigation", { name: "Table of contents" })).toBeVisible();
    expect(
      lastMutations(onBatch).map((mutation) => "block" in mutation && mutation.block.type),
    ).toContain("table_of_contents");
  });
});
