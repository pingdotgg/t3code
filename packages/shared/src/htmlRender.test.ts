import { describe, expect, it } from "vite-plus/test";

import {
  HTML_RENDER_NATIVE_SIZE_SCRIPT,
  htmlRenderFileName,
  htmlRenderFrameHeight,
  injectHtmlRenderBootstrap,
  readHtmlRenderContentHeight,
  readHtmlRenderImageRequest,
  readHtmlRenderLinkRequest,
  htmlRenderTheme,
} from "./htmlRender.ts";
import { T3_CODE_DARK_THEME_COLORS } from "./themePalettes.ts";
import { htmlRenderFromToolItem } from "./toolOutput.ts";

const reference = { attachmentId: "thread-abc-123.html", title: "Chart", height: 420 };

describe("htmlRenderFileName", () => {
  it("never ends on half of an emoji at the length limit", () => {
    const fits = "a".repeat(118);
    const crosses = "a".repeat(119);
    expect(htmlRenderFileName(`${fits}🚀 report`)).toBe(`${fits}🚀.html`);
    expect(htmlRenderFileName(`${crosses}🚀 report`)).toBe(`${crosses}.html`);
  });
});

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

  it.each([
    "<html><head data-condition='x > 0'>",
    '<html><head data-condition="x > 0" data-label=\'it "works"\'>',
    "<html data-condition='x > 0'>",
    '<html data-condition="x > 0" data-label="it \'works\'">',
  ])("keeps the bootstrap after the complete opening tag: %s", (opening) => {
    const prefix = `<!doctype html>${opening}`;
    const head = opening.startsWith("<html><head") ? "" : "<head>";
    const content = `${head ? "" : "<title>Report</title></head>"}<body><p>Report</p></body></html>`;
    const injected = injectHtmlRenderBootstrap(prefix + content);
    expect(injected.startsWith(`${prefix}${head}<meta charset="utf-8">`)).toBe(true);
    expect(injected.indexOf('<style id="t3-theme">')).toBeGreaterThan(prefix.length);
    expect(injected).toContain("<script>");
    expect(injected.endsWith(content)).toBe(true);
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

  it.each([
    '<meta data-name="viewport" content="card">',
    '<meta name="viewport-fit" content="cover">',
    "<meta name=viewport-fit content=cover>",
  ])("injects a default viewport when metadata is only viewport-like: %s", (fragment) => {
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected).toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
    );
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it.each([
    "<meta name='viewport' content='width=600'>",
    "<meta name=viewport />",
    '<meta data-x="1"name="viewport" content="width=600">',
    '<meta data-if="a>b" name="viewport" content="width=600">',
  ])("preserves a genuine viewport declaration: %s", (fragment) => {
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected).not.toContain(
      '<meta name="viewport" content="width=device-width, initial-scale=1">',
    );
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it.each(["textarea", "iframe", "plaintext"])("keeps the bootstrap outside %s content", (tag) => {
    const fragment = `<${tag}><head><meta name="viewport"></head></${tag}>`;
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.indexOf('<style id="t3-theme">')).toBeLessThan(injected.indexOf(`<${tag}>`));
    expect(injected).toContain('<meta name="viewport" content="width=device-width');
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it.each([
    '<template><head><meta name="viewport"></head></template>',
    '<template><template>inner</template><head><meta name="viewport"></head></template>',
    '<template data-if="a<b"><head><meta name="viewport"></head></template>',
  ])("keeps the bootstrap outside inert template content: %s", (fragment) => {
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.indexOf('<style id="t3-theme">')).toBeLessThan(injected.indexOf("<template"));
    expect(injected).toContain('<meta name="viewport" content="width=device-width');
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it.each([
    "<template ",
    "<template '",
    "<meta ",
    "<meta name ",
    '<meta "',
    "<head ",
    "<head '",
    '<html a="b" ',
  ])("scans a run of unclosed %s tags in one pass", (tag) => {
    const fragment = tag.repeat(2_000_000 / tag.length);
    const injected = injectHtmlRenderBootstrap(fragment);
    expect(injected.startsWith("<!doctype html><head>")).toBe(true);
    expect(injected.endsWith(fragment)).toBe(true);
  });

  it("ignores tags written inside comments and scripts", () => {
    const html =
      '<!-- copy <head> and <meta name="viewport"> here --><html><head>' +
      "<script>const tag = '<meta name=\"viewport\">';</script></head><body>x</body></html>";
    const injected = injectHtmlRenderBootstrap(html);
    expect(injected.indexOf('<style id="t3-theme">')).toBeGreaterThan(
      injected.indexOf("<html><head>"),
    );
    expect(injected).toContain('<meta name="viewport" content="width=device-width');
  });
});

describe("readHtmlRenderContentHeight", () => {
  it("reads positive finite heights from ui/notifications/size-changed notifications", () => {
    const size = (height: unknown) => ({
      jsonrpc: "2.0",
      method: "ui/notifications/size-changed",
      params: { height },
    });
    expect(readHtmlRenderContentHeight(size(420))).toBe(420);
    expect(readHtmlRenderContentHeight(size(0))).toBeUndefined();
    expect(readHtmlRenderContentHeight(size(-5))).toBeUndefined();
    expect(readHtmlRenderContentHeight(size(Number.NaN))).toBeUndefined();
    expect(readHtmlRenderContentHeight(size(Number.POSITIVE_INFINITY))).toBeUndefined();
    expect(readHtmlRenderContentHeight(size("420"))).toBeUndefined();
    expect(
      readHtmlRenderContentHeight({
        jsonrpc: "2.0",
        method: "t3/notifications/open-image",
        params: { height: 420 },
      }),
    ).toBeUndefined();
    expect(readHtmlRenderContentHeight(null)).toBeUndefined();
  });
});

describe("HTML_RENDER_NATIVE_SIZE_SCRIPT", () => {
  function runSizeScript(initial: {
    readonly hasBody: boolean;
    readonly innerWidth: number;
    readonly scrollHeight: number;
    readonly clientHeight: number;
    readonly rectHeight: number;
  }) {
    const posted: unknown[] = [];
    const windowListeners = new Map<string, Array<() => void>>();
    const documentListeners = new Map<string, Array<() => void>>();
    const observed: unknown[] = [];
    let resizeObserverCallback: (() => void) | null = null;
    const state = { ...initial };
    const documentElement = {
      get scrollHeight() {
        return state.scrollHeight;
      },
      get clientHeight() {
        return state.clientHeight;
      },
      getBoundingClientRect: () => ({ height: state.rectHeight }),
    };
    const body = { tagName: "BODY" };
    class FakeResizeObserver {
      constructor(callback: () => void) {
        resizeObserverCallback = callback;
      }
      observe(target: unknown) {
        observed.push(target);
      }
    }
    const fakeWindow = {
      get innerWidth() {
        return state.innerWidth;
      },
      ResizeObserver: FakeResizeObserver,
      ReactNativeWebView: {
        postMessage: (data: string) => {
          posted.push(JSON.parse(data));
        },
      },
      addEventListener: (event: string, listener: () => void) => {
        const list = windowListeners.get(event) ?? [];
        list.push(listener);
        windowListeners.set(event, list);
      },
    };
    const fakeDocument = {
      documentElement,
      get body() {
        return state.hasBody ? body : null;
      },
      addEventListener: (event: string, listener: () => void) => {
        const list = documentListeners.get(event) ?? [];
        list.push(listener);
        documentListeners.set(event, list);
      },
    };
    const run = new Function(
      "window",
      "document",
      "ResizeObserver",
      HTML_RENDER_NATIVE_SIZE_SCRIPT,
    );
    run(fakeWindow, fakeDocument, FakeResizeObserver);
    return {
      state,
      posted,
      observed,
      documentElement,
      body,
      triggerResize: () => windowListeners.get("resize")?.forEach((fn) => fn()),
      triggerLoad: () => windowListeners.get("load")?.forEach((fn) => fn()),
      triggerDomContentLoaded: () =>
        documentListeners.get("DOMContentLoaded")?.forEach((fn) => fn()),
      triggerResizeObserver: () => resizeObserverCallback?.(),
    };
  }

  it("measures immediately after load and re-reports when viewport width changes", () => {
    const env = runSizeScript({
      hasBody: true,
      innerWidth: 629.4,
      scrollHeight: 500,
      clientHeight: 500,
      rectHeight: 312.2,
    });

    expect(env.observed).toEqual([env.documentElement, env.body]);
    expect(env.posted.map(readHtmlRenderContentHeight)).toEqual([313]);

    // Same height and same rounded width is deduplicated.
    env.triggerResizeObserver();
    expect(env.posted).toHaveLength(1);

    // Changing width re-reports even when the rendered height stays the same.
    env.state.innerWidth = 375.2;
    env.triggerResize();
    expect(env.posted.map(readHtmlRenderContentHeight)).toEqual([313, 313]);

    // When content overflows clientHeight, scrollHeight wins over bounding rect height.
    env.state.scrollHeight = 640;
    env.state.clientHeight = 400;
    env.state.rectHeight = 400;
    env.triggerResizeObserver();
    expect(env.posted.map(readHtmlRenderContentHeight)).toEqual([313, 313, 640]);
  });

  it("waits for DOMContentLoaded when executed before document.body exists", () => {
    const env = runSizeScript({
      hasBody: false,
      innerWidth: 375,
      scrollHeight: 0,
      clientHeight: 0,
      rectHeight: 0,
    });

    expect(env.observed).toEqual([env.documentElement]);
    expect(env.posted).toEqual([]);

    env.state.hasBody = true;
    env.state.scrollHeight = 280;
    env.state.clientHeight = 280;
    env.state.rectHeight = 280;
    env.triggerDomContentLoaded();

    expect(env.observed).toEqual([env.documentElement, env.body]);
    expect(env.posted.map(readHtmlRenderContentHeight)).toEqual([280]);
  });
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
    expect(readHtmlRenderImageRequest(image({ src: "javascript:alert(1)" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "data:text/html,<p>" }))).toBeUndefined();
    expect(readHtmlRenderImageRequest(image({ src: "blob:null/1" }))).toBeUndefined();
  });

  it("keeps the page's other images, dropping unsafe ones, around the clicked image", () => {
    const b = { src: "https://example.com/b.png", name: "B" };
    const params = {
      ...b,
      images: [{ src: "https://example.com/a.png", name: "A" }, { src: "blob:null/1" }, b, null],
      index: 2,
    };
    const request = (overrides: object) =>
      readHtmlRenderImageRequest({
        jsonrpc: "2.0",
        method: "t3/notifications/open-image",
        params: { ...params, ...overrides },
      });
    expect(request({})).toEqual({
      images: [{ src: "https://example.com/a.png", name: "A" }, b],
      index: 1,
    });
    // An index that does not point at the clicked image falls back to that image alone.
    expect(request({ index: 0 })).toEqual({ images: [b], index: 0 });
    expect(request({ index: -1 })).toEqual({ images: [b], index: 0 });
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

function contrastRatio(a: string, b: string): number {
  const luminance = (hex: string) => {
    const [r, g, b] = [1, 3, 5].map((i) => {
      const c = Number.parseInt(hex.slice(i, i + 2), 16) / 255;
      return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * r! + 0.7152 * g! + 0.0722 * b!;
  };
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

describe("htmlRenderTheme", () => {
  it("keeps accent-based graphic colors visible on the canvas when the theme accent is dark", () => {
    const { variables } = htmlRenderTheme(
      { ...T3_CODE_DARK_THEME_COLORS, canvas: "#161515", accent: "#21180e" },
      "dark",
    );
    for (const name of ["--chart-1", "--accent"]) {
      expect(contrastRatio(variables[name]!, variables["--background"]!)).toBeGreaterThanOrEqual(3);
    }
  });
});
