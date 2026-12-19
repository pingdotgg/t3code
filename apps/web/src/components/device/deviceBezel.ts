import type { DevicePlatform } from "@t3tools/contracts";

import galaxyUltraUrl from "./bezels/galaxy-ultra.webp?url";
import galaxyUrl from "./bezels/galaxy.webp?url";
import ipadA16Url from "./bezels/ipad-a16.webp?url";
import ipadAir11Url from "./bezels/ipad-air-11.webp?url";
import ipadAir13Url from "./bezels/ipad-air-13.webp?url";
import ipadClassicUrl from "./bezels/ipad-classic.webp?url";
import ipadMiniUrl from "./bezels/ipad-mini.webp?url";
import ipadPro11Url from "./bezels/ipad-pro-11.webp?url";
import ipadPro13Url from "./bezels/ipad-pro-13.webp?url";
import iphone12ProUrl from "./bezels/iphone-12-pro.webp?url";
import iphone13Url from "./bezels/iphone-13.webp?url";
import iphone14ProUrl from "./bezels/iphone-14-pro.webp?url";
import iphone14Url from "./bezels/iphone-14.webp?url";
import iphone16PlusUrl from "./bezels/iphone-16-plus.webp?url";
import iphone16ProMaxUrl from "./bezels/iphone-16-pro-max.webp?url";
import iphone16ProUrl from "./bezels/iphone-16-pro.webp?url";
import iphone16Url from "./bezels/iphone-16.webp?url";
import iphone17ProMaxUrl from "./bezels/iphone-17-pro-max.webp?url";
import iphone17ProUrl from "./bezels/iphone-17-pro.webp?url";
import iphone17Url from "./bezels/iphone-17.webp?url";
import iphone18ProMaxUrl from "./bezels/iphone-18-pro-max.webp?url";
import iphone18ProUrl from "./bezels/iphone-18-pro.webp?url";
import iphoneAirUrl from "./bezels/iphone-air.webp?url";
import iphoneDuoClosedUrl from "./bezels/iphone-duo-closed.webp?url";
import iphoneDuoUrl from "./bezels/iphone-duo.webp?url";
import iphoneSeUrl from "./bezels/iphone-se.webp?url";
import pixel10ProFoldClosedUrl from "./bezels/pixel-10-pro-fold-closed.webp?url";
import pixel10ProFoldUrl from "./bezels/pixel-10-pro-fold.webp?url";
import pixel10ProUrl from "./bezels/pixel-10-pro.webp?url";
import pixel10ProXlUrl from "./bezels/pixel-10-pro-xl.webp?url";
import pixel8ProUrl from "./bezels/pixel-8-pro.webp?url";
import pixel9ProFoldClosedUrl from "./bezels/pixel-9-pro-fold-closed.webp?url";
import pixel9ProFoldUrl from "./bezels/pixel-9-pro-fold.webp?url";
import pixel9ProUrl from "./bezels/pixel-9-pro.webp?url";
import pixel9ProXlUrl from "./bezels/pixel-9-pro-xl.webp?url";
import pixelTabletUrl from "./bezels/pixel-tablet.webp?url";

type DeviceBezelId =
  | "iphone-18-pro"
  | "iphone-18-pro-max"
  | "iphone-17-pro"
  | "iphone-17-pro-max"
  | "iphone-17"
  | "iphone-air"
  | "iphone-16-pro"
  | "iphone-16-pro-max"
  | "iphone-16"
  | "iphone-16-plus"
  | "iphone-duo"
  | "iphone-duo-closed"
  | "iphone-14-pro"
  | "iphone-14"
  | "iphone-13"
  | "iphone-12-pro"
  | "iphone-se"
  | "ipad-pro-13"
  | "ipad-pro-11"
  | "ipad-air-13"
  | "ipad-air-11"
  | "ipad-mini"
  | "ipad-a16"
  | "ipad-classic"
  | "pixel-10-pro"
  | "pixel-10-pro-xl"
  | "pixel-10-pro-fold"
  | "pixel-10-pro-fold-closed"
  | "pixel-9-pro"
  | "pixel-9-pro-xl"
  | "pixel-9-pro-fold"
  | "pixel-9-pro-fold-closed"
  | "pixel-8-pro"
  | "pixel-tablet"
  | "galaxy-ultra"
  | "galaxy";

/**
 * Bezel padding ratios measured directly from each portrait bezel asset's transparent
 * screen opening: `left`/`right` relative to portrait screen width, `top`/`bottom`
 * relative to portrait screen height, and `screenRadius` relative to the short edge.
 */
