import type { DevicePlatform } from "@t3tools/contracts";

type DeviceBezelId =
  | "iphone-pro"
  | "iphone-pro-max"
  | "iphone-air"
  | "iphone-island"
  | "iphone-14-pro"
  | "iphone-notch-narrow"
  | "iphone-notch-wide"
  | "iphone-se"
  | "iphone-duo"
  | "ipad-pro"
  | "ipad-mini"
  | "ipad-classic"
  | "pixel"
  | "pixel-fold"
  | "galaxy-ultra"
  | "galaxy"
  | "android-fold"
  | "android-phone"
  | "android-tablet";

type DeviceBezelCutout =
  | "dynamic-island"
  | "notch-narrow"
  | "notch-wide"
  | "classic-home"
  | "punch-hole"
  | "bezel-camera-top"
  | "bezel-camera-landscape"
  | "none";

export type DeviceBezelFinish =
  | "natural-titanium"
  | "dark-titanium"
  | "polished-titanium"
  | "silver-aluminum"
  | "midnight-aluminum"
  | "stainless-dark"
  | "graphite-aluminum";

export interface DeviceBezelButton {
  readonly edge: "left" | "right" | "top";
  /** Fractional position along the edge from top (or left for top edge), 0..1. */
  readonly start: number;
  /** Fractional length relative to the edge length. */
  readonly length: number;
  /** Optional recessed style (e.g. iPhone Camera Control). */
  readonly recessed?: boolean;
}

/**
 * All geometric dimensions are expressed as ratios of the device's physical
 * portrait screen width (short edge S), so bezels stay physically consistent
 * across panel sizes and portrait/landscape rotations.
 */
export interface DeviceBezelSpec {
  readonly id: DeviceBezelId;
  readonly finish: DeviceBezelFinish;
  readonly bezelTop: number;
  readonly bezelBottom: number;
  readonly bezelSide: number;
  readonly frameWidth: number;
  readonly screenRadius: number;
  readonly cutout: DeviceBezelCutout;
  readonly antennaBands: boolean;
  readonly buttons: ReadonlyArray<DeviceBezelButton>;
}

const IPHONE_16_PLUS_BUTTONS: ReadonlyArray<DeviceBezelButton> = [
  { edge: "left", start: 0.165, length: 0.042 },
  { edge: "left", start: 0.24, length: 0.072 },
  { edge: "left", start: 0.33, length: 0.072 },
  { edge: "right", start: 0.265, length: 0.105 },
  { edge: "right", start: 0.625, length: 0.068, recessed: true },
];

const IPHONE_ACTION_BUTTONS: ReadonlyArray<DeviceBezelButton> = [
  { edge: "left", start: 0.165, length: 0.042 },
  { edge: "left", start: 0.24, length: 0.072 },
  { edge: "left", start: 0.33, length: 0.072 },
  { edge: "right", start: 0.265, length: 0.105 },
];

const IPHONE_MUTE_BUTTONS: ReadonlyArray<DeviceBezelButton> = [
  { edge: "left", start: 0.155, length: 0.032 },
  { edge: "left", start: 0.23, length: 0.072 },
  { edge: "left", start: 0.32, length: 0.072 },
  { edge: "right", start: 0.255, length: 0.105 },
];

const IPAD_BUTTONS: ReadonlyArray<DeviceBezelButton> = [
  { edge: "top", start: 0.84, length: 0.085 },
  { edge: "right", start: 0.06, length: 0.05 },
  { edge: "right", start: 0.125, length: 0.05 },
];

const PIXEL_BUTTONS: ReadonlyArray<DeviceBezelButton> = [
  { edge: "right", start: 0.245, length: 0.062 },
  { edge: "right", start: 0.34, length: 0.125 },
];

const GALAXY_BUTTONS: ReadonlyArray<DeviceBezelButton> = [
  { edge: "right", start: 0.22, length: 0.125 },
  { edge: "right", start: 0.375, length: 0.065 },
];

const ANDROID_TABLET_BUTTONS: ReadonlyArray<DeviceBezelButton> = [
  { edge: "top", start: 0.8, length: 0.065 },
  { edge: "right", start: 0.08, length: 0.1 },
];

