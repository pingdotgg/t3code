import { describe, expect, it } from "vite-plus/test";

import {
  HTML_RENDER_UNFITTED,
  type HtmlRenderFit,
  htmlRenderFitReport,
  htmlRenderFitSettle,
  htmlRenderFrameHeight,
  injectHtmlRenderBootstrap,
  readHtmlRenderImageRequest,
  readHtmlRenderLinkRequest,
} from "./htmlRender.ts";
import { htmlRenderFromToolItem } from "./toolOutput.ts";

const reference = { attachmentId: "thread-abc-123.html", title: "Chart", height: 420 };

describe("htmlRenderFrameHeight", () => {
  const responsive = {
    attachmentId: "a",
    title: "Report",
    height: 600,
    heights: [
      [728, 350],
      [1000, 700],
      [1144, 250],
    ],
  } as const;

  it("uses the last measured height at and above the widest sampled width", () => {
    expect(
      [1143, 1144, 1145, 1300].map((width) => htmlRenderFrameHeight(responsive, width)),
    ).toEqual([700, 250, 250, 250]);
  });
});

describe("htmlRenderFitReport", () => {
  // A host at 60Hz: `page` answers each frame with the height it reports for the frame's height.
  function run(page: (frame: number, tick: number) => number, ticks: number, start = 600) {
    let fit: HtmlRenderFit = htmlRenderFitReport(HTML_RENDER_UNFITTED, start, 0);
    let reported = start;
    for (let tick = 1; tick <= ticks; tick++) {
      const now = tick * 16;
      const settleAt = fit.held?.settleAt;
      if (settleAt !== undefined && settleAt <= now) fit = htmlRenderFitSettle(fit, settleAt);
      const height = page(fit.height!, tick);
      if (height !== reported) fit = htmlRenderFitReport(fit, (reported = height), now);
    }
    return fit;
  }
  // A page whose height moves 40px a frame toward a target it reads from its frame.
  const eases = (target: (frame: number) => number) => {
    let height = 600;
    return (frame: number) => (height += Math.max(-40, Math.min(40, target(frame) + 16 - height)));
  };

  it.each([
    ["grows with its frame", () => (frame: number) => frame + 36],
    ["flips with its frame", () => (frame: number) => (frame > 650 ? 500 : 700)],
    [
      "grows with its frame and flips on its own",
      () => (frame: number, tick: number) => frame + (tick % 2 === 0 ? 36 : -4),
    ],
    [
      "eases to a height it picks from its frame",
      () => eases((frame) => (frame > 650 ? 484 : 784)),
    ],
    ["eases to a height above its frame", () => eases((frame) => frame + 100)],
  ])("stops following a page that %s", (_name, page) => {
    const fit = run(page(), 900);
    expect(fit.height).toBeLessThan(3600);
    expect(fit.height).toBe(run(page(), 300).height);
    // A remounted frame opens at that height and stays there when the page reports again.
    expect(htmlRenderFitReport(fit, fit.height! + 36, 60_000).height).toBe(fit.height);
  });

  it("fits content that keeps arriving right after each held report is dealt with", () => {
    let fit = htmlRenderFitReport(HTML_RENDER_UNFITTED, 216, 0);
    let height = 216;
    let now = 1000;
    for (let row = 0; row < 40; row++) fit = htmlRenderFitReport(fit, (height += 20), (now += 30));
    expect(fit.held).toBeDefined();
    // Each lands 50ms after the frame took the last one.
    for (const added of [20, 20, 20, 20, 300]) {
      fit = htmlRenderFitSettle(fit, fit.held?.settleAt ?? now);
      fit = htmlRenderFitReport(fit, (height += added), (now += 200));
    }
    while (fit.held?.settleAt !== undefined) fit = htmlRenderFitSettle(fit, fit.held.settleAt);
    expect(fit.height).toBe(height);
  });

  it.each([9, 20, 21, 22, 45, 120])(
    "follows a %i-frame accelerating transition to its end and back",
    (frames) => {
      const eased = (tick: number) => Math.ceil(600 * Math.min(1, tick / frames) ** 2);
      expect(run((_frame, tick) => 200 + eased(tick), frames + 60, 200).height).toBe(800);
      expect(run((_frame, tick) => 800 - eased(tick), frames + 60, 800).height).toBe(200);
    },
  );
});

describe("injectHtmlRenderBootstrap", () => {
  it("puts the theme ahead of the page's own head content", () => {
    const html =
      "<!doctype html><html><head><style>:root{--background:red}</style></head><body>x</body></html>";
    const injected = injectHtmlRenderBootstrap(html);
    const themeAt = injected.indexOf('<style id="t3-theme">');
    expect(themeAt).toBeGreaterThan(injected.indexOf("<head>"));
    expect(themeAt).toBeLessThan(injected.indexOf(":root{--background:red}"));
    expect(injected).toContain('<meta charset="utf-8">');
    expect(injected).toContain('name="viewport"');
  });

  it("wraps fragments without a head and keeps existing meta tags", () => {
    const fragment =
      '<meta charset="utf-8"><meta data-if="a<b" name="viewport" content="width=device-width"><p>hi</p>';
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.match(/charset/g)).toHaveLength(1);
    expect(injected.match(/name="viewport"/g)).toHaveLength(1);
    expect(injected.endsWith("<p>hi</p>")).toBe(true);
  });

  it.each(["<!-->", "<!--->", "<!-- x --!>"])(
    "finds the head and viewport after the comment %s",
    (comment) => {
      const html = `${comment}<html><head><meta name="viewport" content="width=1"></head><body><!-- --></body></html>`;
      const injected = injectHtmlRenderBootstrap(html);
      expect(injected.indexOf('<meta charset="utf-8">')).toBe(
        html.indexOf("<head>") + "<head>".length,
      );
      expect(injected.match(/name="viewport"/g)).toHaveLength(1);
    },
  );
});

