import * as Clock from "effect/Clock";
import * as Config from "effect/Config";
import * as Console from "effect/Console";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";
import Plist from "plist";
import sharp from "sharp";

import haloTestFlightUpdates from "../apps/mobile/plugins/withHaloTestFlightUpdates.cjs";
import {
  HALO_ARCHIVE_NAME,
  HALO_BUNDLE_ID,
  HALO_EXPORT_OPTIONS_NAME,
  HALO_TARGETS,
  HALO_TEAM_ID,
  expectHaloFields,
  haloExportOptions,
  readHaloPlist,
  verifyHaloExportOptions,
  verifyHaloSignedBundles,
} from "./halo-testflight-archive.ts";
import {
  assertHaloPodsProject,
  configureHaloReleaseSigning,
  haloReleaseBuildSettings,
  makeXcodeProjectReader,
} from "./lib/halo-testflight-xcode.ts";
import { loadRepoEnv } from "./lib/public-config.ts";

export interface HaloNativeInput {
  readonly repoRoot: string;
  readonly cacheRoot: string;
  readonly source: string;
  readonly version: string;
  readonly build: string;
  readonly releaseDir: string;
}

type BuildVersion = Pick<HaloNativeInput, "version" | "build">;
const BuildVersionSchema = Schema.Struct({
  version: Schema.String.check(Schema.isPattern(/^\d+\.\d+\.\d+$/)),
  build: Schema.String.check(Schema.isPattern(/^[1-9]\d*$/)),
});
const decodeBuildVersion = Schema.decodeUnknownEffect(BuildVersionSchema);
const CacheReceipt = Schema.fromJsonString(BuildVersionSchema);
const decodeCacheReceipt = Schema.decodeEffect(CacheReceipt);
const encodeCacheReceipt = Schema.encodeEffect(CacheReceipt);

class HaloNativeError extends Schema.TaggedError<
  HaloNativeError,
  { readonly brand: unique symbol }
>()("HaloNativeError", {
  message: Schema.String,
}) {}

const failure = (message: string) => new HaloNativeError({ message });
const GROUP = `group.${HALO_BUNDLE_ID}`;
const RECEIPT_NAME = "native-archive.json";
const REGISTRY_NAME = "ExpoWidgetsLayoutRegistry";
const LAUNCHER_ICONS = [
  { field: "CFBundleIcons", name: "AppIcon60x60", file: "AppIcon60x60@2x.png" },
  { field: "CFBundleIcons~ipad", name: "AppIcon76x76", file: "AppIcon76x76@2x~ipad.png" },
] as const;
const NATIVE_INPUTS = new Set([
  "package.json",
  "pnpm-lock.yaml",
  "pnpm-workspace.yaml",
  ".pnpmfile.cjs",
  ".npmrc",
  ".mise.toml",
  ".gitattributes",
  "scripts/lib/public-config.ts",
]);
const HOST_KEYS = ["PATH", "HOME", "USER", "LOGNAME", "TMPDIR", "LANG", "DEVELOPER_DIR"];
const PUBLIC_KEYS = [
  "T3CODE_CLERK_PUBLISHABLE_KEY",
  "VITE_CLERK_PUBLISHABLE_KEY",
  "EXPO_PUBLIC_CLERK_PUBLISHABLE_KEY",
  "T3CODE_CLERK_JWT_TEMPLATE",
  "VITE_CLERK_JWT_TEMPLATE",
  "EXPO_PUBLIC_CLERK_JWT_TEMPLATE",
  "T3CODE_CLERK_CLI_OAUTH_CLIENT_ID",
  "VITE_CLERK_CLI_OAUTH_CLIENT_ID",
  "EXPO_PUBLIC_CLERK_OAUTH_CLIENT_ID",
  "T3CODE_RELAY_URL",
  "VITE_T3CODE_RELAY_URL",
  "EXPO_PUBLIC_CLERK_GOOGLE_WEB_CLIENT_ID",
  "EXPO_PUBLIC_CLERK_GOOGLE_IOS_CLIENT_ID",
  "EXPO_PUBLIC_CLERK_GOOGLE_ANDROID_CLIENT_ID",
  "EXPO_PUBLIC_CLERK_GOOGLE_IOS_URL_SCHEME",
  "EXPO_PUBLIC_MARKETING_SITE_URL",
  "T3CODE_MOBILE_OTLP_TRACES_URL",
  "T3CODE_MOBILE_OTLP_TRACES_DATASET",
  "T3CODE_MOBILE_OTLP_TRACES_TOKEN",
  "EXPO_PUBLIC_OTLP_TRACES_URL",
  "EXPO_PUBLIC_OTLP_TRACES_DATASET",
  "EXPO_PUBLIC_OTLP_TRACES_TOKEN",
];

const object = (value: unknown): Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? { ...value } : {};

const Json = Schema.fromJsonString(Schema.Unknown);
const encodeJson = Schema.encodeEffect(Json);
const decodeJson = Schema.decodeEffect(Json);
const json = (value: string, label: string) =>
  decodeJson(value).pipe(Effect.mapError(() => failure(`Invalid ${label}.`)));

