import { describe, expect, it } from "vite-plus/test";
import { resolveChatCanvasLayout, type ChatCanvasPreview } from "./chatCanvasLayout";
import {
  resolveThreadDetailsCut,
  type ThreadDetailsFoldSection,
  type ThreadDetailsList,
  type ThreadDetailsUnit,
} from "./threadDetailsCardLayout";

const preview: ChatCanvasPreview = {
  key: "browser:one",
  width: null,
  position: null,
  source: { width: 1600, height: 1000 },
};
const resolve = (width: number, player: ChatCanvasPreview | null = preview, height = 900) =>
  resolveChatCanvasLayout({ container: { width, height }, preview: player, composerHeight: 180 });
const expectClear = (result: ReturnType<typeof resolve>) => {
  const frame = result.frame!;
  const chat = result.chat;
  expect(frame.x + frame.width <= chat.left - 12 || frame.x >= chat.left + chat.width + 12).toBe(
    true,
  );
};

describe("chat canvas layout", () => {
  it.each([{ canvasWidth: 744, previewWidth: 240 }])(
    "keeps chat fixed with a $previewWidth preview in a compact $canvasWidth pixel canvas",
    ({ canvasWidth, previewWidth }) => {
      const original = resolve(canvasWidth, null).chat;
      for (const x of [12, canvasWidth / 2, canvasWidth - 252]) {
        const result = resolve(canvasWidth, {
          ...preview,
          width: previewWidth,
          position: { x, y: 200 },
          source: { width: 390, height: 844 },
        });
        expect(result.chat).toEqual(original);
        expect(result.overlapsChat).toBe(true);
      }
    },
  );

  it("reflows chat once the canvas has room for the minimum side-by-side layout", () => {
    const result = resolve(953, {
      ...preview,
      width: 240,
      position: { x: 701, y: 200 },
    });
    expect(result.chat).toMatchObject({ left: 48, width: 641 });
    expectClear(result);
  });
  it.each([900])("allows dragging across a %spx chat canvas", (width) => {
    const start = resolve(width, { ...preview, position: { x: width - 332, y: 200 } }).frame!;
    const moved = resolve(width, {
      ...preview,
      position: { x: start.x - 300, y: start.y },
    });
    expect(moved.frame).toEqual({ ...start, x: start.x - 300 });
    const returned = resolve(width, {
      ...preview,
      position: { x: start.x, y: start.y },
    });
    expect(returned.frame).toEqual(start);
  });
  it("stops leftward dragging before the player can push chat to the right", () => {
    const centered = resolve(1344, null).chat;
    for (const x of [1100, 800, 700, 600, 400, 12, -100]) {
      const result = resolve(1344, { ...preview, position: { x, y: 500 } });
      expect(result.frame!.x).toBeGreaterThanOrEqual(700);
      expect(result.chat.left).toBeLessThanOrEqual(centered.left);
      expect(result.chat.insetStart).toBe(0);
      expect(result.chat.width).toBeGreaterThanOrEqual(640);
      expectClear(result);
    }
    expect(resolve(1344, { ...preview, position: { x: 12, y: 500 } }).frame!.x).toBe(700);
  });
  it("keeps a dragged player above the composer when no readable lane fits beside it", () => {
    const result = resolve(1000, { ...preview, position: { x: 12, y: 700 } });
    expect(result.chat).toEqual(resolve(1000, null).chat);
    expect(result.frame!.x).toBe(12);
    expect(result.frame!.y + result.frame!.height).toBeLessThanOrEqual(708);
  });
});

describe("html preview lane", () => {
  const wide = (
    width: number,
    options: Partial<Parameters<typeof resolveChatCanvasLayout>[0]> = {},
    maxHtmlPreviewWidth = 1152,
  ) =>
    resolveChatCanvasLayout({
      container: { width, height: 900 },
      preview: null,
      maxChatWidth: 736,
      maxHtmlPreviewWidth,
      composerHeight: 180,
      ...options,
    });
  it("widens around a chat column that stays where it was", () => {
    const result = wide(1600);
    expect(result.chat).toEqual(wide(1600, {}, 736).chat);
    expect(result.htmlPreview).toEqual({ left: 224, width: 1152 });
    expect(wide(1200).htmlPreview).toEqual({ left: 48, width: 1104 });
    expect(wide(1600, {}, 1600).htmlPreview).toEqual({ left: 48, width: 1504 });
  });
});

describe("workspace card beside chat", () => {
  const withCard = (width: number, player: ChatCanvasPreview | null = null, maxChatWidth = 736) =>
    resolveChatCanvasLayout({
      container: { width, height: 900 },
      maxChatWidth,
      composerHeight: 180,
      detailsCard: { left: width - 292, right: width - 12, bottom: 400 },
      preview: player,
    });
  it("centers chat in the open space beside the inline card", () => {
    const result = withCard(1500);
    expect(result.chat).toEqual({ left: 236, width: 736, insetStart: 0, insetEnd: 292 });
    const cardLeft = 1500 - 292;
    expect(cardLeft - (result.chat.left + result.chat.width)).toBe(result.chat.left);
  });
  it("narrows chat only after it reaches the left padding", () => {
    expect(withCard(1108).chat).toMatchObject({ left: 48, width: 736 });
    expect(withCard(1028).chat).toEqual({ left: 48, width: 656, insetStart: 0, insetEnd: 276 });
    expect(withCard(1012).chat).toMatchObject({ left: 48, width: 640 });
  });
});

