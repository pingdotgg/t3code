import { describe, expect, it, vi } from "vite-plus/test";
import { page, userEvent } from "vite-plus/test/browser";
import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import {
  SpaceBlockId,
  SpacePageId,
  type SpaceBlock,
  type SpaceBookmarkPreviewResult,
} from "@t2code/contracts/spaces";

import { render } from "../../../test/render";
import { SpaceEditorAdapter, type SpaceEditorBatch } from "../adapter";
import { SpaceEditor } from "../SpaceEditor";
import { id, paragraph } from "../test/adapterHarness";

const features = { bookmarks: true } as const;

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

const bookmark = (content: Record<string, string>): SpaceBlock => ({
  id: id("bm"),
  parentId: null,
  order: "a",
  type: "bookmark",
  version: 1,
  content,
});

const ok = (title: string, description?: string): SpaceBookmarkPreviewResult => ({
  status: "ok",
  title,
  ...(description ? { description } : {}),
});

const savedBookmarks = (onBatch: ReturnType<typeof vi.fn>) =>
  onBatch.mock.calls.flatMap(([batch]) =>
    (batch as SpaceEditorBatch).mutations.flatMap((mutation) =>
      "block" in mutation && mutation.block.type === "bookmark" ? [mutation.block] : [],
    ),
  );

async function addBookmark(screen: Awaited<ReturnType<typeof render>>, address: string) {
  await userEvent.click(screen.getByRole("textbox", { name: "Page editor" }));
  await userEvent.keyboard("/book");
  await userEvent.click(page.getByRole("option", { name: "Bookmark" }));
  await userEvent.fill(page.getByRole("textbox", { name: "Web address" }), address);
  await userEvent.keyboard("{Enter}");
}

describe("Spaces bookmark", () => {
  it("inserts the card at once, then fills in the fetched title and description", async () => {
    const onBatch = vi.fn();
    const release: { current: (result: SpaceBookmarkPreviewResult) => void } = {
      current: () => {},
    };
    const preview = vi.fn(
      () => new Promise<SpaceBookmarkPreviewResult>((resolve) => (release.current = resolve)),
    );
    await using screen = await render(
      <SpaceEditor
        adapter={adapter([paragraph("first", "")])}
        blockFeatures={features}
        onBookmarkPreview={preview}
        onBatch={onBatch}
      />,
      { router: false },
    );
    await addBookmark(screen, "https://example.com/docs");
    await expect.element(page.getByText("Loading preview…")).toBeVisible();
    expect(preview).toHaveBeenCalledWith("https://example.com/docs");
    expect(savedBookmarks(onBatch).at(-1)?.content).toEqual({ url: "https://example.com/docs" });
    release.current(ok("Example docs", "Everything about it"));
    await expect.element(page.getByText("Example docs")).toBeVisible();
    await expect.element(page.getByText("Everything about it")).toBeVisible();
    expect(savedBookmarks(onBatch).at(-1)?.content).toEqual({
      url: "https://example.com/docs",
      title: "Example docs",
      description: "Everything about it",
    });
  });

  it("keeps the address-only card when no preview is available", async () => {
    const onBatch = vi.fn();
    const preview = vi.fn(async () => ({ status: "unavailable", reason: "blocked" }) as const);
    await using screen = await render(
      <SpaceEditor
        adapter={adapter([paragraph("first", "")])}
        blockFeatures={features}
        onBookmarkPreview={preview}
        onBatch={onBatch}
      />,
      { router: false },
    );
    await addBookmark(screen, "https://intranet.example/wiki");
    await expect
      .element(page.getByText("intranet.example", { exact: false }).first())
      .toBeVisible();
    expect(preview).toHaveBeenCalledTimes(1);
    await expect.element(page.getByText("Loading preview…")).not.toBeInTheDocument();
    expect(page.getByText("No preview is available").elements()).toHaveLength(0);
    expect(savedBookmarks(onBatch).at(-1)?.content).toEqual({
      url: "https://intranet.example/wiki",
    });
  });

  it("refuses an address that is not http or https", async () => {
    const onBatch = vi.fn();
    await using screen = await render(
      <SpaceEditor
        adapter={adapter([paragraph("first", "")])}
        blockFeatures={features}
        onBookmarkPreview={vi.fn()}
        onBatch={onBatch}
      />,
      { router: false },
    );
    await addBookmark(screen, "ftp://example.com/file");
    await expect.element(page.getByText("Use an http or https address.")).toBeVisible();
    expect(savedBookmarks(onBatch)).toHaveLength(0);
    await userEvent.keyboard("{Escape}");
    await expect
      .element(page.getByRole("textbox", { name: "Web address" }))
      .not.toBeInTheDocument();
  });

  it("links out safely and refreshes the preview from the block menu", async () => {
    const onBatch = vi.fn();
    const preview = vi.fn(async () => ok("Fresh title"));
    await using _screen = await render(
      <SpaceEditor
        adapter={adapter([bookmark({ url: "https://example.com/a", title: "Old title" })])}
        blockFeatures={features}
        onBookmarkPreview={preview}
        onBatch={onBatch}
      />,
      { router: false },
    );
    const link = page.getByRole("link");
    await expect.element(link).toHaveAttribute("href", "https://example.com/a");
    await expect.element(link).toHaveAttribute("target", "_blank");
    const rel = link.element().getAttribute("rel") ?? "";
    expect(rel.split(" ").sort()).toEqual(["nofollow", "noopener", "noreferrer"]);
    await userEvent.hover(link);
    await userEvent.click(page.getByRole("button", { name: "Block menu" }));
    await userEvent.click(page.getByRole("menuitem", { name: "Refresh preview" }));
    await expect.element(page.getByText("Fresh title")).toBeVisible();
    expect(preview).toHaveBeenCalledWith("https://example.com/a");
    expect(savedBookmarks(onBatch).at(-1)?.content).toEqual({
      url: "https://example.com/a",
      title: "Fresh title",
    });
  });

  it("keeps a stored bookmark with an unsafe address read only, with no link", async () => {
    await using _screen = await render(
      <SpaceEditor
        adapter={adapter([bookmark({ url: "javascript:alert(1)", title: "Odd" })])}
        blockFeatures={features}
        onBookmarkPreview={vi.fn()}
      />,
      { router: false },
    );
    await expect.element(page.getByText("bookmark (read only)")).toBeVisible();
    expect(page.getByRole("link").elements()).toHaveLength(0);
  });

  it("offers Bookmark only where the server stores it", async () => {
    await using screen = await render(<SpaceEditor adapter={adapter([paragraph("first", "")])} />, {
      router: false,
    });
    await userEvent.click(screen.getByRole("textbox", { name: "Page editor" }));
    await userEvent.keyboard("/");
    await expect.element(page.getByRole("option", { name: "Heading 1" })).toBeVisible();
    await expect.element(page.getByRole("option", { name: "Bookmark" })).not.toBeInTheDocument();
  });
});
