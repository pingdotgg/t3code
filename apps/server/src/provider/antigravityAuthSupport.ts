// oxlint-disable-next-line effecttsgo/node-builtin-import -- synchronous SHA-256 hashing avoids async WebCrypto copies on small skill files.
import * as NodeCrypto from "node:crypto";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- lstat distinguishes symlinks without following them, readdir returns dirent types, and rmdir refuses non-empty paths.
import * as NodeFSP from "node:fs/promises";

import type { AntigravityAuthMethod, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveNodeExecutable, nodeRuntimeUnavailableMessage } from "@t3tools/shared/nodeRuntime";
import * as Digest from "effect/crypto/Digest";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import * as AcpErrors from "effect-acp/errors";

import { collectUint8StreamText } from "@t3tools/provider-core/server/collectStreamText";
import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  antigravityUserSkillDirectories,
  resolveAntigravityUserHome,
} from "./Drivers/AntigravitySkills.ts";

export const ANTIGRAVITY_AUTH_STDOUT_PREFIX =
  "Open the following link to authenticate the ACP server: ";
export const ANTIGRAVITY_AUTH_BROWSER_MARKER = "__T3_ANTIGRAVITY_AUTH_URL__";
export const ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE =
  "Sign in to Antigravity in Settings before you continue.";

const maxAuthorizationUrlLength = 16_384;
const maxBrowserHelperLineLength =
  Math.max(ANTIGRAVITY_AUTH_BROWSER_MARKER.length, ANTIGRAVITY_AUTH_STDOUT_PREFIX.length) +
  maxAuthorizationUrlLength +
  2;
const maxStdoutLineBytes = 16 * 1024 * 1024;
const authPrefixBytes = new TextEncoder().encode(ANTIGRAVITY_AUTH_STDOUT_PREFIX);
const decodeUrl = Schema.decodeUnknownEffect(Schema.URLFromString);
const decodeBrowserHelperUrl = Schema.decodeUnknownEffect(Schema.fromJsonString(Schema.String));
const ProfileSettingsFile = Schema.Struct({
  auth: Schema.Struct({ type: Schema.String }),
  gcp: Schema.optional(
    Schema.Struct({
      project: Schema.optional(Schema.String),
      location: Schema.optional(Schema.String),
    }),
  ),
});
const encodeProfileSettings = Schema.encodeSync(Schema.fromJsonString(ProfileSettingsFile));
const isAcpRequestError = Schema.is(AcpErrors.AcpRequestError);
const isAcpTransportError = Schema.is(AcpErrors.AcpTransportError);

// Python splits BROWSER on path separators before parsing quotes. Exit 0 on EPIPE to prevent browser fallback after cancellation.
const browserHelperSource =
  `process.stderr.on("error",()=>process.exit(0)).write(` +
  `"${ANTIGRAVITY_AUTH_BROWSER_MARKER}"+JSON.stringify(process.argv[1])+"\\n",` +
  `()=>process.exit(0))`;
const browserPreflightUrl = "https://example.invalid/t3-antigravity-browser-preflight";

const removedEnvironmentKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_CLOUD_PROJECT",
  "GOOGLE_CLOUD_LOCATION",
  "GOOGLE_CLOUD_QUOTA_PROJECT",
  "GOOGLE_GENAI_USE_VERTEXAI",
  "GCLOUD_PROJECT",
  "CLOUDSDK_CORE_PROJECT",
  "AGY_ACP_CCPA_PROJECT",
  "AGY_ACP_ENABLE_OAUTH",
  "GEMINI_HOME",
  "AGY_ACP_FORCE_FILE_STORAGE",
  "AGY_CLI_DISABLE_AUTO_UPDATE",
  "BROWSER",
  "PYTHONUNBUFFERED",
  "ELECTRON_RUN_AS_NODE",
  // An inherited pipe whose owner exited makes Electron-as-Node print Crashpad errors to stderr.
  "CHROME_CRASHPAD_PIPE_NAME",
]);

export interface AntigravityProfile {
  readonly platform: NodeJS.Platform;
  readonly geminiHome: string;
  readonly acpDirectory: string;
  readonly tokenPath: string;
  readonly browserCommand: string;
  readonly caBundlePath?: string;
}

export interface AntigravityAuthConfig {
  readonly authMethod: AntigravityAuthMethod;
  readonly apiKey: string;
  readonly gcpProject: string;
  readonly gcpLocation: string;
}

const ANTIGRAVITY_PERSONAL_AUTH: AntigravityAuthConfig = {
  authMethod: "oauth-personal",
  apiKey: "",
  gcpProject: "",
  gcpLocation: "",
};

export function antigravityAuthUsesBrowser(authMethod: AntigravityAuthMethod): boolean {
  return authMethod === "oauth-personal" || authMethod === "oauth-business";
}

export function antigravityAuthLabel(authMethod: AntigravityAuthMethod): string {
  switch (authMethod) {
    case "oauth-personal":
      return "Google account";
    case "oauth-business":
      return "Gemini Enterprise";
    case "gemini-api-key":
      return "Gemini API key";
    case "agent-platform":
      return "Agent Platform";
  }
}

export function antigravityAuthConfigIssue(auth: AntigravityAuthConfig): string | null {
  switch (auth.authMethod) {
    case "oauth-personal":
      return null;
    case "oauth-business":
      return auth.gcpProject && auth.gcpLocation
        ? null
        : "Gemini Enterprise needs a GCP project and location in the Antigravity provider settings.";
    case "gemini-api-key":
      return auth.apiKey ? null : "Enter a Gemini API key in the Antigravity provider settings.";
    case "agent-platform":
      return auth.apiKey || (auth.gcpProject && auth.gcpLocation)
        ? null
        : "Agent Platform needs an API key, or a GCP project and location, in the Antigravity provider settings.";
  }
}

/**
 * `auth.type` names the selected method so a native logout clears only that method's credentials
 * instead of every stored token. Never holds a credential.
 */
function antigravityProfileSettings(auth: AntigravityAuthConfig): string {
  const gcp = {
    ...(auth.gcpProject ? { project: auth.gcpProject } : {}),
    ...(auth.gcpLocation ? { location: auth.gcpLocation } : {}),
  };
  return `${encodeProfileSettings({
    auth: { type: auth.authMethod },
    ...(Object.keys(gcp).length > 0 ? { gcp } : {}),
  })}\n`;
}

export interface AntigravityAuthorizationUrl {
  readonly authorizationUrl: string;
  readonly redirectUri: string;
  readonly state: string;
}

function authSupportError(detail: string) {
  return new AcpErrors.AcpTransportError({ detail, cause: undefined });
}

