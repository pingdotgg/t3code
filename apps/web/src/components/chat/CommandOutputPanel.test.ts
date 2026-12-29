import { TERMINAL_PALETTES, terminalOutputSpans } from "@t3tools/shared/terminalOutput";
import { describe, expect, it } from "vite-plus/test";

import { terminalSpansToHtml } from "./CommandOutputPanel";

describe("terminalSpansToHtml", () => {
  it("escapes HTML text and serializes ANSI span styles", () => {
    const spans = terminalOutputSpans(
      "\u001b[1;2;3;4;9;32m<script>&ok</script>\u001b[0m plain <tag>",
      TERMINAL_PALETTES.dark,
    );
    const html = terminalSpansToHtml(spans);
    expect(html).toContain("&lt;script&gt;&amp;ok&lt;/script&gt;");
    expect(html).not.toContain("<script>");
    expect(html).toContain("font-weight:600;");
    expect(html).toContain("opacity:0.65;");
    expect(html).toContain("font-style:italic;");
    expect(html).toContain("text-decoration-line:underline line-through;");
    expect(html).toContain(" plain &lt;tag&gt;");
  });
});
