import { SOURCE_CONTROL_MEDIA_ASSET } from "@t3tools/contracts/assets";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { decodeDataImageUri, decodeInlineSvgDataUrl } from "../../ui/dataImageUri.ts";
import { galleryAssetUrl } from "../forge/forgeMediaSource.ts";
import {
  drawnImageUrls,
  extractInlineMarkdownImageUrls,
  markdownParts,
  rewriteInlineMarkdownImageUrls,
} from "../markdown/markdownDocument.ts";
import { buildMessageImageGallery, resolveMessageMedia } from "./messageImageSource.ts";

const baseContext = {
  environmentId: EnvironmentId.make("env-1"),
  threadId: ThreadId.make("thread-1"),
  workspaceRoot: "/Users/julius/repo",
};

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
      audio: { name: "clip.MP3", source: { uri: "https://example.com/clip.MP3?token=1#t=2" } },
    });
    expect(
      resolveMessageMedia(
        "https://example.com/o/uploads%2F2026%2Fdemo%20clip.mp3?alt=media",
        "",
        baseContext,
      ),
    ).toMatchObject({ kind: "file-link", label: "demo clip.mp3" });
    expect(resolveMessageMedia("//example.com/clip.wav", "Clip", baseContext)).toEqual({
      kind: "file-link",
      href: "https://example.com/clip.wav",
      label: "Clip",
      audio: { name: "clip.wav", source: { uri: "https://example.com/clip.wav" } },
    });
    // A saved Codex Sound clip: a thread attachment the message embeds by its host path.
    const clip = "/Users/julius/.t3/attachments/thread-1/impact.wav";
    expect(resolveMessageMedia(clip, "Impact", baseContext)).toEqual({
      kind: "file-link",
      href: clip,
      label: "Impact",
      audio: {
        name: "impact.wav",
        source: {
          resource: { _tag: "media-file", threadId: baseContext.threadId, path: clip },
          srcFragment: "",
        },
      },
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
  it("finds the page of an image the renderer drew by its signed URL", () => {
    const text = '![Before](./before.png)\n\n- <img src="./before.png">\n- ![After](./after.png)';
    const hrefs = ["./before.png", "./after.png"];
    const { indexByUrl } = buildMessageImageGallery(
      hrefs.map((url) => ({ url, alt: "" })),
      baseContext,
    );
    const signed = new Map(hrefs.map((href, page) => [href, `https://env/api/assets/${page}`]));
    const drawn = drawnImageUrls();
    for (const [href, url] of signed) drawn.set(href, url);

    const [alone, list] = markdownParts(rewriteInlineMarkdownImageUrls(text, signed));
    if (alone?.kind !== "image" || list?.kind !== "markdown") throw new Error("Expected two parts");
    const taps = [alone.image.url, ...extractInlineMarkdownImageUrls(list.text)];
    expect(taps.map((url) => indexByUrl.get(url))).toEqual([undefined, undefined, undefined]);
    expect(taps.map((url) => indexByUrl.get(drawn.written(url)))).toEqual([0, 0, 1]);

    drawn.set("./before.png", "https://env/api/assets/renewed");
    expect(drawn.written("https://env/api/assets/renewed")).toBe("./before.png");
    expect(drawn.written("https://env/api/assets/0")).toBe("https://env/api/assets/0");
  });

  it("finds the page of an img tag whose URL the renderer escaped", () => {
    const hrefs = ["https://example.org/a.png?filter=x|y", "https://example.org/b.png"];
    const text = hrefs.map((href) => `- <img src="${href}">`).join("\n");
    const { indexByUrl } = buildMessageImageGallery(
      extractInlineMarkdownImageUrls(text).map((url) => ({ url, alt: "" })),
      baseContext,
    );
    const taps = extractInlineMarkdownImageUrls(rewriteInlineMarkdownImageUrls(text, new Map()));
    expect(taps[0]).toBe("https://example.org/a.png?filter=x%7Cy");
    expect(taps.map((url) => indexByUrl.get(url))).toEqual([0, 1]);
  });

  it("keeps the direct URL of a forge image for a server that cannot sign it", () => {
    const url = "https://github.com/user-attachments/assets/before";
    const [item] = buildMessageImageGallery([{ url, alt: "" }], baseContext).items;
    if (item === undefined || !("resource" in item)) throw new Error("Expected a forge asset");
    expect(galleryAssetUrl({ _tag: "Failure" }, item.fallbackUrl)).toBe(url);
    expect(
      galleryAssetUrl({ _tag: "Failure", reason: "missing-file-access" }, item.fallbackUrl),
    ).toBeNull();
  });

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
  it("decodes base64 and percent-encoded raster data URIs and percent-encoded SVG data URIs", () => {
    const bytes = decodeDataImageUri("data:image/png;base64,SGVsbG8=");
    expect(bytes).not.toBeNull();
    expect(new TextDecoder().decode(new Uint8Array(bytes!))).toBe("Hello");

    const png = decodeDataImageUri("data:image/png,%89PNG%0D%0A%1A%0A#frag");
    expect(Array.from(new Uint8Array(png!))).toEqual([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    ]);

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