// The 1.5 CLI answers `authenticate` with this internal error when it has no sign-in and no display.
const NATIVE_CLI_NO_BROWSER_PREFIX = "No browser is available here";

export function isAntigravitySignInRequiredError(error: unknown): boolean {
  return (
    (isAcpRequestError(error) &&
      (error.code === -32000 ||
        (error.code === -32603 && error.errorMessage.startsWith(NATIVE_CLI_NO_BROWSER_PREFIX)))) ||
    (isAcpTransportError(error) && error.detail === ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE)
  );
}

export interface AntigravityInstanceDirectories {
  readonly profile: string;
  /** Per-process temp folders from earlier releases; the driver only sweeps leftovers here. */
  readonly runtimeTemp: string;
}

/** Hashes the instance ID so case-only differences stay separate on case-insensitive filesystems. */
export const resolveAntigravityInstanceDirectories = Effect.fn(
  "resolveAntigravityInstanceDirectories",
)(function* (stateDir: string, instanceId: ProviderInstanceId) {
  const digest = yield* Digest.Digest;
  const path = yield* Path.Path;
  const key = Hex.encode(yield* digest.digest(Digest.sha256, new TextEncoder().encode(instanceId)));
  return {
    profile: path.join(stateDir, "providers", "antigravity", key),
    runtimeTemp: path.join(stateDir, "antigravity-tmp", key.slice(0, 12)),
  } satisfies AntigravityInstanceDirectories;
});

function quoteBrowserArgument(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

function antigravityEnvironment(
  profile: AntigravityProfile,
  baseEnv: NodeJS.ProcessEnv,
  auth: AntigravityAuthConfig,
) {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!removedEnvironmentKeys.has(key.toUpperCase())) environment[key] = value;
  }
  // Put the GCP pair in settings.json because GOOGLE_API_KEY takes precedence in the environment.
  const credential =
    auth.authMethod === "gemini-api-key" && auth.apiKey
      ? { GEMINI_API_KEY: auth.apiKey }
      : auth.authMethod === "agent-platform" && auth.apiKey
        ? { GOOGLE_API_KEY: auth.apiKey }
        : {};
  return {
    ...environment,
    ...credential,
    ...(profile.caBundlePath !== undefined &&
    baseEnv.SSL_CERT_FILE === undefined &&
    baseEnv.SSL_CERT_DIR === undefined
      ? { SSL_CERT_FILE: profile.caBundlePath }
      : {}),
    // The 1.5 CLI ignores AGY_ACP_FORCE_FILE_STORAGE and keeps Google sign-ins in one OS keyring
    // entry for every profile, unless it believes it runs over SSH. Sign-in then uses `--login`.
    ...(auth.authMethod === "oauth-personal"
      ? { SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0" }
      : {}),
    GEMINI_HOME: profile.geminiHome,
    AGY_ACP_FORCE_FILE_STORAGE: "1",
    // agy's troubleshooting docs specify "true"; the interactive CLI keeps self-updating with "1".
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
    BROWSER: profile.browserCommand,
    PYTHONUNBUFFERED: "1",
    ELECTRON_RUN_AS_NODE: "1",
  };
}

/** Bundled Python may look for certificates at paths absent on this Linux distribution. */
export const resolveAntigravityCaBundle = Effect.fn("resolveAntigravityCaBundle")(function* (
  platform: NodeJS.Platform,
  baseEnv: NodeJS.ProcessEnv,
) {
  if (platform !== "linux") return undefined;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // Relative paths would resolve differently when the agent runs in the project directory.
  for (const candidate of [
    baseEnv.NIX_SSL_CERT_FILE,
    "/etc/ssl/certs/ca-bundle.crt",
    "/etc/ssl/certs/ca-certificates.crt",
    "/etc/pki/tls/certs/ca-bundle.crt",
    "/etc/ssl/cert.pem",
  ]) {
    if (
      candidate &&
      path.isAbsolute(candidate) &&
      (yield* fs.exists(candidate).pipe(Effect.orElseSucceed(() => false)))
    ) {
      return candidate;
    }
  }
  return undefined;
});

/**
 * `agy usage` ignores GEMINI_HOME and reads its sign-in under `$HOME/.gemini`, so `home` points it
 * at a private copy of the instance's token. Without `home` the CLI reads the sign-in it stores
 * itself: macOS finds the Keychain through the real HOME.
 */
export function antigravityUsageEnvironment(
  baseEnv: NodeJS.ProcessEnv,
  home: string | undefined,
  caBundlePath: string | undefined,
  options: { readonly useFileToken?: boolean } = {},
) {
  const environment: NodeJS.ProcessEnv = {};
  for (const [key, value] of Object.entries(baseEnv)) {
    if (!removedEnvironmentKeys.has(key.toUpperCase())) environment[key] = value;
  }
  const useFileToken = options.useFileToken ?? true;
  return {
    ...environment,
    ...(caBundlePath !== undefined &&
    baseEnv.SSL_CERT_FILE === undefined &&
    baseEnv.SSL_CERT_DIR === undefined
      ? { SSL_CERT_FILE: caBundlePath }
      : {}),
    ...(home === undefined ? {} : { HOME: home, USERPROFILE: home }),
    // Keeps the CLI on the copied token file instead of the keyring entry every profile shares.
    ...(useFileToken
      ? {
          SSH_CONNECTION: baseEnv.SSH_CONNECTION || "127.0.0.1 0 127.0.0.1 0",
          AGY_ACP_FORCE_FILE_STORAGE: "1",
          AGY_CLI_FORCE_FILE_TOKEN_STORAGE: "1",
        }
      : {}),
    AGY_CLI_DISABLE_AUTO_UPDATE: "true",
  };
}

const MANAGED_SKILLS_MANIFEST = ".t3-managed-skills.json";
const STAGING_ENTRY_PREFIX = ".t3-sync-";
const MAX_SYNC_SKILLS_PER_ROOT = 1_000;
const MAX_SYNC_FILES_PER_SKILL = 1_000;
const MAX_SYNC_BYTES_PER_SKILL = 25 * 1024 * 1024;
const MAX_SYNC_BYTES_PER_ROOT = 256 * 1024 * 1024;
const SKIPPED_SKILL_SUBENTRIES = new Set([".git", "node_modules"]);
const ManagedSkillsManifest = Schema.Struct({
  version: Schema.Literal(1),
  entries: Schema.Record(Schema.String, Schema.String),
});
type ManagedSkillsManifest = typeof ManagedSkillsManifest.Type;
const decodeManagedSkillsManifest = Schema.decodeUnknownEffect(
  Schema.fromJsonString(ManagedSkillsManifest),
);
const encodeManagedSkillsManifest = Schema.encodeSync(Schema.fromJsonString(ManagedSkillsManifest));

