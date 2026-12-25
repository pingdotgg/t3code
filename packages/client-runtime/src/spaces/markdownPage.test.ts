import { EnvironmentId } from "@t2code/contracts/baseSchemas";
import {
  SpaceBlockId,
  SpaceCursor,
  SpaceCursorStaleError,
  SpaceId,
  SpaceMutationAdmissionError,
  SpacePageId,
  SpaceReceiptEpoch,
  type SpaceBlock,
  type SpaceBlocksAppendInput,
  type SpaceBlocksAppendResult,
  type SpacePageSummary,
  type SpaceReadBlocksInput,
} from "@t2code/contracts/spaces";
import * as Schema from "effect/Schema";
import { describe, expect, it } from "vite-plus/test";

import { errorI18nMessage } from "../errors/translatable.ts";
import {
  SpaceSaveToPageError,
  markdownTitle,
  readSpacePageMarkdown,
  saveMarkdownToSpacePage,
  spaceBlocksFromMarkdown,
  spacePageMarkdownFileName,
  type SaveMarkdownToSpacePageDeps,
  type SpacePageMarkdownDeps,
  type SpaceSavePageRef,
} from "./markdownIndex.ts";

const isSaveError = Schema.is(SpaceSaveToPageError);
const environmentId = EnvironmentId.make("env");
const pageId = SpacePageId.make("page");
const spaceId = SpaceId.make("space");
const counter = (prefix: string) => {
  let next = 0;
  return () => `${prefix}${++next}`;
};
const blocksOf = (markdown: string, maxBlocks = 100) =>
  spaceBlocksFromMarkdown(markdown, {
    mintId: (
      (next) => () =>
        SpaceBlockId.make(`r${++next}`)
    )(0),
    maxBlocks,
  }).blocks;

describe("markdownTitle", () => {
  it("prefers the first heading, even after other text", () => {
    expect(markdownTitle("Some intro\n\n## The plan\n\nBody")).toBe("The plan");
    expect(markdownTitle("# Title\n\n## Later")).toBe("Title");
  });

  it("falls back to the first line of text, a list item or a code line", () => {
    expect(markdownTitle("First line\n\nSecond")).toBe("First line");
    expect(markdownTitle("- item one\n- item two")).toBe("item one");
    expect(markdownTitle("```ts\nconst a = 1;\n```")).toBe("const a = 1;");
  });

  it("clips to 80 characters and the byte limit, and is empty without text", () => {
    expect(Array.from(markdownTitle("# " + "x".repeat(200)))).toHaveLength(80);
    const title = markdownTitle("# " + "é".repeat(60), 40);
    expect(new TextEncoder().encode(JSON.stringify(title)).length).toBeLessThanOrEqual(40);
    expect(markdownTitle("")).toBe("");
    expect(markdownTitle("---")).toBe("");
  });
});

describe("spacePageMarkdownFileName", () => {
  it("is filesystem safe with a fallback", () => {
    expect(spacePageMarkdownFileName("Plan: Q1/Q2?")).toBe("Plan Q1 Q2.md");
    expect(spacePageMarkdownFileName("   ")).toBe("Untitled page.md");
    expect(spacePageMarkdownFileName("")).toBe("Untitled page.md");
    expect(spacePageMarkdownFileName("..hidden")).toBe("hidden.md");
    expect(spacePageMarkdownFileName("a\u0000b\nc")).toBe("a b c.md");
    expect(Array.from(spacePageMarkdownFileName("x".repeat(300)))).toHaveLength(103);
  });
});

const summary = (over: Partial<SpacePageSummary> = {}): SpacePageSummary => ({
  id: pageId,
  spaceId,
  title: "My page",
  revision: 7,
  rootOrder: null,
  createdAt: "2026-12-01T00:00:00.000Z",
  updatedAt: "2026-12-01T00:00:00.000Z",
  ...over,
});

