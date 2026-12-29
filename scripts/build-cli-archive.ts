#!/usr/bin/env node
/** Runtime archives must run without host Node, npm, or compilers. */
import * as NodeRuntime from "@effect/platform-node/NodeRuntime";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Config from "effect/Config";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Logger from "effect/Logger";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as Command from "effect/cli/Command";
import * as Flag from "effect/cli/Flag";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { fromYaml } from "@t3tools/shared/schemaYaml";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import rootPackageJson from "../package.json" with { type: "json" };
import serverPackageJson from "../apps/server/package.json" with { type: "json" };

import {
  assertStagedPathWithinStageDir,
  createStagePatchedDependencies,
  createStageWorkspaceConfig,
  pruneCursorSdkBuilds,
  pruneOnnxBindings,
  resolveFffNativeDependencies,
  STAGE_INSTALL_ARGS,
  wslRuntimeArchiveStem,
} from "./build-desktop-artifact.ts";
import { assertLinuxArm64PageCompatibility } from "./lib/linux-arm64-sea.ts";
import { selectCliRuntimeExternalDependencies } from "./lib/cli-external-packages.ts";
import { signWithJsign } from "./lib/windows-jsign.ts";
import { windowsSystemTar } from "./lib/windows-tar.ts";
import { resolveCatalogDependencies } from "./lib/resolve-catalog.ts";

const BuildPlatform = Schema.Literals(["mac", "linux", "win"]);
const BuildArch = Schema.Literals(["arm64", "x64"]);
type BuildPlatform = typeof BuildPlatform.Type;
type BuildArch = typeof BuildArch.Type;
const decodeHost = Schema.decodeUnknownEffect(
  Schema.Struct({ platform: BuildPlatform, arch: BuildArch }),
);

const WorkspaceConfig = Schema.Struct({
  catalog: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
});
const decodeWorkspaceConfig = Schema.decodeEffect(fromYaml(WorkspaceConfig));
const encodeJsonString = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));
const StageWorkspaceConfig = Schema.Struct({
  enableGlobalVirtualStore: Schema.optional(Schema.Boolean),
  supportedArchitectures: Schema.Struct({
    os: Schema.Array(Schema.String),
    cpu: Schema.Array(Schema.String),
    libc: Schema.optional(Schema.Array(Schema.String)),
  }),
  allowBuilds: Schema.optional(Schema.Record(Schema.String, Schema.Boolean)),
  patchedDependencies: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  overrides: Schema.optional(Schema.Record(Schema.String, Schema.String)),
  nodeLinker: Schema.optional(Schema.Literals(["hoisted"])),
});
const encodeStageWorkspaceConfig = Schema.encodeEffect(fromYaml(StageWorkspaceConfig));

const RepoRoot = Effect.service(Path.Path).pipe(
  Effect.flatMap((path) => path.fromFileUrl(new URL("..", import.meta.url))),
);

export class CliArchiveLinuxArm64PageError extends Schema.TaggedError<CliArchiveLinuxArm64PageError>()(
  "CliArchiveLinuxArm64PageError",
  { executablePath: Schema.String, cause: Schema.Defect() },
) {
  override get message(): string {
    return `${this.executablePath} is not page-compatible with Linux arm64.`;
  }
}

export class CliArchiveCommandFailedError extends Schema.TaggedError<CliArchiveCommandFailedError>()(
  "CliArchiveCommandFailedError",
  { command: Schema.String, exitCode: Schema.Int },
) {
  override get message(): string {
    return `${this.command} exited with code ${this.exitCode}.`;
  }
}

export class CliArchiveInputMissingError extends Schema.TaggedError<CliArchiveInputMissingError>()(
  "CliArchiveInputMissingError",
  { inputPath: Schema.String, hint: Schema.String },
) {
  override get message(): string {
    return `Missing ${this.inputPath}. ${this.hint}`;
  }
}

export function cliArchivePlatformKey(platform: BuildPlatform, arch: BuildArch): string {
  const nodePlatform = platform === "mac" ? "darwin" : platform === "win" ? "win32" : "linux";
  return `${nodePlatform}-${arch}`;
}

export function cliArchiveStem(version: string, platform: BuildPlatform, arch: BuildArch): string {
  return `t3-${version}-${cliArchivePlatformKey(platform, arch)}`;
}

export function cliArchiveFileName(version: string, platform: BuildPlatform, arch: BuildArch) {
  // Minimal hosts may lack xz, but tar and Node zlib handle gzip without it.
  return `${cliArchiveStem(version, platform, arch)}.${platform === "win" ? "zip" : "tar.gz"}`;
}

