import { describe, expect, it } from "vite-plus/test";

import { appLinks } from "./app-links.ts";

const firstFingerprint = Array.from({ length: 32 }, () => "ab").join(":");
const secondFingerprint = Array.from({ length: 32 }, () => "01").join(":");

describe("Avalon Flow hosted app links", () => {
  it("only advertises the production apps, accepting multiple Android signing certificates", () => {
    expect(
      appLinks({
        KIN_APPLE_TEAM_ID: "ABCDEF1234",
        KIN_ANDROID_CERT_SHA256: `${firstFingerprint}, ${secondFingerprint}, ${firstFingerprint}`,
      }),
    ).toEqual({
      "apple-app-site-association.json": {
        applinks: {
          details: [
            { appIDs: ["ABCDEF1234.com.gldroger.kin"], components: [{ "/": "/threads/*" }] },
          ],
        },
      },
      "assetlinks.json": [
        {
          relation: ["delegate_permission/common.handle_all_urls"],
          target: {
            namespace: "android_app",
            package_name: "com.gldroger.kin",
            sha256_cert_fingerprints: [firstFingerprint.toUpperCase(), secondFingerprint],
          },
        },
      ],
    });
  });

  it("makes no claim when the corresponding signing identity is missing", () => {
    expect(appLinks({})).toEqual({
      "apple-app-site-association.json": { applinks: { details: [] } },
      "assetlinks.json": [],
    });
    expect(appLinks({ KIN_APPLE_TEAM_ID: "ABCDEF1234" })["assetlinks.json"]).toEqual([]);
    expect(
      appLinks({ KIN_ANDROID_CERT_SHA256: firstFingerprint })["apple-app-site-association.json"],
    ).toEqual({ applinks: { details: [] } });
  });

  it.each(["abcdef1234", "ABCDEF123", "ABCDEF1234\n"])(
    "rejects invalid Apple team ID %j",
    (value) => {
      expect(() => appLinks({ KIN_APPLE_TEAM_ID: value })).toThrow("KIN_APPLE_TEAM_ID");
    },
  );

  it.each([
    " ",
    firstFingerprint.slice(3),
    firstFingerprint.replace("ab", "gg"),
    `${firstFingerprint},`,
  ])("rejects invalid Android fingerprint list %j", (value) => {
    expect(() => appLinks({ KIN_ANDROID_CERT_SHA256: value })).toThrow("KIN_ANDROID_CERT_SHA256");
  });
});
