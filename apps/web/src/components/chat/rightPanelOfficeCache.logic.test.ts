import { describe, expect, it } from "vite-plus/test";

import type { RightPanelSurface } from "../../rightPanelStore";
import {
  MAX_CACHED_OFFICE_SURFACES,
  isOfficeFileSurface,
  reconcileOfficeSurfaceCache,
  type OfficeSurfaceCacheState,
} from "./rightPanelOfficeCache.logic";

function fileSurface(relativePath: string): RightPanelSurface {
  return {
    id: `file:${relativePath}`,
    kind: "file",
    relativePath,
    revealLine: null,
    revealRequestId: 0,
  };
}

describe("isOfficeFileSurface", () => {
  it("matches workspace and attachment Office files and excludes folders and non-Office files", () => {
    expect(isOfficeFileSurface(fileSurface("docs/report.docx"))).toBe(true);
    expect(isOfficeFileSurface(fileSurface("sheets/budget.xlsx"))).toBe(true);
    expect(isOfficeFileSurface(fileSurface("decks/roadmap.pptx"))).toBe(true);
    expect(isOfficeFileSurface(fileSurface("legacy/notes.odt"))).toBe(true);
    expect(isOfficeFileSurface(fileSurface("legacy/sheet.ods"))).toBe(true);
    expect(isOfficeFileSurface(fileSurface("legacy/slides.odp"))).toBe(true);
    expect(isOfficeFileSurface(fileSurface("docs/spec.rtf"))).toBe(true);
    expect(isOfficeFileSurface(fileSurface("books/manual.epub"))).toBe(true);
    expect(isOfficeFileSurface(fileSurface("notebooks/analysis.ipynb"))).toBe(true);
    expect(
      isOfficeFileSurface({
        id: "attachment:att-1",
        kind: "file",
        relativePath: "uploaded",
        revealLine: null,
        revealRequestId: 0,
        attachment: {
          type: "file",
          id: "att-1",
          name: "uploaded",
          mimeType: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
          sizeBytes: 128,
        },
      }),
    ).toBe(true);

    expect(isOfficeFileSurface(fileSurface("notes.md"))).toBe(false);
    expect(isOfficeFileSurface(fileSurface("paper.pdf"))).toBe(false);
    expect(isOfficeFileSurface(fileSurface("folder.docx/"))).toBe(false);
    expect(isOfficeFileSurface({ id: "diff", kind: "diff" })).toBe(false);
    expect(isOfficeFileSurface({ id: "files", kind: "files" })).toBe(false);
  });
});

describe("reconcileOfficeSurfaceCache", () => {
  const initial = (scopeKey = "thread-1:env-1:/repo"): OfficeSurfaceCacheState => ({
    scopeKey,
    seq: 0,
    entries: [],
  });

  it("keeps open Office tabs cached across non-Office switches and preserves insertion order on reactivation", () => {
    const open = new Set(["file:a.docx", "file:b.docx"]);
    let state = reconcileOfficeSurfaceCache(initial(), "s1", open, "file:a.docx");
    state = reconcileOfficeSurfaceCache(state, "s1", open, "file:b.docx");
    // Switch to a non-Office tab (Diff / Terminal / notes.md)
    const afterNonOffice = reconcileOfficeSurfaceCache(state, "s1", open, null);
    expect(afterNonOffice).toBe(state);
    expect(afterNonOffice.entries.map((entry) => entry.id)).toEqual(["file:a.docx", "file:b.docx"]);

    // Reactivate a.docx: LRU updates without reordering DOM insertion order.
    const reactivated = reconcileOfficeSurfaceCache(afterNonOffice, "s1", open, "file:a.docx");
    expect(reactivated.entries.map((entry) => entry.id)).toEqual(["file:a.docx", "file:b.docx"]);
    expect(reactivated.entries[0]!.lastUsed).toBeGreaterThan(reactivated.entries[1]!.lastUsed);

    // Repeating the same state returns the exact same reference so render-phase reconciliation settles.
    expect(reconcileOfficeSurfaceCache(reactivated, "s1", open, "file:a.docx")).toBe(reactivated);
  });

  it("evicts the least-recently-used tab when exceeding capacity", () => {
    const open = new Set(["file:a.docx", "file:b.docx", "file:c.xlsx", "file:d.pptx"]);
    let state = reconcileOfficeSurfaceCache(initial(), "s1", open, "file:a.docx");
    state = reconcileOfficeSurfaceCache(state, "s1", open, "file:b.docx");
    state = reconcileOfficeSurfaceCache(state, "s1", open, "file:c.xlsx");
    expect(state.entries).toHaveLength(MAX_CACHED_OFFICE_SURFACES);

    // Touch a.docx so b.docx becomes the least recently used.
    state = reconcileOfficeSurfaceCache(state, "s1", open, "file:a.docx");
    state = reconcileOfficeSurfaceCache(state, "s1", open, "file:d.pptx");

    expect(state.entries.map((entry) => entry.id)).toEqual([
      "file:a.docx",
      "file:c.xlsx",
      "file:d.pptx",
    ]);
  });

  it("immediately evicts closed tabs and clears on thread or workspace scope change", () => {
    const open = new Set(["file:a.docx", "file:b.docx"]);
    let state = reconcileOfficeSurfaceCache(initial(), "s1", open, "file:a.docx");
    state = reconcileOfficeSurfaceCache(state, "s1", open, "file:b.docx");

    // Closing a.docx while b.docx is active drops a.docx immediately.
    const afterClose = reconcileOfficeSurfaceCache(
      state,
      "s1",
      new Set(["file:b.docx"]),
      "file:b.docx",
    );
    expect(afterClose.entries.map((entry) => entry.id)).toEqual(["file:b.docx"]);

    // Switching thread/workspace clears previous scope immediately.
    const afterScopeChange = reconcileOfficeSurfaceCache(
      afterClose,
      "s2",
      new Set(["file:other.docx"]),
      null,
    );
    expect(afterScopeChange.scopeKey).toBe("s2");
    expect(afterScopeChange.entries).toEqual([]);
  });
});
