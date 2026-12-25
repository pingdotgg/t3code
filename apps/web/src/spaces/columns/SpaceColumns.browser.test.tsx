import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { spaceBlockHoldsChildren } from "@t2code/client-runtime/spaces";
import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SpaceBlockId, SpacePageId, type SpaceBlock } from "@t2code/contracts/spaces";

import { render } from "../../../test/render";
import { SpaceEditorAdapter, type SpaceEditorBatch } from "../adapter";
import { SpaceEditor } from "../SpaceEditor";
import { id, paragraph } from "../test/adapterHarness";

const features = { columns: true } as const;

function adapter(blocks: readonly SpaceBlock[]) {
  let sequence = 0;
  return new SpaceEditorAdapter({
    target: { environmentId: EnvironmentId.make("env"), pageId: SpacePageId.make("page") },
    window: {
      revision: 0,
      completeParents: [
        null,
        ...blocks.filter((block) => spaceBlockHoldsChildren(block)).map((block) => block.id),
      ],
      blocks,
    },
    maxBlocks: 50,
    maxDepth: 8,
    maxTextLength: 10000,
    maxClipboardBytes: 20000,
    allocateId: () => SpaceBlockId.make(`new-${++sequence}`),
    allocateOrder: ({ before }) => `${before ?? ""}~${++sequence}`,
  });
}

const container = (key: string, type: string, extra: Partial<SpaceBlock> = {}): SpaceBlock => ({
  id: id(key),
  parentId: null,
  order: key,
  type,
  version: 1,
  content: {},
  ...extra,
});

const twoColumns = (): SpaceBlock[] => [
  container("l", "column_list"),
  container("c1", "column", { parentId: id("l"), order: "a" }),
  paragraph("a", "alpha", { parentId: id("c1") }),
  container("c2", "column", { parentId: id("l"), order: "b" }),
  paragraph("b", "beta", { parentId: id("c2") }),
  paragraph("z", "tail", { order: "z" }),
];

const mutationsOf = (onBatch: ReturnType<typeof vi.fn>) =>
  onBatch.mock.calls.flatMap(([batch]) => (batch as SpaceEditorBatch).mutations);
const lastMutations = (onBatch: ReturnType<typeof vi.fn>) =>
  (onBatch.mock.calls.at(-1)![0] as SpaceEditorBatch).mutations;

async function columnsMenu(item: string) {
  const list = document.querySelector<HTMLElement>('[data-space-type="column_list"]')!;
  await userEvent.hover(page.elementLocator(list), { position: { x: 2, y: 2 } });
  await userEvent.click(page.getByRole("button", { name: "Block menu" }));
  await userEvent.click(page.getByRole("menuitem", { name: item }));
}

describe("Spaces columns", () => {
  it("inserts two columns from the slash menu and saves each with a paragraph", async () => {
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
    await userEvent.keyboard("/col");
    await userEvent.click(page.getByRole("option", { name: "2 columns" }));
    await userEvent.keyboard("left");
    const inserted = mutationsOf(onBatch).flatMap((mutation) =>
      mutation.kind === "insert" ? [mutation.block] : [],
    );
    const list = inserted.find((block) => block.type === "column_list")!;
    const columns = inserted.filter((block) => block.type === "column");
    expect(columns.map((column) => column.parentId)).toEqual([list.id, list.id]);
    const written = lastMutations(onBatch).flatMap((mutation) =>
      "block" in mutation && mutation.block.type === "paragraph" ? [mutation.block] : [],
    );
    expect(written.map((block) => block.parentId)).toContain(columns[0]!.id);
    expect(inserted.filter((block) => block.parentId === columns[1]!.id)).toHaveLength(1);
  });

  it("saves text typed in the second column under that column", async () => {
    const onBatch = vi.fn();
    await using screen = await render(
      <SpaceEditor adapter={adapter(twoColumns())} blockFeatures={features} onBatch={onBatch} />,
      { router: false },
    );
    await userEvent.click(screen.getByText("beta"));
    await userEvent.keyboard("{End}!");
    const [saved] = lastMutations(onBatch);
    expect(saved).toMatchObject({ kind: "replace", block: { id: id("b"), parentId: id("c2") } });
  });

  it("adds columns up to five, removes the last, and unwraps back to plain blocks", async () => {
    const onBatch = vi.fn();
    await using _screen = await render(
      <SpaceEditor adapter={adapter(twoColumns())} blockFeatures={features} onBatch={onBatch} />,
      { router: false },
    );
    for (let added = 0; added < 3; added++) await columnsMenu("Add column");
    const columnCount = () => document.querySelectorAll("[data-space-column]").length;
    expect(columnCount()).toBe(5);
    await userEvent.hover(
      page.elementLocator(document.querySelector('[data-space-type="column_list"]')!),
      { position: { x: 2, y: 2 } },
    );
    await userEvent.click(page.getByRole("button", { name: "Block menu" }));
    await expect.element(page.getByRole("menuitem", { name: "Add column" })).toBeDisabled();
    await userEvent.keyboard("{Escape}");
    await columnsMenu("Remove last column");
    expect(columnCount()).toBe(4);
    await columnsMenu("Unwrap columns");
    expect(columnCount()).toBe(0);
    const deleted = lastMutations(onBatch).filter((mutation) => mutation.kind === "delete");
    expect(deleted.map((mutation) => mutation.blockId)).toContain(id("l"));
    const moved = lastMutations(onBatch).find(
      (mutation) => mutation.kind === "replace" && mutation.block.id === id("b"),
    );
    expect(moved).toMatchObject({ block: { parentId: null } });
  });

  it("offers columns only where the server stores them", async () => {
    await using screen = await render(<SpaceEditor adapter={adapter([paragraph("first", "")])} />, {
      router: false,
    });
    await userEvent.click(screen.getByRole("textbox", { name: "Page editor" }));
    await userEvent.keyboard("/col");
    await expect.element(page.getByRole("option", { name: "2 columns" })).not.toBeInTheDocument();
  });
});