export interface DeviceBezelSpec {
  readonly id: DeviceBezelId;
  readonly imageUrl: string;
  readonly left: number;
  readonly right: number;
  readonly top: number;
  readonly bottom: number;
  readonly screenRadius: number;
  /** Optional larger corner radius on the non-hinge edge of folded cover screens. */
  readonly screenRadiusRight?: number;
}

const SPECS: Record<DeviceBezelId, DeviceBezelSpec> = {
  "iphone-18-pro": {
    id: "iphone-18-pro",
    imageUrl: iphone18ProUrl,
    left: 0.0464,
    right: 0.0464,
    top: 0.0183,
    bottom: 0.0179,
    screenRadius: 0.1283,
  },
  "iphone-18-pro-max": {
    id: "iphone-18-pro-max",
    imageUrl: iphone18ProMaxUrl,
    left: 0.0409,
    right: 0.0409,
    top: 0.016,
    bottom: 0.0157,
    screenRadius: 0.1204,
  },
  "iphone-17-pro": {
    id: "iphone-17-pro",
    imageUrl: iphone17ProUrl,
    left: 0.0464,
    right: 0.0464,
    top: 0.0183,
    bottom: 0.0179,
    screenRadius: 0.1297,
  },
  "iphone-17-pro-max": {
    id: "iphone-17-pro-max",
    imageUrl: iphone17ProMaxUrl,
    left: 0.0409,
    right: 0.0409,
    top: 0.016,
    bottom: 0.0157,
    screenRadius: 0.1211,
  },
  "iphone-17": {
    id: "iphone-17",
    imageUrl: iphone17Url,
    left: 0.044,
    right: 0.0431,
    top: 0.0164,
    bottom: 0.0164,
    screenRadius: 0.1311,
  },
  "iphone-air": {
    id: "iphone-air",
    imageUrl: iphoneAirUrl,
    left: 0.0437,
    right: 0.0437,
    top: 0.0172,
    bottom: 0.0168,
    screenRadius: 0.1248,
  },
  "iphone-16-pro": {
    id: "iphone-16-pro",
    imageUrl: iphone16ProUrl,
    left: 0.0423,
    right: 0.0423,
    top: 0.0168,
    bottom: 0.0168,
    screenRadius: 0.129,
  },
  "iphone-16-pro-max": {
    id: "iphone-16-pro-max",
    imageUrl: iphone16ProMaxUrl,
    left: 0.0394,
    right: 0.0394,
    top: 0.0153,
    bottom: 0.0153,
    screenRadius: 0.1178,
  },
  "iphone-16": {
    id: "iphone-16",
    imageUrl: iphone16Url,
    left: 0.0568,
    right: 0.0568,
    top: 0.0231,
    bottom: 0.0231,
    screenRadius: 0.1175,
  },
  "iphone-16-plus": {
    id: "iphone-16-plus",
    imageUrl: iphone16PlusUrl,
    left: 0.0519,
    right: 0.0519,
    top: 0.0211,
    bottom: 0.0211,
    screenRadius: 0.1081,
  },
  "iphone-duo": {
    id: "iphone-duo",
    imageUrl: iphoneDuoUrl,
    left: 0.0349,
    right: 0.0309,
    top: 0.0245,
    bottom: 0.0217,
    screenRadius: 0.0673,
  },
  "iphone-duo-closed": {
    id: "iphone-duo-closed",
    imageUrl: iphoneDuoClosedUrl,
    left: 0.05508,
    right: 0.04006,
    top: 0.02753,
    bottom: 0.0236,
    screenRadius: 0.01,
    screenRadiusRight: 0.145,
  },
  "iphone-14-pro": {
    id: "iphone-14-pro",
    imageUrl: iphone14ProUrl,
    left: 0.0577,
    right: 0.0543,
    top: 0.0227,
    bottom: 0.0227,
    screenRadius: 0.119,
  },
  "iphone-14": {
    id: "iphone-14",
    imageUrl: iphone14Url,
    left: 0.0633,
    right: 0.0556,
    top: 0.0241,
    bottom: 0.0245,
    screenRadius: 0.0894,
  },
  "iphone-13": {
    id: "iphone-13",
    imageUrl: iphone13Url,
    left: 0.0615,
    right: 0.0607,
    top: 0.0253,
    bottom: 0.0257,
    screenRadius: 0.0937,
  },
  "iphone-12-pro": {
    id: "iphone-12-pro",
    imageUrl: iphone12ProUrl,
    left: 0.0615,
    right: 0.0615,
    top: 0.0249,
    bottom: 0.0249,
    screenRadius: 0.0995,
  },
  "iphone-se": {
    id: "iphone-se",
    imageUrl: iphoneSeUrl,
    left: 0.0813,
    right: 0.08,
    top: 0.1642,
    bottom: 0.1672,
    screenRadius: 0,
  },
  "ipad-pro-13": {
    id: "ipad-pro-13",
    imageUrl: ipadPro13Url,
    left: 0.0436,
    right: 0.046,
    top: 0.0342,
    bottom: 0.0327,
    screenRadius: 0.0194,
  },
  "ipad-pro-11": {
    id: "ipad-pro-11",
    imageUrl: ipadPro11Url,
    left: 0.0546,
    right: 0.057,
    top: 0.0393,
    bottom: 0.0376,
    screenRadius: 0.0245,
  },
  "ipad-air-13": {
    id: "ipad-air-13",
    imageUrl: ipadAir13Url,
    left: 0.0469,
    right: 0.0488,
    top: 0.0366,
    bottom: 0.0351,
    screenRadius: 0.0108,
  },
  "ipad-air-11": {
    id: "ipad-air-11",
    imageUrl: ipadAir11Url,
    left: 0.0671,
    right: 0.0695,
    top: 0.0483,
    bottom: 0.0466,
    screenRadius: 0.014,
  },
  "ipad-mini": {
    id: "ipad-mini",
    imageUrl: ipadMiniUrl,
    left: 0.0615,
    right: 0.0615,
    top: 0.0428,
    bottom: 0.0406,
    screenRadius: 0.045,
  },
  "ipad-a16": {
    id: "ipad-a16",
    imageUrl: ipadA16Url,
    left: 0.0701,
    right: 0.0726,
    top: 0.0504,
    bottom: 0.0483,
    screenRadius: 0.0197,
  },
  "ipad-classic": {
    id: "ipad-classic",
    imageUrl: ipadClassicUrl,
    left: 0.0593,
    right: 0.0593,
    top: 0.1042,
    bottom: 0.1023,
    screenRadius: 0,
  },
  "pixel-10-pro": {
    id: "pixel-10-pro",
    imageUrl: pixel10ProUrl,
    left: 0.0461,
    right: 0.0555,
    top: 0.021,
    bottom: 0.0182,
    screenRadius: 0.0657,
  },
  "pixel-10-pro-xl": {
    id: "pixel-10-pro-xl",
    imageUrl: pixel10ProXlUrl,
    left: 0.0446,
    right: 0.0506,
    top: 0.0184,
    bottom: 0.0214,
    screenRadius: 0.0683,
  },
  "pixel-10-pro-fold": {
    id: "pixel-10-pro-fold",
    imageUrl: pixel10ProFoldUrl,
    left: 0.02987,
    right: 0.03035,
    top: 0.02695,
    bottom: 0.02695,
    screenRadius: 0.035,
  },
  "pixel-10-pro-fold-closed": {
    id: "pixel-10-pro-fold-closed",
    imageUrl: pixel10ProFoldClosedUrl,
    left: 0.07778,
    right: 0.06667,
    top: 0.02792,
    bottom: 0.0275,
    screenRadius: 0.059,
    screenRadiusRight: 0.105,
  },
  "pixel-9-pro": {
    id: "pixel-9-pro",
    imageUrl: pixel9ProUrl,
    left: 0.0469,
    right: 0.0531,
    top: 0.0214,
    bottom: 0.02,
    screenRadius: 0.0724,
  },
  "pixel-9-pro-xl": {
    id: "pixel-9-pro-xl",
    imageUrl: pixel9ProXlUrl,
    left: 0.0424,
    right: 0.0484,
    top: 0.0187,
    bottom: 0.0177,
    screenRadius: 0.0683,
  },
  "pixel-9-pro-fold": {
    id: "pixel-9-pro-fold",
    imageUrl: pixel9ProFoldUrl,
    left: 0.0299,
    right: 0.0318,
    top: 0.0288,
    bottom: 0.0279,
    screenRadius: 0.035,
  },
  "pixel-9-pro-fold-closed": {
    id: "pixel-9-pro-fold-closed",
    imageUrl: pixel9ProFoldClosedUrl,
    left: 0.08704,
    right: 0.05741,
    top: 0.02888,
    bottom: 0.02475,
    screenRadius: 0.059,
    screenRadiusRight: 0.105,
  },
  "pixel-8-pro": {
    id: "pixel-8-pro",
    imageUrl: pixel8ProUrl,
    left: 0.0432,
    right: 0.0498,
    top: 0.0194,
    bottom: 0.0181,
    screenRadius: 0.06,
  },
  "pixel-tablet": {
    id: "pixel-tablet",
    imageUrl: pixelTabletUrl,
    left: 0.0731,
    right: 0.075,
    top: 0.0465,
    bottom: 0.0465,
    screenRadius: 0.025,
  },
  "galaxy-ultra": {
    id: "galaxy-ultra",
    imageUrl: galaxyUltraUrl,
    left: 0.0306,
    right: 0.0389,
    top: 0.0169,
    bottom: 0.0219,
    screenRadius: 0.0643,
  },
  galaxy: {
    id: "galaxy",
    imageUrl: galaxyUrl,
    left: 0.0407,
    right: 0.0519,
    top: 0.0175,
    bottom: 0.0242,
    screenRadius: 0.074,
  },
};

