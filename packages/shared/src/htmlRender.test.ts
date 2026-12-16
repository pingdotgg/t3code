import { describe, expect, it } from "vite-plus/test";

import {
  createHtmlRenderContentHeightFilter,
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

describe("createHtmlRenderContentHeightFilter", () => {
  const frameWidth = 728;
  // Runs a page against a host that applies every height the filter lets through, one report per
  // animation frame, until the page stops reporting.
  const followPage = (
    page: (frameHeight: number) => number,
    frameHeight = 600,
    width = frameWidth,
  ) => {
    const filter = createHtmlRenderContentHeightFilter();
    const applied: number[] = [];
    let reported: number | undefined;
    for (let at = 0; at < 2000; at += 16) {
      const height = page(frameHeight);
      if (height === reported) break;
      reported = height;
      const next = filter(height, { width, height: frameHeight }, at);
      if (next !== undefined) {
        applied.push(next);
        frameHeight = next;
      }
    }
    return { applied, frameHeight };
  };

  it("holds a page that grows by a fixed amount past every height it is given", () => {
    const { applied, frameHeight } = followPage((frame) => frame + 36);

    expect(applied).toEqual([636, 672, 708, 744, 780, 816, 852, 888]);
    expect(frameHeight).toBe(888);
  });

  it("holds a page whose growth itself grows with the frame", () => {
    const { applied, frameHeight } = followPage((frame) => Math.round(frame * 1.05) + 36);

    expect(applied).toHaveLength(8);
    expect(frameHeight).toBe(applied.at(-1));
    expect(frameHeight).toBeLessThan(1300);
  });

  it("follows a page whose height converges on the frame's", () => {
    const { frameHeight } = followPage((frame) => Math.round(frame / 2) + 400);

    expect(frameHeight).toBe(800);
  });

  it("follows reader actions however many grow the page in a row, and the collapse after", () => {
    const filter = createHtmlRenderContentHeightFilter();
    let frameHeight = 300;
    const applied = [316, 416, 516, 616, 716, 316].map((height, click) => {
      const next = filter(height, { width: frameWidth, height: frameHeight }, click * 400);
      frameHeight = next ?? frameHeight;
      return next;
    });

    expect(applied).toEqual([316, 416, 516, 616, 716, 316]);
  });

  it("follows an animation that slows as it ends, and rows added a few at a time", () => {
    const filter = createHtmlRenderContentHeightFilter();
    let frameHeight = 300;
    const report = (height: number, at: number) => {
      const next = filter(height, { width: frameWidth, height: frameHeight }, at);
      frameHeight = next ?? frameHeight;
      return next;
    };
    const eased = Array.from({ length: 18 }, (_, step) =>
      Math.round(300 + 600 * Math.sin(((step + 1) / 18) * (Math.PI / 2))),
    );
    const rows = Array.from({ length: 20 }, (_, row) => 900 + (row + 1) * 24);

    expect(eased.map((height, step) => report(height, step * 16))).toEqual(eased);
    expect(rows.map((height, row) => report(height, 1000 + row * 300))).toEqual(rows);
  });

  it("lifts the hold when the frame width changes", () => {
    const filter = createHtmlRenderContentHeightFilter();
    let frameHeight = 600;
    for (let at = 0; at < 160; at += 16) {
      frameHeight =
        filter(frameHeight + 36, { width: frameWidth, height: frameHeight }, at) ?? frameHeight;
    }

    expect(filter(400, { width: frameWidth, height: frameHeight }, 1000)).toBeUndefined();
    expect(filter(400, { width: 600, height: frameHeight }, 1016)).toBe(400);
  });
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