describe("squeezed details card", () => {
  // Rows of `height` 2px apart, then an optional paging row of `footer`.
  const list = (
    id: string,
    section: string | null,
    active: boolean,
    rows: number,
    height: number,
    footer = 0,
  ): ThreadDetailsList => ({
    id,
    unit: section ?? id,
    section,
    active,
    rowBottoms: Array.from({ length: rows }, (_, index) => index * (height + 2) + height),
    full: rows * (height + 2) - 2 + footer,
  });
  const lists = [
    list("repositories", null, false, 4, 44, 28),
    list("automations", "card:automations", false, 3, 36),
    list("lineage:active", "card:lineage", true, 6, 40, 32),
    list("side-chats", "card:side-chats", false, 4, 40),
  ];
  // A card is its 38px header line and a body of its list, 6px of padding and fixed rows.
  const sections: ThreadDetailsFoldSection[] = [
    ["card:automations", false, 0],
    ["card:lineage", true, 34],
    ["card:side-chats", false, 0],
  ].map(([id, active, fixed]) => {
    const body = lists.find((entry) => entry.section === id)!.full + 6 + Number(fixed);
    return { id: String(id), unit: String(id), active: Boolean(active), body, full: body + 38 };
  });
  const units: ThreadDetailsUnit[] = [
    { id: "repositories", slot: lists[0]!.full, active: false, group: null, gap: 0 },
    { id: "usage", slot: 80, active: false, group: null, gap: 0 },
    { id: "scripts", slot: 28, active: false, group: null, gap: 0 },
    ...sections.map((section) => ({
      id: section.id,
      slot: section.full,
      active: section.active,
      group: section.id === "card:automations" ? null : "relationships",
      gap: section.id === "card:automations" ? 0 : 4,
    })),
  ];
  const content = {
    full: 300 + units.reduce((sum, unit) => sum + unit.slot, 0) + 4,
    units,
    reveal: 30,
    more: 28,
    lists,
    sections,
  };
  // What each list shows: its rows, half a row less when its card's header line opens it, 0 when
  // folded to that line, -1 when dropped.
  const shown = (height: number) => {
    const { cut, budgets, peeks, headers } = resolveThreadDetailsCut(height, content);
    return Object.fromEntries(
      lists.map((entry) => [
        entry.id,
        cut.has(entry.unit!)
          ? -1
          : entry.section !== null && headers[entry.section] !== undefined
            ? 0
            : (budgets[entry.id]?.rows ?? entry.rowBottoms.length) -
              (entry.section !== null && peeks.has(entry.section) ? 0.5 : 0),
      ]),
    );
  };

  it("shortens quiet lists before the one with running agents and keeps every section", () => {
    expect(resolveThreadDetailsCut(content.full, content).cut.size).toBe(0);
    const squeezed = resolveThreadDetailsCut(content.full - 120, content);
    expect(squeezed.cut.size).toBe(0);
    expect(squeezed.headers).toEqual({});
    expect(shown(content.full - 120)["lineage:active"]).toBe(6);
    expect(Object.keys(squeezed.budgets)).not.toContain("lineage:active");
  });

  it("folds every card to its header line before it drops one, then drops them one at a time", () => {
    let firstCut: number | null = null;
    for (let height = content.full; height >= 300; height--) {
      const { cut, headers } = resolveThreadDetailsCut(height, content);
      if (cut.size === 0) continue;
      firstCut ??= height;
      // Dropped or not, every card is down to its header line and repositories to one row.
      for (const section of sections)
        expect(cut.has(section.id) || headers[section.id] !== undefined).toBe(true);
      expect(shown(height).repositories).toBeLessThanOrEqual(1);
    }
    // The first to go is the lowest quiet card, alone.
    expect([...resolveThreadDetailsCut(firstCut!, content).cut]).toEqual(["card:side-chats"]);
    expect([...resolveThreadDetailsCut(firstCut! + 1, content).cut]).toEqual([]);
  });

  it("never shows more rows in a shorter card", () => {
    let previous = shown(1117);
    for (let height = 1116; height >= 317; height--) {
      const rows = shown(height);
      for (const entry of lists) expect(rows[entry.id]).toBeLessThanOrEqual(previous[entry.id]!);
      expect(shown(height)).toEqual(rows);
      previous = rows;
    }
    expect(previous).toEqual({
      repositories: -1,
      automations: -1,
      "lineage:active": -1,
      "side-chats": -1,
    });
  });
});
