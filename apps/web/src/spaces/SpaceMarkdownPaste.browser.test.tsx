import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import { SpaceBlockId, SpacePageId, type SpaceBlock } from "@t2code/contracts/spaces";
import * as Atom from "effect/reactivity/Atom";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";

import { render, type Screen } from "../../test/render";
import { toastManager } from "../components/ui/toast";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { spaceAskAgentAtom } from "./agent/askAgentState";
import { SpaceEditorAdapter, type SpaceEditorBatch } from "./adapter";
import { clipboardType } from "./adapterModel";
import { SpaceEditor } from "./SpaceEditor";
import { loadSpaceMarkdown } from "./spaceMarkdownLoader";

vi.mock(import("../state/spaces"), async (original) => {
  const actual = await original();
  return {
    ...actual,
    spacesEnvironment: {
      ...actual.spacesEnvironment,
      askAgent: { permissionAtom: () => Atom.make(true) },
    } as never,
  };
});

const clipboard = vi.hoisted(() => ({ written: vi.fn() }));

vi.mock(import("~/hooks/useCopyToClipboard"), async (original) => ({
  ...(await original()),
  writeTextToClipboard: ((text: string) => {
    clipboard.written(text);
    return Promise.resolve(true);
  }) as never,
}));

vi.mock(import("./spacesFeatures"), async (original) => ({
  ...(await original()),
  useSpacesFeatures: (() => ({ agentAsk: true })) as never,
}));

const target = { environmentId: EnvironmentId.make("env"), pageId: SpacePageId.make("page") };

const paragraph = (key: string, text: string): SpaceBlock => ({
  id: SpaceBlockId.make(key),
  parentId: null,
  order: key,
  type: "paragraph",
  version: 1,
  content: { runs: text === "" ? [] : [{ text, marks: [] }] },
});

function adapter(blocks: readonly SpaceBlock[], maxBlocks = 100) {
  let sequence = 0;
  return new SpaceEditorAdapter({
    target,
    window: { revision: 0, completeParents: [null], blocks },
    maxBlocks,
    maxDepth: 8,
    maxTextLength: 10000,
    maxClipboardBytes: 20000,
    allocateId: () => SpaceBlockId.make(`new-${++sequence}`),
    allocateOrder: ({ before }) => `${before ?? ""}~${++sequence}`,
  });
}

function paste(element: Element, data: Record<string, string>) {
  const clipboardData = new DataTransfer();
  for (const [type, value] of Object.entries(data)) clipboardData.setData(type, value);
  element.dispatchEvent(
    new ClipboardEvent("paste", { clipboardData, bubbles: true, cancelable: true }),
  );
}

async function pasteInto(screen: Screen, data: Record<string, string>) {
  const box = screen.getByRole("textbox", { name: "Page editor" });
  await userEvent.click(box);
  await loadSpaceMarkdown();
  paste(box.element(), data);
}

const MARKDOWN = "# Plan\n\n- one\n- two\n\n```ts\nconst x = 1;\n```";
const types = (onBatch: ReturnType<typeof vi.fn>) =>
  (
    onBatch.mock.calls.flatMap(([batch]) => (batch as SpaceEditorBatch).mutations) as {
      kind: string;
      block?: { type: string };
    }[]
  ).flatMap((mutation) => (mutation.block ? [mutation.block.type] : []));

const resetAskAgent = () => ({
  [Symbol.dispose]: () => appAtomRegistry.set(spaceAskAgentAtom, null),
});