const hash = Effect.fn("haloNative.hash")(function* (
  algorithm: "SHA-1" | "SHA-256",
  data: Uint8Array<ArrayBuffer>,
) {
  return yield* Effect.promise(() => crypto.subtle.digest(algorithm, data)).pipe(
    Effect.map((digest) => new Uint8Array(digest).toHex()),
  );
});

const readConfig = (keys: readonly string[]) =>
  Effect.forEach(keys, (key) =>
    Config.option(Config.String(key)).pipe(
      Effect.map((value) => [key, Option.getOrUndefined(value)] as const),
    ),
  ).pipe(Effect.map((entries) => Object.fromEntries<string | undefined>(entries)));

const read = Effect.fn("haloNative.readCommand")(function* (
  program: string,
  args: readonly string[],
  options: ChildProcess.CommandOptions = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(ChildProcess.make(program, args, options));
  const [output, code] = yield* Effect.all(
    [
      Stream.mkString(Stream.decodeText(Stream.drainFork(child.stdout, child.stderr))),
      child.exitCode,
    ],
    { concurrency: 2 },
  );
  if (code !== 0) return yield* failure(`${program} exited with status ${code}.`);
  return output;
}, Effect.scoped);

const run = Effect.fn("haloNative.runCommand")(function* (
  label: string,
  program: string,
  args: readonly string[],
  options: ChildProcess.CommandOptions = {},
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const status = yield* spawner.exitCode(
    ChildProcess.make(program, args, { stdout: "inherit", stderr: "inherit", ...options }),
  );
  if (status !== 0) return yield* failure(`${label} exited with status ${status}.`);
});

export const assertGeneratedHaloPlist = (
  target: (typeof HALO_TARGETS)[number]["target"],
  fields: Record<string, unknown>,
  { version, build }: BuildVersion,
) => {
  switch (target) {
    case "Halo":
      return expectHaloFields("Generated Halo plist", fields, {
        CFBundleIdentifier: "$(PRODUCT_BUNDLE_IDENTIFIER)",
        CFBundleShortVersionString: version,
        CFBundleVersion: build,
      });
    case "ExpoWidgetsTarget":
      return expectHaloFields("Generated widget plist", fields, {
        CFBundleShortVersionString: version,
        CFBundleVersion: build,
        ExpoWidgetsAppGroupIdentifier: GROUP,
      }).pipe(
        Effect.andThen(
          expectHaloFields("Generated widget extension", object(fields.NSExtension), {
            NSExtensionPointIdentifier: "com.apple.widgetkit-extension",
          }),
        ),
      );
    case "expo-sharing-extension":
      return expectHaloFields("Generated sharing plist", fields, {
        CFBundleIdentifier: "$(PRODUCT_BUNDLE_IDENTIFIER)",
        CFBundleShortVersionString: "$(MARKETING_VERSION)",
        CFBundleVersion: "$(CURRENT_PROJECT_VERSION)",
        AppGroupId: GROUP,
        MainTargetUrlScheme: "halo",
      }).pipe(
        Effect.andThen(
          expectHaloFields("Generated share extension", object(fields.NSExtension), {
            NSExtensionPointIdentifier: "com.apple.share-services",
          }),
        ),
      );
  }
};

export const canonicalWidgetImports = Effect.fn("haloNative.canonicalWidgetImports")(function* (
  app: string,
  registry: unknown,
) {
  const path = yield* Path.Path;
  const fs = yield* FileSystem.FileSystem;
  const entries = object(registry).widgets;
  if (!Array.isArray(entries) || entries.length === 0) {
    return yield* failure("The generated iOS widget registry has no layout imports.");
  }
  return yield* Effect.forEach(entries, (entry) =>
    Effect.gen(function* () {
      const { name, initialLayout } = object(entry);
      if (typeof name !== "string" || typeof initialLayout !== "string") {
        return yield* failure("The generated iOS widget registry has an invalid entry.");
      }
      const expected = path.resolve(app, initialLayout);
      const physical = yield* fs.realPath(expected);
      if (physical !== expected || !physical.startsWith(`${app}${path.sep}`)) {
        return yield* failure(
          `The ${name} widget import must use its physical path inside ${app}; got ${expected}.`,
        );
      }
      return { name, initialLayout: physical };
    }),
  );
});

