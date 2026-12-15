// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect FileSystem lacks O_NOFOLLOW open, fstat uid checks, and atomic hard-link publication.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Effect FileSystem lacks O_NOFOLLOW open, fstat uid checks, and atomic hard-link publication.
import * as NodeFSP from "node:fs/promises";

import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  type AntigravityAuthMethod,
  type ProviderInstanceId,
} from "@t3tools/contracts";
import { writeFileStringAtomically } from "@t3tools/shared/atomicWrite";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Digest from "effect/crypto/Digest";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Effect from "effect/Effect";
import * as Hex from "effect/encoding/Hex";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";

import {
  ANTIGRAVITY_OAUTH_TOKEN_FILENAME,
  antigravityOAuthTokenPath,
} from "./antigravityAuthSupport.ts";

const ANTIGRAVITY_DRIVER = ProviderDriverKind.make("antigravity");
const ANTIGRAVITY_AUTH_STATE_FILENAME = "t3-auth-state.json";
const MAX_OAUTH_TOKEN_BYTES = 256 * 1024;
const profileLocks = new Map<string, Semaphore.Semaphore>();

function profileLockFor(resolvedProfileDirectory: string): Semaphore.Semaphore {
  let lock = profileLocks.get(resolvedProfileDirectory);
  if (lock === undefined) {
    lock = Semaphore.makeUnsafe(1);
    profileLocks.set(resolvedProfileDirectory, lock);
  }
  return lock;
}

function withAntigravityProfileLock<A, E, R>(
  profileDirectory: string,
  effect: Effect.Effect<A, E, R>,
): Effect.Effect<A, E, R | Path.Path> {
  return Effect.flatMap(Path.Path, (path) =>
    // Permit acquisition stays interruptible, while the critical section holding the lock runs
    // uninterruptibly so in-flight NodeFSP writes finish before releasing the semaphore.
    profileLockFor(path.resolve(profileDirectory)).withPermits(1)(Effect.uninterruptible(effect)),
  );
}

const AntigravityProfileAuthStateSchema = Schema.Struct({
  cliImportSuppressed: Schema.optional(Schema.Boolean),
  lastImportedSourceHash: Schema.optional(Schema.String),
  signedOutCredentialsByMethod: Schema.optional(Schema.Record(Schema.String, Schema.String)),
});

type AntigravityProfileAuthState = typeof AntigravityProfileAuthStateSchema.Type;

const decodeAuthState = Schema.decodeUnknownOption(
  Schema.fromJsonString(AntigravityProfileAuthStateSchema),
);
const encodeAuthState = Schema.encodeSync(Schema.fromJsonString(AntigravityProfileAuthStateSchema));

class AntigravityProfileCredentialsError extends Schema.TaggedError<AntigravityProfileCredentialsError>()(
  "AntigravityProfileCredentialsError",
  {
    operation: Schema.String,
    path: Schema.String,
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    return `Failed to ${this.operation} Antigravity profile credentials at ${this.path}.`;
  }
}

type AntigravityCliTokenImportResult =
  | { readonly status: "imported"; readonly tokenHash: string }
  | { readonly status: "already_present" }
  | { readonly status: "suppressed" }
  | { readonly status: "unchanged_source"; readonly tokenHash: string }
  | { readonly status: "absent" }
  | { readonly status: "invalid_source" }
  | { readonly status: "ineligible" };

export interface AntigravityTokenFingerprint {
  readonly bytes: Uint8Array;
  readonly hash: string;
}

export function isAntigravityCliImportEligible(input: {
  readonly instanceId: ProviderInstanceId;
  readonly authMethod: AntigravityAuthMethod;
}): boolean {
  return (
    input.authMethod === "oauth-personal" &&
    input.instanceId === defaultInstanceIdForDriver(ANTIGRAVITY_DRIVER)
  );
}

export function antigravityProfileAuthStatePath(
  path: Pick<Path.Path, "join">,
  profileDirectory: string,
): string {
  return path.join(profileDirectory, ANTIGRAVITY_AUTH_STATE_FILENAME);
}

export function antigravityCliOAuthTokenPath(
  path: Pick<Path.Path, "join">,
  userHome: string,
): string {
  return path.join(userHome, ".gemini", "antigravity-cli", ANTIGRAVITY_OAUTH_TOKEN_FILENAME);
}

