// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/global-console -- Release build script run by plain Node before and after the build, with no Effect runtime.
// Rebrands a checkout as "J4 Code" for fork releases (TRADEMARK.md forbids shipping T3 branding).
//   source: before building (icons, product name, bundle id, wordmark, DMG art)
//   dist:   after `build:desktop:bundle`; translation keys are hashes, so built text can change

import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";

const OLD_NAME = "T3 Code";
const NEW_NAME = "J4 Code";
const NEW_APP_ID = "de.digimondo.j4code";
const NEW_REPOSITORY = "DIGIMONDO-GmbH/j4code";
// "Written by T3 Code:" marks files the app may overwrite (e.g. ~/.t3/bin/t3). Renaming it would
// make J4 Code leave a launcher T3 Code wrote pointing at the old app.
const PRODUCT_NAME = /(?<!Written by )T3 Code/g;
const T3_MARK_VIEWBOX = 'viewBox="15.5309 37 94.3941 56.96"';
const T3_MARK_PATH_START = "M33.4509 93V47.56";
// Also matches Android vector drawables, which separate coordinates with commas.
const T3_MARK_ANCHOR = "M33.4509";
const J4_MARK_VIEWBOX = 'viewBox="0 0 100 60"';
const J4_MARK_PATH =
  "M10 0H42V60H0V36H12V48H30V12H10Z M54 0H66V24H82V0H94V24H100V36H94V60H82V36H54Z";

const root = NodePath.resolve(import.meta.dirname, "..");
const at = (relativePath: string) => NodePath.join(root, relativePath);

function edit(relativePath: string, apply: (text: string) => string) {
  const before = NodeFS.readFileSync(at(relativePath), "utf8");
  const after = apply(before);
  if (after === before) throw new Error(`rebrand: nothing changed in ${relativePath}`);
  NodeFS.writeFileSync(at(relativePath), after);
}

function replaceOnce(text: string, pattern: RegExp, replacement: string, label: string) {
  if (!pattern.test(text)) throw new Error(`rebrand: ${label} not found`);
  return text.replace(pattern, replacement);
}

const escape = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

// Swaps the T3 mark's viewBox and path for the J4 mark, wherever upstream embeds it.
function swapMark(text: string) {
  const withViewBox = replaceOnce(
    text,
    new RegExp(escape(T3_MARK_VIEWBOX)),
    J4_MARK_VIEWBOX,
    "T3 mark viewBox",
  );
  return replaceOnce(withViewBox, /d="M33\.4509[^"]*"/, `d="${J4_MARK_PATH}"`, "T3 mark path");
}