class AntigravitySkillSyncError extends Schema.TaggedError<
  AntigravitySkillSyncError,
  { readonly brand: unique symbol }
>()("AntigravitySkillSyncError", {
  destination: Schema.String,
  reason: Schema.Literals(["io", "escaped-symlink", "budget-exhausted", "unexpected-type"]),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    switch (this.reason) {
      case "escaped-symlink":
        return `Antigravity skill contained a link escaping its root at ${this.destination}.`;
      case "budget-exhausted":
        return `Antigravity skill exceeded sync limits at ${this.destination}.`;
      case "unexpected-type":
        return `Antigravity skill destination has an unexpected file type at ${this.destination}.`;
      case "io":
        return `Could not sync Antigravity user skills at ${this.destination}.`;
    }
  }
}

type SkillDigestSummary = {
  readonly kind: "file" | "directory";
  readonly digest: string;
  readonly totalBytes: number;
};

type MaterializedSkillSnapshot =
  | {
      readonly kind: "file";
      readonly digest: string;
      readonly totalBytes: number;
      readonly bytes: Uint8Array;
      readonly mode: number;
    }
  | {
      readonly kind: "directory";
      readonly digest: string;
      readonly totalBytes: number;
      readonly directories: ReadonlyArray<string>;
      readonly files: ReadonlyArray<{
        readonly relativePath: string;
        readonly bytes: Uint8Array;
        readonly mode: number;
      }>;
    };

interface SkillSnapshotCollector {
  readonly setSingleFile: (bytes: Uint8Array, mode: number) => void;
  readonly addDirectory: (relativePath: string) => void;
  readonly addFile: (relativePath: string, bytes: Uint8Array, mode: number) => void;
}

function isInsideRoot(path: Path.Path, root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return (
    relative === "" ||
    (relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative))
  );
}

function isErrnoCode(cause: unknown, codes: ReadonlyArray<string>): boolean {
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    typeof cause.code === "string" &&
    codes.includes(cause.code)
  );
}

// Per-entry helpers run inside syncAntigravityUserSkills's tracing span.
const lstatIfPresent = Effect.fnUntraced(function* (filePath: string) {
  return yield* Effect.tryPromise({
    try: () =>
      NodeFSP.lstat(filePath).catch((cause) =>
        isErrnoCode(cause, ["ENOENT", "ENOTDIR"]) ? undefined : Promise.reject(cause),
      ),
    catch: (cause) => new AntigravitySkillSyncError({ destination: filePath, reason: "io", cause }),
  });
});

const SYNC_SHA256_MAX_BYTES = 1024 * 1024;
const SKILL_SYNC_CONCURRENCY = 8;

const sha256Hex = Effect.fnUntraced(function* (bytes: Uint8Array) {
  if (bytes.byteLength <= SYNC_SHA256_MAX_BYTES) {
    return NodeCrypto.createHash("sha256").update(bytes).digest("hex");
  }
  const input =
    bytes.byteOffset === 0 && bytes.byteLength === bytes.buffer.byteLength
      ? (bytes as Uint8Array<ArrayBuffer>)
      : bytes.slice();
  const digest = yield* Effect.promise(() => globalThis.crypto.subtle.digest("SHA-256", input));
  return Hex.encode(new Uint8Array(digest));
});

const readDirectoryEntries = Effect.fnUntraced(function* (directory: string) {
  return yield* Effect.tryPromise({
    try: async () => {
      const entries = await NodeFSP.readdir(directory, { withFileTypes: true });
      return entries.toSorted((left, right) =>
        left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
      );
    },
    catch: (cause) =>
      new AntigravitySkillSyncError({ destination: directory, reason: "io", cause }),
  });
});

const walkSkillEntry = Effect.fnUntraced(function* (
  sourceEntryPath: string,
  maxBytes: number,
  collector?: SkillSnapshotCollector,
): Effect.fn.Return<
  SkillDigestSummary,
  AntigravitySkillSyncError | PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const skillByteLimit = Math.min(MAX_SYNC_BYTES_PER_SKILL, Math.max(0, maxBytes));
  const entryRealRoot = yield* fs.realPath(sourceEntryPath);
  const rootInfo = yield* fs.stat(entryRealRoot);
  const textEncoder = new TextEncoder();

  if (rootInfo.type === "File") {
    const declaredSize = Number(rootInfo.size);
    if (declaredSize > skillByteLimit) {
      return yield* new AntigravitySkillSyncError({
        destination: sourceEntryPath,
        reason: "budget-exhausted",
      });
    }
    const bytes = yield* fs.readFile(entryRealRoot);
    if (bytes.byteLength > skillByteLimit) {
      return yield* new AntigravitySkillSyncError({
        destination: sourceEntryPath,
        reason: "budget-exhausted",
      });
    }
    const hash = yield* sha256Hex(bytes);
    const mode = (rootInfo.mode & 0o777) | 0o600;
    const digest = yield* sha256Hex(textEncoder.encode(`file\0${mode & 0o111}\0${hash}`));
    collector?.setSingleFile(bytes, mode);
    return { kind: "file", digest, totalBytes: bytes.byteLength };
  }

  if (rootInfo.type !== "Directory") {
    return yield* new AntigravitySkillSyncError({
      destination: sourceEntryPath,
      reason: "unexpected-type",
    });
  }

  const hashes: Array<string> = [];
  let entryCount = 0;
  let skillBytes = 0;

  const recordFileEntry = Effect.fnUntraced(function* (
    readTarget: string,
    childPath: string,
    relativePath: string,
    posixRelative: string,
    info: FileSystem.File.Info,
  ) {
    const declaredSize = Number(info.size);
    if (declaredSize > skillByteLimit || skillBytes + declaredSize > skillByteLimit) {
      return yield* new AntigravitySkillSyncError({
        destination: childPath,
        reason: "budget-exhausted",
      });
    }
    const bytes = yield* fs.readFile(readTarget);
    skillBytes += bytes.byteLength;
    if (++entryCount > MAX_SYNC_FILES_PER_SKILL || skillBytes > skillByteLimit) {
      return yield* new AntigravitySkillSyncError({
        destination: childPath,
        reason: "budget-exhausted",
      });
    }
    const hash = yield* sha256Hex(bytes);
    const mode = (info.mode & 0o777) | 0o600;
    collector?.addFile(relativePath, bytes, mode);
    hashes.push(`file\0${posixRelative}\0${mode & 0o111}\0${hash}`);
  });

  const visitDirectoryEntry = Effect.fnUntraced(function* (
    childPath: string,
    childReal: string,
    relativePath: string,
    posixRelative: string,
    nextAncestors: ReadonlySet<string>,
  ): Effect.fn.Return<void, AntigravitySkillSyncError | PlatformError.PlatformError> {
    if (++entryCount > MAX_SYNC_FILES_PER_SKILL) {
      return yield* new AntigravitySkillSyncError({
        destination: childPath,
        reason: "budget-exhausted",
      });
    }
    collector?.addDirectory(relativePath);
    hashes.push(`dir\0${posixRelative}`);
    yield* visit(childPath, relativePath, nextAncestors, childReal);
  });

  const visit = Effect.fnUntraced(function* (
    directory: string,
    relative: string,
    ancestors: ReadonlySet<string>,
    real: string,
  ): Effect.fn.Return<void, AntigravitySkillSyncError | PlatformError.PlatformError> {
    if (!isInsideRoot(path, entryRealRoot, real) || ancestors.has(real)) {
      return yield* new AntigravitySkillSyncError({
        destination: directory,
        reason: "escaped-symlink",
      });
    }
    const nextAncestors = new Set([...ancestors, real]);
    for (const dirent of yield* readDirectoryEntries(real)) {
      if (SKIPPED_SKILL_SUBENTRIES.has(dirent.name)) continue;
      const childPath = path.join(directory, dirent.name);
      const relativePath = relative ? path.join(relative, dirent.name) : dirent.name;
      const posixRelative = relativePath.split(path.sep).join("/");

      if (dirent.isDirectory()) {
        yield* visitDirectoryEntry(
          childPath,
          path.join(real, dirent.name),
          relativePath,
          posixRelative,
          nextAncestors,
        );
      } else if (dirent.isFile()) {
        const childReal = path.join(real, dirent.name);
        const info = yield* fs.stat(childReal);
        if (info.type !== "File") {
          return yield* new AntigravitySkillSyncError({
            destination: childPath,
            reason: "unexpected-type",
          });
        }
        yield* recordFileEntry(childReal, childPath, relativePath, posixRelative, info);
      } else {
        const childReal = yield* fs.realPath(childPath);
        if (!isInsideRoot(path, entryRealRoot, childReal)) {
          return yield* new AntigravitySkillSyncError({
            destination: childPath,
            reason: "escaped-symlink",
          });
        }
        const info = yield* fs.stat(childReal);
        if (info.type === "Directory") {
          yield* visitDirectoryEntry(
            childPath,
            childReal,
            relativePath,
            posixRelative,
            nextAncestors,
          );
        } else if (info.type === "File") {
          yield* recordFileEntry(childReal, childPath, relativePath, posixRelative, info);
        } else {
          return yield* new AntigravitySkillSyncError({
            destination: childPath,
            reason: "unexpected-type",
          });
        }
      }
    }
  });

  yield* visit(entryRealRoot, "", new Set(), entryRealRoot);
  const digest = yield* sha256Hex(textEncoder.encode(`dir\0${hashes.join("\0")}`));
  return { kind: "directory", digest, totalBytes: skillBytes };
});

