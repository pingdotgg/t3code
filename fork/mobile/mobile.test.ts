// Run: node --test fork/mobile/mobile.test.ts
// The phone app's identity, as fork/mobile/prepare.mjs puts it on upstream's config in a copy that is built. The app itself
// is built on a Mac (Xcode); this holds what can be held without one.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import * as NodeOS from "node:os";

import {
  ANDROID_PACKAGE,
  DISPLAY_NAME,
  IOS_BUNDLE_ID,
  IOS_SCHEME,
  MOBILE_VERSION,
  PRODUCT,
  SCHEME,
} from "../ids.ts";
import { buildNumber, SHARE_NAME, versionCode, withFork } from "./config.ts";
import { EDITS, PREPARED_MARK, inWriteOrder, prepared, preparedFiles } from "./prepare.mjs";

const ROOT = NodePath.resolve(import.meta.dirname, "../..");
const require = NodeModule.createRequire(import.meta.url);
const { phoneWords } = require("./words.cjs");
const { STAND_INS, standInFor } = require("./metro.cjs");

/** As much of upstream's config as the fork changes, as upstream writes it (apps/mobile/app.config.ts). */
const upstream = (variant: string, id: string) => ({
  name: variant === "production" ? "T3 Code" : "T3 Code Dev",
  slug: "t3-code",
  scheme: variant === "production" ? "t3code" : "t3code-dev",
  version: "2.4.1",
  updates: { enabled: true, url: "https://u.expo.dev/d763fcb8-d37c-41ea-a773-b54a0ab4a454" },
  ios: {
    bundleIdentifier: id,
    appleTeamId: "ARK85ZXQ4Z",
    associatedDomains: ["applinks:clerk.t3.codes", "applinks:app.t3.codes"],
    entitlements: { "keychain-access-groups": [`$(AppIdentifierPrefix)${id}`] },
    infoPlist: {
      NSLocalNetworkUsageDescription:
        "Allow T3 Code to connect to T3 Code servers on your local network or tailnet.",
    },
  },
  android: { package: id, intentFilters: [{ data: [{ host: "app.t3.codes" }] }] },
  plugins: [
    ["@clerk/expo", { appleSignIn: true }],
    ["expo-widgets", { groupIdentifier: `group.${id}`, description: "Agents in T3 Code." }],
    "./plugins/withShareExtensionDisplayName.cjs",
    "expo-router",
  ] as Array<string | [string, object]>,
  extra: {
    appVariant: variant,
    relay: { url: "https://relay.t3.codes" },
    clerk: { publishableKey: "pk_test_x", jwtTemplate: "t" },
    observability: { tracesUrl: "https://api.axiom.co/v1/traces" },
    eas: { projectId: "d763fcb8-d37c-41ea-a773-b54a0ab4a454" },
  },
  owner: "pingdotgg",
});

for (const [variant, id, suffix] of [
  ["production", "com.t3tools.t3code", ""],
  ["development", "com.t3tools.t3code.dev", ".dev"],
  ["preview", "com.t3tools.t3code.preview", ".preview"],
] as const)
  NodeTest.test(`the ${variant} app is the fork's, with nothing of T3's services`, () => {
    const config = withFork(upstream(variant, id)) as any;
    NodeAssert.equal(config.ios.bundleIdentifier, `${IOS_BUNDLE_ID}${suffix}`);
    NodeAssert.equal(config.android.package, `${ANDROID_PACKAGE}${suffix}`);
    NodeAssert.deepEqual(config.android.intentFilters, []);
    NodeAssert.equal(config.ios.associatedDomains, undefined);
    NodeAssert.equal(config.ios.appleTeamId, undefined);
    NodeAssert.equal(config.owner, undefined);
    NodeAssert.deepEqual(config.updates, { enabled: false });
    NodeAssert.equal(config.version, MOBILE_VERSION);
    NodeAssert.deepEqual(config.extra.relay, { url: null });
    NodeAssert.deepEqual(config.extra.clerk, { publishableKey: null, jwtTemplate: null });
    NodeAssert.equal(config.extra.eas, undefined);
    NodeAssert.ok(!config.plugins.some((one: unknown) => JSON.stringify(one).includes("@clerk")));
    NodeAssert.equal(config.plugins[0], "../../fork/mobile/plugin.cjs");
    const said = JSON.stringify(config);
    NodeAssert.doesNotMatch(said, /T3 Code|t3tools|t3\.codes|t3code|axiom|pk_test/);
    NodeAssert.match(said, new RegExp(`group\\.${IOS_BUNDLE_ID.replaceAll(".", "\\.")}`));
    NodeAssert.deepEqual(
      config.scheme,
      variant === "production" ? [IOS_SCHEME, SCHEME] : `${SCHEME}-dev`,
    );
    // The home screen and the share sheet show the app's name; `name`, which names the Xcode project, its scheme and
    // the app's file (Invincible.app, as the phone's build and release go by), stays the fork's word.
    NodeAssert.equal(config.ios.infoPlist.CFBundleDisplayName, DISPLAY_NAME);
    NodeAssert.match(config.ios.infoPlist.NSLocalNetworkUsageDescription, /^Allow Invincible /);
    NodeAssert.equal(config.name, variant === "production" ? PRODUCT : `${PRODUCT} Dev`);
    NodeAssert.ok(config.plugins.includes(SHARE_NAME[1]));
    NodeAssert.ok(!config.plugins.includes(SHARE_NAME[0]));
  });

