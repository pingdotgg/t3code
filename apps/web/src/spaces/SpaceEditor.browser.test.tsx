import { Profiler } from "react";
import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import {
  SpaceBlockId,
  SpaceId,
  SpacePageId,
  SpaceReceiptEpoch,
  type SpaceBlock,
} from "@t2code/contracts/spaces";

import { render } from "../../test/render";
import { SpaceEditorAdapter } from "./adapter";
import { SpaceDocumentController } from "./documentController";
import { SpaceEditor } from "./SpaceEditor";
import { SpaceEditorBridge } from "./editorBridge";

function adapter(blocks: boolean | readonly SpaceBlock[] = true) {
  let sequence = 0;
  return new SpaceEditorAdapter({
    target: { environmentId: EnvironmentId.make("env"), pageId: SpacePageId.make("page") },
    window: {
      revision: 0,
      completeParents: [null],
      blocks: Array.isArray(blocks)
        ? blocks
        : !blocks
          ? []
          : [
              {
                id: SpaceBlockId.make("first"),
                parentId: null,
                order: "a",
                type: "paragraph",
                version: 1,
                content: { runs: [{ text: "Hello page", marks: [] }] },
              },
            ],
    },
    maxBlocks: 50,
    maxDepth: 8,
    maxTextLength: 10000,
    maxClipboardBytes: 20000,
    allocateId: () => SpaceBlockId.make(`new-${++sequence}`),
    allocateOrder: ({ before }) => `${before ?? ""}~${++sequence}`,
  });
}

async function emptyPageBridge() {
  const now = "2026-10-26T00:00:00.000Z";
  const key = { environmentId: EnvironmentId.make("env"), pageId: SpacePageId.make("page") };
  const spaceId = SpaceId.make("space");
  const offline = async (): Promise<never> => {
    throw new Error("No backend in editor test");
  };
  const controller = new SpaceDocumentController(
    key,
    {
      adapter: { getMutationAdmission: offline, save: offline, lookupReceipt: offline },
      drafts: { load: async () => null, write: async () => {} },
      createMutationId: () => "unused",
      maxLoadedBlocks: 100,
      maxMutations: 100,
    },
    {
      getPage: async () => ({
        page: {
          id: key.pageId,
          spaceId,
          title: "Page",
          revision: 1,
          rootOrder: "1",
          createdAt: now,
          updatedAt: now,
        },
        space: {
          id: spaceId,
          title: "Space",
          revision: 1,
          rootOrderRevision: 1,
          isDefault: true,
          createdAt: now,
          updatedAt: now,
        },
        mutationAdmission: {
          epoch: SpaceReceiptEpoch.make("unused"),
          acceptsUntil: now,
          retainUntil: now,
        },
      }),
      readBlocks: async () => ({ revision: 1, blocks: [], nextCursor: null }),
      windowLimit: () => 100,
    },
  );
  await controller.open();
  let ids = 0;
  return new SpaceEditorBridge(controller, () => SpaceBlockId.make(`fresh-${++ids}`));
}