function resolveIosBezel(name: string, portraitAspect: number, folded?: boolean): DeviceBezelSpec {
  if (/\bipad\b/i.test(name) || (!/\biphone\b/i.test(name) && portraitAspect >= 0.6)) {
    if (
      /\bipad\s*\((?:[5-9](?:th)?\s+generation)\)/i.test(name) ||
      /\bipad\s+mini\s*\((?:[1-5](?:st|nd|rd|th)?\s+generation)\)/i.test(name) ||
      /\bipad\s+air\s*\((?:[1-3](?:st|nd|rd)?\s+generation)\)/i.test(name)
    ) {
      return SPECS["ipad-classic"];
    }
    if (/\bipad\s+mini\b/i.test(name)) return SPECS["ipad-mini"];
    if (/\bipad\s+air\b/i.test(name)) {
      return /\b13\b|\b13\s*inch\b/i.test(name) ? SPECS["ipad-air-13"] : SPECS["ipad-air-11"];
    }
    if (/\bipad\s+pro\b/i.test(name)) {
      return /\b11\b|\b11\s*inch\b/i.test(name) ? SPECS["ipad-pro-11"] : SPECS["ipad-pro-13"];
    }
    if (/\bipad\b/i.test(name)) return SPECS["ipad-a16"];
    return SPECS["ipad-pro-13"];
  }

  if (/\biphone\s+duo\b/i.test(name)) {
    return folded ? SPECS["iphone-duo-closed"] : SPECS["iphone-duo"];
  }
  if (/\biphone\s+(?:se|6s?|7|8)\b/i.test(name)) return SPECS["iphone-se"];
  if (/\biphone\s+(?:1[89]|2\d)\s+pro\s+max\b/i.test(name)) return SPECS["iphone-18-pro-max"];
  if (/\biphone\s+(?:1[89]|2\d)\s+pro\b/i.test(name)) return SPECS["iphone-18-pro"];
  if (/\biphone\s+17\s+pro\s+max\b/i.test(name)) return SPECS["iphone-17-pro-max"];
  if (/\biphone\s+17\s+pro\b/i.test(name)) return SPECS["iphone-17-pro"];
  if (/\biphone\s+(?:(?:1[7-9]|2\d)\s+)?air\b/i.test(name)) return SPECS["iphone-air"];
  if (/\biphone\s+(?:1[7-9]|2\d)\b/i.test(name) && !/\b(?:1[6-9]|2\d)e\b/i.test(name)) {
    return SPECS["iphone-17"];
  }
  if (/\biphone\s+(?:15|16)\s+pro\s+max\b/i.test(name)) return SPECS["iphone-16-pro-max"];
  if (/\biphone\s+(?:15|16)\s+pro\b/i.test(name)) return SPECS["iphone-16-pro"];
  if (/\biphone\s+(?:1[6-9]|2\d)e\b/i.test(name)) return SPECS["iphone-14"];
  if (/\biphone\s+(?:15|16)\s+plus\b/i.test(name)) return SPECS["iphone-16-plus"];
  if (/\biphone\s+(?:15|16)\b/i.test(name)) return SPECS["iphone-16"];
  if (/\biphone\s+14\s+pro(?:\s+max)?\b/i.test(name)) return SPECS["iphone-14-pro"];
  if (/\biphone\s+14\b/i.test(name)) return SPECS["iphone-14"];
  if (/\biphone\s+13\b/i.test(name)) return SPECS["iphone-13"];
  if (/\biphone\s+(?:x|xs|xr|11|12)\b/i.test(name)) return SPECS["iphone-12-pro"];

  return SPECS["iphone-17-pro"];
}

