// Run: node --test fork/mobile/mobile.test.ts
// The phone app's identity, as fork/mobile/prepare.mjs puts it on upstream's config in a copy that is built. The app itself
// is built on a Mac (Xcode); this holds what can be held without one.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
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
import { leftIn, namesOfT3, shipped } from "./check-native.mjs";
import {
  EDITS,
  PREPARED_MARK,
  inWriteOrder,
  prepared,
  preparedFiles,
  writeInside,
} from "./prepare.mjs";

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
  "the phone's stock theme takes the glass I's ice for focus and the primary action",
  () => {
    const file = "apps/mobile/generated-uniwind-themes.css";
    const text = NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8");
    const out = EDITS.filter((edit) => edit.file === file).reduce(
      (now, edit) => prepared(now, edit),
      text,
    );
    // The stock theme's light and dark blocks come first; other themes follow, untouched.
    const stock = out.slice(0, out.indexOf("--color-md-link: #3b70f1;"));
    for (const token of ["focus", "primary", "primary-text"])
      NodeAssert.match(
        stock,
        new RegExp(`--color-${token}: #3b6987;[\\s\\S]*--color-${token}: #99c5df;`),
        token,
      );
    NodeAssert.match(stock, /--color-primary: #99c5df;[^]*?--color-primary-foreground: #0e171e;/);
    for (const token of ["switch-active-track", "update-foreground"])
      NodeAssert.match(
        stock,
        new RegExp(`--color-${token}: #3b6987;[\\s\\S]*--color-${token}: #99c5df;`),
        token,
      );
    // Links and a message's skill chips are content, not the brand: they keep upstream's colours.
    const brand = stock.replace(
      /--color-(?:md-link|user-bubble-skill-foreground): #[0-9a-f]+;/g,
      "",
    );
    NodeAssert.doesNotMatch(brand, /#1b4ed8;|#346bf1;|#4b7cf3;|#51a2ff;/);
    NodeAssert.equal(
      out.slice(out.indexOf("--color-md-link: #3b70f1;")),
      text.slice(text.indexOf("--color-md-link: #3b70f1;")),
    );
  },
);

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
    // The iPhone's exclusions are appstore.test.ts's.
    NodeAssert.deepEqual(
      { ...autolinking, android: undefined, ios: undefined },
      { ...JSON.parse(text).expo.autolinking, android: undefined, ios: undefined },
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

NodeTest.test(
  "the strings the phone's native code ships say the fork's words, and none of them names T3 once prepared",
  () => {
    const read = (file: string) => NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8");
    const files = preparedFiles(read);
    NodeAssert.deepEqual(leftIn(ROOT, files), []);
    const at = (file: string) => files.get(file) ?? read(file);
    const controls = "apps/mobile/modules/t3-native-controls";
    // A sentence, and the folder saved photos and videos are kept in, say the product's word.
    for (const file of ["T3NativeControlsModule.swift", "T3NativeImageViewer.swift"])
      NodeAssert.ok(
        at(`${controls}/ios/${file}`).includes(`"Allow ${PRODUCT} to add photos in Settings."`),
        file,
      );
    NodeAssert.ok(
      at(
        `${controls}/android/src/main/java/expo/modules/t3nativecontrols/T3NativeControlsModule.kt`,
      ).includes(`DIRECTORY_PICTURES}/${PRODUCT}"`),
    );
    // A clipboard entry's label is the app's name as it is shown.
    const composer = at(
      "apps/mobile/modules/t3-composer-editor/android/src/main/java/expo/modules/t3composereditor/T3ComposerEditorModule.kt",
    );
    NodeAssert.equal(composer.split(`"${DISPLAY_NAME}"`).length - 1, 3);
  },
);

NodeTest.test(
  "check-native.mjs refuses shipped native code that names T3 anywhere, unless the line is allowed with a reason",
  () => {
    const file = "apps/mobile/modules/a/ios/A.swift";
    type Allowed = { file: string; line: string; reason: string }[];
    const lines = (source: string[], allowed?: Allowed) =>
      namesOfT3(source.join("\n"), file, allowed).map(({ line }) => line);
    // The raw text, no language parsed: a string, a comment, a multi-line string and an escaped space each count. An
    // identifier, which has no space, doesn't.
    NodeAssert.deepEqual(
      lines([
        'let a = "Open T3 Code"',
        '// Example: "T3 Connect"',
        'let message = """',
        "Allow T3 Code to add photos.",
        '"""',
        'let b = "T3\\u{20}Chat", c = "T3\\u0020Code"',
        'const char *d = "T3\\x20Code", *e = "T3\\040Code";',
        'let f = URL(string: "https://t3.example/?app=T3%20Code")',
        "T3CodeModule()",
      ]),
      [1, 2, 4, 6, 7, 8],
    );
    // An allowed line passes only as it is written, and in its own file.
    const allowed = [{ file, line: "// Matches T3 Code's web composer.", reason: "a test's" }];
    NodeAssert.deepEqual(
      lines(["// Matches T3 Code's web composer.", "// Matches T3 Code's composer."], allowed),
      [2],
    );
    NodeAssert.deepEqual(
      namesOfT3("// Matches T3 Code's web composer.", "apps/mobile/modules/b/ios/B.swift", allowed),
      [{ line: 1, text: "// Matches T3 Code's web composer." }],
    );
    NodeAssert.deepEqual(
      shipped([
        "apps/mobile/modules/a/ios/A.swift",
        "apps/mobile/modules/a/tests/ios/ATests.swift",
        "apps/mobile/modules/a/android/src/test/java/A.kt",
        "apps/mobile/src/a.ts",
      ]),
      ["apps/mobile/modules/a/ios/A.swift"],
    );
    const run = NodeChildProcess.spawnSync(
      process.execPath,
      [NodePath.join(import.meta.dirname, "check-native.mjs"), ROOT],
      { encoding: "utf8" },
    );
    NodeAssert.equal(run.status, 1, run.stdout);
    NodeAssert.match(run.stdout, /T3NativeImageViewer\.swift:\d+\t.*"Allow T3 Code to add photos/);
  },
);

NodeTest.test("a link out of the copy is neither read nor written", () => {
  const dir = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "inv-links-"));
  try {
    const copy = NodePath.join(dir, "copy");
    const ios = "apps/mobile/modules/m/ios";
    NodeFS.mkdirSync(NodePath.join(copy, ios), { recursive: true });
    NodeFS.mkdirSync(NodePath.join(copy, "native"));
    NodeFS.writeFileSync(NodePath.join(dir, "Outside.swift"), 'let a = "T3 Code"\n');
    NodeFS.writeFileSync(NodePath.join(copy, "native/Inside.swift"), 'let b = "T3 Code"\n');
    NodeFS.writeFileSync(NodePath.join(copy, ios, "Own.swift"), "let c = 1\n");
    NodeFS.symlinkSync(NodePath.join(dir, "Outside.swift"), NodePath.join(copy, ios, "Out.swift"));
    NodeFS.symlinkSync("../../../../../native/Inside.swift", NodePath.join(copy, ios, "In.swift"));
    // A link's file is read only inside the copy; one out of it fails the check unread.
    NodeAssert.deepEqual(leftIn(copy).sort(), [
      `${ios}/In.swift:1\tlet b = "T3 Code"`,
      `${ios}/Out.swift\tnot read: no file inside the copy, but a link out of it or to nothing`,
    ]);
    // Nothing is written through a link, nor anything written with it.
    const writes = [`${ios}/Own.swift`, `${ios}/Out.swift`, `${ios}/In.swift`].map((file) => [
      file,
      "x",
    ]);
    NodeAssert.throws(() => writeInside(copy, writes), /Out\.swift, .*In\.swift$/);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(dir, "Outside.swift"), "utf8"),
      'let a = "T3 Code"\n',
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(copy, "native/Inside.swift"), "utf8"),
      'let b = "T3 Code"\n',
    );
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(copy, ios, "Own.swift"), "utf8"),
      "let c = 1\n",
    );
    writeInside(copy, [[`${ios}/Own.swift`, "let c = 2\n"]]);
    NodeAssert.equal(
      NodeFS.readFileSync(NodePath.join(copy, ios, "Own.swift"), "utf8"),
      "let c = 2\n",
    );
  } finally {
    NodeFS.rmSync(dir, { recursive: true, force: true });
  }
});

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

