import { assetImageCacheKey } from "@t3tools/client-runtime/state/asset-image-cache-key";
import type { AssetResource } from "@t3tools/contracts/assets";
import { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import { act, createElement } from "react";
import { createRoot } from "react-dom/client";
import { describe, expect, it, vi } from "vite-plus/test";

import {
  assetImageSource,
  canUseAttachmentDiskCache,
  normalizeCachedImageUri,
  useCachedAssetImageUri,
} from "./assetImageSource";

const environmentId = EnvironmentId.make("environment-1");
const attachmentResource: AssetResource = {
  _tag: "attachment",
  attachmentId: "thread-1-photo.jpg",
};

describe("assetImageSource", () => {
  it("caches an attachment under one key across re-signed URLs", () => {
    const first = assetImageSource(
      environmentId,
      attachmentResource,
      "https://host/api/assets/token-a/p.jpg",
    );
    const second = assetImageSource(
      environmentId,
      attachmentResource,
      "https://host/api/assets/token-b/p.jpg",
    );

    expect(first.cacheKey).toBeDefined();
    expect(second).toStrictEqual({
      uri: "https://host/api/assets/token-b/p.jpg",
      cacheKey: first.cacheKey,
    });
    expect(
      assetImageSource(
        EnvironmentId.make("environment-2"),
        attachmentResource,
        "https://other/p.jpg",
      ).cacheKey,
    ).not.toBe(first.cacheKey);
  });

  it("keys host files by the revision the server read, and by URL without one", () => {
    const resource = {
      _tag: "media-file",
      threadId: ThreadId.make("thread-1"),
      path: "docs/shot.png",
    } as const;
    const first = assetImageSource(
      environmentId,
      resource,
      "https://host/api/assets/token-a/shot.png",
      "1:2:5:1000:1000",
    );

    expect(first.cacheKey).toBeDefined();
    expect(
      assetImageSource(
        environmentId,
        resource,
        "https://host/api/assets/token-b/shot.png",
        "1:2:5:1000:1000",
      ),
    ).toStrictEqual({ uri: "https://host/api/assets/token-b/shot.png", cacheKey: first.cacheKey });
    expect(assetImageCacheKey(environmentId, resource, "1:2:5:2000:2000")).not.toBe(first.cacheKey);
    expect(
      assetImageCacheKey(environmentId, { ...resource, path: "docs/other.png" }, "1:2:5:1000:1000"),
    ).not.toBe(first.cacheKey);
    expect(
      assetImageCacheKey(EnvironmentId.make("environment-2"), resource, "1:2:5:1000:1000"),
    ).not.toBe(first.cacheKey);
    expect(
      assetImageSource(
        environmentId,
        { _tag: "draft-workspace-file", cwd: "/repo", path: "logo.png" },
        "https://host/api/assets/token-a/logo.png",
      ),
    ).toStrictEqual({ uri: "https://host/api/assets/token-a/logo.png" });
  });
});

describe("normalizeCachedImageUri", () => {
  it("adds a file:// prefix to bare paths without double-prefixing", () => {
    expect(normalizeCachedImageUri("/data/user/0/app/cache/photo.png")).toBe(
      "file:///data/user/0/app/cache/photo.png",
    );
    expect(normalizeCachedImageUri("file:///var/mobile/cache/photo.png")).toBe(
      "file:///var/mobile/cache/photo.png",
    );
    expect(normalizeCachedImageUri("")).toBeNull();
    expect(normalizeCachedImageUri(null)).toBeNull();
  });
});

describe("canUseAttachmentDiskCache", () => {
  it("stays enabled while disconnected or Loading during reconnect and drops on connected refusal", () => {
    expect(
      canUseAttachmentDiskCache(environmentId, attachmentResource, {
        _tag: "Failure",
        reason: "disconnected",
      }),
    ).toBe(true);
    expect(canUseAttachmentDiskCache(environmentId, attachmentResource, { _tag: "Loading" })).toBe(
      true,
    );
    expect(
      canUseAttachmentDiskCache(environmentId, attachmentResource, {
        _tag: "Failure",
        reason: "failed",
      }),
    ).toBe(false);
    expect(
      canUseAttachmentDiskCache(environmentId, attachmentResource, {
        _tag: "Failure",
        reason: "missing-file-access",
      }),
    ).toBe(false);
    expect(
      canUseAttachmentDiskCache(
        environmentId,
        attachmentResource,
        { _tag: "Failure", reason: "disconnected" },
        false,
      ),
    ).toBe(false);
    expect(canUseAttachmentDiskCache(environmentId, null, { _tag: "Loading" })).toBe(false);
  });
});

describe("useCachedAssetImageUri", () => {
  it("normalizes bare paths, swallows rejections, and resets stale paths across toggles", async () => {
    (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
    const observed: Array<string | null> = [];
    const lookup = vi.fn<(cacheKey: string) => Promise<string | null>>();

    function Probe(props: { readonly enabled: boolean }) {
      observed.push(
        useCachedAssetImageUri(environmentId, attachmentResource, props.enabled, lookup),
      );
      return null;
    }

    const root = createRoot(document.createElement("div"));
    try {
      lookup.mockResolvedValueOnce("/data/user/0/app/cache/img.jpg");
      await act(async () => root.render(createElement(Probe, { enabled: true })));
      expect(observed.at(-1)).toBe("file:///data/user/0/app/cache/img.jpg");

      // Going online disables the fallback and clears the cached state.
      await act(async () => root.render(createElement(Probe, { enabled: false })));
      expect(observed.at(-1)).toBeNull();

      // Re-enabling after eviction must not synchronously flash the previous path.
      let resolveSecond!: (value: string | null) => void;
      lookup.mockReturnValueOnce(
        new Promise<string | null>((resolve) => {
          resolveSecond = resolve;
        }),
      );
      observed.length = 0;
      await act(async () => root.render(createElement(Probe, { enabled: true })));
      expect(observed).toEqual([null]);
      await act(async () => {
        resolveSecond(null);
      });
      expect(observed.at(-1)).toBeNull();

      // Rejections from the native cache lookup settle to null without throwing.
      await act(async () => root.render(createElement(Probe, { enabled: false })));
      lookup.mockRejectedValueOnce(new Error("cache read failed"));
      await act(async () => root.render(createElement(Probe, { enabled: true })));
      expect(observed.at(-1)).toBeNull();
    } finally {
      act(() => root.unmount());
    }
  });
});
