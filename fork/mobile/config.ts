/**
 * The phone app's config on upstream's, in a copy that is built (fork/mobile/prepare.mjs): the existing Invincible app's
 * ids, scheme, icons, splash and version, and nothing of T3's (no Clerk, relay, Expo updates or project, domains, app
 * links, traces).
 */
import {
  ANDROID_PACKAGE,
  DISPLAY_NAME,
  IOS_BUNDLE_ID,
  IOS_SCHEME,
  LAST_SWIFT_BUILD,
  MOBILE_VERSION,
  SCHEME,
} from "../ids.ts";
import { rebrand } from "../rebrand.ts";

const T3_ID = "com.t3tools.t3code";
/** INVINCIBLE_NO_GROUP=1: no app group, so no widgets, no Live Activity and no share extension. */
const NO_GROUP = process.env.INVINCIBLE_NO_GROUP === "1";
/** Upstream's plugins for services the fork never uses. */
const DROPPED = new Set([
  "@clerk/expo",
  ...(NO_GROUP
    ? [
        "expo-widgets",
        "./plugins/withWidgetLogoAsset.cjs",
        "./plugins/withShareExtensionDisplayName.cjs",
      ]
    : []),
]);

/** A build's number is the moment it was made, UTC (yyyymmddHHMM), as the app's always were, so TestFlight's only go up. */
export function buildNumber(build = process.env.INVINCIBLE_BUILD): string {
  // Only a build nobody uploads goes without one.
  if (build === undefined) return "1";
  if (!/^\d{12}$/.test(build) || Number(build) <= LAST_SWIFT_BUILD)
    throw new Error(
      `INVINCIBLE_BUILD is the UTC minute (yyyymmddHHMM), above ${LAST_SWIFT_BUILD}; it is ${build}`,
    );
  return build;
}

/**
 * Android's version code: the build's minutes since 2026 began, UTC, as the existing app's were, so a build installs over it
 * (Android takes only a higher code). 1 for a build nobody uploads.
 */
export function versionCode(build = process.env.INVINCIBLE_BUILD): number {
  const number = buildNumber(build);
  if (number === "1") return 1;
  const [, y, mo, d, h, mi] = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})$/.exec(number)!;
  return (Date.UTC(+y!, +mo! - 1, +d!, +h!, +mi!) - Date.UTC(2026, 0, 1)) / 60_000;
}

/** As much of Expo's config as this changes (its types resolve only inside apps/mobile). */
type Plugin = string | [] | [string] | [string, any];
interface Config {
  readonly name?: string;
  readonly scheme?: string | ReadonlyArray<string>;
  readonly icon?: string;
  readonly ios?: { readonly bundleIdentifier?: string; readonly infoPlist?: Record<string, any> };
  readonly android?: {
    readonly package?: string;
    readonly versionCode?: number;
    readonly icon?: string;
    readonly adaptiveIcon?: Record<string, string>;
  };
  readonly web?: { readonly favicon?: string };
  readonly plugins?: Plugin[];
  readonly extra?: Record<string, any>;
}

/**
 * What the app's privacy manifest adds to the one Expo's template writes (React Native's reasons, which Expo merges this
 * into): the app collects nothing and tracks no one, and its user defaults are an App Group's too, which the widgets and
 * the share extension read (expo-widgets' WidgetsStorage, expo-sharing's SharingModule), not only the app's own.
 */
export const PRIVACY_MANIFEST = {
  NSPrivacyTracking: false,
  NSPrivacyTrackingDomains: [],
  NSPrivacyCollectedDataTypes: [],
  NSPrivacyAccessedAPITypes: [
    {
      NSPrivacyAccessedAPIType: "NSPrivacyAccessedAPICategoryUserDefaults",
      NSPrivacyAccessedAPITypeReasons: ["CA92.1", "1C8F.1"],
    },
  ],
} as const;

/** Every image the app is given is drawn by fork/mobile/icons.mjs, here (as Expo resolves it, from apps/mobile). */
export const ICON_DIR = "../../fork/mobile/icon/";
const icon = (name: string) => `${ICON_DIR}${name}`;
/** The adaptive icon's ground: the tile's gradient (icons.mjs), and its middle's colour where an image can't go. */
const ICON_GROUND = "#18191C";
const ICON_GROUND_IMAGE = icon("android-background.png");
const ADAPTIVE_FOREGROUND = icon("android-foreground.png");

const nameOf = (one: Plugin): string => String(Array.isArray(one) ? one[0] : one);
const optionsOf = (one: Plugin): any => (Array.isArray(one) ? one[1] : undefined);

/** Every string: T3's app id is the iPhone app's (its groups and extensions follow it), then the wording. */
function words<Value>(value: Value): Value {
  if (typeof value === "string") return rebrand(value.replaceAll(T3_ID, IOS_BUNDLE_ID)) as Value;
  if (Array.isArray(value)) return value.map(words) as Value;
  if (value !== null && typeof value === "object")
    return Object.fromEntries(
      Object.entries(value).map(([key, inner]) => [key, words(inner)]),
    ) as Value;
  return value;
}