function resolveAndroidBezel(
  name: string,
  portraitAspect: number,
  folded?: boolean,
): DeviceBezelSpec {
  const isFold = /\b(fold|foldable|resizable)\b/i.test(name);
  if (isFold) {
    const isClosed = folded ?? portraitAspect < 0.65;
    if (/\bpixel\s+1[0-9]\b/i.test(name)) {
      return isClosed ? SPECS["pixel-10-pro-fold-closed"] : SPECS["pixel-10-pro-fold"];
    }
    return isClosed ? SPECS["pixel-9-pro-fold-closed"] : SPECS["pixel-9-pro-fold"];
  }

  const isTablet =
    /\b(tablet|tab|nexus\s+(?:7|9|10))\b/i.test(name) ||
    (!/\b(phone|pixel\s+\d|galaxy\s+[sa]|flip)\b/i.test(name) && portraitAspect >= 0.6);
  if (isTablet) return SPECS["pixel-tablet"];

  if (/\bpixel\s+1[0-9]\b/i.test(name)) {
    return /\bxl\b/i.test(name) ? SPECS["pixel-10-pro-xl"] : SPECS["pixel-10-pro"];
  }
  if (/\bpixel\s+9\b/i.test(name)) {
    return /\bxl\b/i.test(name) ? SPECS["pixel-9-pro-xl"] : SPECS["pixel-9-pro"];
  }
  if (/\bpixel\b/i.test(name)) return SPECS["pixel-8-pro"];
  if (/\b(galaxy|samsung|sm\s*s\d{3})\b/i.test(name)) {
    return /\bultra\b|\bsm\s*s9[1-5]8\b/i.test(name) ? SPECS["galaxy-ultra"] : SPECS.galaxy;
  }
  return SPECS["pixel-9-pro"];
}