describe("readHtmlRenderLinkRequest", () => {
  it("accepts only http(s) URLs in an MCP Apps ui/open-link request", () => {
    const link = (url: unknown, modifiers = {}) => ({
      jsonrpc: "2.0",
      id: 1,
      method: "ui/open-link",
      params: { url, ...modifiers },
    });
    expect(readHtmlRenderLinkRequest(link("https://example.com/a"))).toEqual({
      id: 1,
      url: "https://example.com/a",
      metaKey: false,
      ctrlKey: false,
    });
    expect(
      readHtmlRenderLinkRequest(link("https://example.com/a", { metaKey: true, ctrlKey: "yes" })),
    ).toEqual({ id: 1, url: "https://example.com/a", metaKey: true, ctrlKey: false });
    expect(readHtmlRenderLinkRequest(link("javascript:alert(1)"))).toBeUndefined();
    expect(readHtmlRenderLinkRequest(link("file:///etc/passwd"))).toBeUndefined();
    expect(
      readHtmlRenderLinkRequest({
        jsonrpc: "2.0",
        method: "ui/open-link",
        params: { url: "https://example.com" },
      }),
    ).toBeUndefined();
    expect(
      readHtmlRenderLinkRequest({ type: "t3-html-render-link", url: "https://example.com" }),
    ).toBeUndefined();
  });
});

describe("readHtmlRenderImageRequest", () => {
  it("accepts http(s) and inline image URLs in an open-image notification", () => {
    const image = (params: unknown) => ({
      jsonrpc: "2.0",
      method: "t3/notifications/open-image",
      params,
    });
    expect(
      readHtmlRenderImageRequest(image({ src: "data:image/png;base64,AA", name: " Chart " })),
    ).toEqual({ images: [{ src: "data:image/png;base64,AA", name: "Chart" }], index: 0 });
    expect(readHtmlRenderImageRequest(image({ src: "https://example.com/a.png" }))).toEqual({
      images: [{ src: "https://example.com/a.png", name: "Image" }],
      index: 0,
    });
    const boundaryImage = readHtmlRenderImageRequest(
      image({ src: "https://example.com/a.png", name: "a".repeat(199) + "😀" }),
    );
    expect(boundaryImage?.images[0]?.name.isWellFormed()).toBe(true);
    expect(boundaryImage?.images[0]?.name).toBe("a".repeat(199));
    const modifiedEmoji = readHtmlRenderImageRequest(
      image({ src: "https://example.com/a.png", name: "a".repeat(197) + "👍🏽" }),
    );
    expect(modifiedEmoji?.images[0]?.name).toBe("a".repeat(197));
    expect(readHtmlRenderImageRequest(image({ src: "javascript:alert(1)" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "data:text/html,<p>" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "blob:null/1" }))).toBeUndefined();
  });

  it("opens an image the page rendered from an octet-stream data URL", () => {
    const src = "data:application/octet-stream;base64,/9j/4AAQSkZJRg==";
    expect(
      readHtmlRenderImageRequest({
        jsonrpc: "2.0",
        method: "t3/notifications/open-image",
        params: { src, name: "Photo", images: [{ src, name: "Photo" }], index: 0 },
      }),
    ).toEqual({ images: [{ src, name: "Photo" }], index: 0 });
    for (const generic of ["data:binary/octet-stream;base64,AA", "data:;base64,AA"]) {
      expect(
        readHtmlRenderImageRequest({
          jsonrpc: "2.0",
          method: "t3/notifications/open-image",
          params: { src: generic },
        }),
      ).toEqual({ images: [{ src: generic, name: "Image" }], index: 0 });
    }
  });
});

describe("htmlRenderFromToolItem", () => {
  const result = { htmlRender: reference, message: "Rendered above your reply." };

  it("reads the reference from each provider's result envelope", () => {
    for (const [toolName, output] of [
      ["mcp__t3-code__html_render", [{ type: "text", text: JSON.stringify(result) }]],
      ["t3-code.html_render", { structuredContent: result, content: [] }],
      ["t3-code-thread_1_html_render", JSON.stringify(result)],
      ["html_render", result],
      // OpenCode 2 Code Mode reports a script's nested html_render call as one `execute` item.
      ["execute", JSON.stringify(result)],
      // Antigravity runs the `acp-mcp-call` terminal fallback and wraps its stdout.
      [
        "t3-code.html_render",
        {
          output: `Created At: 2026-11-19T02:54:02Z\nCompleted At: 2026-11-19T02:54:02Z\nCommand exited with code 0.\n\nCommand output:\n${JSON.stringify({ content: [], structuredContent: result, isError: false })}\r\n`,
          exit_code: 0,
        },
      ],
    ] as const) {
      expect(htmlRenderFromToolItem({ toolName, output })).toEqual(reference);
    }
  });
});
