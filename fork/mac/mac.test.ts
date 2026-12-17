// Run: node --test fork/mac/mac.test.ts
// What the Mac app is signed as. The app is a made-up one, signed ad hoc (no keychain); only a Mac can, elsewhere those
// tests are skipped and say so.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { DESKTOP_ID, DISPLAY_NAME, PRODUCT } from "../ids.ts";
import { EDITS, reworded } from "../reword.mjs";

const HERE = import.meta.dirname;
const NEEDED = [
  "NSLocalNetworkUsageDescription",
  "NSCalendarsUsageDescription",
  "NSCameraUsageDescription",
  "NSMicrophoneUsageDescription",
  "NSAppleEventsUsageDescription",
  "NSScreenCaptureUsageDescription",
];
const run = (command: string, args: ReadonlyArray<string>, env: Record<string, string> = {}) =>
  NodeChildProcess.spawnSync(command, args, {
    encoding: "utf8",
    env: { PATH: "/usr/bin:/bin:/usr/sbin:/sbin", ...env },
  });

/** An app with what upstream's has that matters here: an id, texts, a framework, a helper, a program of its own. */
function app(
  folder: string,
  texts: ReadonlyArray<string>,
  { id = DESKTOP_ID, words = "Invincible needs this", feed = false, shown = "Invincible" } = {},
): string {
  const at = NodePath.join(folder, "Invincible.app");
  const contents = NodePath.join(at, "Contents");
  const bundle = (
    path: string,
    bundleId: string,
    name: string,
    extra: Record<string, string> = {},
  ) => {
    NodeFS.mkdirSync(path, { recursive: true });
    NodeFS.writeFileSync(
      NodePath.join(path, "Info.plist"),
      `<?xml version="1.0" encoding="UTF-8"?><plist version="1.0"><dict>${Object.entries({
        CFBundleIdentifier: bundleId,
        CFBundleExecutable: name,
        CFBundleName: name,
        CFBundlePackageType: "APPL",
        ...extra,
      })
        .map(([key, value]) => `<key>${key}</key><string>${value}</string>`)
        .join("")}</dict></plist>`,
    );
  };
  const program = (path: string) => {
    NodeFS.mkdirSync(NodePath.dirname(path), { recursive: true });
    NodeFS.copyFileSync("/usr/bin/true", path);
    NodeFS.chmodSync(path, 0o755);
  };
  // electron-builder names the app, its program and what it shows after the product: Invincible.
  bundle(contents, id, "Invincible", {
    CFBundleDisplayName: shown,
    NSHumanReadableCopyright: "theirs",
    ...Object.fromEntries(texts.map((key) => [key, words])),
  });
  program(NodePath.join(contents, "MacOS/Invincible"));
  program(NodePath.join(contents, "Resources/helper"));
  if (feed)
    NodeFS.writeFileSync(NodePath.join(contents, "Resources/app-update.yml"), "provider: github\n");
  const helper = NodePath.join(contents, "Frameworks/Invincible Helper.app/Contents");
  bundle(helper, `${id}.helper`, "Invincible Helper");
  program(NodePath.join(helper, "MacOS/Invincible Helper"));
  const framework = NodePath.join(contents, "Frameworks/Test.framework");
  program(NodePath.join(framework, "Versions/A/Test"));
  bundle(NodePath.join(framework, "Versions/A/Resources"), `${id}.framework`, "Test");
  NodeFS.symlinkSync("A", NodePath.join(framework, "Versions/Current"));
  NodeFS.symlinkSync("Versions/Current/Test", NodePath.join(framework, "Test"));
  NodeFS.symlinkSync("Versions/Current/Resources", NodePath.join(framework, "Resources"));
  return at;
}

const mac = {
  skip: NodeFS.existsSync("/usr/libexec/PlistBuddy") ? false : "only a Mac signs an app",
};
const signed = (at: string) =>
  run("/bin/bash", [NodePath.join(HERE, "sign.sh"), at], { SIGN_IDENTITY: "-" });
function inFolder(body: (folder: string) => void) {
  const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "invincible-sign-"));
  try {
    body(folder);
  } finally {
    NodeFS.rmSync(folder, { recursive: true });
  }
}

