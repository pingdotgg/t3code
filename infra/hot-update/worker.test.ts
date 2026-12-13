import { describe, expect, it, vi } from "vite-plus/test";

import { handleRequest, type CacheLike } from "./worker.ts";

function makeMemoryCache(): CacheLike {
  const store = new Map<string, Response>();
  return {
    async match(request) {
      const hit = store.get(request.url);
      return hit ? hit.clone() : undefined;
    },
    async put(request, response) {
      store.set(request.url, response.clone());
    },
  };
}

const RUNTIME_VERSION = "01de97134d4ba58767f79950cce7c48ef4871ae5";
const RAW_MANIFEST = JSON.stringify({
  id: "11111111-2222-4333-8444-555555555555",
  createdAt: "2026-12-07T12:00:00.000Z",
  runtimeVersion: RUNTIME_VERSION,
  launchAsset: {
    hash: "abc",
    key: "bundle",
    contentType: "application/javascript",
    url: "https://github.com/uiliugang/t3code/releases/download/v0.2.3/ota-bundle.hbc",
  },
  assets: [],
  metadata: {},
  extra: {},
});
const SIGNATURE = 'sig="dGVzdC1zaWc=", keyid="main", alg="rsa-v1_5-sha256"';

describe("hot-update worker", () => {
  it("returns 200 with exact raw manifest bytes and Expo v1 headers", async () => {
    const fetchImpl = vi.spyOn(globalThis, "fetch").mockImplementation(async function (
      this: unknown,
    ) {
      expect(this === globalThis).toBe(true);
      return new Response(
        JSON.stringify({
          kind: "manifest",
          updateId: "11111111-2222-4333-8444-555555555555",
          signature: SIGNATURE,
          body: RAW_MANIFEST,
        }),
        { status: 200 },
      );
    });
    try {
      const response = await handleRequest(
        new Request("https://ota.uiliugang.site/expo/manifest", {
          headers: {
            "expo-platform": "android",
            "expo-runtime-version": RUNTIME_VERSION,
            "expo-current-update-id": "00000000-0000-4000-8000-000000000000",
          },
        }),
        {},
        undefined,
        { cache: makeMemoryCache() },
      );

      expect(response.status).toBe(200);
      expect(response.headers.get("expo-protocol-version")).toBe("1");
      expect(response.headers.get("expo-sfv-version")).toBe("0");
      expect(response.headers.get("expo-signature")).toBe(SIGNATURE);
      expect(await response.text()).toBe(RAW_MANIFEST);
      expect(fetchImpl).toHaveBeenCalledWith(
        `https://github.com/uiliugang/t3code/releases/download/hot-update-live/expo-android-${RUNTIME_VERSION}.envelope.json`,
        expect.anything(),
      );
    } finally {
      fetchImpl.mockRestore();
    }
  });

  it("returns 204 when client already runs the latest updateId or when no OTA exists", async () => {
    const cache = makeMemoryCache();
    const fetchImpl = vi
      .fn()
      .mockResolvedValueOnce(
        new Response(
          JSON.stringify({
            kind: "manifest",
            updateId: "11111111-2222-4333-8444-555555555555",
            signature: SIGNATURE,
            body: RAW_MANIFEST,
          }),
          { status: 200 },
        ),
      )
      .mockResolvedValueOnce(new Response("Not Found", { status: 404 }));

    const upToDate = await handleRequest(
      new Request("https://ota.uiliugang.site/expo/manifest", {
        headers: {
          "expo-platform": "android",
          "expo-runtime-version": RUNTIME_VERSION,
          "expo-current-update-id": "11111111-2222-4333-8444-555555555555",
        },
      }),
      {},
      undefined,
      { fetchImpl, cache },
    );
    expect(upToDate.status).toBe(204);
    expect(upToDate.headers.get("expo-protocol-version")).toBe("1");

    const missing = await handleRequest(
      new Request("https://ota.uiliugang.site/expo/manifest", {
        headers: {
          "expo-platform": "android",
          "expo-runtime-version": "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
        },
      }),
      {},
      undefined,
      { fetchImpl, cache },
    );
    expect(missing.status).toBe(204);
    expect(missing.headers.get("expo-protocol-version")).toBe("1");
  });

  it("returns signed multipart directive for rollback and 204 when already embedded", async () => {
    const directiveBody = JSON.stringify({
      type: "rollBackToEmbedded",
      parameters: { commitTime: "2026-12-07T12:00:00.000Z" },
    });
    const cache = makeMemoryCache();
    const fetchImpl = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            kind: "rollback",
            signature: SIGNATURE,
            body: directiveBody,
          }),
          { status: 200 },
        ),
    );

    const rollback = await handleRequest(
      new Request("https://ota.uiliugang.site/expo/manifest", {
        headers: {
          "expo-platform": "android",
          "expo-runtime-version": RUNTIME_VERSION,
          "expo-current-update-id": "11111111-2222-4333-8444-555555555555",
          "expo-embedded-update-id": "99999999-9999-4999-8999-999999999999",
        },
      }),
      {},
      undefined,
      { fetchImpl, cache },
    );
    expect(rollback.status).toBe(200);
    expect(rollback.headers.get("content-type")).toContain("multipart/mixed; boundary=");
    const text = await rollback.text();
    expect(text).toContain('content-disposition: form-data; name="directive"');
    expect(text).toContain(`expo-signature: ${SIGNATURE}`);
    expect(text).toContain(directiveBody);

    const alreadyEmbedded = await handleRequest(
      new Request("https://ota.uiliugang.site/expo/manifest", {
        headers: {
          "expo-platform": "android",
          "expo-runtime-version": RUNTIME_VERSION,
          "expo-current-update-id": "99999999-9999-4999-8999-999999999999",
          "expo-embedded-update-id": "99999999-9999-4999-8999-999999999999",
        },
      }),
      {},
      undefined,
      { fetchImpl, cache },
    );
    expect(alreadyEmbedded.status).toBe(204);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });

  it("rejects invalid platform or traversal runtimeVersion", async () => {
    const fetchImpl = vi.fn();
    const badPlatform = await handleRequest(
      new Request("https://ota.uiliugang.site/expo/manifest", {
        headers: { "expo-platform": "windows", "expo-runtime-version": RUNTIME_VERSION },
      }),
      {},
      undefined,
      { fetchImpl, cache: undefined },
    );
    expect(badPlatform.status).toBe(400);

    const traversal = await handleRequest(
      new Request("https://ota.uiliugang.site/expo/manifest", {
        headers: { "expo-platform": "android", "expo-runtime-version": "../secret" },
      }),
      {},
      undefined,
      { fetchImpl, cache: undefined },
    );
    expect(traversal.status).toBe(400);
    expect(fetchImpl).not.toHaveBeenCalled();
  });

  it("caches and serves /android/apk.json", async () => {
    const cache = makeMemoryCache();
    const apkManifest = JSON.stringify({
      packageName: "com.uiliugang.t3code",
      versionCode: 100002002,
      versionName: "0.2.2",
      url: "https://github.com/uiliugang/t3code/releases/download/v0.2.2/T3-Code-0.2.2-android.apk",
      sha256: "a".repeat(64),
    });
    const fetchImpl = vi.fn(async () => new Response(apkManifest, { status: 200 }));

    const first = await handleRequest(
      new Request("https://ota.uiliugang.site/android/apk.json"),
      {},
      undefined,
      { fetchImpl, cache },
    );
    const second = await handleRequest(
      new Request("https://ota.uiliugang.site/android/apk.json"),
      {},
      undefined,
      { fetchImpl, cache },
    );

    expect(first.status).toBe(200);
    expect(await first.text()).toBe(apkManifest);
    expect(second.status).toBe(200);
    expect(fetchImpl).toHaveBeenCalledTimes(1);
  });
});
