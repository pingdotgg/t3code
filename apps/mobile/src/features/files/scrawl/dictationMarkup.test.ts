import { PROVIDER_SEND_TURN_MAX_INPUT_CHARS } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import {
  circledNumber,
  draftHasMarkupAttachment,
  formatDictationMarkupText,
  formatMarkupTimecode,
  groupMarkupStrokesIntoTiles,
  layoutMarkBadges,
  MARKUP_MAX_TILES,
  MARKUP_MOSAIC_FILENAME,
  normalizeScreenBounds,
  resolveMosaicLayout,
  resolveThreadComposerDispatch,
  screenRegionForBounds,
  type DictationMarkupScreen,
  type DictationMarkupStroke,
} from "./dictationMarkup";

function makeScreen(id: string, capturedAtMs = 0): DictationMarkupScreen {
  return {
    id,
    uri: `file:///tmp/${id}.jpg`,
    width: 390,
    height: 844,
    capturedAtMs,
  };
}

function makeStroke(
  overrides: Partial<DictationMarkupStroke> &
    Pick<DictationMarkupStroke, "id" | "screenId" | "t0Ms">,
): DictationMarkupStroke {
  const normalizedBounds = overrides.normalizedBounds ?? {
    left: 0.1,
    top: 0.1,
    right: 0.3,
    bottom: 0.2,
  };
  return {
    id: overrides.id,
    screenId: overrides.screenId,
    t0Ms: overrides.t0Ms,
    t1Ms: overrides.t1Ms ?? overrides.t0Ms + 300,
    tool: overrides.tool ?? "pen",
    path: overrides.path ?? "M10 10L80 80",
    viewportWidth: overrides.viewportWidth ?? 390,
    viewportHeight: overrides.viewportHeight ?? 844,
    normalizedBounds,
    anchor: overrides.anchor ?? { x: normalizedBounds.left, y: normalizedBounds.top },
    region: overrides.region ?? screenRegionForBounds(normalizedBounds),
  };
}

describe("dictationMarkup geometry and regions", () => {
  it("normalizes and clamps bounds and maps all 9 screen regions", () => {
    expect(
      normalizeScreenBounds(
        { left: -20, top: 0, right: 450, bottom: 800 },
        { width: 400, height: 800 },
      ),
    ).toEqual({ left: 0, top: 0, right: 1, bottom: 1 });

    const cases = [
      { cx: 0.1, cy: 0.1, expected: "top-left" },
      { cx: 0.5, cy: 0.1, expected: "top-center" },
      { cx: 0.9, cy: 0.1, expected: "top-right" },
      { cx: 0.1, cy: 0.5, expected: "middle-left" },
      { cx: 0.5, cy: 0.5, expected: "center" },
      { cx: 0.9, cy: 0.5, expected: "middle-right" },
      { cx: 0.1, cy: 0.9, expected: "bottom-left" },
      { cx: 0.5, cy: 0.9, expected: "bottom-center" },
      { cx: 0.9, cy: 0.9, expected: "bottom-right" },
    ] as const;

    for (const { cx, cy, expected } of cases) {
      expect(
        screenRegionForBounds({
          left: cx - 0.05,
          right: cx + 0.05,
          top: cy - 0.05,
          bottom: cy + 0.05,
        }),
      ).toBe(expected);
    }
  });

  it("formats tenths-of-a-second timecodes and circled numbers", () => {
    expect(formatMarkupTimecode(0)).toBe("00:00.0");
    expect(formatMarkupTimecode(4_240)).toBe("00:04.2");
    expect(formatMarkupTimecode(65_960)).toBe("01:06.0");
    expect(circledNumber(1)).toBe("①");
    expect(circledNumber(3)).toBe("③");
    expect(circledNumber(25)).toBe("(25)");
  });
});

