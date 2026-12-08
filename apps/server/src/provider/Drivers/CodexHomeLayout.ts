// @effect-diagnostics nodeBuiltinImport:off - Effect's symlink has no type argument, Windows needs junctions without elevation, and rollout migration needs exclusive links plus streaming zstd header reads.
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeFSP from "node:fs/promises";
import * as NodeStringDecoder from "node:string_decoder";
import * as NodeZlib from "node:zlib";
import { ProviderDriverKind, type CodexSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import * as PlatformError from "effect/PlatformError";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";

export interface CodexHomeLayout {
  readonly mode: "direct" | "authOverlay" | "configOverlay";
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string | undefined;
  readonly continuationKey: string;
  readonly modelProvider?: string;
}

export interface ResolveCodexHomeLayoutOptions {
  readonly mode?: "authOverlay" | "configOverlay";
  readonly modelProvider?: string;
}

const KNOWN_SHARED_DIRECTORIES = [
  "sessions",
  "archived_sessions",
  "sqlite",
  "shell_snapshots",
  "worktrees",
  "skills",
  "plugins",
  "cache",
  "logs",
  "mcp-oauth-locks",
  "thread-writer-locks",
] as const;

// Managed ChatGPT sessions persist a T3-only model_provider that external Codex clients cannot
// continue, so configOverlay shares config/extensions/MCP OAuth credentials while keeping sessions
// and SQLite local.
const CONFIG_OVERLAY_SHARED_DIRECTORIES = ["skills", "plugins", "mcp-oauth-locks"] as const;
const CONFIG_OVERLAY_OPTIONAL_SHARED_ENTRIES = new Set([
  "config.toml",
  "AGENTS.md",
  "AGENTS.override.md",
  "instructions.md",
  "hooks",
  "hooks.json",
  "rules",
  "prompts",
  "requirements.toml",
  "environments.toml",
  // File-backed MCP OAuth credential store (separate from private auth.json).
  ".credentials.json",
]);
const CONFIG_OVERLAY_PROFILE_CONFIG_PATTERN = /^[^.]+\.config\.toml$/;

function isConfigOverlaySharedEntry(entryName: string): boolean {
  return (
    CONFIG_OVERLAY_OPTIONAL_SHARED_ENTRIES.has(entryName) ||
    CONFIG_OVERLAY_PROFILE_CONFIG_PATTERN.test(entryName)
  );
}

// auth.lock guards the shadow home's private auth.json.
const PRIVATE_ENTRY_NAMES = new Set(["auth.json", "auth.lock", "models_cache.json"]);
// Codex writes originator-partitioned catalogs as models_cache.<originator>.json.
const PARTITIONED_MODELS_CACHE_PATTERN = /^models_cache\.[^.]+\.json$/;

function isPrivateEntryName(entryName: string): boolean {
  return PRIVATE_ENTRY_NAMES.has(entryName) || PARTITIONED_MODELS_CACHE_PATTERN.test(entryName);
}

const CONFIG_OVERLAY_PRIVATE_RUNTIME_ENTRY_NAMES = new Set([
  "sessions",
  "archived_sessions",
  "session_index.jsonl",
  "sqlite",
  "shell_snapshots",
  "worktrees",
  "cache",
  "logs",
  "thread-writer-locks",
  ".sqlite-maintenance.lock",
  ".tmp",
]);

function isConfigOverlayPrivateRuntimeEntry(entryName: string): boolean {
  return (
    isPrivateEntryName(entryName) ||
    CONFIG_OVERLAY_PRIVATE_RUNTIME_ENTRY_NAMES.has(entryName) ||
    entryName.endsWith(".sqlite") ||
    entryName.endsWith(".sqlite-wal") ||
    entryName.endsWith(".sqlite-shm")
  );
}

// Finder maintains metadata separately for each directory, including shadow homes.
const SHADOW_LOCAL_ENTRY_NAMES = new Set(["log", "memories", "tmp", ".DS_Store"]);
// Shadow homes may create local runtime locks first; replace them with shared links because they guard shared state.
const REPLACEABLE_SHARED_RUNTIME_ENTRIES = new Set([
  "mcp-oauth-locks",
  "thread-writer-locks",
  ".sqlite-maintenance.lock",
]);

// Codex accepts bundled plugins only from this path under CODEX_HOME. The shared
// config names the original home, so shadow homes must override it through their .tmp link.
const BUNDLED_MARKETPLACE = "openai-bundled";
const BUNDLED_MARKETPLACES_DIR = "bundled-marketplaces";
const MCP_CREDENTIALS_ENTRY = ".credentials.json";
const MCP_OAUTH_LOCKS_ENTRY = "mcp-oauth-locks";
const SHARED_CONFIG_COPIES_MANIFEST = ".t3-shared-config-copies.json";
const LEGACY_ROLLOUT_MIGRATION_MARKER = ".t3-legacy-rollouts-migrated.json";
const PENDING_LEGACY_ROLLOUT_ROOTS_MANIFEST = ".t3-pending-legacy-rollout-roots.json";
const INTERNAL_SHADOW_METADATA_FILES = new Set([
  SHARED_CONFIG_COPIES_MANIFEST,
  LEGACY_ROLLOUT_MIGRATION_MARKER,
  PENDING_LEGACY_ROLLOUT_ROOTS_MANIFEST,
]);
const ATOMIC_TEMP_PREFIX = ".t3-atomic-";
const ATOMIC_TEMP_SUFFIX = ".tmp";
const LEGACY_ROLLOUT_SUBDIRECTORIES = ["sessions", "archived_sessions"] as const;
type LegacyRolloutSubdirectory = (typeof LEGACY_ROLLOUT_SUBDIRECTORIES)[number];
const COMPRESSED_ROLLOUT_SUFFIX = ".jsonl.zst";
const MAX_ROLLOUT_HEADER_BYTES = 16 * 1024 * 1024;
const SAFE_THREAD_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

const SharedConfigCopyEntrySchema = Schema.Union([
  Schema.Array(Schema.String),
  Schema.Struct({
    pending: Schema.Literal(true),
    hashes: Schema.optionalKey(Schema.Array(Schema.String)),
    content: Schema.optionalKey(Schema.String),
    previous: Schema.optionalKey(Schema.String),
  }),
]);
type SharedConfigCopyEntry = typeof SharedConfigCopyEntrySchema.Type;

const SharedConfigCopiesSchema = Schema.fromJsonString(
  Schema.Record(Schema.String, SharedConfigCopyEntrySchema),
);
const decodeSharedConfigCopies = Schema.decodeUnknownOption(SharedConfigCopiesSchema);
const encodeSharedConfigCopies = Schema.encodeSync(SharedConfigCopiesSchema);

const LegacyRolloutMigrationMarkerSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    sharedHomePath: Schema.String,
    modelProvider: Schema.String,
  }),
);
const decodeLegacyRolloutMigrationMarker = Schema.decodeUnknownOption(
  LegacyRolloutMigrationMarkerSchema,
);
const encodeLegacyRolloutMigrationMarker = Schema.encodeSync(LegacyRolloutMigrationMarkerSchema);

const PendingLegacyRolloutRootSchema = Schema.Struct({
  subdirectory: Schema.Literals(LEGACY_ROLLOUT_SUBDIRECTORIES),
  sourceDir: Schema.String,
});
type PendingLegacyRolloutRoot = typeof PendingLegacyRolloutRootSchema.Type;

const PendingLegacyRolloutRootsSchema = Schema.fromJsonString(
  Schema.Struct({
    version: Schema.Literal(1),
    roots: Schema.Array(PendingLegacyRolloutRootSchema),
  }),
);
const decodePendingLegacyRolloutRoots = Schema.decodeUnknownOption(PendingLegacyRolloutRootsSchema);
const encodePendingLegacyRolloutRoots = Schema.encodeSync(PendingLegacyRolloutRootsSchema);

const RolloutSessionMetaLineSchema = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal("session_meta"),
    payload: Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      session_id: Schema.optionalKey(Schema.String),
      model_provider: Schema.optionalKey(Schema.String),
      history_base: Schema.optionalKey(
        Schema.Struct({
          thread_id: Schema.optionalKey(Schema.String),
        }),
      ),
    }),
  }),
);
const decodeRolloutSessionMetaLine = Schema.decodeUnknownOption(RolloutSessionMetaLineSchema);

const sha256Hex = (content: string) =>
  NodeCrypto.createHash("sha256").update(content, "utf8").digest("hex");

function isPendingCopyEntry(entry: SharedConfigCopyEntry | undefined): entry is {
  readonly pending: true;
  readonly hashes?: ReadonlyArray<string>;
  readonly content?: string;
  readonly previous?: string;
} {
  return typeof entry === "object" && entry !== null && !Array.isArray(entry);
}

function recordedHashesForEntry(entry: SharedConfigCopyEntry | undefined): ReadonlyArray<string> {
  if (entry === undefined) return [];
  if (!isPendingCopyEntry(entry)) return entry;
  const hashes = [...(entry.hashes ?? [])];
  if (entry.content !== undefined) hashes.push(sha256Hex(entry.content));
  if (entry.previous !== undefined) hashes.push(sha256Hex(entry.previous));
  return hashes;
}

function matchesCopiedBaseline(
  entry: SharedConfigCopyEntry | undefined,
  contents: string,
): boolean {
  if (entry === undefined) return false;
  const hash = sha256Hex(contents);
  if (!isPendingCopyEntry(entry)) return entry.includes(hash);
  return (
    (entry.hashes !== undefined && entry.hashes.includes(hash)) ||
    (entry.content !== undefined && contents === entry.content) ||
    (entry.previous !== undefined && contents === entry.previous)
  );
}

const isRolloutFileName = (entryName: string) =>
  entryName.endsWith(".jsonl") || entryName.endsWith(COMPRESSED_ROLLOUT_SUFFIX);

const siblingRolloutPath = (filePath: string) =>
  filePath.endsWith(COMPRESSED_ROLLOUT_SUFFIX)
    ? filePath.slice(0, -".zst".length)
    : `${filePath}.zst`;

const stripRolloutSuffix = (entryName: string) =>
  entryName.endsWith(COMPRESSED_ROLLOUT_SUFFIX)
    ? entryName.slice(0, -COMPRESSED_ROLLOUT_SUFFIX.length)
    : entryName.endsWith(".jsonl")
      ? entryName.slice(0, -".jsonl".length)
      : entryName;