const SPECS: Record<DeviceBezelId, DeviceBezelSpec> = {
  "iphone-pro": {
    id: "iphone-pro",
    finish: "natural-titanium",
    bezelTop: 0.036,
    bezelBottom: 0.036,
    bezelSide: 0.034,
    frameWidth: 0.015,
    screenRadius: 0.138,
    cutout: "dynamic-island",
    antennaBands: true,
    buttons: IPHONE_16_PLUS_BUTTONS,
  },
  "iphone-pro-max": {
    id: "iphone-pro-max",
    finish: "natural-titanium",
    bezelTop: 0.032,
    bezelBottom: 0.032,
    bezelSide: 0.03,
    frameWidth: 0.014,
    screenRadius: 0.132,
    cutout: "dynamic-island",
    antennaBands: true,
    buttons: IPHONE_16_PLUS_BUTTONS,
  },
  "iphone-air": {
    id: "iphone-air",
    finish: "polished-titanium",
    bezelTop: 0.034,
    bezelBottom: 0.034,
    bezelSide: 0.032,
    frameWidth: 0.013,
    screenRadius: 0.136,
    cutout: "dynamic-island",
    antennaBands: true,
    buttons: IPHONE_16_PLUS_BUTTONS,
  },
  "iphone-island": {
    id: "iphone-island",
    finish: "midnight-aluminum",
    bezelTop: 0.042,
    bezelBottom: 0.042,
    bezelSide: 0.04,
    frameWidth: 0.015,
    screenRadius: 0.132,
    cutout: "dynamic-island",
    antennaBands: true,
    buttons: IPHONE_16_PLUS_BUTTONS,
  },
  "iphone-14-pro": {
    id: "iphone-14-pro",
    finish: "stainless-dark",
    bezelTop: 0.042,
    bezelBottom: 0.042,
    bezelSide: 0.04,
    frameWidth: 0.016,
    screenRadius: 0.134,
    cutout: "dynamic-island",
    antennaBands: true,
    buttons: IPHONE_MUTE_BUTTONS,
  },
  "iphone-notch-narrow": {
    id: "iphone-notch-narrow",
    finish: "midnight-aluminum",
    bezelTop: 0.046,
    bezelBottom: 0.046,
    bezelSide: 0.044,
    frameWidth: 0.016,
    screenRadius: 0.122,
    cutout: "notch-narrow",
    antennaBands: true,
    buttons: IPHONE_MUTE_BUTTONS,
  },
  "iphone-notch-wide": {
    id: "iphone-notch-wide",
    finish: "stainless-dark",
    bezelTop: 0.05,
    bezelBottom: 0.05,
    bezelSide: 0.048,
    frameWidth: 0.017,
    screenRadius: 0.116,
    cutout: "notch-wide",
    antennaBands: true,
    buttons: IPHONE_MUTE_BUTTONS,
  },
  "iphone-se": {
    id: "iphone-se",
    finish: "midnight-aluminum",
    bezelTop: 0.195,
    bezelBottom: 0.195,
    bezelSide: 0.055,
    frameWidth: 0.018,
    screenRadius: 0,
    cutout: "classic-home",
    antennaBands: false,
    buttons: IPHONE_MUTE_BUTTONS,
  },
  "iphone-duo": {
    id: "iphone-duo",
    finish: "polished-titanium",
    bezelTop: 0.032,
    bezelBottom: 0.032,
    bezelSide: 0.03,
    frameWidth: 0.014,
    screenRadius: 0.09,
    cutout: "none",
    antennaBands: true,
    buttons: IPHONE_ACTION_BUTTONS,
  },
  "ipad-pro": {
    id: "ipad-pro",
    finish: "dark-titanium",
    bezelTop: 0.048,
    bezelBottom: 0.048,
    bezelSide: 0.048,
    frameWidth: 0.012,
    screenRadius: 0.034,
    cutout: "bezel-camera-landscape",
    antennaBands: false,
    buttons: IPAD_BUTTONS,
  },
  "ipad-mini": {
    id: "ipad-mini",
    finish: "silver-aluminum",
    bezelTop: 0.056,
    bezelBottom: 0.056,
    bezelSide: 0.054,
    frameWidth: 0.013,
    screenRadius: 0.042,
    cutout: "bezel-camera-top",
    antennaBands: false,
    buttons: IPAD_BUTTONS,
  },
  "ipad-classic": {
    id: "ipad-classic",
    finish: "silver-aluminum",
    bezelTop: 0.115,
    bezelBottom: 0.115,
    bezelSide: 0.052,
    frameWidth: 0.013,
    screenRadius: 0,
    cutout: "classic-home",
    antennaBands: false,
    buttons: IPAD_BUTTONS,
  },
  pixel: {
    id: "pixel",
    finish: "graphite-aluminum",
    bezelTop: 0.04,
    bezelBottom: 0.044,
    bezelSide: 0.038,
    frameWidth: 0.015,
    screenRadius: 0.105,
    cutout: "punch-hole",
    antennaBands: true,
    buttons: PIXEL_BUTTONS,
  },
  "pixel-fold": {
    id: "pixel-fold",
    finish: "graphite-aluminum",
    bezelTop: 0.036,
    bezelBottom: 0.036,
    bezelSide: 0.036,
    frameWidth: 0.013,
    screenRadius: 0.055,
    cutout: "punch-hole",
    antennaBands: true,
    buttons: PIXEL_BUTTONS,
  },
  "galaxy-ultra": {
    id: "galaxy-ultra",
    finish: "natural-titanium",
    bezelTop: 0.03,
    bezelBottom: 0.034,
    bezelSide: 0.028,
    frameWidth: 0.014,
    screenRadius: 0.032,
    cutout: "punch-hole",
    antennaBands: true,
    buttons: GALAXY_BUTTONS,
  },
  galaxy: {
    id: "galaxy",
    finish: "silver-aluminum",
    bezelTop: 0.036,
    bezelBottom: 0.04,
    bezelSide: 0.034,
    frameWidth: 0.014,
    screenRadius: 0.095,
    cutout: "punch-hole",
    antennaBands: true,
    buttons: GALAXY_BUTTONS,
  },
  "android-fold": {
    id: "android-fold",
    finish: "dark-titanium",
    bezelTop: 0.034,
    bezelBottom: 0.034,
    bezelSide: 0.034,
    frameWidth: 0.013,
    screenRadius: 0.05,
    cutout: "punch-hole",
    antennaBands: true,
    buttons: GALAXY_BUTTONS,
  },
  "android-phone": {
    id: "android-phone",
    finish: "graphite-aluminum",
    bezelTop: 0.04,
    bezelBottom: 0.044,
    bezelSide: 0.038,
    frameWidth: 0.015,
    screenRadius: 0.092,
    cutout: "punch-hole",
    antennaBands: false,
    buttons: GALAXY_BUTTONS,
  },
  "android-tablet": {
    id: "android-tablet",
    finish: "graphite-aluminum",
    bezelTop: 0.052,
    bezelBottom: 0.052,
    bezelSide: 0.052,
    frameWidth: 0.012,
    screenRadius: 0.034,
    cutout: "bezel-camera-landscape",
    antennaBands: false,
    buttons: ANDROID_TABLET_BUTTONS,
  },
};

