import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { CliError, Command } from "effect/cli";

import {
  ANDREW_CODE,
  buildNumberAt,
  command,
  parseDotenv,
  pickMarketingVersion,
  readForkAppVersion,
  resolvedConfigProblems,
  signedAppProblems,
  signedKeychainGroups,
  t3ConnectProblems,
} from "./andrew-code-testflight.ts";

it.effect("ships the runner's version, else the larger of the fork's version and the floor", () =>
  Effect.gen(function* () {
    const pick = (forkVersion: string | undefined, requested?: string) =>
      pickMarketingVersion({ forkVersion, floor: "2.4.1", requested });
    assert.equal(yield* pick("2.0.0"), "2.4.1");
    assert.equal(yield* pick("2.4.1"), "2.4.1");
    assert.equal(yield* pick("2.10"), "2.10");
    assert.equal(yield* pick("3.0.0"), "3.0.0");
    assert.equal(yield* pick("2.0.0", "2.4.2"), "2.4.2");
    assert.equal(yield* pick("3.0.0", "2.4.2"), "2.4.2");
    assert.include((yield* pick(undefined).pipe(Effect.flip)).message, "Could not read");
    assert.include((yield* pick("3.0.0", "next").pipe(Effect.flip)).message, "must look like");
  }),
);

it("reads the version default the way upstream's version tooling does", () => {
  assert.equal(
    readForkAppVersion('  version: repoEnv.T3CODE_MOBILE_VERSION ?? "2.5.0",\n'),
    "2.5.0",
  );
  assert.equal(readForkAppVersion('  version: "2.5.0",\n'), undefined);
});

it("numbers builds by epoch seconds, above the earlier pipeline's numbers", () => {
  assert.equal(buildNumberAt(1_780_000_000_999), "1780000000");
});

it("reads only the active lines of a dotenv file", () => {
  assert.deepEqual(
    parseDotenv(
      '# T3CODE_RELAY_URL=https://old.example\nT3CODE_CLERK_JWT_TEMPLATE=t3-relay\nT3CODE_RELAY_URL="https://relay.t3.codes"\n',
    ),
    { T3CODE_CLERK_JWT_TEMPLATE: "t3-relay", T3CODE_RELAY_URL: "https://relay.t3.codes" },
  );
});

const goodConfig = {
  name: "Andrew Code",
  version: "2.4.1",
  ios: {
    bundleIdentifier: ANDREW_CODE.bundleId,
    appleTeamId: ANDREW_CODE.teamId,
    entitlements: { "keychain-access-groups": [ANDREW_CODE.keychainGroup] },
  },
  extra: {
    clerk: { publishableKey: "pk_live_x", jwtTemplate: "t3-relay" },
    relay: { url: "https://relay.t3.codes" },
  },
};

it("accepts the resolved config of the Andrew Code build", () => {
  assert.deepEqual(resolvedConfigProblems(goodConfig, "2.4.1"), []);
});

it("rejects the embedded config of an archive built without the public values", () => {
  assert.deepEqual(t3ConnectProblems(goodConfig), []);
  // What expo-constants embeds when xcodebuild runs without the build environment.
  const embedded = {
    name: "T3 Code Dev",
    extra: { clerk: { publishableKey: null, jwtTemplate: null }, relay: { url: null } },
  };
  assert.lengthOf(t3ConnectProblems(embedded), 3);
});

it("rejects a config that drops the keychain group or hides T3 Connect", () => {
  const broken = {
    ...goodConfig,
    ios: { ...goodConfig.ios, entitlements: {} },
    extra: { clerk: { publishableKey: " ", jwtTemplate: null }, relay: {} },
  };
  const problems = resolvedConfigProblems(broken, "2.4.1");
  assert.lengthOf(problems, 4);
  assert.include(problems[0], "keychain-access-groups");
  assert.include(problems.join("\n"), "extra.clerk.publishableKey is empty");
  assert.include(problems.join("\n"), "extra.clerk.jwtTemplate is empty");
  assert.include(problems.join("\n"), "extra.relay.url is empty");
});

it("rejects a config for another app", () => {
  const problems = resolvedConfigProblems(
    { ...goodConfig, name: "T3 Code", ios: { ...goodConfig.ios, appleTeamId: "ARK85ZXQ4Z" } },
    "2.4.2",
  );
  assert.deepEqual(
    problems.map((problem) => problem.split(" ")[0]),
    ["name", "version", "ios.appleTeamId"],
  );
});

const signedEntitlements = `<?xml version="1.0" encoding="UTF-8"?>
<plist version="1.0"><dict>
<key>application-identifier</key><string>RZY3NS8FM2.ai.makenewfriends.t3code</string>
<key>keychain-access-groups</key>
<array>
  <string>RZY3NS8FM2.com.t3tools.t3code</string>
</array>
</dict></plist>`;

it("finds the keychain groups in signed entitlements", () => {
  assert.deepEqual(signedKeychainGroups(signedEntitlements), ["RZY3NS8FM2.com.t3tools.t3code"]);
  assert.deepEqual(signedKeychainGroups("<plist><dict></dict></plist>"), []);
});

it("refuses an archive without the keychain group or with another bundle ID", () => {
  assert.deepEqual(
    signedAppProblems({
      bundleId: ANDREW_CODE.bundleId,
      keychainGroups: signedKeychainGroups(signedEntitlements),
    }),
    [],
  );
  const problems = signedAppProblems({ bundleId: "com.t3tools.t3code", keychainGroups: [] });
  assert.lengthOf(problems, 2);
  assert.include(problems[1], "RZY3NS8FM2.com.t3tools.t3code");
});

it.effect("accepts the runner's invocation and reaches the build", () =>
  Effect.gen(function* () {
    // The exact flags megpt-mono's andrew-code-testflight.yml passes; no --no-upload.
    const error = yield* Command.runWith(command, { version: "0.0.0" })([
      "--bundle-id",
      ANDREW_CODE.bundleId,
      "--marketing-version",
      "2.4.2",
    ]).pipe(
      Effect.provide(
        Layer.mergeAll(
          NodeServices.layer,
          ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} })),
        ),
      ),
      Effect.flip,
    );
    assert.isFalse(CliError.isCliError(error), `The flags did not parse: ${String(error)}`);
    assert.include(String(error), "ASC_KEY_ID");
  }),
);
