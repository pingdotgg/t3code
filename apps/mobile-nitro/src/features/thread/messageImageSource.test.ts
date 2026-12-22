import {
  EnvironmentId,
  FREE_MEDIA_REPOSITORY,
  SOURCE_CONTROL_MEDIA_ASSET,
  ThreadId,
} from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { decodeDataImageUri, decodeInlineSvgDataUrl } from "../../ui/dataImageUri.ts";
import {
  buildMessageImageGallery,
  directImageKey,
  resolveMessageMedia,
} from "./messageImageSource.ts";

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
    const tapResource = {
      _tag: SOURCE_CONTROL_MEDIA_ASSET,
      cwd: baseContext.workspaceRoot,
      url: ghAsset,
    };
    expect(resolveMessageMedia(ghAsset, "PR Shot", baseContext)).toEqual({
      kind: "direct-image",
      uri: ghAsset,
      svg: false,
      title: "PR Shot",
      alt: "PR Shot",
      forgeResource: { ...tapResource, repository: FREE_MEDIA_REPOSITORY },
      tapResource,
    });
    // An opened file asks for everything at once, so nothing in it waits for a tap.
    const inFile = resolveMessageMedia(ghAsset, "", { ...baseContext, directory: "/repo/docs" });
    expect(inFile).toHaveProperty("forgeResource", tapResource);
    expect(inFile).not.toHaveProperty("tapResource");
    const oldUpload = resolveMessageMedia("https://github.com/o/r/assets/1/a", "", baseContext);
    expect("tapResource" in oldUpload && !("forgeResource" in oldUpload)).toBe(true);
    const gitLabUrl = `https://gitlab.com/o/r/uploads/${"a".repeat(32)}/shot.png`;
    const gitLab = resolveMessageMedia(gitLabUrl, "", baseContext);
    expect("forgeResource" in gitLab && !("tapResource" in gitLab)).toBe(true);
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
    });
  });

  it("keeps extensionless workspace file embeds as file links outside the gallery", () => {
    expect(resolveMessageMedia("./Makefile", "", baseContext)).toEqual({
      kind: "file-link",
      href: "./Makefile",
      label: "Makefile",
    });
    expect(
      buildMessageImageGallery([{ alt: "Makefile", url: "./Makefile" }], baseContext, () => true)
        .items,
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
      () => false,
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

  it("shows an upload in the form that has loaded, and leaves out one that waits for a tap", () => {
    const url = "https://github.com/user-attachments/assets/a";
    const full = { _tag: SOURCE_CONTROL_MEDIA_ASSET, cwd: baseContext.workspaceRoot, url };
    const free = { ...full, repository: FREE_MEDIA_REPOSITORY };
    const pages = (loaded?: typeof full) =>
      buildMessageImageGallery(
        [{ alt: "Upload", url }],
        baseContext,
        (key) =>
          loaded !== undefined && key === directImageKey({ ...baseContext, uri: url }, loaded),
      ).items;
    expect(pages()).toEqual([]);
    expect(pages(free)).toEqual([{ title: "Upload", resource: free }]);
    expect(pages(full)).toEqual([{ title: "Upload", resource: full }]);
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
