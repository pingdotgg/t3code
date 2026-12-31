import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { describe, expect, it } from "vite-plus/test";

import { resolveMarkdownMediaPreview } from "./markdownMedia";
import { resolveMarkdownLinkPresentation } from "./markdownLinks";

const input = {
  environmentId: EnvironmentId.make("environment-1"),
  threadId: ThreadId.make("thread-1"),
  workspaceRoot: "/repo",
};

describe("resolveMarkdownMediaPreview", () => {
  it("provides extensionless image actions only for image embeds", () => {
    const href = "https://cdn.example.com/render?id=42";
    expect(resolveMarkdownMediaPreview(href, input)).toBeNull();
    expect(resolveMarkdownMediaPreview(href, { ...input, imageEmbed: true })).toMatchObject({
      kind: "image",
      source: { actionsSource: { reference: { kind: "url", url: href }, mimeType: "image/*" } },
    });
  });

  it.each(["./image.png"])("uses the draft workspace when no thread exists: %s", (href) => {
    expect(
      resolveMarkdownMediaPreview(href, { ...input, threadId: undefined })?.source,
    ).toMatchObject({
      resource: { _tag: "draft-workspace-file", cwd: "/repo", path: `/repo/${href}` },
    });
  });

  it("keeps captured host media unavailable while allowing direct media", () => {
    const captured = { ...input, captured: true };
    for (const href of ["./image.png", "./clip.mp4", "./report.pdf", "./sound.mp3"]) {
      expect(resolveMarkdownMediaPreview(href, captured)).toBeNull();
    }
    expect(resolveMarkdownMediaPreview("https://cdn.example.com/report.pdf", captured)?.kind).toBe(
      "pdf",
    );
  });

  it.each(["https://docs.example.com/guide.html"])(
    "keeps ordinary remote links in the browser: %s",
    (href) => {
      expect(resolveMarkdownMediaPreview(href, input)).toBeNull();
      expect(resolveMarkdownMediaPreview(href, { ...input, imageEmbed: true })).toMatchObject({
        kind: "image",
        source: { uri: href.startsWith("//") ? `https:${href}` : href },
      });
    },
  );

  it.each(["javascript:report.csv"])("rejects blocked document links and embeds: %s", (href) => {
    expect(resolveMarkdownMediaPreview(href, input)).toBeNull();
    expect(resolveMarkdownMediaPreview(href, { ...input, imageEmbed: true })).toBeNull();
  });

  it.each(["src/main.ts", "report.csv", "LICENSE"])(
    "routes text and table links and embeds to the file screen: %s",
    (name) => {
      for (const href of [name, "./" + name, "/tmp/" + name, "file:///tmp/" + name]) {
        for (const imageEmbed of [false, true]) {
          expect(resolveMarkdownMediaPreview(href, { ...input, imageEmbed })).toMatchObject({
            kind: "file",
            source: { name: name.split("/").at(-1) },
          });
        }
        expect(resolveMarkdownLinkPresentation(href)).toMatchObject({ kind: "file" });
      }
    },
  );

  it.each([["src/main.ts:42", "/repo/src/main.ts", 42]])(
    "keeps positioned links on the file route: %s",
    (href, path, line) => {
      expect(resolveMarkdownMediaPreview(href, input)).toBeNull();
      const presentation = resolveMarkdownLinkPresentation(href);
      expect(presentation).toMatchObject({ kind: "file", line });
      if (presentation.kind === "file") {
        expect(
          presentation.path.startsWith("/") ? presentation.path : "/repo/" + presentation.path,
        ).toBe(path);
      }
    },
  );

  it.each(["mp3"])("resolves audio embeds as audio rather than images: %s", (extension) => {
    expect(
      resolveMarkdownMediaPreview("/tmp/sound." + extension, { ...input, imageEmbed: true }),
    ).toMatchObject({
      kind: "audio",
      source: { kind: "document", resource: { _tag: "media-file" } },
    });
  });

  it("does not authorize local files without thread or draft context", () => {
    expect(
      resolveMarkdownMediaPreview("/tmp/report.pdf", {
        ...input,
        threadId: undefined,
        workspaceRoot: null,
      }),
    ).toBeNull();
    expect(resolveMarkdownMediaPreview("report.pdf", { ...input, workspaceRoot: null })).toBeNull();
  });

  it("decodes document filenames once and preserves image and video embeds", () => {
    expect(resolveMarkdownMediaPreview("/tmp/report%23one%2520.pdf", input)).toMatchObject({
      kind: "pdf",
      source: {
        name: "report#one%20.pdf",
        mimeType: "application/pdf",
        resource: { path: "/tmp/report#one%20.pdf" },
      },
    });
    expect(
      resolveMarkdownMediaPreview("/tmp/image.png", { ...input, imageEmbed: true })?.kind,
    ).toBe("image");
    expect(resolveMarkdownMediaPreview("/tmp/clip.mp4", { ...input, imageEmbed: true })?.kind).toBe(
      "video",
    );
  });

  it("routes workspace SVG links to the file screen and keeps SVG embeds as images", () => {
    for (const href of [
      "docs/diagram.svg",
      "./docs/diagram.svg",
      "/repo/docs/diagram.svg",
      "/tmp/diagram.svg",
      "file:///tmp/diagram.svg",
      "docs/DIAGRAM.SVG#layer",
    ]) {
      expect(resolveMarkdownMediaPreview(href, input)).toMatchObject({
        kind: "file",
        source: { mimeType: "image/svg+xml" },
      });
      expect(resolveMarkdownLinkPresentation(href)).toMatchObject({ kind: "file" });
      expect(resolveMarkdownMediaPreview(href, { ...input, imageEmbed: true })?.kind).toBe("image");
    }
    expect(
      resolveMarkdownMediaPreview("./docs/diagram.svg", { ...input, captured: true }),
    ).toBeNull();
  });

  it("keeps direct SVG links out of the thumbnail-only image viewer while preserving SVG embeds", () => {
    for (const href of [
      "https://cdn.example.com/diagram.svg",
      "https://cdn.example.com/diagram.svg?v=1#top",
      "data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%2F%3E",
    ]) {
      expect(resolveMarkdownMediaPreview(href, input)).toBeNull();
      expect(resolveMarkdownMediaPreview(href, { ...input, imageEmbed: true })?.kind).toBe("image");
    }
  });
});