const readHarness = (
  blocks: readonly SpaceBlock[],
  options: {
    windowSize?: number;
    stale?: number;
    children?: ReadonlyArray<ReadonlyArray<{ id: SpacePageId; title: string }>>;
    limits?: SpacePageMarkdownDeps["limits"];
  } = {},
) => {
  const size = options.windowSize ?? 2;
  const reads: SpaceReadBlocksInput[] = [];
  let stale = options.stale ?? 0;
  let listCalls = 0;
  const deps: SpacePageMarkdownDeps = {
    getPage: async () => ({ page: summary() }),
    readBlocks: async (input) => {
      reads.push(input);
      if (stale > 0 && reads.length > 1) {
        stale -= 1;
        throw new SpaceCursorStaleError({ revision: 8 });
      }
      const start = input.cursor === undefined ? 0 : Number(input.cursor);
      const end = start + size;
      return {
        revision: input.revision,
        blocks: blocks.slice(start, end),
        nextCursor: end < blocks.length ? SpaceCursor.make(String(end)) : null,
      };
    },
    listChildren: async () => {
      const items = options.children?.[listCalls] ?? [];
      listCalls += 1;
      const more = listCalls < (options.children?.length ?? 0);
      return {
        items: items.map((child) => summary({ id: child.id, title: child.title })),
        nextCursor: more ? SpaceCursor.make(`c${listCalls}`) : null,
      };
    },
    ...(options.limits === undefined ? {} : { limits: options.limits }),
  };
  return { deps, reads, listCalls: () => listCalls };
};

describe("readSpacePageMarkdown", () => {
  const doc = blocksOf("# Title\n\nOne\n\nTwo\n\n- a\n- b");

  it("reads every window at the page revision and renders Markdown", async () => {
    const { deps, reads } = readHarness(doc);
    const result = await readSpacePageMarkdown({ environmentId, pageId }, deps);
    expect(result).toEqual({ title: "My page", markdown: "# Title\n\nOne\n\nTwo\n\n- a\n- b" });
    expect(reads.length).toBeGreaterThan(1);
    expect(reads.every((read) => read.revision === 7 && read.pageId === pageId)).toBe(true);
    expect(reads[0]?.cursor).toBeUndefined();
    expect(reads[1]?.cursor).toBeDefined();
  });

  it("starts the read again once when the page changes mid-read", async () => {
    const { deps, reads } = readHarness(doc, { stale: 1 });
    const result = await readSpacePageMarkdown({ environmentId, pageId }, deps);
    expect(result.markdown).toContain("# Title");
    expect(reads.filter((read) => read.cursor === undefined)).toHaveLength(2);
  });

  it("fails with a retry message when it changes again", async () => {
    const { deps } = readHarness(doc, { stale: 2 });
    const error = await readSpacePageMarkdown({ environmentId, pageId }, deps).catch(
      (caught: unknown) => caught,
    );
    expect(error).toMatchObject({ message: "The page changed while exporting. Try again." });
    expect(errorI18nMessage(error)).toBeDefined();
  });

  it("does not hide other failures", async () => {
    const { deps } = readHarness(doc);
    const boom = new Error("boom");
    await expect(
      readSpacePageMarkdown(
        { environmentId, pageId },
        {
          ...deps,
          readBlocks: async () => {
            throw boom;
          },
        },
      ),
    ).rejects.toBe(boom);
  });

  it("stops at the page block limit", async () => {
    const { deps, reads } = readHarness(doc, { windowSize: 2, limits: { maxPageBlocks: 3 } });
    const result = await readSpacePageMarkdown({ environmentId, pageId }, deps);
    expect(result.markdown).toBe("# Title\n\nOne\n\nTwo");
    expect(reads).toHaveLength(2);
  });

  it("names sub-pages from the children listing, over at most four windows", async () => {
    const child = SpacePageId.make("child");
    const blocks: SpaceBlock[] = [
      {
        id: SpaceBlockId.make("c"),
        parentId: null,
        order: "1",
        version: 1,
        type: "child_page",
        content: { pageId: child },
      },
    ];
    const { deps, listCalls } = readHarness(blocks, {
      children: [
        [{ id: SpacePageId.make("other"), title: "Other" }],
        [{ id: child, title: "Notes" }],
      ],
    });
    expect((await readSpacePageMarkdown({ environmentId, pageId }, deps)).markdown).toBe(
      "[Sub-page: Notes]",
    );
    expect(listCalls()).toBe(2);

    const endless = readHarness(blocks, { children: Array.from({ length: 9 }, () => []) });
    await readSpacePageMarkdown({ environmentId, pageId }, endless.deps);
    expect(endless.listCalls()).toBe(4);
  });

  it("does not list children for a page without sub-pages", async () => {
    const { deps, listCalls } = readHarness(doc);
    await readSpacePageMarkdown({ environmentId, pageId }, deps);
    expect(listCalls()).toBe(0);
  });
});

