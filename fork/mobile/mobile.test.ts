// Run: node --test fork/mobile/mobile.test.ts
// The phone app's identity, as fork/mobile/prepare.mjs puts it on upstream's config in a copy that is built. The app itself
// is built on a Mac (Xcode); this holds what can be held without one.
import * as NodeAssert from "node:assert/strict";
import * as NodeFS from "node:fs";
import * as NodeModule from "node:module";
import * as NodePath from "node:path";
import * as NodeTest from "node:test";

import { ANDROID_PACKAGE, IOS_BUNDLE_ID, IOS_SCHEME, MOBILE_VERSION, SCHEME } from "../ids.ts";
import { buildNumber, withFork } from "./config.ts";
import { EDITS, prepared } from "./prepare.mjs";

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
  });

NodeTest.test("a build's number is the UTC minute, above the last SwiftUI build", () => {
  NodeAssert.equal(buildNumber(undefined), "1");
  NodeAssert.equal(buildNumber("202612031200"), "202612031200");
  for (const wrong of ["202612010212", "2026120312", "x"])
    NodeAssert.throws(() => buildNumber(wrong));
});

NodeTest.test("upstream's config and Metro config end where the fork's are put, once each", () => {
  for (const edit of EDITS) {
    const text = NodeFS.readFileSync(NodePath.join(ROOT, edit.file), "utf8");
    const out = prepared(text, edit);
    NodeAssert.ok(out.includes(edit.to), edit.file);
    NodeAssert.throws(() => prepared(out.replace(edit.to, ""), edit), /is there 0 times/);
  }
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