describe("SpaceEditor", () => {
  it("shows the page contents once the editor mounts, before any edit", async () => {
    // The bare editor renders no links or navigation.
    await using screen = await render(<SpaceEditor adapter={adapter()} />, { router: false });
    await expect.element(screen.getByRole("textbox", { name: "Page editor" })).toBeVisible();
    await expect.element(screen.getByText("Hello page")).toBeVisible();
  });

  it("lets an empty page be typed into without opening a menu", async () => {
    const onBatch = vi.fn();
    // The bare editor renders no links or navigation.
    await using screen = await render(<SpaceEditor adapter={adapter(false)} onBatch={onBatch} />, {
      router: false,
    });
    await userEvent.click(screen.getByRole("textbox", { name: "Page editor" }));
    await userEvent.keyboard("Hello");
    await expect.element(screen.getByText("Hello")).toBeVisible();
    const batch = onBatch.mock.calls.at(-1)?.[0];
    expect(JSON.stringify(batch)).toContain("Hello");
    expect(JSON.stringify(batch)).toContain("paragraph");
  });

  it("lets an empty saved page be typed into on first click", async () => {
    const bridge = await emptyPageBridge();
    // The bare editor renders no links or navigation.
    await using screen = await render(<SpaceEditor adapter={bridge.adapter} bridge={bridge} />, {
      router: false,
    });
    await userEvent.click(screen.getByRole("textbox", { name: "Page editor" }));
    await userEvent.keyboard("Hello");
    await expect.element(screen.getByText("Hello")).toBeVisible();
  });

  it("turns a slash command into the chosen block and removes the slash text", async () => {
    const onBatch = vi.fn();
    // The bare editor renders no links or navigation.
    await using screen = await render(<SpaceEditor adapter={adapter(false)} onBatch={onBatch} />, {
      router: false,
    });
    await userEvent.click(screen.getByRole("textbox", { name: "Page editor" }));
    await userEvent.keyboard("/");
    await expect.element(screen.getByRole("option", { name: "Heading 1" })).toBeVisible();
    await userEvent.keyboard("h1{Enter}");
    await expect.element(screen.getByRole("heading", { level: 1 })).toBeVisible();
    const batch = JSON.stringify(onBatch.mock.calls.at(-1)?.[0]);
    expect(batch).toContain("heading");
    expect(batch).not.toContain("/");
  });

  it("offers a Page slash command that reports the cursor block after removing the slash text", async () => {
    const onCreatePage = vi.fn();
    const bridge = await emptyPageBridge();
    // The bare editor renders no links or navigation.
    await using screen = await render(
      <SpaceEditor adapter={bridge.adapter} bridge={bridge} onCreatePage={onCreatePage} />,
      { router: false },
    );
    await userEvent.click(screen.getByRole("textbox", { name: "Page editor" }));
    await userEvent.keyboard("/page");
    await expect.element(screen.getByRole("option", { name: "Page" })).toBeVisible();
    await userEvent.keyboard("{Enter}");
    expect(onCreatePage).toHaveBeenCalledTimes(1);
    expect(onCreatePage.mock.calls[0]?.[0]).toEqual(expect.any(String));
    expect(
      screen.getByRole("textbox", { name: "Page editor" }).element().textContent,
    ).not.toContain("/page");
  });

  it("hides the Page slash command without a create handler", async () => {
    // The bare editor renders no links or navigation.
    await using screen = await render(<SpaceEditor adapter={adapter(false)} />, {
      router: false,
    });
    await userEvent.click(screen.getByRole("textbox", { name: "Page editor" }));
    await userEvent.keyboard("/");
    await expect.element(screen.getByRole("option", { name: "Heading 1" })).toBeVisible();
    await expect.element(screen.getByRole("option", { name: "Page" })).not.toBeInTheDocument();
  });

  it("formats selected text from the selection toolbar", async () => {
    const onBatch = vi.fn();
    // The bare editor renders no links or navigation.
    await using screen = await render(<SpaceEditor adapter={adapter()} onBatch={onBatch} />, {
      router: false,
    });
    await userEvent.dblClick(screen.getByText("Hello page"));
    await userEvent.click(screen.getByRole("button", { name: "Bold" }));
    expect(JSON.stringify(onBatch.mock.calls.at(-1)?.[0])).toContain("bold");
  });

  it("turns markdown shortcuts at the start of a block into styled blocks", async () => {
    const onBatch = vi.fn();
    await using screen = await render(<SpaceEditor adapter={adapter(false)} onBatch={onBatch} />, {
      router: false,
    });
    await userEvent.click(screen.getByRole("textbox", { name: "Page editor" }));
    await userEvent.keyboard("- item");
    expect(JSON.stringify(onBatch.mock.calls.at(-1)?.[0])).toContain("bulleted_item");
    await userEvent.keyboard("{Enter}{Enter}## Title");
    const batch = JSON.stringify(onBatch.mock.calls.at(-1)?.[0]);
    expect(batch).toContain('"level":2');
    expect(batch).not.toContain("## ");
  });

  it("exits an empty list item on Enter and an empty quote on Backspace", async () => {
    const onBatch = vi.fn();
    await using screen = await render(<SpaceEditor adapter={adapter(false)} onBatch={onBatch} />, {
      router: false,
    });
    await userEvent.click(screen.getByRole("textbox", { name: "Page editor" }));
    await userEvent.keyboard("[[] task{Enter}");
    expect(screen.getByRole("checkbox").elements()).toHaveLength(2);
    await userEvent.keyboard("{Enter}after");
    expect(screen.getByRole("checkbox").elements()).toHaveLength(1);
    expect(JSON.stringify(onBatch.mock.calls.at(-1)?.[0])).toContain("after");
    await userEvent.keyboard("{Enter}> ");
    expect(document.querySelectorAll("blockquote")).toHaveLength(1);
    await userEvent.keyboard("{Backspace}more");
    expect(document.querySelectorAll("blockquote")).toHaveLength(0);
    await expect.element(screen.getByText("more")).toBeVisible();
  });

  it("toggles a to-do from its checkbox", async () => {
    await using screen = await render(<SpaceEditor adapter={adapter(false)} />, { router: false });
    await userEvent.click(screen.getByRole("textbox", { name: "Page editor" }));
    await userEvent.keyboard("[[] task");
    const box = screen.getByRole("checkbox", { name: "Done" });
    await userEvent.click(box);
    await expect.element(screen.getByRole("checkbox", { name: "Done" })).toBeChecked();
  });

  it("inserts a code block at the caret instead of the end of the page", async () => {
    const onBatch = vi.fn();
    await using screen = await render(<SpaceEditor adapter={adapter()} onBatch={onBatch} />, {
      router: false,
    });
    await userEvent.click(screen.getByText("Hello page"));
    await userEvent.keyboard("{Enter}/code{Enter}");
    expect(JSON.stringify(onBatch.mock.calls.at(-1)?.[0])).toContain('"type":"code"');
  });

  it("adds a block below from the hover handle and opens the slash menu", async () => {
    const onBatch = vi.fn();
    await using screen = await render(<SpaceEditor adapter={adapter()} onBatch={onBatch} />, {
      router: false,
    });
    await userEvent.hover(screen.getByText("Hello page"));
    await userEvent.click(screen.getByRole("button", { name: "Add block below" }));
    await expect.element(screen.getByRole("option", { name: "Heading 1" })).toBeVisible();
    expect(JSON.stringify(onBatch.mock.calls.at(-1)?.[0])).toContain('"kind":"insert"');
  });

  it("duplicates and deletes a block from the handle menu", async () => {
    await using screen = await render(<SpaceEditor adapter={adapter()} />, { router: false });
    await userEvent.hover(screen.getByText("Hello page"));
    await userEvent.click(screen.getByRole("button", { name: "Block menu" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Duplicate" }));
    expect(screen.getByText("Hello page").elements()).toHaveLength(2);
    await userEvent.hover(screen.getByText("Hello page").first());
    await userEvent.click(screen.getByRole("button", { name: "Block menu" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Delete block" }));
    expect(screen.getByText("Hello page").elements()).toHaveLength(1);
  });

  it("splits a block at the caret and joins it back from the handle menu", async () => {
    await using screen = await render(<SpaceEditor adapter={adapter()} />, { router: false });
    await userEvent.click(screen.getByText("Hello page"));
    await expect.element(screen.getByRole("textbox", { name: "Page editor" })).toHaveFocus();
    await userEvent.keyboard("{Home}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}{ArrowRight}");
    await userEvent.hover(screen.getByText("Hello page"));
    await userEvent.click(screen.getByRole("button", { name: "Block menu" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Split block" }));
    await expect.element(screen.getByText("Hello", { exact: true })).toBeVisible();
    await expect.element(screen.getByText("page", { exact: true })).toBeVisible();
    await userEvent.hover(screen.getByText("page", { exact: true }));
    await userEvent.click(screen.getByRole("button", { name: "Block menu" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Join with previous" }));
    await expect.element(screen.getByText("Hello page")).toBeVisible();
  });

  it("shows no block handle on a read-only editor", async () => {
    await using screen = await render(<SpaceEditor adapter={adapter()} editable={false} />, {
      router: false,
    });
    await userEvent.hover(screen.getByText("Hello page"));
    await expect
      .element(screen.getByRole("button", { name: "Block menu" }))
      .not.toBeInTheDocument();
  });

  it("hides the selection toolbar when the editor loses focus", async () => {
    await using screen = await render(<SpaceEditor adapter={adapter()} />, { router: false });
    await userEvent.dblClick(screen.getByText("Hello page"));
    await expect.element(screen.getByRole("button", { name: "Bold" })).toBeVisible();
    await userEvent.click(document.body);
    await expect.element(screen.getByRole("button", { name: "Bold" })).not.toBeInTheDocument();
  });

  it("re-renders none of the editor chrome while typing in a block", async () => {
    const commits = vi.fn();
    await using screen = await render(
      <Profiler id="editor" onRender={commits}>
        <SpaceEditor adapter={adapter()} />
      </Profiler>,
      { router: false },
    );
    await userEvent.click(screen.getByText("Hello page"));
    await userEvent.keyboard("{End}");
    await expect.element(screen.getByRole("textbox", { name: "Page editor" })).toHaveFocus();
    const before = commits.mock.calls.length;
    await userEvent.keyboard("abc");
    await expect.element(screen.getByText("Hello pageabc")).toBeVisible();
    expect(commits.mock.calls.length).toBe(before);
  });

  it("changes a code block's language from its menu and keeps typing in the code text", async () => {
    const onBatch = vi.fn();
    const block: SpaceBlock = {
      id: SpaceBlockId.make("code"),
      parentId: null,
      order: "a",
      type: "code",
      version: 1,
      content: { text: "let x", language: "" },
    };
    // The bare editor renders no links or navigation.
    await using screen = await render(
      <SpaceEditor adapter={adapter([block])} onBatch={onBatch} />,
      {
        router: false,
      },
    );
    await userEvent.click(screen.getByRole("combobox", { name: /Code language/ }));
    await userEvent.click(page.getByRole("option", { name: "TypeScript" }));
    await vi.waitFor(() =>
      expect(JSON.stringify(onBatch.mock.calls.at(-1)?.[0])).toContain("typescript"),
    );
    await userEvent.keyboard("!");
    await vi.waitFor(() =>
      expect(JSON.stringify(onBatch.mock.calls.at(-1)?.[0])).toContain("let x!"),
    );
    expect(JSON.stringify(onBatch.mock.calls.at(-1)?.[0])).toContain("typescript");
  });

  it("changes a callout's icon from its icon button", async () => {
    const onBatch = vi.fn();
    const block: SpaceBlock = {
      id: SpaceBlockId.make("callout"),
      parentId: null,
      order: "a",
      type: "callout",
      version: 1,
      content: { icon: "💡", runs: [{ text: "Heads up", marks: [] }] },
    };
    // The bare editor renders no links or navigation.
    await using screen = await render(
      <SpaceEditor adapter={adapter([block])} onBatch={onBatch} />,
      {
        router: false,
      },
    );
    await userEvent.click(screen.getByRole("button", { name: "Change callout icon" }));
    await userEvent.click(page.getByRole("button", { name: "Use 📌" }));
    await vi.waitFor(() => expect(JSON.stringify(onBatch.mock.calls.at(-1)?.[0])).toContain("📌"));
  });
});