function errnoCode(error: unknown): string | undefined {
  if (typeof error === "object" && error !== null && "code" in error) {
    return typeof error.code === "string" ? error.code : undefined;
  }
  return undefined;
}

function isNonEmptyJsonObject(bytes: Uint8Array): boolean {
  try {
    const text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    const parsed: unknown = JSON.parse(text);
    return (
      typeof parsed === "object" &&
      parsed !== null &&
      !Array.isArray(parsed) &&
      Object.keys(parsed).length > 0
    );
  } catch {
    return false;
  }
}

async function readHandleBounded(
  handle: NodeFSP.FileHandle,
  maxBytes: number,
): Promise<Uint8Array | null> {
  const chunks: Uint8Array[] = [];
  let total = 0;
  const chunkBuffer = Buffer.allocUnsafe(Math.min(maxBytes + 1, 64 * 1024));
  while (true) {
    const { bytesRead } = await handle.read(chunkBuffer, 0, chunkBuffer.length, null);
    if (bytesRead === 0) break;
    total += bytesRead;
    if (total > maxBytes) return null;
    chunks.push(Uint8Array.from(chunkBuffer.subarray(0, bytesRead)));
  }
  if (total === 0) return null;
  const combined = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    combined.set(chunk, offset);
    offset += chunk.byteLength;
  }
  return combined;
}

type TokenFileReadResult =
  | { readonly kind: "ok"; readonly bytes: Uint8Array }
  | { readonly kind: "absent" }
  | { readonly kind: "invalid" };

/**
 * Reads a token file without following a symlink on the file itself. Symlinked parent directories
 * such as Nix/Home Manager `~/.gemini` remain supported.
 */
async function readRegularTokenFile(
  filePath: string,
  platform: NodeJS.Platform,
  options: {
    readonly requireOwnedByCurrentUid: boolean;
    readonly requireJsonObject: boolean;
  },
): Promise<TokenFileReadResult> {
  let handle: NodeFSP.FileHandle | undefined;
  try {
    if (platform === "win32") {
      let linkStat: NodeFS.Stats;
      try {
        linkStat = await NodeFSP.lstat(filePath);
      } catch (error) {
        const code = errnoCode(error);
        return code === "ENOENT" || code === "ENOTDIR" ? { kind: "absent" } : { kind: "invalid" };
      }
      if (linkStat.isSymbolicLink() || !linkStat.isFile()) {
        return { kind: "invalid" };
      }
      handle = await NodeFSP.open(filePath, "r");
    } else {
      const openFlags = NodeFS.constants.O_RDONLY | (NodeFS.constants.O_NOFOLLOW ?? 0);
      try {
        handle = await NodeFSP.open(filePath, openFlags);
      } catch (error) {
        const code = errnoCode(error);
        return code === "ENOENT" || code === "ENOTDIR" ? { kind: "absent" } : { kind: "invalid" };
      }
    }

    const stat = await handle.stat();
    if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_OAUTH_TOKEN_BYTES) {
      return { kind: "invalid" };
    }
    if (
      platform !== "win32" &&
      options.requireOwnedByCurrentUid &&
      typeof process.getuid === "function" &&
      stat.uid !== process.getuid()
    ) {
      return { kind: "invalid" };
    }
    const bytes = await readHandleBounded(handle, MAX_OAUTH_TOKEN_BYTES);
    if (bytes === null) {
      return { kind: "invalid" };
    }
    if (options.requireJsonObject && !isNonEmptyJsonObject(bytes)) {
      return { kind: "invalid" };
    }
    return { kind: "ok", bytes };
  } catch (error) {
    const code = errnoCode(error);
    return code === "ENOENT" || code === "ENOTDIR" ? { kind: "absent" } : { kind: "invalid" };
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function syncDirectoryBestEffort(directory: string, platform: NodeJS.Platform) {
  if (platform === "win32") return;
  let dirHandle: NodeFSP.FileHandle | undefined;
  try {
    dirHandle = await NodeFSP.open(directory, NodeFS.constants.O_RDONLY);
    await dirHandle.sync();
  } catch {
    // Some filesystems do not support fsync on directory descriptors.
  } finally {
    await dirHandle?.close().catch(() => undefined);
  }
}

async function publishExclusiveTokenFile(input: {
  readonly tmpPath: string;
  readonly destPath: string;
  readonly bytes: Uint8Array;
  readonly platform: NodeJS.Platform;
}): Promise<"created" | "exists"> {
  let handle: NodeFSP.FileHandle | undefined;
  try {
    handle = await NodeFSP.open(
      input.tmpPath,
      NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL,
      0o600,
    );
    await handle.writeFile(input.bytes);
    if (input.platform !== "win32") {
      await handle.chmod(0o600);
    }
    await handle.sync();
    await handle.close();
    handle = undefined;

    try {
      await NodeFSP.link(input.tmpPath, input.destPath);
      return "created";
    } catch (error) {
      const code = errnoCode(error);
      if (code === "EEXIST") {
        return "exists";
      }
      if (code === "EPERM" || code === "EXDEV" || code === "ENOTSUP" || code === "ENOSYS") {
        try {
          await NodeFSP.writeFile(input.destPath, input.bytes, { flag: "wx", mode: 0o600 });
          if (input.platform !== "win32") {
            await NodeFSP.chmod(input.destPath, 0o600);
          }
          return "created";
        } catch (fallbackError) {
          if (errnoCode(fallbackError) === "EEXIST") {
            return "exists";
          }
          throw fallbackError;
        }
      }
      throw error;
    }
  } finally {
    await handle?.close().catch(() => undefined);
    await NodeFSP.unlink(input.tmpPath).catch(() => undefined);
  }
}

const ensurePrivateDirectory = Effect.fn("antigravityProfileCredentials.ensurePrivateDirectory")(
  function* (directory: string, platform: NodeJS.Platform) {
    const fs = yield* FileSystem.FileSystem;
    yield* fs.makeDirectory(directory, { recursive: true, mode: 0o700 });
    if (platform !== "win32") {
      yield* fs.chmod(directory, 0o700);
    }
  },
);

export const readAntigravityProfileAuthState = Effect.fn(
  "antigravityProfileCredentials.readAntigravityProfileAuthState",
)(function* (
  profileDirectory: string,
): Effect.fn.Return<AntigravityProfileAuthState, never, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const statePath = antigravityProfileAuthStatePath(path, profileDirectory);
  const raw = yield* fs.readFileString(statePath).pipe(
    Effect.catchReason("PlatformError", "NotFound", () => Effect.undefined),
    Effect.catch((error) =>
      Effect.logWarning("Could not read Antigravity profile auth state.", {
        path: statePath,
        error,
      }).pipe(Effect.as(undefined)),
    ),
  );
  if (raw === undefined) {
    return {};
  }
  const decoded = decodeAuthState(raw);
  if (Option.isNone(decoded)) {
    yield* Effect.logWarning("Ignoring malformed Antigravity profile auth state.", {
      path: statePath,
    });
    return {};
  }
  return decoded.value;
});