const snapshotSkillDigest = (sourceEntryPath: string, maxBytes: number) =>
  walkSkillEntry(sourceEntryPath, maxBytes);

const snapshotSkillEntry = Effect.fnUntraced(function* (
  sourceEntryPath: string,
  maxBytes: number,
): Effect.fn.Return<
  MaterializedSkillSnapshot,
  AntigravitySkillSyncError | PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> {
  let fileBytes: Uint8Array = new Uint8Array(0);
  let fileMode = 0o600;
  const directories: Array<string> = [];
  const files: Array<{
    readonly relativePath: string;
    readonly bytes: Uint8Array;
    readonly mode: number;
  }> = [];
  const summary = yield* walkSkillEntry(sourceEntryPath, maxBytes, {
    setSingleFile: (bytes, mode) => {
      fileBytes = bytes;
      fileMode = mode;
    },
    addDirectory: (relativePath) => {
      directories.push(relativePath);
    },
    addFile: (relativePath, bytes, mode) => {
      files.push({ relativePath, bytes, mode });
    },
  });
  return summary.kind === "file"
    ? {
        kind: "file",
        digest: summary.digest,
        totalBytes: summary.totalBytes,
        bytes: fileBytes,
        mode: fileMode,
      }
    : {
        kind: "directory",
        digest: summary.digest,
        totalBytes: summary.totalBytes,
        directories,
        files,
      };
});

const writeMaterializedSkillEntry = Effect.fnUntraced(function* (input: {
  readonly destinationRoot: string;
  readonly entryName: string;
  readonly snapshot: MaterializedSkillSnapshot;
}): Effect.fn.Return<
  void,
  AntigravitySkillSyncError | PlatformError.PlatformError,
  FileSystem.FileSystem | Path.Path
> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const targetPath = path.join(input.destinationRoot, input.entryName);
  const stagingPath =
    input.snapshot.kind === "file"
      ? yield* fs.makeTempFile({
          directory: input.destinationRoot,
          prefix: `${STAGING_ENTRY_PREFIX}stage-`,
        })
      : yield* fs.makeTempDirectory({
          directory: input.destinationRoot,
          prefix: `${STAGING_ENTRY_PREFIX}stage-`,
        });
  let backupParent: string | undefined;

  yield* Effect.gen(function* () {
    if (input.snapshot.kind === "file") {
      yield* fs.writeFile(stagingPath, input.snapshot.bytes);
      yield* fs.chmod(stagingPath, input.snapshot.mode);
    } else {
      for (const relativeDirectory of input.snapshot.directories) {
        yield* fs.makeDirectory(path.join(stagingPath, relativeDirectory), { recursive: true });
      }
      for (const file of input.snapshot.files) {
        const filePath = path.join(stagingPath, file.relativePath);
        yield* fs.writeFile(filePath, file.bytes);
        yield* fs.chmod(filePath, file.mode);
      }
    }

    const hadExisting = (yield* lstatIfPresent(targetPath)) !== undefined;
    let backupPath: string | undefined;
    if (hadExisting) {
      backupParent = yield* fs.makeTempDirectory({
        directory: input.destinationRoot,
        prefix: `${STAGING_ENTRY_PREFIX}backup-`,
      });
      backupPath = path.join(backupParent, "entry");
      yield* fs.rename(targetPath, backupPath);
    }
    yield* fs
      .rename(stagingPath, targetPath)
      .pipe(
        Effect.tapError(() =>
          backupPath !== undefined
            ? fs.rename(backupPath, targetPath).pipe(Effect.ignore)
            : Effect.void,
        ),
      );
  }).pipe(
    Effect.ensuring(
      fs
        .remove(stagingPath, { recursive: true, force: true })
        .pipe(
          Effect.ignore,
          Effect.andThen(
            Effect.suspend(() =>
              backupParent === undefined
                ? Effect.void
                : fs.remove(backupParent, { recursive: true, force: true }).pipe(Effect.ignore),
            ),
          ),
        ),
    ),
  );
});