const inspectProvision = Effect.fn("haloNative.inspectProvision")(function* (
  file: string,
  target: (typeof HALO_TARGETS)[number],
) {
  const now = yield* Clock.currentTimeMillis;
  const content = yield* read("/usr/bin/security", ["cms", "-D", "-i", file]);
  const profile = object(Plist.parse(content));
  const entitlements = object(profile.Entitlements);
  const certificates = Array.isArray(profile.DeveloperCertificates)
    ? profile.DeveloperCertificates
    : [];
  if (
    profile.Name !== target.profile ||
    !Array.isArray(profile.TeamIdentifier) ||
    !profile.TeamIdentifier.includes(HALO_TEAM_ID) ||
    !(profile.ExpirationDate instanceof Date) ||
    profile.ExpirationDate.getTime() <= now ||
    profile.ProvisionedDevices !== undefined ||
    profile.ProvisionsAllDevices === true ||
    entitlements["application-identifier"] !== `${HALO_TEAM_ID}.${target.id}` ||
    entitlements["com.apple.developer.team-identifier"] !== HALO_TEAM_ID ||
    entitlements["get-task-allow"] !== false ||
    !Array.isArray(entitlements["com.apple.security.application-groups"]) ||
    !entitlements["com.apple.security.application-groups"].includes(GROUP) ||
    (target.id === HALO_BUNDLE_ID && entitlements["aps-environment"] !== "production")
  ) {
    return yield* failure(`Invalid or expired App Store provisioning profile for ${target.id}.`);
  }
  const certificateHashes = yield* Effect.forEach(
    certificates.filter(
      (certificate): certificate is Uint8Array => certificate instanceof Uint8Array,
    ),
    (certificate) => hash("SHA-1", Uint8Array.from(certificate)),
  );
  return certificateHashes.map((fingerprint) => fingerprint.toUpperCase());
});

const signingCertificate = Effect.fn("haloNative.signingCertificate")(function* (home: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const identities = (yield* read("/usr/bin/security", [
    "find-identity",
    "-v",
    "-p",
    "codesigning",
  ]))
    .split("\n")
    .flatMap((line) => /^\s*\d+\)\s+([A-F0-9]{40})\s+"Apple Distribution:/.exec(line)?.[1] ?? []);
  if (identities.length === 0)
    return yield* failure(
      "No valid Apple Distribution identity is available in the local keychain.",
    );
  const locations = [
    "Library/Developer/Xcode/UserData/Provisioning Profiles",
    "Library/MobileDevice/Provisioning Profiles",
  ];
  const profiles = (yield* Effect.forEach(locations, (subdirectory) =>
    Effect.gen(function* () {
      const directory = path.join(home, subdirectory);
      if (!(yield* fs.exists(directory))) return [];
      return (yield* fs.readDirectory(directory))
        .filter((name) => name.endsWith(".mobileprovision"))
        .map((name) => path.join(directory, name));
    }),
  )).flat();

  let candidates = identities;
  for (const target of HALO_TARGETS) {
    const fingerprints = new Set(
      (yield* Effect.forEach(profiles, (profile) =>
        inspectProvision(profile, target).pipe(Effect.orElseSucceed(() => [])),
      )).flat(),
    );
    if (fingerprints.size === 0)
      return yield* failure(`Install the active ${target.profile} provisioning profile.`);
    candidates = candidates.filter((fingerprint) => fingerprints.has(fingerprint));
  }
  if (candidates.length !== 1) {
    return yield* failure(
      "The three Halo App Store profiles must share one valid Apple Distribution signing identity.",
    );
  }
  return candidates[0]!;
});

const validateSource = Effect.fn("haloNative.validateSource")(function* (input: HaloNativeInput) {
  if (!/^[0-9a-f]{40}$/.test(input.source))
    return yield* failure("Expected a full Git commit SHA for Halo's release source.");
  if (!/^\d+\.\d+\.\d+$/.test(input.version) || !/^[1-9]\d*$/.test(input.build)) {
    return yield* failure("The Halo release requires an app version and positive build number.");
  }
  const fs = yield* FileSystem.FileSystem;
  const repo = yield* fs.realPath(input.repoRoot);
  const resolved = (yield* read("git", ["rev-parse", "--verify", `${input.source}^{commit}`], {
    cwd: repo,
  })).trim();
  if (resolved !== input.source)
    return yield* failure("The release source did not resolve to the expected Git commit.");
  return repo;
});