NodeTest.test(
  "the fork's app is signed, says it is unofficial, and keeps every text it asks with",
  mac,
  () =>
    inFolder((folder) => {
      const at = app(folder, NEEDED);
      const done = signed(at);
      NodeAssert.equal(done.status, 0, done.stderr);
      NodeAssert.equal(run("/usr/bin/codesign", ["--verify", "--deep", "--strict", at]).status, 0);
      NodeAssert.match(
        run("/usr/libexec/PlistBuddy", [
          "-c",
          "Print :NSHumanReadableCopyright",
          `${at}/Contents/Info.plist`,
        ]).stdout,
        /^Unofficial\./,
      );
    }),
);
for (const [why, made, said] of [
  [
    "it lost a text it needs",
    (folder: string) => app(folder, NEEDED.slice(1)),
    /has no NSLocalNetworkUsageDescription/,
  ],
  [
    "it is T3 Code's id",
    (folder: string) => app(folder, NEEDED, { id: "com.t3tools.t3code" }),
    /isn't sh\.invincible\.desk's/,
  ],
  [
    "a text names T3 Code",
    (folder: string) => app(folder, NEEDED, { words: "T3 Code needs this" }),
    /still names T3 Code/,
  ],
  [
    "it has an update feed",
    (folder: string) => app(folder, NEEDED, { feed: true }),
    /has an update feed/,
  ],
] as const)
  NodeTest.test(`an app is not signed where ${why}`, mac, () =>
    inFolder((folder) => {
      const done = signed(made(folder));
      NodeAssert.notEqual(done.status, 0);
      NodeAssert.match(done.stderr, said);
    }),
  );
NodeTest.test("signing looks before and after", () => {
  const text = NodeFS.readFileSync(NodePath.join(HERE, "sign.sh"), "utf8");
  NodeAssert.ok(text.indexOf('"$HERE/plist.sh" "$APP"') < text.indexOf("codesign --verify"));
  NodeAssert.match(text.trimEnd(), /"\$HERE\/plist\.sh" --check "\$APP"$/);
  NodeAssert.ok(
    NodeFS.readFileSync(NodePath.join(HERE, "plist.sh"), "utf8").includes(`ID=${DESKTOP_ID}`),
  );
});

/** The bundle's names as macOS reads them: what it shows (localized), and the bundle's own. */
function names(at: string) {
  const read = run("/usr/bin/osascript", [
    "-l",
    "JavaScript",
    "-e",
    `ObjC.import("Foundation");
const bundle = $.NSBundle.bundleWithPath(${JSON.stringify(at)});
const of = (dictionary, key) => ObjC.unwrap(dictionary.objectForKey(key));
JSON.stringify([bundle.localizedInfoDictionary, bundle.infoDictionary].map((dictionary) =>
  ["CFBundleDisplayName", "CFBundleName", "CFBundleExecutable", "CFBundleIdentifier"].map((key) => of(dictionary, key))));`,
  ]);
  NodeAssert.equal(read.status, 0, read.stderr);
  const [shown, own] = JSON.parse(read.stdout) as Array<Array<string>>;
  return { shown: shown!.slice(0, 2), own: own! };
}
const named = (at: string) => run("/bin/bash", [NodePath.join(HERE, "display-name.sh"), at]);

NodeTest.test(
  "macOS shows the app as Invincible Wrangler; its file, names, program and id stay, and it signs as before",
  mac,
  () =>
    inFolder((folder) => {
      const at = app(folder, NEEDED);
      const done = named(at);
      NodeAssert.equal(done.status, 0, done.stderr);
      NodeAssert.deepEqual(names(at), {
        shown: [DISPLAY_NAME, DISPLAY_NAME],
        own: [PRODUCT, PRODUCT, PRODUCT, DESKTOP_ID],
      });
      NodeAssert.equal(NodePath.basename(at), `${PRODUCT}.app`);
      // What tells Finder the app has a localized name (Apple's Information Property List reference).
      NodeAssert.equal(
        run("/usr/libexec/PlistBuddy", [
          "-c",
          "Print :LSHasLocalizedDisplayName",
          `${at}/Contents/Info.plist`,
        ]).stdout.trim(),
        "true",
      );
      const signedNow = signed(at);
      NodeAssert.equal(signedNow.status, 0, signedNow.stderr);
      NodeAssert.equal(run("/usr/bin/codesign", ["--verify", "--deep", "--strict", at]).status, 0);
      NodeAssert.deepEqual(names(at).shown, [DISPLAY_NAME, DISPLAY_NAME]);
      // The name is sealed with the rest: changed after signing, the app no longer verifies.
      NodeFS.writeFileSync(
        NodePath.join(at, "Contents/Resources/en.lproj/InfoPlist.strings"),
        '"CFBundleDisplayName" = "Someone Else";\n',
      );
      NodeAssert.notEqual(
        run("/usr/bin/codesign", ["--verify", "--deep", "--strict", at]).status,
        0,
      );
    }),
);

