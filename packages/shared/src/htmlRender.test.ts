import { describe, expect, it, vi } from "vite-plus/test";

import {
  htmlRenderFrameHeight,
  htmlRenderFitHeight,
  htmlRenderHeightFollower,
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

  it("preserves tall measurements through tool output while keeping scrolling frames capped", () => {
    const render = htmlRenderFromToolItem({
      toolName: "html_render",
      output: {
        htmlRender: {
          ...reference,
          height: 2000,
          heights: [
            [430, 7212],
            [520, 6156],
            [640, 5100],
            [728, 4572],
          ],
        },
      },
    })!;
    expect(htmlRenderFitHeight(render, 488)).toBe(6156);
    expect(htmlRenderFitHeight(render, 644)).toBe(5100);
    expect(htmlRenderFitHeight(render, 644, 5320)).toBe(5320);
    expect(htmlRenderFrameHeight(render, 488)).toBe(2000);
  });

  it("uses the last measured height at and above the widest sampled width", () => {
    expect(
      [1143, 1144, 1145, 1300].map((width) => htmlRenderFrameHeight(responsive, width)),
    ).toEqual([700, 250, 250, 250]);
  });
});

const noopSchedule = () => () => {};

function createFakeTimers() {
  let now = 0;
  let nextId = 0;
  const pending = new Map<number, { at: number; run: () => void }>();
  const schedule = (run: () => void, ms: number) => {
    const id = ++nextId;
    pending.set(id, { at: now + ms, run });
    return () => {
      pending.delete(id);
    };
  };
  const advance = (ms: number) => {
    const target = now + ms;
    while (true) {
      let next: [number, { at: number; run: () => void }] | undefined;
      for (const entry of pending) {
        if (entry[1].at <= target && (!next || entry[1].at < next[1].at)) next = entry;
      }
      if (!next) break;
      now = next[1].at;
      pending.delete(next[0]);
      next[1].run();
    }
    now = target;
  };
  return {
    get now() {
      return now;
    },
    schedule,
    advance,
  };
}