const runCommand = Effect.fn("runCommand")(function* (
  command: ChildProcess.Command,
  label: string,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.isStandardCommand(command)
      ? ChildProcess.make(command.command, command.args, {
          ...command.options,
          stdout: "inherit",
          stderr: "inherit",
        })
      : command,
  );
  const exitCode = Number(yield* child.exitCode);
  if (exitCode !== 0) {
    return yield* new CliArchiveCommandFailedError({ command: label, exitCode });
  }
});

const requireInput = Effect.fn("requireInput")(function* (inputPath: string, hint: string) {
  const fs = yield* FileSystem.FileSystem;
  if (!(yield* fs.exists(inputPath))) {
    return yield* new CliArchiveInputMissingError({ inputPath, hint });
  }
});

/** Installed runtimes cannot rely on pnpm's store layout surviving archival. */
const stageRuntimeExternals = Effect.fn("stageRuntimeExternals")(function* (input: {
  readonly repoRoot: string;
  readonly stageDir: string;
  readonly platform: BuildPlatform;
  readonly arch: BuildArch;
  readonly version: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const workspace = yield* decodeWorkspaceConfig(
    yield* fs.readFileString(path.join(input.repoRoot, "pnpm-workspace.yaml")),
  );
  const catalog = workspace.catalog ?? {};
  const serverDependencies = resolveCatalogDependencies(
    serverPackageJson.dependencies,
    catalog,
    "apps/server",
  );
  const fffNodeVersion = serverDependencies["@ff-labs/fff-node"];
  if (fffNodeVersion === undefined) {
    return yield* new CliArchiveInputMissingError({
      inputPath: "apps/server/package.json#dependencies['@ff-labs/fff-node']",
      hint: "The archive stages fff's platform binary from this version.",
    });
  }
  const dependencies = {
    ...selectCliRuntimeExternalDependencies(serverDependencies),
    ...resolveFffNativeDependencies(input.platform, input.arch, fffNodeVersion),
  };
  const patchedDependencies = createStagePatchedDependencies(
    workspace.patchedDependencies ?? {},
    dependencies,
  );

  yield* fs.writeFileString(
    path.join(input.stageDir, "package.json"),
    `${yield* encodeJsonString({
      name: "t3-runtime",
      version: input.version,
      private: true,
      packageManager: rootPackageJson.packageManager,
      dependencies,
    })}\n`,
  );
  yield* fs.writeFileString(
    path.join(input.stageDir, "pnpm-workspace.yaml"),
    yield* encodeStageWorkspaceConfig({
      ...createStageWorkspaceConfig({
        platform: input.platform,
        arch: input.arch,
        ...(workspace.allowBuilds ? { allowBuilds: workspace.allowBuilds } : {}),
        patchedDependencies,
        overrides: resolveCatalogDependencies(workspace.overrides ?? {}, catalog, "apps/server"),
      }),
      nodeLinker: "hoisted",
    }),
  );
  if (Object.keys(patchedDependencies).length > 0) {
    yield* fs.copy(path.join(input.repoRoot, "patches"), path.join(input.stageDir, "patches"));
  }

  const install = yield* resolveSpawnCommand("vp", [...STAGE_INSTALL_ARGS]);
  yield* runCommand(
    ChildProcess.make(install.command, install.args, {
      cwd: input.stageDir,
      shell: install.shell,
      stdout: "inherit",
      stderr: "inherit",
    }),
    "vp install --prod (cli archive runtime externals)",
  );

  yield* pruneOnnxBindings(input.stageDir, input.platform, input.arch);
  yield* pruneCursorSdkBuilds(input.stageDir);
  const platformKey = cliArchivePlatformKey(input.platform, input.arch);
  const prebuildsDir = path.join(input.stageDir, "node_modules/node-pty/prebuilds");
  const foreignPrebuilds = (yield* fs
    .readDirectory(prebuildsDir)
    .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []))).filter(
    (entry) => entry !== platformKey,
  );
  if (foreignPrebuilds.length > 0) {
    yield* assertStagedPathWithinStageDir(input.stageDir, prebuildsDir, "prune node-pty prebuilds");
  }
  for (const entry of [
    "package.json",
    "pnpm-workspace.yaml",
    "pnpm-lock.yaml",
    "patches",
    "node_modules/.pnpm",
    "node_modules/.modules.yaml",
    "node_modules/.pnpm-workspace-state-v1.json",
    "node_modules/.bin",
    ...foreignPrebuilds.map((entry) => `node_modules/node-pty/prebuilds/${entry}`),
  ]) {
    yield* fs.remove(path.join(input.stageDir, entry), { recursive: true, force: true });
  }
  // Nested .bin shims are unused symlinks, which the npm registry rejects in tarballs.
  yield* removeNestedBinDirectories(fs, path, path.join(input.stageDir, "node_modules"));
});

