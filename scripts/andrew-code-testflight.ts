#!/usr/bin/env node
/**
 * Builds Andrew Code, this fork's iPhone app, and uploads it to TestFlight. A macOS runner that
 * holds the Apple credentials runs it; see docs/operations/andrew-code-ios.md.
 */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import { Command, Flag } from "effect/cli";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

/** Fork-only values, not secrets. Changing one means a new app in App Store Connect. */
export const ANDREW_CODE = {
  teamId: "RZY3NS8FM2",
  bundleId: "ai.makenewfriends.t3code",
  displayName: "Andrew Code",
  // Hand builds only (the runner passes the next TestFlight version): never go below 2.4.1.
  versionFloor: "2.4.1",
  // Never configurable: saved environments and the T3 Connect session live in this group.
  keychainGroup: "$(AppIdentifierPrefix)com.t3tools.t3code",
  signedKeychainGroup: "RZY3NS8FM2.com.t3tools.t3code",
} as const;

export class AndrewCodeTestflightError extends Schema.TaggedError<AndrewCodeTestflightError>()(
  "AndrewCodeTestflightError",
  { message: Schema.String },
) {}

const VERSION_PATTERN = /^[0-9]+(\.[0-9]+){1,2}$/;

const versionParts = (version: string) => version.split(".").map(Number);

function compareVersions(a: string, b: string): number {
  const left = versionParts(a);
  const right = versionParts(b);
  for (let index = 0; index < Math.max(left.length, right.length); index++) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

/** The fork's own app version, as upstream's version tooling reads it. */
export function readForkAppVersion(appConfigSource: string): string | undefined {
  return /^ {2}version: repoEnv\.T3CODE_MOBILE_VERSION \?\? "([^"]+)"/m.exec(appConfigSource)?.[1];
}

/**
 * `requested` is the version the runner resolved from App Store Connect and wins. Without it, the
 * larger of the fork's version and the floor, so a build by hand never falls behind TestFlight's train.
 */
export function pickMarketingVersion(input: {
  readonly forkVersion: string | undefined;
  readonly floor: string;
  readonly requested?: string | undefined;
}) {
  const version = input.requested ?? input.forkVersion;
  if (version === undefined || !VERSION_PATTERN.test(version)) {
    return Effect.fail(
      new AndrewCodeTestflightError({
        message: input.requested
          ? `--marketing-version must look like 2.4.1, not ${input.requested}.`
          : "Could not read the app version from apps/mobile/app.config.ts.",
      }),
    );
  }
  if (input.requested !== undefined) return Effect.succeed(version);
  return Effect.succeed(compareVersions(version, input.floor) >= 0 ? version : input.floor);
}

/**
 * Epoch seconds: unique per run and above every earlier build's number, including the
 * epoch-second numbers the previous pipeline uploaded. A run counter would sort below them.
 */
export const buildNumberAt = (epochMillis: number) => String(Math.floor(epochMillis / 1000));