function withButtons(
  spec: DeviceBezelSpec,
  buttons: ReadonlyArray<DeviceBezelButton>,
): DeviceBezelSpec {
  return spec.buttons === buttons ? spec : { ...spec, buttons };
}

function resolveIosBezel(name: string, portraitAspect: number): DeviceBezelSpec {
  if (/\bipad\b/i.test(name) || (!/\biphone\b/i.test(name) && portraitAspect >= 0.6)) {
    if (
      /\bipad\s*\((?:[5-9](?:th)?\s+generation)\)/i.test(name) ||
      /\bipad\s+mini\s*\((?:[1-5](?:st|nd|rd|th)?\s+generation)\)/i.test(name) ||
      /\bipad\s+air\s*\((?:[1-3](?:st|nd|rd)?\s+generation)\)/i.test(name)
    ) {
      return SPECS["ipad-classic"];
    }
    if (/\bipad\s+mini\b/i.test(name)) return SPECS["ipad-mini"];
    if (/\bipad\s+pro\b|\bipad\s+air\b|\bipad\b/i.test(name)) {
      const legacyPortraitCamera =
        /\b(3rd|4th|5th)\s+generation\b/i.test(name) &&
        !/\b(m2|m3|m4|m5|10th|11th|a16)\b/i.test(name);
      return legacyPortraitCamera
        ? { ...SPECS["ipad-pro"], cutout: "bezel-camera-top" }
        : SPECS["ipad-pro"];
    }
    return SPECS["ipad-pro"];
  }

  if (/\biphone\s+duo\b/i.test(name)) return SPECS["iphone-duo"];
  if (/\biphone\s+(?:se|6s?|7|8)\b/i.test(name)) return SPECS["iphone-se"];
  if (/\biphone\s+(?:1[6-9]|2\d)e\b/i.test(name)) {
    return withButtons(SPECS["iphone-notch-narrow"], IPHONE_ACTION_BUTTONS);
  }
  if (/\biphone\s+(?:1[5-9]|2\d)\s+pro\s+max\b/i.test(name)) {
    const is15 = /\biphone\s+15\b/i.test(name);
    return is15
      ? withButtons(SPECS["iphone-pro-max"], IPHONE_ACTION_BUTTONS)
      : SPECS["iphone-pro-max"];
  }
  if (/\biphone\s+(?:1[5-9]|2\d)\s+pro\b/i.test(name)) {
    const is15 = /\biphone\s+15\b/i.test(name);
    return is15 ? withButtons(SPECS["iphone-pro"], IPHONE_ACTION_BUTTONS) : SPECS["iphone-pro"];
  }
  if (/\biphone\s+(?:(?:1[7-9]|2\d)\s+)?air\b/i.test(name)) return SPECS["iphone-air"];
  if (/\biphone\s+14\s+pro(?:\s+max)?\b/i.test(name)) {
    return /\bmax\b/i.test(name)
      ? { ...SPECS["iphone-14-pro"], bezelTop: 0.038, bezelBottom: 0.038, bezelSide: 0.036 }
      : SPECS["iphone-14-pro"];
  }
  if (/\biphone\s+(?:1[5-9]|2\d)\b/i.test(name)) {
    const is15 = /\biphone\s+15\b/i.test(name);
    return is15 ? withButtons(SPECS["iphone-island"], IPHONE_MUTE_BUTTONS) : SPECS["iphone-island"];
  }
  if (/\biphone\s+(?:13|14)\b/i.test(name)) return SPECS["iphone-notch-narrow"];
  if (/\biphone\s+(?:x|xs|xr|11|12)\b/i.test(name)) return SPECS["iphone-notch-wide"];

  return SPECS["iphone-pro"];
}

