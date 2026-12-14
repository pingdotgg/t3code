import { EnvironmentId, SOURCE_CONTROL_MEDIA_ASSET, ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { decodeDataImageUri, decodeInlineSvgDataUrl } from "../../ui/dataImageUri.ts";
import { buildMessageImageGallery, resolveMessageMedia } from "./messageImageSource.ts";
import {
  nativeMarkdownDocument,
  extractInlineMarkdownImages,
  markdownParts,
  rewriteInlineMarkdownImageUrls,
} from "../markdown/markdownDocument.ts";

const baseContext = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
  workspaceRoot: "/Users/julius/repo",
};

it("keeps a signed table image associated with its original gallery entry per rewrite", () => {
  const source =
    "- Results\n  | Plot |\n  | --- |\n  | ![Plot](./plot.png) |\n\n![Again](./plot.png)\n\n![Outside](https://example.com/outside.png)";
  const gallery = buildMessageImageGallery(
    [
      { url: "./plot.png", alt: "Plot" },
      { url: "https://example.com/outside.png", alt: "Outside" },
    ],
    baseContext,
  );
  const signed = "https://host.test/plot.png?token=first&view=1#crop|name";
  const hrefByRendered = new Map<string, string>();
  const text = rewriteInlineMarkdownImageUrls(
    source,
    new Map([["./plot.png", signed]]),
    (href, rendered, markdownUrl) => {
      hrefByRendered.set(rendered, href);
      hrefByRendered.set(markdownUrl, href);
    },
  );
  const callbackUrl = "https://host.test/plot.png?token=first&view=1#crop%7Cname";
  expect(text).toContain(
    "![Plot](<https://host.test/plot.png?token=first&amp;view=1#crop%7Cname>)",
  );
  expect(gallery.indexByUrl.get(hrefByRendered.get(callbackUrl) ?? callbackUrl)).toBe(0);
  const duplicate = markdownParts(text).find(
    (part) => part.kind === "image" && part.image.alt === "Again",
  );
  if (duplicate?.kind !== "image") throw new Error("Expected standalone duplicate");
  expect(
    gallery.indexByUrl.get(hrefByRendered.get(duplicate.image.url) ?? duplicate.image.url),
  ).toBe(0);

  for (const spelling of ["./R&D.png", "./R\\\\D.png"]) {
    const original = `- Results\n\n  | Plot |\n  | --- |\n  | ![Plot][p] |\n\n![Outside](./outside.png)\n\n<details>\n[p]: ${spelling}\n</details>`;
    const fragment = markdownParts(original)[0];
    if (fragment?.kind !== "markdown") throw new Error("Missing retained table");
    const plot = (fragment.images ?? extractInlineMarkdownImages(fragment.text)).find(
      (image) => image.alt === "Plot",
    );
    if (!plot) throw new Error("Missing reference image");
    const fragmentDocument = nativeMarkdownDocument(fragment.text);
    const canonicalUrl = [...fragmentDocument.imageHrefByUrl.keys()].find(
      (url) => fragment.imageHrefByUrl?.get(url) === plot.url,
    );
    expect(canonicalUrl).toBeDefined();
    expect(fragment.imageHrefByUrl?.get(canonicalUrl!)).toBe(plot.url);
    const resolved = resolveMessageMedia(plot.url, plot.alt, baseContext);
    expect(resolved.kind).toBe("environment-image");
    if (resolved.kind !== "environment-image") throw new Error("Missing workspace image");
    expect(resolved.resource.path).toContain(plot.url.replace(/^\.\//, ""));
    expect(resolved.resource.path).not.toContain("&amp;");
    expect(
      rewriteInlineMarkdownImageUrls(original, new Map([[plot.url, "https://signed.test/plot"]])),
    ).toContain("![Plot](<https://signed.test/plot>)");
  }
  for (const [spelling, canonical] of [
    ["./R&amp;D.png", "./R&D.png"],
    ["./R\\&amp;D.png", "./R&amp;D.png"],
    ["./R&amp;amp;D.png", "./R&amp;D.png"],
    ["./a\\(b\\).png", "./a(b).png"],
  ] as const) {
    const plain = `- Results\n\n  | Plot |\n  | --- |\n  | ![Plot](<${spelling}>) |`;
    const part = markdownParts(plain)[0];
    if (part?.kind !== "markdown") throw new Error("Missing plain table");
    const images = part.images ?? extractInlineMarkdownImages(part.text, undefined, true);
    expect(images).toEqual([{ url: canonical, alt: "Plot" }]);
    const duplicate = markdownParts(`![Again](<${spelling}>)`)[0];
    if (duplicate?.kind !== "image") throw new Error("Missing standalone duplicate");
    expect(duplicate.image.url).toBe(canonical);
    const doc = nativeMarkdownDocument(plain);
    const gallery = buildMessageImageGallery(images, baseContext, doc.imageUrlByHref);
    const rendered = doc.imageUrlByHref.get(canonical)!;
    expect(doc.canonicalImageHrefByUrl.get(rendered)).toBe(canonical);
    expect(gallery.indexByUrl.get(doc.canonicalImageHrefByUrl.get(rendered)!)).toBe(0);
    expect(
      rewriteInlineMarkdownImageUrls(plain, new Map([[canonical, "https://signed.test/plain"]])),
    ).toContain("![Plot](<https://signed.test/plain>)");
  }
  const refreshed = new Map<string, string>();
  rewriteInlineMarkdownImageUrls(
    source,
    new Map([["./plot.png", "https://host.test/plot.png?token=second"]]),
    (href, rendered) => refreshed.set(rendered, href),
  );
  expect(refreshed.get("https://host.test/plot.png?token=second")).toBe("./plot.png");
  expect(hrefByRendered.get(callbackUrl)).toBe("./plot.png");
  expect(refreshed.has(callbackUrl)).toBe(false);
  const unchanged = "https://example.com/outside.png";
  expect(gallery.indexByUrl.get(hrefByRendered.get(unchanged) ?? unchanged)).toBe(1);
});

it("keeps unsigned decoded and prepared reference images in their authored gallery", () => {
  const sources = [
    {
      text: "- ![One](https://example.com/one.png?a=1&amp;b=2)",
      href: "https://example.com/one.png?a=1&amp;b=2",
      native: "https://example.com/one.png?a=1&b=2",
    },
    {
      text: "- Intro\n  | Plot |\n  | --- |\n  ![Plot][p]\n\n[p]: https://example.com/p.png?q=a|b",
      href: "https://example.com/p.png?q=a|b",
      native: "https://example.com/p.png?q=a%7Cb",
    },
    {
      text: "- ![One](https://example.com/one.png?a=1\\&amp;b=2)",
      href: "https://example.com/one.png?a=1\\&amp;b=2",
      native: "https://example.com/one.png?a=1&amp;b=2",
    },
  ];
  for (const source of sources) {
    const gallery = buildMessageImageGallery(
      [
        { url: source.href, alt: "One" },
        { url: "https://example.com/outside.png", alt: "Outside" },
      ],
      baseContext,
    );
    const document = nativeMarkdownDocument(source.text);
    expect(gallery.items).toHaveLength(2);
    expect(
      gallery.indexByUrl.get(document.imageHrefByUrl.get(source.native) ?? source.native),
    ).toBe(0);
    expect(document.imageHrefByUrl.get("https://unrelated.test/other.png")).toBeUndefined();
    expect(nativeMarkdownDocument(source.text)).toBe(document);
  }
});

it("composes prepared callback aliases with a signed image rewrite snapshot", () => {
  {
    const first = "./plot.png#x&y",
      second = "./plot.png#x&amp;y";
    const base = "https://signed.test/plot.png";
    const source =
      "- Images\n  | A | B |\n  | --- | --- |\n  | ![First](<./plot.png#x&y>) | ![Second](<./plot.png#x&amp;amp;y>) |\n\n![Outside](<./plot.png#x&amp;amp;y>)";
    const rendered = new Map<string, string>(),
      serialized = new Map<string, string>();
    const rewritten = rewriteInlineMarkdownImageUrls(
      source,
      new Map([
        [first, base + "#x&y"],
        [second, base + "#x&amp;y"],
      ]),
      (href, url, spelling) => {
        rendered.set(url, href);
        serialized.set(spelling, href);
      },
    );
    const image = markdownParts(rewritten).find((part) => part.kind === "image");
    if (image?.kind !== "image") throw new Error("Missing standalone duplicate");
    expect(rendered.get(image.image.url)).toBe(second);
    expect(serialized.get(image.image.url)).toBe(first);
  }
  const source = "- Intro\n  | Plot |\n  | --- |\n  ![Plot][p]\n\n[p]: ./plot.png";
  const rewritten = new Map<string, string>();
  const text = rewriteInlineMarkdownImageUrls(
    source,
    new Map([["./plot.png", "https://signed.test/p.png?t=one&view=2#x|y"]]),
    (href, url, serialized) => {
      rewritten.set(url, href);
      rewritten.set(serialized, href);
    },
  );
  const document = nativeMarkdownDocument(text);
  const native = "https://signed.test/p.png?t=one&view=2#x%7Cy";
  const intermediate = document.imageHrefByUrl.get(native) ?? native;
  expect(rewritten.get(intermediate)).toBe("./plot.png");
  const rendered = new Map<string, string>();
  rewriteInlineMarkdownImageUrls(
    source,
    new Map([["./plot.png", "https://signed.test/p.png?t=one&view=2#x|y"]]),
    (href, url) => rendered.set(url, href),
  );
  expect(rendered.get(document.canonicalImageHrefByUrl.get(native) ?? native)).toBe("./plot.png");
});

it("preserves escaped entity text while decoding ordinary entities once", () => {
  for (const [destination, expected] of [
    ["https://example.com/a.png?q=\\&amp;b", "https://example.com/a.png?q=&amp;b"],
    ["https://example.com/a.png?q=&amp;b", "https://example.com/a.png?q=&b"],
    ["https://example.com/a.png?q=&amp;amp;b", "https://example.com/a.png?q=&amp;b"],
    ["https://example.com/a.png?q=\\&#38;b", "https://example.com/a.png?q=&#38;b"],
  ] as const) {
    const document = nativeMarkdownDocument(`- ![x](${destination})`);
    expect(document.imageHrefByUrl.get(expected)).toBe(destination);
  }
});

it("maps named image entities supported by native to the authored gallery key", () => {
  const href = "https://example.com/plot.png?q=90&deg;";
  const document = nativeMarkdownDocument(`- Intro\n  | Plot |\n  | --- |\n  | ![Plot](${href}) |`);
  const gallery = buildMessageImageGallery(
    [
      { url: href, alt: "Plot" },
      { url: "https://example.com/outside.png", alt: "Outside" },
    ],
    baseContext,
    document.imageUrlByHref,
  );
  expect(document.imageHrefByUrl.get("https://example.com/plot.png?q=90°")).toBe(href);
  expect(
    gallery.indexByUrl.get(document.imageHrefByUrl.get("https://example.com/plot.png?q=90°") ?? ""),
  ).toBe(0);
});

it("deduplicates authored gallery URLs sharing the actual prepared native destination", () => {
  const first = "https://example.com/p.png?q=a|b";
  const second = "https://example.com/p.png?q=a%7Cb";
  const outside = "https://example.com/outside.png";
  const gallery = buildMessageImageGallery(
    [
      { url: first, alt: "First" },
      { url: second, alt: "Second" },
      { url: outside, alt: "Outside" },
    ],
    baseContext,
    nativeMarkdownDocument(
      `- Intro\n  | Plot |\n  | --- |\n  | ![First][p] |\n  | ![Second](${second}) |\n\n[p]: ${first}`,
    ).imageUrlByHref,
  );
  expect(gallery.items).toHaveLength(2);
  expect(gallery.indexByUrl.get(first)).toBe(0);
  expect(gallery.indexByUrl.get(second)).toBe(0);
  expect(gallery.indexByUrl.get(outside)).toBe(1);
  expect(gallery.items[0]).toEqual({ title: "First", url: second });
  const locals = buildMessageImageGallery(
    [
      { url: "./a.png", alt: "A" },
      { url: "./b.png", alt: "B" },
    ],
    baseContext,
    new Map([
      ["./a.png", "same"],
      ["./b.png", "same"],
    ]),
  );
  expect(locals.items).toHaveLength(2);
  expect(locals.indexByUrl.get("./b.png")).toBe(1);
});

describe("resolveMessageMedia", () => {
  it("resolves absolute host paths outside the workspace, even when workspaceRoot is null", () => {
    const path = "/Users/julius/.t3/userdata/scratch/before.png";
    expect(
      resolveMessageMedia(path, "Before screenshot", { ...baseContext, workspaceRoot: null }),
    ).toEqual({
      kind: "environment-image",
      resource: { _tag: "media-file", threadId: baseContext.threadId, path },
      srcFragment: "",
      svg: false,
      title: "Before screenshot",
      alt: "Before screenshot",
    });
  });

  it("resolves file:// URLs and decodes percent-encoded paths once without double-encoding", () => {
    expect(
      resolveMessageMedia(
        "file:///Users/julius/My%20Shots/frame%231.png#dark",
        "Shot",
        baseContext,
      ),
    ).toEqual({
      kind: "environment-image",
      resource: {
        _tag: "media-file",
        threadId: baseContext.threadId,
        path: "/Users/julius/My Shots/frame#1.png",
      },
      srcFragment: "#dark",
      svg: false,
      title: "Shot",
      alt: "Shot",
    });
  });

  it("resolves workspace-relative and markdown-file-directory-relative image paths", () => {
    expect(resolveMessageMedia("./screenshots/after.png", "After", baseContext)).toEqual({
      kind: "environment-image",
      resource: {
        _tag: "media-file",
        threadId: baseContext.threadId,
        path: "/Users/julius/repo/./screenshots/after.png",
        hostOnly: true,
      },
      srcFragment: "",
      svg: false,
      title: "After",
      alt: "After",
    });

    expect(
      resolveMessageMedia("diagram.svg", "Architecture", {
        ...baseContext,
        directory: "/Users/julius/repo/docs",
      }),
    ).toEqual({
      kind: "environment-image",
      resource: {
        _tag: "media-file",
        threadId: baseContext.threadId,
        path: "/Users/julius/repo/docs/diagram.svg",
        hostOnly: true,
      },
      srcFragment: "",
      svg: true,
      title: "Architecture",
      alt: "Architecture",
    });
  });

  it("resolves remote http(s), protocol-relative, and Forge-proxied image URLs", () => {
    expect(resolveMessageMedia("//cdn.example.com/photo.webp", "Photo", baseContext)).toEqual({
      kind: "direct-image",
      uri: "https://cdn.example.com/photo.webp",
      svg: false,
      title: "Photo",
      alt: "Photo",
    });

    const ghAsset =
      "https://github.com/user-attachments/assets/12345678-1234-1234-1234-1234567890ab";
    expect(resolveMessageMedia(ghAsset, "PR Shot", baseContext)).toEqual({
      kind: "direct-image",
      uri: ghAsset,
      svg: false,
      title: "PR Shot",
      alt: "PR Shot",
      forgeResource: {
        _tag: SOURCE_CONTROL_MEDIA_ASSET,
        cwd: baseContext.workspaceRoot,
        url: ghAsset,
      },
    });
  });

  it("resolves inline data:image raster and SVG URIs while blocking non-media data URIs", () => {
    const pngData = "data:image/png;base64,iVBORw0KGgo=";
    expect(resolveMessageMedia(pngData, "Inline PNG", baseContext)).toEqual({
      kind: "direct-image",
      uri: pngData,
      svg: false,
      title: "Inline PNG",
      alt: "Inline PNG",
    });

    const svgData =
      "data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E";
    expect(resolveMessageMedia(svgData, "Inline SVG", baseContext)).toEqual({
      kind: "direct-image",
      uri: svgData,
      svg: true,
      title: "Inline SVG",
      alt: "Inline SVG",
    });

    expect(resolveMessageMedia("data:text/html,<h1>x</h1>", "Blocked", baseContext)).toEqual({
      kind: "unavailable",
      alt: "Blocked",
    });
  });

  it("routes video embeds and non-media workspace file embeds appropriately", () => {
    expect(resolveMessageMedia("/tmp/recording.mp4", "Demo", baseContext)).toMatchObject({
      kind: "environment-video",
      resource: { _tag: "media-file", path: "/tmp/recording.mp4" },
    });

    expect(resolveMessageMedia("./report.pdf", "Report", baseContext)).toEqual({
      kind: "file-link",
      href: "./report.pdf",
      label: "Report",
    });

    expect(
      resolveMessageMedia("https://example.com/clip.MP3?token=1#t=2", "", baseContext),
    ).toEqual({
      kind: "file-link",
      href: "https://example.com/clip.MP3?token=1#t=2",
      label: "clip.MP3",
    });
    expect(resolveMessageMedia("//example.com/clip.wav", "Clip", baseContext)).toEqual({
      kind: "file-link",
      href: "https://example.com/clip.wav",
      label: "Clip",
    });
  });

  it("keeps extensionless workspace file embeds as file links outside the gallery", () => {
    expect(resolveMessageMedia("./Makefile", "", baseContext)).toEqual({
      kind: "file-link",
      href: "./Makefile",
      label: "Makefile",
    });
    expect(
      buildMessageImageGallery([{ alt: "Makefile", url: "./Makefile" }], baseContext).items,
    ).toEqual([]);
  });
});

describe("buildMessageImageGallery", () => {
  it("collects deduplicated gallery items across local and remote images", () => {
    const gallery = buildMessageImageGallery(
      [
        { alt: "Before", url: "/Users/julius/before.png" },
        { alt: "After", url: "https://example.com/after.png" },
        { alt: "Duplicate", url: "/Users/julius/before.png" },
      ],
      baseContext,
    );
    expect(gallery.items).toEqual([
      {
        title: "Before",
        resource: {
          _tag: "media-file",
          threadId: baseContext.threadId,
          path: "/Users/julius/before.png",
        },
      },
      { title: "After", url: "https://example.com/after.png" },
    ]);
    expect(gallery.indexByUrl.get("/Users/julius/before.png")).toBe(0);
    expect(gallery.indexByUrl.get("https://example.com/after.png")).toBe(1);
  });
});

describe("data image URI decoding", () => {
  it("decodes base64 raster data URIs and percent-encoded SVG data URIs", () => {
    const bytes = decodeDataImageUri("data:image/png;base64,SGVsbG8=");
    expect(bytes).not.toBeNull();
    expect(new TextDecoder().decode(new Uint8Array(bytes!))).toBe("Hello");

    const svg = decodeInlineSvgDataUrl(
      "data:image/svg+xml,%3Csvg%20width%3D%2210%22%20height%3D%2210%22%2F%3E",
    );
    expect(svg).toBe('<svg width="10" height="10"/>');
  });

  it("keeps literal percent signs and colours in SVG data URIs, and drops a trailing fragment", () => {
    expect(
      decodeInlineSvgDataUrl(
        `data:image/svg+xml,%3Csvg width='100%' fill='#f00'%3E%3C/svg%3E#icon`,
      ),
    ).toBe("<svg width='100%' fill='#f00'></svg>");
  });
});

it("gives decoded native callbacks precedence over another image's serialized alias", () => {
  const first = "https://example.com/p.png?q=&amp;b";
  const second = "https://example.com/p.png?q=&amp;amp;b";
  const document = nativeMarkdownDocument(
    `- Images\n  | A | B |\n  | --- | --- |\n  | ![A](${first}) | ![B](${second}) |`,
  );
  const gallery = buildMessageImageGallery(
    [
      { url: first, alt: "A" },
      { url: second, alt: "B" },
    ],
    baseContext,
    document.imageUrlByHref,
  );
  expect(gallery.items).toHaveLength(2);
  expect(gallery.indexByUrl.get(document.imageHrefByUrl.get(first) ?? "")).toBe(1);
  const canonical = extractInlineMarkdownImages(`![A](${first}) ![B](${second})`, undefined, true);
  const actualGallery = buildMessageImageGallery(canonical, baseContext, document.imageUrlByHref);
  expect(actualGallery.items).toHaveLength(2);
  expect(
    actualGallery.indexByUrl.get(
      document.canonicalImageHrefByUrl.get("https://example.com/p.png?q=&b")!,
    ),
  ).toBe(0);
  expect(actualGallery.indexByUrl.get(document.canonicalImageHrefByUrl.get(first)!)).toBe(1);
});

it("normalizes prepared protocol-relative gallery URLs before deduplication", () => {
  const relative = "//cdn.example.com/a.png";
  const absolute = "https://cdn.example.com/a.png";
  const source = `- Intro\n  | A | B |\n  | --- | --- |\n  | ![A](${relative}) | ![B](${absolute}) |`;
  const gallery = buildMessageImageGallery(
    [
      { url: relative, alt: "A" },
      { url: absolute, alt: "B" },
    ],
    baseContext,
    nativeMarkdownDocument(source).imageUrlByHref,
  );
  expect(gallery.items).toEqual([{ title: "A", url: absolute }]);
  expect(gallery.indexByUrl.get(relative)).toBe(0);
  expect(gallery.indexByUrl.get(absolute)).toBe(0);
});