// Matches active or rewound rollouts belonging to a requested thread ID:
// `<id>.jsonl`, `rollout-...-<id>.jsonl`, or `rollout-...-<id>_<rolloutId>.jsonl(.zst)`.
const matchesRolloutThreadId = (entryName: string, threadId: string) => {
  if (!isRolloutFileName(entryName)) return false;
  const stem = stripRolloutSuffix(entryName);
  return stem === threadId || stem.endsWith(`-${threadId}`) || stem.includes(`-${threadId}_`);
};

// Matches a history_base reference by rollout ID:
// original rollouts end in `-<threadId>` (or equal `<threadId>`), rewound ones in `_<rolloutId>`.
const matchesRolloutBaseId = (entryName: string, baseId: string) => {
  if (!isRolloutFileName(entryName)) return false;
  const stem = stripRolloutSuffix(entryName);
  return stem === baseId || stem.endsWith(`-${baseId}`) || stem.endsWith(`_${baseId}`);
};

const materializationSemaphores = new Map<string, Semaphore.Semaphore>();

function materializationSemaphore(platform: NodeJS.Platform, effectiveHomePath: string) {
  const key = platform === "win32" ? effectiveHomePath.toLowerCase() : effectiveHomePath;
  let semaphore = materializationSemaphores.get(key);
  if (semaphore === undefined) {
    semaphore = Semaphore.makeUnsafe(1);
    materializationSemaphores.set(key, semaphore);
  }
  return semaphore;
}

const samePath = (platform: NodeJS.Platform, left: string, right: string) =>
  platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;

function isPathInsideOrEqual(
  path: Path.Path,
  platform: NodeJS.Platform,
  parentPath: string,
  candidatePath: string,
): boolean {
  const normalizedParent = path.resolve(parentPath);
  const normalizedCandidate = path.resolve(candidatePath);
  if (samePath(platform, normalizedParent, normalizedCandidate)) return true;
  const relative = path.relative(
    platform === "win32" ? normalizedParent.toLowerCase() : normalizedParent,
    platform === "win32" ? normalizedCandidate.toLowerCase() : normalizedCandidate,
  );
  return relative === "" || (!relative.startsWith("..") && !path.isAbsolute(relative));
}

function errorCode(error: unknown): string | undefined {
  if (typeof error !== "object" || error === null) return undefined;
  if ("code" in error && typeof error.code === "string") return error.code;
  if ("reason" in error) return errorCode(error.reason);
  if ("cause" in error) return errorCode(error.cause);
  return undefined;
}

function isAlreadyExistsError(error: unknown): boolean {
  if (
    typeof error === "object" &&
    error !== null &&
    "reason" in error &&
    typeof error.reason === "object" &&
    error.reason !== null &&
    "_tag" in error.reason &&
    error.reason._tag === "AlreadyExists"
  ) {
    return true;
  }
  return errorCode(error) === "EEXIST";
}

function isPermissionDeniedError(error: PlatformError.PlatformError): boolean {
  if (error.reason._tag === "PermissionDenied") return true;
  const code = errorCode(error.reason.cause);
  return code === "EPERM" || code === "EACCES";
}

function resolveHomePath(path: Path.Path, home: string, value: string | undefined): string {
  const expanded =
    value && value.trim().length > 0 ? expandHomePath(value, home) : path.join(home, ".codex");
  return path.resolve(expanded);
}

export const resolveCodexHomeLayout = Effect.fn("resolveCodexHomeLayout")(function* (
  config: CodexSettings,
  options?: ResolveCodexHomeLayoutOptions,
): Effect.fn.Return<CodexHomeLayout, never, Path.Path> {
  const path = yield* Path.Path;
  const home = yield* HostProcess.HomeDirectory;
  const sharedHomePath = resolveHomePath(path, home, config.homePath);
  const shadowHomePath = config.shadowHomePath.trim();
  if (shadowHomePath.length === 0) {
    return {
      mode: "direct",
      sharedHomePath,
      effectiveHomePath: config.homePath.trim().length > 0 ? sharedHomePath : undefined,
      continuationKey: `codex:home:${sharedHomePath}`,
    };
  }

  const effectiveHomePath = path.resolve(expandHomePath(shadowHomePath, home));
  const mode = options?.mode ?? "authOverlay";
  const continuationBase =
    mode === "configOverlay" ? `codex:home:${effectiveHomePath}` : `codex:home:${sharedHomePath}`;
  const continuationKey = options?.modelProvider
    ? `${continuationBase}:provider:${options.modelProvider}`
    : continuationBase;
  return {
    mode,
    sharedHomePath,
    effectiveHomePath,
    continuationKey,
    ...(options?.modelProvider ? { modelProvider: options.modelProvider } : {}),
  };
});

const quoteCliArg = (value: string) => `"${value.replace(/["\\$`]/g, "\\$&")}"`;

export function codexHomeLaunchArgs(path: Path.Path, layout: CodexHomeLayout, launchArgs: string) {
  const homePath = layout.effectiveHomePath;
  if (layout.mode === "direct" || homePath === undefined) return launchArgs;
  const source = path.join(homePath, ".tmp", BUNDLED_MARKETPLACES_DIR, BUNDLED_MARKETPLACE);
  const setting = `marketplaces.${BUNDLED_MARKETPLACE}.source=${JSON.stringify(source)}`;
  const override = `-c ${quoteCliArg(setting)}`;
  // User launch args come last so an explicit source still wins.
  return launchArgs.length > 0 ? `${override} ${launchArgs}` : override;
}

const CodexShadowHomeContext = {
  sharedHomePath: Schema.String,
  effectiveHomePath: Schema.String,
};

export class CodexShadowHomeFileSystemError extends Schema.TaggedError<CodexShadowHomeFileSystemError>()(
  "CodexShadowHomeFileSystemError",
  {
    ...CodexShadowHomeContext,
    operation: Schema.Literals([
      "readLink",
      "makeDirectory",
      "readDirectory",
      "remove",
      "symlink",
      "link",
      "stat",
      "readFile",
      "writeFile",
      "chmod",
      "rename",
      "copyFile",
    ]),
    path: Schema.String,
    targetPath: Schema.optional(Schema.String),
    entryName: Schema.optional(Schema.String),
    cause: Schema.Defect(),
  },
) {
  override get message(): string {
    const target = this.targetPath === undefined ? "" : ` to '${this.targetPath}'`;
    return `Codex shadow home filesystem operation '${this.operation}' failed for '${this.path}'${target}.`;
  }
}

export class CodexShadowHomePathConflictError extends Schema.TaggedError<CodexShadowHomePathConflictError>()(
  "CodexShadowHomePathConflictError",
  CodexShadowHomeContext,
) {
  override get message(): string {
    return `Codex shadow home path '${this.effectiveHomePath}' must be different from the shared home path '${this.sharedHomePath}'.`;
  }
}

export class CodexShadowHomeEntryConflictError extends Schema.TaggedError<CodexShadowHomeEntryConflictError>()(
  "CodexShadowHomeEntryConflictError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    linkPath: Schema.String,
    targetPath: Schema.String,
  },
) {
  override get message(): string {
    return `Cannot create Codex shadow home entry '${this.entryName}' because '${this.linkPath}' already exists and is not a symlink.`;
  }
}

export class CodexShadowHomePrivateEntrySymlinkError extends Schema.TaggedError<CodexShadowHomePrivateEntrySymlinkError>()(
  "CodexShadowHomePrivateEntrySymlinkError",
  {
    ...CodexShadowHomeContext,
    entryName: Schema.String,
    path: Schema.String,
  },
) {
  override get message(): string {
    return `Codex shadow home private entry '${this.entryName}' at '${this.path}' must be a real file, not a symlink.`;
  }
}

export const CodexShadowHomeError = Schema.Union([
  CodexShadowHomeFileSystemError,
  CodexShadowHomePathConflictError,
  CodexShadowHomeEntryConflictError,
  CodexShadowHomePrivateEntrySymlinkError,
]);
export type CodexShadowHomeError = typeof CodexShadowHomeError.Type;

type LinkState =
  | {
      readonly _tag: "Missing";
    }
  | {
      readonly _tag: "NotSymlink";
    }
  | {
      readonly _tag: "Symlink";
      readonly target: string;
    };

function isNotSymlinkError(error: PlatformError.PlatformError): boolean {
  const cause = error.reason.cause;
  return (
    error.reason._tag === "Unknown" &&
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    cause.code === "EINVAL"
  );
}

const readLinkState = Effect.fn("CodexHomeLayout.readLinkState")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly linkPath: string;
}): Effect.fn.Return<LinkState, CodexShadowHomeError> {
  return yield* input.fileSystem.readLink(input.linkPath).pipe(
    Effect.map((target): LinkState => ({ _tag: "Symlink", target })),
    Effect.catchTags({
      PlatformError: (cause) => {
        if (cause.reason._tag === "NotFound") {
          return Effect.succeed<LinkState>({ _tag: "Missing" });
        }
        if (isNotSymlinkError(cause)) {
          return Effect.succeed<LinkState>({ _tag: "NotSymlink" });
        }
        return new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "readLink",
          path: input.linkPath,
          entryName: input.entryName,
          cause,
        });
      },
    }),
  );
});

const removePrivateSymlink = Effect.fn("CodexHomeLayout.removePrivateSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const privatePath = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath: privatePath,
  });
  if (state._tag === "Symlink") {
    yield* input.fileSystem.remove(privatePath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: privatePath,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
  }
});

function restrictFileMode(modes: ReadonlyArray<number | undefined>, fallback: number): number {
  let result: number | undefined;
  for (const mode of modes) {
    if (mode === undefined) continue;
    const perm = mode & 0o777;
    result = result === undefined ? perm : result & perm;
  }
  return result ?? fallback;
}

const readFileMode = (
  fileSystem: FileSystem.FileSystem,
  filePath: string,
): Effect.Effect<number | undefined> =>
  fileSystem.stat(filePath).pipe(
    Effect.map((info) => info.mode & 0o777),
    Effect.orElseSucceed(() => undefined),
  );

