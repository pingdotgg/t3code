import { beforeEach, describe, expect, it, vi } from "vite-plus/test";
import { PROJECT_FAVICON_MAX_DATA_URL_LENGTH } from "@t3tools/client-runtime/project-favicon-cache";

const native = vi.hoisted(() => ({
  load: vi.fn(async (_url: string, options: { maxWidth: number; maxHeight: number }) => ({
    width: options.maxWidth,
    height: options.maxHeight,
    release: vi.fn(),
  })),
  write: vi.fn(async () => {}),
  path: vi.fn(async () => "/cache/thumbnail"),
  read: vi.fn(),
  remove: vi.fn(),
}));
vi.mock("expo-image", () => ({
  Image: {
    loadAsync: native.load,
    writeToCacheAsync: native.write,
    getCachePathAsync: native.path,
  },
}));
vi.mock("expo-file-system", () => ({
  File: class {
    size = 24_000;
    base64 = native.read;
    delete = native.remove;
  },
}));

import { EnvironmentId } from "@t3tools/contracts";

import {
  downscaleProjectFavicon,
  peekProjectFaviconDataUrlSync,
  resetProjectFaviconSyncCacheForTests,
  setProjectFaviconSyncReaderForTests,
} from "./projectFaviconDatabaseCache";

const png = "iVBORw0KGgoAAAAA";
const image = { url: "https://remote/icon.png" };

beforeEach(() => {
  vi.clearAllMocks();
  resetProjectFaviconSyncCacheForTests();
  native.read.mockReset().mockResolvedValue(png);
  native.load.mockReset().mockImplementation(async (_url, { maxWidth }) => ({
    width: maxWidth,
    height: maxWidth,
    release: vi.fn(),
  }));
});

describe("mobile project icon thumbnails", () => {
  it("reduces an oversized encoding and deletes temporary thumbnail files", async () => {
    native.read.mockResolvedValueOnce(
      `iVBORw0KGgo${"a".repeat(PROJECT_FAVICON_MAX_DATA_URL_LENGTH)}`,
    );
    const thumbnail = await downscaleProjectFavicon(image, new AbortController().signal);
    expect(thumbnail).toBe(`data:image/png;base64,${png}`);
    expect(native.load.mock.calls.map(([, options]) => options.maxWidth)).toEqual([96, 48]);
    expect(native.remove).toHaveBeenCalledTimes(2);
    for (const call of native.load.mock.results)
      expect((await call.value).release).toHaveBeenCalledOnce();
  });

  it("hydrates cached project favicon data URIs synchronously once and skips invalid payloads", () => {
    const dataUrl = `data:image/png;base64,${png}`;
    const reader = vi.fn(() => [
      JSON.stringify({
        environmentId: "env-1",
        cwd: "/repo",
        faviconPath: null,
        revision: "v1",
        dataUrl,
      }),
      "not-json",
      JSON.stringify({
        environmentId: "env-1",
        cwd: "/bad",
        faviconPath: null,
        revision: "v1",
        dataUrl: "https://not-a-data-uri.example.com/icon.png",
      }),
    ]);
    setProjectFaviconSyncReaderForTests(reader);

    const environmentId = EnvironmentId.make("env-1");
    expect(peekProjectFaviconDataUrlSync({ environmentId, cwd: "/repo" })).toBe(dataUrl);
    expect(peekProjectFaviconDataUrlSync({ environmentId, cwd: "/bad" })).toBeNull();
    expect(peekProjectFaviconDataUrlSync({ environmentId, cwd: "/missing" })).toBeNull();
    expect(reader).toHaveBeenCalledTimes(1);
  });
});