/** Upstream's plugin that names the share extension after the app (`name`), and the fork's, which gives it the shown name. */
export const SHARE_NAME = [
  "./plugins/withShareExtensionDisplayName.cjs",
  "../../fork/mobile/share-name.cjs",
] as const;

function plugin(one: Plugin): Plugin {
  const name = nameOf(one);
  const options = optionsOf(one);
  switch (name) {
    case SHARE_NAME[0]:
      return SHARE_NAME[1];
    case "expo-sharing":
      return NO_GROUP ? [name, { ...options, ios: { enabled: false } }] : one;
    // A launch is the list's own ground, as each existing app's was: nothing on it on the iPhone, the I-beam on Android.
    // Upstream's own iPhone splash (`ios`, T3's mark as its welcome's first frame) goes.
    case "expo-splash-screen": {
      const { ios: _ios, ...rest } = options ?? {};
      return [
        name,
        {
          ...rest,
          image: icon("blank.png"),
          backgroundColor: "#fcfcfc",
          dark: { image: icon("blank.png"), backgroundColor: "#0a0a0a" },
          android: {
            image: icon("android-splash-light.png"),
            imageWidth: 288,
            dark: { image: icon("android-splash-dark.png") },
          },
        },
      ];
    }
    // A notification's small icon is the I-beam's silhouette, in the system's colour, as the existing app's was.
    case "expo-notifications": {
      const { color: _color, ...rest } = options ?? {};
      return [name, { ...rest, icon: icon("notification.png") }];
    }
    // The launcher shortcuts' icon is the launcher's.
    case "expo-quick-actions":
      return [
        name,
        {
          ...options,
          androidIcons: {
            shortcut_icon: { foregroundImage: ADAPTIVE_FOREGROUND, backgroundColor: ICON_GROUND },
          },
        },
      ];
    // Nothing asks for Face ID, so the app doesn't say it may: the plugin's own sentence would ship otherwise.
    case "expo-secure-store":
      return [name, { ...options, faceIDPermission: false }];
    // Upstream's extra pods are for its sign-in's.
    case "expo-build-properties":
      return [name, { ...options, ios: { deploymentTarget: options?.ios?.deploymentTarget } }];
    default:
      return one;
  }
}

export function withFork<C extends Config>(upstream: C): C {
  const config = words(upstream) as Config & Record<string, unknown>;
  const {
    associatedDomains: _domains,
    appleTeamId: _team,
    ...ios
  } = (config.ios ?? {}) as NonNullable<Config["ios"]> & Record<string, unknown>;
  const { owner: _owner, updates: _updates, ...rest } = config;
  const variant = config.extra?.appVariant;
  const suffix = variant === "development" ? ".dev" : variant === "preview" ? ".preview" : "";
  return {
    ...rest,
    slug: "invincible",
    scheme:
      variant === "production" || variant === undefined ? [IOS_SCHEME, SCHEME] : config.scheme,
    version: MOBILE_VERSION,
    icon: icon("light.png"),
    // No updates but the App Store's.
    updates: { enabled: false },
    ios: {
      ...ios,
      // The home screen's name. `name` stays the project's, its scheme's and the app's file's, which the builds go by.
      // App Store Connect's export question is answered here, the fork's own: HTTPS and the session's ES256 signatures
      // (T3DpopKeys.swift) are the system's crypto, for authentication.
      infoPlist: {
        ...ios.infoPlist,
        CFBundleDisplayName: DISPLAY_NAME,
        ITSAppUsesNonExemptEncryption: false,
      },
      privacyManifests: PRIVACY_MANIFEST,
      bundleIdentifier: `${IOS_BUNDLE_ID}${suffix}`,
      buildNumber: buildNumber(),
      icon: { light: icon("light.png"), dark: icon("dark.png"), tinted: icon("tinted.png") },
    },
    android: {
      ...config.android,
      package: `${ANDROID_PACKAGE}${suffix}`,
      versionCode: versionCode(),
      intentFilters: [],
      icon: icon("light.png"),
      adaptiveIcon: {
        foregroundImage: ADAPTIVE_FOREGROUND,
        backgroundImage: ICON_GROUND_IMAGE,
        monochromeImage: icon("android-monochrome.png"),
        backgroundColor: ICON_GROUND,
      },
    },
    web: { ...config.web, favicon: icon("light.png") },
    plugins: [
      "../../fork/mobile/plugin.cjs",
      ...(config.plugins ?? []).filter((one) => !DROPPED.has(nameOf(one))).map(plugin),
    ],
    extra: {
      ...(NO_GROUP ? { noGroup: true } : {}),
      appVariant: config.extra?.appVariant,
      iosPersonalTeamBuild: config.extra?.iosPersonalTeamBuild,
      relay: { url: null },
      clerk: { publishableKey: null, jwtTemplate: null },
      observability: { tracesUrl: null, tracesDataset: null, tracesToken: null },
    },
  } as unknown as C;
}