const writeFileAtomic = Effect.fn("CodexHomeLayout.writeFileAtomic")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly destinationPath: string;
  readonly content: string;
  readonly mode?: number;
  readonly entryName?: string;
  readonly targetPath?: string;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const tempPath = path.join(
    path.dirname(input.destinationPath),
    `${ATOMIC_TEMP_PREFIX}${path.basename(input.destinationPath)}-${NodeCrypto.randomUUID()}${ATOMIC_TEMP_SUFFIX}`,
  );
  const targetMode = (input.mode ?? 0o600) & 0o777;

  const fsError = (operation: CodexShadowHomeFileSystemError["operation"], cause: unknown) =>
    new CodexShadowHomeFileSystemError({
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      operation,
      path: input.destinationPath,
      ...(input.targetPath !== undefined ? { targetPath: input.targetPath } : {}),
      ...(input.entryName !== undefined ? { entryName: input.entryName } : {}),
      cause,
    });

  const cleanupTemp = input.fileSystem.remove(tempPath).pipe(Effect.ignore);

  yield* input.fileSystem.writeFileString(tempPath, input.content, { mode: 0o600 }).pipe(
    Effect.tapError(() => cleanupTemp),
    Effect.catchTags({
      PlatformError: (cause) => Effect.fail(fsError("writeFile", cause)),
    }),
  );

  yield* input.fileSystem.chmod(tempPath, targetMode).pipe(
    Effect.tapError(() => cleanupTemp),
    Effect.catchTags({
      PlatformError: (cause) => Effect.fail(fsError("chmod", cause)),
    }),
  );

  yield* input.fileSystem.rename(tempPath, input.destinationPath).pipe(
    Effect.tapError(() => cleanupTemp),
    Effect.catchTags({
      PlatformError: (cause) => Effect.fail(fsError("rename", cause)),
    }),
  );
});

const writeFileExclusive = Effect.fn("CodexHomeLayout.writeFileExclusive")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly destinationPath: string;
  readonly content: string;
  readonly mode: number;
  readonly entryName?: string;
  readonly targetPath?: string;
}): Effect.fn.Return<"created" | "exists", CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const tempPath = path.join(
    path.dirname(input.destinationPath),
    `${ATOMIC_TEMP_PREFIX}${path.basename(input.destinationPath)}-${NodeCrypto.randomUUID()}${ATOMIC_TEMP_SUFFIX}`,
  );
  const targetMode = input.mode & 0o777;

  const fsError = (operation: CodexShadowHomeFileSystemError["operation"], cause: unknown) =>
    new CodexShadowHomeFileSystemError({
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      operation,
      path: input.destinationPath,
      ...(input.targetPath !== undefined ? { targetPath: input.targetPath } : {}),
      ...(input.entryName !== undefined ? { entryName: input.entryName } : {}),
      cause,
    });

  const cleanupTemp = input.fileSystem.remove(tempPath).pipe(Effect.ignore);

  const writeExclusiveFallback: Effect.Effect<"created" | "exists", CodexShadowHomeError> =
    Effect.scoped(
      Effect.gen(function* () {
        const file = yield* input.fileSystem.open(input.destinationPath, {
          flag: "wx",
          mode: 0o600,
        });
        yield* file.writeAll(new TextEncoder().encode(input.content)).pipe(
          Effect.andThen(file.sync),
          Effect.tapError(() => input.fileSystem.remove(input.destinationPath).pipe(Effect.ignore)),
        );
      }),
    ).pipe(
      Effect.andThen(input.fileSystem.chmod(input.destinationPath, targetMode)),
      Effect.as("created" as const),
      Effect.catchTags({
        PlatformError: (fallbackCause) =>
          isAlreadyExistsError(fallbackCause)
            ? Effect.succeed("exists" as const)
            : Effect.fail(fsError("writeFile", fallbackCause)),
      }),
    );

  return yield* Effect.gen(function* () {
    yield* input.fileSystem.writeFileString(tempPath, input.content, { mode: 0o600 }).pipe(
      Effect.catchTags({
        PlatformError: (cause) => Effect.fail(fsError("writeFile", cause)),
      }),
    );

    yield* input.fileSystem.chmod(tempPath, targetMode).pipe(
      Effect.catchTags({
        PlatformError: (cause) => Effect.fail(fsError("chmod", cause)),
      }),
    );

    return yield* input.fileSystem.link(tempPath, input.destinationPath).pipe(
      Effect.as("created" as const),
      Effect.catchTags({
        PlatformError: (cause) => {
          if (isAlreadyExistsError(cause)) {
            return Effect.succeed("exists" as const);
          }
          const code = errorCode(cause);
          if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP" || code === "ENOSYS") {
            return writeExclusiveFallback;
          }
          return Effect.fail(fsError("link", cause));
        },
      }),
    );
  }).pipe(Effect.ensuring(cleanupTemp));
});

const persistSharedConfigCopies = Effect.fn("CodexHomeLayout.persistSharedConfigCopies")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
    readonly manifestPath: string;
    readonly copiedFiles: ReadonlyMap<string, SharedConfigCopyEntry>;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    if (input.copiedFiles.size === 0) {
      yield* input.fileSystem.remove(input.manifestPath).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            cause.reason._tag === "NotFound"
              ? Effect.void
              : new CodexShadowHomeFileSystemError({
                  sharedHomePath: input.sharedHomePath,
                  effectiveHomePath: input.effectiveHomePath,
                  operation: "remove",
                  path: input.manifestPath,
                  cause,
                }),
        }),
      );
      return;
    }
    const encoded = encodeSharedConfigCopies(Object.fromEntries(input.copiedFiles));
    yield* writeFileAtomic({
      fileSystem: input.fileSystem,
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      destinationPath: input.manifestPath,
      content: encoded,
      mode: 0o600,
    });
  },
);

const pendingLegacyRootKey = (
  platform: NodeJS.Platform,
  subdirectory: LegacyRolloutSubdirectory,
  sourceDir: string,
) => `${subdirectory}\0${platform === "win32" ? sourceDir.toLowerCase() : sourceDir}`;

const loadPendingLegacyRolloutRoots = Effect.fn("CodexHomeLayout.loadPendingLegacyRolloutRoots")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
    readonly manifestPath: string;
  }): Effect.fn.Return<ReadonlyArray<PendingLegacyRolloutRoot>, CodexShadowHomeError> {
    const raw = yield* input.fileSystem.readFileString(input.manifestPath).pipe(
      Effect.asSome,
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<string>())
            : Effect.fail(
                new CodexShadowHomeFileSystemError({
                  sharedHomePath: input.sharedHomePath,
                  effectiveHomePath: input.effectiveHomePath,
                  operation: "readFile",
                  path: input.manifestPath,
                  cause,
                }),
              ),
      }),
    );
    if (Option.isNone(raw)) return [];
    const decoded = decodePendingLegacyRolloutRoots(raw.value);
    if (Option.isSome(decoded)) {
      return decoded.value.roots;
    }
    yield* Effect.logWarning(
      "Codex shadow home pending legacy rollout roots manifest is damaged; ignoring corrupted entries.",
      { path: input.manifestPath },
    );
    return [];
  },
);

const persistPendingLegacyRolloutRoots = Effect.fn(
  "CodexHomeLayout.persistPendingLegacyRolloutRoots",
)(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly manifestPath: string;
  readonly roots: ReadonlyArray<PendingLegacyRolloutRoot>;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  if (input.roots.length === 0) {
    yield* input.fileSystem.remove(input.manifestPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.void
            : new CodexShadowHomeFileSystemError({
                sharedHomePath: input.sharedHomePath,
                effectiveHomePath: input.effectiveHomePath,
                operation: "remove",
                path: input.manifestPath,
                cause,
              }),
      }),
    );
    return;
  }
  yield* writeFileAtomic({
    fileSystem: input.fileSystem,
    sharedHomePath: input.sharedHomePath,
    effectiveHomePath: input.effectiveHomePath,
    destinationPath: input.manifestPath,
    content: encodePendingLegacyRolloutRoots({
      version: 1,
      roots: [...input.roots],
    }),
    mode: 0o600,
  });
});

const loadSharedConfigCopies = Effect.fn("CodexHomeLayout.loadSharedConfigCopies")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
    readonly manifestPath: string;
    readonly entries: ReadonlySet<string>;
  }): Effect.fn.Return<Map<string, SharedConfigCopyEntry>, CodexShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    const raw = yield* input.fileSystem.readFileString(input.manifestPath).pipe(
      Effect.asSome,
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<string>())
            : Effect.fail(
                new CodexShadowHomeFileSystemError({
                  sharedHomePath: input.sharedHomePath,
                  effectiveHomePath: input.effectiveHomePath,
                  operation: "readFile",
                  path: input.manifestPath,
                  cause,
                }),
              ),
      }),
    );
    if (Option.isNone(raw)) return new Map();

    const decoded = decodeSharedConfigCopies(raw.value);
    if (Option.isSome(decoded)) {
      const entriesMap = new Map(Object.entries(decoded.value));
      // File-backed MCP OAuth credentials are managed independently on symlink fallback, never via
      // the static editable-config copy manifest.
      if (entriesMap.delete(MCP_CREDENTIALS_ENTRY)) {
        yield* persistSharedConfigCopies({
          fileSystem: input.fileSystem,
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          manifestPath: input.manifestPath,
          copiedFiles: entriesMap,
        });
      }
      return entriesMap;
    }

    // Recover a damaged manifest without overwriting independent local edits: regular shadow files
    // matching their shared counterpart resume syncing, while differing files stay preserved ([]).
    yield* Effect.logWarning(
      "Codex shadow home config copy manifest is damaged; recovering tracked entries without overwriting local edits.",
      { path: input.manifestPath },
    );
    const recovered = new Map<string, SharedConfigCopyEntry>();
    for (const entryName of input.entries) {
      if (isPrivateEntryName(entryName) || entryName === MCP_CREDENTIALS_ENTRY) continue;
      const linkPath = path.join(input.effectiveHomePath, entryName);
      const linkState = yield* readLinkState({
        fileSystem: input.fileSystem,
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName,
        linkPath,
      });
      if (linkState._tag !== "NotSymlink") continue;
      const targetPath = path.join(input.sharedHomePath, entryName);
      const [linkStat, targetStat] = yield* Effect.all([
        input.fileSystem.stat(linkPath).pipe(Effect.option),
        input.fileSystem.stat(targetPath).pipe(Effect.option),
      ]);
      if (
        Option.isNone(linkStat) ||
        linkStat.value.type !== "File" ||
        Option.isNone(targetStat) ||
        targetStat.value.type !== "File"
      ) {
        continue;
      }
      const [linkContent, targetContent] = yield* Effect.all([
        input.fileSystem.readFileString(linkPath).pipe(Effect.option),
        input.fileSystem.readFileString(targetPath).pipe(Effect.option),
      ]);
      if (Option.isNone(linkContent) || Option.isNone(targetContent)) continue;
      const linkHash = sha256Hex(linkContent.value);
      const targetHash = sha256Hex(targetContent.value);
      recovered.set(entryName, linkHash === targetHash ? [targetHash] : []);
    }
    yield* persistSharedConfigCopies({
      fileSystem: input.fileSystem,
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      manifestPath: input.manifestPath,
      copiedFiles: recovered,
    });
    return recovered;
  },
);