NodeTest.test(
  "the name is refused where macOS wouldn't show it, or where the app has words of its own there",
  mac,
  () =>
    inFolder((folder) => {
      const renamed = named(app(NodePath.join(folder, "a"), NEEDED, { shown: "Invincible 2" }));
      NodeAssert.notEqual(renamed.status, 0);
      NodeAssert.match(renamed.stderr, /CFBundleDisplayName isn't Invincible/);
      const at = app(NodePath.join(folder, "b"), NEEDED);
      NodeFS.mkdirSync(NodePath.join(at, "Contents/Resources/de.lproj"));
      NodeFS.writeFileSync(NodePath.join(at, "Contents/Resources/de.lproj/InfoPlist.strings"), "");
      const theirs = named(at);
      NodeAssert.notEqual(theirs.status, 0);
      NodeAssert.match(theirs.stderr, /has an InfoPlist\.strings of its own/);
    }),
);

NodeTest.test(
  "electron-builder's afterPack runs upstream's, then names the Mac app and bundles its workflows, and only for the Mac app",
  mac,
  async () => {
    const folder = NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "invincible-pack-"));
    const before = process.env.T3CODE_DESKTOP_UNTRUSTED_BUNDLE;
    // Upstream's half prepares a compile cache by running the bundle, which a made-up app hasn't: it skips an untrusted one.
    process.env.T3CODE_DESKTOP_UNTRUSTED_BUNDLE = "true";
    try {
      const afterPack = (await import("./after-pack.cjs")).default;
      const at = app(folder, NEEDED);
      const context = (platform: string) => ({
        appOutDir: folder,
        electronPlatformName: platform,
        arch: 3,
        packager: { appInfo: { productFilename: PRODUCT }, executableName: "invapp" },
      });
      await afterPack(context("linux"));
      NodeAssert.ok(!NodeFS.existsSync(NodePath.join(at, "Contents/Resources/en.lproj")));
      NodeAssert.ok(!NodeFS.existsSync(NodePath.join(at, "Contents/Resources/fork/workflows")));
      await afterPack(context("darwin"));
      NodeAssert.deepEqual(names(at).shown, [DISPLAY_NAME, DISPLAY_NAME]);
      const bundled = NodePath.join(at, "Contents/Resources/fork/workflows");
      const source = NodePath.join(HERE, "../workflows");
      for (const file of ["bot.ts", "pr-loop.ts", "team.ts", "lib/bot.mjs"]) {
        NodeAssert.equal(
          NodeFS.readFileSync(NodePath.join(bundled, file), "utf8"),
          NodeFS.readFileSync(NodePath.join(source, file), "utf8"),
          file,
        );
      }
      for (const skipped of ["bot.test.ts", "BOTS.md", "TEAM.md", "tsconfig.json"]) {
        NodeAssert.ok(!NodeFS.existsSync(NodePath.join(bundled, skipped)), skipped);
      }
      const signedNow = signed(at);
      NodeAssert.equal(signedNow.status, 0, signedNow.stderr);
      NodeAssert.equal(run("/usr/bin/codesign", ["--verify", "--deep", "--strict", at]).status, 0);
    } finally {
      if (before === undefined) delete process.env.T3CODE_DESKTOP_UNTRUSTED_BUNDLE;
      else process.env.T3CODE_DESKTOP_UNTRUSTED_BUNDLE = before;
      NodeFS.rmSync(folder, { recursive: true });
    }
  },
);

NodeTest.test(
  "both Mac builds package with the fork's afterPack, which says the fork's name",
  () => {
    const root = NodePath.join(HERE, "../..");
    const read = (file: string) => NodeFS.readFileSync(NodePath.join(root, file), "utf8");
    const [edit] = EDITS;
    const built = reworded(read(edit!.file), edit!.file);
    NodeAssert.equal(built.split(edit!.to).length, 2);
    NodeAssert.ok(!built.includes(edit!.from));
    // A build retried in the copy it reworded meets its own edit, exactly as it left it, and leaves it so.
    NodeAssert.equal(reworded(built, edit!.file), built);
    for (const file of [
      "scripts/build-desktop-artifact.ts",
      "scripts/prepare-server-compile-cache.cjs",
    ]) {
      const once = reworded(read(file), file);
      NodeAssert.equal(reworded(once, file), once, file);
    }
    // Anything else is refused: neither there, both there, or either more than once.
    for (const wrong of [
      read(edit!.file).replace(edit!.from, ""),
      read(edit!.file).replace(edit!.from, `${edit!.from}, ${edit!.to}`),
      read(edit!.file).replace(edit!.from, `${edit!.from}, ${edit!.from}`),
      built.replace(edit!.to, `${edit!.to}, ${edit!.to}`),
    ])
      NodeAssert.throws(() => reworded(wrong, edit!.file), /is there \d times/);
    // Anything else is only reworded.
    NodeAssert.equal(
      reworded('const a = "T3 Code";', "scripts/other.ts"),
      'const a = "Invincible";',
    );
    for (const build of ["fork/mac/build.sh", "fork/mini-build.sh"])
      NodeAssert.ok(read(build).includes(`node fork/reword.mjs ${edit!.file} `), build);
    NodeAssert.match(
      read("fork/mac/after-pack.cjs"),
      /require\("\.\.\/\.\.\/scripts\/prepare-server-compile-cache\.cjs"\)/,
    );
    NodeAssert.ok(
      NodeFS.existsSync(NodePath.join(root, "scripts/prepare-server-compile-cache.cjs")),
    );
    NodeAssert.ok(read("fork/mac/display-name.sh").includes(`NAME="${DISPLAY_NAME}"`));
  },
);
