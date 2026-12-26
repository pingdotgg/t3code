import { scopedThreadKey } from "@t3tools/client-runtime/environment";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { type OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import {
  agentNoteKey,
  CANVAS_LAYOUT,
  canvasRows,
  commentItemIds,
  copyVisualId,
  nextVariantPlacement,
  fitMediaSize,
  layoutCanvas,
  latestCanvasChangeId,
  noteNodeId,
  nodesTouching,
  requestTitle,
  withoutRemoved,
} from "@t3tools/client-runtime/preview/canvas-rows";
import { useThreadViewStore } from "./threadViewStore";

const threadId = ThreadId.make("thread-1");
const context = { threadId, workspaceRoot: "/work/demo" };
const htmlRender = { attachmentId: "render-1.html", title: "Banners", height: 420 };

let ordinal = 0;
const item = (fields: Record<string, unknown>) =>
  ({
    position: ++ordinal,
    item: { threadId, status: "completed", ordinal, ...fields },
  }) as unknown as OrchestrationV2ProjectedTurnItem;
const ask = (id: string, text: string) => item({ id, type: "user_message", text });
const reply = (id: string, text: string, phase?: string) =>
  item({ id, type: "assistant_message", text, streaming: false, ...(phase ? { phase } : {}) });
const render = (id: string, path?: string) =>
  item({
    id,
    type: "dynamic_tool",
    toolName: "mcp__t3-code__html_render",
    input: path === undefined ? { title: "Banners" } : { path, title: "Banners" },
    output: { structuredContent: { htmlRender }, content: [] },
  });
const wrote = (id: string, fileName: string, status = "completed") =>
  item({ id, type: "file_change", fileName, status });

describe("canvas rows", () => {
  it("makes a row of each request whose replies showed visuals, and leaves words alone", () => {
    const rows = canvasRows(
      [
        ask("ask-1", "Make three banners"),
        reply("commentary", "Writing the banners now.", "commentary"),
        render("render"),
        reply(
          "answer",
          "Here they are:\n\n- [sale](/tmp/banners/sale.html)\n- [launch](pages/launch.html)\n\n![logo](assets/logo.png)",
          "final_answer",
        ),
        ask("ask-2", "What is a banner?"),
        reply("words", "A banner is a wide strip at the top of a page."),
      ],
      context,
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      id: "ask-1",
      request: "Make three banners",
      note: { itemId: "answer" },
    });
    expect(rows[0]?.visuals.map((visual) => [visual.kind, visual.title])).toEqual([
      ["render", "Banners"],
      ["page", "sale.html"],
      ["page", "launch.html"],
      ["image", "logo.png"],
    ]);
    expect(rows[0]?.visuals[2]).toMatchObject({
      resource: {
        _tag: "media-file",
        threadId,
        path: "/work/demo/pages/launch.html",
        hostOnly: true,
      },
    });
    // The image is beside the note, so the note leaves it out.
    expect(rows[0]?.note?.text).not.toContain("logo.png");
  });

  it("keeps one editable prototype when the chat also renders its HTML", () => {
    const rows = canvasRows(
      [
        ask("ask", "Two hero options"),
        wrote("a", "/work/demo/pages/hero-a.html"),
        wrote("b", "pages/hero-b.html"),
        wrote("styles", "/work/demo/pages/hero.css"),
        wrote("failed", "/work/demo/pages/hero-c.html", "failed"),
        render("render-b", "pages/hero-b.html"),
        reply("answer", "Option A is [calm](pages/hero-a.html); option B is bold."),
      ],
      context,
    );
    expect(rows[0]?.visuals.map((visual) => `${visual.kind} ${visual.id}`)).toEqual([
      "page a#0",
      "page b#0",
    ]);
    expect(rows[0]?.visuals[1]?.aliases).toContain("render-b");
  });

  it("skips files in code blocks, pages on the web, and deleted files", () => {
    const rows = canvasRows(
      [
        ask("ask", "Show me"),
        item({
          id: "removed",
          type: "file_change",
          fileName: "pages/old.html",
          changes: [{ operation: "delete", path: "pages/old.html" }],
        }),
        reply(
          "answer",
          "```md\n![nope](nope.png)\n```\nSee [the site](https://example.com/index.html).",
        ),
      ],
      context,
    );
    expect(rows).toEqual([]);
  });

  it("shows a file once, where it first appeared, and changes it there", () => {
    const rows = canvasRows(
      [
        ask("ask-1", "Make two banners"),
        wrote("write-sale", "/work/demo/banners/sale.html"),
        wrote("write-news", "/work/demo/banners/news.html"),
        reply("answer-1", "Here they are.", "final_answer"),
        ask("ask-2", "Make the sale banner purple"),
        wrote("edit-sale", "/work/demo/banners/sale.html"),
        reply("answer-2", "It is purple: [sale](/work/demo/banners/sale.html)", "final_answer"),
        ask("ask-3", "Add a third banner and make the news one shorter"),
        wrote("edit-news", "/work/demo/banners/news.html"),
        wrote("write-launch", "/work/demo/banners/launch.html"),
      ],
      context,
    );
    // The edit-only request adds no row; the last one adds only its new file.
    expect(rows.map((row) => [row.id, row.visuals.map((visual) => visual.title)])).toEqual([
      ["ask-1", ["sale.html", "news.html"]],
      ["ask-3", ["launch.html"]],
    ]);
    expect(rows[0]?.note?.itemId).toBe("answer-2");
    const [sale, news] = rows[0]!.visuals;
    // Each keeps its first id, so what was moved or commented on stays put.
    expect(sale).toMatchObject({
      id: "write-sale#0",
      version: "edit-sale#0",
      aliases: ["edit-sale#0", "answer-2#0"],
    });
    expect(news).toMatchObject({ id: "write-news#0", version: "edit-news#0" });
  });

  it("shows a duplicated page right after its original, and keeps it there as it changes", () => {
    const copy = "/work/demo/banners/sale-v2.html";
    const copyOfCopy = "/work/demo/banners/sale-v3.html";
    const items = [
      ask("ask-1", "Make two banners"),
      wrote("write-sale", "/work/demo/banners/sale.html"),
      wrote("write-news", "/work/demo/banners/news.html"),
      ask("ask-2", "On sale-v2: make it purple"),
      wrote("edit-copy", copy),
      reply("answer-2", "Done.", "final_answer"),
    ];
    const rows = canvasRows(items, {
      ...context,
      copies: [
        { path: copy, of: "write-sale#0" },
        { path: copyOfCopy, of: copyVisualId(copy) },
        { path: "/work/demo/notes.txt", of: "write-news#0" },
      ],
    });
    // The agent's edit adds no row: the copy changes where it is.
    expect(rows.map((row) => [row.id, row.visuals.map((visual) => visual.title)])).toEqual([
      ["ask-1", ["sale.html", "sale-v2.html", "sale-v3.html", "news.html"]],
    ]);
    expect(rows[0]!.visuals[1]).toMatchObject({ id: copyVisualId(copy), version: "edit-copy#0" });
    const variants = layoutCanvas(rows, new Map(), {}).filter((node) => node.kind === "visual");
    const [first, second, third] = variants;
    expect(second).toMatchObject({ x: first!.x + first!.w + CANVAS_LAYOUT.gap, y: first!.y });
    expect(third).toMatchObject({ x: second!.x + second!.w + CANVAS_LAYOUT.gap, y: first!.y });
    // On a device that did not duplicate it, comments made on the copy still find it.
    const elsewhere = canvasRows(items, context);
    const edited = elsewhere[1]!.visuals[0]!;
    expect(edited).toMatchObject({ id: "edit-copy#0", title: "sale-v2.html" });
    expect(commentItemIds(edited)).toContain(copyVisualId(copy));
  });

  it("leaves off removed visuals until they change, and a row once all its visuals are gone", () => {
    const thread = [
      ask("ask-1", "Make two banners"),
      wrote("write-sale", "/work/demo/banners/sale.html"),
      wrote("write-news", "/work/demo/banners/news.html"),
      ask("ask-2", "Add a launch banner"),
      wrote("write-launch", "/work/demo/banners/launch.html"),
    ];
    const removed = { "write-sale#0": "", "write-launch#0": "" };
    const titles = (rows: ReturnType<typeof canvasRows>) =>
      rows.map((row) => [row.id, row.visuals.map((visual) => visual.title)]);
    expect(titles(withoutRemoved(canvasRows(thread, context), removed))).toEqual([
      ["ask-1", ["news.html"]],
    ]);
    // The agent changes the sale banner again: it comes back where it was.
    const changed = [
      ...thread,
      ask("ask-3", "Make the sale banner purple"),
      wrote("edit-sale", "/work/demo/banners/sale.html"),
    ];
    expect(titles(withoutRemoved(canvasRows(changed, context), removed))).toEqual([
      ["ask-1", ["sale.html", "news.html"]],
    ]);
  });

  it("leaves progress reports, bare links and pin replies out of the design explanation", () => {
    const rows = canvasRows(
      [
        ask("ask", "Draw it"),
        render("render"),
        reply("first", "Rendering it.", "commentary"),
        reply("last", "Rendered above.", "commentary"),
        reply("links", "- [View](/work/demo/sale.html)", "final_answer"),
        reply("status", "#1: Done: Updated the label.", "final_answer"),
      ],
      context,
    );
    expect(rows[0]?.note).toBeNull();
  });

  it("keeps the reasoning and supporting links without repeating files and pin outcomes", () => {
    const [row] = canvasRows(
      [
        ask("ask", "Revise the hero"),
        wrote("hero", "hero.html"),
        reply(
          "answer",
          [
            "Compare [the page](hero.html) with [the brief](brief.md).",
            "- [Preview](hero.html)",
            "#1: Done: Changed the button.",
            "#2: Not changed: Waiting on an asset.",
            "[Spec](brief.md)",
          ].join("\n"),
        ),
      ],
      context,
    );
    expect(row?.note?.text).toBe(
      "Compare [the page](hero.html) with [the brief](brief.md).\n[Spec](brief.md)",
    );
  });

  it("updates the right explanation when several earlier rows are revised", () => {
    const rows = canvasRows(
      [
        ask("one", "A"),
        wrote("a", "a.html"),
        reply("first", "First."),
        ask("two", "B"),
        wrote("b", "b.html"),
        reply("second", "Second."),
        ask("three", "Change B"),
        wrote("edit", "b.html"),
        reply("third", "New B."),
        ask("four", "Change both"),
        wrote("edit-a", "a.html"),
        wrote("edit-b", "b.html"),
        reply("fourth", "Both."),
      ],
      context,
    );
    expect(rows.map((r) => r.note?.text)).toEqual(["First.", "New B."]);
  });

  it("finds the latest item that showed a visual, without the thread's folder", () => {
    expect(
      latestCanvasChangeId([
        ask("ask", "Draw it"),
        wrote("page", "pages/a.html"),
        reply("answer", "Done, see above."),
      ]),
    ).toBe("page");
    expect(latestCanvasChangeId([ask("ask", "Hi"), reply("answer", "Hello.")])).toBe(null);
  });

  it("titles a row with the request's first line, shortened", () => {
    expect(requestTitle("  Make banners\nwith details")).toBe("Make banners");
    expect(requestTitle("x".repeat(300))?.length).toBe(200);
    expect(requestTitle("   ")).toBe(null);
    // A comment sent from the canvas arrives as a link to its annotation.
    expect(
      requestTitle(
        "[Make this headline bigger](t3-context://v1/preview-annotation/preview-annotation_canvas-1) please",
      ),
    ).toBe("Make this headline bigger please");
  });
});

