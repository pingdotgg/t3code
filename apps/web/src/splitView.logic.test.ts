import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import type { DraftId } from "./composerDraftStore";
import {
  closeSplitPane,
  focusSplitPane,
  openSplitPane,
  resolveSplitPanes,
  syncSplitLayoutToRoute,
  type SplitLayout,
} from "./splitView.logic";
import { decodePersistedSplitLayout } from "./splitViewStore";
import type { ThreadRouteTarget } from "./threadRoutes";

const thread = (id: string): ThreadRouteTarget => ({
  kind: "server",
  threadRef: scopeThreadRef("env" as EnvironmentId, id as ThreadId),
});
const draft = (id: string): ThreadRouteTarget => ({ kind: "draft", draftId: id as DraftId });

const A = thread("a");
const B = thread("b");
const C = thread("c");

const splitAB: SplitLayout = {
  orientation: "row",
  panes: [
    { id: "left", target: A },
    { id: "right", target: B },
  ],
  focusedPaneId: "left",
};

const shown = (panes: ReturnType<typeof resolveSplitPanes>) =>
  panes.map((pane) => [pane.id, pane.target, pane.focused]);

describe("resolveSplitPanes", () => {
  it("focuses the pane already showing the route, wherever focus last was", () => {
    expect(shown(resolveSplitPanes(splitAB, "main", A))).toEqual([
      ["left", A, true],
      ["right", B, false],
    ]);
    expect(shown(resolveSplitPanes(splitAB, "main", B))).toEqual([
      ["left", A, false],
      ["right", B, true],
    ]);
  });

  it("puts a route no pane shows into the last focused pane", () => {
    expect(shown(resolveSplitPanes({ ...splitAB, focusedPaneId: "right" }, "main", C))).toEqual([
      ["left", A, false],
      ["right", C, true],
    ]);
  });

  it("shows the route alone under the solo pane id when unsplit", () => {
    expect(shown(resolveSplitPanes(null, "kept", C))).toEqual([["kept", C, true]]);
  });
});

describe("syncSplitLayoutToRoute", () => {
  it("keeps the layout when the route already sits in the focused pane", () => {
    expect(syncSplitLayoutToRoute(splitAB, A)).toBe(splitAB);
  });

  it("records a sidebar route in the focused pane, then follows a route into the other", () => {
    const afterSidebar = syncSplitLayoutToRoute(splitAB, C);
    expect(afterSidebar.panes.map((pane) => pane.target)).toEqual([C, B]);
    // Opening the other pane's thread from anywhere moves focus there and keeps C on the left.
    const afterOther = syncSplitLayoutToRoute(afterSidebar, B);
    expect(afterOther.focusedPaneId).toBe("right");
    expect(afterOther.panes.map((pane) => pane.target)).toEqual([C, B]);
  });

  it("swaps a promoted draft for its thread in the pane that held the draft", () => {
    const withDraft: SplitLayout = {
      ...splitAB,
      panes: [splitAB.panes[0], { id: "right", target: draft("d") }],
      focusedPaneId: "right",
    };
    expect(syncSplitLayoutToRoute(withDraft, C).panes[1]).toEqual({ id: "right", target: C });
  });
});

describe("openSplitPane", () => {
  it("splits the solo pane and focuses the new one beside it", () => {
    expect(
      openSplitPane({
        layout: null,
        soloPaneId: "main",
        route: A,
        target: B,
        orientation: "column",
        newPaneId: "new",
      }),
    ).toEqual({
      orientation: "column",
      panes: [
        { id: "main", target: A },
        { id: "new", target: B },
      ],
      focusedPaneId: "new",
    });
  });

  it("replaces the other pane's thread when already split, keeping both pane ids", () => {
    expect(
      openSplitPane({
        layout: splitAB,
        soloPaneId: "main",
        route: B,
        target: C,
        orientation: "row",
        newPaneId: "new",
      }),
    ).toEqual({
      orientation: "row",
      panes: [
        { id: "right", target: B },
        { id: "left", target: C },
      ],
      focusedPaneId: "left",
    });
  });

  it("refuses to split a thread beside itself", () => {
    expect(
      openSplitPane({
        layout: null,
        soloPaneId: "main",
        route: A,
        target: thread("a"),
        orientation: "row",
        newPaneId: "new",
      }),
    ).toBeNull();
  });
});

describe("closeSplitPane", () => {
  it("navigates to the remaining pane only when the focused pane closes", () => {
    expect(closeSplitPane(splitAB, A, "left")).toEqual({ soloPaneId: "right", navigateTo: B });
    expect(closeSplitPane(splitAB, A, "right")).toEqual({ soloPaneId: "left", navigateTo: null });
  });
});

describe("focusSplitPane", () => {
  it("records the route before moving focus, and ignores the focused pane", () => {
    const focused = focusSplitPane({ ...splitAB, focusedPaneId: "left" }, C, "right");
    expect(focused?.navigateTo).toBe(B);
    expect(focused?.layout.panes.map((pane) => pane.target)).toEqual([C, B]);
    expect(focused?.layout.focusedPaneId).toBe("right");
    expect(focusSplitPane(splitAB, A, "left")).toBeNull();
  });
});

describe("decodePersistedSplitLayout", () => {
  it("restores a valid layout and drops panes waiting for a thread or showing the same one", () => {
    const stored = JSON.parse(JSON.stringify(splitAB));
    expect(decodePersistedSplitLayout(stored)).toEqual(splitAB);
    expect(
      decodePersistedSplitLayout({
        ...stored,
        panes: [stored.panes[0], { id: "right", target: null }],
      }),
    ).toBeNull();
    expect(
      decodePersistedSplitLayout({
        ...stored,
        panes: [stored.panes[0], { id: "right", target: stored.panes[0].target }],
      }),
    ).toBeNull();
  });
});