function manifestEntriesEqual(
  left: Readonly<Record<string, string>>,
  right: Readonly<Record<string, string>>,
): boolean {
  const leftKeys = Object.keys(left);
  const rightKeys = Object.keys(right);
  if (leftKeys.length !== rightKeys.length) return false;
  for (const key of leftKeys) {
    if (!Object.hasOwn(right, key) || left[key] !== right[key]) return false;
  }
  return true;
}

/**
 * Private GEMINI_HOME isolates credentials and hooks, and Antigravity's native `read_file`
 * enforces a strict path boundary after resolving symlinks. Materialize global skills from
 * `~/.gemini` into the private profile as real files so symlinked skills stay readable.
 */
export const syncAntigravityUserSkills = Effect.fn("syncAntigravityUserSkills")(function* (input: {
  readonly profileDirectory: string;
  readonly userHome: string;
  readonly maxBytesPerRoot?: number;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const destinations = antigravityUserSkillDirectories(path, input.profileDirectory);
  const sources = antigravityUserSkillDirectories(path, path.join(input.userHome, ".gemini"));

  for (const [destination, source] of [
    [destinations[0], sources[0]],
    [destinations[1], sources[1]],
  ] as const) {
    yield* Effect.gen(function* () {
      if (path.resolve(destination) === path.resolve(source)) return;
      const manifestPath = path.join(destination, MANAGED_SKILLS_MANIFEST);
      const sourceInfo = yield* fs
        .stat(source)
        .pipe(Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined));
      const destLstat = yield* lstatIfPresent(destination);

      if (sourceInfo?.type !== "Directory") {
        if (destLstat === undefined) return;
        if (destLstat.isSymbolicLink()) {
          yield* fs.remove(destination);
          return;
        }
        if (destLstat.isDirectory()) {
          const manifestInfo = yield* lstatIfPresent(manifestPath);
          if (manifestInfo?.isFile()) {
            yield* fs.remove(destination, { recursive: true, force: true });
          }
        }
        return;
      }

      if (destLstat !== undefined && !destLstat.isSymbolicLink()) {
        const realSource = yield* fs.realPath(source);
        const realDestination = yield* fs.realPath(destination);
        if (realSource === realDestination) return;
      }

      // Manifest writes run inside syncAntigravityUserSkills's span.
      const writeManifest = Effect.fnUntraced(function* (
        entries: Readonly<Record<string, string>>,
      ) {
        const tempManifest = yield* fs.makeTempFile({
          directory: destination,
          prefix: `${STAGING_ENTRY_PREFIX}manifest-`,
        });
        yield* fs
          .writeFileString(
            tempManifest,
            `${encodeManagedSkillsManifest({ version: 1, entries })}\n`,
          )
          .pipe(
            Effect.andThen(fs.rename(tempManifest, manifestPath)),
            Effect.ensuring(fs.remove(tempManifest, { force: true }).pipe(Effect.ignore)),
          );
      });

      let previousManifest: ManagedSkillsManifest;
      if (destLstat === undefined) {
        yield* fs.makeDirectory(destination, { recursive: true });
        previousManifest = { version: 1, entries: {} };
        // Mark ownership before writing skills so an interrupted first sync still recovers.
        yield* writeManifest(previousManifest.entries);
      } else if (destLstat.isSymbolicLink()) {
        yield* fs.remove(destination);
        yield* fs.makeDirectory(destination, { recursive: true });
        previousManifest = { version: 1, entries: {} };
        yield* writeManifest(previousManifest.entries);
      } else if (destLstat.isDirectory()) {
        const manifestInfo = yield* lstatIfPresent(manifestPath);
        if (manifestInfo?.isFile()) {
          previousManifest = yield* fs.readFileString(manifestPath).pipe(
            Effect.flatMap(decodeManagedSkillsManifest),
            Effect.orElseSucceed(() => ({ version: 1 as const, entries: {} })),
          );
        } else {
          // A real non-empty folder without T3's manifest holds user-owned content and is left alone.
          const existingEntries = yield* fs.readDirectory(destination);
          if (existingEntries.length > 0) return;
          previousManifest = { version: 1, entries: {} };
          yield* writeManifest(previousManifest.entries);
        }
      } else {
        return yield* new AntigravitySkillSyncError({
          destination,
          reason: "unexpected-type",
        });
      }

      let remainingRootBytes = input.maxBytesPerRoot ?? MAX_SYNC_BYTES_PER_ROOT;
      const allSourceNames = (yield* fs.readDirectory(source))
        .filter((name) => !name.startsWith("."))
        .toSorted();
      const sourceNames = allSourceNames.slice(0, MAX_SYNC_SKILLS_PER_ROOT);
      const truncatedSourceNames = allSourceNames.slice(MAX_SYNC_SKILLS_PER_ROOT);
      const nextEntries: Record<string, string> = {};
      const preservedNames = new Set<string>();
      const preservePrevious = Effect.fnUntraced(function* (name: string) {
        preservedNames.add(name);
        const previousDigest = Object.hasOwn(previousManifest.entries, name)
          ? previousManifest.entries[name]
          : undefined;
        if (
          previousDigest !== undefined &&
          (yield* lstatIfPresent(path.join(destination, name))) !== undefined
        ) {
          nextEntries[name] = previousDigest;
        }
      });

      if (truncatedSourceNames.length > 0) {
        yield* Effect.logWarning("Antigravity user skill sync hit the per-root skill limit.", {
          source,
          destination,
          limit: MAX_SYNC_SKILLS_PER_ROOT,
          skippedCount: truncatedSourceNames.length,
        });
        for (const name of truncatedSourceNames) {
          yield* preservePrevious(name);
        }
      }

      type PreparedSkillSync =
        | {
            readonly name: string;
            readonly sourceEntryPath: string;
            readonly targetPath: string;
            readonly status: "up-to-date";
            readonly digest: string;
            readonly totalBytes: number;
          }
        | {
            readonly name: string;
            readonly sourceEntryPath: string;
            readonly targetPath: string;
            readonly status: "needs-write";
          }
        | {
            readonly name: string;
            readonly sourceEntryPath: string;
            readonly targetPath: string;
            readonly status: "failed";
            readonly error: AntigravitySkillSyncError | PlatformError.PlatformError;
          };

      // Batch at SKILL_SYNC_CONCURRENCY so root-byte exhaustion short-circuits subsequent batches before reading files.
      for (let offset = 0; offset < sourceNames.length; offset += SKILL_SYNC_CONCURRENCY) {
        const batch = sourceNames.slice(offset, offset + SKILL_SYNC_CONCURRENCY);
        const batchBudget = remainingRootBytes;
        const preparedEntries = yield* Effect.forEach(
          batch,
          Effect.fnUntraced(function* (name): Effect.fn.Return<
            PreparedSkillSync,
            never,
            FileSystem.FileSystem | Path.Path
          > {
            const sourceEntryPath = path.join(source, name);
            const targetPath = path.join(destination, name);
            const result = yield* Effect.gen(function* () {
              const existingTarget = yield* lstatIfPresent(targetPath);
              const previousDigest = Object.hasOwn(previousManifest.entries, name)
                ? previousManifest.entries[name]
                : undefined;
              if (
                previousDigest !== undefined &&
                existingTarget !== undefined &&
                !existingTarget.isSymbolicLink()
              ) {
                const summary = yield* snapshotSkillDigest(sourceEntryPath, batchBudget);
                const matchesKind =
                  summary.kind === "directory"
                    ? existingTarget.isDirectory()
                    : existingTarget.isFile();
                if (matchesKind && summary.digest === previousDigest) {
                  return {
                    name,
                    sourceEntryPath,
                    targetPath,
                    status: "up-to-date",
                    digest: summary.digest,
                    totalBytes: summary.totalBytes,
                  } satisfies PreparedSkillSync;
                }
              }
              return {
                name,
                sourceEntryPath,
                targetPath,
                status: "needs-write",
              } satisfies PreparedSkillSync;
            }).pipe(Effect.result);

            if (result._tag === "Failure") {
              return {
                name,
                sourceEntryPath,
                targetPath,
                status: "failed",
                error: result.failure,
              } satisfies PreparedSkillSync;
            }
            return result.success;
          }),
          { concurrency: SKILL_SYNC_CONCURRENCY },
        );

        for (const entry of preparedEntries) {
          if (entry.status === "failed") {
            yield* Effect.logWarning("Skipping Antigravity user skill during profile sync.", {
              source: entry.sourceEntryPath,
              destination: entry.targetPath,
              error: entry.error,
            });
            yield* preservePrevious(entry.name);
            continue;
          }

          if (entry.status === "up-to-date") {
            if (entry.totalBytes > remainingRootBytes) {
              yield* Effect.logWarning("Skipping Antigravity user skill during profile sync.", {
                source: entry.sourceEntryPath,
                destination: entry.targetPath,
                error: new AntigravitySkillSyncError({
                  destination: entry.sourceEntryPath,
                  reason: "budget-exhausted",
                }),
              });
              yield* preservePrevious(entry.name);
              continue;
            }
            remainingRootBytes -= entry.totalBytes;
            nextEntries[entry.name] = entry.digest;
            continue;
          }

          const snapshotResult = yield* snapshotSkillEntry(
            entry.sourceEntryPath,
            remainingRootBytes,
          ).pipe(Effect.result);
          if (snapshotResult._tag === "Failure") {
            yield* Effect.logWarning("Skipping Antigravity user skill during profile sync.", {
              source: entry.sourceEntryPath,
              destination: entry.targetPath,
              error: snapshotResult.failure,
            });
            yield* preservePrevious(entry.name);
            continue;
          }
          const snapshot = snapshotResult.success;
          remainingRootBytes -= snapshot.totalBytes;

          const writeResult = yield* writeMaterializedSkillEntry({
            destinationRoot: destination,
            entryName: entry.name,
            snapshot,
          }).pipe(Effect.result);
          if (writeResult._tag === "Failure") {
            yield* Effect.logWarning(
              "Failed to write Antigravity user skill during profile sync.",
              {
                source: entry.sourceEntryPath,
                destination: entry.targetPath,
                error: writeResult.failure,
              },
            );
            yield* preservePrevious(entry.name);
            continue;
          }

          nextEntries[entry.name] = snapshot.digest;
        }
      }

      for (const existingName of yield* fs.readDirectory(destination)) {
        if (existingName === MANAGED_SKILLS_MANIFEST) continue;
        if (Object.hasOwn(nextEntries, existingName) || preservedNames.has(existingName)) continue;
        yield* fs.remove(path.join(destination, existingName), { recursive: true, force: true });
      }

      if (!manifestEntriesEqual(previousManifest.entries, nextEntries)) {
        yield* writeManifest(nextEntries);
      }
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Antigravity user skills could not be synced into the profile.", {
          destination,
          source,
          error,
        }),
      ),
    );
  }
});