describe("canvas layout", () => {
  const rows = canvasRows(
    [
      ask("ask-1", "First"),
      wrote("a", "/work/demo/a.html"),
      wrote("b", "/work/demo/b.html"),
      reply("answer-1", "Two pages."),
      ask("ask-2", "Second"),
      wrote("c", "/work/demo/c.png"),
    ],
    context,
  );

  it("reserves a compact add action for file-only turns and expands saved notes", () => {
    const id = noteNodeId(rows[1]!);
    const empty = layoutCanvas(rows, new Map(), {}).find((node) => node.id === id);
    expect(empty?.w).toBeLessThan(CANVAS_LAYOUT.noteWidth);
    const saved = layoutCanvas(rows, new Map(), {}, { [id]: "Try a darker background" });
    expect(saved.find((node) => node.id === id)?.w).toBe(CANVAS_LAYOUT.noteWidth);
    expect(rows[1]?.note).toBeNull();
  });

  it("fits a renamed heading without changing the request or its note", () => {
    const original = layoutCanvas(rows, new Map(), {});
    const edited = layoutCanvas(rows, new Map(), {}, { "ask-1:title": "A", "ask-1:note": "B" });
    expect(edited[0]!.w).toBeLessThan(original[0]!.w);
    expect(edited[1]).toEqual(original[1]);
    expect(layoutCanvas(rows, new Map(), {})).toEqual(original);
  });

  it("stacks rows in chat order, each a title over its visuals and note", () => {
    const nodes = layoutCanvas(rows, new Map(), {});
    const at = (id: string) => nodes.find((node) => node.id === id);
    expect(at("ask-1:title")).toMatchObject({ x: 0, y: 0 });
    const top = CANVAS_LAYOUT.titleHeight + CANVAS_LAYOUT.gap + CANVAS_LAYOUT.label;
    expect(at("a#0")).toMatchObject({ x: 0, y: top, w: 1280, h: 800 });
    expect(at("b#0")).toMatchObject({ x: 1280 + CANVAS_LAYOUT.gap, y: top });
    expect(at(noteNodeId(rows[0]!))).toMatchObject({ x: 2 * (1280 + CANVAS_LAYOUT.gap), y: top });
    expect(at("ask-2:title")?.y).toBe(top + 800 + CANVAS_LAYOUT.blockGap);
  });

  it("uses measured sizes and keeps what the user moved where they put it", () => {
    const nodes = layoutCanvas(rows, new Map([["a#0", { w: 400, h: 300 }]]), {
      "b#0": { x: -500, y: 9000 },
    });
    const at = (id: string) => nodes.find((node) => node.id === id);
    expect(at("a#0")).toMatchObject({ w: 400, h: 300 });
    expect(at("b#0")).toMatchObject({ x: -500, y: 9000 });
    // The rest keep their places in the row.
    expect(at(noteNodeId(rows[0]!))?.x).toBe(400 + CANVAS_LAYOUT.gap + 1280 + CANVAS_LAYOUT.gap);
  });

  it("expands an HTML capture without disturbing the next row and restores the original size", () => {
    const resource = {
      _tag: "preview",
      id: "ref",
      title: "Site",
      html: "<main></main>",
      url: "https://example.com",
      width: 1440,
      height: 775,
      raster: false,
    } as const;
    const reference = {
      id: "preview",
      request: null,
      note: null,
      visuals: [{ id: "ref", kind: "page", title: "Site", resource }],
    } as const;
    const board = [reference, ...rows];
    const sizes = new Map([["ref", { w: 1440, h: 22533 }]]);
    const original = layoutCanvas(board, sizes, {});
    const expanded = layoutCanvas(board, sizes, { ref: { x: -1520, y: 64, viewport: null } });
    expect(original.some((node) => node.id === noteNodeId(reference))).toBe(false);
    expect(original[0]).toMatchObject({ w: 1440, h: 775, viewport: { w: 1440, h: 775 } });
    expect(expanded[0]).toMatchObject({ w: 1440, h: 22533 });
    expect(expanded[0]).not.toHaveProperty("viewport");
    expect(expanded.slice(1)).toEqual(original.slice(1));
    expect(
      layoutCanvas(board, sizes, { ref: { x: 0, y: 64, viewport: { w: 390, h: 844 } } })[0],
    ).toMatchObject({ w: 390, h: 844 });
  });

  it("reflows a single HTML viewport without changing the layout around it", () => {
    const before = layoutCanvas(rows, new Map(), {});
    const after = layoutCanvas(rows, new Map(), {
      "a#0": { x: 24, y: 180, viewport: { w: 390, h: 844 } },
    });
    expect(after.find((n) => n.id === "a#0")).toMatchObject({ x: 24, y: 180, w: 390, h: 844 });
    expect(after.filter((n) => n.id !== "a#0")).toEqual(before.filter((n) => n.id !== "a#0"));
  });

  it("keeps the selected viewport when placing the next variant", () => {
    const nodes = layoutCanvas(rows, new Map(), {
      "a#0": { x: 30, y: 5000, viewport: { w: 640, h: 436 } },
      "b#0": { x: 30 + 640 + CANVAS_LAYOUT.gap, y: 5000, viewport: { w: 640, h: 436 } },
    });
    const original = nodes.find((node) => node.id === "a#0");
    if (original?.kind !== "visual") throw new Error("Missing original");
    expect(nextVariantPlacement(original, nodes)).toEqual({
      x: 30 + 2 * (640 + CANVAS_LAYOUT.gap),
      y: 5000,
      viewport: { w: 640, h: 436 },
    });
  });

  it("wraps a long title at its row's width, on two lines at most", () => {
    const long =
      "Make two small square SVG icons, a sun and a moon, as files in icons/ and show both";
    const nodes = layoutCanvas(
      canvasRows([ask("ask", long), wrote("icon", "/w/sun.svg")], context),
      new Map([["icon#0", { w: 480, h: 480 }]]),
      {},
    );
    const title = nodes.find((node) => node.kind === "title");
    expect(title).toMatchObject({
      w: CANVAS_LAYOUT.minTitleWidth,
      h: 2 * CANVAS_LAYOUT.titleHeight,
    });
    expect(nodes.find((node) => node.id === "icon#0")?.y).toBe(
      2 * CANVAS_LAYOUT.titleHeight + CANVAS_LAYOUT.gap + CANVAS_LAYOUT.label,
    );
  });

  it("enlarges icon-sized images, drawings the most, and shrinks huge ones", () => {
    expect(fitMediaSize({ w: 24, h: 24 }, true)).toEqual({ w: 480, h: 480 });
    expect(fitMediaSize({ w: 100, h: 50 })).toEqual({ w: 240, h: 120 });
    expect(fitMediaSize({ w: 800, h: 600 })).toEqual({ w: 800, h: 600 });
    expect(fitMediaSize({ w: 2560, h: 1440 })).toEqual({ w: 1280, h: 720 });
  });

  it("finds what a box touches, down the rows and then across", () => {
    const box = (id: string, x: number, y: number) =>
      ({ kind: "title", id, x, y, w: 100, h: 50, text: id }) as const;
    const nodes = [box("right", 200, 0), box("low", 0, 300), box("left", 0, 0), box("far", 900, 0)];
    expect(nodesTouching(nodes, { x: 50, y: 20, w: 200, h: 300 }).map((node) => node.id)).toEqual([
      "left",
      "right",
      "low",
    ]);
    expect(nodesTouching(nodes, { x: 120, y: 60, w: 50, h: 50 })).toEqual([]);
  });

  it("wraps a row that grows too wide", () => {
    const wide = canvasRows(
      [ask("ask", "Many"), ...Array.from({ length: 6 }, (_, i) => wrote(`p${i}`, `/w/${i}.html`))],
      context,
    );
    const nodes = layoutCanvas(wide, new Map(), {});
    const ys = new Set(nodes.filter((node) => node.kind === "visual").map((node) => node.y));
    expect(ys.size).toBe(2);
    for (const node of nodes) expect(node.x + node.w).toBeLessThanOrEqual(CANVAS_LAYOUT.wrap);
  });
});

