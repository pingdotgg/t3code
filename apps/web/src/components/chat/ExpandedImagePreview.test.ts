import { afterEach, describe, expect, it, vi } from "vite-plus/test";
import {
  AssetSourceControlMediaUrlValidationError,
  SOURCE_CONTROL_MEDIA_ASSET,
} from "@t3tools/contracts/assets";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Cause from "effect/Cause";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import {
  buildExpandedImagePreview,
  renewExpandedImageSrc,
  resolveMarkdownMediaPreview,
} from "./ExpandedImagePreview";

describe("resolveMarkdownMediaPreview", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(["gif", "mp4", "protocol-relative.gif"])(
    "authenticates a PR thumbnail's linked %s preview without a thread",
    async (extension) => {
      const protocolRelative = extension === "protocol-relative.gif";
      extension = protocolRelative ? "gif" : extension;
      vi.stubGlobal("window", { location: { protocol: "http:" } });
      const url = `https://dev.azure.com/org/project/_apis/git/repositories/repo/pullRequests/42/attachments/demo.${extension}#t=2`;
      const source = protocolRelative ? url.slice(6) : url;
      const environmentId = EnvironmentId.make("azure-environment");
      const resource = { _tag: SOURCE_CONTROL_MEDIA_ASSET, cwd: "/repo", url: url.split("#")[0] };
      const createAssetUrl = vi.fn(async () =>
        AsyncResult.success({
          relativeUrl: `/api/assets/signed/demo.${extension}`,
          expiresAt: 1000,
        }),
      );
      const preview = await resolveMarkdownMediaPreview({
        source,
        cwd: "/repo",
        environmentId,
        sourceControlMedia: true,
        httpBaseUrl: "https://remote.example/",
        createAssetUrl,
      });
      expect(createAssetUrl).toHaveBeenCalledWith({ environmentId, input: { resource } });
      expect(preview?.images[0]).toMatchObject({
        src: `https://remote.example/api/assets/signed/demo.${extension}#t=2`,
        originalUrl: source,
        ...(extension === "mp4" ? { type: "video" } : {}),
        actionsSource: { asset: { environmentId, resource } },
      });
    },
  );

  it("opens PR media directly only when the server cannot fetch its host", async () => {
    const source =
      "https://dev.azure.com/org/project/_apis/git/repositories/repo/pullRequests/42/attachments/demo.png";
    const input = {
      source,
      cwd: "/repo",
      environmentId: EnvironmentId.make("remote"),
      sourceControlMedia: true,
      httpBaseUrl: "https://remote.example",
    };
    const preview = await resolveMarkdownMediaPreview({
      ...input,
      createAssetUrl: async () =>
        AsyncResult.failure(Cause.fail(new AssetSourceControlMediaUrlValidationError({}))),
    });
    expect(preview?.images[0]?.src).toBe(source);
    expect(preview?.images[0]?.actionsSource?.asset).toBeUndefined();
    await expect(
      resolveMarkdownMediaPreview({
        ...input,
        createAssetUrl: async () => AsyncResult.failure(Cause.fail(new Error("Permission denied"))),
      }),
    ).rejects.toThrow("Permission denied");
  });

  it("does not open private PR media directly when its environment is disconnected", async () => {
    await expect(
      resolveMarkdownMediaPreview({
        source:
          "https://dev.azure.com/org/project/_apis/git/repositories/repo/pullRequests/42/attachments/demo.mp4",
        cwd: "/repo",
        sourceControlMedia: true,
        createAssetUrl: vi.fn(),
      }),
    ).rejects.toThrow("Reconnect to this environment");
  });

  it.each([
    ["t3code:", "https:"],
    ["t3code-dev:", "https:"],
    ["http:", "http:"],
    ["https:", "https:"],
  ])(
    "resolves protocol-relative media on %s without changing its source",
    async (pageProtocol, mediaProtocol) => {
      vi.stubGlobal("window", { location: { protocol: pageProtocol } });
      const source = "//cdn.example.com/recording.mp4?token=a%2FB&v=1#t=2";
      const preview = await resolveMarkdownMediaPreview({
        source,
        createAssetUrl: async () => {
          throw new Error("Remote media must not request a local asset URL.");
        },
      });

      expect(preview?.images[0]).toMatchObject({
        src: `${mediaProtocol}${source}`,
        originalUrl: source,
        actionsSource: {
          src: `${mediaProtocol}${source}`,
          reference: { kind: "url", url: source },
        },
      });
    },
  );
});

describe("renewExpandedImageSrc", () => {
  it("signs a failed image again only when that gives a different URL", async () => {
    const asset = {
      environmentId: EnvironmentId.make("remote"),
      resource: { _tag: SOURCE_CONTROL_MEDIA_ASSET, url: "https://host/a.png", cwd: "/repo" },
    } as const;
    const src = "https://remote.example/expired#t=2";
    const actionsSource = { kind: "image", name: "a.png", src } as const;
    const item = { src, name: "a.png", srcFragment: "#t=2" };
    const signed = { ...item, actionsSource: { ...actionsSource, asset } };
    const renewed = async () => "https://remote.example/renewed";
    expect(await renewExpandedImageSrc(signed, renewed)).toBe("https://remote.example/renewed#t=2");
    expect(await renewExpandedImageSrc({ ...item, actionsSource }, renewed)).toBeNull();
    expect(
      await renewExpandedImageSrc(signed, async () => "https://remote.example/expired"),
    ).toBeNull();
    expect(
      await renewExpandedImageSrc(signed, () => Promise.reject(new Error("Disconnected"))),
    ).toBeNull();
  });
});

describe("buildExpandedImagePreview", () => {
  it("keeps MIME type for stored images without a filename extension", () => {
    const preview = buildExpandedImagePreview(
      [
        {
          type: "image",
          id: "heic-1",
          name: "photo",
          mimeType: "image/heic",
          sizeBytes: 3,
          previewUrl: "blob:heic",
        },
      ],
      "heic-1",
    );
    expect(preview?.images[0]).toMatchObject({
      name: "photo",
      mimeType: "image/heic",
      src: "blob:heic",
    });
  });
});
