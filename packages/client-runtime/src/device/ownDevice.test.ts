import { describe, expect, it } from "vite-plus/test";

import {
  androidModelFromUserAgent,
  isOwnDevice,
  listedOwnDeviceCandidate,
  ownDeviceCandidate,
  viewerAndroidModel,
} from "./ownDevice.ts";

const PIXEL_WEBVIEW =
  "Mozilla/5.0 (Linux; Android 17; Pixel 7 Build/CP3A.261005.002.A1; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/156.0.0.0 Mobile Safari/537.36";
const ANDROID_CHROME =
  "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Mobile Safari/537.36";
const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

describe("own device", () => {
  it("offers only physical Android devices for comparison", () => {
    expect(
      ownDeviceCandidate({ platform: "android", physical: true, name: "Google Pixel 7" }),
    ).toBe("Google Pixel 7");
    expect(
      ownDeviceCandidate({ platform: "android", physical: false, name: "Pixel_7" }),
    ).toBeUndefined();
    expect(
      ownDeviceCandidate({ platform: "ios", physical: true, name: "iPhone 17" }),
    ).toBeUndefined();
    expect(ownDeviceCandidate(undefined)).toBeUndefined();
  });

  it("reads the model an Android WebView reports", () => {
    expect(androidModelFromUserAgent(PIXEL_WEBVIEW)).toBe("Pixel 7");
    expect(androidModelFromUserAgent(ANDROID_CHROME)).toBeNull();
    expect(androidModelFromUserAgent(IPHONE)).toBeNull();
  });

  it("matches the viewer's model against the listed name", () => {
    expect(isOwnDevice("Google Pixel 7", "Pixel 7")).toBe(true);
    expect(isOwnDevice("pixel 7", "Pixel 7")).toBe(true);
    expect(isOwnDevice("samsung SM-X710", "Pixel 7")).toBe(false);
    expect(isOwnDevice("Google Pixel 7 Pro", "Pixel 7")).toBe(false);
    expect(isOwnDevice("Google Pixel 17", "Pixel 7")).toBe(false);
    expect(isOwnDevice(undefined, "Pixel 7")).toBe(false);
    expect(isOwnDevice("Google Pixel 7", null)).toBe(false);
  });

  it("keeps the listed name while a listing omits the device", () => {
    const listed = listedOwnDeviceCandidate(null, "a", "samsung SM-X710");
    expect(listed).toEqual({ key: "a", name: "samsung SM-X710" });
    expect(listedOwnDeviceCandidate(listed, "a", undefined)).toBe(listed);
    expect(listedOwnDeviceCandidate(listed, "a", "samsung SM-X710")).toBe(listed);
    expect(listedOwnDeviceCandidate(listed, "a", "Google Pixel 7")).toEqual({
      key: "a",
      name: "Google Pixel 7",
    });
    expect(listedOwnDeviceCandidate(listed, "b", "Google Pixel 7")).toEqual({
      key: "b",
      name: "Google Pixel 7",
    });
    expect(listedOwnDeviceCandidate(listed, undefined, undefined)).toBe(listed);
  });

  it("asks for client hints only when an Android user agent hides the model", async () => {
    let asked = 0;
    const userAgentData = {
      getHighEntropyValues: () => {
        asked += 1;
        return Promise.resolve({ model: "Pixel 7" });
      },
    };
    expect(await viewerAndroidModel({ userAgent: PIXEL_WEBVIEW, userAgentData })).toBe("Pixel 7");
    expect(await viewerAndroidModel({ userAgent: IPHONE, userAgentData })).toBeNull();
    expect(asked).toBe(0);
    expect(await viewerAndroidModel({ userAgent: ANDROID_CHROME, userAgentData })).toBe("Pixel 7");
    expect(asked).toBe(1);
    expect(await viewerAndroidModel({ userAgent: ANDROID_CHROME })).toBeNull();
    expect(
      await viewerAndroidModel({
        userAgent: ANDROID_CHROME,
        userAgentData: { getHighEntropyValues: () => Promise.reject(new Error("denied")) },
      }),
    ).toBeNull();
  });
});