function rebrandSource() {
  const icons: Record<string, ReadonlyArray<string>> = {
    "macos-1024.png": ["assets/prod/black-macos-1024.png"],
    "universal-1024.png": ["assets/prod/black-universal-1024.png"],
    "web-favicon.ico": ["assets/prod/t3-black-web-favicon.ico", "apps/web/public/favicon.ico"],
    "web-16.png": [
      "assets/prod/t3-black-web-favicon-16x16.png",
      "apps/web/public/favicon-16x16.png",
    ],
    "web-32.png": [
      "assets/prod/t3-black-web-favicon-32x32.png",
      "apps/web/public/favicon-32x32.png",
    ],
    "web-180.png": [
      "assets/prod/t3-black-web-apple-touch-180.png",
      "apps/web/public/apple-touch-icon.png",
    ],
    "web-192.png": [
      "assets/prod/t3-black-web-icon-192x192.png",
      "apps/web/public/icon-192x192.png",
    ],
    "web-512.png": [
      "assets/prod/t3-black-web-icon-512x512.png",
      "apps/web/public/icon-512x512.png",
    ],
  };
  for (const [source, targets] of Object.entries(icons)) {
    for (const target of targets) NodeFS.copyFileSync(at(`fork/branding/${source}`), at(target));
  }

  edit("apps/desktop/package.json", (text) =>
    replaceOnce(text, /"productName": "[^"]*"/, `"productName": "${NEW_NAME}"`, "productName"),
  );
  edit("scripts/build-desktop-artifact.ts", (text) =>
    replaceOnce(
      text,
      /const DESKTOP_APP_ID = "[^"]*";/,
      `const DESKTOP_APP_ID = "${NEW_APP_ID}";`,
      "DESKTOP_APP_ID",
    ).replaceAll('"T3-Code-', '"J4-Code-'),
  );
  // The Apple Speech helper needs Xcode 26, which no free GitHub macOS runner has. Without it the
  // app reports on-device dictation as unavailable.
  edit("scripts/build-desktop-artifact.ts", (text) =>
    replaceOnce(
      replaceOnce(
        text,
        /(export const stageAppleSpeech = Effect\.fn\("stageAppleSpeech"\)\(function\* \(input: \{[\s\S]*?\}\) \{\n)/,
        '$1  if (input.platform === "mac") return;\n',
        "stageAppleSpeech",
      ),
      /\.\.\.\(platform === "mac" \? MAC_APPLE_SPEECH_EXTRA_RESOURCES : \[\]\),/,
      "",
      "MAC_APPLE_SPEECH_EXTRA_RESOURCES spread",
    ),
  );
  edit("apps/web/src/components/T3Wordmark.tsx", swapMark);
  for (const channel of ["latest", "nightly"]) {
    edit(`apps/desktop/resources/dmg/dmg-background-${channel}.svg`, (text) =>
      swapMark(text).replaceAll(OLD_NAME, NEW_NAME),
    );
  }
  rebrandMobile();
  try {
    rebrandNitro();
  } catch (error) {
    // Nitro is a second, non-blocking app: a moved pattern fails its jobs, not the release.
    NodeChildProcess.execFileSync("git", ["checkout", "--", NITRO], { cwd: root });
    console.error(`::error::rebrand: J4 Code Nitro left out of this release. ${String(error)}`);
    if (process.env.GITHUB_OUTPUT)
      NodeFS.appendFileSync(process.env.GITHUB_OUTPUT, "nitro=failed\n");
  }
  rebrandCli();
}

// The CLI archive bundles the server again from source, so `dist` never reaches it.
function rebrandCli() {
  // `t3 update`, `t3 service install` and remote server updates find and download CLI archives here.
  edit("packages/shared/src/cliRelease.ts", (text) =>
    replaceOnce(
      text,
      /const CLI_RELEASE_REPOSITORY = "[^"]*";/,
      `const CLI_RELEASE_REPOSITORY = "${NEW_REPOSITORY}";`,
      "CLI_RELEASE_REPOSITORY",
    ),
  );
  let matches = 0;
  const visit = (directory: string) => {
    for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = NodePath.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (entry.name !== "node_modules" && entry.name !== "test") visit(entryPath);
      } else if (/\.(ts|json)$/.test(entry.name) && !entry.name.includes(".test.")) {
        const text = NodeFS.readFileSync(entryPath, "utf8");
        const count = text.match(PRODUCT_NAME)?.length ?? 0;
        if (count === 0) continue;
        NodeFS.writeFileSync(entryPath, text.replace(PRODUCT_NAME, NEW_NAME));
        matches += count;
      }
    }
  };
  visit(at("apps/server/src"));
  // Only the packages the server bundles: client packages hash their messages by English text.
  const server = JSON.parse(NodeFS.readFileSync(at("apps/server/package.json"), "utf8"));
  for (const name of Object.keys({ ...server.dependencies, ...server.devDependencies })) {
    const source = `packages/${name.replace(/^@t3tools\//, "")}/src`;
    if (name.startsWith("@t3tools/") && NodeFS.existsSync(at(source))) visit(at(source));
  }
  if (matches === 0) throw new Error("rebrand: no product name found in the server sources");
  console.log(`rebrand: replaced ${matches} occurrences of "${OLD_NAME}" in the server sources`);
}