describe("htmlRenderHeightFollower", () => {
  it("holds a height loop at one width and follows every width change", () => {
    using _now = vi.spyOn(performance, "now").mockReturnValue(0);
    const follow = htmlRenderHeightFollower(noopSchedule);
    const applied: number[] = [];
    const report = (height: number, width: number) =>
      follow(height, width, (next) => applied.push(next));

    for (const height of [100, 200, 100, 200, 100, 200, 100]) report(height, 500);
    expect(applied.splice(0)).toEqual([100, 200, 100, 200, 100, 200, 200]);

    for (let resize = 0; resize < 4; resize++) {
      report(120, 600);
      report(100, 500);
    }
    expect(applied).toEqual([120, 100, 120, 100, 120, 100, 120, 100]);
  });

  it("resumes resizing at the same width once rapid direction changes stop", () => {
    let now = 0;
    using _now = vi.spyOn(performance, "now").mockImplementation(() => now);
    const follow = htmlRenderHeightFollower(noopSchedule);
    const applied: number[] = [];
    const report = (at: number, height: number) => {
      now = at;
      follow(height, 728, (next) => applied.push(next));
    };

    for (const [index, height] of [150, 250, 185, 330, 155, 230].entries()) {
      report(index * 100, height);
    }
    expect(applied.splice(0)).toEqual([150, 250, 185, 330, 155, 230]);

    report(600, 400);
    expect(applied.splice(0)).toEqual([230]);

    report(1600, 830);
    report(2100, 120);
    expect(applied).toEqual([830, 120]);
  });

  it("stays held during a continuous loop and backs off when a loop immediately resumes", () => {
    let now = 0;
    using _now = vi.spyOn(performance, "now").mockImplementation(() => now);
    const follow = htmlRenderHeightFollower(noopSchedule);
    const applied: number[] = [];
    const report = (at: number, height: number) => {
      now = at;
      follow(height, 500, (next) => applied.push(next));
    };

    // Continuous oscillation (even with drifting heights) never goes quiet long enough to release.
    for (let step = 0; step < 30; step++) {
      report(step * 100, step % 2 === 0 ? 150 + step : 250 + step);
    }
    expect(applied.slice(0, 6)).toEqual([150, 251, 152, 253, 154, 255]);
    expect(applied.slice(6).every((height) => height === 255)).toBe(true);

    // Wait past the initial 1 s cooldown: the next report probes from 255 -> 100 (direction -1),
    // so the fourth flip re-holds at 200 and doubles the cooldown to 2 s.
    applied.length = 0;
    report(4000, 100);
    for (let step = 1; step <= 5; step++) {
      report(4000 + step * 50, step % 2 === 0 ? 100 : 200);
    }
    expect(applied.splice(0)).toEqual([100, 200, 100, 200, 200, 200]);

    // Still held at 1.5 s after the second hold (2 s cooldown), then released after 2 s.
    report(5750, 320);
    expect(applied.splice(0)).toEqual([200]);
    report(6300, 320);
    expect(applied).toEqual([320]);
  });

  it("refreshes the hold on flips against the last reported height even when matching the shown height", () => {
    let now = 0;
    using _now = vi.spyOn(performance, "now").mockImplementation(() => now);
    const follow = htmlRenderHeightFollower(noopSchedule);
    const applied: number[] = [];
    const report = (at: number, height: number) => {
      now = at;
      follow(height, 500, (next) => applied.push(next));
    };

    for (const [index, height] of [250, 150, 330, 185, 230, 155].entries()) {
      report(index * 100, height);
    }
    expect(applied.splice(0)).toEqual([250, 150, 330, 185, 230, 230]);

    // Opposite of the last reported 155 refreshes the hold even though 230 equals the shown height.
    report(900, 230);
    report(1600, 400);
    expect(applied.splice(0)).toEqual([230, 230]);

    report(1950, 400);
    expect(applied).toEqual([400]);
  });

  it("applies the final held height after quiet without another report", () => {
    const timers = createFakeTimers();
    using _now = vi.spyOn(performance, "now").mockImplementation(() => timers.now);
    const follow = htmlRenderHeightFollower(timers.schedule);
    const applied: number[] = [];
    const report = (height: number, width = 728) =>
      follow(height, width, (next) => applied.push(next));

    // Final taller measurement lands inside the hold and nothing follows.
    for (const height of [150, 250, 185, 330, 155, 230, 400]) {
      report(height);
      if (height !== 400) timers.advance(100);
    }
    expect(applied.splice(0)).toEqual([150, 250, 185, 330, 155, 230, 230]);
    timers.advance(899);
    expect(applied).toEqual([]);
    timers.advance(1);
    expect(applied.splice(0)).toEqual([400]);

    // Final shorter measurement lands on the flip that triggers the hold.
    const shrinkTimers = createFakeTimers();
    _now.mockImplementation(() => shrinkTimers.now);
    const shrinkFollow = htmlRenderHeightFollower(shrinkTimers.schedule);
    const shrinkApplied: number[] = [];
    for (const height of [600, 200, 600, 200, 600, 200]) {
      shrinkFollow(height, 728, (next) => shrinkApplied.push(next));
      if (shrinkApplied.length < 6) shrinkTimers.advance(100);
    }
    expect(shrinkApplied.splice(0)).toEqual([600, 200, 600, 200, 600, 600]);
    shrinkTimers.advance(999);
    expect(shrinkApplied).toEqual([]);
    shrinkTimers.advance(1);
    expect(shrinkApplied).toEqual([200]);

    // A newer flipping report during the hold replaces the pending height and resets the timer.
    const flipTimers = createFakeTimers();
    _now.mockImplementation(() => flipTimers.now);
    const flipFollow = htmlRenderHeightFollower(flipTimers.schedule);
    const flipApplied: number[] = [];
    for (const height of [150, 250, 185, 330, 155, 230, 400]) {
      flipFollow(height, 728, (next) => flipApplied.push(next));
      flipTimers.advance(100);
    }
    flipFollow(180, 728, (next) => flipApplied.push(next));
    expect(flipApplied.splice(0)).toEqual([150, 250, 185, 330, 155, 230, 230, 230]);
    flipTimers.advance(999);
    expect(flipApplied).toEqual([]);
    flipTimers.advance(1);
    expect(flipApplied).toEqual([180]);

    // A width change cancels a pending trailing release.
    const resizeTimers = createFakeTimers();
    _now.mockImplementation(() => resizeTimers.now);
    const resizeFollow = htmlRenderHeightFollower(resizeTimers.schedule);
    const resizeApplied: number[] = [];
    for (const height of [150, 250, 185, 330, 155, 230, 400]) {
      resizeFollow(height, 728, (next) => resizeApplied.push(next));
      resizeTimers.advance(100);
    }
    resizeFollow(350, 600, (next) => resizeApplied.push(next));
    expect(resizeApplied.splice(0)).toEqual([150, 250, 185, 330, 155, 230, 230, 350]);
    resizeTimers.advance(5000);
    expect(resizeApplied).toEqual([]);

    // A feedback loop that resumes right after the trailing release backs off to 2 s, even when
    // slow or alternating reaction steps push the fourth reversal past 1 s after release.
    for (const [growDelayMs, shrinkDelayMs] of [
      [50, 50],
      [220, 220],
      [250, 250],
      [300, 300],
      [350, 300],
      [400, 250],
      [500, 100],
      [900, 10],
    ] as const) {
      const loopTimers = createFakeTimers();
      _now.mockImplementation(() => loopTimers.now);
      const loopFollow = htmlRenderHeightFollower(loopTimers.schedule);
      const loopApplied: number[] = [];
      for (const height of [600, 200, 600, 200, 600, 200]) {
        loopFollow(height, 728, (next) => loopApplied.push(next));
        if (loopApplied.length < 6) loopTimers.advance(100);
      }
      expect(loopApplied.splice(0)).toEqual([600, 200, 600, 200, 600, 600]);
      loopTimers.advance(1000);
      expect(loopApplied.splice(0)).toEqual([200]);
      for (const [index, height] of [600, 200, 600, 200, 600].entries()) {
        loopTimers.advance(index % 2 === 0 ? growDelayMs : shrinkDelayMs);
        loopFollow(height, 728, (next) => loopApplied.push(next));
      }
      loopTimers.advance(shrinkDelayMs);
      loopFollow(320, 728, (next) => loopApplied.push(next));
      expect(loopApplied.splice(0)).toEqual([600, 200, 600, 200, 600, 600]);
      loopTimers.advance(1999);
      expect(loopApplied).toEqual([]);
      loopTimers.advance(1);
      expect(loopApplied).toEqual([320]);
    }

    // A quiet gap between flips after release resets the sequence start and cooldown to 1 s.
    const quietTimers = createFakeTimers();
    _now.mockImplementation(() => quietTimers.now);
    const quietFollow = htmlRenderHeightFollower(quietTimers.schedule);
    const quietApplied: number[] = [];
    for (const height of [600, 200, 600, 200, 600, 200]) {
      quietFollow(height, 728, (next) => quietApplied.push(next));
      if (quietApplied.length < 6) quietTimers.advance(100);
    }
    expect(quietApplied.splice(0)).toEqual([600, 200, 600, 200, 600, 600]);
    quietTimers.advance(1000);
    expect(quietApplied.splice(0)).toEqual([200]);
    quietTimers.advance(500);
    quietFollow(600, 728, (next) => quietApplied.push(next));
    quietTimers.advance(100);
    quietFollow(200, 728, (next) => quietApplied.push(next));
    quietTimers.advance(1000);
    quietFollow(600, 728, (next) => quietApplied.push(next));
    for (const height of [200, 600, 320]) {
      quietTimers.advance(100);
      quietFollow(height, 728, (next) => quietApplied.push(next));
    }
    expect(quietApplied.splice(0)).toEqual([600, 200, 600, 200, 600, 600]);
    quietTimers.advance(999);
    expect(quietApplied).toEqual([]);
    quietTimers.advance(1);
    expect(quietApplied).toEqual([320]);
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