export function resolveDeviceBezel(options: {
  readonly platform: DevicePlatform;
  readonly name?: string;
  readonly portraitAspect: number;
  readonly folded?: boolean;
}): DeviceBezelSpec {
  const normalizedName = (options.name ?? "").replace(/[_-]+/g, " ").trim();
  return options.platform === "ios"
    ? resolveIosBezel(normalizedName, options.portraitAspect, options.folded)
    : resolveAndroidBezel(normalizedName, options.portraitAspect, options.folded);
}

export function bezelScreenBorderRadius(
  spec: DeviceBezelSpec,
  screenWidth: number,
  screenHeight: number,
  orientation:
    | "portrait"
    | "landscape_left"
    | "landscape_right"
    | "portrait_upside_down"
    | undefined,
): string | undefined {
  const shortEdge = Math.min(screenWidth, screenHeight);
  if (shortEdge <= 0) return undefined;
  const left = spec.screenRadius * shortEdge;
  const right = (spec.screenRadiusRight ?? spec.screenRadius) * shortEdge;
  if (left <= 0 && right <= 0) return undefined;
  if (left === right) return `${left}px`;
  // Corners in CSS order: top-left, top-right, bottom-right, bottom-left.
  switch (orientation) {
    case "landscape_left":
      return `${left}px ${left}px ${right}px ${right}px`;
    case "landscape_right":
      return `${right}px ${right}px ${left}px ${left}px`;
    case "portrait_upside_down":
      return `${right}px ${left}px ${left}px ${right}px`;
    case "portrait":
      return `${left}px ${right}px ${right}px ${left}px`;
    default:
      return screenWidth > screenHeight
        ? `${right}px ${right}px ${left}px ${left}px`
        : `${left}px ${right}px ${right}px ${left}px`;
  }
}

export function bezelLayoutPadding(spec: DeviceBezelSpec, landscape: boolean) {
  const scaleX = 1 + spec.left + spec.right;
  const scaleY = 1 + spec.top + spec.bottom;
  return landscape
    ? { widthScale: scaleY, heightScale: scaleX, margin: 14 }
    : { widthScale: scaleX, heightScale: scaleY, margin: 14 };
}

const STORAGE_KEY = "t3code:device-flat-frame:v1";

export function readDeviceBezelEnabled(fallback = true): boolean {
  try {
    const raw = globalThis.localStorage?.getItem(STORAGE_KEY);
    if (raw === "0" || raw === "false") return false;
    if (raw === "1" || raw === "true") return true;
  } catch {
    // Ignore storage access failures in restricted environments.
  }
  return fallback;
}

export function writeDeviceBezelEnabled(enabled: boolean): void {
  try {
    globalThis.localStorage?.setItem(STORAGE_KEY, enabled ? "1" : "0");
  } catch {
    // Ignore storage access failures in restricted environments.
  }
}
