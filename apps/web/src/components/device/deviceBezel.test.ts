import { describe, expect, it } from "vite-plus/test";
import { bezelLayoutPadding, bezelScreenBorderRadius, resolveDeviceBezel } from "./deviceBezel";
import { fitDeviceFrame } from "./deviceFrameLayout";

describe("deviceBezel", () => {
  it.each([
    {
      platform: "ios" as const,
      name: "iPhone 18 Pro Max",
      aspect: 9 / 19.5,
      id: "iphone-18-pro-max",
    },
    { platform: "ios" as const, name: "iPhone 16e", aspect: 9 / 19.5, id: "iphone-14" },
    {
      platform: "ios" as const,
      name: "iPhone SE (3rd generation)",
      aspect: 9 / 16,
      id: "iphone-se",
    },
    { platform: "ios" as const, name: "iPhone Duo", aspect: 0.7, folded: false, id: "iphone-duo" },
    {
      platform: "ios" as const,
      name: "iPhone Duo",
      aspect: 0.68,
      folded: true,
      id: "iphone-duo-closed",
    },
    { platform: "ios" as const, name: "iPad Pro 13-inch (M5)", aspect: 0.75, id: "ipad-pro-13" },
    { platform: "ios" as const, name: "iPad (9th generation)", aspect: 0.75, id: "ipad-classic" },
    {
      platform: "android" as const,
      name: "Pixel_10_Pro_API_36",
      aspect: 9 / 20,
      id: "pixel-10-pro",
    },
    {
      platform: "android" as const,
      name: "Pixel 10 Pro Fold",
      aspect: 0.96,
      id: "pixel-10-pro-fold",
    },
    {
      platform: "android" as const,
      name: "Pixel 10 Pro Fold",
      aspect: 0.45,
      id: "pixel-10-pro-fold-closed",
    },
    {
      platform: "android" as const,
      name: "Galaxy S25 Ultra",
      aspect: 9 / 19.5,
      id: "galaxy-ultra",
    },
  ])("resolves $name ($platform) to $id", ({ platform, name, aspect, folded, id }) => {
    const spec = resolveDeviceBezel({
      platform,
      name,
      portraitAspect: aspect,
      ...(folded !== undefined ? { folded } : {}),
    });
    expect(spec.id).toBe(id);
  });

  it("fits outer bezel inside bounds and rotates asymmetric cover corner radii", () => {
    const duoClosed = resolveDeviceBezel({
      platform: "ios",
      name: "iPhone Duo",
      portraitAspect: 0.6873,
      folded: true,
    });
    const host = { width: 420, height: 760, rightInset: 56 };
    for (const [aspect, landscape] of [
      [0.6873, false],
      [1 / 0.6873, true],
    ] as const) {
      const pad = bezelLayoutPadding(duoClosed, landscape);
      const frame = fitDeviceFrame(aspect, host.width, host.height, host.rightInset, pad);
      expect(frame.width / frame.height).toBeCloseTo(aspect, 6);
      expect(frame.width * pad.widthScale + pad.margin * 2).toBeLessThanOrEqual(
        host.width - host.rightInset + 0.01,
      );
      expect(frame.height * pad.heightScale + pad.margin * 2).toBeLessThanOrEqual(
        host.height + 0.01,
      );
    }

    expect(bezelScreenBorderRadius(duoClosed, 100, 200, "portrait")).toBe("1px 10px 10px 1px");
    expect(bezelScreenBorderRadius(duoClosed, 200, 100, "landscape_left")).toBe(
      "1px 1px 10px 10px",
    );
    expect(bezelScreenBorderRadius(duoClosed, 200, 100, "landscape_right")).toBe(
      "10px 10px 1px 1px",
    );
  });
});