// The production variant of apps/mobile becomes J4 Code; release builds use APP_VARIANT=production.
function rebrandMobile() {
  const mobileIcons: Record<string, ReadonlyArray<string>> = {
    "ios-1024.png": ["assets/prod/black-ios-1024.png"],
    "android-mark.png": [
      "apps/mobile/assets/android-icon-foreground.png",
      "apps/mobile/assets/android-icon-mark.png",
    ],
    "android-notification.png": ["apps/mobile/assets/android-notification-icon.png"],
  };
  for (const [source, targets] of Object.entries(mobileIcons)) {
    for (const target of targets) NodeFS.copyFileSync(at(`fork/branding/${source}`), at(target));
  }

  edit("apps/mobile/app.config.ts", (text) => {
    let next = replaceOnce(
      text,
      /(production: \{\s*appName: )"[^"]*"(,\s*scheme: )"[^"]*"(,\s*iosBundleIdentifier: )"[^"]*"(,\s*androidPackage: )"[^"]*"/,
      `$1"${NEW_NAME}"$2"j4code"$3"${NEW_APP_ID}"$4"${NEW_APP_ID}"`,
      "mobile production variant",
    );
    // Icon Composer projects need Xcode 26's actool and carry the T3 art; use the J4 PNG instead.
    next = replaceOnce(
      next,
      /iosIcon: fromRepoRoot\(BRAND_ASSET_PATHS\.productionIconComposerProject\)/,
      "iosIcon: fromRepoRoot(BRAND_ASSET_PATHS.productionIosIconPng)",
      "mobile production iOS icon",
    );
    next = replaceOnce(
      next,
      /(const RELEASE_ASSETS = \{[\s\S]*?androidAdaptiveBackgroundColor: )"#000000"/,
      '$1"#0F766E"',
      "mobile Android icon background",
    );
    return next.replaceAll(OLD_NAME, NEW_NAME);
  });
  // Widgets build their tap links from a literal scheme, not the app config.
  for (const widget of [
    "apps/mobile/src/widgets/AgentActivity.tsx",
    "apps/mobile/src/widgets/AgentActivityWidget.tsx",
  ]) {
    edit(widget, (text) =>
      replaceOnce(text, /`t3code:\/\/\$\{/g, "`j4code://${", `${widget} tap link`),
    );
  }
  edit("apps/mobile/src/components/T3Wordmark.tsx", (text) =>
    replaceOnce(
      swapMark(text).replace('accessibilityLabel="T3"', 'accessibilityLabel="J4"'),
      /const aspectRatio = 94\.3941 \/ 56\.96;/,
      "const aspectRatio = 100 / 60;",
      "mobile wordmark aspect ratio",
    ),
  );
  // GT hashes each message from its English text at build time; the plugin renames the product
  // afterwards, so translated catalogs still match.
  edit("apps/mobile/babel.config.js", (text) =>
    replaceOnce(
      text,
      /plugins: \[precomputeMessages, lowerTaggedTemplates\]/,
      'plugins: [precomputeMessages, lowerTaggedTemplates, require.resolve("../../fork/mobile-rebrand-babel.cjs")]',
      "mobile babel plugins",
    ),
  );
  const translations = at("apps/mobile/src/i18n/translations");
  for (const file of NodeFS.readdirSync(translations)) {
    if (!file.endsWith(".json")) continue;
    const relativePath = `apps/mobile/src/i18n/translations/${file}`;
    const text = NodeFS.readFileSync(at(relativePath), "utf8");
    if (text.includes(OLD_NAME))
      NodeFS.writeFileSync(at(relativePath), text.replaceAll(OLD_NAME, NEW_NAME));
  }
}

const NITRO = "apps/mobile-nitro";
const NITRO_NAME = "J4 Code Nitro";
const NITRO_APP_ID = "de.digimondo.j4code.nitro";
const NITRO_APP_GROUP = `group.${NITRO_APP_ID}`;
// Distinct from upstream's t3nitro and from J4 Code's j4code, so each app gets its own links.
const NITRO_SCHEME = "j4nitro";
const NITRO_NATIVE_EXTENSIONS = /\.(swift|kt|xml|plist|entitlements|pbxproj|mm|m|h)$/;
const NITRO_SKIPPED_DIRECTORIES = new Set(["node_modules", "vendor", "Vendor", ".nitro", "build"]);

function nitroFiles(roots: ReadonlyArray<string>, include: RegExp) {
  const files: string[] = [];
  const visit = (directory: string) => {
    for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = NodePath.join(directory, entry.name);
      if (entry.isDirectory()) {
        if (!NITRO_SKIPPED_DIRECTORIES.has(entry.name)) visit(entryPath);
      } else if (entry.isFile() && include.test(entry.name) && !entry.name.includes(".test.")) {
        files.push(entryPath);
      }
    }
  };
  for (const root of roots) visit(at(`${NITRO}/${root}`));
  return files;
}

// Replaces `pattern` in every file; fails if it matched nowhere.
function replaceInFiles(
  files: ReadonlyArray<string>,
  pattern: RegExp,
  replacement: string,
  label: string,
) {
  let matches = 0;
  for (const file of files) {
    const text = NodeFS.readFileSync(file, "utf8");
    const count = text.match(pattern)?.length ?? 0;
    if (count === 0) continue;
    NodeFS.writeFileSync(file, text.replace(pattern, replacement));
    matches += count;
  }
  if (matches === 0) throw new Error(`rebrand: ${label} not found in ${NITRO}`);
  return matches;
}

// Replaces a whole file that carries the T3 mark.
function replaceMarkFile(relativePath: string, content: string) {
  if (!NodeFS.readFileSync(at(relativePath), "utf8").includes(T3_MARK_ANCHOR)) {
    throw new Error(`rebrand: the T3 mark is no longer in ${relativePath}`);
  }
  NodeFS.writeFileSync(at(relativePath), content);
}

// apps/mobile-nitro becomes "J4 Code Nitro", a second app next to J4 Code, without T3 Connect.
// Its product name in JavaScript is swapped by nitro-rebrand-bundler.ts at bundle time.
function rebrandNitro() {
  stripNitroConnect();

  // Native identity: bundle ids, app group, URL scheme, display names.
  edit(`${NITRO}/ios/ReactNitro.xcodeproj/project.pbxproj`, (text) =>
    replaceOnce(
      replaceOnce(
        text,
        /com\.t3tools\.nitrotrial/g,
        NITRO_APP_ID,
        "Nitro PRODUCT_BUNDLE_IDENTIFIER",
      ),
      /APP_DISPLAY_NAME = "?T3Nitro([^";]*)"?;/g,
      `APP_DISPLAY_NAME = "${NITRO_NAME}$1";`,
      "Nitro APP_DISPLAY_NAME",
    ),
  );
  edit(`${NITRO}/android/app/build.gradle.kts`, (text) =>
    replaceOnce(
      text,
      /applicationId = "[^"]*"/,
      `applicationId = "${NITRO_APP_ID}"`,
      "Nitro applicationId",
    ),
  );
  edit(`${NITRO}/android/app/src/main/res/values/strings.xml`, (text) =>
    replaceOnce(
      text,
      /<string name="app_name">[^<]*<\/string>/,
      `<string name="app_name">${NITRO_NAME}</string>`,
      "Nitro Android app_name",
    ),
  );
  // app.t3.codes is upstream's domain; its association file never lists this app.
  edit(`${NITRO}/android/app/src/main/AndroidManifest.xml`, (text) =>
    replaceOnce(
      text,
      /\s*<intent-filter android:autoVerify="true">(?:(?!<\/intent-filter>)[\s\S])*android:host="app\.t3\.codes"[\s\S]*?<\/intent-filter>/,
      "",
      "Nitro app.t3.codes app link",
    ),
  );
  const native = nitroFiles(["ios", "android/app/src", "Modules"], NITRO_NATIVE_EXTENSIONS);
  replaceInFiles(native, /group\.com\.t3tools\.nitrotrial/g, NITRO_APP_GROUP, "Nitro app group");
  replaceInFiles(native, /\bt3nitro\b/g, NITRO_SCHEME, "Nitro URL scheme");
  const names = replaceInFiles(native, PRODUCT_NAME, NEW_NAME, "Nitro native product name");
  console.log(`rebrand: replaced ${names} occurrences of "${OLD_NAME}" in Nitro's native sources`);
  // Links the app writes itself, such as a widget's tap target.
  replaceInFiles(
    nitroFiles(["src"], /\.tsx?$/),
    /(["'`])t3nitro(-dev)?:\/\//g,
    `$1${NITRO_SCHEME}$2://`,
    "Nitro app link literal",
  );
  edit(`${NITRO}/src/navigation/appLinks.ts`, (text) =>
    replaceOnce(
      text,
      /const APP_SCHEME = \/\^\(\?:t3nitro/,
      `const APP_SCHEME = /^(?:${NITRO_SCHEME}(?:-dev)?|t3nitro`,
      "Nitro APP_SCHEME",
    ),
  );

  // Marks and icons. The iOS app icon is an Icon Composer project: its T3 layer becomes J4.
  NodeFS.copyFileSync(
    at("fork/branding/nitro-android-mark.png"),
    at(`${NITRO}/android/app/src/main/res/drawable-nodpi/ic_launcher_foreground.png`),
  );
  replaceMarkFile(
    `${NITRO}/ios/ReactNitro/AppIcon.icon/Assets/text.svg`,
    `<svg width="128" height="128" viewBox="0 0 128 128" fill="none" xmlns="http://www.w3.org/2000/svg">\n  <path transform="translate(14 34)" d="${J4_MARK_PATH}" fill="white"/>\n</svg>\n`,
  );
  replaceMarkFile(
    `${NITRO}/ios/ReactNitro/Assets.xcassets/T3Wordmark.imageset/wordmark.svg`,
    `<svg xmlns="http://www.w3.org/2000/svg" width="100" height="60" ${J4_MARK_VIEWBOX}><path fill="#000" d="${J4_MARK_PATH}"/></svg>\n`,
  );
  replaceMarkFile(
    `${NITRO}/ios/ReactNitroWidgets/Assets.xcassets/T3Mark.imageset/T3Mark.svg`,
    `<svg width="116" height="74" viewBox="-8 -7 116 74" fill="none" xmlns="http://www.w3.org/2000/svg">\n<path d="${J4_MARK_PATH}" fill="black"/>\n</svg>\n`,
  );
  replaceMarkFile(
    `${NITRO}/android/app/src/main/res/drawable/ic_t3_wordmark.xml`,
    `<vector xmlns:android="http://schemas.android.com/apk/res/android"\n  android:width="25dp"\n  android:height="15dp"\n  android:viewportWidth="100"\n  android:viewportHeight="60">\n  <path\n    android:fillColor="#FFFFFFFF"\n    android:pathData="${J4_MARK_PATH}" />\n</vector>\n`,
  );
  replaceMarkFile(
    `${NITRO}/android/app/src/main/res/drawable/agent_activity_mark.xml`,
    `<vector xmlns:android="http://schemas.android.com/apk/res/android"\n    android:width="24dp"\n    android:height="24dp"\n    android:viewportWidth="120"\n    android:viewportHeight="120">\n    <group android:translateX="10" android:translateY="30">\n        <path\n            android:fillColor="#FFFFFFFF"\n            android:pathData="${J4_MARK_PATH}" />\n    </group>\n</vector>\n`,
  );

  edit(`${NITRO}/app.json`, (text) =>
    replaceOnce(
      text,
      /"plugins": \[/,
      '"plugins": ["../../fork/nitro-rebrand-bundler.ts", ',
      "Nitro bundler plugins",
    ),
  );

  const sources = /\.(swift|kt|xml|plist|entitlements|pbxproj|mm|m|h|ts|tsx|svg|json)$/;
  for (const file of nitroFiles(["ios", "android/app/src", "Modules", "src"], sources)) {
    if (NodeFS.readFileSync(file, "utf8").includes(T3_MARK_ANCHOR)) {
      throw new Error(`rebrand: the T3 mark is still in ${file}; teach rebrand.ts to swap it`);
    }
  }
}

// T3 Connect needs upstream's Clerk instance, relay and APNs key, so Nitro pairs by link instead.
// Sign-in is cut at its two chokepoints, its entry points are hidden and the hosted config is
// blanked; nitro-rebrand-bundler.ts fails the build if it still reaches the bundle.
function stripNitroConnect() {
  edit(`${NITRO}/src/cloud/config.ts`, (text) => {
    let next = replaceOnce(
      text,
      /CLERK_PUBLISHABLE_KEY = "[^"]*"/,
      'CLERK_PUBLISHABLE_KEY = ""',
      "Nitro CLERK_PUBLISHABLE_KEY",
    );
    next = replaceOnce(
      next,
      /CLERK_RELAY_JWT_TEMPLATE = "[^"]*"/,
      'CLERK_RELAY_JWT_TEMPLATE = ""',
      "Nitro CLERK_RELAY_JWT_TEMPLATE",
    );
    // A valid URL: the connection runtime parses it at load.
    return replaceOnce(
      next,
      /RELAY_URL = "[^"]*"/,
      'RELAY_URL = "https://relay.invalid"',
      "Nitro RELAY_URL",
    );
  });
  edit(`${NITRO}/src/state/cloud.ts`, (text) =>
    replaceOnce(
      replaceOnce(
        text,
        /(export function startCloudAccount\(\): Promise<void> \{\n)/,
        "$1  appAtomRegistry.set(cloudAccountLoadedAtom, true);\n  return Promise.resolve();\n",
        "Nitro startCloudAccount",
      ),
      /(export async function presentCloudAccount\([\s\S]*?\): Promise<void> \{\n)/,
      "$1  return;\n",
      "Nitro presentCloudAccount",
    ),
  );
  edit(`${NITRO}/src/features/settings/T3ConnectProfilePage.tsx`, (text) =>
    replaceOnce(
      text,
      /(export function openAccount\(\): void \{\n)/,
      "$1  return;\n",
      "Nitro openAccount",
    ),
  );
  edit(`${NITRO}/src/features/settings/SettingsScreen.tsx`, (text) =>
    replaceOnce(
      replaceOnce(
        text,
        /\n\s*\{\n\s*id: "account",(?:(?!\n\s*\{\n\s*id: )[\s\S])*?open: \(\) => openAccount\(\),\n\s*\},/,
        "",
        "Nitro Settings account row",
      ),
      /\n\s*\{\n\s*id: "notifications",(?:(?!\n\s*\{\n\s*id: )[\s\S])*?open: openPage\("Notifications"\),\n\s*\},/,
      "",
      "Nitro Settings notifications row",
    ),
  );
  edit(`${NITRO}/src/features/settings/AddEnvironmentScreen.tsx`, (text) =>
    replaceOnce(
      text,
      /const showSignIn = [^;]*;/,
      "const showSignIn = false;",
      "Nitro pairing sign-in",
    ),
  );
  // Welcome's main button pairs instead of signing in.
  edit(`${NITRO}/src/features/connection/WelcomeScreen.tsx`, (text) => {
    let next = replaceOnce(
      text,
      /msg\("Sign in once to connect to all your computers\."\)/,
      'msg("Pair this device with a computer on your network or tailnet.")',
      "Nitro Welcome tagline",
    );
    next = replaceOnce(
      next,
      /\s*<Pressable onPress=\{props\.onPair\} layout=\{\{ \.\.\.buttonLayout, marginTop: 6 \}\}>[\s\S]*?<\/Pressable>/,
      "",
      "Nitro Welcome pair link",
    );
    next = replaceOnce(
      next,
      /onPress=\{props\.onSignIn\}/,
      "onPress={props.onPair}",
      "Nitro Welcome sign-in button",
    );
    return replaceOnce(
      next,
      /msg`Sign in to \$\{\{ product: "T3 Connect" \}\}`/,
      'msg("Pair a computer")',
      "Nitro Welcome sign-in label",
    );
  });
  edit(`${NITRO}/src/navigation/appLinks.ts`, (text) =>
    replaceOnce(
      replaceOnce(
        text,
        /(case "connect-onboarding":\n\s*)return segments\.length === 1\s*\? \{ kind: "settings", screen: \{ name: "ConnectOnboarding" \} \}\s*: null;/,
        "$1return null;",
        "Nitro connect-onboarding link",
      ),
      /\n\s*notifications: \{ name: "Notifications" \},/,
      "",
      "Nitro notifications settings link",
    ),
  );
  // Only a delivery the relay held while the host was offline could be too old.
  edit(`${NITRO}/src/features/settings/ScheduledTasksScreen.tsx`, (text) =>
    replaceOnce(
      text,
      /\n\s*<Hairline key="max-age-separator" \/>\n\s*<FormField\n\s*key=\{`max-age:[^`]*`\}\n\s*label=\{m\(msg\("Skip requests older than \(minutes\)"\)\)\}[^/]*\/>/,
      "",
      "Nitro webhook Skip requests older than",
    ),
  );
  // Guests reach a shared thread through the T3 Connect relay.
  for (const file of [
    "src/features/home/ThreadListRow.tsx",
    "src/features/thread/ThreadGuestShareScreen.tsx",
    "src/features/keyboard/CommandPalette.tsx",
  ]) {
    edit(`${NITRO}/${file}`, (text) =>
      replaceOnce(
        text,
        /import \{ canShareWithGuest \} from "@t3tools\/client-runtime\/state\/guest-share";/,
        "const canShareWithGuest = (..._args: ReadonlyArray<unknown>) => false;",
        `Nitro guest share gate in ${file}`,
      ),
    );
  }
  edit(`${NITRO}/src/widgets/agentActivityWidgetTimeline.ts`, (text) =>
    replaceOnce(
      text,
      /msg`Sign in to \$\{\{ product: "T3 Connect" \}\} to see agents`/,
      'msg("Agent activity is not available in this build.")',
      "Nitro widget sign-in subtitle",
    ),
  );
  // Push, Sign in with Apple and upstream's associated domain all serve T3 Connect.
  edit(`${NITRO}/ios/ReactNitro/ReactNitro.entitlements`, (text) => {
    let next = replaceOnce(
      text,
      /\s*<key>aps-environment<\/key>\s*<string>[^<]*<\/string>/,
      "",
      "Nitro aps-environment",
    );
    next = replaceOnce(
      next,
      /\s*<key>com\.apple\.developer\.applesignin<\/key>\s*<array>[\s\S]*?<\/array>/,
      "",
      "Nitro Sign in with Apple",
    );
    return replaceOnce(
      next,
      /\s*<key>com\.apple\.developer\.associated-domains<\/key>\s*<array>[\s\S]*?<\/array>/,
      "",
      "Nitro associated domains",
    );
  });
}

const TEXT_EXTENSIONS = new Set([
  ".js",
  ".mjs",
  ".cjs",
  ".html",
  ".json",
  ".webmanifest",
  ".css",
  ".txt",
]);

function rebrandDist() {
  let files = 0;
  let matches = 0;
  const visit = (directory: string) => {
    for (const entry of NodeFS.readdirSync(directory, { withFileTypes: true })) {
      const entryPath = NodePath.join(directory, entry.name);
      if (entry.isDirectory()) {
        visit(entryPath);
      } else if (TEXT_EXTENSIONS.has(NodePath.extname(entry.name))) {
        const text = NodeFS.readFileSync(entryPath, "utf8");
        if (text.includes(T3_MARK_PATH_START)) {
          throw new Error(
            `rebrand: the T3 mark is still in ${entryPath}; teach rebrand.ts to swap it`,
          );
        }
        const count = text.match(PRODUCT_NAME)?.length ?? 0;
        if (count === 0) continue;
        NodeFS.writeFileSync(entryPath, text.replace(PRODUCT_NAME, NEW_NAME));
        files += 1;
        matches += count;
      }
    }
  };
  for (const directory of ["apps/server/dist", "apps/desktop/dist-electron"]) visit(at(directory));
  if (matches === 0) throw new Error("rebrand: no product name found in the built bundle");
  console.log(`rebrand: replaced ${matches} occurrences of "${OLD_NAME}" in ${files} files`);
}

const mode = process.argv[2];
if (mode === "source") rebrandSource();
else if (mode === "dist") rebrandDist();
else throw new Error("usage: node fork/rebrand.ts <source|dist>");