const writeAntigravityProfileAuthState = Effect.fn(
  "antigravityProfileCredentials.writeAntigravityProfileAuthState",
)(function* (input: {
  readonly profileDirectory: string;
  readonly state: AntigravityProfileAuthState;
  readonly platform?: NodeJS.Platform;
}): Effect.fn.Return<void, AntigravityProfileCredentialsError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const statePath = antigravityProfileAuthStatePath(path, input.profileDirectory);
  yield* ensurePrivateDirectory(input.profileDirectory, platform).pipe(
    Effect.mapError(
      (cause) =>
        new AntigravityProfileCredentialsError({
          operation: "prepare directory for",
          path: statePath,
          cause,
        }),
    ),
  );
  yield* writeFileStringAtomically({
    filePath: statePath,
    contents: `${encodeAuthState(input.state)}\n`,
  }).pipe(
    Effect.provideService(HostProcess.Platform, platform),
    Effect.andThen(platform !== "win32" ? fs.chmod(statePath, 0o600) : Effect.void),
    Effect.mapError(
      (cause) =>
        new AntigravityProfileCredentialsError({
          operation: "persist",
          path: statePath,
          cause,
        }),
    ),
  );
});

export const setAntigravityCliImportSuppressed = Effect.fn(
  "antigravityProfileCredentials.setAntigravityCliImportSuppressed",
)(function* (input: {
  readonly profileDirectory: string;
  readonly suppressed: boolean;
  readonly platform?: NodeJS.Platform;
}): Effect.fn.Return<void, AntigravityProfileCredentialsError, FileSystem.FileSystem | Path.Path> {
  yield* withAntigravityProfileLock(
    input.profileDirectory,
    Effect.gen(function* () {
      const current = yield* readAntigravityProfileAuthState(input.profileDirectory);
      yield* writeAntigravityProfileAuthState({
        profileDirectory: input.profileDirectory,
        state: { ...current, cliImportSuppressed: input.suppressed },
        ...(input.platform === undefined ? {} : { platform: input.platform }),
      });
    }),
  );
});