const prepareContext = Effect.fn("haloNative.prepareContext")(function* (input: HaloNativeInput) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repo = yield* validateSource(input);
  const host = yield* readConfig(HOST_KEYS);
  if (!host.HOME || !host.PATH)
    return yield* failure("HOME and PATH are required for the local iOS signing tools.");
  const publicConfig = yield* readConfig(PUBLIC_KEYS);
  const repoEnv = yield* Effect.try({
    try: () =>
      loadRepoEnv({
        baseEnv: Object.fromEntries(
          Object.entries(publicConfig).filter(([, value]) => value !== undefined),
        ),
        repoRoot: repo,
      }),
    catch: () => failure("Could not read Halo's local public build configuration."),
  });
  const publicEnv = Object.fromEntries(PUBLIC_KEYS.map((name) => [name, repoEnv[name]]));
  const env = {
    ...host,
    ...publicEnv,
    APP_VARIANT: "production",
    T3CODE_IOS_PERSONAL_TEAM: "0",
    HALO_LOCAL_TESTFLIGHT: "1",
    EXPO_NO_DOTENV: "1",
    EXPO_NO_GIT_STATUS: "1",
    EXPO_NO_TELEMETRY: "1",
    NODE_ENV: "production",
    FORCE_BUNDLING: "1",
    EXTRA_PACKAGER_ARGS: "--max-workers 2",
    MOBILE_VERSION_POLICY: "appVersion",
    T3CODE_MOBILE_VERSION: input.version,
    HALO_IOS_BUILD_NUMBER: input.build,
  };
  const [gitDir, node, nodeVersion, xcode, sdk, podVersion, pnpmVersion, inputs] =
    yield* Effect.all(
      [
        read("git", ["rev-parse", "--absolute-git-dir"], { cwd: repo }),
        read("node", ["-p", "process.execPath"], { env }),
        read("node", ["--version"], { env }),
        read("/usr/bin/xcodebuild", ["-version"], { env }),
        read("/usr/bin/xcrun", ["--sdk", "iphoneos", "--show-sdk-build-version"], { env }),
        read("pod", ["--version"], { env }),
        read("pnpm", ["--version"], { cwd: repo, env }),
        read("git", ["ls-tree", "-r", "-z", input.source], { cwd: repo }),
      ],
      { concurrency: "unbounded" },
    );
  // Git ls-tree does not support exclude pathspecs. Keep mobile JS and push-only commits in the same native lane.
  const blobs = inputs.split("\0").filter((line) => {
    const name = line.slice(line.indexOf("\t") + 1);
    return (
      name.endsWith("/package.json") ||
      NATIVE_INPUTS.has(name) ||
      name.startsWith("patches/") ||
      (name.startsWith("apps/mobile/") && !/^apps\/mobile\/(src|push)\//.test(name))
    );
  });
  const key = yield* hash(
    "SHA-256",
    new TextEncoder().encode(
      yield* encodeJson([
        // Keep the cache format explicit when generated project or dependency setup changes.
        1,
        node.trim(),
        nodeVersion.trim(),
        xcode.trim(),
        sdk.trim(),
        podVersion.trim(),
        pnpmVersion.trim(),
        host.DEVELOPER_DIR,
        publicEnv,
        blobs,
      ]),
    ),
  );
  yield* fs.makeDirectory(input.cacheRoot, { recursive: true, mode: 0o700 });
  const cache = yield* fs.realPath(input.cacheRoot);
  const lane = path.join(cache, key);
  yield* fs.makeDirectory(lane, { recursive: true, mode: 0o700 });
  const certificate = yield* signingCertificate(host.HOME);
  return {
    lane,
    gitDir: gitDir.trim(),
    env,
    node: node.trim(),
    pnpmVersion: pnpmVersion.trim(),
    certificate,
    source: path.join(lane, "source"),
  };
});

type NativeContext = Effect.Success<ReturnType<typeof prepareContext>>;

const withCacheLock = Effect.fn("haloNative.withCacheLock")(function* <A, E, R>(
  lane: string,
  work: Effect.Effect<A, E, R>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const lock = path.join(lane, "native.lock");
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  return yield* Effect.acquireUseRelease(
    Effect.gen(function* () {
      const code = yield* spawner.exitCode(
        ChildProcess.make("/usr/bin/shlock", ["-f", lock, "-p", String(process.pid)]),
      );
      if (code !== 0) return yield* failure(`Another Halo native build owns ${lock}.`);
    }),
    () => work,
    () => fs.remove(lock).pipe(Effect.orDie),
  );
});

const validateGeneratedProject = Effect.fn("haloNative.validateGeneratedProject")(function* (
  ios: string,
  input: BuildVersion,
) {
  const path = yield* Path.Path;
  for (const { target } of HALO_TARGETS) {
    const file = path.join(ios, target, "Info.plist");
    yield* assertGeneratedHaloPlist(target, yield* readHaloPlist(file), input);
  }
});

