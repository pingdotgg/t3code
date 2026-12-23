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
    for (const href of [
      "./image.png",
      "./clip.mp4",
      "./report.pdf",
      "./report.docx",
      "./sound.mp3",
    ]) {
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

  it.each([
    [
      "/projects/Design%20brief.docx",
      "/projects/Design brief.docx",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ],
    [
      "~/Downloads/Budget.XLSX",
      "/home/demo/Downloads/Budget.XLSX",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ],
    ["slides.ppt", "/repo/slides.ppt", "application/vnd.ms-powerpoint"],
  ])("requests a native document download for %s", (href, path, mimeType) => {
    const tap = { ...input, readHomeDirectory: () => "/home/demo" };
    const resource = {
      _tag: "media-file",
      threadId: input.threadId,
      path,
      disposition: "attachment",
    };
    expect(resolveMarkdownMediaPreview(href, tap)).toMatchObject({
      kind: "document",
      source: { mimeType, resource, actionsSource: { resource, mimeType } },
    });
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
});