describe("groupMarkupStrokesIntoTiles", () => {
  it("groups marks on the same screen within 2.5s and splits after fade or screen change", () => {
    const s1 = makeScreen("s1", 1_000);
    const s2 = makeScreen("s2", 8_000);
    const strokes = [
      makeStroke({
        id: 1,
        screenId: "s1",
        t0Ms: 1_200,
        t1Ms: 1_500,
        tool: "arrow",
        normalizedBounds: { left: 0.05, top: 0.05, right: 0.25, bottom: 0.2 },
      }),
      makeStroke({
        id: 2,
        screenId: "s1",
        t0Ms: 3_100,
        t1Ms: 3_400,
        tool: "pen",
        normalizedBounds: { left: 0.2, top: 0.1, right: 0.4, bottom: 0.3 },
      }),
      // > 2.5s after previous stroke's t1Ms on same screen -> new tile
      makeStroke({
        id: 3,
        screenId: "s1",
        t0Ms: 6_500,
        t1Ms: 6_900,
        tool: "pen",
        normalizedBounds: { left: 0.7, top: 0.75, right: 0.9, bottom: 0.9 },
      }),
      // Different frozen screen -> new tile even within 2.5s
      makeStroke({
        id: 4,
        screenId: "s2",
        t0Ms: 8_200,
        t1Ms: 8_500,
        tool: "arrow",
        normalizedBounds: { left: 0.4, top: 0.4, right: 0.6, bottom: 0.6 },
      }),
    ];

    const tiles = groupMarkupStrokesIntoTiles(strokes, [s1, s2]);
    expect(tiles).toHaveLength(3);
    expect(tiles[0]).toMatchObject({
      index: 1,
      startMs: 1_200,
      endMs: 3_400,
      normalizedBounds: { left: 0.05, top: 0.05, right: 0.4, bottom: 0.3 },
    });
    expect(tiles[0]?.strokes).toHaveLength(2);
    expect(tiles[1]).toMatchObject({
      index: 2,
      startMs: 6_500,
      endMs: 6_900,
      region: "bottom-right",
    });
    expect(tiles[2]).toMatchObject({ index: 3, startMs: 8_200, endMs: 8_500, region: "center" });
  });

  it("caps mosaic tiles at MARKUP_MAX_TILES", () => {
    const screens = Array.from({ length: 12 }, (_, idx) => makeScreen(`s${idx}`, idx * 5_000));
    const strokes = screens.map((screen, idx) =>
      makeStroke({ id: idx + 1, screenId: screen.id, t0Ms: idx * 5_000 + 200 }),
    );
    const tiles = groupMarkupStrokesIntoTiles(strokes, screens);
    expect(tiles).toHaveLength(MARKUP_MAX_TILES);
    expect(tiles.at(-1)?.index).toBe(MARKUP_MAX_TILES);
  });
});

describe("layoutMarkBadges and resolveMosaicLayout", () => {
  it("omits numbered mark badges for single-mark tiles and nudges colliding marks apart", () => {
    const single = [makeStroke({ id: 1, screenId: "s1", t0Ms: 500 })];
    expect(layoutMarkBadges({ strokes: single, tileWidth: 300, tileHeight: 600 })).toEqual([]);

    const colliding = [
      makeStroke({ id: 1, screenId: "s1", t0Ms: 500, anchor: { x: 0.5, y: 0.5 } }),
      makeStroke({ id: 2, screenId: "s1", t0Ms: 800, anchor: { x: 0.5, y: 0.5 } }),
      makeStroke({ id: 3, screenId: "s1", t0Ms: 1_100, anchor: { x: 0.02, y: 0.02 } }),
    ];
    const placed = layoutMarkBadges({
      strokes: colliding,
      tileWidth: 300,
      tileHeight: 600,
      badgeRadius: 10,
    });
    expect(placed).toHaveLength(3);
    expect(placed.map((badge) => badge.number)).toEqual([1, 2, 3]);
    const dist12 = Math.hypot(placed[0]!.x - placed[1]!.x, placed[0]!.y - placed[1]!.y);
    expect(dist12).toBeGreaterThanOrEqual(23.5);
    // Badge 3 started in the top-left header area and must clear it.
    expect(placed[2]!.y).toBeGreaterThanOrEqual(42);
  });

  it("picks balanced mosaic grids from 1x1 up to 3x3", () => {
    expect(resolveMosaicLayout(1)).toMatchObject({ columns: 1, rows: 1 });
    expect(resolveMosaicLayout(2)).toMatchObject({ columns: 2, rows: 1 });
    expect(resolveMosaicLayout(3)).toMatchObject({ columns: 2, rows: 2 });
    expect(resolveMosaicLayout(4)).toMatchObject({ columns: 2, rows: 2 });
    expect(resolveMosaicLayout(5)).toMatchObject({ columns: 3, rows: 2 });
    expect(resolveMosaicLayout(6)).toMatchObject({ columns: 3, rows: 2 });
    expect(resolveMosaicLayout(7)).toMatchObject({ columns: 3, rows: 3 });
    expect(resolveMosaicLayout(9)).toMatchObject({ columns: 3, rows: 3 });
  });
});

