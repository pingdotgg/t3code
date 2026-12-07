// @effect-diagnostics nodeBuiltinImport:off - Effect's symlink has no type argument, Windows needs junctions without elevation, and on-demand rollout migration needs exclusive links plus streaming zstd header reads.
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
// continue, so configOverlay shares config/extensions while keeping sessions and SQLite local.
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

// Codex accepts bundled plugins only from this path under CODEX_HOME. The shared
// config names the original home, so shadow homes must override it through their .tmp link.
const BUNDLED_MARKETPLACE = "openai-bundled";
const BUNDLED_MARKETPLACES_DIR = "bundled-marketplaces";
const SHARED_CONFIG_COPIES_MANIFEST = ".t3-shared-config-copies.json";
const ATOMIC_TEMP_PREFIX = ".t3-atomic-";
const ATOMIC_TEMP_SUFFIX = ".tmp";
const LEGACY_ROLLOUT_SUBDIRECTORIES = ["sessions", "archived_sessions"] as const;
const COMPRESSED_ROLLOUT_SUFFIX = ".jsonl.zst";
const MAX_ROLLOUT_HEADER_BYTES = 16 * 1024 * 1024;
const SAFE_THREAD_ID_PATTERN = /^[A-Za-z0-9_-]+$/;

const SharedConfigCopyHashesSchema = Schema.fromJsonString(
  Schema.Record(Schema.String, Schema.Array(Schema.String)),
);
const decodeSharedConfigCopyHashes = Schema.decodeUnknownOption(SharedConfigCopyHashesSchema);
const encodeSharedConfigCopyHashes = Schema.encodeSync(SharedConfigCopyHashesSchema);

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

const isRolloutFileName = (entryName: string) =>
  entryName.endsWith(".jsonl") || entryName.endsWith(COMPRESSED_ROLLOUT_SUFFIX);

const siblingRolloutPath = (filePath: string) =>
  filePath.endsWith(COMPRESSED_ROLLOUT_SUFFIX)
    ? filePath.slice(0, -".zst".length)
    : `${filePath}.zst`;

const matchesRolloutThreadId = (entryName: string, threadId: string) =>
  isRolloutFileName(entryName) &&
  (entryName.includes(`-${threadId}.`) ||
    entryName.includes(`-${threadId}_`) ||
    entryName === `${threadId}.jsonl` ||
    entryName === `${threadId}${COMPRESSED_ROLLOUT_SUFFIX}`);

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
      "stat",
      "readFile",
      "writeFile",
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

const writeFileAtomic = Effect.fn("CodexHomeLayout.writeFileAtomic")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly destinationPath: string;
  readonly content: string;
  readonly entryName?: string;
  readonly targetPath?: string;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const tempPath = path.join(
    path.dirname(input.destinationPath),
    `${ATOMIC_TEMP_PREFIX}${path.basename(input.destinationPath)}-${NodeCrypto.randomUUID()}${ATOMIC_TEMP_SUFFIX}`,
  );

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

  yield* input.fileSystem.writeFileString(tempPath, input.content).pipe(
    Effect.tapError(() => cleanupTemp),
    Effect.catchTags({
      PlatformError: (cause) => Effect.fail(fsError("writeFile", cause)),
    }),
  );

  yield* input.fileSystem.rename(tempPath, input.destinationPath).pipe(
    Effect.tapError(() => cleanupTemp),
    Effect.catchTags({
      PlatformError: (cause) => Effect.fail(fsError("rename", cause)),
    }),
  );
});

const persistSharedConfigCopyHashes = Effect.fn("CodexHomeLayout.persistSharedConfigCopyHashes")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
    readonly manifestPath: string;
    readonly copiedFiles: ReadonlyMap<string, ReadonlyArray<string>>;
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
    const encoded = encodeSharedConfigCopyHashes(Object.fromEntries(input.copiedFiles));
    yield* writeFileAtomic({
      fileSystem: input.fileSystem,
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      destinationPath: input.manifestPath,
      content: encoded,
    });
  },
);