const target: SpaceSavePageRef = { id: pageId, spaceId, title: "My page" };

const ack = (input: SpaceBlocksAppendInput, revision: number): SpaceBlocksAppendResult => ({
  status: "saved",
  mutationId: input.mutationId,
  receiptEpoch: input.receiptEpoch,
  revision,
});

const saveHarness = (over: Partial<SaveMarkdownToSpacePageDeps> = {}) => {
  const appends: SpaceBlocksAppendInput[] = [];
  const created: Array<{ title: string; blocks: ReadonlyArray<SpaceBlock> }> = [];
  const epochs = counter("epoch");
  const deps: SaveMarkdownToSpacePageDeps = {
    newId: counter("id"),
    canAppend: true,
    limits: { maxBlockBytes: 32_768, maxDepth: 16, maxTitleBytes: 512 },
    createPage: async (title, blocks) => {
      created.push({ title, blocks });
      return { id: SpacePageId.make("created"), spaceId, title };
    },
    getPage: async () => ({
      mutationAdmission: {
        epoch: SpaceReceiptEpoch.make(epochs()),
        acceptsUntil: "2026-12-02T00:00:00.000Z",
        retainUntil: "2026-12-03T00:00:00.000Z",
      },
    }),
    appendBlocks: async (input) => {
      appends.push(input);
      return ack(input, appends.length);
    },
    ...over,
  };
  return { deps, appends, created };
};

const paragraphs = (count: number) =>
  Array.from({ length: count }, (_, index) => `Paragraph ${index}`).join("\n\n");