class AntigravitySkillLinkError extends Schema.TaggedError<
  AntigravitySkillLinkError,
  { readonly brand: unique symbol }
>()("AntigravitySkillLinkError", { link: Schema.String, cause: Schema.Defect() }) {
  override get message(): string {
    return `Could not link Antigravity user configuration at ${this.link}.`;
  }
}

const antigravityUserConfigFiles = [
  ["AGENTS.md"],
  ["GEMINI.md"],
  ["config", "rules"],
  ["config", "skills.json"],
  ["config", "mcp_config.json"],
] as const;

/** Private GEMINI_HOME isolates credentials and hooks; link global rules and MCP servers from the real ~/.gemini. */
const linkAntigravityUserConfig = Effect.fn("linkAntigravityUserConfig")(function* (input: {
  readonly profileDirectory: string;
  readonly userHome: string;
}): Effect.fn.Return<void, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const userGemini = path.join(input.userHome, ".gemini");
  for (const [link, target] of antigravityUserConfigFiles.map(
    (segments) =>
      [path.join(input.profileDirectory, ...segments), path.join(userGemini, ...segments)] as const,
  )) {
    yield* Effect.gen(function* () {
      // The harness creates these folders itself, and mkdir fails on a dangling link.
      if (!(yield* fs.exists(target))) {
        const linked = yield* fs.readLink(link).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (linked) yield* fs.remove(link);
        return;
      }
      const existing = yield* fs.readLink(link).pipe(
        Effect.map((value): string | undefined => path.resolve(path.dirname(link), value)),
        Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
        // An empty folder or file is the harness's placeholder from a launch without the link
        // (the CLI writes a 0-byte mcp_config.json). rmdir refuses a non-empty folder.
        Effect.catch((error) =>
          Effect.tryPromise({
            try: async () => {
              const info = await NodeFSP.lstat(link);
              if (info.isFile() && info.size === 0) return NodeFSP.unlink(link);
              return NodeFSP.rmdir(link);
            },
            catch: (cause) => new AntigravitySkillLinkError({ link, cause }),
          }).pipe(
            Effect.as(undefined),
            Effect.mapError(() => error),
          ),
        ),
      );
      if (existing === target) return;
      if (existing !== undefined) {
        yield* fs.remove(link);
      }
      yield* fs.makeDirectory(path.dirname(link), { recursive: true });
      yield* Effect.tryPromise({
        try: () => NodeFSP.symlink(target, link),
        catch: (cause) => new AntigravitySkillLinkError({ link, cause }),
      });
    }).pipe(
      Effect.catch((error) =>
        Effect.logWarning("Antigravity user configuration is not linked into the profile.", {
          link,
          target,
          error,
        }),
      ),
    );
  }
});