const loadSharedConfigCopyHashes = Effect.fn("CodexHomeLayout.loadSharedConfigCopyHashes")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
    readonly manifestPath: string;
    readonly entries: ReadonlySet<string>;
  }): Effect.fn.Return<Map<string, ReadonlyArray<string>>, CodexShadowHomeError, Path.Path> {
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

    const decoded = decodeSharedConfigCopyHashes(raw.value);
    if (Option.isSome(decoded)) {
      return new Map(Object.entries(decoded.value));
    }

    // Recover a damaged manifest without overwriting independent local edits: regular shadow files
    // matching their shared counterpart resume syncing, while differing files stay preserved ([]).
    yield* Effect.logWarning(
      "Codex shadow home config copy manifest is damaged; recovering tracked entries without overwriting local edits.",
      { path: input.manifestPath },
    );
    const recovered = new Map<string, ReadonlyArray<string>>();
    for (const entryName of input.entries) {
      if (isPrivateEntryName(entryName)) continue;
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
    yield* persistSharedConfigCopyHashes({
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
  readonly copiedFiles?: Map<string, ReadonlyArray<string>>;
  readonly manifestPath?: string;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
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
          if (samePath(platform, resolvedConcurrent, target)) {
            return Effect.void;
          }
        }
        return Effect.fail(originalError);
      }),
    );

  const persistManifest = () =>
    input.copiedFiles === undefined || input.manifestPath === undefined
      ? Effect.void
      : persistSharedConfigCopyHashes({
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
    const sourceHash = sha256Hex(source);
    const copiedFiles = input.copiedFiles;
    const previousHashes = copiedFiles?.get(input.entryName);

    if (previousHashes !== undefined) {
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
        const currentHash = sha256Hex(current.value);
        // Preserve independent local edits; only refresh copies matching a recorded baseline hash.
        if (!previousHashes.includes(currentHash)) return;
        if (currentHash === sourceHash) {
          if (copiedFiles !== undefined && previousHashes.length > 1) {
            copiedFiles.set(input.entryName, [sourceHash]);
            yield* persistManifest();
          }
          return;
        }
      }
    }

    if (copiedFiles !== undefined) {
      const stagedHashes = previousHashes
        ? Array.from(new Set([...previousHashes, sourceHash]))
        : [sourceHash];
      // Record the target baseline hash before writing so an interrupted copy never looks untracked
      // and never misclassifies an independent local edit as an unmodified copy.
      copiedFiles.set(input.entryName, stagedHashes);
      yield* persistManifest().pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            if (previousHashes === undefined) copiedFiles.delete(input.entryName);
            else copiedFiles.set(input.entryName, previousHashes);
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
      entryName: input.entryName,
      targetPath: target,
    });
    if (copiedFiles !== undefined) {
      const currentRecorded = copiedFiles.get(input.entryName);
      if (
        currentRecorded === undefined ||
        currentRecorded.length !== 1 ||
        currentRecorded[0] !== sourceHash
      ) {
        copiedFiles.set(input.entryName, [sourceHash]);
        yield* persistManifest();
      }
    }
  });

  const createLink: Effect.Effect<void, CodexShadowHomeError, Path.Path> = input.fileSystem
    .symlink(target, link)
    .pipe(
      Effect.catchTags({
        PlatformError: (cause) => {
          if (isAlreadyExistsError(cause)) {
            return verifyConcurrentLinkOrFail(fsError("symlink", link, cause, target));
          }
          if (
            input.mode === "configOverlay" &&
            platform === "win32" &&
            isPermissionDeniedError(cause)
          ) {
            return input.fileSystem.stat(target).pipe(
              Effect.mapError((statCause) => fsError("stat", target, statCause)),
              Effect.flatMap((info) =>
                info.type === "Directory"
                  ? Effect.tryPromise({
                      try: () => NodeFSP.symlink(target, link, "junction"),
                      catch: (junctionCause) => ({ junctionCause }),
                    }).pipe(
                      Effect.catch(({ junctionCause }) =>
                        isAlreadyExistsError(junctionCause)
                          ? verifyConcurrentLinkOrFail(
                              fsError("symlink", link, junctionCause, target),
                            )
                          : Effect.fail(fsError("symlink", link, junctionCause, target)),
                      ),
                    )
                  : syncCopiedFile,
              ),
            );
          }
          return Effect.fail(fsError("symlink", link, cause, target));
        },
      }),
    );

  if (state._tag === "NotSymlink") {
    if (input.mode === "configOverlay" && input.copiedFiles?.has(input.entryName)) {
      return yield* syncCopiedFile;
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
        return yield* Effect.logWarning(
          "Codex shadow home still has thread writer locks; it will share them on a later setup.",
          { path: link },
        );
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
  if (!samePath(platform, resolvedExisting, target)) {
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
    yield* createLink;
  }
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
    const expectedSharedTarget = path.resolve(input.sharedHomePath, input.entryName);
    if (!input.removePrivate && !samePath(platform, resolvedTarget, expectedSharedTarget)) return;
    yield* input.fileSystem.remove(linkPath).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          new CodexShadowHomeFileSystemError({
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

export const materializeCodexShadowHome = Effect.fn("materializeCodexShadowHome")(function* (
  layout: CodexHomeLayout,
) {
  if (layout.mode === "direct") return;
  const effectiveHomePath = layout.effectiveHomePath;
  if (!effectiveHomePath) return;
  if (layout.sharedHomePath === effectiveHomePath) {
    return yield* new CodexShadowHomePathConflictError({
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
    });
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const platform = yield* HostProcess.Platform;
  const mode = layout.mode;

  yield* materializationSemaphore(platform, effectiveHomePath).withPermits(1)(
    Effect.gen(function* () {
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

      const sharedDirectories =
        mode === "configOverlay" ? CONFIG_OVERLAY_SHARED_DIRECTORIES : KNOWN_SHARED_DIRECTORIES;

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

      const copiedFilesManifestPath = path.join(effectiveHomePath, SHARED_CONFIG_COPIES_MANIFEST);
      const copiedFiles =
        mode === "configOverlay"
          ? yield* loadSharedConfigCopyHashes({
              fileSystem,
              sharedHomePath: layout.sharedHomePath,
              effectiveHomePath,
              manifestPath: copiedFilesManifestPath,
              entries,
            })
          : new Map<string, ReadonlyArray<string>>();
      let cleanupMutatedManifest = false;

      yield* Effect.forEach(
        shadowEntryNames,
        (entryName) => {
          if (entryName === "auth.json") return Effect.void;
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
              const knownHashes = copiedFiles.get(entryName) ?? [];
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
                if (knownHashes.includes(sha256Hex(current.value))) {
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
          yield* persistSharedConfigCopyHashes({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            manifestPath: copiedFilesManifestPath,
            copiedFiles,
          });
        }
      }

      yield* Effect.forEach(
        entries,
        (entryName) => {
          if (isPrivateEntryName(entryName)) {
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
          });
        },
        { discard: true },
      );

      if (mode === "configOverlay") {
        const bundledEntryName = path.join(".tmp", BUNDLED_MARKETPLACES_DIR);
        const sharedBundledExists = yield* fileSystem
          .exists(path.join(layout.sharedHomePath, bundledEntryName))
          .pipe(Effect.orElseSucceed(() => false));
        if (sharedBundledExists) {
          yield* makeDirectory(path.join(effectiveHomePath, ".tmp"));
          yield* ensureSymlink({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            entryName: bundledEntryName,
            mode,
          });
        } else {
          yield* removeStaleSharedSymlink({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            entryName: bundledEntryName,
            removePrivate: false,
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

const readRolloutFirstLine = (filePath: string) =>
  Effect.promise(
    () =>
      new Promise<string | null>((resolve) => {
        const compressed = filePath.endsWith(COMPRESSED_ROLLOUT_SUFFIX);
        const fileStream = NodeFS.createReadStream(filePath);
        const inputStream = compressed
          ? fileStream.pipe(NodeZlib.createZstdDecompress())
          : fileStream;
        const decoder = new NodeStringDecoder.StringDecoder("utf8");
        let lineBuffer = "";
        let totalBytes = 0;
        let settled = false;

        const finish = (value: string | null) => {
          if (settled) return;
          settled = true;
          fileStream.destroy();
          if (inputStream !== fileStream) inputStream.destroy();
          resolve(value);
        };

        const onError = () => finish(null);
        fileStream.on("error", onError);
        if (inputStream !== fileStream) inputStream.on("error", onError);

        inputStream.on("data", (chunk: Buffer | string) => {
          if (settled) return;
          const buf = typeof chunk === "string" ? Buffer.from(chunk, "utf8") : chunk;
          const newlineOffset = buf.indexOf(0x0a);
          if (newlineOffset !== -1) {
            totalBytes += newlineOffset;
            if (totalBytes > MAX_ROLLOUT_HEADER_BYTES) {
              finish(null);
              return;
            }
            lineBuffer += decoder.write(buf.subarray(0, newlineOffset)) + decoder.end();
            finish(lineBuffer.trim());
            return;
          }
          totalBytes += buf.byteLength;
          if (totalBytes > MAX_ROLLOUT_HEADER_BYTES) {
            finish(null);
            return;
          }
          lineBuffer += decoder.write(buf);
        });

        inputStream.on("end", () => {
          lineBuffer += decoder.end();
          finish(lineBuffer.trim());
        });
      }),
  );

const publishMigratedRolloutExclusive = Effect.fn(
  "CodexHomeLayout.publishMigratedRolloutExclusive",
)(function* (sourcePath: string, destPath: string) {
  const path = yield* Path.Path;
  const fileSystem = yield* FileSystem.FileSystem;
  yield* fileSystem
    .makeDirectory(path.dirname(destPath), { recursive: true })
    .pipe(Effect.orElseSucceed(() => undefined));
  const tempPath = `${destPath}.${NodeCrypto.randomUUID()}.t3-migrate.tmp`;
  return yield* Effect.promise(async () => {
    try {
      const sourceStat = await NodeFSP.stat(sourcePath);
      await NodeFSP.copyFile(sourcePath, tempPath);
      const tempStat = await NodeFSP.stat(tempPath);
      await NodeFSP.utimes(tempPath, sourceStat.atime, sourceStat.mtime).catch(() => undefined);
      try {
        await NodeFSP.link(tempPath, destPath);
      } catch (linkError) {
        const code = errorCode(linkError);
        if (code === "EEXIST") return false;
        if (code === "EXDEV" || code === "EPERM" || code === "ENOTSUP" || code === "ENOSYS") {
          await NodeFSP.copyFile(tempPath, destPath, NodeFS.constants.COPYFILE_EXCL);
          const destStat = await NodeFSP.stat(destPath).catch(() => undefined);
          if (destStat !== undefined && destStat.size === tempStat.size) {
            await NodeFSP.utimes(destPath, sourceStat.atime, sourceStat.mtime).catch(
              () => undefined,
            );
          }
        } else {
          return false;
        }
      }
      return true;
    } catch {
      return false;
    } finally {
      await NodeFSP.unlink(tempPath).catch(() => undefined);
    }
  });
});

// On-demand single-thread migration: when resuming/reading/forking a pre-upgrade managed thread
// whose rollout still sits in ~/.codex, copy only that verified thread (and any history_base)
// into the isolated shadow home while leaving ~/.codex untouched.
export const migrateLegacyManagedRolloutByThreadId = Effect.fn(
  "CodexHomeLayout.migrateLegacyManagedRolloutByThreadId",
)(function* (layout: CodexHomeLayout, threadId: string) {
  const effectiveHomePath = layout.effectiveHomePath;
  if (
    layout.mode !== "configOverlay" ||
    effectiveHomePath === undefined ||
    layout.modelProvider === undefined ||
    layout.sharedHomePath === effectiveHomePath ||
    !SAFE_THREAD_ID_PATTERN.test(threadId)
  ) {
    return false;
  }

  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const pendingThreadIds: Array<string> = [threadId];
  const visitedThreadIds = new Set<string>();
  let migratedAny = false;

  while (pendingThreadIds.length > 0) {
    const currentId = pendingThreadIds.pop()!;
    if (visitedThreadIds.has(currentId)) continue;
    visitedThreadIds.add(currentId);

    const pendingDirs = LEGACY_ROLLOUT_SUBDIRECTORIES.map((sub) => ({
      sourceDir: path.join(layout.sharedHomePath, sub),
      destDir: path.join(effectiveHomePath, sub),
    }));

    while (pendingDirs.length > 0) {
      const dir = pendingDirs.pop()!;
      const dirEntries = yield* fileSystem
        .readDirectory(dir.sourceDir)
        .pipe(Effect.orElseSucceed((): ReadonlyArray<string> => []));

      for (const entryName of dirEntries) {
        const sourceEntry = path.join(dir.sourceDir, entryName);
        const destEntry = path.join(dir.destDir, entryName);
        const isSymlink = yield* fileSystem.readLink(sourceEntry).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        );
        if (isSymlink) continue;

        const stat = yield* fileSystem
          .stat(sourceEntry)
          .pipe(Effect.asSome, Effect.orElseSucceed(Option.none));
        if (Option.isNone(stat)) continue;
        if (stat.value.type === "Directory") {
          pendingDirs.push({ sourceDir: sourceEntry, destDir: destEntry });
          continue;
        }
        if (stat.value.type !== "File" || !matchesRolloutThreadId(entryName, currentId)) {
          continue;
        }

        const firstLine = yield* readRolloutFirstLine(sourceEntry);
        if (firstLine === null || firstLine.length === 0) continue;
        const meta = decodeRolloutSessionMetaLine(firstLine);
        if (Option.isNone(meta)) continue;
        const payload = meta.value.payload;
        const rolloutId = payload.id ?? payload.session_id;
        if (payload.model_provider !== layout.modelProvider || rolloutId !== currentId) {
          continue;
        }

        const baseId = payload.history_base?.thread_id;
        if (baseId !== undefined && SAFE_THREAD_ID_PATTERN.test(baseId)) {
          pendingThreadIds.push(baseId);
        }

        const destOrSiblingExists =
          (yield* fileSystem.exists(destEntry).pipe(Effect.orElseSucceed(() => false))) ||
          (yield* fileSystem
            .exists(siblingRolloutPath(destEntry))
            .pipe(Effect.orElseSucceed(() => false)));
        if (destOrSiblingExists) continue;

        if (yield* publishMigratedRolloutExclusive(sourceEntry, destEntry)) {
          migratedAny = true;
        }
      }
    }
  }

  return migratedAny;
});

export function codexContinuationIdentity(layout: CodexHomeLayout) {
  return {
    driverKind: ProviderDriverKind.make("codex"),
    continuationKey: layout.continuationKey,
  };
}