describe("canvas view state", () => {
  const threadRef = {
    environmentId: EnvironmentId.make("environment-1"),
    threadId,
  };
  const key = scopedThreadKey(threadRef);

  beforeEach(() => {
    useThreadViewStore.setState({
      notesByThreadKey: {},
      movedByThreadKey: {},
      removedByThreadKey: {},
      copiesByThreadKey: {},
    });
  });

  it("keeps edits on the device when a new agent response updates the same row", () => {
    const other = { ...threadRef, threadId: ThreadId.make("another") };
    const { editNote, removeThread } = useThreadViewStore.getState();
    const turns = [
      ask("layout", "Try this"),
      wrote("one", "hero.html"),
      reply("first", "Centered"),
    ];
    const original = canvasRows(turns, context)[0]!;
    const id = noteNodeId(original);
    const oldKey = agentNoteKey(id, original.note!.itemId);
    editNote(threadRef, oldKey, "Reworded");
    editNote(threadRef, id, "Keep this layout");
    editNote(other, id, "Other note");
    const updated = canvasRows(
      [...turns, ask("revise", "Move it"), wrote("two", "hero.html"), reply("last", "Split")],
      context,
    )[0]!;
    expect(updated.note?.text).toBe("Split");
    expect(useThreadViewStore.getState().notesByThreadKey[key]?.[noteNodeId(updated)]).toBe(
      "Keep this layout",
    );
    const saved = useThreadViewStore.getState().notesByThreadKey[key]!;
    expect(saved[agentNoteKey(id, updated.note!.itemId)]).toBeUndefined();
    expect(saved[oldKey]).toBe("Reworded");
    editNote(threadRef, oldKey, null);
    editNote(threadRef, id, null);
    expect(useThreadViewStore.getState().notesByThreadKey[key]).toBeUndefined();
    expect(useThreadViewStore.getState().notesByThreadKey[scopedThreadKey(other)]?.[id]).toBe(
      "Other note",
    );
    removeThread(other);
    expect(useThreadViewStore.getState().notesByThreadKey).toEqual({});
  });

  it("remembers moved items until the layout is reset or the thread is removed", () => {
    const { moveItem, resetLayout, removeThread } = useThreadViewStore.getState();
    moveItem(threadRef, "a#0", { x: 10.4, y: 20.6 });
    moveItem(threadRef, "b#0", { x: 1, y: 2 });
    expect(useThreadViewStore.getState().movedByThreadKey[key]).toEqual({
      "a#0": { x: 10, y: 21 },
      "b#0": { x: 1, y: 2 },
    });
    // Moving an item again draws it on top of the rest.
    moveItem(threadRef, "a#0", { x: 5, y: 5 });
    expect(Object.keys(useThreadViewStore.getState().movedByThreadKey[key] ?? {})).toEqual([
      "b#0",
      "a#0",
    ]);
    resetLayout(threadRef);
    expect(useThreadViewStore.getState().movedByThreadKey[key]).toBeUndefined();
    moveItem(threadRef, "a#0", { x: 1, y: 2 });
    removeThread(threadRef);
    expect(useThreadViewStore.getState().movedByThreadKey).toEqual({});
  });

  it("remembers removed items until they are brought back", () => {
    const { removeItems, restoreItems } = useThreadViewStore.getState();
    removeItems(threadRef, { "a#0": "" });
    removeItems(threadRef, { "b#0": "edit#0" });
    expect(useThreadViewStore.getState().removedByThreadKey[key]).toEqual({
      "a#0": "",
      "b#0": "edit#0",
    });
    restoreItems(threadRef);
    expect(useThreadViewStore.getState().removedByThreadKey[key]).toBeUndefined();
  });

  it("moves a selection together, each item to its own place, drawn last", () => {
    const { moveItem, moveItems } = useThreadViewStore.getState();
    moveItem(threadRef, "a#0", { x: 10, y: 10 });
    moveItem(threadRef, "b#0", { x: 20, y: 20 });
    moveItems(threadRef, { "a#0": { x: 110.4, y: 10 }, "c#0": { x: 300, y: 0.6 } });
    const moved = useThreadViewStore.getState().movedByThreadKey[key]!;
    expect(moved).toEqual({
      "b#0": { x: 20, y: 20 },
      "a#0": { x: 110, y: 10 },
      "c#0": { x: 300, y: 1 },
    });
    expect(Object.keys(moved)).toEqual(["b#0", "a#0", "c#0"]);
  });

  it("remembers duplicated pages once each, until the thread is removed", () => {
    const { addCopy, removeThread } = useThreadViewStore.getState();
    addCopy(threadRef, { path: "/work/demo/sale-v2.html", of: "write#0" });
    addCopy(threadRef, { path: "/work/demo/sale-v2.html", of: "write#0" });
    expect(useThreadViewStore.getState().copiesByThreadKey[key]).toEqual([
      { path: "/work/demo/sale-v2.html", of: "write#0" },
    ]);
    removeThread(threadRef);
    expect(useThreadViewStore.getState().copiesByThreadKey[key]).toBeUndefined();
  });
});
