// Looks through a built phone app (Invincible.app): whose it is, and that no T3 host, id or name and no service of theirs
// (account, updates, traces, push) is left in any of its binaries or its JavaScript. With a folder of entitlements (<bundle
// id>.plist), what it asks of the phone too. INVINCIBLE_NO_GROUP=1 is the build with no app group. What the app may do
// otherwise (transport, background modes, microphone) is upstream's, and isn't looked at here.
// usage: node fork/mobile/look-through.mjs <app> [build [entitlements]]
import * as NodeChildProcess from "node:child_process";
import * as NodeFS from "node:fs";
import * as NodePath from "node:path";
import { clerkKeys } from "./clerkKey.mjs";
import { IOS_BUNDLE_ID, IOS_SCHEME, LAST_SWIFT_BUILD, MOBILE_VERSION, SCHEME } from "../ids.ts";

const [app, build, entitlements] = process.argv.slice(2);
const group = process.env.INVINCIBLE_NO_GROUP !== "1";
const wrong = [];
const is = (what, got, wanted) => {
  if (JSON.stringify(got) !== JSON.stringify(wanted))
    wrong.push(`${what}: ${JSON.stringify(got)}, not ${JSON.stringify(wanted)}`);
};
const plist = (file) =>
  JSON.parse(
    NodeChildProcess.execFileSync("plutil", ["-convert", "json", "-o", "-", file], {
      encoding: "utf8",
    }),
  );

const info = plist(NodePath.join(app, "Info.plist"));
is("id", info.CFBundleIdentifier, IOS_BUNDLE_ID);
is("name", info.CFBundleDisplayName, "Invincible");
is("version", info.CFBundleShortVersionString, MOBILE_VERSION);
if (build !== undefined) is("build", info.CFBundleVersion, build);
if (!(Number(info.CFBundleVersion) > LAST_SWIFT_BUILD))
  wrong.push(`build ${info.CFBundleVersion} is not above ${LAST_SWIFT_BUILD}`);
is(
  "schemes",
  info.CFBundleURLTypes?.flatMap((type) => type.CFBundleURLSchemes).sort(),
  [SCHEME, IOS_SCHEME].sort(),
);
for (const key of ["NSBonjourServices", "EXUpdatesURL"])
  if (key in info) wrong.push(`${key} is in Info.plist`);
const plugins = NodePath.join(app, "PlugIns");
const extensions = NodeFS.existsSync(plugins)
  ? NodeFS.readdirSync(plugins).map(
      (name) => plist(NodePath.join(plugins, name, "Info.plist")).CFBundleIdentifier,
    )
  : [];
is(
  "extensions",
  extensions.sort(),
  group ? [`${IOS_BUNDLE_ID}.sharing`, `${IOS_BUNDLE_ID}.widgets`] : [],
);
is("Live Activities", info.NSSupportsLiveActivities ?? false, group);
is(
  "its group's name",
  info.ExpoWidgetsAppGroupIdentifier,
  group ? `group.${IOS_BUNDLE_ID}` : undefined,
);
if (entitlements !== undefined) {
  const groups = group
    ? { "com.apple.security.application-groups": [`group.${IOS_BUNDLE_ID}`] }
    : {};
  const wanted = {
    [IOS_BUNDLE_ID]: {
      "aps-environment": "production",
      ...groups,
      "keychain-access-groups": [`$(AppIdentifierPrefix)${IOS_BUNDLE_ID}`],
    },
  };
  for (const id of extensions) wanted[id] = groups;
  is(
    "entitlements",
    NodeFS.readdirSync(entitlements).sort(),
    Object.keys(wanted)
      .map((id) => `${id}.plist`)
      .sort(),
  );
  const sorted = (one) => Object.entries(one).sort(([a], [b]) => (a < b ? -1 : 1));
  for (const [id, one] of Object.entries(wanted))
    if (NodeFS.existsSync(NodePath.join(entitlements, `${id}.plist`)))
      is(
        `${id}'s entitlements`,
        sorted(plist(NodePath.join(entitlements, `${id}.plist`))),
        sorted(one),
      );
}

const RULES = [
  [
    "host",
    /[a-z0-9.-]*\bt3\.(?:codes|chat|tools|gg)\b|ingest\.t3|api\.axiom\.co|posthog\.com|phc_[A-Za-z0-9]{20}|clerk\.accounts|clerk\.com|exp\.host\/--|o\d+\.ingest\.(?:us\.)?sentry\.io|u\.expo\.dev/g,
  ],
  ["repository", /pingdotgg/g],
  ["id", /com\.t3tools\.[A-Za-z0-9.]+/g],
  ["name", /\bT3(?: |%20)(?:Code|Connect|Chat)\b/g],
  ["key", { [Symbol.matchAll]: clerkKeys }],
];
// The licences name whose work is in the app, and where it is from. (Hermes keeps strings one after another, unseparated.)
const ALLOWED = [
  /derived from the T3 Code source code/,
  /Copyright \(c\) \d{4} T3/,
  /https:\/\/clerk\.com\//,
  /github\.com\/pingdotgg\/react-native-screens/,
];
const seen = new Map();
(function walk(target) {
  if (NodeFS.lstatSync(target).isSymbolicLink()) return;
  if (NodeFS.statSync(target).isDirectory())
    return NodeFS.readdirSync(target).forEach((name) => walk(NodePath.join(target, name)));
  if (/\.(?:png|jpe?g|car|ttf|otf|woff2?|mp4|caf)$/.test(target)) return;
  const bytes = NodeFS.readFileSync(target);
  // Hermes keeps a string that isn't all ASCII as UTF-16.
  for (const text of [
    bytes.toString("latin1"),
    bytes.toString("utf16le"),
    bytes.subarray(1).toString("utf16le"),
  ])
    for (const [kind, pattern] of RULES)
      for (const match of text.matchAll(pattern)) {
        const around = text.slice(
          Math.max(0, match.index - 40),
          match.index + match[0].length + 40,
        );
        if (ALLOWED.some((allowed) => allowed.test(around))) continue;
        const key = `${kind} ${match[0]} in ${NodePath.relative(app, target)}`;
        seen.set(key, around.replace(/[^\x20-\x7e]+/g, "·"));
      }
})(app);
for (const [key, around] of seen) wrong.push(`${key}: ${around}`);
console.log(
  `${info.CFBundleIdentifier} ${info.CFBundleShortVersionString} (${info.CFBundleVersion}), iOS ${info.MinimumOSVersion} and later`,
);
console.log(
  wrong.length === 0
    ? "nothing of T3's, and nothing it shouldn't have"
    : wrong.map((line) => `✗ ${line}`).join("\n"),
);
process.exit(wrong.length === 0 ? 0 : 1);