describe("formatDictationMarkupText", () => {
  const s1 = makeScreen("s1", 0);
  const s2 = makeScreen("s2", 6_000);
  const tiles = groupMarkupStrokesIntoTiles(
    [
      makeStroke({
        id: 1,
        screenId: "s1",
        t0Ms: 1_000,
        t1Ms: 1_400,
        tool: "arrow",
        normalizedBounds: { left: 0.1, top: 0.08, right: 0.3, bottom: 0.18 },
      }),
      makeStroke({
        id: 2,
        screenId: "s1",
        t0Ms: 1_900,
        t1Ms: 2_300,
        tool: "pen",
        normalizedBounds: { left: 0.15, top: 0.2, right: 0.35, bottom: 0.32 },
      }),
      makeStroke({
        id: 3,
        screenId: "s2",
        t0Ms: 7_200,
        t1Ms: 7_800,
        tool: "pen",
        normalizedBounds: { left: 0.68, top: 0.72, right: 0.92, bottom: 0.9 },
      }),
    ],
    [s1, s2],
  );

  it("couples numbered multi-mark tiles with overlapping and nearby narration segments", () => {
    const text = formatDictationMarkupText({
      tiles,
      transcript: "Tighten this header. Also fix this footer button. One more thing.",
      segments: [
        { startMs: 800, endMs: 2_100, text: "Tighten this header." },
        { startMs: 8_500, endMs: 9_600, text: "Also fix this footer button." },
        { startMs: 14_000, endMs: 15_200, text: "One more thing." },
      ],
      durationMs: 15_200,
    });

    expect(text).toContain(`Screen Markup (${MARKUP_MOSAIC_FILENAME} · 2 tiles · 00:15.2)`);
    expect(text).toContain("- #1 (00:01.0–00:02.3) top-left [0.10, 0.08, 0.35, 0.32]:");
    expect(text).toContain("① (00:01.0–00:01.4) top-left [0.10, 0.08, 0.30, 0.18] · arrow");
    expect(text).toContain("② (00:01.9–00:02.3) top-left [0.15, 0.20, 0.35, 0.32] · pen");
    expect(text).toContain("- #2 (00:07.2–00:07.8) bottom-right [0.68, 0.72, 0.92, 0.90] · pen");
    expect(text).toContain("[00:00.8–00:02.1 · #1] Tighten this header.");
    expect(text).toContain("[00:08.5–00:09.6 · near #2] Also fix this footer button.");
    expect(text).toContain("[00:14.0–00:15.2] One more thing.");
  });

  it("names the HTML file without its signed URL and keeps tile timing with or without speech", () => {
    const input = {
      htmlName: 'https://host.test/private/a"b.html?token=hidden#section',
      tiles,
      transcript: "Move this.",
      segments: [{ startMs: 800, endMs: 2_100, text: "Move this." }],
      durationMs: 8_000,
    };
    const text = formatDictationMarkupText(input);
    expect(text.split("\n")[0]).toBe(
      'HTML Markup · "a\\"b.html" (markup-mosaic.jpg · 2 tiles · 00:08.0)',
    );
    expect(text).toContain("- #1 (00:01.0–00:02.3)");
    expect(text).toContain("[00:00.8–00:02.1 · #1] Move this.");
    expect(formatDictationMarkupText({ ...input, transcript: "", segments: [] })).toBe(
      text.split("\n\nNarration:")[0],
    );
  });

  it("sends HTML narration alone without inventing a mosaic or an empty message", () => {
    const input = { htmlName: "docs/report.html#page", tiles: [], segments: [], durationMs: 1_000 };
    expect(formatDictationMarkupText({ ...input, transcript: "  Expand this. " })).toBe(
      'HTML Markup · "report.html"\n\nExpand this.',
    );
    expect(formatDictationMarkupText({ ...input, transcript: "  " })).toBe("");
    expect(
      formatDictationMarkupText({
        ...input,
        transcript: "x".repeat(PROVIDER_SEND_TURN_MAX_INPUT_CHARS),
      }),
    ).toHaveLength(PROVIDER_SEND_TURN_MAX_INPUT_CHARS);
  });

  it("falls back to plain narration when speech segments are unavailable", () => {
    const text = formatDictationMarkupText({
      tiles,
      transcript: "Tighten the spacing here.",
      segments: [],
      durationMs: 8_000,
    });

    expect(text).toContain("Narration (timing unavailable):\nTighten the spacing here.");
  });

  it("produces valid markup text when 0 words were spoken", () => {
    const text = formatDictationMarkupText({
      tiles,
      transcript: "   ",
      segments: [],
      durationMs: 8_000,
    });

    expect(text).toContain("Screen Markup");
    expect(text).toContain("- #1");
    expect(text).not.toContain("Narration");
  });
});