/** Uncommented `KEY=value` lines of a dotenv file. */
export function parseDotenv(text: string): Record<string, string> {
  const entries: Array<[string, string]> = [];
  for (const line of text.split("\n")) {
    const match = /^([A-Z][A-Z0-9_]*)=(.*)$/.exec(line.trim());
    if (match) entries.push([match[1]!, match[2]!.trim().replace(/^(["'])(.*)\1$/, "$2")]);
  }
  return Object.fromEntries(entries);
}

const at = (value: unknown, ...path: ReadonlyArray<string>): unknown =>
  path.reduce<unknown>(
    (current, key) =>
      typeof current === "object" && current !== null
        ? (current as Record<string, unknown>)[key]
        : undefined,
    value,
  );

const isSet = (value: unknown) => typeof value === "string" && value.trim() !== "";

/**
 * Problems with the resolved Expo config (`expo config --json`) that would ship the wrong app:
 * the wrong identity, no keychain group, or no T3 Connect (the app hides it unless all three
 * public values are baked into `extra`).
 */
export function resolvedConfigProblems(config: unknown, expectedVersion: string): string[] {
  const problems: string[] = [];
  const expect = (label: string, actual: unknown, expected: string) => {
    if (actual !== expected) {
      problems.push(`${label} is ${JSON.stringify(actual)}, expected ${JSON.stringify(expected)}.`);
    }
  };
  expect("name", at(config, "name"), ANDREW_CODE.displayName);
  expect("version", at(config, "version"), expectedVersion);
  expect("ios.bundleIdentifier", at(config, "ios", "bundleIdentifier"), ANDREW_CODE.bundleId);
  expect("ios.appleTeamId", at(config, "ios", "appleTeamId"), ANDREW_CODE.teamId);
  const groups = at(config, "ios", "entitlements", "keychain-access-groups");
  if (!Array.isArray(groups) || !groups.includes(ANDREW_CODE.keychainGroup)) {
    problems.push(
      `ios.entitlements keychain-access-groups is ${JSON.stringify(groups)}, expected it to contain ${ANDREW_CODE.keychainGroup}.`,
    );
  }
  return [...problems, ...t3ConnectProblems(config)];
}

/** The app hides T3 Connect unless all three public values are baked into `extra`. */
export function t3ConnectProblems(config: unknown): string[] {
  return (
    [
      ["clerk.publishableKey", ["clerk", "publishableKey"]],
      ["clerk.jwtTemplate", ["clerk", "jwtTemplate"]],
      ["relay.url", ["relay", "url"]],
    ] as const
  )
    .filter(([, path]) => !isSet(at(config, "extra", ...path)))
    .map(
      ([label]) =>
        `extra.${label} is empty, so T3 Connect would be hidden in Settings. Set it in .env.example or the environment.`,
    );
}

/** The `keychain-access-groups` strings in `codesign -d --entitlements :-` output. */
export function signedKeychainGroups(entitlementsXml: string): string[] {
  const array = /<key>keychain-access-groups<\/key>\s*<array>([\s\S]*?)<\/array>/.exec(
    entitlementsXml,
  );
  return [...(array?.[1] ?? "").matchAll(/<string>([^<]*)<\/string>/g)].map((match) => match[1]!);
}

/** The regression guard: an app that lacks the group cannot read what the last build saved. */
export function signedAppProblems(app: {
  readonly bundleId: string;
  readonly keychainGroups: ReadonlyArray<string>;
}): string[] {
  const problems: string[] = [];
  if (app.bundleId !== ANDREW_CODE.bundleId) {
    problems.push(`CFBundleIdentifier is '${app.bundleId}', expected '${ANDREW_CODE.bundleId}'.`);
  }
  if (!app.keychainGroups.includes(ANDREW_CODE.signedKeychainGroup)) {
    problems.push(
      `The signed entitlements lack keychain group ${ANDREW_CODE.signedKeychainGroup} (found ${JSON.stringify(app.keychainGroups)}). A build without it signs users out.`,
    );
  }
  return problems;
}

export const exportOptionsPlist = (teamId: string) => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>method</key>
  <string>app-store-connect</string>
  <key>teamID</key>
  <string>${teamId}</string>
  <key>uploadSymbols</key>
  <true/>
</dict>
</plist>
`;

interface RunOptions {
  readonly cwd: string;
  readonly env?: Record<string, string | undefined>;
}

const run = Effect.fn("andrewCode.run")(function* (
  label: string,
  command: string,
  args: ReadonlyArray<string>,
  options: RunOptions,
) {
  yield* Console.log(`==> ${label}`);
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make(command, args, {
      cwd: options.cwd,
      env: options.env,
      extendEnv: true,
      stdin: "ignore",
      stdout: "inherit",
      stderr: "inherit",
    }),
  );
  const exitCode = Number(yield* child.exitCode);
  if (exitCode !== 0) {
    return yield* new AndrewCodeTestflightError({
      message: `${label} failed with exit code ${exitCode}.`,
    });
  }
}, Effect.scoped);

const capture = Effect.fn("andrewCode.capture")(function* (
  command: string,
  args: ReadonlyArray<string>,
  options: RunOptions,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* spawner.string(
    ChildProcess.make(command, args, {
      cwd: options.cwd,
      env: options.env,
      extendEnv: true,
      stdin: "ignore",
    }),
  );
});

const failOnProblems = (label: string, problems: ReadonlyArray<string>) =>
  problems.length === 0
    ? Effect.void
    : Effect.fail(
        new AndrewCodeTestflightError({
          message: `${label} is not shippable:\n- ${problems.join("\n- ")}`,
        }),
      );

const onlyEntry = Effect.fn("andrewCode.onlyEntry")(function* (directory: string, suffix: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const names = (yield* fs.readDirectory(directory)).filter((name) => name.endsWith(suffix));
  if (names.length !== 1) {
    return yield* new AndrewCodeTestflightError({
      message: `Expected exactly one ${suffix} in ${directory}, found ${names.join(", ") || "none"}.`,
    });
  }
  return path.join(directory, names[0]!);
});

/**
 * Checks the app the way Apple and the phone will see it: its bundle ID, its signed entitlements,
 * and the Expo config expo-constants embedded during the archive (what the app reads at runtime).
 */
const verifyApp = Effect.fn("andrewCode.verifyApp")(function* (
  label: string,
  app: string,
  cwd: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const bundleId = (yield* capture(
    "/usr/libexec/PlistBuddy",
    ["-c", "Print :CFBundleIdentifier", path.join(app, "Info.plist")],
    { cwd },
  )).trim();
  const keychainGroups = signedKeychainGroups(
    yield* capture("codesign", ["-d", "--entitlements", ":-", app], { cwd }),
  );
  const embeddedConfig = yield* fs
    .readFileString(path.join(app, "EXConstants.bundle", "app.config"))
    .pipe(Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))));
  yield* failOnProblems(label, [
    ...signedAppProblems({ bundleId, keychainGroups }),
    ...t3ConnectProblems(embeddedConfig),
  ]);
  yield* Console.log(
    `==> Verified ${label}: ${bundleId}, keychain group ${ANDREW_CODE.signedKeychainGroup}`,
  );
});

const resolveRepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);

const ship = Effect.fn("andrewCode.ship")(function* (options: {
  readonly upload: boolean;
  readonly marketingVersion: Option.Option<string>;
  readonly bundleId: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repo = yield* resolveRepoRoot;
  const mobile = path.join(repo, "apps/mobile");
  const ios = path.join(mobile, "ios");
  const environment = yield* HostProcess.Environment;

  if (Option.isSome(options.bundleId) && options.bundleId.value !== ANDREW_CODE.bundleId) {
    return yield* new AndrewCodeTestflightError({
      message: `The runner asked for bundle ID ${options.bundleId.value}, but this entrypoint builds ${ANDREW_CODE.bundleId}.`,
    });
  }

  // The runner installs the App Store Connect key where altool looks for it.
  const keyId = yield* Config.String("ASC_KEY_ID");
  const issuerId = yield* Config.String("ASC_ISSUER_ID");
  const keyPath = yield* Config.String("ASC_KEY_PATH").pipe(
    Config.withDefault(
      path.join(
        yield* HostProcess.HomeDirectory,
        ".appstoreconnect/private_keys",
        `AuthKey_${keyId}.p8`,
      ),
    ),
  );
  if (!(yield* fs.exists(keyPath))) {
    return yield* new AndrewCodeTestflightError({
      message: `The App Store Connect key is missing at ${keyPath}.`,
    });
  }

  const marketingVersion = yield* pickMarketingVersion({
    forkVersion: readForkAppVersion(yield* fs.readFileString(path.join(mobile, "app.config.ts"))),
    floor: ANDREW_CODE.versionFloor,
    requested: Option.getOrUndefined(options.marketingVersion),
  });
  const buildNumber = buildNumberAt(yield* Clock.currentTimeMillis);

  // T3 Connect needs the public Clerk and relay values, which .env.example commits.
  // Anything already in the environment wins.
  const publicEnvironment = Object.fromEntries(
    Object.entries(parseDotenv(yield* fs.readFileString(path.join(repo, ".env.example")))).filter(
      ([name]) => !environment[name]?.trim(),
    ),
  );
  const buildEnvironment = {
    ...publicEnvironment,
    APP_VARIANT: "production",
    T3CODE_IOS_PERSONAL_TEAM: "1",
    T3CODE_IOS_PERSONAL_TEAM_BUNDLE_ID: ANDREW_CODE.bundleId,
    T3CODE_IOS_TEAM_ID: ANDREW_CODE.teamId,
    T3CODE_APP_NAME: ANDREW_CODE.displayName,
    T3CODE_MOBILE_VERSION: marketingVersion,
    T3CODE_MOBILE_UPDATES_ENABLED: "0",
    EXPO_NO_GIT_STATUS: "1",
    NODE_OPTIONS: "--max-old-space-size=8192",
  };
  const inMobile = { cwd: mobile, env: buildEnvironment };

  yield* Console.log(
    `==> ${ANDREW_CODE.displayName} ${marketingVersion} (${buildNumber}), ${ANDREW_CODE.bundleId}, team ${ANDREW_CODE.teamId}`,
  );

  const resolved = yield* capture("vp", ["exec", "expo", "config", "--json"], inMobile).pipe(
    Effect.flatMap(Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.Unknown))),
  );
  yield* failOnProblems(
    "The resolved Expo config",
    resolvedConfigProblems(resolved, marketingVersion),
  );

  yield* run(
    "Prebuild the iOS project",
    "vp",
    ["exec", "expo", "prebuild", "--clean", "--platform", "ios", "--no-install"],
    inMobile,
  );
  yield* fs.writeFileString(
    path.join(ios, ".xcode.env.local"),
    `export NODE_BINARY=${yield* HostProcess.ExecutablePath}\n`,
  );
  yield* run("Install pods", "pod", ["install"], { cwd: ios });

  const workspace = yield* onlyEntry(ios, ".xcworkspace");
  const scheme = path.basename(workspace, ".xcworkspace");
  const work = yield* fs.makeTempDirectoryScoped({ prefix: "andrew-code-" });
  const archive = path.join(work, "AndrewCode.xcarchive");
  const exported = path.join(work, "export");
  const authentication = [
    "-allowProvisioningUpdates",
    "-authenticationKeyPath",
    keyPath,
    "-authenticationKeyID",
    keyId,
    "-authenticationKeyIssuerID",
    issuerId,
  ];

  yield* run(
    "Archive",
    "xcodebuild",
    [
      "-workspace",
      workspace,
      "-scheme",
      scheme,
      "-configuration",
      "Release",
      "-destination",
      "generic/platform=iOS",
      "-archivePath",
      archive,
      ...authentication,
      "-skipMacroValidation",
      "-skipPackagePluginValidation",
      `CURRENT_PROJECT_VERSION=${buildNumber}`,
      `MARKETING_VERSION=${marketingVersion}`,
      "archive",
    ],
    // expo-constants re-reads app.config.ts and Metro inlines EXPO_PUBLIC_* during the archive,
    // so without this env the shipped app loses its identity and hides T3 Connect.
    { cwd: ios, env: buildEnvironment },
  );
  yield* verifyApp(
    "the archived app",
    yield* onlyEntry(path.join(archive, "Products/Applications"), ".app"),
    ios,
  );

  const exportOptions = path.join(work, "exportOptions.plist");
  yield* fs.writeFileString(exportOptions, exportOptionsPlist(ANDREW_CODE.teamId));
  yield* run(
    "Export the archive",
    "xcodebuild",
    [
      "-exportArchive",
      "-archivePath",
      archive,
      "-exportOptionsPlist",
      exportOptions,
      "-exportPath",
      exported,
      ...authentication,
    ],
    { cwd: ios },
  );
  const ipa = yield* onlyEntry(exported, ".ipa");
  // The export re-signs the app for the App Store; check what is actually uploaded.
  const unpacked = path.join(work, "ipa");
  yield* run("Unpack the IPA", "unzip", ["-q", ipa, "-d", unpacked], { cwd: work });
  yield* verifyApp(
    "the exported app",
    yield* onlyEntry(path.join(unpacked, "Payload"), ".app"),
    ios,
  );

  if (options.upload) {
    yield* run(
      "Upload to TestFlight",
      "xcrun",
      [
        "altool",
        "--upload-app",
        "-f",
        ipa,
        "-t",
        "ios",
        "--apiKey",
        keyId,
        "--apiIssuer",
        issuerId,
      ],
      { cwd: ios, env: { API_PRIVATE_KEYS_DIR: path.dirname(keyPath) } },
    );
  } else {
    yield* Console.log("==> Skipped the upload (--no-upload).");
  }

  const summary = yield* Config.String("GITHUB_STEP_SUMMARY").pipe(Config.option);
  if (Option.isSome(summary)) {
    yield* fs.writeFileString(
      summary.value,
      `### ${ANDREW_CODE.displayName} ${options.upload ? "uploaded to TestFlight" : "built"}\n- Version: \`${marketingVersion} (${buildNumber})\`\n- Bundle ID: \`${ANDREW_CODE.bundleId}\`\n- Keychain group: \`${ANDREW_CODE.signedKeychainGroup}\`\n`,
      { flag: "a" },
    );
  }
}, Effect.scoped);

export const command = Command.make(
  "andrew-code-testflight",
  {
    upload: Flag.Boolean("no-upload").pipe(
      Flag.withDescription("Build, sign and verify, but stop before uploading to TestFlight."),
      Flag.withDefault(false),
      Flag.map((skip) => !skip),
    ),
    marketingVersion: Flag.String("marketing-version").pipe(
      Flag.withDescription(
        "Version for this TestFlight train, such as 2.4.1. Default: the larger of the app's version and 2.4.1.",
      ),
      Flag.optional,
    ),
    bundleId: Flag.String("bundle-id").pipe(
      Flag.withDescription(
        "Bundle ID the runner expects; the run fails if it is not Andrew Code's.",
      ),
      Flag.optional,
    ),
  },
  ship,
).pipe(
  Command.withDescription(
    "Build Andrew Code for iOS and upload it to TestFlight. Reads ASC_KEY_ID and ASC_ISSUER_ID, and the key from ASC_KEY_PATH or ~/.appstoreconnect/private_keys. The signing identity must already be in a keychain.",
  ),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.catchTags({
      AndrewCodeTestflightError: (error) =>
        Console.error(error.message).pipe(
          Effect.andThen(Effect.sync(() => (process.exitCode = 1))),
        ),
    }),
    Effect.provide(NodeServices.layer),
    NodeRuntime.runMain,
  );
}