export const prepareAntigravityProfile = Effect.fn("prepareAntigravityProfile")(function* (input: {
  readonly profileDirectory: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly runtimeExecutablePath?: string;
  readonly platform?: NodeJS.Platform;
  readonly auth?: AntigravityAuthConfig;
  readonly userHome?: string;
  readonly syncUserSkills?: boolean;
}) {
  const auth = input.auth ?? ANTIGRAVITY_PERSONAL_AUTH;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const userHome =
    input.userHome ??
    resolveAntigravityUserHome(input.baseEnv ?? process.env, yield* HostProcess.HomeDirectory);
  const runtimeExecutablePath =
    input.runtimeExecutablePath ??
    (yield* resolveNodeExecutable("Antigravity sign-in", input.baseEnv).pipe(
      Effect.mapError(
        (cause) =>
          new AcpErrors.AcpTransportError({
            detail: nodeRuntimeUnavailableMessage("Antigravity sign-in"),
            cause,
          }),
      ),
    ));
  const helperExecutable = runtimeExecutablePath;
  const browserArguments = [helperExecutable, "-e", browserHelperSource, "--", "%s"];
  const browserCommand = browserArguments.map(quoteBrowserArgument).join(" ");
  if (
    browserCommand.includes(":") ||
    helperExecutable.includes("\r") ||
    helperExecutable.includes("\n") ||
    helperExecutable.includes("\0") ||
    helperExecutable.includes("%s")
  ) {
    return yield* authSupportError(
      "The T3 runtime path cannot be used to suppress Antigravity browser launches.",
    );
  }

  const geminiHome = path.resolve(input.profileDirectory);
  const acpDirectory = path.join(geminiHome, "antigravity-acp");
  const caBundlePath = yield* resolveAntigravityCaBundle(platform, input.baseEnv ?? process.env);
  const profile: AntigravityProfile = {
    platform,
    geminiHome,
    acpDirectory,
    tokenPath: path.join(acpDirectory, "acp_token.json"),
    browserCommand,
    ...(caBundlePath === undefined ? {} : { caBundlePath }),
  };
  const environment = antigravityEnvironment(profile, input.baseEnv ?? process.env, auth);
  yield* Effect.gen(function* () {
    const child = yield* spawner.spawn(
      ChildProcess.make(helperExecutable, ["-e", browserHelperSource, "--", browserPreflightUrl], {
        env: environment,
        extendEnv: false,
        shell: false,
      }),
    );
    const [stdout, stderr, exitCode] = yield* Effect.all(
      [
        collectUint8StreamText({ stream: child.stdout, maxBytes: 4_096 }),
        collectUint8StreamText({ stream: child.stderr, maxBytes: 4_096 }),
        child.exitCode,
      ],
      { concurrency: "unbounded" },
    );
    if (
      Number(exitCode) !== 0 ||
      stdout.bytes !== 0 ||
      stdout.truncated ||
      stderr.truncated ||
      stderr.text !== `${ANTIGRAVITY_AUTH_BROWSER_MARKER}"${browserPreflightUrl}"\n`
    ) {
      return yield* authSupportError("Antigravity browser suppression could not be verified.");
    }
  }).pipe(
    Effect.scoped,
    Effect.timeoutOrElse({
      duration: "30 seconds",
      orElse: () =>
        Effect.fail(authSupportError("Antigravity browser suppression verification timed out.")),
    }),
    Effect.mapError((error) =>
      error._tag === "AcpTransportError"
        ? error
        : authSupportError("Antigravity browser suppression could not be verified."),
    ),
  );

  for (const directory of [geminiHome, acpDirectory]) {
    yield* fs
      .makeDirectory(directory, { recursive: true, mode: 0o700 })
      .pipe(
        Effect.mapError(() =>
          authSupportError("The Antigravity profile directory could not be created."),
        ),
      );
    yield* fs
      .chmod(directory, 0o700)
      .pipe(
        Effect.mapError(() =>
          authSupportError("The Antigravity profile directory permissions could not be set."),
        ),
      );
  }
  yield* fs
    .writeFileString(path.join(acpDirectory, "settings.json"), antigravityProfileSettings(auth))
    .pipe(
      Effect.mapError(() =>
        authSupportError("The Antigravity profile settings could not be written."),
      ),
    );
  yield* linkAntigravityUserConfig({ profileDirectory: geminiHome, userHome });
  if (input.syncUserSkills !== false) {
    yield* syncAntigravityUserSkills({ profileDirectory: geminiHome, userHome });
  }
  return profile;
});

export function buildAntigravityAcpSpawnInput(input: {
  readonly installation: { readonly executablePath: string };
  readonly profile: AntigravityProfile;
  readonly cwd: string;
  readonly baseEnv?: NodeJS.ProcessEnv;
  readonly auth?: AntigravityAuthConfig;
  readonly logFile?: string | undefined;
}): AcpSessionRuntime.AcpSpawnInput {
  return {
    command: input.installation.executablePath,
    args: [
      "acp",
      "--gemini-dir",
      input.profile.geminiHome,
      "--app-data-dir",
      // The CLI joins this beneath gemini-dir, including when the value is absolute.
      "antigravity-acp",
      ...(input.logFile === undefined ? [] : ["--log-file", input.logFile]),
    ],
    cwd: input.cwd,
    env: antigravityEnvironment(
      input.profile,
      input.baseEnv ?? process.env,
      input.auth ?? ANTIGRAVITY_PERSONAL_AUTH,
    ),
    extendEnv: false,
  };
}

/** Where `agy acp --login` sends Google; the page shows a code the user pastes back. */
const ANTIGRAVITY_CODE_REDIRECT_URI = "https://antigravity.google/oauth-callback";