const removeNestedBinDirectories = Effect.fn("build-cli-archive.removeNestedBinDirectories")(
  function* (
    fs: FileSystem.FileSystem,
    path: Path.Path,
    root: string,
  ): Effect.fn.Return<void, PlatformError.PlatformError> {
    const entries = yield* fs.readDirectoryEntries(root).pipe(Effect.orElseSucceed(() => []));
    for (const { name: entry, type } of entries) {
      const child = path.join(root, entry);
      if (entry === ".bin") {
        yield* fs.remove(child, { recursive: true, force: true });
        continue;
      }
      const kind =
        type === "Unknown"
          ? yield* fs.lstat(child).pipe(
              Effect.map((info) => info.type),
              Effect.orElseSucceed(() => undefined),
            )
          : type;
      if (kind === "Directory") {
        yield* removeNestedBinDirectories(fs, path, child);
      }
    }
  },
);

const stageWebClient = Effect.fn("stageWebClient")(function* (source: string, target: string) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fs.copy(source, target);
  const maps = (yield* fs.readDirectory(target, { recursive: true })).filter((entry) =>
    entry.endsWith(".map"),
  );
  for (const entry of maps) {
    yield* fs.remove(path.join(target, entry), { force: true });
  }
});

/** Node links libatomic.so.1, which Ubuntu server and container images lack, so t3 carries its own. */
const bundleLinuxLibatomic = Effect.fn("bundleLinuxLibatomic")(function* (input: {
  readonly repoRoot: string;
  readonly contentDir: string;
  readonly executablePath: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const ldd = yield* spawner.string(ChildProcess.make("ldd", [input.executablePath]));
  const source = /libatomic\.so\.1 => (\/\S+)/.exec(ldd)?.[1];
  if (source === undefined) {
    return yield* new CliArchiveInputMissingError({
      inputPath: "libatomic.so.1",
      hint: `ldd did not resolve it for ${input.executablePath}. Install libatomic1 on the build host.`,
    });
  }
  yield* fs.makeDirectory(path.join(input.contentDir, "lib"));
  yield* fs.copyFile(source, path.join(input.contentDir, "lib/libatomic.so.1"));

  // libatomic is GPL-3.0-or-later WITH GCC-exception-3.1, so its terms and source travel with it.
  const owner = yield* spawner.string(
    ChildProcess.make("dpkg-query", ["-S", yield* fs.realPath(source)]),
  );
  // Keep the arch qualifier so a second installed arch cannot add its own line.
  const [, qualifiedPkg, pkg] = /^(([^:\s]+)(?::[^:\s]+)?): /.exec(owner) ?? [];
  const versions = qualifiedPkg
    ? yield* spawner.string(
        ChildProcess.make("dpkg-query", [
          "-W",
          "-f=${Version} ${source:Package} ${source:Version}",
          qualifiedPkg,
        ]),
      )
    : "";
  const [version, sourcePackage, sourceVersion] = versions.trim().split(" ");
  if (!pkg || !version || !sourcePackage || !sourceVersion) {
    return yield* new CliArchiveInputMissingError({
      inputPath: `dpkg package for ${source}`,
      hint: "The archive copies libatomic's license and source reference from its Ubuntu package.",
    });
  }
  const header = [
    `libatomic.so.1 is copied from the Ubuntu package ${pkg} ${version}.`,
    `Source: https://launchpad.net/ubuntu/+source/${sourcePackage}/${sourceVersion}`,
  ].join("\n");
  // Vendored because CI runner images strip /usr/share/doc.
  const license = yield* fs.readFileString(
    path.join(input.repoRoot, "scripts/licenses/libatomic.LICENSE"),
  );
  yield* fs.writeFileString(
    path.join(input.contentDir, "lib/libatomic.so.1.LICENSE"),
    `${header}\n\n${license}`,
  );

  // RUNPATH resolves through symlinks and is not inherited by child processes, unlike LD_LIBRARY_PATH.
  yield* runCommand(
    ChildProcess.make("patchelf", ["--set-rpath", "$ORIGIN/lib", input.executablePath]),
    "patchelf --set-rpath",
  );
  yield* Effect.log(`[cli-archive] Bundled ${source} as lib/libatomic.so.1.`);
});

const MacSigningConfig = Config.all({
  identity: Config.String("T3CODE_CLI_MAC_SIGN_IDENTITY").pipe(Config.option),
  // oxlint-disable-next-line t3code/prefer-redacted-config -- not the key: notarytool's --key takes the path of the .p8 file
  appleApiKey: Config.String("APPLE_API_KEY").pipe(Config.option),
  appleApiKeyId: Config.String("APPLE_API_KEY_ID").pipe(Config.option),
  appleApiIssuer: Config.String("APPLE_API_ISSUER").pipe(Config.option),
});

export class CliArchiveNotarizationRejectedError extends Schema.TaggedError<CliArchiveNotarizationRejectedError>()(
  "CliArchiveNotarizationRejectedError",
  { submissionId: Schema.String, status: Schema.String },
) {
  override get message(): string {
    return `Apple notarization ${this.submissionId} is ${this.status}, not Accepted.`;
  }
}

const NotarySubmission = Schema.Struct({
  id: Schema.NonEmptyString,
  status: Schema.optional(Schema.String),
});
// Final failures from Apple's Notary API. "In Progress" is pending and has no log yet.
const rejectedNotaryStatuses: ReadonlySet<string> = new Set(["Invalid", "Rejected"]);
const decodeNotarySubmission = Schema.decodeEffect(Schema.fromJsonString(NotarySubmission));

/** Notarization runs only for a Developer ID identity with all three App Store Connect key values. */
const resolveNotaryCredentials = Effect.fn("resolveNotaryCredentials")(function* () {
  const signing = yield* MacSigningConfig;
  const identity = Option.getOrUndefined(signing.identity)?.trim() || "-";
  const key = Option.getOrUndefined(signing.appleApiKey);
  const keyId = Option.getOrUndefined(signing.appleApiKeyId);
  const issuer = Option.getOrUndefined(signing.appleApiIssuer);
  const credentials =
    identity !== "-" && key && keyId && issuer
      ? Option.some(["--key", key, "--key-id", keyId, "--issuer", issuer])
      : Option.none<ReadonlyArray<string>>();
  return { identity, credentials };
});

const notarytool = Effect.fn("notarytool")(function* (
  args: ReadonlyArray<string>,
  credentials: ReadonlyArray<string>,
) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const child = yield* spawner.spawn(
    ChildProcess.make("xcrun", ["notarytool", ...args, ...credentials, "--output-format", "json"], {
      stdout: "pipe",
      stderr: "inherit",
    }),
  );
  const [stdout, exitCode] = yield* Effect.all(
    [Stream.mkString(Stream.decodeText(child.stdout)), child.exitCode],
    { concurrency: "unbounded" },
  );
  const submission = yield* decodeNotarySubmission(stdout).pipe(Effect.option);
  const status = Option.getOrUndefined(submission)?.status;
  // A finished submission reports its status even when notarytool exits non-zero for it.
  if (Option.isSome(submission) && status !== undefined && rejectedNotaryStatuses.has(status)) {
    yield* runCommand(
      ChildProcess.make("xcrun", ["notarytool", "log", submission.value.id, ...credentials]),
      "notarytool log",
    ).pipe(Effect.ignore);
    return yield* new CliArchiveNotarizationRejectedError({
      submissionId: submission.value.id,
      status,
    });
  }
  if (Number(exitCode) !== 0 || Option.isNone(submission)) {
    return yield* new CliArchiveCommandFailedError({
      command: `notarytool ${args[0]}`,
      exitCode: Number(exitCode),
    });
  }
  return submission.value;
}, Effect.scoped);