const ensureSymlink = Effect.fn("CodexHomeLayout.ensureSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly mode: "authOverlay" | "configOverlay";
  readonly copiedFiles?: Map<string, SharedConfigCopyEntry>;
  readonly manifestPath?: string;
}): Effect.fn.Return<boolean, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const target = path.join(input.sharedHomePath, input.entryName);
  const link = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath: link,
  });

  const fsError = (
    operation: CodexShadowHomeFileSystemError["operation"],
    errorPath: string,
    cause: unknown,
    targetPath?: string,
  ) =>
    new CodexShadowHomeFileSystemError({
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      operation,
      path: errorPath,
      ...(targetPath !== undefined ? { targetPath } : {}),
      entryName: input.entryName,
      cause,
    });

  const verifyConcurrentLinkOrFail = (originalError: CodexShadowHomeError) =>
    readLinkState({ ...input, linkPath: link }).pipe(
      Effect.flatMap((concurrentState) => {
        if (concurrentState._tag === "Symlink") {
          const resolvedConcurrent = path.resolve(path.dirname(link), concurrentState.target);
          if (samePath(platform, resolvedConcurrent, path.resolve(target))) {
            return Effect.succeed(false);
          }
        }
        return Effect.fail(originalError);
      }),
    );

  const persistManifest = () =>
    input.copiedFiles === undefined || input.manifestPath === undefined
      ? Effect.void
      : persistSharedConfigCopies({
          fileSystem: input.fileSystem,
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          manifestPath: input.manifestPath,
          copiedFiles: input.copiedFiles,
        });

  const syncCopiedFile = Effect.gen(function* () {
    const source = yield* input.fileSystem
      .readFileString(target)
      .pipe(Effect.mapError((cause) => fsError("readFile", target, cause)));
    const [sourceMode, existingMode] = yield* Effect.all([
      readFileMode(input.fileSystem, target),
      readFileMode(input.fileSystem, link),
    ]);
    const copyMode = restrictFileMode([sourceMode, existingMode, 0o700], 0o600);
    const sourceHash = sha256Hex(source);
    const copiedFiles = input.copiedFiles;
    const previous = copiedFiles?.get(input.entryName);

    if (previous !== undefined) {
      const current = yield* input.fileSystem.readFileString(link).pipe(
        Effect.asSome,
        Effect.catchTags({
          PlatformError: (cause) =>
            cause.reason._tag === "NotFound"
              ? Effect.succeed(Option.none<string>())
              : Effect.fail(fsError("readFile", link, cause)),
        }),
      );
      if (Option.isSome(current)) {
        // Preserve independent local edits and interrupted pending entries whose contents cannot
        // be proved to match a completed copy.
        if (!matchesCopiedBaseline(previous, current.value)) return;
        const currentHash = sha256Hex(current.value);
        if (currentHash === sourceHash) {
          if (existingMode !== undefined && copyMode !== existingMode) {
            yield* input.fileSystem.chmod(link, copyMode).pipe(
              Effect.catchTags({
                PlatformError: (cause) => Effect.fail(fsError("chmod", link, cause)),
              }),
            );
          }
          if (
            copiedFiles !== undefined &&
            (isPendingCopyEntry(previous) || previous.length !== 1 || previous[0] !== sourceHash)
          ) {
            copiedFiles.set(input.entryName, [sourceHash]);
            yield* persistManifest();
          }
          return;
        }
      }
    }

    if (copiedFiles !== undefined) {
      const stagedHashes = Array.from(new Set([...recordedHashesForEntry(previous), sourceHash]));
      // Record the pending copy hashes before writing so an interrupted copy never looks untracked
      // and never misclassifies an independent local edit as an unmodified copy.
      copiedFiles.set(input.entryName, { pending: true, hashes: stagedHashes });
      yield* persistManifest().pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            if (previous === undefined) copiedFiles.delete(input.entryName);
            else copiedFiles.set(input.entryName, previous);
          }),
        ),
      );
    }

    yield* writeFileAtomic({
      fileSystem: input.fileSystem,
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      destinationPath: link,
      content: source,
      mode: copyMode,
      entryName: input.entryName,
      targetPath: target,
    });

    if (copiedFiles !== undefined) {
      copiedFiles.set(input.entryName, [sourceHash]);
      yield* persistManifest();
    }
  });

  const createLink: Effect.Effect<boolean, CodexShadowHomeError, Path.Path> = input.fileSystem
    .symlink(target, link)
    .pipe(
      Effect.as(false),
      Effect.catchTags({
        PlatformError: (cause) => {
          if (isAlreadyExistsError(cause)) {
            return verifyConcurrentLinkOrFail(fsError("symlink", link, cause, target));
          }
          if (input.mode === "configOverlay" && isPermissionDeniedError(cause)) {
            return input.fileSystem.stat(target).pipe(
              Effect.mapError((statCause) => fsError("stat", target, statCause)),
              Effect.flatMap((info) =>
                info.type === "Directory"
                  ? Effect.tryPromise({
                      try: () => NodeFSP.symlink(target, link, "junction"),
                      catch: (junctionCause) => ({ junctionCause }),
                    }).pipe(
                      Effect.as(false),
                      Effect.catch(({ junctionCause }) =>
                        isAlreadyExistsError(junctionCause)
                          ? verifyConcurrentLinkOrFail(
                              fsError("symlink", link, junctionCause, target),
                            )
                          : Effect.fail(fsError("symlink", link, junctionCause, target)),
                      ),
                    )
                  : syncCopiedFile.pipe(Effect.as(true)),
              ),
            );
          }
          return Effect.fail(fsError("symlink", link, cause, target));
        },
      }),
    );

  if (state._tag === "NotSymlink") {
    if (input.mode === "configOverlay" && input.copiedFiles?.has(input.entryName)) {
      yield* syncCopiedFile;
      return false;
    }
    if (!REPLACEABLE_SHARED_RUNTIME_ENTRIES.has(input.entryName)) {
      return yield* new CodexShadowHomeEntryConflictError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName: input.entryName,
        linkPath: link,
        targetPath: target,
      });
    }

    if (input.entryName === "thread-writer-locks") {
      const lockNames = yield* input.fileSystem.readDirectory(link).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new CodexShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "readDirectory",
              path: link,
              entryName: input.entryName,
              cause,
            }),
        }),
      );
      // Codex deletes a thread lock on release, so one that is left may still guard a live
      // writer. Keep the local directory until a later setup finds none.
      if (lockNames.some((name) => name.endsWith(".lock") && name !== ".coordination.lock")) {
        yield* Effect.logWarning(
          "Codex shadow home still has thread writer locks; it will share them on a later setup.",
          { path: link },
        );
        return false;
      }
    }

    yield* input.fileSystem.remove(link, { recursive: true }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: link,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
    return yield* createLink;
  }

  if (state._tag === "Missing") {
    return yield* createLink;
  }

  const resolvedExisting = path.resolve(path.dirname(link), state.target);
  if (!samePath(platform, resolvedExisting, path.resolve(target))) {
    yield* input.fileSystem.remove(link).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
            sharedHomePath: input.sharedHomePath,
            effectiveHomePath: input.effectiveHomePath,
            operation: "remove",
            path: link,
            entryName: input.entryName,
            cause,
          }),
      }),
    );
    return yield* createLink;
  }
  return false;
});

const ensureConfigOverlayMcpCredentials = Effect.fn(
  "CodexHomeLayout.ensureConfigOverlayMcpCredentials",
)(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly sharedHasCredentials: boolean;
}): Effect.fn.Return<
  {
    readonly independent: boolean;
    readonly sharedBySymlink: boolean;
    readonly fileSymlinkDenied: boolean;
  },
  CodexShadowHomeError,
  Path.Path
> {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const entryName = MCP_CREDENTIALS_ENTRY;
  const target = path.join(input.sharedHomePath, entryName);
  const link = path.join(input.effectiveHomePath, entryName);
  const state = yield* readLinkState({
    ...input,
    entryName,
    linkPath: link,
  });

  if (!input.sharedHasCredentials) {
    return {
      independent: state._tag === "NotSymlink",
      sharedBySymlink: false,
      fileSymlinkDenied: false,
    };
  }

  // Already a real per-home runtime credential store: never clobber refreshes or re-auths.
  if (state._tag === "NotSymlink") {
    return {
      independent: true,
      sharedBySymlink: false,
      fileSymlinkDenied: false,
    };
  }

  const fsError = (
    operation: CodexShadowHomeFileSystemError["operation"],
    errorPath: string,
    cause: unknown,
    targetPath?: string,
  ) =>
    new CodexShadowHomeFileSystemError({
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      operation,
      path: errorPath,
      ...(targetPath !== undefined ? { targetPath } : {}),
      entryName,
      cause,
    });

  if (state._tag === "Symlink") {
    const resolvedExisting = path.resolve(path.dirname(link), state.target);
    if (samePath(platform, resolvedExisting, path.resolve(target))) {
      return {
        independent: false,
        sharedBySymlink: true,
        fileSymlinkDenied: false,
      };
    }
    yield* input.fileSystem.remove(link).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.void
            : Effect.fail(fsError("remove", link, cause)),
      }),
    );
  }

  const seedOnce = Effect.gen(function* () {
    const source = yield* input.fileSystem.readFileString(target).pipe(
      Effect.asSome,
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.succeed(Option.none<string>())
            : Effect.fail(fsError("readFile", target, cause)),
      }),
    );
    if (Option.isNone(source)) {
      return { independent: true, sharedBySymlink: false, fileSymlinkDenied: true };
    }
    const sourceMode = yield* readFileMode(input.fileSystem, target);
    const seedMode = restrictFileMode([sourceMode, 0o600], 0o600);
    yield* writeFileExclusive({
      fileSystem: input.fileSystem,
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      destinationPath: link,
      content: source.value,
      mode: seedMode,
      entryName,
      targetPath: target,
    });
    return { independent: true, sharedBySymlink: false, fileSymlinkDenied: true };
  });

  return yield* input.fileSystem.symlink(target, link).pipe(
    Effect.as({ independent: false, sharedBySymlink: true, fileSymlinkDenied: false }),
    Effect.catchTags({
      PlatformError: (cause) => {
        if (isAlreadyExistsError(cause)) {
          return readLinkState({ ...input, entryName, linkPath: link }).pipe(
            Effect.flatMap((concurrentState) => {
              if (concurrentState._tag === "Symlink") {
                const resolvedConcurrent = path.resolve(path.dirname(link), concurrentState.target);
                if (samePath(platform, resolvedConcurrent, path.resolve(target))) {
                  return Effect.succeed({
                    independent: false,
                    sharedBySymlink: true,
                    fileSymlinkDenied: false,
                  });
                }
              }
              if (concurrentState._tag === "NotSymlink") {
                return Effect.succeed({
                  independent: true,
                  sharedBySymlink: false,
                  fileSymlinkDenied: false,
                });
              }
              return Effect.fail(fsError("symlink", link, cause, target));
            }),
          );
        }
        if (isPermissionDeniedError(cause)) {
          return seedOnce;
        }
        return Effect.fail(fsError("symlink", link, cause, target));
      },
    }),
  );
});