const stageProject = Effect.fn("haloNative.stageProject")(function* (
  input: HaloNativeInput,
  ctx: NativeContext,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const app = path.join(ctx.source, "apps", "mobile");
  const ios = path.join(app, "ios");
  const workspace = path.join(ios, "Halo.xcworkspace");
  const pbxproj = path.join(ios, "Halo.xcodeproj", "project.pbxproj");
  const cacheReceipt = path.join(ctx.lane, "native-cache.json");
  yield* fs.makeDirectory(ctx.source, { recursive: true });
  if ((yield* fs.realPath(ctx.source)) !== ctx.source)
    return yield* failure("The native source cache path changed; use a physical source directory.");
  const git = [
    "--git-dir",
    ctx.gitDir,
    "--work-tree",
    ctx.source,
    "-c",
    "core.sparseCheckout=false",
    "-c",
    "core.sparseCheckoutCone=false",
    "-c",
    "core.splitIndex=false",
    "-c",
    "core.fsmonitor=false",
  ];
  const gitOptions = {
    cwd: ctx.source,
    env: { ...ctx.env, GIT_INDEX_FILE: path.join(ctx.lane, "source.index") },
  };
  yield* run(
    "Materializing exact Halo source",
    "git",
    [...git, "read-tree", "--reset", "-u", input.source],
    gitOptions,
  );
  yield* run(
    "Checking materialized Halo source",
    "git",
    [...git, "diff", "--no-ext-diff", "--quiet", input.source, "--"],
    gitOptions,
  );

  const expo = path.join(app, "node_modules", "expo", "bin", "cli");
  const modules = path.join(ctx.source, "node_modules");
  const installed = yield* Effect.all([
    fs.exists(expo),
    fs.exists(path.join(modules, ".modules.yaml")),
    fs.exists(path.join(modules, ".pnpm", "lock.yaml")),
  ]);
  if (!installed.every(Boolean)) {
    const rootManifest = object(
      yield* json(
        yield* fs.readFileString(path.join(ctx.source, "package.json")),
        "Halo workspace manifest",
      ),
    );
    if (rootManifest.packageManager !== `pnpm@${ctx.pnpmVersion}`) {
      return yield* failure(
        `Use ${String(rootManifest.packageManager)} to install the locked Halo dependencies; pnpm reported ${ctx.pnpmVersion}.`,
      );
    }
    yield* run(
      "Installing locked Halo dependencies",
      "pnpm",
      ["install", "--frozen-lockfile", "--prefer-offline", "--prod=false"],
      { cwd: ctx.source, env: { ...ctx.env, CI: "true", NODE_ENV: undefined } },
    );
  }

  const env = { ...ctx.env, NODE_BINARY: ctx.node, PROJECT_ROOT: app };
  const readProject = yield* Effect.try({
    try: () => makeXcodeProjectReader(path.join(app, "package.json")),
    catch: () => failure("Could not load the staged Expo Xcode project parser."),
  });
  const parseProject = (file: string) =>
    Effect.try({
      try: () => readProject(file),
      catch: () => failure(`Could not read the generated Xcode project at ${file}.`),
    });
  const appProject = parseProject(pbxproj).pipe(
    Effect.tap((project) =>
      Effect.try({
        try: () => haloReleaseBuildSettings(project, HALO_TARGETS),
        catch: (cause) =>
          failure(`Could not validate the generated Halo project. ${String(cause)}`),
      }),
    ),
  );
  const previous = yield* fs
    .readFileString(cacheReceipt)
    .pipe(Effect.flatMap(decodeCacheReceipt), Effect.option);
  const podfile = path.join(ios, "Podfile");
  const nativeReady = yield* Effect.gen(function* () {
    const info = yield* readHaloPlist(path.join(ios, "Halo", "Info.plist"));
    const expected =
      Option.getOrUndefined(previous) ??
      (yield* decodeBuildVersion({
        version: info.CFBundleShortVersionString,
        build: info.CFBundleVersion,
      }));
    yield* validateGeneratedProject(ios, expected);
    yield* fs.readFileString(podfile);
    return yield* appProject;
  }).pipe(Effect.option);

  let project = Option.getOrUndefined(nativeReady);
  if (!project) {
    yield* run(
      "Generating the production Halo iOS project",
      ctx.node,
      [expo, "prebuild", "--clean", "--no-install", "--platform", "ios"],
      { cwd: app, env },
    );
    yield* validateGeneratedProject(ios, input);
    project = yield* appProject;
  }

  const registryPath = path.join(ios, "ExpoWidgetsTarget", `${REGISTRY_NAME}.config.json`);
  const entries = yield* canonicalWidgetImports(
    app,
    yield* json(yield* fs.readFileString(registryPath), "Expo widget layout registry"),
  );
  yield* fs.writeFileString(registryPath, `${yield* encodeJson({ widgets: entries })}\n`);
  const desiredVersion = {
    CFBundleShortVersionString: input.version,
    CFBundleVersion: input.build,
  };
  for (const { target } of HALO_TARGETS.slice(0, 2)) {
    const file = path.join(ios, target, "Info.plist");
    for (const [key, value] of Object.entries(desiredVersion)) {
      yield* run(`Setting ${target} ${key}`, "/usr/bin/plutil", [
        "-replace",
        key,
        "-string",
        value,
        file,
      ]);
    }
  }
  yield* validateGeneratedProject(ios, input);
  const expoPlist = path.join(ios, "Halo", "Supporting", "Expo.plist");
  yield* expectHaloFields("Halo Expo configuration", yield* readHaloPlist(expoPlist), {
    EXUpdatesEnabled: false,
  });
  yield* run("Setting the bundled Halo runtime version", "/usr/bin/plutil", [
    "-replace",
    "EXUpdatesRuntimeVersion",
    "-string",
    input.version,
    expoPlist,
  ]);
  const sourcePodfile = yield* fs.readFileString(podfile);
  const updatedPodfile = yield* Effect.try({
    try: () => haloTestFlightUpdates.configureTestFlightUpdatesPodfile(sourcePodfile),
    catch: (cause) => failure(String(cause)),
  });
  const podProject = path.join(ios, "Pods", "Pods.xcodeproj", "project.pbxproj");
  const configPods = parseProject(podProject).pipe(
    Effect.flatMap((pods) =>
      Effect.try({
        try: () => assertHaloPodsProject(pods),
        catch: (cause) => failure(`Invalid generated Halo Pods project. ${String(cause)}`),
      }),
    ),
  );
  const checkPods = Effect.gen(function* () {
    const workspaceData = yield* fs.readFileString(
      path.join(workspace, "contents.xcworkspacedata"),
    );
    const lock = yield* fs.readFileString(path.join(ios, "Podfile.lock"));
    const installedLock = yield* fs.readFileString(path.join(ios, "Pods", "Manifest.lock"));
    if (lock !== installedLock || !workspaceData.includes("Pods/Pods.xcodeproj")) {
      return yield* failure("The generated Halo CocoaPods workspace or install lock is stale.");
    }
    yield* configPods;
  });
  yield* fs.writeFileString(
    path.join(ios, ".xcode.env.local"),
    `export NODE_BINARY='${ctx.node.replaceAll("'", "'\\''")}'\n`,
  );
  if (sourcePodfile !== updatedPodfile || !(yield* checkPods.pipe(Effect.isSuccess))) {
    if (sourcePodfile !== updatedPodfile) yield* fs.writeFileString(podfile, updatedPodfile);
    // CocoaPods cannot repair an unreadable generated project until its corrupt file is removed.
    if (!(yield* parseProject(podProject).pipe(Effect.isSuccess))) {
      yield* fs.remove(podProject, { force: true });
    }
    yield* run("Preparing Xcode CocoaPods", "pod", ["install"], { cwd: ios, env });
    yield* checkPods;
  }
  const entitlementPath = path.join(ios, "Halo", "Halo.entitlements");
  yield* run("Setting production APNs for Halo", "/usr/bin/plutil", [
    "-replace",
    "aps-environment",
    "-string",
    "production",
    entitlementPath,
  ]);
  const signedProject = yield* Effect.try({
    try: () =>
      configureHaloReleaseSigning(project, HALO_TARGETS, {
        ...input,
        team: HALO_TEAM_ID,
        certificate: ctx.certificate,
      }),
    catch: (cause) => failure(`Could not configure manual signing for Halo. ${String(cause)}`),
  });
  if (signedProject !== (yield* fs.readFileString(pbxproj))) {
    yield* fs.writeFileString(pbxproj, signedProject);
  }
  yield* run(
    "Checking staged Halo source",
    "git",
    [...git, "diff", "--no-ext-diff", "--quiet", input.source, "--"],
    gitOptions,
  );
  const pendingReceipt = yield* fs.makeTempFileScoped({
    directory: ctx.lane,
    prefix: ".native-cache-",
  });
  yield* fs.writeFileString(
    pendingReceipt,
    `${yield* encodeCacheReceipt({ version: input.version, build: input.build })}\n`,
  );
  yield* fs.rename(pendingReceipt, cacheReceipt);
  return { app, env, workspace, entries };
}, Effect.scoped);