NodeTest.test(
  "upstream's share extension still takes its name from `name`, as share-name.cjs gives it",
  () => {
    NodeAssert.ok(
      NodeFS.readFileSync(NodePath.join(ROOT, "apps/mobile/app.config.ts"), "utf8").includes(
        `"${SHARE_NAME[0]}"`,
      ),
    );
    NodeAssert.match(
      NodeFS.readFileSync(NodePath.join(ROOT, "apps/mobile", SHARE_NAME[0]), "utf8"),
      /const displayName = config\.name;/,
    );
    NodeAssert.ok(NodeFS.existsSync(NodePath.join(ROOT, "apps/mobile", SHARE_NAME[1])));
  },
);

/** Expo's config plugins, where they are installed; elsewhere what runs them is skipped, and says so. */
const expo = (() => {
  try {
    return require(
      require.resolve("expo/config-plugins", { paths: [NodePath.join(ROOT, "apps/mobile")] }),
    );
  } catch {
    return undefined;
  }
})();
const withExpo = { skip: expo === undefined ? "Expo isn't installed" : false };

NodeTest.test(
  "Android's launcher says the app's shown name; the project keeps `name`",
  withExpo,
  () => {
    const config = require("./plugin.cjs")({
      name: PRODUCT,
      scheme: [IOS_SCHEME, SCHEME],
      ios: { bundleIdentifier: IOS_BUNDLE_ID },
      extra: { appVariant: "production", noGroup: true },
    });
    NodeAssert.equal(config.name, PRODUCT);
    const strings = {
      resources: {
        string: [
          { $: { name: "app_name" }, _: PRODUCT },
          { $: { name: "x" }, _: "y" },
        ],
      },
    };
    return config.mods.android.strings({ modRequest: {}, modResults: strings }).then((done: any) =>
      NodeAssert.deepEqual(done.modResults.resources.string, [
        { $: { name: "app_name" }, _: DISPLAY_NAME },
        { $: { name: "x" }, _: "y" },
      ]),
    );
  },
);

NodeTest.test("the share sheet names the app as its home screen does", withExpo, async () => {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "inv-share-"));
  try {
    const plist = NodePath.join(folder, "expo-sharing-extension", "Info.plist");
    NodeFS.mkdirSync(NodePath.dirname(plist));
    NodeFS.writeFileSync(plist, `<key>CFBundleDisplayName</key>\n<string>${PRODUCT}</string>`);
    const config = require("./share-name.cjs")({ name: PRODUCT });
    NodeAssert.equal(config.name, PRODUCT);
    await config.mods.ios.dangerous({ modRequest: { platformProjectRoot: folder } });
    NodeAssert.equal(
      NodeFS.readFileSync(plist, "utf8"),
      `<key>CFBundleDisplayName</key>\n<string>${DISPLAY_NAME}</string>`,
    );
  } finally {
    NodeFS.rmSync(folder, { recursive: true });
  }
});

NodeTest.test(
  "the header's brand title is read out as the name it shows, wherever upstream names it",
  () => {
    for (const [file, said] of [
      [
        "apps/mobile/src/features/layout/workspace/WorkspaceRootScreen.tsx",
        `\${{ product: "${DISPLAY_NAME}" }}, \${{ title: tabTitle }}\``,
      ],
      [
        "apps/mobile/src/features/threads/ThreadNavigationSidebar.tsx",
        `\${{ appName: "${DISPLAY_NAME}" }}, Threads\``,
      ],
    ] as const) {
      const at = NodePath.join(ROOT, file);
      NodeAssert.ok(phoneWords(NodeFS.readFileSync(at, "utf8"), at).includes(said), file);
    }
    // A sentence that names the app says the fork's word.
    NodeAssert.equal(
      phoneWords('gt`Install ${{ product: "T3 Code" }} ${{ version: v }}.`'),
      'gt`Install ${{ product: "Invincible" }} ${{ version: v }}.`',
    );
  },
);

NodeTest.test("a build's number is the UTC minute, above the last SwiftUI build", () => {
  NodeAssert.equal(buildNumber(undefined), "1");
  NodeAssert.equal(buildNumber("202612031200"), "202612031200");
  for (const wrong of ["202612010212", "2026120312", "x"])
    NodeAssert.throws(() => buildNumber(wrong));
});

