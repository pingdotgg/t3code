#!/usr/bin/env node
// oxlint-disable effecttsgo/node-builtin-import -- standalone fork rebrand & conflict-recovery script
// oxlint-disable effecttsgo/global-console -- standalone CLI output

// Minimal, idempotent AK Code rebrand (--check verifies, --resolve-conflicts takes upstream then reapplies).

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import sharp from "sharp";

import { encodePngIco, WINDOWS_ICON_SIZES } from "../lib/icon-export.ts";

const REPO_ROOT = NodePath.resolve(import.meta.dirname, "../..");

/**
 * Geometric "AK" wordmark inside the exact 15.5309 37 94.3941 56.96 viewBox shared by
 * web, desktop, mobile, mobile-nitro, and all icon templates. Opposite winding on the "A"
 * counter punches cleanly under both nonzero and evenodd fill rules (SVG, Canvas, VectorDrawable).
 */
export const AK_WORDMARK_PATH =
  "M32.3 37H44.76L61.53 93H48.3L44.5 80.5H32.56L28.76 93H15.53L32.3 37ZM38.53 50.8L34.45 70.5H42.61L38.53 50.8ZM66.8 37H79.6V60.2L95.8 37H109.4L91.2 62.4L109.92 93H95.6L82.3 70.4L79.6 73.6V93H66.8V37Z";

const ANDROID_AK_WORDMARK_PATH = AK_WORDMARK_PATH.replaceAll(" ", ",");