const requireAccepted = Effect.fn("requireAccepted")(function* (
  submission: typeof NotarySubmission.Type,
) {
  if (submission.status !== "Accepted") {
    return yield* new CliArchiveNotarizationRejectedError({
      submissionId: submission.id,
      status: submission.status ?? "without a status",
    });
  }
  yield* Effect.log(`[cli-archive] Notarized t3 (${submission.id}).`);
});

/** Apple Silicon requires signed binaries; notarization's hardened runtime also requires every native addon signed. */
export const signMacArchiveContents = Effect.fn("signMacArchiveContents")(function* (input: {
  readonly repoRoot: string;
  readonly contentDir: string;
  readonly executablePath: string;
  readonly notarySubmissionFile: Option.Option<string>;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const { identity, credentials } = yield* resolveNotaryCredentials();
  const deferred = Option.getOrUndefined(input.notarySubmissionFile);
  // A stale id would let await-notarization approve bytes from an earlier build.
  if (deferred !== undefined) yield* fs.remove(deferred, { force: true });

  const entitlements = path.join(input.repoRoot, "apps/server/resources/cli-entitlements.plist");
  const libraries = (yield* fs.readDirectory(input.contentDir, { recursive: true }))
    .filter(
      (entry) =>
        entry.endsWith(".node") ||
        entry.endsWith(".dylib") ||
        entry.endsWith("spawn-helper") ||
        entry.endsWith("t3-resource-monitor"),
    )
    .map((entry) => path.join(input.contentDir, entry));

  for (const target of [...libraries, input.executablePath]) {
    yield* runCommand(
      ChildProcess.make("codesign", [
        "--force",
        "--sign",
        identity,
        ...(identity === "-" ? [] : ["--options", "runtime", "--timestamp"]),
        ...(target === input.executablePath ? ["--entitlements", entitlements] : []),
        target,
      ]),
      `codesign ${path.relative(input.contentDir, target)}`,
    );
  }
  if (identity === "-") {
    yield* Effect.log("[cli-archive] Signed ad hoc (no T3CODE_CLI_MAC_SIGN_IDENTITY).");
    return;
  }
  if (Option.isNone(credentials)) {
    yield* Effect.logWarning(
      "[cli-archive] Developer ID signed but not notarized (missing APPLE_API_KEY*).",
    );
    return;
  }
  // notarytool requires an archive; bare executables rely on online tickets because they cannot be stapled.
  const notarizeZip = path.join(path.dirname(input.executablePath), ".notarize-t3.zip");
  yield* runCommand(
    ChildProcess.make("ditto", ["-c", "-k", "--keepParent", input.executablePath, notarizeZip]),
    "ditto (notarization zip)",
  );
  const submission = yield* notarytool(
    ["submit", notarizeZip, ...(deferred === undefined ? ["--wait"] : [])],
    credentials.value,
  ).pipe(Effect.ensuring(fs.remove(notarizeZip, { force: true }).pipe(Effect.ignore)));
  if (deferred === undefined) {
    yield* requireAccepted(submission);
    return;
  }
  // The ticket lives with Apple, not in the archive, so the archive bytes are final before approval.
  yield* fs.writeFileString(deferred, submission.id);
  yield* Effect.log(
    `[cli-archive] Submitted t3 for notarization (${submission.id}). Run await-notarization before publishing.`,
  );
});

/** Publication gate for a deferred submission: fails unless Apple accepted it. */
export const awaitCliNotarization = Effect.fn("awaitCliNotarization")(function* (
  submissionFile: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const { credentials } = yield* resolveNotaryCredentials();
  const submitted = yield* fs.exists(submissionFile);
  if (Option.isNone(credentials)) {
    if (submitted) {
      return yield* new CliArchiveInputMissingError({
        inputPath: "T3CODE_CLI_MAC_SIGN_IDENTITY and APPLE_API_KEY*",
        hint: `${submissionFile} names a submission, but its credentials are not set.`,
      });
    }
    yield* Effect.log("[cli-archive] No notarization to await (signing or APPLE_API_KEY* unset).");
    return;
  }
  if (!submitted) {
    return yield* new CliArchiveInputMissingError({
      inputPath: submissionFile,
      hint: "Notarization is configured, but build-cli-archive recorded no submission.",
    });
  }
  const id = (yield* fs.readFileString(submissionFile)).trim();
  yield* requireAccepted(yield* notarytool(["wait", id], credentials.value));
});

const WindowsSigningConfig = Config.all({
  endpoint: Config.String("AZURE_TRUSTED_SIGNING_ENDPOINT").pipe(Config.option),
  accountName: Config.String("AZURE_TRUSTED_SIGNING_ACCOUNT_NAME").pipe(Config.option),
  certificateProfileName: Config.String("AZURE_TRUSTED_SIGNING_CERTIFICATE_PROFILE_NAME").pipe(
    Config.option,
  ),
});

/** Node's Windows --build-sea leaves a stale Authenticode offset pointing into rebuilt resources instead of certificates. */
const stripStaleAuthenticodeEntry = Effect.fn("stripStaleAuthenticodeEntry")(function* (
  executablePath: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const bytes = yield* fs.readFile(executablePath);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  const peOffset = view.getUint32(0x3c, true);
  if (view.getUint32(peOffset, true) !== 0x00004550) {
    return yield* new CliArchiveInputMissingError({
      inputPath: executablePath,
      hint: "Expected a PE executable to strip the stale signature entry from.",
    });
  }
  const optionalHeader = peOffset + 24;
  const magic = view.getUint16(optionalHeader, true);
  // PE data directories start at +112 (PE32+) or +96 (PE32); index 4 holds the certificate offset and size.
  const securityEntry = optionalHeader + (magic === 0x20b ? 112 : 96) + 4 * 8;
  const offset = view.getUint32(securityEntry, true);
  const size = view.getUint32(securityEntry + 4, true);
  if (offset === 0 && size === 0) return;
  if (offset + size === bytes.byteLength) {
    // Let signtool replace intact certificate tables ending at EOF.
    return;
  }
  view.setUint32(securityEntry, 0, true);
  view.setUint32(securityEntry + 4, 0, true);
  yield* fs.writeFile(executablePath, bytes);
  yield* Effect.log(
    `[cli-archive] Cleared the stale Authenticode entry (offset ${String(offset)}, size ${String(size)}) left by --build-sea.`,
  );
});

const signWindowsExecutable = Effect.fn("signWindowsExecutable")(function* (
  executablePath: string,
) {
  const signing = yield* WindowsSigningConfig;
  const endpoint = Option.getOrUndefined(signing.endpoint);
  const accountName = Option.getOrUndefined(signing.accountName);
  const profile = Option.getOrUndefined(signing.certificateProfileName);
  if (!endpoint || !accountName || !profile) {
    yield* Effect.log("[cli-archive] Windows signing disabled (missing Azure Trusted Signing).");
    return;
  }
  yield* stripStaleAuthenticodeEntry(executablePath);
  if ((yield* HostProcess.Platform) !== "win32") {
    yield* signWithJsign([executablePath]);
    yield* Effect.log("[cli-archive] Signed t3.exe (Azure Trusted Signing via jsign).");
    return;
  }
  const quote = (value: string) => `'${value.replaceAll("'", "''")}'`;
  const script = [
    "$ErrorActionPreference = 'Stop';",
    "Invoke-TrustedSigning",
    `-Endpoint ${quote(endpoint)}`,
    `-CodeSigningAccountName ${quote(accountName)}`,
    `-CertificateProfileName ${quote(profile)}`,
    "-FileDigest 'SHA256'",
    "-TimestampRfc3161 'http://timestamp.acs.microsoft.com'",
    "-TimestampDigest 'SHA256'",
    `-Files ${quote(executablePath)}`,
  ].join(" ");
  yield* runCommand(
    ChildProcess.make("pwsh", ["-NoProfile", "-NonInteractive", "-Command", script]),
    "Invoke-TrustedSigning t3.exe",
  );
  yield* Effect.log("[cli-archive] Signed t3.exe (Azure Trusted Signing).");
});

// The server's ETags compare only size and mtime, so only web files with a content hash in their name
// may get a fixed time.
const HASHED_WEB_ASSET = /^client\/assets\/[^/]+-[\w-]{8}(\.[^/]+)?$/;
const changesEveryRelease = (name: string) =>
  name === "t3" ||
  (/^client\/(?!assets$)/.test(name) &&
    (!HASHED_WEB_ASSET.test(name) || /\.(js|css|json)$/.test(name)));
const changesOften = (name: string) => /^node_modules\/@cursor(\/|$)/.test(name);

/**
 * gzip repeats the previous release's bytes only up to the first difference, so files that change
 * often go last and Windows updates reuse everything before them.
 */
export const writeLinuxCliArchive = Effect.fn("writeLinuxCliArchive")(function* (input: {
  readonly stageRoot: string;
  readonly stem: string;
  readonly archivePath: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const list = path.join(input.stageRoot, "members");
  // Unlike a recursive readDirectory, find does not descend into symlinked directories.
  yield* runCommand(
    ChildProcess.make("find", [".", "-mindepth", "1", "-fprintf", list, "%P\\0"], {
      cwd: path.join(input.stageRoot, input.stem),
    }),
    "find",
  );
  const members = (yield* fs.readFileString(list)).split("\0").filter(Boolean).sort();
  const append = Effect.fn("append")(function* (
    names: ReadonlyArray<string>,
    ...args: ReadonlyArray<string>
  ) {
    yield* fs.writeFileString(list, names.map((name) => `${input.stem}/${name}\0`).join(""));
    yield* runCommand(
      ChildProcess.make(
        "tar",
        [
          // npm rejects Linux hardlink entries.
          "--hard-dereference",
          "--no-recursion",
          "--owner=0",
          "--group=0",
          "--numeric-owner",
          ...args,
          "-rf",
          "archive.tar",
          "--null",
          "-T",
          list,
        ],
        { cwd: input.stageRoot },
      ),
      "tar",
    );
  });
  const reused = members.filter((name) => !changesEveryRelease(name));
  yield* append(
    [...reused.filter((name) => !changesOften(name)), ...reused.filter(changesOften)],
    "--mtime=@946684800",
  );
  yield* append(members.filter(changesEveryRelease));
  yield* runCommand(
    ChildProcess.make("gzip", ["-n", "archive.tar"], { cwd: input.stageRoot }),
    "gzip",
  );
  yield* fs.copyFile(path.join(input.stageRoot, "archive.tar.gz"), input.archivePath);
});

const buildCliArchive = Effect.fn("buildCliArchive")(function* (input: {
  readonly platform: BuildPlatform;
  readonly arch: BuildArch;
  readonly version: string;
  readonly outputDir: string;
  readonly resourceMonitorDir: Option.Option<string>;
  readonly notarySubmissionFile: Option.Option<string>;
  /** Runs only on this machine, which already has the libraries the build linked. */
  readonly local?: boolean;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const serverDir = path.join(repoRoot, "apps/server");
  const executableName = input.platform === "win" ? "t3.exe" : "t3";
  // tsdown suffixes cross-built executables; prefer the exact target over the plain host build.
  const targetKey = `${input.platform === "mac" ? "darwin" : input.platform}-${input.arch}`;
  const targetExecutable = path.join(
    serverDir,
    "dist-exe",
    `t3-${targetKey}${input.platform === "win" ? ".exe" : ""}`,
  );
  // The unsuffixed executable is valid only for the host platform and architecture.
  const hostPlatform = yield* HostProcess.Platform;
  const hostKey = `${hostPlatform === "win32" ? "win" : hostPlatform}-${yield* HostProcess.Architecture}`;
  const builtExecutable = (yield* fs.exists(targetExecutable))
    ? targetExecutable
    : targetKey === hostKey
      ? path.join(serverDir, "dist-exe", executableName)
      : targetExecutable;
  const webClient = path.join(serverDir, "dist/client");
  const resourceMonitorDir = Option.getOrElse(input.resourceMonitorDir, () =>
    path.join(serverDir, "dist/resource-monitor"),
  );

  yield* requireInput(
    builtExecutable,
    `Run \`node apps/server/scripts/cli.ts build-exe${targetKey === hostKey ? "" : ` --target ${targetKey}`}\` first.`,
  );
  yield* requireInput(path.join(webClient, "index.html"), "Run `vp run --filter t3 build` first.");
  yield* requireInput(
    resourceMonitorDir,
    "Build the resource monitor or pass --resource-monitor-dir.",
  );

  const stem =
    input.platform === "linux"
      ? wslRuntimeArchiveStem(input.arch)
      : cliArchiveStem(input.version, input.platform, input.arch);
  const stageRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-cli-archive-" });
  const contentDir = path.join(stageRoot, stem);
  yield* fs.makeDirectory(contentDir, { recursive: true });

  yield* Effect.log(`[cli-archive] Staging ${stem}...`);
  yield* fs.copyFile(builtExecutable, path.join(contentDir, executableName));
  yield* stageWebClient(webClient, path.join(contentDir, "client"));
  yield* fs.copy(resourceMonitorDir, path.join(contentDir, "resource-monitor"));
  yield* stageRuntimeExternals({
    repoRoot,
    stageDir: contentDir,
    platform: input.platform,
    arch: input.arch,
    version: input.version,
  });

  const executablePath = path.join(contentDir, executableName);
  if (input.platform === "linux" && input.local !== true) {
    yield* bundleLinuxLibatomic({ repoRoot, contentDir, executablePath });
  }
  if (input.platform === "linux" && input.arch === "arm64") {
    const bytes = yield* fs.readFile(executablePath);
    yield* Effect.try({
      try: () => assertLinuxArm64PageCompatibility(bytes),
      catch: (cause) => new CliArchiveLinuxArm64PageError({ executablePath, cause }),
    });
  }
  if (input.platform === "mac") {
    yield* signMacArchiveContents({
      repoRoot,
      contentDir,
      executablePath,
      notarySubmissionFile: input.notarySubmissionFile,
    });
  } else if (input.platform === "win") {
    yield* signWindowsExecutable(executablePath);
  }
  if (input.platform !== "win") {
    yield* fs.chmod(executablePath, 0o755);
  }

  yield* fs.makeDirectory(input.outputDir, { recursive: true });
  const archivePath = path.join(
    input.outputDir,
    cliArchiveFileName(input.version, input.platform, input.arch),
  );
  yield* fs.remove(archivePath, { force: true });
  if (input.platform === "win" && hostPlatform !== "win32") {
    yield* runCommand(
      ChildProcess.make("zip", ["-q", "-r", "-X", path.resolve(archivePath), stem], {
        cwd: stageRoot,
      }),
      "zip",
    );
  } else if (input.platform === "win") {
    // Windows ships bsdtar, which writes zip natively. Name it by path: under
    // the Git Bash shell CI uses, a bare `tar` is GNU tar, which neither
    // writes zip nor accepts a drive-letter path.
    yield* runCommand(
      ChildProcess.make(windowsSystemTar(), ["-a", "-c", "-f", archivePath, "-C", stageRoot, stem]),
      "tar (zip)",
    );
  } else if (input.platform === "linux") {
    yield* writeLinuxCliArchive({ stageRoot, stem, archivePath });
  } else {
    yield* runCommand(
      ChildProcess.make("tar", ["-czf", archivePath, "-C", stageRoot, stem]),
      "tar (gzip)",
    );
  }
  const stat = yield* fs.stat(archivePath);
  yield* Effect.log(`[cli-archive] Wrote ${archivePath} (${String(stat.size)} bytes).`);
  return archivePath;
});

/**
 * A release's build steps, for this machine only. `t3 fork` runs this from a fresh checkout after
 * `vp install`, so the recipe always matches the source it builds.
 */
const buildLocalArchive = Effect.fn("buildLocalArchive")(function* (input: {
  readonly version: string;
  readonly outputDir: string;
}) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const repoRoot = yield* RepoRoot;
  const hostPlatform = yield* HostProcess.Platform;
  const { platform, arch } = yield* decodeHost({
    platform: hostPlatform === "darwin" ? "mac" : hostPlatform === "win32" ? "win" : hostPlatform,
    arch: yield* HostProcess.Architecture,
  });
  const environment = yield* HostProcess.Environment;
  const run = Effect.fn("buildLocalArchive.run")(function* (
    command: string,
    args: ReadonlyArray<string>,
  ) {
    const resolved = yield* resolveSpawnCommand(command, args);
    yield* runCommand(
      ChildProcess.make(resolved.command, resolved.args, {
        cwd: repoRoot,
        shell: resolved.shell,
        env: { ...environment, APP_VERSION: input.version },
      }),
      [command, ...args].join(" "),
    );
  });

  // The public T3 Connect values a release bakes in. Without them the build drops its tunnel.
  const envFile = path.join(repoRoot, ".env");
  if (!(yield* fs.exists(envFile))) {
    yield* fs.copyFile(path.join(repoRoot, ".env.example"), envFile);
  }
  // First, so a machine without Rust fails before the long steps.
  const crateDir = path.join(repoRoot, "native/resource-monitor");
  const targetDir = path.join(crateDir, "target");
  yield* run("cargo", [
    "build",
    "--locked",
    "--release",
    "--manifest-path",
    path.join(crateDir, "Cargo.toml"),
    "--target-dir",
    targetDir,
  ]);
  yield* run("vp", ["run", "--filter", "t3", "build"]);
  yield* run(process.execPath, ["apps/server/scripts/cli.ts", "build-exe"]);
  const monitor = platform === "win" ? "t3-resource-monitor.exe" : "t3-resource-monitor";
  const monitorDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-resource-monitor-" });
  yield* fs.copyFile(path.join(targetDir, "release", monitor), path.join(monitorDir, monitor));
  const archive = yield* buildCliArchive({
    ...input,
    platform,
    arch,
    resourceMonitorDir: Option.some(monitorDir),
    notarySubmissionFile: Option.none(),
    local: true,
    // Signs ad hoc: release credentials in the shell must not send a fork to Apple or Azure.
  }).pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env: {} }))));
  // Boots it in a throwaway home, so a commit that cannot start never replaces a working server.
  yield* run(process.execPath, [
    "scripts/smoke-cli-archive.ts",
    "--local",
    "--archive",
    path.resolve(archive),
    "--expect-version",
    input.version,
  ]);
});

