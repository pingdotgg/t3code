import { describe, expect, it } from "vite-plus/test";
import { bezelLayoutPadding, resolveDeviceBezel } from "./deviceBezel";
import { fitDeviceFrame } from "./deviceFrameLayout";

describe("resolveDeviceBezel", () => {
  it.each([
    { platform: "ios" as const, name: "iPhone 18 Pro", aspect: 9 / 19.5, id: "iphone-18-pro" },
    {
      platform: "ios" as const,
      name: "iPhone 18 Pro Max",
      aspect: 9 / 19.5,
      id: "iphone-18-pro-max",
    },
    { platform: "ios" as const, name: "iPhone 17 Pro", aspect: 9 / 19.5, id: "iphone-17-pro" },
    {
      platform: "ios" as const,
      name: "iPhone 17 Pro Max",
      aspect: 9 / 19.5,
      id: "iphone-17-pro-max",
    },
    { platform: "ios" as const, name: "iPhone 17", aspect: 9 / 19.5, id: "iphone-17" },
    { platform: "ios" as const, name: "iPhone Air", aspect: 9 / 19.5, id: "iphone-air" },
    { platform: "ios" as const, name: "iPhone 16 Pro", aspect: 9 / 19.5, id: "iphone-16-pro" },
    {
      platform: "ios" as const,
      name: "iPhone 16 Pro Max",
      aspect: 9 / 19.5,
      id: "iphone-16-pro-max",
    },
    { platform: "ios" as const, name: "iPhone 16 Plus", aspect: 9 / 19.5, id: "iphone-16-plus" },
    { platform: "ios" as const, name: "iPhone 16", aspect: 9 / 19.5, id: "iphone-16" },
    { platform: "ios" as const, name: "iPhone 16e", aspect: 9 / 19.5, id: "iphone-14" },
    { platform: "ios" as const, name: "iPhone 14 Pro", aspect: 9 / 19.5, id: "iphone-14-pro" },
    { platform: "ios" as const, name: "iPhone 13 mini", aspect: 9 / 19.5, id: "iphone-13" },
    { platform: "ios" as const, name: "iPhone 12 Pro", aspect: 9 / 19.5, id: "iphone-12-pro" },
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
    { platform: "ios" as const, name: "iPad Pro 11-inch (M5)", aspect: 0.69, id: "ipad-pro-11" },
    { platform: "ios" as const, name: "iPad Air 13-inch (M4)", aspect: 0.75, id: "ipad-air-13" },
    { platform: "ios" as const, name: "iPad Air 11-inch (M4)", aspect: 0.69, id: "ipad-air-11" },
    { platform: "ios" as const, name: "iPad mini (A17 Pro)", aspect: 0.65, id: "ipad-mini" },
    { platform: "ios" as const, name: "iPad (A16)", aspect: 0.69, id: "ipad-a16" },
    { platform: "ios" as const, name: "iPad (9th generation)", aspect: 0.75, id: "ipad-classic" },
    {
      platform: "android" as const,
      name: "Pixel_10_Pro_API_36",
      aspect: 9 / 20,
      id: "pixel-10-pro",
    },
    {
      platform: "android" as const,
      name: "Pixel 10 Pro XL",
      aspect: 9 / 20,
      id: "pixel-10-pro-xl",
    },
    { platform: "android" as const, name: "Pixel_9_Pro_API_35", aspect: 9 / 20, id: "pixel-9-pro" },
    { platform: "android" as const, name: "Pixel 9 Pro XL", aspect: 9 / 20, id: "pixel-9-pro-xl" },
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
      name: "Pixel 9 Pro Fold",
      aspect: 0.96,
      id: "pixel-9-pro-fold",
    },
    {
      platform: "android" as const,
      name: "Pixel 9 Pro Fold",
      aspect: 0.45,
      id: "pixel-9-pro-fold-closed",
    },
    { platform: "android" as const, name: "Pixel 8 Pro", aspect: 9 / 20, id: "pixel-8-pro" },
    { platform: "android" as const, name: "Pixel Tablet", aspect: 0.625, id: "pixel-tablet" },
    {
      platform: "android" as const,
      name: "Galaxy S25 Ultra",
      aspect: 9 / 19.5,
      id: "galaxy-ultra",
    },
    { platform: "android" as const, name: "Galaxy S24", aspect: 9 / 19.5, id: "galaxy" },
  ])("resolves $name ($platform) to $id", ({ platform, name, aspect, folded, id }) => {
    const spec = resolveDeviceBezel({
      platform,
      name,
      portraitAspect: aspect,
      ...(folded !== undefined ? { folded } : {}),
    });
    expect(spec.id).toBe(id);
    expect(spec.imageUrl).toBeTruthy();
  });
});

describe("fitDeviceFrame with real bezel", () => {
  it("preserves exact screen aspect ratio and keeps outer bezel inside bounds in portrait and landscape", () => {
    const se = resolveDeviceBezel({
      platform: "ios",
      name: "iPhone SE (3rd generation)",
      portraitAspect: 9 / 16,
    });
    const host = { width: 420, height: 760, rightInset: 56 };

    const portraitPad = bezelLayoutPadding(se, false);
    const portrait = fitDeviceFrame(9 / 16, host.width, host.height, host.rightInset, portraitPad);
    expect(portrait.width / portrait.height).toBeCloseTo(9 / 16, 6);
    expect(portrait.width * portraitPad.widthScale + portraitPad.margin * 2).toBeLessThanOrEqual(
      host.width - host.rightInset + 0.01,
    );
    expect(portrait.height * portraitPad.heightScale + portraitPad.margin * 2).toBeLessThanOrEqual(
      host.height + 0.01,
    );

    const landscapePad = bezelLayoutPadding(se, true);
    const landscape = fitDeviceFrame(
      16 / 9,
      host.width,
      host.height,
      host.rightInset,
      landscapePad,
    );
    expect(landscape.width / landscape.height).toBeCloseTo(16 / 9, 6);
    expect(landscape.width * landscapePad.widthScale + landscapePad.margin * 2).toBeLessThanOrEqual(
      host.width - host.rightInset + 0.01,
    );
    expect(
      landscape.height * landscapePad.heightScale + landscapePad.margin * 2,
    ).toBeLessThanOrEqual(host.height + 0.01);
  });
});