const T3_WORDMARK_PATH_REGEX = /M33\.4509[\s,]+93V47\.56[^"']+/g;

interface TextReplacementRule {
  readonly file: string;
  readonly apply: (content: string) => string;
}

function replaceAllExact(
  content: string,
  pairs: ReadonlyArray<readonly [string | RegExp, string]>,
): string {
  let next = content;
  for (const [pattern, replacement] of pairs) {
    next =
      typeof pattern === "string"
        ? next.replaceAll(pattern, replacement)
        : next.replace(pattern, replacement);
  }
  return next;
}

const TEXT_RULES: ReadonlyArray<TextReplacementRule> = [
  // 1. Wordmark SVG paths (preserve filenames, exports, and viewBox)
  {
    file: "apps/web/src/components/t3WordmarkPath.ts",
    apply: (c) =>
      replaceAllExact(c, [
        ['/** The "T3" glyphs,', '/** The "AK" glyphs,'],
        [T3_WORDMARK_PATH_REGEX, AK_WORDMARK_PATH],
      ]),
  },
  {
    file: "apps/mobile/src/components/T3Wordmark.tsx",
    apply: (c) =>
      replaceAllExact(c, [
        ['accessibilityLabel="T3"', 'accessibilityLabel="AK"'],
        [T3_WORDMARK_PATH_REGEX, AK_WORDMARK_PATH],
      ]),
  },
  ...[
    "apps/mobile/assets/widget/T3Mark.svg",
    "apps/mobile-nitro/ios/ReactNitroWidgets/Assets.xcassets/T3Mark.imageset/T3Mark.svg",
  ].map((file) => ({
    file,
    apply: (c: string) => replaceAllExact(c, [[T3_WORDMARK_PATH_REGEX, AK_WORDMARK_PATH]]),
  })),
  ...[
    "apps/mobile-nitro/android/app/src/main/res/drawable/ic_t3_wordmark.xml",
    "apps/mobile-nitro/android/app/src/main/res/drawable/ic_launcher_foreground.xml",
    "apps/mobile-nitro/android/app/src/main/res/drawable/ic_launcher_monochrome.xml",
  ].map((file) => ({
    file,
    apply: (c: string) => replaceAllExact(c, [[T3_WORDMARK_PATH_REGEX, ANDROID_AK_WORDMARK_PATH]]),
  })),
  ...[
    "apps/mobile/modules/t3-agent-notifications/android/src/main/res/drawable/agent_activity_mark.xml",
    "apps/mobile-nitro/android/app/src/main/res/drawable/agent_activity_mark.xml",
  ].map((file) => ({
    file,
    apply: (c: string) =>
      replaceAllExact(c, [
        ["The T3 mark", "The AK mark"],
        [T3_WORDMARK_PATH_REGEX, ANDROID_AK_WORDMARK_PATH],
      ]),
  })),
  {
    file: "apps/mobile-nitro/ios/ReactNitro/Assets.xcassets/T3Wordmark.imageset/wordmark.svg",
    apply: (c) => replaceAllExact(c, [[T3_WORDMARK_PATH_REGEX, AK_WORDMARK_PATH]]),
  },
  {
    file: "assets/prod/app-icon.icon/Assets/text.svg",
    apply: (c) => replaceAllExact(c, [[T3_WORDMARK_PATH_REGEX, AK_WORDMARK_PATH]]),
  },
  {
    file: "assets/nightly/app-icon.icon/Assets/text.svg",
    apply: (c) => replaceAllExact(c, [[T3_WORDMARK_PATH_REGEX, AK_WORDMARK_PATH]]),
  },
  {
    file: "assets/dev/app-icon.icon/Assets/text.svg",
    apply: (c) => replaceAllExact(c, [[T3_WORDMARK_PATH_REGEX, AK_WORDMARK_PATH]]),
  },
  {
    file: "assets/prod/logo.svg",
    apply: (c) => replaceAllExact(c, [[T3_WORDMARK_PATH_REGEX, AK_WORDMARK_PATH]]),
  },
  ...["latest", "nightly"].map((channel) => ({
    file: `apps/desktop/resources/dmg/dmg-background-${channel}.svg`,
    apply: (c: string) =>
      replaceAllExact(c, [
        [T3_WORDMARK_PATH_REGEX, AK_WORDMARK_PATH],
        ["Drag T3 Code into Applications.", "Drag AK Code into Applications."],
      ]),
  })),

  // 2. Web display name & manifest (keep localStorage keys untouched for backwards compatibility)
  {
    file: "apps/web/src/branding.ts",
    apply: (c) =>
      replaceAllExact(c, [
        [
          'export const APP_BASE_NAME = injectedDesktopAppBranding?.baseName ?? "T3 Code";',
          'export const APP_BASE_NAME = injectedDesktopAppBranding?.baseName ?? "AK Code";',
        ],
      ]),
  },
  {
    file: "apps/web/vite.config.ts",
    apply: (c) =>
      replaceAllExact(c, [
        [
          'formatAppDisplayName({ baseName: "T3 Code", stageLabel })',
          'formatAppDisplayName({ baseName: "AK Code", stageLabel })',
        ],
      ]),
  },
  {
    file: "apps/web/index.html",
    apply: (c) =>
      replaceAllExact(c, [
        ["<title>T3 Code</title>", "<title>AK Code</title>"],
        ['aria-label="T3 Code splash screen"', 'aria-label="AK Code splash screen"'],
        ['alt="T3 Code"', 'alt="AK Code"'],
        ["T3 Code opens when it's done.", "AK Code opens when it's done."],
      ]),
  },
  {
    file: "apps/web/public/manifest.webmanifest",
    apply: (c) =>
      replaceAllExact(c, [
        ['"name": "T3 Code"', '"name": "AK Code"'],
        ['"short_name": "T3 Code"', '"short_name": "akcode"'],
      ]),
  },

  // 3. Desktop display name & package metadata (keep DesktopUserData.ts on t3code-v2 & ~/.t3!)
  {
    file: "apps/desktop/package.json",
    apply: (c) =>
      replaceAllExact(c, [['"productName": "T3 Code (Beta)"', '"productName": "AK Code (Beta)"']]),
  },
  {
    file: "apps/desktop/src/app/DesktopEnvironment.ts",
    apply: (c) =>
      replaceAllExact(c, [
        ['const APP_BASE_NAME = "T3 Code";', 'const APP_BASE_NAME = "AK Code";'],
        [
          'isDevelopment ? "com.t3tools.t3code.dev" : "com.t3tools.t3code"',
          'isDevelopment ? "com.akcode.desktop.dev" : "com.akcode.desktop"',
        ],
      ]),
  },
  {
    file: "apps/desktop/src/app/DesktopEnvironment.test.ts",
    apply: (c) =>
      replaceAllExact(c, [
        [
          'assert.equal(desktop.displayName, "T3 Code (Beta)");',
          'assert.equal(desktop.displayName, "AK Code (Beta)");',
        ],
      ]),
  },
  {
    file: "scripts/build-desktop-artifact.ts",
    apply: (c) =>
      replaceAllExact(c, [
        [
          'const DESKTOP_APP_ID = "com.t3tools.t3code";',
          'const DESKTOP_APP_ID = "com.akcode.desktop";',
        ],
        ['? "T3 Code (Nightly)"', '? "AK Code (Nightly)"'],
        [
          ': (desktopPackageJson.productName ?? "T3 Code");',
          ': (desktopPackageJson.productName ?? "AK Code");',
        ],
        [
          'artifactName: "T3-Code-${version}-${arch}.${ext}",',
          'artifactName: "AK-Code-${version}-${arch}.${ext}",',
        ],
        ['name: "T3 Code",', 'name: "AK Code",'],
        ['StartupWMClass: "com.t3tools.T3Code",', 'StartupWMClass: "com.akcode.AKCode",'],
        [
          'updateChannel === "nightly" ? "T3-Code-Nightly-${arch}.${ext}" : "T3-Code-${arch}.${ext}",',
          'updateChannel === "nightly" ? "AK-Code-Nightly-${arch}.${ext}" : "AK-Code-${arch}.${ext}",',
        ],
      ]),
  },

  {
    file: "scripts/build-desktop-artifact.test.ts",
    apply: (c) =>
      replaceAllExact(c, [
        ['      appId: "com.t3tools.t3code",', '      appId: "com.akcode.desktop",'],
        [
          '    assert.include(entitlements, "<string>ABC1234567.com.t3tools.t3code</string>");',
          '    assert.include(entitlements, "<string>ABC1234567.com.akcode.desktop</string>");',
        ],
      ]),
  },
  ...[
    "apps/mobile/src/features/connection/WelcomeRouteScreen.tsx",
    "apps/mobile/src/features/connection/ConnectionsNewRouteScreen.tsx",
    "apps/mobile/src/features/agent-awareness/remoteRegistration.ts",
    "apps/mobile/src/features/agent-awareness/remoteRegistration.test.ts",
    "apps/mobile/src/features/settings/SettingsNotificationsRouteScreen.tsx",
    "apps/mobile/src/features/settings/SettingsVoiceRouteScreen.tsx",
    "apps/mobile/src/widgets/AgentActivityWidget.tsx",
    "apps/mobile/src/widgets/agentActivityWidgetTimeline.ts",
    "apps/mobile/src/widgets/agentActivityWidgetTimeline.test.ts",
    "apps/mobile/src/widgets/SubscriptionUsage.tsx",
    "apps/mobile/src/widgets/SubscriptionUsage.android.tsx",
    "apps/mobile/src/widgets/subscriptionUsageSnapshot.ts",
    "apps/mobile/modules/t3-native-controls/ios/T3NativeControlsModule.swift",
    "apps/mobile/modules/t3-native-controls/ios/T3NativeImageViewer.swift",
    "apps/mobile-nitro/src/features/connection/WelcomeScreen.tsx",
    "apps/mobile-nitro/src/features/home/HomeScreen.tsx",
    "apps/mobile-nitro/src/features/settings/SettingsScreen.tsx",
    "apps/mobile-nitro/src/features/settings/AddEnvironmentScreen.tsx",
    "apps/mobile-nitro/src/features/settings/HomeWidgetsScreen.tsx",
    "apps/mobile-nitro/src/features/settings/NotificationsScreen.tsx",
    "apps/mobile-nitro/src/features/settings/VoiceScreens.tsx",
    "apps/mobile-nitro/src/features/notifications/pushRegistration.ts",
    "apps/mobile-nitro/src/widgets/addHomeWidget.ts",
    "apps/mobile-nitro/src/widgets/homeWidgets.ts",
    "apps/mobile-nitro/src/widgets/agentActivityWidgetTimeline.ts",
    "apps/mobile-nitro/src/widgets/agentActivityWidget.test.ts",
    "apps/mobile-nitro/src/widgets/subscriptionUsageSnapshot.ts",
    "apps/mobile-nitro/android/app/src/main/res/values/strings.xml",
    "apps/mobile-nitro/android/app/src/main/res/layout/widget_agent_activity.xml",
    "apps/mobile-nitro/android/app/src/main/res/layout/widget_subscription_usage.xml",
    "apps/mobile-nitro/android/app/src/main/java/com/t3tools/nitrotrial/AgentActivityWidgetProvider.kt",
    "apps/mobile-nitro/android/app/src/main/java/com/t3tools/nitrotrial/SubscriptionUsageWidgetProvider.kt",
    "apps/mobile-nitro/Modules/T3Platform/android/src/main/java/com/margelo/nitro/app/t3platform/T3FirebaseMessagingService.kt",
    "apps/mobile-nitro/Modules/T3UIKit/android/src/main/java/com/margelo/nitro/app/t3uikit/HybridNavigationBarItems.kt",
    "apps/mobile-nitro/ios/ReactNitro/Info.plist",
    "apps/mobile-nitro/ios/ReactNitroWidgets/AgentActivityWidget.swift",
    "apps/mobile-nitro/ios/ReactNitroWidgets/HomeWidget.swift",
    "apps/mobile-nitro/ios/ReactNitroWidgets/SubscriptionUsageWidget.swift",
  ].map((file) => ({
    file,
    apply: (c: string) =>
      c
        .replaceAll("T3 Code", "AK Code")
        .replaceAll(">T3Nitro<", ">AK Code<")
        .replaceAll('app: "T3"', 'app: "AK Code"')
        .replace(/\b(Open|in) T3(?= to |["`])/g, "$1 AK Code"),
  })),
  ...[
    "apps/mobile-nitro/Modules/T3UIKit/ios/ImageViewer.swift",
    "apps/mobile-nitro/src/ui/uikit.ts",
  ].map((file) => ({
    file,
    apply: (c: string) => c.replaceAll("Allow T3 Code", "Allow AK Code"),
  })),
  {
    file: "apps/mobile-nitro/ios/ReactNitro.xcodeproj/project.pbxproj",
    apply: (c) =>
      c
        .replaceAll('APP_DISPLAY_NAME = "T3Nitro', 'APP_DISPLAY_NAME = "AK Code')
        .replaceAll("APP_DISPLAY_NAME = T3Nitro;", 'APP_DISPLAY_NAME = "AK Code";'),
  },
  {
    file: "apps/mobile-nitro/ios/ReactNitro/AppIcon.icon/Assets/text.svg",
    apply: (c) => replaceAllExact(c, [[T3_WORDMARK_PATH_REGEX, AK_WORDMARK_PATH]]),
  },
  {
    file: "apps/mobile/app.config.ts",
    apply: (c) =>
      replaceAllExact(c, [
        ["T3 Code", "AK Code"],
        ['scheme: "t3code-dev",', 'scheme: "akcode-dev",'],
        [
          'iosBundleIdentifier: "com.t3tools.t3code.dev",',
          'iosBundleIdentifier: "com.akcode.dev",',
        ],
        ['androidPackage: "com.t3tools.t3code.dev",', 'androidPackage: "com.akcode.dev",'],
        ['scheme: "t3code-preview",', 'scheme: "akcode-preview",'],
        [
          'iosBundleIdentifier: "com.t3tools.t3code.preview",',
          'iosBundleIdentifier: "com.akcode.preview",',
        ],
        ['androidPackage: "com.t3tools.t3code.preview",', 'androidPackage: "com.akcode.preview",'],
        ['scheme: "t3code",', 'scheme: "akcode",'],
        ['iosBundleIdentifier: "com.t3tools.t3code",', 'iosBundleIdentifier: "com.akcode",'],
        ['androidPackage: "com.t3tools.t3code",', 'androidPackage: "com.akcode",'],
      ]),
  },
  {
    file: "apps/mobile/src/components/BrandMark.tsx",
    apply: (c) =>
      replaceAllExact(c, [
        [
          '          <Text className="text-lg font-t3-bold tracking-[-0.4px] text-foreground">T3 Code</Text>',
          '          {/* oxlint-disable-next-line t3code/no-untranslated-copy -- product brand name */}\n          <Text className="text-lg font-t3-bold tracking-[-0.4px] text-foreground">AK Code</Text>',
        ],
      ]),
  },
  {
    file: "apps/mobile-nitro/android/app/build.gradle.kts",
    // Keep namespace = "com.t3tools.nitrotrial" so Kotlin imports never churn on upstream merge.
    apply: (c) =>
      replaceAllExact(c, [
        ['applicationId = "com.t3tools.nitrotrial"', 'applicationId = "com.akcode.nitro"'],
      ]),
  },
  // 5. Fork release scripts (AK-Code-* artifacts & com.akcode.* badging checks)
  {
    file: "scripts/fork/dmg.ts",
    apply: (c) =>
      replaceAllExact(c, [
        [
          "path.join(output, `T3-Code-${version}-${arch}`)",
          "path.join(output, `AK-Code-${version}-${arch}`)",
        ],
      ]),
  },
  {
    file: "scripts/fork/desktop.ts",
    apply: (c) =>
      replaceAllExact(c, [
        [
          "path.join(output, `T3-Code-${version}-x86_64.AppImage`)",
          "path.join(output, `AK-Code-${version}-x86_64.AppImage`)",
        ],
        [
          "path.join(output, `T3-Code-${version}-${platformName}-${arch}.zip`)",
          "path.join(output, `AK-Code-${version}-${platformName}-${arch}.zip`)",
        ],
      ]),
  },
  {
    file: "scripts/fork/android.ts",
    apply: (c) =>
      replaceAllExact(c, [
        [
          "`name='com.t3tools.t3code.preview' versionCode='${versionCode}' versionName='${version}'`",
          "`name='com.akcode.preview' versionCode='${versionCode}' versionName='${version}'`",
        ],
        ["!manifest.includes('\"t3code-preview\"')", "!manifest.includes('\"akcode-preview\"')"],
        [
          "path.join(output, `T3-Code-Preview-${version}-android.apk`)",
          "path.join(output, `AK-Code-Preview-${version}-android.apk`)",
        ],
      ]),
  },
  {
    file: "scripts/fork/nitro.ts",
    apply: (c) =>
      replaceAllExact(c, [
        [
          "`name='com.t3tools.nitrotrial' versionCode='${versionCode}' versionName='${version}'`",
          "`name='com.akcode.nitro' versionCode='${versionCode}' versionName='${version}'`",
        ],
        [
          "!badging.includes(\"application-label:'T3 Code'\")",
          "!badging.includes(\"application-label:'AK Code'\")",
        ],
        [
          "path.resolve(output, `T3-Code-Nitro-${version}-android.apk`)",
          "path.resolve(output, `AK-Code-Nitro-${version}-android.apk`)",
        ],
      ]),
  },
  {
    file: "scripts/fork/release.ts",
    apply: (c) =>
      replaceAllExact(c, [
        [
          "`T3 Code ${version} (${commit.slice(0, 10)})",
          "`AK Code ${version} (${commit.slice(0, 10)})",
        ],
        [
          "path.join(staging, `T3-Code-${version}-web.tar.gz`)",
          "path.join(staging, `AK-Code-${version}-web.tar.gz`)",
        ],
      ]),
  },
  {
    file: "scripts/fork/t3-fork",
    apply: (c) =>
      replaceAllExact(c, [
        [
          '      app="${app%/}/Contents/MacOS/T3 Code"\n      if [ -x "$app (Beta)" ]; then app="$app (Beta)"; fi ;;',
          '      if [ -x "${app%/}/Contents/MacOS/AK Code (Beta)" ]; then\n        app="${app%/}/Contents/MacOS/AK Code (Beta)"\n      elif [ -x "${app%/}/Contents/MacOS/AK Code" ]; then\n        app="${app%/}/Contents/MacOS/AK Code"\n      elif [ -x "${app%/}/Contents/MacOS/T3 Code (Beta)" ]; then\n        app="${app%/}/Contents/MacOS/T3 Code (Beta)"\n      else\n        app="${app%/}/Contents/MacOS/T3 Code"\n      fi ;;',
        ],
        [
          "fail 'Pass an executable AppImage or T3 Code.app.'",
          "fail 'Pass an executable AppImage or AK Code.app.'",
        ],
      ]),
  },
];

function prodIconSvg(size: number, rounded: boolean): string {
  const rx = rounded ? 24 : 0;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 128 128" fill="none">
  <defs>
    <linearGradient id="bg" x1="12" y1="6" x2="116" y2="124" gradientUnits="userSpaceOnUse">
      <stop stop-color="#17171B"/>
      <stop offset="1" stop-color="#050507"/>
    </linearGradient>
    <radialGradient id="sheen" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(28 18) rotate(45) scale(110)">
      <stop stop-color="#FFFFFF" stop-opacity="0.11"/>
      <stop offset="1" stop-color="#FFFFFF" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="128" height="128" rx="${rx}" fill="url(#bg)"/>
  <rect width="128" height="128" rx="${rx}" fill="url(#sheen)"/>
  <path d="${AK_WORDMARK_PATH}" fill="#FFFFFF"/>
</svg>`;
}

function nightlyIconSvg(size: number, rounded: boolean): string {
  const rx = rounded ? 24 : 0;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 128 128" fill="none">
  <defs>
    <linearGradient id="night" x1="12" y1="6" x2="116" y2="124" gradientUnits="userSpaceOnUse">
      <stop stop-color="#07152F"/>
      <stop offset="0.5" stop-color="#151443"/>
      <stop offset="1" stop-color="#32155B"/>
    </linearGradient>
    <radialGradient id="skyGlow" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(90 28) rotate(137) scale(78 70)">
      <stop stop-color="#5165D8" stop-opacity="0.45"/>
      <stop offset="0.5" stop-color="#283075" stop-opacity="0.18"/>
      <stop offset="1" stop-color="#111635" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="horizonGlow" cx="0" cy="0" r="1" gradientUnits="userSpaceOnUse" gradientTransform="translate(42 127) rotate(-70) scale(68 96)">
      <stop stop-color="#6646B6" stop-opacity="0.38"/>
      <stop offset="1" stop-color="#352066" stop-opacity="0"/>
    </radialGradient>
    <clipPath id="clip"><rect width="128" height="128" rx="${rx}"/></clipPath>
  </defs>
  <g clip-path="url(#clip)">
    <rect width="128" height="128" fill="url(#night)"/>
    <rect width="128" height="128" fill="url(#skyGlow)"/>
    <rect width="128" height="128" fill="url(#horizonGlow)"/>
    <g fill="#E4EAFF" fill-opacity="0.82">
      <circle cx="18" cy="18" r="0.9"/>
      <circle cx="106" cy="22" r="1.0"/>
      <circle cx="24" cy="108" r="0.8"/>
      <circle cx="110" cy="106" r="0.9"/>
    </g>
    <path d="${AK_WORDMARK_PATH}" fill="#FFFFFF"/>
  </g>
</svg>`;
}

function devIconSvg(size: number, rounded: boolean): string {
  const rx = rounded ? 24 : 0;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 128 128" fill="none">
  <defs>
    <linearGradient id="paper" x1="36" y1="0" x2="92" y2="128" gradientUnits="userSpaceOnUse">
      <stop stop-color="#67C2FF"/>
      <stop offset="0.44" stop-color="#347FF8"/>
      <stop offset="1" stop-color="#1538D0"/>
    </linearGradient>
    <pattern id="grid" width="16" height="16" patternUnits="userSpaceOnUse">
      <path d="M16 0H0V16" stroke="#F0FCFF" stroke-width="0.45" opacity="0.45"/>
    </pattern>
    <clipPath id="clip"><rect width="128" height="128" rx="${rx}"/></clipPath>
  </defs>
  <g clip-path="url(#clip)">
    <rect width="128" height="128" fill="url(#paper)"/>
    <rect width="128" height="128" fill="url(#grid)"/>
    <path d="${AK_WORDMARK_PATH}" fill="#FFFFFF"/>
  </g>
</svg>`;
}

function androidForegroundSvg(size: number, fraction = 0.48): string {
  const box = { x: 15.53, y: 37, width: 94.4, height: 56 };
  const scale = (size * fraction) / box.width;
  const tx = (size - box.width * scale) / 2 - box.x * scale;
  const ty = (size - box.height * scale) / 2 - box.y * scale;
  return `<svg xmlns="http://www.w3.org/2000/svg" width="${size}" height="${size}" viewBox="0 0 ${size} ${size}" fill="none">
  <g transform="translate(${tx.toFixed(3)} ${ty.toFixed(3)}) scale(${scale.toFixed(4)})">
    <path d="${AK_WORDMARK_PATH}" fill="#FFFFFF"/>
  </g>
</svg>`;
}

// The welcome animation starts at (320, 168) on a 640 × 380 canvas. Both assets are 3×.
function welcomeArtwork(dark: boolean, layer: boolean) {
  const width = layer ? 420 : 1920;
  const height = layer ? 324 : 1140;
  const background = layer
    ? ""
    : `<rect width="100%" height="100%" fill="${dark ? "#000" : "#fff"}"/>`;
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}">
    ${background}
    <path transform="translate(${width / 2} ${layer ? height / 2 : 504}) scale(3.75) translate(-62.725 -65)" d="${AK_WORDMARK_PATH}" fill="${dark ? "#fff" : "#000"}"/>
  </svg>`;
  return sharp(Buffer.from(svg));
}

async function renderPng(svg: string, size: number): Promise<Buffer> {
  return sharp(Buffer.from(svg), { density: 300 }).resize(size, size).png().toBuffer();
}

async function renderIco(
  svgForSize: (size: number) => string,
  sizes: ReadonlyArray<number>,
): Promise<Buffer> {
  const images = await Promise.all(
    sizes.map(async (size) => ({
      size,
      contents: await renderPng(svgForSize(size), size),
    })),
  );
  return encodePngIco(images);
}

interface BinaryTarget {
  readonly file: string;
  readonly render: () => Promise<Buffer>;
}

function buildIconTargets(): ReadonlyArray<BinaryTarget> {
  const variants: ReadonlyArray<{
    readonly dir: string;
    readonly ios: string;
    readonly macos: string;
    readonly universal: string;
    readonly winIco: string;
    readonly favIco: string;
    readonly fav16: string;
    readonly fav32: string;
    readonly apple180: string;
    readonly icon192: string;
    readonly icon512: string;
    readonly svg: (size: number, rounded: boolean) => string;
  }> = [
    {
      dir: "assets/prod",
      ios: "black-ios-1024.png",
      macos: "black-macos-1024.png",
      universal: "black-universal-1024.png",
      winIco: "t3-black-windows.ico",
      favIco: "t3-black-web-favicon.ico",
      fav16: "t3-black-web-favicon-16x16.png",
      fav32: "t3-black-web-favicon-32x32.png",
      apple180: "t3-black-web-apple-touch-180.png",
      icon192: "t3-black-web-icon-192x192.png",
      icon512: "t3-black-web-icon-512x512.png",
      svg: prodIconSvg,
    },
    {
      dir: "assets/nightly",
      ios: "nightly-ios-1024.png",
      macos: "nightly-macos-1024.png",
      universal: "nightly-universal-1024.png",
      winIco: "nightly-windows.ico",
      favIco: "nightly-web-favicon.ico",
      fav16: "nightly-web-favicon-16x16.png",
      fav32: "nightly-web-favicon-32x32.png",
      apple180: "nightly-web-apple-touch-180.png",
      icon192: "nightly-web-icon-192x192.png",
      icon512: "nightly-web-icon-512x512.png",
      svg: nightlyIconSvg,
    },
    {
      dir: "assets/dev",
      ios: "blueprint-ios-1024.png",
      macos: "blueprint-macos-1024.png",
      universal: "blueprint-universal-1024.png",
      winIco: "blueprint-windows.ico",
      favIco: "blueprint-web-favicon.ico",
      fav16: "blueprint-web-favicon-16x16.png",
      fav32: "blueprint-web-favicon-32x32.png",
      apple180: "blueprint-web-apple-touch-180.png",
      icon192: "blueprint-web-icon-192x192.png",
      icon512: "blueprint-web-icon-512x512.png",
      svg: devIconSvg,
    },
  ];

  const targets: Array<BinaryTarget> = [];
  for (const v of variants) {
    targets.push(
      { file: `${v.dir}/${v.ios}`, render: () => renderPng(v.svg(1024, false), 1024) },
      { file: `${v.dir}/${v.macos}`, render: () => renderPng(v.svg(1024, true), 1024) },
      { file: `${v.dir}/${v.universal}`, render: () => renderPng(v.svg(1024, true), 1024) },
      { file: `${v.dir}/${v.fav16}`, render: () => renderPng(v.svg(16, true), 16) },
      { file: `${v.dir}/${v.fav32}`, render: () => renderPng(v.svg(32, true), 32) },
      { file: `${v.dir}/${v.apple180}`, render: () => renderPng(v.svg(180, false), 180) },
      { file: `${v.dir}/${v.icon192}`, render: () => renderPng(v.svg(192, true), 192) },
      { file: `${v.dir}/${v.icon512}`, render: () => renderPng(v.svg(512, true), 512) },
      {
        file: `${v.dir}/${v.winIco}`,
        render: () => renderIco((s) => v.svg(s, true), WINDOWS_ICON_SIZES),
      },
      {
        file: `${v.dir}/${v.favIco}`,
        render: () => renderIco((s) => v.svg(s, true), [16, 32, 48]),
      },
    );
  }

  // Web public icons (match production AK mark)
  targets.push(
    {
      file: "apps/web/public/favicon-16x16.png",
      render: () => renderPng(prodIconSvg(16, true), 16),
    },
    {
      file: "apps/web/public/favicon-32x32.png",
      render: () => renderPng(prodIconSvg(32, true), 32),
    },
    {
      file: "apps/web/public/apple-touch-icon.png",
      render: () => renderPng(prodIconSvg(180, false), 180),
    },
    {
      file: "apps/web/public/icon-192x192.png",
      render: () => renderPng(prodIconSvg(192, true), 192),
    },
    {
      file: "apps/web/public/icon-512x512.png",
      render: () => renderPng(prodIconSvg(512, true), 512),
    },
    {
      file: "apps/web/public/favicon.ico",
      render: () => renderIco((s) => prodIconSvg(s, true), [16, 32, 48]),
    },
  );

  for (const dark of [true, false]) {
    targets.push(
      {
        file: `apps/mobile/assets/splash/welcome-${dark ? "dark" : "light"}.png`,
        render: () => welcomeArtwork(dark, false).removeAlpha().png().toBuffer(),
      },
      {
        file: `apps/mobile/assets/welcome-motion/${dark ? "" : "light/"}mark.png`,
        render: () => welcomeArtwork(dark, true).png().toBuffer(),
      },
    );
  }
  targets.push({
    file: "apps/mobile/assets/welcome.jpg",
    render: () => welcomeArtwork(true, false).jpeg({ quality: 95 }).toBuffer(),
  });

  // Android adaptive & notification icons (mobile + mobile-nitro)
  targets.push(
    {
      file: "apps/mobile/assets/android-icon-foreground.png",
      render: () => renderPng(androidForegroundSvg(432, 0.48), 432),
    },
    {
      file: "apps/mobile/assets/android-icon-mark.png",
      render: () => renderPng(androidForegroundSvg(432, 0.48), 432),
    },
    {
      file: "apps/mobile/assets/android-notification-icon.png",
      render: () => renderPng(androidForegroundSvg(96, 0.72), 96),
    },
  );

  return targets;
}

export function managedRebrandPaths(): ReadonlyArray<string> {
  return [...TEXT_RULES.map((r) => r.file), ...buildIconTargets().map((t) => t.file)];
}

function resolveUpstreamConflicts(): void {
  const status = NodeChildProcess.execFileSync("git", ["diff", "--name-only", "--diff-filter=U"], {
    cwd: REPO_ROOT,
    encoding: "utf8",
  })
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean);

  if (status.length === 0) {
    console.log("No unmerged git conflicts found.");
    return;
  }

  const managed = new Set(managedRebrandPaths());
  const brandConflicted = status.filter((file) => managed.has(file));
  const otherConflicted = status.filter((file) => !managed.has(file));

  if (brandConflicted.length > 0) {
    console.log(
      `Accepting upstream (--theirs) on ${brandConflicted.length} brand-managed conflicted file(s) before re-applying AK Code rebrand:`,
    );
    for (const file of brandConflicted) {
      console.log(`  - ${file}`);
    }
    NodeChildProcess.execFileSync("git", ["checkout", "--theirs", "--", ...brandConflicted], {
      cwd: REPO_ROOT,
      stdio: "inherit",
    });
  }

  if (otherConflicted.length > 0) {
    console.log(
      `Note: ${otherConflicted.length} non-brand conflict(s) remain for manual resolution:`,
    );
    for (const file of otherConflicted) {
      console.log(`  - ${file}`);
    }
  }
}

async function main(): Promise<void> {
  const args = new Set(process.argv.slice(2));
  const checkOnly = args.has("--check");
  const resolveConflicts = args.has("--resolve-conflicts");

  if (resolveConflicts) {
    resolveUpstreamConflicts();
  }

  const drifted: Array<string> = [];
  let updated = 0;

  for (const rule of TEXT_RULES) {
    const absPath = NodePath.join(REPO_ROOT, rule.file);
    if (!NodeFS.existsSync(absPath)) {
      throw new Error(`Missing rebrand target: ${rule.file}`);
    }
    const before = NodeFS.readFileSync(absPath, "utf8");
    const after = rule.apply(before);
    if (after !== before) {
      if (checkOnly) {
        drifted.push(rule.file);
      } else {
        NodeFS.writeFileSync(absPath, after, "utf8");
        updated += 1;
      }
    }
  }

  for (const target of buildIconTargets()) {
    const absPath = NodePath.join(REPO_ROOT, target.file);
    const rendered = await target.render();
    const existing = NodeFS.existsSync(absPath) ? NodeFS.readFileSync(absPath) : null;
    if (existing === null || !existing.equals(rendered)) {
      if (checkOnly) {
        drifted.push(target.file);
      } else {
        NodeFS.mkdirSync(NodePath.dirname(absPath), { recursive: true });
        NodeFS.writeFileSync(absPath, rendered);
        updated += 1;
      }
    }
  }

  if (checkOnly) {
    if (drifted.length > 0) {
      console.error(`AK Code rebrand drift detected in ${drifted.length} file(s):`);
      for (const file of drifted) console.error(`  - ${file}`);
      console.error("Run `node scripts/fork/rebrand-akcode.ts` to re-apply.");
      process.exitCode = 1;
      return;
    }
    console.log(`AK Code rebrand check passed (${managedRebrandPaths().length} files).`);
    return;
  }

  console.log(
    `AK Code rebrand applied (${updated} updated, ${managedRebrandPaths().length} managed files).`,
  );
}

await main();