describe("Markdown paste", () => {
  it("turns pasted Markdown into blocks and replaces the empty block holding the caret", async () => {
    const onBatch = vi.fn();
    await using screen = await render(
      <SpaceEditor adapter={adapter([paragraph("first", "")])} onBatch={onBatch} />,
      { router: false },
    );
    await pasteInto(screen, { "text/plain": MARKDOWN });
    await expect.element(page.getByRole("heading", { name: "Plan" })).toBeVisible();
    await expect.element(screen.getByText("two")).toBeVisible();
    expect(types(onBatch)).toEqual(expect.arrayContaining(["heading", "bulleted_item", "code"]));
  });

  it("keeps the caret block and inserts after it when that block has text", async () => {
    const onBatch = vi.fn();
    await using screen = await render(
      <SpaceEditor adapter={adapter([paragraph("first", "Hello page")])} onBatch={onBatch} />,
      { router: false },
    );
    await pasteInto(screen, { "text/plain": MARKDOWN });
    await expect.element(screen.getByText("Hello page")).toBeVisible();
    await expect.element(page.getByRole("heading", { name: "Plan" })).toBeVisible();
  });

  it("pastes a Markdown table as a table block where the server stores tables, else as code", async () => {
    const table = "| Name | Role |\n| --- | --- |\n| Ada | Maker |";
    const on = vi.fn();
    await using screen = await render(
      <SpaceEditor
        adapter={adapter([paragraph("first", "")])}
        blockFeatures={{ tables: true }}
        onBatch={on}
      />,
      { router: false },
    );
    await pasteInto(screen, { "text/plain": table });
    await expect.element(page.getByRole("cell", { name: "Ada" })).toBeVisible();
    expect(types(on)).toContain("table");
    const off = vi.fn();
    await using plain = await render(
      <SpaceEditor adapter={adapter([paragraph("first", "")])} onBatch={off} />,
      { router: false },
    );
    await pasteInto(plain, { "text/plain": table });
    await expect
      .element(plain.getByRole("combobox", { name: "Code language: Markdown" }))
      .toBeVisible();
    expect(types(off)).toEqual(expect.arrayContaining(["code"]));
    expect(types(off)).not.toContain("table");
  });

  it("pastes plain text for a single line", async () => {
    const onBatch = vi.fn();
    await using screen = await render(
      <SpaceEditor adapter={adapter([paragraph("first", "")])} onBatch={onBatch} />,
      { router: false },
    );
    await pasteInto(screen, { "text/plain": "**bold** words" });
    await expect.element(screen.getByText("**bold** words")).toBeVisible();
    expect(types(onBatch)).not.toContain("heading");
  });

  it("pastes plain text inside a code block", async () => {
    const onBatch = vi.fn();
    const code: SpaceBlock = {
      ...paragraph("code", ""),
      type: "code",
      content: { text: "", language: "" },
    };
    await using inCode = await render(<SpaceEditor adapter={adapter([code])} onBatch={onBatch} />, {
      router: false,
    });
    await pasteInto(inCode, { "text/plain": "# Not a heading\n- not a list" });
    await expect.element(inCode.getByText("# Not a heading")).toBeVisible();
    expect(types(onBatch)).not.toContain("bulleted_item");
  });

  it("lets the T2 block clipboard win over Markdown text", async () => {
    const onBatch = vi.fn();
    const blocks = JSON.stringify({
      source: target,
      blocks: [paragraph("copied", "Copied block")],
    });
    await using screen = await render(
      <SpaceEditor adapter={adapter([paragraph("first", "Hello page")])} onBatch={onBatch} />,
      { router: false },
    );
    await pasteInto(screen, { [clipboardType]: blocks, "text/plain": MARKDOWN });
    await expect.element(screen.getByText("Copied block")).toBeVisible();
    expect(types(onBatch)).not.toContain("heading");
  });

  it("truncates a long paste to the room left and says so", async () => {
    using add = vi.spyOn(toastManager, "add");
    const lines = Array.from({ length: 30 }, (_, index) => `- item ${index}`).join("\n");
    await using _screen = await render(
      <SpaceEditor adapter={adapter([paragraph("first", "Hello page")], 10)} />,
      { router: false },
    );
    await pasteInto(_screen, { "text/plain": lines });
    expect(add).toHaveBeenCalledWith(
      expect.objectContaining({ title: expect.stringContaining("Only the first 9 blocks") }),
    );
  });
});

