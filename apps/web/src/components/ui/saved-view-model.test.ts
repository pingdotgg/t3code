import { describe, expect, it } from "vite-plus/test";

import {
  applySavedView,
  createSavedView,
  isViewDirty,
  parseViews,
  removeView,
  renameView,
  serializeViews,
  upsertView,
  validateViewName,
} from "./saved-view-model";

const base = createSavedView("v1", "  Open fruit ", {
  filters: { status: ["open", "blocked"], owner: "ann", empty: [] },
  sort: { columnId: "name", direction: "asc" },
  columns: ["name", "status"],
});

describe("saved view model", () => {
  it("creates a normalized view and applies it back", () => {
    expect(base.name).toBe("Open fruit");
    expect(base.filters).toEqual({ owner: "ann", status: ["blocked", "open"] });
    expect(applySavedView(base).sort).toEqual({ columnId: "name", direction: "asc" });
  });

  it("detects dirty state, ignoring parts the view does not store", () => {
    const same = {
      filters: { owner: "ann", status: ["open", "blocked"] },
      sort: base.sort,
      columns: ["name", "status"],
      density: "compact" as const,
    };
    expect(isViewDirty(same, base)).toBe(false);
    expect(isViewDirty({ ...same, filters: { owner: "bob" } }, base)).toBe(true);
    expect(isViewDirty({ ...same, sort: undefined }, base)).toBe(true);
    expect(isViewDirty({ ...same, columns: ["name"] }, base)).toBe(true);
  });

  it("renames, upserts and removes without mutating", () => {
    const views = [base];
    expect(renameView(views, "v1", " Renamed ")[0]?.name).toBe("Renamed");
    expect(upsertView(views, { ...base, name: "Same id" })).toHaveLength(1);
    expect(upsertView(views, createSavedView("v2", "Other", { filters: {} }))).toHaveLength(2);
    expect(removeView(views, "v1")).toEqual([]);
    expect(views[0]?.name).toBe("Open fruit");
  });

  it("validates names", () => {
    expect(validateViewName("  ", [])).toBe("empty");
    expect(validateViewName("x".repeat(200), [])).toBe("too-long");
    expect(validateViewName("OPEN FRUIT", [base])).toBe("duplicate");
    expect(validateViewName("OPEN FRUIT", [base], "v1")).toBeNull();
  });

  it("round-trips and ignores invalid entries", () => {
    expect(parseViews(serializeViews([base]))).toEqual([base]);
    const raw = JSON.stringify([
      base,
      { id: "bad", name: "", filters: {} },
      { id: "v3", name: "Bad sort", filters: {}, sort: { columnId: "a", direction: "up" } },
      { id: "v1", name: "Repeated id", filters: {} },
      "nope",
    ]);
    expect(parseViews(raw)).toEqual([base]);
    expect(parseViews("{not json")).toEqual([]);
    expect(parseViews(null)).toEqual([]);
  });
});
