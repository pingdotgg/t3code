import { describe, expect, it } from "vite-plus/test";

import {
  addView,
  pinnedViews,
  removeView,
  staleAdoViews,
  togglePin,
  uniqueSidebarViewsState,
  type SidebarView,
  type SidebarViewsState,
} from "./sidebarViews";

const threadsView: SidebarView = { id: "v1", name: "Blocked", kind: "threads", filter: "blocked" };
const adoView: SidebarView = {
  id: "v2",
  name: "Mine",
  kind: "ado",
  filter: "all",
  adoViewId: "ado-1",
};
const empty: SidebarViewsState = { views: [], pinnedIds: [] };

describe("sidebarViews", () => {
  it("addView appends a view", () => {
    expect(addView(empty, threadsView).views).toEqual([threadsView]);
  });

  it("addView with a duplicate id is rejected and returns the same state", () => {
    const state = addView(empty, threadsView);
    expect(addView(state, { ...threadsView, name: "Other" })).toBe(state);
  });

  it("ids stay unique after repeated adds", () => {
    let state = addView(empty, threadsView);
    state = addView(state, adoView);
    state = addView(state, threadsView);
    expect(new Set(state.views.map((view) => view.id)).size).toBe(state.views.length);
  });

  it("removeView drops a pinned id", () => {
    const state = togglePin(addView(empty, threadsView), "v1");
    const next = removeView(state, "v1");
    expect(next.views).toEqual([]);
    expect(next.pinnedIds).toEqual([]);
  });

  it("togglePin twice restores the original", () => {
    const state = addView(addView(empty, threadsView), adoView);
    expect(togglePin(togglePin(state, "v1"), "v1")).toEqual(state);
  });

  it("togglePin ignores ids with no matching view", () => {
    expect(togglePin(empty, "ghost")).toBe(empty);
  });

  it("pinnedViews skips ids with no matching view", () => {
    const state: SidebarViewsState = { views: [threadsView], pinnedIds: ["gone", "v1"] };
    expect(pinnedViews(state)).toEqual([threadsView]);
  });

  it("pinnedViews follows pin order", () => {
    const state: SidebarViewsState = { views: [threadsView, adoView], pinnedIds: ["v2", "v1"] };
    expect(pinnedViews(state).map((view) => view.id)).toEqual(["v2", "v1"]);
  });

  it("ADO view with a deleted adoViewId is reported as stale", () => {
    const state: SidebarViewsState = { views: [threadsView, adoView], pinnedIds: [] };
    expect(staleAdoViews(state, ["ado-1"])).toEqual([]);
    expect(staleAdoViews(state, ["other"])).toEqual([adoView]);
  });

  it("reducers do not mutate their input", () => {
    const state = Object.freeze({
      views: Object.freeze([threadsView]),
      pinnedIds: Object.freeze(["v1"]),
    }) as SidebarViewsState;
    const snapshot = structuredClone(state);
    addView(state, adoView);
    removeView(state, "v1");
    togglePin(state, "v1");
    pinnedViews(state);
    expect(state).toEqual(snapshot);
  });
});

describe("uniqueSidebarViewsState", () => {
  const blockedView: SidebarView = {
    id: "v1",
    name: "Blocked",
    kind: "threads",
    filter: "blocked",
  };

  it("drops repeated views and pins, and pins whose view is gone", () => {
    const state = uniqueSidebarViewsState(
      [blockedView, { ...blockedView, name: "Copy" }],
      ["v1", "v1", "missing"],
    );
    expect(state).toEqual({ views: [blockedView], pinnedIds: ["v1"] });
  });

  it("reads a saved project as a one-project set, keeping projectId for older builds", () => {
    const scoped: SidebarView = { ...blockedView, projectId: "p1" };
    expect(uniqueSidebarViewsState([scoped], []).views).toEqual([
      { ...scoped, projectIds: ["p1"] },
    ]);
  });

  it("leaves a project set alone, even when an older build left a different projectId", () => {
    const view: SidebarView = { ...blockedView, projectId: "p1", projectIds: ["p2", "p3"] };
    expect(uniqueSidebarViewsState([view], []).views).toEqual([view]);
  });
});