describe("Markdown copy", () => {
  it("puts the copied blocks on the clipboard as Markdown next to the T2 payload", async () => {
    await using _screen = await render(
      <SpaceEditor
        adapter={adapter([
          {
            ...paragraph("h", "Plan"),
            type: "heading",
            content: { level: 2, runs: [{ text: "Plan", marks: [] }] },
          },
          paragraph("p", "Hello"),
        ])}
      />,
      { router: false },
    );
    const box = page.getByRole("textbox", { name: "Page editor" });
    await userEvent.click(box);
    await userEvent.keyboard("{Control>}a{/Control}");
    await loadSpaceMarkdown();
    const clipboardData = new DataTransfer();
    box
      .element()
      .dispatchEvent(
        new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true }),
      );
    expect(clipboardData.getData("text/plain")).toBe("## Plan\n\nHello");
    expect(clipboardData.getData(clipboardType)).toContain('"Plan"');
  });

  it("keeps the full selected text when the selection starts and ends inside blocks", async () => {
    await using _screen = await render(
      <SpaceEditor
        adapter={adapter([
          paragraph("a", "Alpha"),
          paragraph("b", "Beta"),
          paragraph("c", "Gamma"),
        ])}
      />,
      { router: false },
    );
    const box = page.getByRole("textbox", { name: "Page editor" });
    await userEvent.click(box);
    await userEvent.keyboard("{Control>}{Home}{/Control}{ArrowRight}");
    await userEvent.keyboard("{Shift>}{ArrowDown}{ArrowDown}{End}{/Shift}");
    await loadSpaceMarkdown();
    const clipboardData = new DataTransfer();
    box
      .element()
      .dispatchEvent(
        new ClipboardEvent("copy", { clipboardData, bubbles: true, cancelable: true }),
      );
    expect(clipboardData.getData("text/plain")).toBe("lpha\nBeta\nGamma");
  });
});

describe("Ask agent from the editor", () => {
  it("opens the dialog for the selected text with its block and comment anchor", async () => {
    using _reset = resetAskAgent();
    await using screen = await render(
      <SpaceEditor adapter={adapter([paragraph("first", "Hello page")])} />,
      { router: false },
    );
    await userEvent.dblClick(screen.getByText("Hello page"));
    await userEvent.click(page.getByRole("button", { name: "Ask agent" }));
    expect(appAtomRegistry.get(spaceAskAgentAtom)).toMatchObject({
      environmentId: target.environmentId,
      pageId: target.pageId,
      blockId: "first",
      quote: expect.stringMatching(/^(Hello|page)$/),
      comment: { blockId: "first", anchor: { kind: "range" } },
    });
  });

  it("asks about a block from its handle and copies it as Markdown", async () => {
    using _reset = resetAskAgent();
    await using screen = await render(
      <SpaceEditor adapter={adapter([paragraph("first", "Hello page")])} />,
      { router: false },
    );
    await userEvent.hover(screen.getByText("Hello page"));
    await userEvent.click(page.getByRole("button", { name: "Block menu" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Copy as Markdown" }));
    await vi.waitFor(() => expect(clipboard.written).toHaveBeenCalledWith("Hello page"));
    await userEvent.hover(screen.getByText("Hello page"));
    await userEvent.click(page.getByRole("button", { name: "Block menu" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Ask agent…" }));
    expect(appAtomRegistry.get(spaceAskAgentAtom)).toMatchObject({
      blockId: "first",
      comment: { blockId: "first", anchor: { kind: "block" } },
    });
  });

  it("offers Ask agent on an empty page and opens it for the page", async () => {
    using _reset = resetAskAgent();
    await using screen = await render(<SpaceEditor adapter={adapter([])} />, { router: false });
    const hint = screen.getByRole("button", {
      name: "Ask an agent to write or improve this page.",
    });
    await userEvent.click(hint);
    const asked = appAtomRegistry.get(spaceAskAgentAtom);
    expect(asked).toMatchObject({ environmentId: target.environmentId, pageId: target.pageId });
    expect(asked?.blockId).toBeUndefined();
  });
});

describe("Agent highlights", () => {
  it("marks the changed blocks and clears them when the set empties", async () => {
    const source = adapter([paragraph("first", "Hello page"), paragraph("second", "Other")]);
    const changed = new Set([SpaceBlockId.make("first")]);
    await using screen = await render(<SpaceEditor adapter={source} agentChanges={changed} />, {
      router: false,
    });
    const block = (text: string) =>
      page.elementLocator(screen.getByText(text).element().closest("[data-space-block]")!);
    await expect.element(block("Hello page")).toHaveClass("space-agent-changed");
    await expect.element(block("Other")).not.toHaveClass("space-agent-changed");
    await screen.rerender(<SpaceEditor adapter={source} agentChanges={new Set()} />);
    await expect.element(block("Hello page")).not.toHaveClass("space-agent-changed");
    await screen.rerender(
      <SpaceEditor adapter={source} agentChanges={new Set([SpaceBlockId.make("second")])} />,
    );
    await expect.element(block("Other")).toHaveClass("space-agent-changed");
  });
});
