import * as Base64 from "effect/encoding/Base64";
import * as Result from "effect/Result";
import { describe, expect, it } from "vite-plus/test";

import { svgPreviewDocument } from "./svgPreviewDocument.ts";

describe("svgPreviewDocument", () => {
  it("keeps SVG markup out of the page and blocks remote loads", () => {
    const html = svgPreviewDocument(
      '<svg xmlns="http://www.w3.org/2000/svg"><image href="https://example.test/beacon.png"/></svg>',
      "#111827",
    );
    expect(html).toContain("default-src 'none'; img-src data:;");
    expect(html).not.toContain("<svg");
    expect(html).not.toContain("https://example.test/beacon.png");
  });

  it("round-trips UTF-8 and Illustrator DOCTYPE entities", () => {
    const svg =
      '<!DOCTYPE svg [ <!ENTITY ns_extend "http://ns.adobe.com/Extensibility/1.0/"> ]><svg xmlns="http://www.w3.org/2000/svg" xmlns:x="&ns_extend;" viewBox="0 0 120 40"><text>🚀</text></svg>';
    const encoded = svgPreviewDocument(svg, "transparent").match(
      /src="data:image\/svg\+xml;base64,([^"]+)"/,
    )?.[1];
    expect(Result.getOrThrow(Base64.decodeString(encoded ?? ""))).toBe(svg);
  });
});