describe("saveMarkdownToSpacePage", () => {
  it("saves a Markdown table as a table block only when the server knows tables", async () => {
    const markdown = "| a | b |\n| - | - |\n| 1 | 2 |";
    const saved = async (tables: boolean) => {
      const { deps, appends } = saveHarness(tables ? { tables } : {});
      await saveMarkdownToSpacePage(
        { environmentId, markdown, target: { kind: "page", page: target } },
        deps,
      );
      return appends.flatMap((append) => append.blocks.map((block) => block.type));
    };
    expect(await saved(true)).toEqual(["table"]);
    expect(await saved(false)).toEqual(["code"]);
  });

  it("appends in chunks of 100 with their own mutation ids and the page's epoch", async () => {
    const { deps, appends } = saveHarness();
    const result = await saveMarkdownToSpacePage(
      { environmentId, markdown: paragraphs(250), target: { kind: "page", page: target } },
      deps,
    );
    expect(result).toEqual({ page: target, saved: 250, truncated: false });
    expect(appends.map((append) => append.blocks.length)).toEqual([100, 100, 50]);
    expect(new Set(appends.map((append) => append.mutationId)).size).toBe(3);
    expect(appends.every((append) => append.pageId === pageId)).toBe(true);
    expect(appends.map((append) => append.receiptEpoch)).toEqual(["epoch1", "epoch2", "epoch3"]);
    const ids = appends.flatMap((append) => append.blocks.map((block) => block.id));
    expect(new Set(ids).size).toBe(250);
  });

  it("keeps a block tree whole inside one chunk", async () => {
    const { deps, appends } = saveHarness();
    const tree = (name: string) => `- ${name}\n  - ${name}1\n  - ${name}2`;
    const markdown = Array.from({ length: 40 }, (_, index) => tree(`n${index}`)).join("\n");
    await saveMarkdownToSpacePage(
      { environmentId, markdown, target: { kind: "page", page: target } },
      deps,
    );
    expect(appends.map((append) => append.blocks.length)).toEqual([99, 21]);
    for (const append of appends) {
      const ids = new Set(append.blocks.map((block) => block.id));
      expect(
        append.blocks.every((block) => block.parentId === null || ids.has(block.parentId)),
      ).toBe(true);
    }
  });

  it("cuts a tree larger than a chunk and lifts the blocks whose parent stayed behind", async () => {
    const { deps, appends } = saveHarness();
    const items = Array.from({ length: 120 }, (_, index) => `  - child ${index}`).join("\n");
    await saveMarkdownToSpacePage(
      { environmentId, markdown: `- root\n${items}`, target: { kind: "page", page: target } },
      deps,
    );
    expect(appends.map((append) => append.blocks.length)).toEqual([100, 21]);
    const [first, second] = appends;
    expect(first?.blocks[0]?.parentId).toBeNull();
    expect(first?.blocks.slice(1).every((block) => block.parentId === first.blocks[0]?.id)).toBe(
      true,
    );
    expect(second?.blocks.every((block) => block.parentId === null)).toBe(true);
  });

  it("saves at most 1000 blocks and says it cut the rest", async () => {
    const { deps, appends } = saveHarness();
    const result = await saveMarkdownToSpacePage(
      { environmentId, markdown: paragraphs(1200), target: { kind: "page", page: target } },
      deps,
    );
    expect(result.saved).toBe(1000);
    expect(result.truncated).toBe(true);
    expect(appends).toHaveLength(10);
  });

  it("reports how many blocks were saved when a chunk fails", async () => {
    const failure = new Error("offline");
    let calls = 0;
    const { deps } = saveHarness({
      appendBlocks: async (input) => {
        calls += 1;
        if (calls === 3) throw failure;
        return ack(input, calls);
      },
    });
    const error = await saveMarkdownToSpacePage(
      { environmentId, markdown: paragraphs(350), target: { kind: "page", page: target } },
      deps,
    ).catch((caught: unknown) => caught);
    if (!isSaveError(error)) throw new Error("expected a save error");
    expect(error.saved).toBe(200);
    expect(error.total).toBe(350);
    expect(error.page).toEqual(target);
    expect(error.failure).toBe(failure);
    expect(error.message).toBe("Saved 200 of 350 blocks before the save stopped.");
    expect(errorI18nMessage(error)).toBeDefined();
    expect(calls).toBe(3);
  });

  it("asks for a new admission once when the epoch is refused, with a new mutation id", async () => {
    let calls = 0;
    const { deps, appends } = saveHarness({
      appendBlocks: async (input) => {
        calls += 1;
        if (calls === 1)
          throw new SpaceMutationAdmissionError({ receiptEpoch: input.receiptEpoch });
        appends.push(input);
        return ack(input, 1);
      },
    });
    await saveMarkdownToSpacePage(
      { environmentId, markdown: "Hello", target: { kind: "page", page: target } },
      deps,
    );
    expect(calls).toBe(2);
    expect(appends[0]?.receiptEpoch).toBe("epoch2");
  });

  it("does nothing for Markdown without content", async () => {
    const { deps, appends } = saveHarness();
    const result = await saveMarkdownToSpacePage(
      { environmentId, markdown: "  \n", target: { kind: "page", page: target } },
      deps,
    );
    expect(result).toEqual({ page: target, saved: 0, truncated: false });
    expect(appends).toHaveLength(0);
  });

  it("refuses to append where the server cannot", async () => {
    const { deps } = saveHarness({ canAppend: false });
    const error = await saveMarkdownToSpacePage(
      { environmentId, markdown: "Hello", target: { kind: "page", page: target } },
      deps,
    ).catch((caught: unknown) => caught);
    expect(error).toMatchObject({ message: "This server can't add to existing pages." });
    expect(errorI18nMessage(error)).toBeDefined();
  });

  describe("as a new page", () => {
    it("titles the page from the first heading and drops that heading from the body", async () => {
      const { deps, created, appends } = saveHarness();
      const result = await saveMarkdownToSpacePage(
        { environmentId, markdown: "# Launch plan\n\nBody\n\n## Next", target: { kind: "new" } },
        deps,
      );
      expect(created).toHaveLength(1);
      expect(created[0]?.title).toBe("Launch plan");
      expect(created[0]?.blocks.map((block) => block.type)).toEqual(["paragraph", "heading"]);
      expect(result).toEqual({
        page: { id: "created", spaceId, title: "Launch plan" },
        saved: 2,
        truncated: false,
      });
      expect(appends).toHaveLength(0);
    });

    it("keeps a heading that is not the title, and uses a given title", async () => {
      const { deps, created } = saveHarness();
      await saveMarkdownToSpacePage(
        {
          environmentId,
          markdown: "# Launch plan\n\nBody",
          target: { kind: "new", title: "Mine" },
        },
        deps,
      );
      expect(created[0]?.title).toBe("Mine");
      expect(created[0]?.blocks.map((block) => block.type)).toEqual(["heading", "paragraph"]);
    });

    it("keeps a first heading that was clipped into the title", async () => {
      const { deps, created } = saveHarness();
      await saveMarkdownToSpacePage(
        { environmentId, markdown: `# ${"x".repeat(120)}\n\nBody`, target: { kind: "new" } },
        deps,
      );
      expect(Array.from(created[0]?.title ?? "")).toHaveLength(80);
      expect(created[0]?.blocks).toHaveLength(2);
    });

    it("creates the page with the first 100 blocks and appends the rest", async () => {
      const { deps, created, appends } = saveHarness();
      const result = await saveMarkdownToSpacePage(
        { environmentId, markdown: paragraphs(230), target: { kind: "new", title: "T" } },
        deps,
      );
      expect(created[0]?.blocks).toHaveLength(100);
      expect(appends.map((append) => append.blocks.length)).toEqual([100, 30]);
      expect(appends.every((append) => append.pageId === "created")).toBe(true);
      expect(result.saved).toBe(230);
      expect(result.truncated).toBe(false);
    });

    it("saves only the first 100 blocks without append support, and says so", async () => {
      const { deps, created, appends } = saveHarness({ canAppend: false });
      const result = await saveMarkdownToSpacePage(
        { environmentId, markdown: paragraphs(230), target: { kind: "new", title: "T" } },
        deps,
      );
      expect(created[0]?.blocks).toHaveLength(100);
      expect(appends).toHaveLength(0);
      expect(result).toMatchObject({ saved: 100, truncated: true });

      const fits = await saveMarkdownToSpacePage(
        { environmentId, markdown: paragraphs(10), target: { kind: "new", title: "T" } },
        deps,
      );
      expect(fits).toMatchObject({ saved: 10, truncated: false });
    });

    it("keeps the created page when a later chunk fails", async () => {
      const { deps } = saveHarness({
        appendBlocks: async () => {
          throw new Error("offline");
        },
      });
      const error = await saveMarkdownToSpacePage(
        { environmentId, markdown: paragraphs(150), target: { kind: "new", title: "T" } },
        deps,
      ).catch((caught: unknown) => caught);
      if (!isSaveError(error)) throw new Error("expected a save error");
      expect(error.saved).toBe(100);
      expect(error.page.id).toBe("created");
    });

    it("creates an empty page for Markdown without content", async () => {
      const { deps, created } = saveHarness();
      await saveMarkdownToSpacePage({ environmentId, markdown: "", target: { kind: "new" } }, deps);
      expect(created).toEqual([{ title: "", blocks: [] }]);
    });
  });
});
