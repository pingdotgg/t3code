import { describe, expect, it } from "vite-plus/test";

import { attachmentViewer } from "./attachmentViewer.ts";

describe("attachmentViewer", () => {
  it.each([
    // Formats only the web client draws open as source when they are text.
    ["diagram.mmd", "application/octet-stream", "text"],
    ["diagram.mmd", "text/vnd.mermaid", "text"],
    ["notebook.ipynb", "application/x-ipynb+json", "text"],
    ["notes.rtf", "text/rtf", "text"],
    // The rest go to the system viewer.
    ["notes.rtf", "application/rtf", "system"],
    ["report.docx", "application/octet-stream", "system"],
    ["Inter.woff2", "font/woff2", "system"],
    ["data.sqlite", "application/octet-stream", "system"],
    // Unknown types are read as text first; the screen hands them over when that fails.
    ["source.TGZ", "application/x-compressed", "text"],
    ["blob.bin", "application/octet-stream", "text"],
    ["service.custom", "application/octet-stream", "text"],
    // Formats this app draws keep their viewer.
    ["README.md", "text/markdown", "markdown"],
    ["logo.svg", "image/svg+xml", "svg"],
    ["bundle.zip", "application/zip", "zip"],
    ["book.epub", "application/epub+zip", "epub"],
    ["page.html", "text/html", "html"],
    ["scan.pdf", "application/pdf", "pdf"],
  ] as const)("%s (%s) opens as %s", (name, mimeType, viewer) => {
    expect(attachmentViewer({ name, mimeType })).toBe(viewer);
  });
});
