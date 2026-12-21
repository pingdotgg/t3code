import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import { attachmentViewer } from "./attachmentViewer.ts";
import { svgPreviewDocument } from "./svgPreviewDocument.ts";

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

describe("svgPreviewDocument", () => {
  it("isolates SVG markup behind a strict CSP data image URL", () => {
    const html = svgPreviewDocument(
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.test/beacon.png"/></svg>',
      "#111827",
    );
    expect(html).toContain(
      "<meta http-equiv=\"Content-Security-Policy\" content=\"default-src 'none'; img-src data:; style-src 'unsafe-inline';\">",
    );
    expect(html).toContain('<img src="data:image/svg+xml;base64,');
    expect(html).not.toContain("<svg");
    expect(html).not.toContain("https://example.test/beacon.png");
  });

  it("round-trips UTF-8 emoji and Illustrator DOCTYPE entities verbatim", () => {
    const svg =
      '<!DOCTYPE svg [ <!ENTITY ns_extend "http://ns.adobe.com/Extensibility/1.0/"> ]><svg xmlns="http://www.w3.org/2000/svg" xmlns:x="&ns_extend;" viewBox="0 0 120 40"><text>🚀</text></svg>';
    const html = svgPreviewDocument(svg, "transparent");
    const match = html.match(/src="data:image\/svg\+xml;base64,([^"]+)"/);
    expect(match).not.toBeNull();
    expect(Result.getOrThrow(Base64.decodeString(match![1]!))).toBe(svg);
  });

  it.each([
    ["#111827", "#111827"],
    ["rgb(17, 24, 39)", "rgb(17, 24, 39)"],
    ["#fff}</style><script>", "transparent"],
    ["red;background:url(https://example.test)", "transparent"],
  ])("sanitizes background color %j to %j", (input, expected) => {
    expect(svgPreviewDocument("<svg/>", input)).toContain(`background:${expected};`);
  });
});
