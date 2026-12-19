import { describe, expect, it } from "vite-plus/test";

import { isOfficeFileSurface, reconcileOfficeSurfaceCache } from "./rightPanelOfficeCache.logic";

describe("isOfficeFileSurface", () => {
  it("matches workspace Office files, not folders named like one or attachments", () => {
    const file = (relativePath: string) =>
      ({
        id: `file:${relativePath}`,
        kind: "file",
        relativePath,
        revealLine: null,
        revealRequestId: 0,
      }) as const;
    expect(isOfficeFileSurface(file("docs/report.docx"))).toBe(true);
    expect(isOfficeFileSurface(file("folder.docx/"))).toBe(false);
    expect(isOfficeFileSurface({ ...file("folder.docx"), folderTrail: "folder.docx/c.docx" })).toBe(
      false,
    );
    expect(isOfficeFileSurface(file("docs/book.epub"))).toBe(false);
    expect(isOfficeFileSurface(file("notes.md"))).toBe(false);
    expect(
      isOfficeFileSurface({
        ...file("uploaded"),
        attachment: {
          type: "file",
          id: "att-1",
          name: "uploaded",
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          sizeBytes: 128,
        },
      }),
    ).toBe(false);
  });
});

describe("reconcileOfficeSurfaceCache", () => {
  it("evicts the least recently used tab without reordering the rest, and settles on repeat", () => {
    const open = new Set(["a", "b", "c", "d"]);
    let state = reconcileOfficeSurfaceCache({ scopeKey: "s", seq: 0, entries: [] }, "s", open, "a");
    state = reconcileOfficeSurfaceCache(state, "s", open, "b");
    state = reconcileOfficeSurfaceCache(state, "s", open, "c");
    state = reconcileOfficeSurfaceCache(state, "s", open, null);
    state = reconcileOfficeSurfaceCache(state, "s", open, "a");
    state = reconcileOfficeSurfaceCache(state, "s", open, "d");

    expect(state.entries.map((entry) => entry.id)).toEqual(["a", "c", "d"]);
    // Render-phase reconciliation relies on an unchanged input returning the same state.
    expect(reconcileOfficeSurfaceCache(state, "s", open, "d")).toBe(state);
  });
});