const command = Command.make(
  "build-cli-archive",
  {
    platform: Flag.Literals("platform", BuildPlatform.literals),
    arch: Flag.Literals("arch", BuildArch.literals),
    version: Flag.String("version").pipe(
      Flag.withDescription("Release version for the archive name."),
    ),
    outputDir: Flag.String("output-dir").pipe(Flag.withDefault("release-cli")),
    resourceMonitorDir: Flag.String("resource-monitor-dir").pipe(
      Flag.withDescription(
        "Directory laid out like dist/resource-monitor (defaults to apps/server/dist/resource-monitor).",
      ),
      Flag.optional,
    ),
    notarySubmissionFile: Flag.String("notary-submission-file").pipe(
      Flag.withDescription(
        "macOS: submit for notarization without waiting and write the submission id here. Publish only after await-notarization succeeds.",
      ),
      Flag.optional,
    ),
  },
  (input) => buildCliArchive(input).pipe(Effect.scoped),
).pipe(
  Command.withDescription("Package the t3 single-executable into a per-platform archive."),
  Command.withSubcommands([
    Command.make(
      "await-notarization",
      { submissionFile: Flag.String("submission-file") },
      (input) => awaitCliNotarization(input.submissionFile),
    ).pipe(
      Command.withDescription(
        "Wait for a --notary-submission-file submission; fail unless Accepted.",
      ),
    ),
    Command.make(
      "local",
      { version: Flag.String("version"), outputDir: Flag.String("output-dir") },
      (input) => buildLocalArchive(input).pipe(Effect.scoped),
    ).pipe(
      Command.withDescription(
        "Build this checkout, package it for this machine, and check that it starts.",
      ),
    ),
  ]),
);

if (import.meta.main) {
  Command.run(command, { version: "0.0.0" }).pipe(
    Effect.provide(Layer.mergeAll(Logger.layer([Logger.consolePretty()]), NodeServices.layer)),
    NodeRuntime.runMain,
  );
}
