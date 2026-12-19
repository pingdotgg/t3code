import { describe, expect, it } from "vite-plus/test";
import { bezelLayoutPadding, resolveDeviceBezel } from "./deviceBezel";
import { fitDeviceFrame } from "./deviceFrameLayout";

describe("resolveDeviceBezel", () => {
  it.each([
    {
      platform: "ios" as const,
      name: "iPhone 17 Pro",
      aspect: 9 / 19.5,
      id: "iphone-pro",
      cutout: "dynamic-island",
    },
    {
      platform: "ios" as const,
      name: "iPhone 18 Pro Max",
      aspect: 9 / 19.5,
      id: "iphone-pro-max",
      cutout: "dynamic-island",
    },
    {
      platform: "ios" as const,
      name: "iPhone 17 Air",
      aspect: 9 / 19.5,
      id: "iphone-air",
      cutout: "dynamic-island",
    },
    {
      platform: "ios" as const,
      name: "iPhone 16 Plus",
      aspect: 9 / 19.5,
      id: "iphone-island",
      cutout: "dynamic-island",
    },
    {
      platform: "ios" as const,
      name: "iPhone 14 Pro",
      aspect: 9 / 19.5,
      id: "iphone-14-pro",
      cutout: "dynamic-island",
    },
    {
      platform: "ios" as const,
      name: "iPhone 16e",
      aspect: 9 / 19.5,
      id: "iphone-notch-narrow",
      cutout: "notch-narrow",
    },
    {
      platform: "ios" as const,
      name: "iPhone 13 mini",
      aspect: 9 / 19.5,
      id: "iphone-notch-narrow",
      cutout: "notch-narrow",
    },
    {
      platform: "ios" as const,
      name: "iPhone 12 Pro",
      aspect: 9 / 19.5,
      id: "iphone-notch-wide",
      cutout: "notch-wide",
    },
    {
      platform: "ios" as const,
      name: "iPhone SE (3rd generation)",
      aspect: 9 / 16,
      id: "iphone-se",
      cutout: "classic-home",
    },
    {
      platform: "ios" as const,
      name: "iPhone Duo",
      aspect: 0.72,
      id: "iphone-duo",
      cutout: "none",
    },
    {
      platform: "ios" as const,
      name: "iPad Pro 13-inch (M5)",
      aspect: 0.75,
      id: "ipad-pro",
      cutout: "bezel-camera-landscape",
    },
    {
      platform: "ios" as const,
      name: "iPad mini (A17 Pro)",
      aspect: 0.66,
      id: "ipad-mini",
      cutout: "bezel-camera-top",
    },
    {
      platform: "ios" as const,
      name: "iPad (9th generation)",
      aspect: 0.75,
      id: "ipad-classic",
      cutout: "classic-home",
    },
    {
      platform: "android" as const,
      name: "Pixel_9_Pro_API_35",
      aspect: 9 / 20,
      id: "pixel",
      cutout: "punch-hole",
    },
    {
      platform: "android" as const,
      name: "Pixel 9 Pro Fold",
      aspect: 0.9,
      id: "pixel-fold",
      cutout: "punch-hole",
    },
    {
      platform: "android" as const,
      name: "Galaxy S25 Ultra",
      aspect: 9 / 19.5,
      id: "galaxy-ultra",
      cutout: "punch-hole",
    },
    {
      platform: "android" as const,
      name: "Galaxy S24",
      aspect: 9 / 19.5,
      id: "galaxy",
      cutout: "punch-hole",
    },
    {
      platform: "android" as const,
      name: "Galaxy Z Fold 6",
      aspect: 0.85,
      id: "android-fold",
      cutout: "punch-hole",
    },
    {
      platform: "android" as const,
      name: "Medium_Phone_API_36",
      aspect: 9 / 20,
      id: "android-phone",
      cutout: "punch-hole",
    },
    {
      platform: "android" as const,
      name: "Pixel Tablet",
      aspect: 0.625,
      id: "android-tablet",
      cutout: "bezel-camera-landscape",
    },
  ])("resolves $name ($platform) to $id", ({ platform, name, aspect, id, cutout }) => {
    const spec = resolveDeviceBezel({ platform, name, portraitAspect: aspect });
    expect(spec.id).toBe(id);
    expect(spec.cutout).toBe(cutout);
  });

  it("gives iPhone 16 Pro a recessed camera control button while iPhone 15 Pro does not", () => {
    const p16 = resolveDeviceBezel({
      platform: "ios",
      name: "iPhone 16 Pro",
      portraitAspect: 9 / 19.5,
    });
    const p15 = resolveDeviceBezel({
      platform: "ios",
      name: "iPhone 15 Pro",
      portraitAspect: 9 / 19.5,
    });
    expect(p16.buttons.some((button) => button.recessed)).toBe(true);
    expect(p15.buttons.some((button) => button.recessed)).toBe(false);
  });
});

describe("fitDeviceFrame with bezel", () => {
  it("preserves exact screen aspect ratio and keeps outer chassis inside bounds in portrait and landscape", () => {
    const se = resolveDeviceBezel({
      platform: "ios",
      name: "iPhone SE (3rd generation)",
      portraitAspect: 9 / 16,
    });
    const host = { width: 420, height: 760, rightInset: 56 };

    const portraitPad = bezelLayoutPadding(se, false);
    const portrait = fitDeviceFrame(9 / 16, host.width, host.height, host.rightInset, portraitPad);
    expect(portrait.width / portrait.height).toBeCloseTo(9 / 16, 6);
    const portraitShort = Math.min(portrait.width, portrait.height);
    expect(
      portrait.width + portraitShort * portraitPad.horizontalRatio + portraitPad.margin * 2,
    ).toBeLessThanOrEqual(host.width - host.rightInset + 0.01);
    expect(
      portrait.height + portraitShort * portraitPad.verticalRatio + portraitPad.margin * 2,
    ).toBeLessThanOrEqual(host.height + 0.01);

    const landscapePad = bezelLayoutPadding(se, true);
    const landscape = fitDeviceFrame(
      16 / 9,
      host.width,
      host.height,
      host.rightInset,
      landscapePad,
    );
    expect(landscape.width / landscape.height).toBeCloseTo(16 / 9, 6);
    const landscapeShort = Math.min(landscape.width, landscape.height);
    expect(
      landscape.width + landscapeShort * landscapePad.horizontalRatio + landscapePad.margin * 2,
    ).toBeLessThanOrEqual(host.width - host.rightInset + 0.01);
    expect(
      landscape.height + landscapeShort * landscapePad.verticalRatio + landscapePad.margin * 2,
    ).toBeLessThanOrEqual(host.height + 0.01);
  });
});
