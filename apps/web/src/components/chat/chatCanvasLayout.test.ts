import { describe, expect, it } from "vite-plus/test";
import { resolveChatCanvasLayout, type ChatCanvasPreview } from "./chatCanvasLayout";
import { resizePreviewMiniPlayer } from "../preview/previewMiniPlayerLayout";
import {
  THREAD_DETAILS_CARD_GAP,
  resolveThreadDetailsCardDensity,
  resolveThreadDetailsCardLayout,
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
  it("does not enlarge the preview when its right edge is dragged inward", () => {
    for (const height of [300, 400, 600, 900]) {
      for (const x of [12, 200, 500, 700]) {
        const start = resolve(1000, { ...preview, position: { x, y: 500 } }, height).frame!;
        const resized = resizePreviewMiniPlayer({
          start,
          direction: "east",
          delta: { x: -30, y: 0 },
          source: preview.source,
          container: { width: 1000, height },
        });
        expect(resized.width, JSON.stringify({ height, x, start, resized })).toBeLessThanOrEqual(
          start.width,
        );
        const rendered = resolve(
          1000,
          {
            ...preview,
            width: resized.width,
            position: resized,
          },
          height,
        ).frame!;
        expect(
          rendered.width,
          JSON.stringify({ height, x, start, resized, rendered }),
        ).toBeLessThanOrEqual(start.width);
        expect(rendered.x).toBe(start.x);
        expect(rendered.y, JSON.stringify({ height, x, start, resized, rendered })).toBe(start.y);
        expect(
          resolve(1000, {
            ...preview,
            width: resized.width,
            position: resized,
          }).frame!.width,
        ).toBe(resized.width);
      }
    }
  });
  it.each([
    { canvasWidth: 744, previewWidth: 240 },
    { canvasWidth: 900, previewWidth: null },
    { canvasWidth: 900, previewWidth: 240 },
    { canvasWidth: 952, previewWidth: 400 },
  ])(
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

  it.each([1012, 1040, 1100])(
    "overlays a preview when details already constrain chat in a %spx canvas",
    (width) => {
      const layout = (preview: ChatCanvasPreview | null) =>
        resolveChatCanvasLayout({
          container: { width, height: 900 },
          maxChatWidth: 736,
          composerHeight: 180,
          detailsCard: { left: width - 292, right: width - 12, bottom: 400 },
          preview,
        });
      const original = layout(null).chat;
      for (const x of [12, width / 2, width - 412]) {
        const result = layout({
          ...preview,
          width: 400,
          position: { x, y: 200 },
          source: { width: 768, height: 1024 },
        });
        expect(result.chat).toEqual(original);
        expect(result.overlapsChat).toBe(true);
      }
    },
  );

  it("folds details around a manually dragged preview and expands them after moving away", () => {
    const container = { width: 1584, height: 988 };
    const detailsCard = { left: 1292, right: 1572, bottom: 400 };
    const layout = (position: ChatCanvasPreview["position"]) =>
      resolveChatCanvasLayout({
        container,
        detailsCard,
        preview: { ...preview, width: null, position },
      });
    const density = (result: ReturnType<typeof layout>) => {
      const card = resolveThreadDetailsCardLayout({
        container,
        width: 280,
        lane: { padding: 48, minChatWidth: 640 },
        frame: result.frame,
        overlapsDetailsCard: result.overlapsDetailsCard,
      })!;
      return resolveThreadDetailsCardDensity(card.height, { full: 388, compact: 182 });
    };
    const dragged = layout({ x: 1252, y: 275 });
    expect(dragged.frame).toEqual({ x: 1252, y: 275, width: 320, height: 200 });
    expect(density(dragged)).toBe("compact");
    expect(density(layout({ x: 1252, y: 500 }))).toBe("full");
    expect(layout(null).overlapsDetailsCard).toBe(false);
  });

  it("lifts a growing preview above the composer without snapping at the chat boundary", () => {
    let previous: ReturnType<typeof resolve> | undefined;
    for (let width = 480; width <= 1100; width++) {
      const result = resolve(1344, {
        ...preview,
        width,
        position: { x: 1332 - width, y: 888 - Math.round(width / 1.6) },
      });
      const frame = result.frame!;
      if (frame.x < result.chat.left + result.chat.width + 12) {
        expect(frame.y + frame.height).toBeLessThanOrEqual(708);
      }
      expect(result.chat.left).toBeLessThanOrEqual(288);
      expect(result.chat.width).toBeGreaterThanOrEqual(640);
      if (previous) {
        expect(Math.abs(frame.y - previous.frame!.y)).toBeLessThanOrEqual(3);
        expect(Math.abs(frame.width - previous.frame!.width)).toBeLessThanOrEqual(2);
        expect(Math.abs(result.chat.width - previous.chat.width)).toBeLessThanOrEqual(1);
      }
      previous = result;
    }
    expect(previous!.overlapsChat).toBe(true);
    expect(previous!.frame!.width).toBe(1100);
  });
  it.each([900, 1000, 1004])("allows dragging across a %spx chat canvas", (width) => {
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
  it("restores the preferred width when the container grows again", () => {
    const player = { ...preview, width: 480 };
    expect(resolve(1200, player).chat.width).toBeLessThan(768);
    expect(resolve(1800, player).chat.width).toBe(768);
    expect(player.width).toBe(480);
  });
  it("folds the top-right card when a dragged preview crosses it", () => {
    const result = resolveChatCanvasLayout({
      container: { width: 1584, height: 988 },
      maxChatWidth: 736,
      composerHeight: 180,
      detailsCard: { left: 1260, right: 1572, bottom: 339 },
      preview: {
        ...preview,
        width: 240,
        source: { width: 240, height: 365 },
        position: { x: 1260, y: 240 },
      },
    });
    expect(result.frame).toEqual({ x: 1260, y: 240, width: 240, height: 365 });
    expect(result.overlapsDetailsCard).toBe(true);
    expect(result.chat).toEqual({ left: 424, width: 736, insetStart: 0, insetEnd: 0 });
  });
  it("moves the chat left only as far as a details card it would crowd requires", () => {
    const { chat } = resolveChatCanvasLayout({
      container: { width: 1344, height: 988 },
      maxChatWidth: 736,
      detailsCard: { left: 1052, right: 1332, bottom: 339 },
      preview: null,
    });
    expect(chat).toMatchObject({ left: 1052 - 32 - 736, width: 736 });
  });
  it("keeps the chat canvas-centered when it clears the details card", () => {
    const result = resolveChatCanvasLayout({
      container: { width: 2200, height: 988 },
      maxChatWidth: 736,
      detailsCard: { left: 1876, right: 2188, bottom: 339 },
      preview: null,
    });
    expect(result.chat.left).toBe((2200 - 736) / 2);
  });
  it("moves the chat smoothly as a window with a details card grows", () => {
    const leftAt = (width: number) =>
      resolveChatCanvasLayout({
        container: { width, height: 988 },
        maxChatWidth: 736,
        detailsCard: { left: width - 292, right: width - 12, bottom: 339 },
        preview: null,
      }).chat.left;
    for (let width = 1300; width < 1800; width += 1) {
      expect(Math.abs(leftAt(width + 1) - leftAt(width))).toBeLessThanOrEqual(1);
    }
  });
  it("keeps default-sized and explicitly sized previews below the open find bar", () => {
    const findBar = { left: 1292, right: 1572, bottom: 48 };
    const layout = (width: number | null) =>
      resolveChatCanvasLayout({
        container: { width: 1584, height: 988 },
        maxChatWidth: 736,
        composerHeight: 180,
        findBar,
        preview: {
          ...preview,
          width,
          source: { width: 240, height: 365 },
          position: { x: 1332, y: 12 },
        },
      });
    for (const width of [null, 240]) {
      const result = layout(width);
      expect(result.frame).toEqual({
        x: 1332,
        y: 60,
        ...(width === null ? { width: 210, height: 320 } : { width: 240, height: 365 }),
      });
      expect(result.overlapsDetailsCard).toBe(false);
      expect(result.chat).toEqual({ left: 424, width: 736, insetStart: 0, insetEnd: 0 });
    }
  });
  it("opens beside the full card if a tall preview cannot fit below it", () => {
    const result = resolveChatCanvasLayout({
      container: { width: 1584, height: 988 },
      maxChatWidth: 736,
      composerHeight: 180,
      detailsCard: { left: 1260, right: 1572, bottom: 339 },
      preview: {
        ...preview,
        width: 240,
        source: { width: 240, height: 700 },
        position: null,
      },
    });
    expect(result.frame).toEqual({ x: 1008, y: 276, width: 240, height: 700 });
    expect(result.overlapsDetailsCard).toBe(false);
    expectClear(result);
  });
  it("preserves the chosen size while folding the card and keeping chat readable", () => {
    const container = { width: 1584, height: 988 };
    const source = { width: 1000, height: 1523 };
    const layout = (width: number) => {
      const resized = resizePreviewMiniPlayer({
        start: { x: 1332, y: 610, width: 240, height: 366 },
        direction: "northwest",
        delta: { x: 240 - width, y: ((240 - width) * source.height) / source.width },
        container,
        source,
      });
      return resolveChatCanvasLayout({
        container,
        maxChatWidth: 736,
        composerHeight: 206,
        detailsCard: { left: 1260, right: 1572, bottom: 339 },
        preview: { ...preview, width: resized.width, position: resized, source },
      });
    };
    const shifted = layout(460);
    expect(shifted.frame!.width).toBe(460);
    expect(shifted.chat.left).toBeLessThan(424);
    expect(shifted.overlapsDetailsCard).toBe(true);
    expectClear(shifted);

    const narrowed = layout(532);
    expect(narrowed.frame!.width).toBe(532);
    expect(narrowed.chat.width).toBe(736);
    expect(narrowed.overlapsDetailsCard).toBe(true);
    expectClear(narrowed);

    const grown = layout(600);
    expect(grown.frame!.width).toBe(600);
    expect(grown.overlapsDetailsCard).toBe(true);
    expect(grown.overlapsChat).toBe(false);
    expectClear(grown);
    expect(layout(532)).toEqual(narrowed);
  });
  it.each(["west", "north"] as const)(
    "folds the card before moving a %s resize beside it",
    (direction) => {
      const container = { width: 1584, height: 988 };
      const source = { width: 1000, height: 1523 };
      const layout = (width: number) => {
        const resized = resizePreviewMiniPlayer({
          start: { x: 1332, y: 611, width: 240, height: 365 },
          direction,
          delta: { x: 240 - width, y: ((240 - width) * source.height) / source.width },
          container,
          source,
        });
        return resolveChatCanvasLayout({
          container,
          maxChatWidth: 736,
          composerHeight: 206,
          detailsCard: { left: 1260, right: 1572, bottom: 339 },
          preview: {
            ...preview,
            width: resized.width,
            position: resized,
            source,
          },
        });
      };
      const density = (result: ReturnType<typeof layout>) => {
        const card = resolveThreadDetailsCardLayout({
          container,
          width: 272,
          lane: { padding: 48, minChatWidth: 640 },
          frame: result.frame,
          overlapsDetailsCard: result.overlapsDetailsCard,
        });
        return card
          ? resolveThreadDetailsCardDensity(card.height, { full: 327, compact: 182 })
          : "hidden";
      };
      expect(density(layout(400))).toBe("full");
      const compact = layout(460);
      expect(compact.frame!.x + compact.frame!.width).toBe(1572);
      expect(compact.frame!.width).toBe(460);
      expect(compact.chat.left).toBe(364);
      expect(compact.overlapsDetailsCard).toBe(true);
      expect(density(compact)).toBe("compact");
      expectClear(compact);
      expect(density(layout(500))).toBe("compact");
      expect(density(layout(520))).toBe("essential");
      expect(density(layout(540))).toBe("hidden");
      expect(layout(600).frame!.width).toBe(600);
      expect(layout(460)).toEqual(compact);
      expect(density(layout(400))).toBe("full");
    },
  );
  it("folds details around an oversized preview while keeping the composer clear", () => {
    const result = resolveChatCanvasLayout({
      container: { width: 1584, height: 988 },
      maxChatWidth: 736,
      composerHeight: 180,
      detailsCard: { left: 1260, right: 1572, bottom: 600 },
      preview: {
        ...preview,
        width: 1300,
        source: { width: 1300, height: 400 },
        position: { x: 12, y: 700 },
      },
    });
    expect(result.overlapsDetailsCard).toBe(true);
    expect(result.overlapsChat).toBe(true);
    expect(result.frame).toEqual({ x: 12, y: 396, width: 1300, height: 400 });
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
  it("matches the chat column unless the setting allows more", () => {
    const result = wide(1600, {}, 736);
    expect(result.htmlPreview).toEqual({ left: result.chat.left, width: result.chat.width });
  });
  it("widens around a chat column that stays where it was", () => {
    const result = wide(1600);
    expect(result.chat).toEqual(wide(1600, {}, 736).chat);
    expect(result.htmlPreview).toEqual({ left: 224, width: 1152 });
    expect(wide(1200).htmlPreview).toEqual({ left: 48, width: 1104 });
    expect(wide(1600, {}, 1600).htmlPreview).toEqual({ left: 48, width: 1504 });
  });
  it("is never narrower than the chat column", () => {
    const result = wide(1600, { maxChatWidth: 1600 }, 1152);
    expect(result.htmlPreview).toEqual({ left: result.chat.left, width: result.chat.width });
  });
  it("stops short of the details card", () => {
    const detailsCard = { left: 1308, right: 1588, bottom: 400 };
    const result = wide(1600, { detailsCard });
    expect(result.chat).toEqual(wide(1600, { detailsCard }, 736).chat);
    expect(result.htmlPreview).toEqual({ left: 124, width: 1152 });
    expect(wide(1600, { detailsCard }, 1600).htmlPreview).toEqual({ left: 48, width: 1228 });
  });
  it("stops short of a mini player beside the chat and matches chat under one over it", () => {
    const beside = wide(1900, { preview: { ...preview, position: { x: 1500, y: 600 } } });
    expect(beside.overlapsChat).toBe(false);
    expect(beside.htmlPreview.left + beside.htmlPreview.width).toBe(beside.frame!.x - 12);
    expect(beside.htmlPreview.width).toBeGreaterThan(beside.chat.width);
    const over = wide(1000, { preview: { ...preview, position: { x: 12, y: 700 } } });
    expect(over.overlapsChat).toBe(true);
    expect(over.htmlPreview).toEqual({ left: over.chat.left, width: over.chat.width });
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
  it("keeps chat centered while the card fits beside it", () => {
    expect(withCard(1500).chat).toEqual({ left: 382, width: 736, insetStart: 0, insetEnd: 0 });
  });
  it("narrows chat only after it reaches the left padding", () => {
    expect(withCard(1108).chat).toMatchObject({ left: 48, width: 736 });
    expect(withCard(1028).chat).toEqual({ left: 48, width: 656, insetStart: 0, insetEnd: 276 });
    expect(withCard(1012).chat).toMatchObject({ left: 48, width: 640 });
  });
  it("reserves the marker gutter across widths where the details card fits", () => {
    for (let width = 1012; width <= 1440; width++) {
      const container = { width, height: 900 };
      const card = resolveThreadDetailsCardLayout({
        container,
        width: 272,
        lane: { padding: 48, minChatWidth: 640 },
        frame: null,
      })!;
      const chat = withCard(width).chat;
      expect(chat.left).toBeGreaterThanOrEqual(48);
      expect(chat.width).toBeGreaterThanOrEqual(640);
      expect(card.x - chat.left - chat.width).toBeGreaterThanOrEqual(32);
    }
  });
  it("stays out of a panel animation that ends or starts too narrow for it", () => {
    const place = (width: number, narrowestWidth: number) =>
      resolveThreadDetailsCardLayout({
        container: { width, height: 900 },
        narrowestWidth,
        width: 272,
        lane: { padding: 48, minChatWidth: 640 },
        frame: null,
      });
    // The redesign's docked card is 272px wide.
    expect(place(1344, 1344)).toMatchObject({ x: 1344 - 272 - THREAD_DETAILS_CARD_GAP });
    expect(place(1344, 804)).toBeNull();
    expect(place(1344, 1124)).toMatchObject({ x: 1344 - 272 - THREAD_DETAILS_CARD_GAP });
    // A window resize mid-animation leaves the sampled ends wider than the canvas.
    expect(place(900, 1344)).toBeNull();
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