NodeTest.test(
  "prepare.mjs re-keys mobile translations, preserves existing keys, drops residual T3, and keeps Spanish/Polish intact",
  async (t) => {
    const gtPkg = NodePath.join(ROOT, "apps", "mobile", "node_modules", "gt", "package.json");
    if (!NodeFS.existsSync(gtPkg)) {
      return t.skip("gt isn't installed here, as in the upstream sync, which runs on Node alone");
    }
    const prep = (await import("./prepare.mjs")) as Record<string, unknown>;
    const preparedTranslations = prep.preparedTranslations as
      | ((
          root: string,
          read: (file: string) => string,
        ) => Promise<Array<readonly [string, string]>>)
      | undefined;
    NodeAssert.equal(
      typeof preparedTranslations,
      "function",
      "prepare.mjs must export preparedTranslations",
    );
    const read = (file: string) => NodeFS.readFileSync(NodePath.join(ROOT, file), "utf8");
    const entries = await preparedTranslations!(ROOT, read);
    const byName = new Map(entries.map(([file, text]) => [NodePath.basename(file), text]));
    const de = JSON.parse(byName.get("de.json")!) as Record<string, unknown>;
    // Reworded mobile keys restored
    NodeAssert.equal(de["802889e7ba3cc07d"], "Umgebungen verwalten");
    NodeAssert.equal(de["03bc8a7318d5c286"], undefined, "dead old key pruned");
    NodeAssert.equal(de["613fe02481d0de04"], "Umgebung entfernen");
    NodeAssert.equal(de["c799e4f42463451c"], undefined, "dead old key pruned");
    // Existing target key "Server" preserved; dead "Environment" pruned
    NodeAssert.equal(de["c147bd28217fd690"], "Server");
    NodeAssert.equal(de["276c164b589875ce"], undefined);
    // Meaning-changed REWRITTEN_COPY excluded
    NodeAssert.equal(de["684c6b4c51431f02"], undefined);
    // Zero residual /\bT3/ in any prepared mobile catalog (preserves withoutT3 invariant)
    for (const [name, text] of byName) {
      NodeAssert.doesNotMatch(text, /\bT3/, `${name} still carries T3`);
    }
    // Spanish/Polish never corrupted by English a->an rule
    NodeAssert.doesNotMatch(byName.get("es.json")!, /\b[Aa]n Invincible\b/);
    NodeAssert.doesNotMatch(byName.get("pl.json")!, /działan Invincible|\b[Aa]n Invincible\b/);
  },
);
