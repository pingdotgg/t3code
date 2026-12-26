import type { ThreadHistoryMeta } from "../state/threads.ts";
import type { OrchestrationV2ProjectedTurnItem } from "@t3tools/contracts/orchestrationV2";
import { describe, expect, it } from "vite-plus/test";

import {
  canvasHistory,
  freshVisuals,
  nextHistoryLoad,
  type ShownVisual,
  shownKey,
} from "./canvasArrival.ts";
import { copyVisualId } from "@t3tools/client-runtime/preview/canvas-rows";

const history = (fields: Partial<ThreadHistoryMeta>): ThreadHistoryMeta => ({
  historyCursor: null,
  hasMoreHistory: false,
  loading: false,
  error: null,
  expanded: false,
  latestLocalTurnOrdinal: null,
  ...fields,
});

const row = (id: string, ordinal: number) =>
  ({ item: { id, ordinal } }) as unknown as OrchestrationV2ProjectedTurnItem;

const page = (id: string, version = ""): ShownVisual => ({ id, version });

describe("nextHistoryLoad", () => {
  it("asks for the older turns until the chat has them all", () => {
    expect(nextHistoryLoad(history({ hasMoreHistory: true, historyCursor: "top-1" }))).toEqual({
      cursor: "top-1",
    });
    expect(nextHistoryLoad(history({ hasMoreHistory: false, historyCursor: "top-1" }))).toBeNull();
  });

  it("waits for a load in progress, and stops after one fails", () => {
    const more = { hasMoreHistory: true, historyCursor: "top-1" };
    expect(nextHistoryLoad(history({ ...more, loading: true }))).toBeNull();
    expect(nextHistoryLoad(history({ ...more, error: "offline" }))).toBeNull();
  });

  it("fills the newest gap before going further back", () => {
    const gap = (seam: string, cursor: string) => ({
      seamItemId: seam,
      ordinal: 10,
      afterOrdinal: 2,
      cursor,
    });
    expect(
      nextHistoryLoad(
        history({
          hasMoreHistory: true,
          historyCursor: "top-1",
          gaps: [gap("seam-old", "gap-old"), gap("seam-new", "gap-new")],
        }),
      ),
    ).toEqual({ cursor: "gap-new", gapSeamItemId: "seam-new" });
  });
});

describe("freshVisuals", () => {
  const recent = canvasHistory([row("item-5", 5), row("item-6", 6)], []);
  const before = { keys: new Set([shownKey(page("item-5#0"))]), newest: 6 };

  it("points out a visual from a newer chat item", () => {
    const now = canvasHistory([row("item-5", 5), row("item-6", 6), row("item-7", 7)], []);
    expect(freshVisuals(before, [page("item-5#0"), page("item-7#0")], now)).toEqual(
      new Set(["item-7#0"]),
    );
  });

  it("does not point out visuals that older turns brought into view", () => {
    const loaded = canvasHistory(
      [row("item-1", 1), row("item-2", 2), row("item-5", 5), row("item-6", 6)],
      [],
    );
    expect(
      freshVisuals(before, [page("item-1#0"), page("item-2"), page("item-5#0")], loaded),
    ).toEqual(new Set());
  });

  it("points out a page the agent changed, wherever it sits", () => {
    expect(freshVisuals(before, [page("item-5#0", "item-6")], recent)).toEqual(
      new Set(["item-5#0"]),
    );
  });

  it("points out a new copy, but not one that came back with its original", () => {
    const copyPath = "/work/demo/pages/b-v2.html";
    const copied = canvasHistory(
      [row("item-1", 1), row("item-5", 5), row("item-6", 6)],
      [{ path: copyPath, of: "item-5#0" }],
    );
    const copy = page(copyVisualId(copyPath));
    expect(freshVisuals(before, [page("item-5#0"), copy], copied)).toEqual(new Set([copy.id]));

    const ofOlder = canvasHistory(
      [row("item-1", 1), row("item-5", 5), row("item-6", 6)],
      [{ path: copyPath, of: "item-1#0" }],
    );
    expect(freshVisuals(before, [page("item-1#0"), copy, page("item-5#0")], ofOlder)).toEqual(
      new Set(),
    );
  });

  it("treats nothing as new when nothing had loaded before", () => {
    expect(freshVisuals({ keys: new Set(), newest: null }, [page("item-5#0")], recent)).toEqual(
      new Set(),
    );
  });
});
