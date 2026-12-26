import { describe, expect, it } from "vite-plus/test";

import type { RightPanelSurface } from "../../rightPanelStore";
import { keptDocumentSurfaceIds, keptHtmlRenderSurfaceIds } from "./rightPanelKeptDocuments.logic";

const workspaceFile = (relativePath: string): RightPanelSurface => ({
  id: `file:${relativePath}`,
  kind: "file",
  relativePath,
  revealLine: null,
  revealRequestId: 0,
});
const attachment = (id: string, name: string, mimeType: string): RightPanelSurface => ({
  id: `attachment:${id}`,
  kind: "file",
  relativePath: name,
  revealLine: null,
  revealRequestId: 0,
  attachment: { type: "file", id, name, mimeType, sizeBytes: 1 },
});
const diff: RightPanelSurface = { id: "diff", kind: "diff" };

describe("keptDocumentSurfaceIds", () => {
  const report = workspaceFile("docs/report.docx");
  const sheet = workspaceFile("docs/budget.xlsx");
  const deck = workspaceFile("docs/deck.pptx");
  const source = workspaceFile("src/index.ts");
  // An upload can lose its extension; the MIME type still names it a Word document.
  const upload = attachment(
    "a1",
    "upload",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
  );
  const video = attachment("a2", "clip.mp4", "video/mp4");
  const surfaces = [report, sheet, deck, source, upload, video, diff];

  it("keeps workspace and attachment documents while another tab is selected", () => {
    let kept = keptDocumentSurfaceIds([], surfaces, report.id);
    kept = keptDocumentSurfaceIds(kept, surfaces, upload.id);
    for (const other of [diff, source, video]) {
      kept = keptDocumentSurfaceIds(kept, surfaces, other.id);
      expect(kept).toEqual([upload.id, report.id]);
    }
  });

  it("drops the least recently selected document past the limit, and a closed one at once", () => {
    let kept: ReadonlyArray<string> = [];
    for (const surface of [report, sheet, deck, upload]) {
      kept = keptDocumentSurfaceIds(kept, surfaces, surface.id);
    }
    expect(kept).toEqual([upload.id, deck.id, sheet.id]);
    expect(
      keptDocumentSurfaceIds(
        kept,
        surfaces.filter((surface) => surface !== deck),
        video.id,
      ),
    ).toEqual([upload.id, sheet.id]);
  });

  it("returns the same list when nothing changed, so the panel does not render again", () => {
    const kept = keptDocumentSurfaceIds([], surfaces, report.id);
    expect(keptDocumentSurfaceIds(kept, surfaces, diff.id)).toBe(kept);
  });
});

describe("keptHtmlRenderSurfaceIds", () => {
  const htmlSurface = (index: number): RightPanelSurface => ({
    id: `html-render:att-${index}`,
    kind: "html-render",
    htmlRender: { attachmentId: `att-${index}`, title: `Card ${index}`, height: 300 },
  });
  const cards = [1, 2, 3, 4, 5, 6, 7].map(htmlSurface);
  const surfaces: RightPanelSurface[] = [...cards, diff];

  it("keeps up to 6 recently selected html-render tabs across tab switches and drops closed ones", () => {
    let kept: ReadonlyArray<string> = [];
    for (const card of cards) {
      kept = keptHtmlRenderSurfaceIds(kept, surfaces, card.id);
    }
    expect(kept).toEqual([
      "html-render:att-7",
      "html-render:att-6",
      "html-render:att-5",
      "html-render:att-4",
      "html-render:att-3",
      "html-render:att-2",
    ]);

    const afterDiff = keptHtmlRenderSurfaceIds(kept, surfaces, diff.id);
    expect(afterDiff).toBe(kept);

    const afterClose = keptHtmlRenderSurfaceIds(
      kept,
      surfaces.filter((surface) => surface.id !== "html-render:att-5"),
      diff.id,
    );
    expect(afterClose).toEqual([
      "html-render:att-7",
      "html-render:att-6",
      "html-render:att-4",
      "html-render:att-3",
      "html-render:att-2",
    ]);
  });
});
