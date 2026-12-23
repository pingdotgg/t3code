import { describe, expect, it } from "vite-plus/test";

import {
  androidModelFromUserAgent,
  androidViewerIdentity,
  canBeOwnDevice,
  isOwnDevice,
  knownOwnDeviceKey,
  viewerAndroidModel,
} from "./ownDevice.ts";

const FULL_WEBVIEW =
  "Mozilla/5.0 (Linux; Android 17; Pixel 7 Build/CP3A.261005.002.A1; wv) AppleWebKit/537.36 (KHTML, like Gecko) Version/4.0 Chrome/156.0.0.0 Mobile Safari/537.36";
const REDUCED_ANDROID =
  "Mozilla/5.0 (Linux; Android 10; K) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/156.0.0.0 Mobile Safari/537.36";
const IPHONE =
  "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/15E148";

const pixel7 = { platform: "android", identity: () => androidViewerIdentity("Pixel 7") };
const emulator = {
  platform: "android",
  identity: () => androidViewerIdentity("sdk_gphone64_arm64"),
};
const simulator = {
  platform: "ios",
  identity: () => ({ physical: false, names: ["iPhone 18 Pro"] }),
};
const phone = (name: string) => ({ platform: "android", physical: true, name }) as const;
const avd = (name: string) => ({ platform: "android", physical: false, name }) as const;
const sim = (name: string) => ({ platform: "ios", physical: false, name }) as const;

describe("own device", () => {
  it("matches a physical Android phone by the viewer's model", () => {
    expect(isOwnDevice(phone("Google Pixel 7"), pixel7)).toBe(true);
    expect(isOwnDevice(phone("pixel 7"), pixel7)).toBe(true);
    expect(isOwnDevice(phone("samsung SM-X710"), pixel7)).toBe(false);
    expect(isOwnDevice(phone("Google Pixel 7 Pro"), pixel7)).toBe(false);
    expect(isOwnDevice(phone("Google Pixel 17"), pixel7)).toBe(false);
    expect(isOwnDevice(undefined, pixel7)).toBe(false);
  });

  it("matches the simulator the viewer runs in, and not another one", () => {
    expect(isOwnDevice(sim("iPhone 18 Pro"), simulator)).toBe(true);
    expect(isOwnDevice(sim("iPhone 18 Pro Max"), simulator)).toBe(false);
    expect(isOwnDevice(sim("iPad Pro 13-inch (M5)"), simulator)).toBe(false);
    expect(
      isOwnDevice(sim("iPhone 18 Pro"), {
        platform: "ios",
        identity: () => ({ physical: true, names: ["iPhone 18 Pro"] }),
      }),
    ).toBe(false);
  });

  it("cannot rule out an emulator for a viewer that runs in one", () => {
    expect(androidViewerIdentity("sdk_gphone64_arm64")?.physical).toBe(false);
    expect(androidViewerIdentity("Android SDK built for x86")?.physical).toBe(false);
    expect(androidViewerIdentity("Pixel 7")?.physical).toBe(true);
    expect(isOwnDevice(avd("Pixel_7_API_35"), emulator)).toBe(true);
    expect(isOwnDevice(phone("Google Pixel 7"), emulator)).toBe(false);
    expect(isOwnDevice(avd("Pixel_7_API_35"), pixel7)).toBe(false);
  });

  it("cannot rule out any device for a viewer that does not know its own", () => {
    const unknown = { platform: "android", identity: () => androidViewerIdentity(null) };
    expect(isOwnDevice(phone("Google Pixel 7"), unknown)).toBe(true);
    expect(isOwnDevice(avd("Pixel_7_API_35"), unknown)).toBe(true);
    expect(isOwnDevice(sim("iPhone 18 Pro"), unknown)).toBe(false);
  });

  it("reads the viewer's identity only for a device that could be it", () => {
    const unread = {
      platform: "ios",
      identity: (): never => {
        throw new Error("read");
      },
    };
    expect(isOwnDevice(phone("Google Pixel 7"), unread)).toBe(false);
    expect(isOwnDevice({ platform: "ios", physical: true, name: "iPhone 18 Pro" }, unread)).toBe(
      false,
    );
    expect(canBeOwnDevice(phone("Google Pixel 7"), "web")).toBe(false);
  });

  it("keeps what is known about a preview while a listing omits its device", () => {
    expect(knownOwnDeviceKey(null, "a", phone("Google Pixel 7"), pixel7)).toBe("a");
    expect(knownOwnDeviceKey("a", "a", undefined, pixel7)).toBe("a");
    expect(knownOwnDeviceKey(null, "b", phone("samsung SM-X710"), pixel7)).toBeNull();
    expect(knownOwnDeviceKey(null, "b", undefined, pixel7)).toBeNull();
    expect(knownOwnDeviceKey("a", "b", phone("samsung SM-X710"), pixel7)).toBe("a");
    expect(knownOwnDeviceKey("a", "a", phone("samsung SM-X710"), pixel7)).toBeNull();
  });

  it("reads the model a full Android user agent reports", () => {
    expect(androidModelFromUserAgent(FULL_WEBVIEW)).toBe("Pixel 7");
    expect(androidModelFromUserAgent(REDUCED_ANDROID)).toBeNull();
    expect(androidModelFromUserAgent(IPHONE)).toBeNull();
  });

  it("asks for client hints only when an Android user agent hides the model", async () => {
    let asked = 0;
    const userAgentData = {
      getHighEntropyValues: () => {
        asked += 1;
        return Promise.resolve({ model: "Pixel 7" });
      },
    };
    expect(await viewerAndroidModel({ userAgent: FULL_WEBVIEW, userAgentData })).toBe("Pixel 7");
    expect(await viewerAndroidModel({ userAgent: IPHONE, userAgentData })).toBeNull();
    expect(asked).toBe(0);
    expect(await viewerAndroidModel({ userAgent: REDUCED_ANDROID, userAgentData })).toBe("Pixel 7");
    expect(asked).toBe(1);
    expect(await viewerAndroidModel({ userAgent: REDUCED_ANDROID })).toBeNull();
    expect(
      await viewerAndroidModel({
        userAgent: REDUCED_ANDROID,
        userAgentData: { getHighEntropyValues: () => Promise.reject(new Error("denied")) },
      }),
    ).toBeNull();
  });
});
