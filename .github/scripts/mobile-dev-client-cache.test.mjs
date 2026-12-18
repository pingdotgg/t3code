import assert from "node:assert/strict";
import test from "node:test";
import {
  cacheKey,
  formatSummaryMarkdown,
  planMissingDevClients,
  probeNativeClientCache,
} from "./mobile-dev-client-cache.mjs";

const VALID_DIGEST = "a".repeat(64);
const FAKE_FINGERPRINTS = {
  "expo:android": "1".repeat(40),
  "expo:ios": "2".repeat(40),
  "nitro:android": "3".repeat(64),
  "nitro:ios": "4".repeat(64),
};

function makeResponse(status, headers = {}) {
  let cancelled = false;
  return {
    status,
    headers: new Headers(headers),
    body: {
      cancel: async () => {
        cancelled = true;
      },
    },
    get cancelled() {
      return cancelled;
    },
  };
}

test("cacheKey formats expo and nitro keys identically to mobile-native-client.ts", () => {
  assert.equal(
    cacheKey("android", "development", "x86_64", "abc"),
    "android/development-x86_64/abc",
  );
  assert.equal(cacheKey("ios", "development", null, "def"), "ios/development/def");
  assert.equal(
    cacheKey("android", "nitro-development", "x86_64", "ghi"),
    "android/nitro-development-x86_64/ghi",
  );
  assert.equal(cacheKey("ios", "nitro-development", null, "jkl"), "ios/nitro-development/jkl");
});

test("planMissingDevClients returns empty matrices when all 4 targets hit cache and cancels response bodies", async () => {
  const seenUrls = [];
  const responses = [];
  const plan = await planMissingDevClients({
    endpoint: "https://cache.example.test/projects/t3code",
    readToken: "secret-read-token",
    getFingerprint: async (app, platform) => FAKE_FINGERPRINTS[`${app}:${platform}`],
    fetchImpl: async (url, init) => {
      seenUrls.push(String(url));
      assert.equal(init.method, "GET");
      assert.equal(
        init.headers.authorization,
        `Basic ${Buffer.from("ci-reader:secret-read-token").toString("base64")}`,
      );
      const res = makeResponse(200, { "x-t3-digest": VALID_DIGEST });
      responses.push(res);
      return res;
    },
  });

  assert.deepEqual(plan.androidApps, []);
  assert.deepEqual(plan.iosApps, []);
  assert.equal(seenUrls.length, 4);
  assert.ok(
    responses.every((res) => res.cancelled),
    "every 200 response body must be cancelled",
  );
  assert.match(formatSummaryMarkdown(plan), /Skip build/);
});

test("planMissingDevClients schedules only missing platform/app targets on partial cache miss", async () => {
  const plan = await planMissingDevClients({
    endpoint: "https://cache.example.test/projects/t3code/",
    readToken: "token",
    getFingerprint: async (app, platform) => FAKE_FINGERPRINTS[`${app}:${platform}`],
    fetchImpl: async (url) => {
      if (String(url).includes("ios/nitro-development/")) {
        return makeResponse(404);
      }
      return makeResponse(200, { "x-t3-digest": VALID_DIGEST });
    },
  });

  assert.deepEqual(plan.androidApps, []);
  assert.deepEqual(plan.iosApps, ["nitro"]);
});

test("planMissingDevClients fails open when read token is absent", async () => {
  let called = false;
  const plan = await planMissingDevClients({
    endpoint: "https://cache.example.test/projects/t3code",
    readToken: "",
    getFingerprint: async () => {
      called = true;
      return "0".repeat(64);
    },
  });

  assert.equal(called, false);
  assert.deepEqual(plan.androidApps, ["expo", "nitro"]);
  assert.deepEqual(plan.iosApps, ["expo", "nitro"]);
});

test("probeNativeClientCache fails open on HTTP 500, missing digest, and network error", async () => {
  const serverErr = await probeNativeClientCache({
    endpoint: "https://cache.example.test/projects/t3code",
    key: "ios/development/abc",
    readToken: "token",
    fetchImpl: async () => makeResponse(503),
  });
  assert.deepEqual(serverErr, { cached: false, reason: "http_503" });

  const noDigest = await probeNativeClientCache({
    endpoint: "https://cache.example.test/projects/t3code",
    key: "ios/development/abc",
    readToken: "token",
    fetchImpl: async () => makeResponse(200, {}),
  });
  assert.deepEqual(noDigest, { cached: false, reason: "missing_digest" });

  const netErr = await probeNativeClientCache({
    endpoint: "https://cache.example.test/projects/t3code",
    key: "ios/development/abc",
    readToken: "token",
    fetchImpl: async () => {
      throw new Error("ECONNRESET");
    },
  });
  assert.equal(netErr.cached, false);
  assert.match(netErr.reason, /^error:ECONNRESET/);
});

test("planMissingDevClients fails open only for the app whose fingerprint computation fails", async () => {
  const plan = await planMissingDevClients({
    endpoint: "https://cache.example.test/projects/t3code",
    readToken: "token",
    getFingerprint: async (app, platform) => {
      if (app === "expo") throw new Error("expo failed");
      return FAKE_FINGERPRINTS[`${app}:${platform}`];
    },
    fetchImpl: async () => makeResponse(200, { "x-t3-digest": VALID_DIGEST }),
  });

  assert.deepEqual(plan.androidApps, ["expo"]);
  assert.deepEqual(plan.iosApps, ["expo"]);
});