export const setAntigravitySignedOutCredential = Effect.fn(
  "antigravityProfileCredentials.setAntigravitySignedOutCredential",
)(function* (input: {
  readonly profileDirectory: string;
  readonly authMethod: AntigravityAuthMethod;
  readonly fingerprint: string | undefined;
  readonly platform?: NodeJS.Platform;
}): Effect.fn.Return<void, AntigravityProfileCredentialsError, FileSystem.FileSystem | Path.Path> {
  yield* withAntigravityProfileLock(
    input.profileDirectory,
    Effect.gen(function* () {
      const current = yield* readAntigravityProfileAuthState(input.profileDirectory);
      const nextByMethod = { ...current.signedOutCredentialsByMethod };
      if (input.fingerprint === undefined) {
        if (!(input.authMethod in nextByMethod)) {
          return;
        }
        delete nextByMethod[input.authMethod];
      } else {
        if (nextByMethod[input.authMethod] === input.fingerprint) {
          return;
        }
        nextByMethod[input.authMethod] = input.fingerprint;
      }
      const { signedOutCredentialsByMethod: _previous, ...rest } = current;
      yield* writeAntigravityProfileAuthState({
        profileDirectory: input.profileDirectory,
        state:
          Object.keys(nextByMethod).length > 0
            ? { ...rest, signedOutCredentialsByMethod: nextByMethod }
            : rest,
        ...(input.platform === undefined ? {} : { platform: input.platform }),
      });
    }),
  );
});

export const removeAntigravityOAuthToken = Effect.fn(
  "antigravityProfileCredentials.removeAntigravityOAuthToken",
)(function* (
  profileDirectory: string,
): Effect.fn.Return<void, AntigravityProfileCredentialsError, FileSystem.FileSystem | Path.Path> {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const tokenPath = antigravityOAuthTokenPath(path, profileDirectory);
  yield* withAntigravityProfileLock(
    profileDirectory,
    fs.remove(tokenPath, { force: true }).pipe(
      Effect.catchReason("PlatformError", "NotFound", () => Effect.void),
      Effect.mapError(
        (cause) =>
          new AntigravityProfileCredentialsError({
            operation: "remove",
            path: tokenPath,
            cause,
          }),
      ),
    ),
  );
});

export const readAntigravityTokenFingerprint = Effect.fn(
  "antigravityProfileCredentials.readAntigravityTokenFingerprint",
)(function* (
  filePath: string,
  platformOverride?: NodeJS.Platform,
): Effect.fn.Return<AntigravityTokenFingerprint | undefined, never, Digest.Digest> {
  const digest = yield* Digest.Digest;
  const platform = platformOverride ?? (yield* HostProcess.Platform);
  const read = yield* Effect.tryPromise({
    try: () =>
      readRegularTokenFile(filePath, platform, {
        requireOwnedByCurrentUid: false,
        requireJsonObject: false,
      }),
    catch: () => ({ kind: "invalid" as const }),
  }).pipe(Effect.orElseSucceed(() => ({ kind: "invalid" as const })));
  if (read.kind !== "ok") {
    return undefined;
  }
  const hash = Hex.encode(yield* digest.digest(Digest.sha256, read.bytes));
  return { bytes: read.bytes, hash };
});

export const writeAntigravityTokenFile = Effect.fn(
  "antigravityProfileCredentials.writeAntigravityTokenFile",
)(function* (input: {
  readonly filePath: string;
  readonly bytes: Uint8Array;
  readonly platform?: NodeJS.Platform;
}): Effect.fn.Return<void, AntigravityProfileCredentialsError, FileSystem.FileSystem | Path.Path> {
  const path = yield* Path.Path;
  const platform = input.platform ?? (yield* HostProcess.Platform);
  const directory = path.dirname(input.filePath);
  yield* ensurePrivateDirectory(directory, platform).pipe(
    Effect.mapError(
      (cause) =>
        new AntigravityProfileCredentialsError({
          operation: "prepare directory for",
          path: input.filePath,
          cause,
        }),
    ),
  );
  yield* Effect.tryPromise({
    try: async () => {
      await NodeFSP.writeFile(input.filePath, input.bytes, { mode: 0o600 });
      if (platform !== "win32") {
        await NodeFSP.chmod(input.filePath, 0o600);
      }
    },
    catch: (cause) =>
      new AntigravityProfileCredentialsError({
        operation: "write",
        path: input.filePath,
        cause,
      }),
  });
});

