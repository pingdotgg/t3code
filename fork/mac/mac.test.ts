// Run: node --test fork/mac/mac.test.ts
// What the Mac app is signed as. The app is a made-up one, signed ad hoc (no keychain); only a Mac can, elsewhere those
// tests are skipped and say so.
import * as NodeAssert from "node:assert/strict";
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { DESKTOP_ID } from "../ids.ts";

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
  { id = DESKTOP_ID, words = "Invincible needs this", feed = false } = {},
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
  bundle(contents, id, "Invincible", {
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