export const prepareHaloNative = Effect.fn("haloNative.prepare")(function* (
  input: HaloNativeInput,
) {
  const ctx = yield* prepareContext(input);
  yield* withCacheLock(ctx.lane, stageProject(input, ctx));
  yield* Console.log(`Prepared generated Halo iOS targets for ${input.version} (${input.build}).`);
});

const launcherIconHashes = Effect.fn("haloNative.launcherIconHashes")(function* (
  directory: string,
  info: Record<string, unknown>,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const entries = yield* Effect.forEach(LAUNCHER_ICONS, ({ field, name, file }) =>
    Effect.gen(function* () {
      const primary = object(object(info[field]).CFBundlePrimaryIcon);
      const files = primary.CFBundleIconFiles;
      if (
        primary.CFBundleIconName !== "AppIcon" ||
        !Array.isArray(files) ||
        !files.includes(name)
      ) {
        return yield* failure(`The ${field} plist entry is missing the primary Halo icon.`);
      }
      return [
        file,
        yield* hash("SHA-256", Uint8Array.from(yield* fs.readFile(path.join(directory, file)))),
      ] as const;
    }),
  );
  return Object.fromEntries(entries);
});

export const verifyArchivedHaloLauncherHashes = Effect.fn("haloNative.verifyArchivedIconHashes")(
  function* (app: string, expected: Record<string, unknown>) {
    const path = yield* Path.Path;
    const actual = yield* launcherIconHashes(
      app,
      yield* readHaloPlist(path.join(app, "Info.plist")),
    );
    yield* expectHaloFields("Archived Halo launcher artwork", expected, actual);
  },
);

