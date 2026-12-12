import { expect, it } from "@effect/vitest";

import { previewKindOf } from "./FilePreview.ts";

it("routes Office documents, archives and databases to apps/web's worker previews", () => {
  expect(
    ["a.docx", "b.XLSX", "c.pptx", "d.odt", "e.rtf", "f.epub", "g.zip", "h.tgz", "i.db"].map(
      previewKindOf,
    ),
  ).toEqual(["docx", "xlsx", "pptx", "odt", "rtf", "epub", "archive", "archive", "sqlite"]);
  expect(["n.ipynb", "r.pdf", "s.ts"].map(previewKindOf)).toEqual(["text", "pdf", "text"]);
});