function resolveAndroidBezel(name: string, portraitAspect: number): DeviceBezelSpec {
  const isTablet =
    /\b(tablet|tab|nexus\s+(?:7|9|10))\b/i.test(name) ||
    (!/\b(phone|pixel\s+\d|galaxy\s+[sa]|fold|flip)\b/i.test(name) && portraitAspect >= 0.6);
  if (isTablet && !/\bfold\b/i.test(name)) return SPECS["android-tablet"];

  if (/\bpixel\b.*\bfold\b/i.test(name)) return SPECS["pixel-fold"];
  if (/\b(fold|foldable|resizable)\b/i.test(name)) return SPECS["android-fold"];
  if (/\bpixel\b/i.test(name)) return SPECS.pixel;
  if (/\b(galaxy|samsung|sm\s*s\d{3})\b/i.test(name)) {
    return /\bultra\b|\bsm\s*s9[1-5]8\b/i.test(name) ? SPECS["galaxy-ultra"] : SPECS.galaxy;
  }
  return SPECS["android-phone"];
}

export function resolveDeviceBezel(options: {
  readonly platform: DevicePlatform;
  readonly name?: string;
  readonly portraitAspect: number;
}): DeviceBezelSpec {
  const normalizedName = (options.name ?? "").replace(/[_-]+/g, " ").trim();
  return options.platform === "ios"
    ? resolveIosBezel(normalizedName, options.portraitAspect)
    : resolveAndroidBezel(normalizedName, options.portraitAspect);
}

export function bezelButtonProtrusion(spec: DeviceBezelSpec): number {
  return spec.buttons.length > 0 ? Math.max(0.009, spec.frameWidth * 0.65) : 0;
}

export function bezelLayoutPadding(spec: DeviceBezelSpec, landscape: boolean) {
  const buttonPad = bezelButtonProtrusion(spec);
  const hasTopButton = spec.buttons.some((button) => button.edge === "top");
  const hasLeftButton = spec.buttons.some((button) => button.edge === "left");
  const hasRightButton = spec.buttons.some((button) => button.edge === "right");
  const portraitX =
    (spec.bezelSide + spec.frameWidth) * 2 +
    (hasLeftButton ? buttonPad : 0) +
    (hasRightButton ? buttonPad : 0);
  const portraitY =
    spec.bezelTop + spec.bezelBottom + spec.frameWidth * 2 + (hasTopButton ? buttonPad : 0);
  return landscape
    ? { horizontalRatio: portraitY, verticalRatio: portraitX, margin: 14 }
    : { horizontalRatio: portraitX, verticalRatio: portraitY, margin: 14 };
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
