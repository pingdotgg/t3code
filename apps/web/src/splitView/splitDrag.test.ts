import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it, vi } from "vite-plus/test";

import type { DraftId } from "../composerDraftStore";
import type { ThreadRouteTarget } from "../threadRoutes";
import {
  dropSplitDrag,
  moveSplitDrag,
  resolveDropSide,
  screenPointOutsideWindow,
  setSplitRootTarget,
} from "./splitDrag";
import { EMPTY_LAYOUT, findPane, paneCount, type SplitLayout } from "./splitLayout";
import { useSplitViewStore } from "./splitViewStore";

const env = "env-1" as EnvironmentId;
const thread = (id: string): ThreadRouteTarget => ({
  kind: "server",
  threadRef: scopeThreadRef(env, ThreadId.make(id)),
});
const draft = (id: string): ThreadRouteTarget => ({ kind: "draft", draftId: id as DraftId });
const layout = () => useSplitViewStore.getState().layout;
const point = { x: 900, y: 400 };
const rect = { left: 0, top: 0, width: 1000, height: 800 };

// Node has no DOM: the element under the pointer is a stub with just what the controller reads.
function pointerOver(paneId: string | null, { inComposer = false } = {}) {
  const pane = { getAttribute: () => paneId, getBoundingClientRect: () => rect };
  const element = {
    closest: (selector: string) =>
      selector.includes("data-thread-context-drop")
        ? inComposer
          ? {}
          : null
        : paneId === null
          ? null
          : pane,
  };
  vi.stubGlobal("document", { elementFromPoint: () => element });
}

beforeEach(() => {
  useSplitViewStore.setState({ layout: EMPTY_LAYOUT });
  setSplitRootTarget(thread("root"));
});

afterEach(() => {
  vi.unstubAllGlobals();
  setSplitRootTarget(null);
});

describe("resolveDropSide", () => {
  it("right strip, left strip, top half, bottom half", () => {
    expect(resolveDropSide(rect, { x: 900, y: 400 })).toBe("right");
    expect(resolveDropSide(rect, { x: 100, y: 400 })).toBe("left");
    expect(resolveDropSide(rect, { x: 500, y: 200 })).toBe("top");
    expect(resolveDropSide(rect, { x: 500, y: 600 })).toBe("bottom");
  });
});

describe("split drag controller", () => {
  it("no zone over a composer drop target", () => {
    pointerOver("root", { inComposer: true });
    expect(
      moveSplitDrag(point, {
        kind: "thread",
        threadRef: scopeThreadRef(env, ThreadId.make("x")),
      }),
    ).toBe(false);
  });

  it("no zone for the shown thread over its own single view", () => {
    pointerOver("root");
    const item = { kind: "thread", threadRef: scopeThreadRef(env, ThreadId.make("root")) } as const;
    expect(moveSplitDrag(point, item)).toBe(false);
    expect(dropSplitDrag(point, item, { onNew: vi.fn(), navigate: vi.fn() })).toBe(false);
    expect(layout()).toEqual(EMPTY_LAYOUT);
  });

  it("no zone when full", () => {
    const pane = (id: string) => ({ id, target: thread(id), size: 0.5 });
    const full: SplitLayout = {
      activePaneId: "c0a",
      columns: Array.from({ length: 5 }, (_, i) => ({
        id: `c${i}`,
        size: 0.2,
        panes: [pane(`c${i}a`), pane(`c${i}b`)],
      })),
    };
    useSplitViewStore.setState({ layout: full });
    pointerOver("c0a");
    expect(moveSplitDrag(point, { kind: "new" })).toBe(false);
  });

  it("dropSplitDrag new fills the new pane with the returned draft", async () => {
    pointerOver("root");
    const navigate = vi.fn();
    const onNew = vi.fn().mockResolvedValue({ draftId: "d1" });
    expect(dropSplitDrag(point, { kind: "new" }, { onNew, navigate })).toBe(true);
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith(draft("d1")));
    expect(paneCount(layout())).toBe(2);
    expect(findPane(layout(), layout().activePaneId!)?.pane.target).toEqual(draft("d1"));
  });

  it("dropSplitDrag new reusing a draft open elsewhere activates that pane and closes the empty one", async () => {
    useSplitViewStore.getState().openAt({ single: thread("root"), side: "right" }, draft("d1"));
    const [first, draftPane] = layout().columns.map((column) => column.panes[0]!.id);
    pointerOver(first!);
    const navigate = vi.fn();
    const onNew = vi.fn().mockResolvedValue({ draftId: "d1" });
    expect(dropSplitDrag(point, { kind: "new" }, { onNew, navigate })).toBe(true);
    await vi.waitFor(() => expect(navigate).toHaveBeenCalledWith(draft("d1")));
    expect(paneCount(layout())).toBe(2);
    expect(layout().activePaneId).toBe(draftPane);
  });

  it("dropSplitDrag new closes the empty pane when onNew returns null", async () => {
    pointerOver("root");
    const navigate = vi.fn();
    const onNew = vi.fn().mockResolvedValue(null);
    expect(dropSplitDrag(point, { kind: "new" }, { onNew, navigate })).toBe(true);
    await vi.waitFor(() => expect(layout()).toEqual(EMPTY_LAYOUT));
    expect(navigate).not.toHaveBeenCalled();
  });
});

describe("screenPointOutsideWindow", () => {
  beforeEach(() => {
    // Windows counts 6px resize borders on the sides and bottom in the outer size.
    vi.stubGlobal("window", {
      innerWidth: 1000,
      innerHeight: 800,
      outerWidth: 1012,
      outerHeight: 806,
      screenX: 100,
      screenY: 50,
    });
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is null inside the window, up to its last pixel", () => {
    expect(screenPointOutsideWindow({ x: 999, y: 400 })).toBeNull();
  });

  it("gives the screen point past the right edge", () => {
    expect(screenPointOutsideWindow({ x: 1000, y: 400 })).toEqual({ screenX: 1106, screenY: 450 });
  });

  it("gives the screen point past the left edge", () => {
    expect(screenPointOutsideWindow({ x: -20, y: 10 })).toEqual({ screenX: 86, screenY: 60 });
  });
});