// Android installs a build over the existing app only with a higher version code, and that app's were the minutes since 2026
// began, from the same UTC-minute build number (apps/android/app/build.gradle.kts in the old repository).
NodeTest.test(
  "Android's version code is the build's minutes since 2026 began, as the existing app's were",
  () => {
    NodeAssert.equal(versionCode(undefined), 1);
    // A build no later than the existing app's last has no version code: it wouldn't install over that app.
    NodeAssert.throws(() => versionCode("202611302151"));
    NodeAssert.equal(
      versionCode("202612031200"),
      (Date.UTC(2026, 11, 3, 12, 0) - Date.UTC(2026, 0, 1)) / 60_000,
    );
    // Above the existing app's last release, android-202611302151.
    NodeAssert.ok(
      versionCode("202612031200") >
        (Date.UTC(2026, 10, 30, 21, 51) - Date.UTC(2026, 0, 1)) / 60_000,
    );
    for (const variant of ["production", "preview"] as const) {
      const before = process.env.INVINCIBLE_BUILD;
      process.env.INVINCIBLE_BUILD = "202612031200";
      try {
        const config = withFork(upstream(variant, "com.t3tools.t3code")) as any;
        NodeAssert.equal(config.android.versionCode, versionCode("202612031200"));
      } finally {
        if (before === undefined) delete process.env.INVINCIBLE_BUILD;
        else process.env.INVINCIBLE_BUILD = before;
      }
    }
  },
);

NodeTest.test("the Android app is the existing Invincible app", () => {
  NodeAssert.equal(ANDROID_PACKAGE, "sh.invincible.bot");
  NodeAssert.equal(ANDROID_PACKAGE, IOS_BUNDLE_ID);
});

NodeTest.test("upstream's config and Metro config end where the fork's are put, once each", () => {
  for (const edit of EDITS) {
    const text = NodeFS.readFileSync(NodePath.join(ROOT, edit.file), "utf8");
    const out = prepared(text, edit);
    NodeAssert.ok(out.includes(edit.to), edit.file);
    NodeAssert.throws(() => prepared(out.replace(edit.to, ""), edit), /is there 0 times/);
  }
});

NodeTest.test(
  "the Android app links no Expo observation, which stops its start with no Expo project",
  () => {
    // expo-image asks for ExpoObserve whenever it is linked; on Android its manager then throws for want of a project ID,
    // before the app is registered.
    const file = "apps/mobile/package.json";
    const text = NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8");
    const out = EDITS.filter((edit) => edit.file === file).reduce(
      (now, edit) => prepared(now, edit),
      text,
    );
    const autolinking = JSON.parse(out).expo.autolinking;
    NodeAssert.ok(autolinking.android?.exclude?.includes("expo-observe"));
    NodeAssert.deepEqual(
      { ...autolinking, android: undefined },
      { ...JSON.parse(text).expo.autolinking, android: undefined },
    );
    NodeAssert.ok(
      NodeFS.readFileSync(
        NodePath.join(ROOT, "fork/mobile/stubs", STAND_INS["expo-observe"]),
        "utf8",
      ).includes("export const Observe"),
    );
  },
);

NodeTest.test(
  "a copy is prepared whole or not at all: every edit is checked before a file is written",
  () => {
    const read = (file: string) => NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8");
    const files = preparedFiles(read);
    NodeAssert.deepEqual(
      [...files.keys()].sort(),
      [...new Set(EDITS.map((edit) => edit.file))].sort(),
    );
    // The last edit's file without its line: nothing comes back to write, the earlier files neither.
    const last = EDITS.at(-1)!;
    NodeAssert.throws(
      () =>
        preparedFiles((file) =>
          file === last.file ? read(file).replace(last.from, "") : read(file),
        ),
      /is there 0 times/,
    );
  },
);

NodeTest.test("the file that marks a copy prepared is written last, after every other edit", () => {
  NodeAssert.equal(EDITS[0]!.file, PREPARED_MARK);
  const writes = [
    ...preparedFiles((file) => NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8")),
  ];
  const order = inWriteOrder([...writes, ["apps/mobile/src/i18n/translations/de.json", "{}"]]).map(
    ([file]) => file,
  );
  NodeAssert.equal(order.at(-1), PREPARED_MARK);
  NodeAssert.equal(order.length, writes.length + 1);
});

NodeTest.test("the phone says the fork's name and port, and no T3 host", () => {
  for (const [from, to] of [
    ['msg("Open {app}", { app: "T3" })', 'msg("Open {app}", { app: "Invincible" })'],
    ['"Tap to connect in T3"', '"Tap to connect in Invincible"'],
    ['"t3code://"', '"invapp://"'],
    ['"192.168.1.100:3773"', '"192.168.1.100:7480"'],
    ["https://app.t3.codes", "https://unset.invalid"],
  ] as const)
    NodeAssert.equal(phoneWords(from), to);
});

NodeTest.test("T3's account, updates, observation and push service have stand-ins", () => {
  for (const name of Object.keys(STAND_INS))
    NodeAssert.ok(
      NodeFS.existsSync(NodePath.join(import.meta.dirname, "stubs", STAND_INS[name])),
      name,
    );
  NodeAssert.equal(
    standInFor("/x/node_modules/expo-notifications/build/index.js", "./getExpoPushTokenAsync"),
    "expoPush.ts",
  );
  NodeAssert.equal(standInFor("/x/src/a.ts", "./getExpoPushTokenAsync"), undefined);
});
