import { expect, it } from "@effect/vitest";

import { workspaceHostPath } from "./fileActions.ts";
import { previewKindOf } from "./FilePreview.ts";

it("routes Office documents, archives and databases to apps/web's worker previews", () => {
  expect(
    ["a.docx", "b.XLSX", "c.pptx", "d.odt", "e.rtf", "f.epub", "g.zip", "h.tgz", "i.db"].map(
      previewKindOf,
    ),
  ).toEqual(["docx", "xlsx", "pptx", "odt", "rtf", "epub", "archive", "archive", "sqlite"]);
  expect(["n.ipynb", "r.pdf", "s.ts"].map(previewKindOf)).toEqual(["text", "pdf", "text"]);
});

it("joins a slash-spelled Windows workspace with one kind of separator, as apps/web (#56043)", () => {
  expect(workspaceHostPath("C:/", "src/index.ts")).toBe("C:\\src\\index.ts");
  expect(workspaceHostPath("C:/work/app", "src/index.ts")).toBe("C:\\work\\app\\src\\index.ts");
  expect(workspaceHostPath("/home/a\\b", "c.ts")).toBe("/home/a\\b/c.ts");
});