export const importAntigravityCliTokenIfEligible = Effect.fn(
  "antigravityProfileCredentials.importAntigravityCliTokenIfEligible",
)(function* (input: {
  readonly instanceId: ProviderInstanceId;
  readonly enabled: boolean;
  readonly authMethod: AntigravityAuthMethod;
  readonly profileDirectory: string;
  readonly userHome: string;
  readonly platform?: NodeJS.Platform;
}): Effect.fn.Return<
  AntigravityCliTokenImportResult,
  never,
  FileSystem.FileSystem | Path.Path | Digest.Digest | SecureRandom.SecureRandom
> {
  if (!input.enabled || !isAntigravityCliImportEligible(input)) {
    return { status: "ineligible" };
  }
  return yield* withAntigravityProfileLock(
    input.profileDirectory,
    Effect.gen(function* () {
      const path = yield* Path.Path;
      const digest = yield* Digest.Digest;
      const random = yield* SecureRandom.SecureRandom;
      const platform = input.platform ?? (yield* HostProcess.Platform);
      const authState = yield* readAntigravityProfileAuthState(input.profileDirectory);
      if (authState.cliImportSuppressed === true) {
        return { status: "suppressed" as const };
      }
      const destPath = antigravityOAuthTokenPath(path, input.profileDirectory);
      const destExists = yield* Effect.tryPromise({
        try: async () => {
          await NodeFSP.lstat(destPath);
          return true;
        },
        catch: () => false,
      }).pipe(Effect.orElseSucceed(() => false));
      if (destExists) {
        return { status: "already_present" as const };
      }
      const sourcePath = antigravityCliOAuthTokenPath(path, input.userHome);
      const read = yield* Effect.tryPromise({
        try: () =>
          readRegularTokenFile(sourcePath, platform, {
            requireOwnedByCurrentUid: true,
            requireJsonObject: true,
          }),
        catch: () => ({ kind: "invalid" as const }),
      }).pipe(Effect.orElseSucceed(() => ({ kind: "invalid" as const })));
      if (read.kind === "absent") {
        return { status: "absent" as const };
      }
      if (read.kind === "invalid") {
        return { status: "invalid_source" as const };
      }
      const tokenHash = Hex.encode(yield* digest.digest(Digest.sha256, read.bytes));
      if (authState.lastImportedSourceHash === tokenHash) {
        return { status: "unchanged_source" as const, tokenHash };
      }
      const acpDirectory = path.dirname(destPath);
      const published = yield* Effect.gen(function* () {
        yield* ensurePrivateDirectory(input.profileDirectory, platform);
        yield* ensurePrivateDirectory(acpDirectory, platform);
        const tokenUuid = yield* random.uuidV4();
        const tmpPath = path.join(acpDirectory, `.t3-oauth-import-${tokenUuid}.tmp`);
        const outcome = yield* Effect.tryPromise({
          try: () => publishExclusiveTokenFile({ tmpPath, destPath, bytes: read.bytes, platform }),
          catch: (cause) =>
            new AntigravityProfileCredentialsError({
              operation: "import",
              path: destPath,
              cause,
            }),
        });
        if (outcome === "created") {
          yield* Effect.promise(() => syncDirectoryBestEffort(acpDirectory, platform));
        }
        return outcome;
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not import Antigravity CLI token into profile.", {
            profileDirectory: input.profileDirectory,
            error,
          }).pipe(Effect.as("failed" as const)),
        ),
      );
      if (published === "exists") {
        return { status: "already_present" as const };
      }
      if (published === "failed") {
        return { status: "invalid_source" as const };
      }
      yield* writeAntigravityProfileAuthState({
        profileDirectory: input.profileDirectory,
        state: { ...authState, lastImportedSourceHash: tokenHash },
        platform,
      }).pipe(
        Effect.catch((error) =>
          Effect.logWarning("Could not record imported Antigravity CLI token state.", {
            profileDirectory: input.profileDirectory,
            error,
          }),
        ),
      );
      return { status: "imported" as const, tokenHash };
    }),
  );
});