export const verifyHaloArchiveLauncherIcons = Effect.fn("haloNative.verifyLauncherIcons")(
  function* (app: string, archive: string, env?: ChildProcess.CommandOptions["env"]) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const ios = path.join(app, "ios");
    const catalog = path.join(ios, "Halo", "Images.xcassets");
    const exactLogo = path.join(app, "assets", "halo", "icon.png");
    const stagedLogo = path.join(catalog, "AppIcon.appiconset", "App-Icon-1024x1024@1x.png");
    const icons = yield* Effect.tryPromise({
      try: () =>
        Promise.all(
          [exactLogo, stagedLogo].map((file) =>
            sharp(file).ensureAlpha().raw().toBuffer({ resolveWithObject: true }),
          ),
        ),
      catch: () => failure("Could not read the committed and generated Halo app icons."),
    });
    const [source, staged] = icons;
    if (
      !source ||
      !staged ||
      source.info.width !== staged.info.width ||
      source.info.height !== staged.info.height ||
      !source.data.equals(staged.data)
    ) {
      return yield* failure(
        "The staged Expo launcher icon does not match the committed Halo artwork.",
      );
    }
    const archivedApp = path.join(archive, "Products", "Applications", "Halo.app");
    const archivedInfo = yield* readHaloPlist(path.join(archivedApp, "Info.plist"));
    const minOS = archivedInfo.MinimumOSVersion;
    if (typeof minOS !== "string")
      return yield* failure("The archived Halo plist has no minimum iOS version.");
    const rendered = yield* fs.makeTempDirectoryScoped({ prefix: "halo-launcher-icons-" });
    const renderedPlist = path.join(rendered, "Info.plist");
    yield* run(
      "Rendering the expected iPhone and iPad icons",
      "/usr/bin/xcrun",
      [
        "--sdk",
        "iphoneos",
        "actool",
        catalog,
        "--compile",
        rendered,
        "--output-partial-info-plist",
        renderedPlist,
        "--app-icon",
        "AppIcon",
        "--compress-pngs",
        "--enable-on-demand-resources",
        "YES",
        "--development-region",
        "en",
        "--target-device",
        "iphone",
        "--target-device",
        "ipad",
        "--minimum-deployment-target",
        minOS,
        "--platform",
        "iphoneos",
      ],
      { env, stdout: "ignore" },
    );
    const expected = yield* launcherIconHashes(rendered, yield* readHaloPlist(renderedPlist));
    yield* verifyArchivedHaloLauncherHashes(archivedApp, expected);
    return expected;
  },
  Effect.scoped,
);

const verifyArchive = Effect.fn("haloNative.verifyArchive")(function* (
  archive: string,
  input: BuildVersion,
  certificate: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const signedBundles = yield* verifyHaloSignedBundles(archive, input);
  const { products, app } = signedBundles;
  const signingScratch = yield* fs.makeTempDirectoryScoped({ prefix: "halo-signing-" });
  for (const target of HALO_TARGETS) {
    const bundle = path.join(products, target.product);
    const profiles = yield* inspectProvision(path.join(bundle, "embedded.mobileprovision"), target);
    if (!profiles.includes(certificate))
      return yield* failure(
        `The ${target.id} provisioning profile does not allow the selected signing certificate.`,
      );
    const prefix = path.join(signingScratch, `${target.target}-cert`);
    yield* run(
      `Checking ${target.target} signing certificate`,
      "/usr/bin/codesign",
      ["--display", `--extract-certificates=${prefix}`, bundle],
      { stderr: "ignore" },
    );
    const leaf = (yield* hash(
      "SHA-1",
      Uint8Array.from(yield* fs.readFile(`${prefix}0`)),
    )).toUpperCase();
    if (leaf !== certificate)
      return yield* failure(`The ${target.id} archive used a different signing certificate.`);
    const signed = object(
      Plist.parse(
        yield* read("/usr/bin/codesign", ["--display", "--entitlements", "-", "--xml", bundle]),
      ),
    );
    yield* expectHaloFields(`Signed ${target.target} entitlements`, signed, {
      "application-identifier": `${HALO_TEAM_ID}.${target.id}`,
      "com.apple.developer.team-identifier": HALO_TEAM_ID,
      "get-task-allow": false,
      ...(target.id === HALO_BUNDLE_ID ? { "aps-environment": "production" } : {}),
    });
    const groups = signed["com.apple.security.application-groups"];
    if (!Array.isArray(groups) || !groups.includes(GROUP))
      return yield* failure(`The ${target.id} archive has no Halo App Group entitlement.`);
  }
  yield* expectHaloFields(
    "Archived Halo Expo configuration",
    yield* readHaloPlist(path.join(app, "Expo.plist")),
    {
      EXUpdatesEnabled: false,
      EXUpdatesRuntimeVersion: input.version,
    },
  );
  const bundleFile = yield* fs.open(path.join(app, "main.jsbundle"));
  const magic = yield* bundleFile.readAlloc(8);
  if (Option.getOrUndefined(magic)?.toHex() !== "c61fbc03c103191f") {
    return yield* failure("The archived Halo app has no compiled Hermes JS bundle.");
  }
  const widget = path.join(products, HALO_TARGETS[1].product);
  const widgetBundle = path.join(widget, "ExpoWidgets.bundle");
  const widgetRuntime = yield* fs.stat(path.join(widgetBundle, "ExpoWidgets.bundle"));
  const widgetLayouts = object(
    yield* json(
      yield* fs.readFileString(path.join(widgetBundle, `${REGISTRY_NAME}.json`)),
      "archived widget layout registry",
    ),
  );
  if (widgetRuntime.size === 0n || Object.keys(object(widgetLayouts.widgets)).length === 0) {
    return yield* failure("The archived widget is missing its runtime or initial layouts.");
  }
  const assetInfo = yield* json(
    yield* read("/usr/bin/xcrun", [
      "--sdk",
      "iphoneos",
      "assetutil",
      "--info",
      path.join(widget, "Assets.car"),
    ]),
    "compiled widget asset catalog",
  );
  if (!Array.isArray(assetInfo) || !assetInfo.some((asset) => object(asset).Name === "T3Mark")) {
    return yield* failure(
      "The compiled widget asset catalog does not contain the Halo logo (T3Mark).",
    );
  }
  return signedBundles;
}, Effect.scoped);

