import { expect, it } from "vite-plus/test";
import { filePreviewKind } from "@t3tools/shared/filePreview";

import { attachmentDocumentKind } from "./attachmentDocumentPresentation";

it.each([
  [
    "report.docx",
    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    "unsupported",
  ],
  ["chart.mmd", "text/vnd.mermaid", "text"],
  ["chart.mermaid", "text/plain", "text"],
  ["font.ttf", "font/ttf", "unsupported"],
] as const)("preserves mobile's existing path for %s (%s)", (name, mimeType, expected) => {
  expect(filePreviewKind({ name, mimeType }, { richDocuments: false })).toBe(expected);
});

it.each([
  ["bracket.3mf", "application/zip", "model"],
  ["bracket.stl", "text/plain", "model"],
  ["scene.glb", "application/octet-stream", "model"],
  ["bundle.zip", "application/zip", "archive"],
  ["notes.txt", "text/plain", "text"],
] as const)("opens %s (%s) as %s", (name, mimeType, expected) => {
  expect(attachmentDocumentKind({ name, mimeType }, { remote: true })).toBe(expected);
});

it("opens an EPUB in its reader only from the server", () => {
  const book = { name: "guide.epub", mimeType: "application/epub+zip" };
  expect(attachmentDocumentKind(book, { remote: true })).toBe("epub");
  expect(attachmentDocumentKind(book, { remote: false })).not.toBe("epub");
});
