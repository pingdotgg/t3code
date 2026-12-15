import { scopeThreadRef } from "@t3tools/client-runtime/environment";
import { type EnvironmentId, ThreadId } from "@t3tools/contracts";
import { beforeEach, describe, expect, it } from "vite-plus/test";

import type { ThreadRouteTarget } from "../threadRoutes";
import {
  EMPTY_LAYOUT,
  findPane,
  findPaneByTarget,
  MAX_PANES,
  paneCount,
  type SplitLayout,
} from "./splitLayout";
import { useSplitViewStore } from "./splitViewStore";

const env = "env-1" as EnvironmentId;
const thread = (id: string): ThreadRouteTarget => ({
  kind: "server",
  threadRef: scopeThreadRef(env, ThreadId.make(id)),
});

const store = () => useSplitViewStore.getState();
const layout = () => useSplitViewStore.getState().layout;
const activeTarget = () => findPane(layout(), layout().activePaneId!)?.pane.target;

const openTwo = () => {
  const id = store().openAt({ single: thread("a"), side: "right" }, thread("b"));
  return id!;
};

beforeEach(() => {
  useSplitViewStore.setState({ layout: EMPTY_LAYOUT });
});

describe("splitViewStore", () => {
  it("openAt single+right creates a 2-pane split with the new pane active", () => {
    const id = openTwo();
    expect(paneCount(layout())).toBe(2);
    expect(layout().activePaneId).toBe(id);
    expect(activeTarget()).toEqual(thread("b"));
    expect(layout().columns[0]!.panes[0]!.target).toEqual(thread("a"));
  });

  it("openAt with an already open target activates that pane and adds nothing", () => {
    openTwo();
    const aId = findPaneByTarget(layout(), thread("a"))!.id;
    const id = store().openAt("append", thread("a"));
    expect(id).toBe(aId);
    expect(layout().activePaneId).toBe(aId);
    expect(paneCount(layout())).toBe(2);
  });

  it("openAt returns null when full", () => {
    openTwo();
    for (let i = 0; paneCount(layout()) < MAX_PANES; i++) {
      const last = layout().columns.at(-1)!.panes.at(-1)!.id;
      const side = layout().columns.length < 5 ? "right" : "bottom";
      const at = side === "right" ? ("append" as const) : ({ paneId: last, side } as const);
      if (store().openAt(at, thread(`t${i}`)) === null) {
        const col = layout().columns.find((c) => c.panes.length < 5)!;
        store().openAt({ paneId: col.panes.at(-1)!.id, side: "bottom" }, thread(`t${i}`));
      }
    }
    expect(paneCount(layout())).toBe(MAX_PANES);
    expect(store().openAt("append", thread("extra"))).toBeNull();
    expect(paneCount(layout())).toBe(MAX_PANES);
  });

  it("closing the active pane activates a neighbour", () => {
    const b = openTwo();
    store().openAt("append", thread("c"));
    const c = layout().activePaneId!;
    store().close(c);
    expect(paneCount(layout())).toBe(2);
    expect(layout().activePaneId).toBe(b);
  });

  it("closing to one pane resets to EMPTY_LAYOUT", () => {
    const b = openTwo();
    store().close(b);
    expect(layout()).toEqual(EMPTY_LAYOUT);
  });

  it("syncActiveTarget writes into the active pane", () => {
    openTwo();
    store().syncActiveTarget(thread("z"));
    expect(activeTarget()).toEqual(thread("z"));
    expect(paneCount(layout())).toBe(2);
  });

  it("syncActiveTarget to a target open elsewhere activates it", () => {
    openTwo();
    const aId = findPaneByTarget(layout(), thread("a"))!.id;
    store().syncActiveTarget(thread("a"));
    expect(layout().activePaneId).toBe(aId);
    expect(findPaneByTarget(layout(), thread("b"))).not.toBeNull();
  });

  it("syncActiveTarget is a no-op while the active pane is empty", () => {
    store().openAt({ single: thread("a"), side: "right" }, null);
    const before = layout();
    store().syncActiveTarget(thread("z"));
    expect(layout()).toBe(before);
  });

  it("does not persist an empty pane waiting for its draft", async () => {
    openTwo();
    store().openAt("append", null);
    const { storage, name } = useSplitViewStore.persist.getOptions();
    const saved = (await storage!.getItem(name!)) as { state: { layout: SplitLayout } } | null;
    expect(paneCount(saved!.state.layout)).toBe(2);
    expect(findPaneByTarget(saved!.state.layout, thread("b"))).not.toBeNull();
  });

  it("persists layout under t3code:split-view:v1", async () => {
    openTwo();
    const { storage, name } = useSplitViewStore.persist.getOptions();
    expect(name).toBe("t3code:split-view:v1");
    const saved = (await storage!.getItem(name!)) as { state: { layout: unknown } } | null;
    expect(saved?.state.layout).toEqual(layout());
  });
});