export const writeBackRefreshedAntigravityToken = Effect.fn(
  "antigravityProfileCredentials.writeBackRefreshedAntigravityToken",
)(function* (input: {
  readonly profileDirectory?: string;
  readonly profileTokenPath: string;
  readonly probeTokenPath: string;
  readonly expectedOriginalHash: string;
  readonly platform?: NodeJS.Platform;
  readonly checkRevisionStillCurrent: Effect.Effect<boolean>;
}): Effect.fn.Return<
  boolean,
  AntigravityProfileCredentialsError,
  FileSystem.FileSystem | Path.Path | Digest.Digest | SecureRandom.SecureRandom
> {
  const path = yield* Path.Path;
  const profileDirectory =
    input.profileDirectory ?? path.dirname(path.dirname(input.profileTokenPath));
  return yield* withAntigravityProfileLock(
    profileDirectory,
    Effect.gen(function* () {
      const digest = yield* Digest.Digest;
      const random = yield* SecureRandom.SecureRandom;
      const platform = input.platform ?? (yield* HostProcess.Platform);
      const authState = yield* readAntigravityProfileAuthState(profileDirectory);
      if (
        authState.cliImportSuppressed === true ||
        authState.signedOutCredentialsByMethod?.["oauth-personal"] ===
          `oauth-personal:${input.expectedOriginalHash}`
      ) {
        return false;
      }
      const probeRead = yield* Effect.tryPromise({
        try: () =>
          readRegularTokenFile(input.probeTokenPath, platform, {
            requireOwnedByCurrentUid: false,
            requireJsonObject: true,
          }),
        catch: () => ({ kind: "invalid" as const }),
      }).pipe(Effect.orElseSucceed(() => ({ kind: "invalid" as const })));
      if (probeRead.kind !== "ok") {
        return false;
      }
      const probeHash = Hex.encode(yield* digest.digest(Digest.sha256, probeRead.bytes));
      if (probeHash === input.expectedOriginalHash) {
        return false;
      }
      if (!(yield* input.checkRevisionStillCurrent)) {
        return false;
      }
      const currentProfile = yield* readAntigravityTokenFingerprint(
        input.profileTokenPath,
        platform,
      );
      if (currentProfile === undefined || currentProfile.hash !== input.expectedOriginalHash) {
        return false;
      }
      const directory = path.dirname(input.profileTokenPath);
      const uuid = yield* random.uuidV4();
      const tmpPath = path.join(directory, `.t3-oauth-refresh-${uuid}.tmp`);
      return yield* Effect.gen(function* () {
        yield* Effect.tryPromise({
          try: async () => {
            let handle: NodeFSP.FileHandle | undefined;
            try {
              handle = await NodeFSP.open(
                tmpPath,
                NodeFS.constants.O_WRONLY | NodeFS.constants.O_CREAT | NodeFS.constants.O_EXCL,
                0o600,
              );
              await handle.writeFile(probeRead.bytes);
              if (platform !== "win32") {
                await handle.chmod(0o600);
              }
              await handle.sync();
            } finally {
              await handle?.close().catch(() => undefined);
            }
          },
          catch: (cause) =>
            new AntigravityProfileCredentialsError({
              operation: "stage refreshed",
              path: input.profileTokenPath,
              cause,
            }),
        });
        if (!(yield* input.checkRevisionStillCurrent)) {
          return false;
        }
        const latestProfile = yield* readAntigravityTokenFingerprint(
          input.profileTokenPath,
          platform,
        );
        if (latestProfile === undefined || latestProfile.hash !== input.expectedOriginalHash) {
          return false;
        }
        yield* Effect.tryPromise({
          try: async () => {
            await NodeFSP.rename(tmpPath, input.profileTokenPath);
            await syncDirectoryBestEffort(directory, platform);
          },
          catch: (cause) =>
            new AntigravityProfileCredentialsError({
              operation: "commit refreshed",
              path: input.profileTokenPath,
              cause,
            }),
        });
        return true;
      }).pipe(
        Effect.ensuring(
          Effect.tryPromise({
            try: () => NodeFSP.unlink(tmpPath),
            catch: () => undefined,
          }).pipe(Effect.ignore),
        ),
      );
    }),
  );
});