const ensureConfigOverlayMcpOauthLocks = Effect.fn(
  "CodexHomeLayout.ensureConfigOverlayMcpOauthLocks",
)(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly keepPrivate: boolean;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const entryName = MCP_OAUTH_LOCKS_ENTRY;
  const target = path.join(input.sharedHomePath, entryName);
  const link = path.join(input.effectiveHomePath, entryName);

  if (input.keepPrivate) {
    yield* removeStaleSharedSymlink({
      fileSystem: input.fileSystem,
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      entryName,
      removePrivate: true,
    });
    return;
  }

  const fsError = (
    operation: CodexShadowHomeFileSystemError["operation"],
    errorPath: string,
    cause: unknown,
    targetPath?: string,
  ) =>
    new CodexShadowHomeFileSystemError({
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      operation,
      path: errorPath,
      ...(targetPath !== undefined ? { targetPath } : {}),
      entryName,
      cause,
    });

  const createSymlinkOrKeepPrivate = input.fileSystem.symlink(target, link).pipe(
    Effect.catchTags({
      PlatformError: (cause) => {
        if (isAlreadyExistsError(cause)) {
          return readLinkState({ ...input, entryName, linkPath: link }).pipe(
            Effect.flatMap((concurrentState) => {
              if (concurrentState._tag === "Symlink") {
                const resolvedConcurrent = path.resolve(path.dirname(link), concurrentState.target);
                if (samePath(platform, resolvedConcurrent, path.resolve(target))) {
                  return Effect.void;
                }
              }
              return Effect.fail(fsError("symlink", link, cause, target));
            }),
          );
        }
        // Never fall back to a directory junction for mcp-oauth-locks: if symlinks are denied,
        // file-backed .credentials.json cannot be symlinked either, so locks must stay private.
        if (isPermissionDeniedError(cause)) {
          return Effect.void;
        }
        return Effect.fail(fsError("symlink", link, cause, target));
      },
    }),
  );

  const state = yield* readLinkState({
    ...input,
    entryName,
    linkPath: link,
  });

  if (state._tag === "Missing") {
    return yield* createSymlinkOrKeepPrivate;
  }

  if (state._tag === "Symlink") {
    const resolvedExisting = path.resolve(path.dirname(link), state.target);
    if (!samePath(platform, resolvedExisting, path.resolve(target))) {
      yield* input.fileSystem.remove(link).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            cause.reason._tag === "NotFound"
              ? Effect.void
              : Effect.fail(fsError("remove", link, cause)),
        }),
      );
      yield* createSymlinkOrKeepPrivate;
    }
    return;
  }

  // Probe symlink support before removing a local mcp-oauth-locks directory so a denied-symlink
  // host never deletes private lock state.
  const probePath = path.join(
    input.effectiveHomePath,
    `${ATOMIC_TEMP_PREFIX}symlink-probe-${NodeCrypto.randomUUID()}${ATOMIC_TEMP_SUFFIX}`,
  );
  const canSymlink = yield* input.fileSystem.symlink(target, probePath).pipe(
    Effect.as(true),
    Effect.ensuring(input.fileSystem.remove(probePath).pipe(Effect.ignore)),
    Effect.catchTags({
      PlatformError: (cause) =>
        isPermissionDeniedError(cause)
          ? Effect.succeed(false)
          : Effect.fail(fsError("symlink", probePath, cause, target)),
    }),
  );
  if (!canSymlink) return;

  yield* input.fileSystem.remove(link, { recursive: true }).pipe(
    Effect.catchTags({
      PlatformError: (cause) => Effect.fail(fsError("remove", link, cause)),
    }),
  );
  yield* createSymlinkOrKeepPrivate;
});

const ensureShadowAuthIsPrivate = Effect.fn("CodexHomeLayout.ensureShadowAuthIsPrivate")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    const entryName = "auth.json";
    const authPath = path.join(input.effectiveHomePath, entryName);
    const state = yield* readLinkState({
      ...input,
      entryName,
      linkPath: authPath,
    });
    if (state._tag === "Symlink") {
      return yield* new CodexShadowHomePrivateEntrySymlinkError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        entryName,
        path: authPath,
      });
    }
  },
);

const removeStaleSharedSymlink = Effect.fn("CodexHomeLayout.removeStaleSharedSymlink")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
    readonly entryName: string;
    readonly removePrivate: boolean;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const linkPath = path.join(input.effectiveHomePath, input.entryName);
    const state = yield* readLinkState({ ...input, linkPath });
    if (state._tag !== "Symlink") return;
    const resolvedTarget = path.resolve(path.dirname(linkPath), state.target);
    const pointsIntoSharedHome = isPathInsideOrEqual(
      path,
      platform,
      input.sharedHomePath,
      resolvedTarget,
    );
    if (!input.removePrivate && !pointsIntoSharedHome) return;
    yield* input.fileSystem.remove(linkPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          cause.reason._tag === "NotFound"
            ? Effect.void
            : new CodexShadowHomeFileSystemError({
                sharedHomePath: input.sharedHomePath,
                effectiveHomePath: input.effectiveHomePath,
                operation: "remove",
                path: linkPath,
                entryName: input.entryName,
                cause,
              }),
      }),
    );
  },
);

type ReadFirstLineResult =
  | { readonly _tag: "Line"; readonly line: string }
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Error"; readonly cause: unknown };

const readCompleteFirstLine = (filePath: string): Effect.Effect<ReadFirstLineResult> =>
  Effect.promise(
    () =>
      new Promise<ReadFirstLineResult>((resolve) => {
        const compressed = filePath.endsWith(COMPRESSED_ROLLOUT_SUFFIX);
        const fileStream = NodeFS.createReadStream(filePath);
        const inputStream = compressed
          ? fileStream.pipe(NodeZlib.createZstdDecompress())
          : fileStream;
        const decoder = new NodeStringDecoder.StringDecoder("utf8");
        let settled = false;
        let totalBytes = 0;
        let lineBuffer = "";

        const finish = (result: ReadFirstLineResult) => {
          if (settled) return;
          settled = true;
          fileStream.destroy();
          if (inputStream !== fileStream) inputStream.destroy();
          resolve(result);
        };

        const onError = (cause: unknown) => {
          if (errorCode(cause) === "ENOENT") {
            finish({ _tag: "Missing" });
          } else {
            finish({ _tag: "Error", cause });
          }
        };

        fileStream.on("error", onError);
        if (inputStream !== fileStream) inputStream.on("error", onError);

        inputStream.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          const newlineOffset = buf.indexOf(0x0a);
          if (newlineOffset !== -1) {
            totalBytes += newlineOffset;
            if (totalBytes > MAX_ROLLOUT_HEADER_BYTES) {
              finish({
                _tag: "Error",
                cause: new Error(`Rollout header exceeds ${MAX_ROLLOUT_HEADER_BYTES} bytes.`),
              });
              return;
            }
            lineBuffer += decoder.write(buf.subarray(0, newlineOffset)) + decoder.end();
            finish({ _tag: "Line", line: lineBuffer.trim() });
            return;
          }
          totalBytes += buf.byteLength;
          if (totalBytes > MAX_ROLLOUT_HEADER_BYTES) {
            finish({
              _tag: "Error",
              cause: new Error(`Rollout header exceeds ${MAX_ROLLOUT_HEADER_BYTES} bytes.`),
            });
            return;
          }
          lineBuffer += decoder.write(buf);
        });

        inputStream.on("end", () => {
          lineBuffer += decoder.end();
          finish({ _tag: "Line", line: lineBuffer.trim() });
        });
      }),
  );

type CodexRolloutSessionMetaResult =
  | {
      readonly _tag: "Meta";
      readonly id: string | undefined;
      readonly modelProvider: string | undefined;
      readonly historyBaseThreadId: string | undefined;
    }
  | { readonly _tag: "None" }
  | { readonly _tag: "ReadError"; readonly cause: unknown };

const readCodexRolloutSessionMeta = Effect.fn("CodexHomeLayout.readCodexRolloutSessionMeta")(
  function* (filePath: string): Effect.fn.Return<CodexRolloutSessionMetaResult> {
    const firstLine = yield* readCompleteFirstLine(filePath);
    if (firstLine._tag === "Missing") return { _tag: "None" };
    if (firstLine._tag === "Error") return { _tag: "ReadError", cause: firstLine.cause };
    if (firstLine.line.length === 0) return { _tag: "None" };
    const meta = decodeRolloutSessionMetaLine(firstLine.line);
    if (Option.isNone(meta)) return { _tag: "None" };
    const payload = meta.value.payload;
    return {
      _tag: "Meta",
      id: payload.id ?? payload.session_id,
      modelProvider: payload.model_provider,
      historyBaseThreadId: payload.history_base?.thread_id,
    };
  },
);