export const parseAntigravityAuthorizationUrl = Effect.fn("parseAntigravityAuthorizationUrl")(
  function* (
    authorizationUrl: string,
    kind: "loopback" | "code" = "loopback",
  ): Effect.fn.Return<AntigravityAuthorizationUrl, AcpErrors.AcpError> {
    const invalidUrl = () =>
      authSupportError("Antigravity returned an invalid Google sign-in URL.");
    if (authorizationUrl.length > maxAuthorizationUrlLength || /\s/.test(authorizationUrl)) {
      return yield* invalidUrl();
    }
    const url = yield* decodeUrl(authorizationUrl).pipe(Effect.mapError(invalidUrl));
    const state = url.searchParams.get("state");
    const redirectUri = url.searchParams.get("redirect_uri");
    if (
      url.origin !== "https://accounts.google.com" ||
      url.pathname !== (kind === "loopback" ? "/o/oauth2/v2/auth" : "/o/oauth2/auth") ||
      url.username !== "" ||
      url.password !== "" ||
      url.hash !== "" ||
      url.searchParams.getAll("state").length !== 1 ||
      url.searchParams.getAll("redirect_uri").length !== 1 ||
      url.searchParams.getAll("response_type").length !== 1 ||
      url.searchParams.get("response_type") !== "code" ||
      state === null ||
      state.length === 0 ||
      state.length > 512 ||
      /\s/.test(state) ||
      redirectUri === null ||
      (kind === "loopback"
        ? !/^http:\/\/127\.0\.0\.1:[1-9][0-9]{0,4}\/$/.test(redirectUri)
        : redirectUri !== ANTIGRAVITY_CODE_REDIRECT_URI)
    ) {
      return yield* invalidUrl();
    }
    if (kind === "code") return { authorizationUrl, redirectUri, state };
    const redirect = yield* decodeUrl(redirectUri).pipe(Effect.mapError(invalidUrl));
    if (Number(redirect.port) < 1_024) return yield* invalidUrl();
    return { authorizationUrl, redirectUri, state };
  },
);

/**
 * What `agy acp --login` reads after its link: the code the Antigravity page shows, or that page's
 * URL, which must answer this sign-in. Undefined for anything else, including any line break.
 */
export function antigravityLoginResponse(
  pending: AntigravityAuthorizationUrl,
  response: string,
): string | undefined {
  const value = response.trim();
  if (/^[\w./~-]{1,2048}$/.test(value)) return value;
  if (value.length > maxAuthorizationUrlLength || /\s/.test(value)) return undefined;
  const url = URL.parse(value);
  if (
    url === null ||
    `${url.origin}${url.pathname}` !== pending.redirectUri ||
    url.username !== "" ||
    url.password !== "" ||
    url.searchParams.getAll("state").length !== 1 ||
    url.searchParams.get("state") !== pending.state ||
    url.searchParams.getAll("code").length !== 1 ||
    !url.searchParams.get("code")
  ) {
    return undefined;
  }
  return value;
}

export function makeAntigravityStdoutTransform(
  input: {
    readonly onAuthorizationUrl?: (
      authorizationUrl: string,
    ) => Effect.Effect<void, AcpErrors.AcpError>;
  } = {},
) {
  const handleAuthorizationLine = Effect.fn("antigravityAuthSupport.handleAuthorizationLine")(
    function* (authorizationPayload: string) {
      const request = yield* parseAntigravityAuthorizationUrl(authorizationPayload);
      if (!input.onAuthorizationUrl) {
        return yield* authSupportError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE);
      }
      yield* input.onAuthorizationUrl(request.authorizationUrl);
    },
  );

  // Untraced: this runs for every protocol line, and only the rare sign-in line is worth a span.
  const handleLine = Effect.fnUntraced(function* (line: Uint8Array) {
    if (!authPrefixBytes.every((byte, index) => line[index] === byte)) return [line];
    const message = new TextDecoder().decode(line).replace(/\r?\n$/, "");
    yield* handleAuthorizationLine(message.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length));
    return [];
  });

  return (
    stdout: ChildProcessSpawner.ChildProcessHandle["stdout"],
  ): Stream.Stream<Uint8Array, PlatformError.PlatformError | AcpErrors.AcpError> =>
    Stream.suspend(() => {
      let pending: Uint8Array[] = [];
      let pendingBytes = 0;
      const finishLine = () => {
        const line = Buffer.concat(pending, pendingBytes);
        pending = [];
        pendingBytes = 0;
        return line;
      };
      return stdout.pipe(
        Stream.mapEffect(
          // Untraced: the transform wraps the whole JSON-RPC stdout stream, not a single request.
          Effect.fnUntraced(function* (chunk: Uint8Array) {
            const lines: Uint8Array[] = [];
            let offset = 0;
            while (offset < chunk.byteLength) {
              const newline = chunk.indexOf(10, offset);
              const end = newline === -1 ? chunk.byteLength : newline + 1;
              const part = chunk.subarray(offset, end);
              if (pendingBytes + part.byteLength > maxStdoutLineBytes) {
                return yield* authSupportError(
                  "Antigravity sent a protocol line that is too large.",
                );
              }
              pending.push(part);
              pendingBytes += part.byteLength;
              if (newline !== -1) lines.push(finishLine());
              offset = end;
            }
            return lines;
          }),
        ),
        Stream.flatMap(Stream.fromIterable),
        Stream.concat(
          Stream.suspend(() => (pendingBytes > 0 ? Stream.succeed(finishLine()) : Stream.empty)),
        ),
        Stream.mapEffect(handleLine),
        Stream.flatMap(Stream.fromIterable),
      );
    });
}

export function makeAntigravityStderrHandler(
  input: {
    readonly onAuthorizationUrl?: (
      authorizationUrl: string,
    ) => Effect.Effect<void, AcpErrors.AcpError>;
  } = {},
) {
  let pending = "";
  // Untraced: this runs for every stderr line.
  const handleLine = Effect.fnUntraced(function* (line: string) {
    const message = line.endsWith("\r") ? line.slice(0, -1) : line;
    if (message.length > maxBrowserHelperLineLength) return;
    const url = message.startsWith(ANTIGRAVITY_AUTH_STDOUT_PREFIX)
      ? Effect.succeed(message.slice(ANTIGRAVITY_AUTH_STDOUT_PREFIX.length))
      : message.startsWith(ANTIGRAVITY_AUTH_BROWSER_MARKER)
        ? decodeBrowserHelperUrl(message.slice(ANTIGRAVITY_AUTH_BROWSER_MARKER.length))
        : undefined;
    if (url === undefined) return;
    yield* url.pipe(
      Effect.flatMap(parseAntigravityAuthorizationUrl),
      Effect.matchEffect({
        onFailure: () => Effect.void,
        onSuccess: (request) =>
          input.onAuthorizationUrl
            ? input.onAuthorizationUrl(request.authorizationUrl)
            : Effect.fail(authSupportError(ANTIGRAVITY_SIGN_IN_REQUIRED_MESSAGE)),
      }),
    );
  });

  return Effect.fn("antigravityAuthSupport.handleStderr")(function* (text: string) {
    const lines = `${pending}${text}`.split("\n");
    pending = lines.pop() ?? "";
    if (pending.length > maxBrowserHelperLineLength) pending = "";
    yield* Effect.forEach(lines, handleLine, { discard: true });
  });
}
