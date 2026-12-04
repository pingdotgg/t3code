/**
 * The phone app's config on upstream's, in a copy that is built (fork/mobile/prepare.mjs): the existing Invincible app's
 * ids, scheme, icon and version, and nothing of T3's (no Clerk, relay, Expo updates or project, domains, app links, traces).
 */
import {
  ANDROID_PACKAGE,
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
  readonly ios?: { readonly bundleIdentifier?: string; readonly infoPlist?: Record<string, any> };
  readonly android?: { readonly package?: string; readonly versionCode?: number };
  readonly plugins?: Plugin[];
  readonly extra?: Record<string, any>;
}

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

function plugin(one: Plugin): Plugin {
  const name = nameOf(one);
  const options = optionsOf(one);
  switch (name) {
    case "expo-sharing":
      return NO_GROUP ? [name, { ...options, ios: { enabled: false } }] : one;
    // A launch is the list's own ground and nothing on it, as the app's was.
    case "expo-splash-screen":
      return [
        name,
        {
          ...options,
          image: "../../fork/mobile/splash.png",
          backgroundColor: "#fcfcfc",
          dark: { image: "../../fork/mobile/splash.png", backgroundColor: "#0a0a0a" },
        },
      ];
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
    // No updates but the App Store's.
    updates: { enabled: false },
    ios: {
      ...ios,
      bundleIdentifier: `${IOS_BUNDLE_ID}${suffix}`,
      buildNumber: buildNumber(),
      icon: {
        light: "../../fork/mobile/icon/light.png",
        dark: "../../fork/mobile/icon/dark.png",
        tinted: "../../fork/mobile/icon/tinted.png",
      },
    },
    android: {
      ...config.android,
      package: `${ANDROID_PACKAGE}${suffix}`,
      versionCode: versionCode(),
      intentFilters: [],
    },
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