const publishMigratedRolloutExclusive = Effect.fn(
  "CodexHomeLayout.publishMigratedRolloutExclusive",
)(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly sourcePath: string;
  readonly destPath: string;
  readonly entryName: string;
}): Effect.fn.Return<"published" | "exists" | "missing", CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  yield* input.fileSystem.makeDirectory(path.dirname(input.destPath), { recursive: true }).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "makeDirectory",
          path: path.dirname(input.destPath),
          cause,
        }),
    }),
  );
  const tempPath = `${input.destPath}.${NodeCrypto.randomUUID()}.t3-migrate.tmp`;
  return yield* Effect.tryPromise({
    try: async () => {
      try {
        const sourceStat = await NodeFSP.stat(input.sourcePath);
        await NodeFSP.copyFile(input.sourcePath, tempPath);
        const tempStat = await NodeFSP.stat(tempPath);
        await NodeFSP.utimes(tempPath, sourceStat.atime, sourceStat.mtime).catch(() => undefined);
        try {
          // Hard link publishes atomically with preserved timestamps and fails with EEXIST without
          // touching or overwriting an existing destination file.
          await NodeFSP.link(tempPath, input.destPath);
        } catch (linkError) {
          const code = errorCode(linkError);
          if (code === "EEXIST") return "exists" as const;
          if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP" || code === "ENOSYS") {
            await NodeFSP.copyFile(tempPath, input.destPath, NodeFS.constants.COPYFILE_EXCL);
            const destStat = await NodeFSP.stat(input.destPath).catch(() => undefined);
            if (destStat !== undefined && destStat.size === tempStat.size) {
              await NodeFSP.utimes(input.destPath, sourceStat.atime, sourceStat.mtime).catch(
                () => undefined,
              );
            }
          } else {
            throw linkError;
          }
        }
        return "published" as const;
      } catch (error) {
        const code = errorCode(error);
        if (code === "EEXIST") return "exists" as const;
        if (code === "ENOENT") return "missing" as const;
        throw error;
      } finally {
        await NodeFSP.unlink(tempPath).catch(() => undefined);
      }
    },
    catch: (cause) =>
      new CodexShadowHomeFileSystemError({
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        operation: "copyFile",
        path: input.destPath,
        targetPath: input.sourcePath,
        entryName: input.entryName,
        cause,
      }),
  });
});

interface DiscoveredLegacyRollout {
  readonly sourcePath: string;
  readonly destPath: string;
  readonly entryName: string;
}

interface LegacyRolloutSourceRoot {
  readonly sourceDir: string;
  readonly destDir: string;
}

const collectLegacyRolloutFiles = Effect.fn("CodexHomeLayout.collectLegacyRolloutFiles")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
    readonly roots: ReadonlyArray<LegacyRolloutSourceRoot>;
  }): Effect.fn.Return<
    { readonly files: ReadonlyArray<DiscoveredLegacyRollout>; readonly incomplete: boolean },
    never,
    Path.Path
  > {
    const path = yield* Path.Path;
    const pendingDirs: Array<LegacyRolloutSourceRoot> = [...input.roots];
    const files: Array<DiscoveredLegacyRollout> = [];
    let incomplete = false;

    while (pendingDirs.length > 0) {
      const current = pendingDirs.pop()!;
      const dirEntries = yield* input.fileSystem.readDirectory(current.sourceDir).pipe(
        Effect.catchTags({
          PlatformError: (cause) => {
            if (cause.reason._tag === "NotFound") {
              return Effect.succeed<ReadonlyArray<string>>([]);
            }
            incomplete = true;
            return Effect.logWarning(
              "Could not read legacy Codex sessions directory during migration; will retry.",
              { path: current.sourceDir, cause },
            ).pipe(Effect.as<ReadonlyArray<string>>([]));
          },
        }),
      );
      for (const entryName of dirEntries) {
        const sourceEntry = path.join(current.sourceDir, entryName);
        const destEntry = path.join(current.destDir, entryName);
        const linkStateResult = yield* readLinkState({
          fileSystem: input.fileSystem,
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          entryName,
          linkPath: sourceEntry,
        }).pipe(Effect.result);
        if (linkStateResult._tag === "Failure") {
          incomplete = true;
          yield* Effect.logWarning(
            "Could not inspect legacy Codex rollout entry during migration; will retry.",
            { path: sourceEntry, cause: linkStateResult.failure },
          );
          continue;
        }
        if (linkStateResult.success._tag !== "NotSymlink") continue;

        const statResult = yield* input.fileSystem.stat(sourceEntry).pipe(Effect.result);
        if (statResult._tag === "Failure") {
          if (statResult.failure.reason._tag !== "NotFound") {
            incomplete = true;
            yield* Effect.logWarning(
              "Could not stat legacy Codex rollout entry during migration; will retry.",
              { path: sourceEntry, cause: statResult.failure },
            );
          }
          continue;
        }
        const info = statResult.success;
        if (info.type === "Directory") {
          pendingDirs.push({ sourceDir: sourceEntry, destDir: destEntry });
          continue;
        }
        if (info.type !== "File" || !isRolloutFileName(entryName)) continue;
        files.push({ sourcePath: sourceEntry, destPath: destEntry, entryName });
      }
    }

    return { files, incomplete };
  },
);

const migrateHistoryBasesFromFiles = Effect.fn("CodexHomeLayout.migrateHistoryBasesFromFiles")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
    readonly files: ReadonlyArray<DiscoveredLegacyRollout>;
    readonly initialBaseIds: ReadonlyArray<string>;
    readonly metaCache: Map<string, CodexRolloutSessionMetaResult>;
  }): Effect.fn.Return<
    { readonly migratedAny: boolean; readonly incomplete: boolean },
    never,
    Path.Path
  > {
    const pendingBaseIds = [...input.initialBaseIds];
    const visitedBaseIds = new Set<string>();
    let migratedAny = false;
    let incomplete = false;

    while (pendingBaseIds.length > 0) {
      const baseId = pendingBaseIds.pop()!;
      if (visitedBaseIds.has(baseId)) continue;
      visitedBaseIds.add(baseId);

      for (const file of input.files) {
        if (!matchesRolloutBaseId(file.entryName, baseId)) continue;
        let meta = input.metaCache.get(file.sourcePath);
        if (meta === undefined) {
          meta = yield* readCodexRolloutSessionMeta(file.sourcePath);
          input.metaCache.set(file.sourcePath, meta);
        }
        if (meta._tag === "ReadError") {
          incomplete = true;
          yield* Effect.logWarning(
            "Could not read legacy Codex history_base rollout metadata during migration; will retry.",
            { path: file.sourcePath, cause: meta.cause },
          );
          continue;
        }
        if (meta._tag !== "Meta") continue;
        // Rewound parent rollouts carry filename `_<rolloutId>` where `meta.id` is the parent
        // thread ID rather than `baseId`, so resolve by rollout ID without rejecting `meta.id`.
        if (
          meta.historyBaseThreadId !== undefined &&
          SAFE_THREAD_ID_PATTERN.test(meta.historyBaseThreadId)
        ) {
          pendingBaseIds.push(meta.historyBaseThreadId);
        }

        const destOrSiblingExists =
          (yield* input.fileSystem.exists(file.destPath).pipe(Effect.orElseSucceed(() => false))) ||
          (yield* input.fileSystem
            .exists(siblingRolloutPath(file.destPath))
            .pipe(Effect.orElseSucceed(() => false)));
        if (destOrSiblingExists) continue;

        const publishResult = yield* publishMigratedRolloutExclusive({
          fileSystem: input.fileSystem,
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          sourcePath: file.sourcePath,
          destPath: file.destPath,
          entryName: file.entryName,
        }).pipe(Effect.result);
        if (publishResult._tag === "Failure") {
          incomplete = true;
          yield* Effect.logWarning(
            "Could not copy legacy Codex history_base rollout during migration; will retry.",
            { sourcePath: file.sourcePath, destPath: file.destPath, cause: publishResult.failure },
          );
        } else if (publishResult.success === "published") {
          migratedAny = true;
        }
      }
    }

    return { migratedAny, incomplete };
  },
);

const migrateRolloutTree = Effect.fn("CodexHomeLayout.migrateRolloutTree")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly modelProvider: string;
  readonly roots: ReadonlyArray<LegacyRolloutSourceRoot>;
}): Effect.fn.Return<
  { readonly migratedAny: boolean; readonly incomplete: boolean },
  never,
  Path.Path
> {
  const collected = yield* collectLegacyRolloutFiles({
    fileSystem: input.fileSystem,
    sharedHomePath: input.sharedHomePath,
    effectiveHomePath: input.effectiveHomePath,
    roots: input.roots,
  });
  let incomplete = collected.incomplete;
  let migratedAny = false;
  const metaCache = new Map<string, CodexRolloutSessionMetaResult>();
  const requiredBaseIds: Array<string> = [];

  for (const file of collected.files) {
    const meta = yield* readCodexRolloutSessionMeta(file.sourcePath);
    metaCache.set(file.sourcePath, meta);
    if (meta._tag === "ReadError") {
      incomplete = true;
      yield* Effect.logWarning(
        "Could not read legacy Codex rollout metadata during migration; will retry.",
        { path: file.sourcePath, cause: meta.cause },
      );
      continue;
    }
    if (meta._tag !== "Meta" || meta.modelProvider !== input.modelProvider) continue;

    if (
      meta.historyBaseThreadId !== undefined &&
      SAFE_THREAD_ID_PATTERN.test(meta.historyBaseThreadId)
    ) {
      requiredBaseIds.push(meta.historyBaseThreadId);
    }

    const destOrSiblingExists =
      (yield* input.fileSystem.exists(file.destPath).pipe(Effect.orElseSucceed(() => false))) ||
      (yield* input.fileSystem
        .exists(siblingRolloutPath(file.destPath))
        .pipe(Effect.orElseSucceed(() => false)));
    if (destOrSiblingExists) continue;

    const publishResult = yield* publishMigratedRolloutExclusive({
      fileSystem: input.fileSystem,
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      sourcePath: file.sourcePath,
      destPath: file.destPath,
      entryName: file.entryName,
    }).pipe(Effect.result);
    if (publishResult._tag === "Failure") {
      incomplete = true;
      yield* Effect.logWarning(
        "Could not copy legacy Codex rollout during migration; will retry.",
        { sourcePath: file.sourcePath, destPath: file.destPath, cause: publishResult.failure },
      );
    } else if (publishResult.success === "published") {
      migratedAny = true;
    }
  }

  if (requiredBaseIds.length > 0) {
    const baseResult = yield* migrateHistoryBasesFromFiles({
      fileSystem: input.fileSystem,
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      files: collected.files,
      initialBaseIds: requiredBaseIds,
      metaCache,
    });
    migratedAny ||= baseResult.migratedAny;
    incomplete ||= baseResult.incomplete;
  }

  return { migratedAny, incomplete };
});

