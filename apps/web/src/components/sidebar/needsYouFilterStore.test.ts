import { afterEach, describe, expect, it } from "vite-plus/test";

import {
  applyListLens,
  applyNeedsYouFilter,
  clearNeedsYouFilter,
  NO_LIST_FILTER,
  updateListLens,
  useNeedsYouFilterStore,
} from "./needsYouFilterStore";

describe("needs-you filter store", () => {
  afterEach(clearNeedsYouFilter);

  it("starts with no filter, in the default order", () => {
    expect(useNeedsYouFilterStore.getState()).toEqual({
      statuses: [],
      projectIds: [],
      order: "manual",
      viewId: null,
    });
  });

  it("records the applied filter's statuses and the view that applied it", () => {
    applyNeedsYouFilter("waiting");
    expect(useNeedsYouFilterStore.getState()).toMatchObject({
      statuses: ["needs-input"],
      projectIds: [],
      viewId: null,
    });
    applyNeedsYouFilter("blocked", "view-1");
    expect(useNeedsYouFilterStore.getState()).toMatchObject({
      statuses: ["blocked"],
      viewId: "view-1",
    });
  });

  it("keeps the list's order when a rail filter applies", () => {
    updateListLens({ order: "created" });
    applyNeedsYouFilter("done");
    expect(useNeedsYouFilterStore.getState().order).toBe("created");
  });

  it("applies a view's whole lens, and a change makes it a bare lens", () => {
    applyListLens({ statuses: ["idle"], projectIds: ["p1"], order: "activity" }, "view-1");
    expect(useNeedsYouFilterStore.getState()).toEqual({
      statuses: ["idle"],
      projectIds: ["p1"],
      order: "activity",
      viewId: "view-1",
    });
    updateListLens({ order: "manual" });
    expect(useNeedsYouFilterStore.getState()).toEqual({
      statuses: ["idle"],
      projectIds: ["p1"],
      order: "manual",
      viewId: null,
    });
  });

  it("clears statuses, projects, order and view together", () => {
    applyListLens({ statuses: ["done"], projectIds: ["p1"], order: "created" }, "view-1");
    clearNeedsYouFilter();
    expect(useNeedsYouFilterStore.getState()).toEqual(NO_LIST_FILTER);
  });
});