export const archiveHaloNative = Effect.fn("haloNative.archive")(function* (
  input: HaloNativeInput,
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* validateSource(input);
  yield* fs.makeDirectory(input.releaseDir, { recursive: true, mode: 0o700 });
  const releaseDir = yield* fs.realPath(input.releaseDir);
  const archive = path.join(releaseDir, HALO_ARCHIVE_NAME);
  const options = path.join(releaseDir, HALO_EXPORT_OPTIONS_NAME);
  const receipt = path.join(releaseDir, RECEIPT_NAME);
  const identity = { source: input.source, version: input.version, build: input.build };
  if (yield* fs.exists(archive)) {
    const previous = object(
      yield* json(yield* fs.readFileString(receipt), "native archive receipt"),
    );
    yield* expectHaloFields("Halo archive receipt", previous, identity);
    if (typeof previous.certificate !== "string" || !/^[A-F0-9]{40}$/.test(previous.certificate)) {
      return yield* failure(
        "The existing archive receipt has no valid signing certificate fingerprint.",
      );
    }
    yield* verifyHaloExportOptions(options, previous.certificate);
    const verified = yield* verifyArchive(archive, input, previous.certificate);
    yield* verifyArchivedHaloLauncherHashes(verified.app, object(previous.launcherIcons));
    yield* Console.log(`Reused verified Halo archive ${input.version} (${input.build}).`);
    return verified;
  }

  const ctx = yield* prepareContext(input);
  const verified = yield* withCacheLock(
    ctx.lane,
    Effect.gen(function* () {
      const stage = yield* stageProject(input, ctx);
      const pending = yield* fs.makeTempDirectoryScoped({
        directory: releaseDir,
        prefix: ".native-",
      });
      const temporaryArchive = path.join(pending, HALO_ARCHIVE_NAME);
      yield* run(
        "Archiving Halo for generic iOS",
        "/usr/bin/xcodebuild",
        [
          "archive",
          "-quiet",
          "-workspace",
          stage.workspace,
          "-scheme",
          "Halo",
          "-configuration",
          "Release",
          "-destination",
          "generic/platform=iOS",
          "-derivedDataPath",
          path.join(ctx.lane, "DerivedData"),
          "-archivePath",
          temporaryArchive,
          "-jobs",
          "2",
          `CURRENT_PROJECT_VERSION=${input.build}`,
          `MARKETING_VERSION=${input.version}`,
        ],
        { cwd: stage.app, env: stage.env },
      );
      const signed = yield* verifyArchive(temporaryArchive, input, ctx.certificate);
      const launcherIcons = yield* verifyHaloArchiveLauncherIcons(
        stage.app,
        temporaryArchive,
        stage.env,
      );
      const imports = path.join(
        stage.app,
        "node_modules",
        "expo-widgets",
        "bundle",
        "build",
        `${REGISTRY_NAME}.imports.js`,
      );
      const expectedImports = `${(yield* Effect.forEach(stage.entries, ({ initialLayout }) => encodeJson(initialLayout).pipe(Effect.map((value) => `import ${value};`)))).join("\n")}\n`;
      if ((yield* fs.readFileString(imports)) !== expectedImports)
        return yield* failure("Xcode's widget registry did not use the staged source imports.");
      const pendingOptions = path.join(pending, HALO_EXPORT_OPTIONS_NAME);
      const pendingReceipt = path.join(pending, RECEIPT_NAME);
      yield* fs.writeFileString(pendingOptions, Plist.build(haloExportOptions(ctx.certificate)), {
        mode: 0o600,
      });
      yield* verifyHaloExportOptions(pendingOptions, ctx.certificate);
      yield* fs.writeFileString(
        pendingReceipt,
        `${yield* encodeJson({ ...identity, certificate: ctx.certificate, launcherIcons })}\n`,
        { mode: 0o600 },
      );
      yield* fs.rename(pendingReceipt, receipt);
      yield* fs.rename(pendingOptions, options);
      yield* fs.rename(temporaryArchive, archive);
      return {
        app: path.join(archive, path.relative(temporaryArchive, signed.app)),
        products: path.join(archive, path.relative(temporaryArchive, signed.products)),
      };
    }),
  );
  yield* Console.log(
    `Verified signed Halo archive ${input.version} (${input.build}) at ${archive}.`,
  );
  return verified;
}, Effect.scoped);