const migrateLegacyManagedRollouts = Effect.fn("CodexHomeLayout.migrateLegacyManagedRollouts")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
    readonly modelProvider: string;
    readonly pendingLegacyRoots: ReadonlyArray<PendingLegacyRolloutRoot>;
    readonly pendingLegacyRootsPath: string;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;

    const otherPendingRoots: Array<PendingLegacyRolloutRoot> = [];
    const currentHomePendingRoots: Array<PendingLegacyRolloutRoot> = [];
    for (const root of input.pendingLegacyRoots) {
      const currentSharedDir = path.resolve(input.sharedHomePath, root.subdirectory);
      if (samePath(platform, root.sourceDir, currentSharedDir)) {
        currentHomePendingRoots.push(root);
      } else {
        otherPendingRoots.push(root);
      }
    }

    const remainingPendingRoots: Array<PendingLegacyRolloutRoot> = [];

    // Migrate rollouts from persisted detached legacy symlink targets (e.g. an older shared home A
    // when the configured shared home is now B), grouped by parent home so sessions/archived_sessions
    // history_base references resolve together and are consumed only when complete.
    if (otherPendingRoots.length > 0) {
      const groups = new Map<string, Array<PendingLegacyRolloutRoot>>();
      for (const root of otherPendingRoots) {
        const parentDir = path.dirname(root.sourceDir);
        const groupKey = platform === "win32" ? parentDir.toLowerCase() : parentDir;
        const existing = groups.get(groupKey);
        if (existing !== undefined) {
          existing.push(root);
        } else {
          groups.set(groupKey, [root]);
        }
      }
      for (const groupRoots of groups.values()) {
        const groupResult = yield* migrateRolloutTree({
          fileSystem: input.fileSystem,
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          modelProvider: input.modelProvider,
          roots: groupRoots.map((root) => ({
            sourceDir: root.sourceDir,
            destDir: path.join(input.effectiveHomePath, root.subdirectory),
          })),
        });
        if (groupResult.incomplete) {
          remainingPendingRoots.push(...groupRoots);
        }
      }
    }

    const markerPath = path.join(input.effectiveHomePath, LEGACY_ROLLOUT_MIGRATION_MARKER);
    const existingMarker = yield* input.fileSystem.readFileString(markerPath).pipe(
      Effect.map((content) => decodeLegacyRolloutMigrationMarker(content)),
      Effect.orElseSucceed(() => Option.none()),
    );
    const markerMatches =
      Option.isSome(existingMarker) &&
      samePath(platform, existingMarker.value.sharedHomePath, input.sharedHomePath) &&
      existingMarker.value.modelProvider === input.modelProvider;

    if (!markerMatches || currentHomePendingRoots.length > 0) {
      const result = yield* migrateRolloutTree({
        fileSystem: input.fileSystem,
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        modelProvider: input.modelProvider,
        roots: LEGACY_ROLLOUT_SUBDIRECTORIES.map((subdirectory) => ({
          sourceDir: path.join(input.sharedHomePath, subdirectory),
          destDir: path.join(input.effectiveHomePath, subdirectory),
        })),
      });

      if (result.incomplete) {
        remainingPendingRoots.push(...currentHomePendingRoots);
      } else if (!markerMatches) {
        yield* writeFileAtomic({
          fileSystem: input.fileSystem,
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          destinationPath: markerPath,
          content: encodeLegacyRolloutMigrationMarker({
            version: 1,
            sharedHomePath: input.sharedHomePath,
            modelProvider: input.modelProvider,
          }),
          mode: 0o600,
        });
      }
    }

    if (
      input.pendingLegacyRoots.length > 0 &&
      remainingPendingRoots.length !== input.pendingLegacyRoots.length
    ) {
      yield* persistPendingLegacyRolloutRoots({
        fileSystem: input.fileSystem,
        sharedHomePath: input.sharedHomePath,
        effectiveHomePath: input.effectiveHomePath,
        manifestPath: input.pendingLegacyRootsPath,
        roots: remainingPendingRoots,
      });
    }
  },
);

