import { describe, expect, it } from "vite-plus/test";
import { resolveChatCanvasLayout, type ChatCanvasPreview } from "./chatCanvasLayout";
import { resizePreviewMiniPlayer } from "../preview/previewMiniPlayerLayout";
import {
  THREAD_DETAILS_CARD_GAP,
  THREAD_DETAILS_CUT_ORDER,
  resolveThreadDetailsCardDensity,
  resolveThreadDetailsCardLayout,
  resolveThreadDetailsCut,
  type ThreadDetailsList,
} from "./threadDetailsCardLayout";

const preview: ChatCanvasPreview = {
  key: "browser:one",
  width: 320,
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
            lastInteraction: "resize",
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
            lastInteraction: "resize",
          }).frame!.width,
        ).toBe(resized.width);
      }
    }
  });
  it("lifts a growing preview above the composer without snapping at the chat boundary", () => {
    let previous: ReturnType<typeof resolve> | undefined;
    for (let width = 480; width <= 1100; width++) {
      const result = resolve(1344, {
        ...preview,
        width,
        lastInteraction: "resize",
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
      lastInteraction: "drag",
    });
    expect(moved.frame).toEqual({ ...start, x: start.x - 300 });
    const returned = resolve(width, {
      ...preview,
      position: { x: start.x, y: start.y },
      lastInteraction: "drag",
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
  it("constrains a dragged preview below the full top-right card instead of folding it", () => {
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
    expect(result.frame).toEqual({ x: 1260, y: 351, width: 240, height: 365 });
    expect(result.overlapsDetailsCard).toBe(false);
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
  it("keeps a dragged or resized preview below the open find bar", () => {
    const findBar = { left: 1292, right: 1572, bottom: 48 };
    const layout = (lastInteraction: "drag" | "resize") =>
      resolveChatCanvasLayout({
        container: { width: 1584, height: 988 },
        maxChatWidth: 736,
        composerHeight: 180,
        findBar,
        preview: {
          ...preview,
          width: 240,
          source: { width: 240, height: 365 },
          position: { x: 1332, y: 12 },
          lastInteraction,
        },
      });
    for (const lastInteraction of ["drag", "resize"] as const) {
      const result = layout(lastInteraction);
      expect(result.frame).toEqual({ x: 1332, y: 60, width: 240, height: 365 });
      expect(result.overlapsDetailsCard).toBe(false);
      expect(result.chat).toEqual({ left: 424, width: 736, insetStart: 0, insetEnd: 0 });
    }
  });
  it("uses space beside the full card if a tall preview cannot fit below it", () => {
    const result = resolveChatCanvasLayout({
      container: { width: 1584, height: 988 },
      maxChatWidth: 736,
      composerHeight: 180,
      detailsCard: { left: 1260, right: 1572, bottom: 339 },
      preview: {
        ...preview,
        width: 240,
        source: { width: 240, height: 700 },
        position: { x: 1260, y: 100 },
      },
    });
    expect(result.frame).toEqual({ x: 1008, y: 100, width: 240, height: 700 });
    expect(result.overlapsDetailsCard).toBe(false);
    expectClear(result);
  });
  it("keeps a large player when clearing the full card would leave no readable chat", () => {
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
    expect(shifted.overlapsDetailsCard).toBe(false);
    expectClear(shifted);

    const narrowed = layout(532);
    expect(narrowed.frame!.width).toBe(532);
    expect(narrowed.chat.width).toBe(656);
    expect(narrowed.overlapsDetailsCard).toBe(false);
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
            lastInteraction: "resize",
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
  it("requests card folding only when no full-card slot fits and keeps the composer clear", () => {
    const result = resolveChatCanvasLayout({
      container: { width: 1584, height: 988 },
      maxChatWidth: 736,
      composerHeight: 180,
      detailsCard: { left: 1260, right: 1572, bottom: 600 },
      preview: {
        ...preview,
        width: 1300,
        source: { width: 1300, height: 400 },
        position: { x: 12, y: 12 },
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
    unit: ThreadDetailsList["unit"],
    rows: number,
    height: number,
    footer = 0,
  ): ThreadDetailsList => ({
    id,
    unit,
    rowBottoms: Array.from({ length: rows }, (_, index) => index * (height + 2) + height),
    full: rows * (height + 2) - 2 + footer,
  });
  const lists = [
    list("lineage:active", "cards", 6, 40, 32),
    list("side-chats", "cards", 4, 40),
    list("automations", "cards", 3, 36),
    list("repositories", "repositories", 4, 44, 28),
  ];
  const fixed = 400;
  const content = {
    full: fixed + lists.reduce((sum, entry) => sum + entry.full, 0),
    slots: { cards: 282 + 166 + 112 + 24, usage: 80, scripts: 28, repositories: 210 },
    reveal: 30,
    more: 28,
    lists,
  };
  const visibleRows = (height: number) => {
    const { cut, budgets } = resolveThreadDetailsCut(height, content);
    const dropped = new Set<string>(THREAD_DETAILS_CUT_ORDER.slice(0, cut));
    return Object.fromEntries(
      lists.map((entry) => [
        entry.id,
        entry.unit !== null && dropped.has(entry.unit)
          ? 0
          : (budgets[entry.id]?.rows ?? entry.rowBottoms.length),
      ]),
    );
  };

  it("shortens the longest lists first and keeps every section while their rows can go", () => {
    expect(resolveThreadDetailsCut(content.full, content)).toEqual({ cut: 0, budgets: {} });
    const { cut, budgets } = resolveThreadDetailsCut(content.full - 150, content);
    expect(cut).toBe(0);
    // The lineage gives way to the other long lists' length, then they take turns; the
    // three-row list stays whole.
    expect(budgets).toEqual({
      "lineage:active": { rows: 3, clip: 124 },
      "side-chats": { rows: 3, clip: 124 },
      repositories: { rows: 3, clip: 136 },
    });
  });

  it("drops sections only once every list is down to its last two rows", () => {
    // Every list at two rows and its "Show N more" row.
    const shortest = 400 + (82 + 28) + (82 + 28) + (74 + 28) + (90 + 28);
    expect(resolveThreadDetailsCut(shortest, content).cut).toBe(0);
    const { cut, budgets } = resolveThreadDetailsCut(shortest - 1, content);
    expect(cut).toBe(1);
    expect(Object.values(budgets).map((budget) => budget.rows)).toEqual([2, 2, 2, 2]);
  });

  it("never shows more rows in a shorter card", () => {
    let previous = visibleRows(1117);
    for (let height = 1116; height >= 317; height--) {
      const rows = visibleRows(height);
      for (const entry of lists) expect(rows[entry.id]).toBeLessThanOrEqual(previous[entry.id]!);
      expect(visibleRows(height)).toEqual(rows);
      previous = rows;
    }
    expect(previous).toEqual({
      "lineage:active": 0,
      "side-chats": 0,
      automations: 0,
      repositories: 0,
    });
  });
});
