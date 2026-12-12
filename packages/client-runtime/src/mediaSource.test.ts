import { ThreadId } from "@t3tools/contracts";
import { describe, expect, it } from "vite-plus/test";

import { resolveMediaSource } from "./mediaSource.ts";

const threadId = ThreadId.make("thread-1");

describe("resolveMediaSource", () => {
  describe("direct URLs", () => {
    it.each(["https://cdn.example.com/tone.mp3"])(
      "keeps %s out of the image and video viewer",
      (href) => {
        expect(resolveMediaSource(href, { threadId })).toBeNull();
        expect(resolveMediaSource(href, { threadId, imageEmbed: true })).toBeNull();
      },
    );

    it("keeps the authored URL and decodes the display name once", () => {
      const href = "https://cdn.example.com/clip%20one%2520%2Emp4?signature=a%2fb#t=2";
      expect(resolveMediaSource(href, { threadId })).toEqual({
        kind: "video",
        mimeType: "video/mp4",
        name: "clip one%20.mp4",
        reference: { kind: "url", url: href },
        srcFragment: "#t=2",
        access: "direct",
        uri: href,
      });
    });

    it("accepts extensionless image embeds only when asked", () => {
      const href = "https://cdn.example.com/render?id=42";
      expect(resolveMediaSource(href, { threadId })).toBeNull();
      expect(resolveMediaSource(href, { threadId, imageEmbed: true })).toMatchObject({
        kind: "image",
        mimeType: "image/*",
        name: "render",
      });
    });
  });

  describe("host paths", () => {
    it.each(["tone.wav"])("keeps workspace audio %s out of the image fallback", (path) => {
      expect(resolveMediaSource(path, { threadId, imageEmbed: true })).toBeNull();
      expect(
        resolveMediaSource("authored.wav", {
          threadId,
          imageEmbed: true,
          resolvedFilePath: path,
        }),
      ).toBeNull();
    });

    it.each([["/tmp/frame%23one.png:12", "/tmp/frame#one.png"]])(
      "resolves %s through the environment",
      (href, path) => {
        expect(resolveMediaSource(href, { threadId, workspaceRoot: "/repo" })).toEqual({
          kind: "image",
          mimeType: "image/png",
          name: path.split(/[\\/]/).at(-1),
          reference: { kind: "file", path },
          srcFragment: "",
          access: "environment",
          resource: { _tag: "media-file", threadId, path },
        });
      },
    );

    it("joins relative paths to the workspace and records the relative reference", () => {
      expect(
        resolveMediaSource("screens/logo.svg?v=2#mark", { threadId, workspaceRoot: "/repo" }),
      ).toEqual({
        kind: "image",
        mimeType: "image/svg+xml",
        name: "logo.svg",
        reference: {
          kind: "file",
          path: "/repo/screens/logo.svg",
          relativePath: "screens/logo.svg",
        },
        srcFragment: "#mark",
        access: "environment",
        resource: {
          _tag: "media-file",
          threadId,
          path: "/repo/screens/logo.svg",
          hostOnly: true,
        },
      });
    });

    it("asks the server to keep a copy only for an image in a message, not a file preview", () => {
      const resource = (message: boolean) => {
        const media = resolveMediaSource("/tmp/chart.png", { threadId, message });
        return media?.access === "environment" ? media.resource : null;
      };
      expect(resource(true)).toEqual({
        _tag: "media-file",
        threadId,
        path: "/tmp/chart.png",
        embedded: true,
      });
      expect(resource(false)).toEqual({ _tag: "media-file", threadId, path: "/tmp/chart.png" });
    });
  });
});