export const materializeCodexShadowHome = Effect.fn("materializeCodexShadowHome")(function* (
  layout: CodexHomeLayout,
) {
  if (layout.mode === "direct") return;
  const mode = layout.mode;
  const effectiveHomePath = layout.effectiveHomePath;
  if (!effectiveHomePath) return;
  const platform = yield* HostProcess.Platform;
  if (samePath(platform, layout.sharedHomePath, effectiveHomePath)) {
    return yield* new CodexShadowHomePathConflictError({
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
    });
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

  yield* materializationSemaphore(platform, effectiveHomePath).withPermits(1)(
    Effect.gen(function* () {
      const sharedDirectories =
        mode === "configOverlay" ? CONFIG_OVERLAY_SHARED_DIRECTORIES : KNOWN_SHARED_DIRECTORIES;

      const makeDirectory = (directoryPath: string) =>
        fileSystem.makeDirectory(directoryPath, { recursive: true }).pipe(
          Effect.catchTags({
            PlatformError: (cause) =>
              new CodexShadowHomeFileSystemError({
                sharedHomePath: layout.sharedHomePath,
                effectiveHomePath,
                operation: "makeDirectory",
                path: directoryPath,
                cause,
              }),
          }),
        );

      yield* Effect.all(
        [
          makeDirectory(layout.sharedHomePath),
          makeDirectory(effectiveHomePath),
          ...sharedDirectories.map((directory) =>
            makeDirectory(path.join(layout.sharedHomePath, directory)),
          ),
        ],
        { concurrency: "unbounded" },
      );

      const readDirectoryEntries = (directoryPath: string) =>
        fileSystem.readDirectory(directoryPath).pipe(
          Effect.catchTags({
            PlatformError: (cause) =>
              new CodexShadowHomeFileSystemError({
                sharedHomePath: layout.sharedHomePath,
                effectiveHomePath,
                operation: "readDirectory",
                path: directoryPath,
                cause,
              }),
          }),
        );

      const [sharedEntryNames, shadowEntryNames] = yield* Effect.all(
        [readDirectoryEntries(layout.sharedHomePath), readDirectoryEntries(effectiveHomePath)],
        { concurrency: "unbounded" },
      );
      const entries = new Set<string>(sharedDirectories);
      for (const entryName of sharedEntryNames) {
        if (mode === "configOverlay") {
          if (isConfigOverlaySharedEntry(entryName)) entries.add(entryName);
        } else if (!isPrivateEntryName(entryName) && !SHADOW_LOCAL_ENTRY_NAMES.has(entryName)) {
          entries.add(entryName);
        }
      }

      // Durably persist legacy sessions/archived_sessions symlink targets BEFORE detaching those
      // symlinks so transient migration errors or interruptions never lose the route to an old home.
      const pendingLegacyRootsPath = path.join(
        effectiveHomePath,
        PENDING_LEGACY_ROLLOUT_ROOTS_MANIFEST,
      );
      let pendingLegacyRoots: ReadonlyArray<PendingLegacyRolloutRoot> = [];
      if (mode === "configOverlay") {
        const persistedPendingRoots = yield* loadPendingLegacyRolloutRoots({
          fileSystem,
          sharedHomePath: layout.sharedHomePath,
          effectiveHomePath,
          manifestPath: pendingLegacyRootsPath,
        });
        const mergedRoots: Array<PendingLegacyRolloutRoot> = [];
        const seenRootKeys = new Set<string>();
        const recordLegacyRoot = (
          subdirectory: LegacyRolloutSubdirectory,
          sourceDir: string,
        ): boolean => {
          const normalizedSource = path.resolve(sourceDir);
          const localShadowDir = path.resolve(effectiveHomePath, subdirectory);
          if (samePath(platform, normalizedSource, localShadowDir)) {
            return false;
          }
          const key = pendingLegacyRootKey(platform, subdirectory, normalizedSource);
          if (seenRootKeys.has(key)) return false;
          seenRootKeys.add(key);
          mergedRoots.push({ subdirectory, sourceDir: normalizedSource });
          return true;
        };

        for (const root of persistedPendingRoots) {
          recordLegacyRoot(root.subdirectory, root.sourceDir);
        }

        let addedNewPendingRoot = false;
        for (const subdirectory of LEGACY_ROLLOUT_SUBDIRECTORIES) {
          const linkPath = path.join(effectiveHomePath, subdirectory);
          const state = yield* readLinkState({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            entryName: subdirectory,
            linkPath,
          });
          if (state._tag !== "Symlink") continue;
          const resolvedTarget = path.resolve(path.dirname(linkPath), state.target);
          if (recordLegacyRoot(subdirectory, resolvedTarget)) {
            addedNewPendingRoot = true;
          }
          const siblingSubdirectory =
            subdirectory === "sessions" ? "archived_sessions" : "sessions";
          const siblingDir = path.join(path.dirname(resolvedTarget), siblingSubdirectory);
          if (recordLegacyRoot(siblingSubdirectory, siblingDir)) {
            addedNewPendingRoot = true;
          }
        }

        if (addedNewPendingRoot) {
          yield* persistPendingLegacyRolloutRoots({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            manifestPath: pendingLegacyRootsPath,
            roots: mergedRoots,
          });
        }
        pendingLegacyRoots = mergedRoots;
      }

      const copiedFilesManifestPath = path.join(effectiveHomePath, SHARED_CONFIG_COPIES_MANIFEST);
      const copiedFiles =
        mode === "configOverlay"
          ? yield* loadSharedConfigCopies({
              fileSystem,
              sharedHomePath: layout.sharedHomePath,
              effectiveHomePath,
              manifestPath: copiedFilesManifestPath,
              entries,
            })
          : new Map<string, SharedConfigCopyEntry>();
      let cleanupMutatedManifest = false;

      yield* Effect.forEach(
        shadowEntryNames,
        (entryName) => {
          if (entryName === "auth.json" || INTERNAL_SHADOW_METADATA_FILES.has(entryName)) {
            return Effect.void;
          }
          if (mode === "configOverlay") {
            if (
              entryName.startsWith(ATOMIC_TEMP_PREFIX) &&
              entryName.endsWith(ATOMIC_TEMP_SUFFIX)
            ) {
              return fileSystem.remove(path.join(effectiveHomePath, entryName)).pipe(Effect.ignore);
            }
            if (entries.has(entryName)) return Effect.void;
            if (copiedFiles.has(entryName)) {
              const copiedPath = path.join(effectiveHomePath, entryName);
              const previous = copiedFiles.get(entryName);
              return Effect.gen(function* () {
                const current = yield* fileSystem.readFileString(copiedPath).pipe(
                  Effect.asSome,
                  Effect.catchTags({
                    PlatformError: (cause) =>
                      cause.reason._tag === "NotFound"
                        ? Effect.succeed(Option.none<string>())
                        : Effect.fail(
                            new CodexShadowHomeFileSystemError({
                              sharedHomePath: layout.sharedHomePath,
                              effectiveHomePath,
                              operation: "readFile",
                              path: copiedPath,
                              entryName,
                              cause,
                            }),
                          ),
                  }),
                );
                if (Option.isNone(current)) {
                  copiedFiles.delete(entryName);
                  cleanupMutatedManifest = true;
                  return;
                }
                if (matchesCopiedBaseline(previous, current.value)) {
                  yield* fileSystem.remove(copiedPath).pipe(
                    Effect.catchTags({
                      PlatformError: (cause) =>
                        cause.reason._tag === "NotFound"
                          ? Effect.void
                          : new CodexShadowHomeFileSystemError({
                              sharedHomePath: layout.sharedHomePath,
                              effectiveHomePath,
                              operation: "remove",
                              path: copiedPath,
                              entryName,
                              cause,
                            }),
                    }),
                  );
                  copiedFiles.delete(entryName);
                  cleanupMutatedManifest = true;
                }
                // Retain the manifest record when keeping a locally edited copy (or an interrupted
                // pending copy whose contents cannot be proved unmodified) so re-adding the shared
                // file later does not trigger an entry-conflict error.
              });
            }
            return removeStaleSharedSymlink({
              fileSystem,
              sharedHomePath: layout.sharedHomePath,
              effectiveHomePath,
              entryName,
              removePrivate: isConfigOverlayPrivateRuntimeEntry(entryName),
            });
          }
          return isPrivateEntryName(entryName)
            ? removePrivateSymlink({
                fileSystem,
                sharedHomePath: layout.sharedHomePath,
                effectiveHomePath,
                entryName,
              })
            : Effect.void;
        },
        { discard: true },
      );

      if (mode === "configOverlay") {
        for (const entryName of copiedFiles.keys()) {
          if (!entries.has(entryName) && !shadowEntryNames.includes(entryName)) {
            copiedFiles.delete(entryName);
            cleanupMutatedManifest = true;
          }
        }
        if (cleanupMutatedManifest) {
          yield* persistSharedConfigCopies({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            manifestPath: copiedFilesManifestPath,
            copiedFiles,
          });
        }
      }

      let fileSymlinksDenied = false;
      yield* Effect.forEach(
        entries,
        (entryName) => {
          if (isPrivateEntryName(entryName)) {
            return Effect.void;
          }
          if (
            mode === "configOverlay" &&
            (entryName === MCP_CREDENTIALS_ENTRY || entryName === MCP_OAUTH_LOCKS_ENTRY)
          ) {
            return Effect.void;
          }
          return ensureSymlink({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            entryName,
            mode,
            ...(mode === "configOverlay"
              ? { copiedFiles, manifestPath: copiedFilesManifestPath }
              : {}),
          }).pipe(
            Effect.tap((fellBackToCopy) =>
              Effect.sync(() => {
                if (fellBackToCopy) fileSymlinksDenied = true;
              }),
            ),
            Effect.asVoid,
          );
        },
        { discard: true },
      );

      if (mode === "configOverlay") {
        const mcpCredsResult = yield* ensureConfigOverlayMcpCredentials({
          fileSystem,
          sharedHomePath: layout.sharedHomePath,
          effectiveHomePath,
          sharedHasCredentials: entries.has(MCP_CREDENTIALS_ENTRY),
        });
        if (mcpCredsResult.fileSymlinkDenied) {
          fileSymlinksDenied = true;
        }
        yield* ensureConfigOverlayMcpOauthLocks({
          fileSystem,
          sharedHomePath: layout.sharedHomePath,
          effectiveHomePath,
          keepPrivate:
            !mcpCredsResult.sharedBySymlink &&
            (mcpCredsResult.independent || fileSymlinksDenied || copiedFiles.size > 0),
        });

        const bundledEntryName = path.join(".tmp", BUNDLED_MARKETPLACES_DIR);
        const bundledLinkPath = path.join(effectiveHomePath, bundledEntryName);
        const sharedBundledExists = yield* fileSystem
          .exists(path.join(layout.sharedHomePath, bundledEntryName))
          .pipe(Effect.orElseSucceed(() => false));
        if (sharedBundledExists) {
          const bundledState = yield* readLinkState({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            entryName: bundledEntryName,
            linkPath: bundledLinkPath,
          });
          // Codex may already have created a local bundled-marketplaces cache before the shared one existed.
          if (bundledState._tag !== "NotSymlink") {
            yield* makeDirectory(path.join(effectiveHomePath, ".tmp"));
            yield* ensureSymlink({
              fileSystem,
              sharedHomePath: layout.sharedHomePath,
              effectiveHomePath,
              entryName: bundledEntryName,
              mode,
            });
          }
        } else {
          yield* removeStaleSharedSymlink({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            entryName: bundledEntryName,
            removePrivate: false,
          });
        }

        if (layout.modelProvider !== undefined) {
          yield* migrateLegacyManagedRollouts({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            modelProvider: layout.modelProvider,
            pendingLegacyRoots,
            pendingLegacyRootsPath,
          });
        }
      }

      yield* ensureShadowAuthIsPrivate({
        fileSystem,
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath,
      });
    }),
  );
});

// On-demand single-thread migration safety net: if resuming/reading/forking a pre-upgrade managed
// thread still misses its rollout in the shadow home, copy that verified thread and any transitive
// history_base parent rollouts from sharedHomePath while leaving sharedHomePath untouched.
export const migrateLegacyManagedRolloutByThreadId = Effect.fn(
  "CodexHomeLayout.migrateLegacyManagedRolloutByThreadId",
)(function* (layout: CodexHomeLayout, threadId: string) {
  const effectiveHomePath = layout.effectiveHomePath;
  const platform = yield* HostProcess.Platform;
  if (
    layout.mode !== "configOverlay" ||
    effectiveHomePath === undefined ||
    layout.modelProvider === undefined ||
    samePath(platform, layout.sharedHomePath, effectiveHomePath) ||
    !SAFE_THREAD_ID_PATTERN.test(threadId)
  ) {
    return false;
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const modelProvider = layout.modelProvider;

  return yield* materializationSemaphore(platform, effectiveHomePath).withPermits(1)(
    Effect.gen(function* () {
      const pendingLegacyRootsPath = path.join(
        effectiveHomePath,
        PENDING_LEGACY_ROLLOUT_ROOTS_MANIFEST,
      );
      const persistedPendingRoots = yield* loadPendingLegacyRolloutRoots({
        fileSystem,
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath,
        manifestPath: pendingLegacyRootsPath,
      }).pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<PendingLegacyRolloutRoot>));

      const roots: Array<LegacyRolloutSourceRoot> = [];
      const seenRootKeys = new Set<string>();
      const addRoot = (subdirectory: LegacyRolloutSubdirectory, sourceDir: string) => {
        const normalizedSource = path.resolve(sourceDir);
        const localShadowDir = path.resolve(effectiveHomePath, subdirectory);
        if (samePath(platform, normalizedSource, localShadowDir)) return;
        const key = pendingLegacyRootKey(platform, subdirectory, normalizedSource);
        if (seenRootKeys.has(key)) return;
        seenRootKeys.add(key);
        roots.push({
          sourceDir: normalizedSource,
          destDir: localShadowDir,
        });
      };
      for (const subdirectory of LEGACY_ROLLOUT_SUBDIRECTORIES) {
        addRoot(subdirectory, path.join(layout.sharedHomePath, subdirectory));
      }
      for (const root of persistedPendingRoots) {
        addRoot(root.subdirectory, root.sourceDir);
      }

      const collected = yield* collectLegacyRolloutFiles({
        fileSystem,
        sharedHomePath: layout.sharedHomePath,
        effectiveHomePath,
        roots,
      });

      const metaCache = new Map<string, CodexRolloutSessionMetaResult>();
      const requiredBaseIds: Array<string> = [];
      let migratedAny = false;

      for (const file of collected.files) {
        if (!matchesRolloutThreadId(file.entryName, threadId)) continue;
        const meta = yield* readCodexRolloutSessionMeta(file.sourcePath);
        metaCache.set(file.sourcePath, meta);
        if (meta._tag !== "Meta") continue;
        if (meta.modelProvider !== modelProvider || meta.id !== threadId) continue;

        if (
          meta.historyBaseThreadId !== undefined &&
          SAFE_THREAD_ID_PATTERN.test(meta.historyBaseThreadId)
        ) {
          requiredBaseIds.push(meta.historyBaseThreadId);
        }

        const destOrSiblingExists =
          (yield* fileSystem.exists(file.destPath).pipe(Effect.orElseSucceed(() => false))) ||
          (yield* fileSystem
            .exists(siblingRolloutPath(file.destPath))
            .pipe(Effect.orElseSucceed(() => false)));
        if (destOrSiblingExists) continue;

        const publishResult = yield* publishMigratedRolloutExclusive({
          fileSystem,
          sharedHomePath: layout.sharedHomePath,
          effectiveHomePath,
          sourcePath: file.sourcePath,
          destPath: file.destPath,
          entryName: file.entryName,
        }).pipe(Effect.result);
        if (publishResult._tag === "Success" && publishResult.success === "published") {
          migratedAny = true;
        }
      }

      if (requiredBaseIds.length > 0) {
        const baseResult = yield* migrateHistoryBasesFromFiles({
          fileSystem,
          sharedHomePath: layout.sharedHomePath,
          effectiveHomePath,
          files: collected.files,
          initialBaseIds: requiredBaseIds,
          metaCache,
        });
        migratedAny ||= baseResult.migratedAny;
      }

      return migratedAny;
    }),
  );
});

export function codexContinuationIdentity(layout: CodexHomeLayout) {
  return {
    driverKind: ProviderDriverKind.make("codex"),
    continuationKey: layout.continuationKey,
  };
}