describe("resolveThreadComposerDispatch and markup attachment detection", () => {
  it("detects markup mosaic attachments cleanly", () => {
    expect(draftHasMarkupAttachment([{ type: "image", name: MARKUP_MOSAIC_FILENAME }])).toBe(true);
    expect(draftHasMarkupAttachment([{ type: "image", name: "photo.jpg" }])).toBe(false);
    expect(draftHasMarkupAttachment([{ type: "file", name: MARKUP_MOSAIC_FILENAME }])).toBe(false);
  });

  it("defaults markup drafts to steering when a running turn supports steering", () => {
    expect(
      resolveThreadComposerDispatch({
        activeThreadBusy: true,
        canSteerActiveTurn: true,
        setupRunning: false,
        followUpBehavior: "queue",
        redirectsApproval: false,
        isMarkupDraft: true,
      }),
    ).toEqual({ kind: "dispatch", dispatchMode: "steer" });
  });

  it("blocks silently queueing a markup draft when steering is unavailable on a running turn", () => {
    expect(
      resolveThreadComposerDispatch({
        activeThreadBusy: true,
        canSteerActiveTurn: false,
        setupRunning: false,
        followUpBehavior: "queue",
        redirectsApproval: false,
        isMarkupDraft: true,
      }),
    ).toEqual({ kind: "block-steer-unavailable" });

    expect(
      resolveThreadComposerDispatch({
        activeThreadBusy: true,
        canSteerActiveTurn: true,
        setupRunning: true,
        followUpBehavior: "steer",
        redirectsApproval: false,
        isMarkupDraft: true,
      }),
    ).toEqual({ kind: "block-steer-unavailable" });
  });

  it("honors explicit queue override and preserves normal non-markup dispatch", () => {
    expect(
      resolveThreadComposerDispatch({
        activeThreadBusy: true,
        canSteerActiveTurn: false,
        setupRunning: false,
        followUpBehavior: "queue",
        followUpOverride: "queue",
        redirectsApproval: false,
        isMarkupDraft: true,
      }),
    ).toEqual({ kind: "dispatch", dispatchMode: "queue" });

    expect(
      resolveThreadComposerDispatch({
        activeThreadBusy: false,
        canSteerActiveTurn: false,
        setupRunning: false,
        followUpBehavior: "queue",
        redirectsApproval: false,
        isMarkupDraft: true,
      }),
    ).toEqual({ kind: "dispatch", dispatchMode: null });

    expect(
      resolveThreadComposerDispatch({
        activeThreadBusy: true,
        canSteerActiveTurn: true,
        setupRunning: false,
        followUpBehavior: "queue",
        redirectsApproval: false,
        isMarkupDraft: false,
      }),
    ).toEqual({ kind: "dispatch", dispatchMode: "queue" });
  });
});
