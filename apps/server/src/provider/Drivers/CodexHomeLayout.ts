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
// continue, so configOverlay links user config/extensions while keeping sessions and SQLite local.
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

// Runtime/session state entries must stay local to a configOverlay shadow home even if a legacy
// symlink previously pointed at a different shared home path.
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
const LEGACY_ROLLOUT_MIGRATION_MARKER = ".t3-legacy-rollouts-migrated.json";
const LEGACY_ROLLOUT_SUBDIRECTORIES = ["sessions", "archived_sessions"] as const;
const COMPRESSED_ROLLOUT_SUFFIX = ".jsonl.zst";
const MAX_ROLLOUT_HEADER_BYTES = 16 * 1024 * 1024;

const SharedConfigCopyEntrySchema = Schema.Union([
  Schema.String,
  Schema.Struct({
    pending: Schema.Literal(true),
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

const isPendingCopyEntry = (
  entry: SharedConfigCopyEntry | undefined,
): entry is {
  readonly pending: true;
  readonly content?: string;
  readonly previous?: string;
} => typeof entry === "object" && entry !== null;

const matchesCopiedBaseline = (
  entry: SharedConfigCopyEntry | undefined,
  contents: string,
): boolean => {
  if (entry === undefined) return false;
  if (typeof entry === "string") return contents === entry;
  return (
    (entry.content !== undefined && contents === entry.content) ||
    (entry.previous !== undefined && contents === entry.previous)
  );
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

const RolloutSessionMetaLineSchema = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal("session_meta"),
    payload: Schema.Struct({
      id: Schema.optionalKey(Schema.String),
      session_id: Schema.optionalKey(Schema.String),
      model_provider: Schema.optionalKey(Schema.String),
    }),
  }),
);
const decodeRolloutSessionMetaLine = Schema.decodeUnknownOption(RolloutSessionMetaLineSchema);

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
      "stat",
      "readFile",
      "writeFile",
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

function isAlreadyExistsError(error: unknown): boolean {
  if (
    typeof error === "object" &&
    error !== null &&
    "reason" in error &&
    typeof error.reason === "object" &&
    error.reason !== null
  ) {
    if ("_tag" in error.reason && error.reason._tag === "AlreadyExists") return true;
    if ("cause" in error.reason) return isAlreadyExistsError(error.reason.cause);
  }
  return typeof error === "object" && error !== null && "code" in error && error.code === "EEXIST";
}

function isPermissionDeniedError(error: PlatformError.PlatformError): boolean {
  if (error.reason._tag === "PermissionDenied") return true;
  const cause = error.reason.cause;
  return (
    typeof cause === "object" &&
    cause !== null &&
    "code" in cause &&
    (cause.code === "EPERM" || cause.code === "EACCES")
  );
}

const samePath = (platform: NodeJS.Platform, left: string, right: string) =>
  platform === "win32" ? left.toLowerCase() === right.toLowerCase() : left === right;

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
    const state = yield* readLinkState({
      ...input,
      linkPath,
    });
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

const persistSharedConfigCopiesManifest = Effect.fn(
  "CodexHomeLayout.persistSharedConfigCopiesManifest",
)(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly manifestPath: string;
  readonly copiedFiles: ReadonlyMap<string, SharedConfigCopyEntry>;
}): Effect.fn.Return<void, CodexShadowHomeError> {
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
  yield* input.fileSystem.writeFileString(input.manifestPath, encoded).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "writeFile",
          path: input.manifestPath,
          cause,
        }),
    }),
  );
});

const ensureSymlink = Effect.fn("CodexHomeLayout.ensureSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly mode: "authOverlay" | "configOverlay";
  readonly copiedFiles?: Map<string, SharedConfigCopyEntry>;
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
    filePath: string,
    cause: unknown,
    targetPath?: string,
  ) =>
    new CodexShadowHomeFileSystemError({
      sharedHomePath: input.sharedHomePath,
      effectiveHomePath: input.effectiveHomePath,
      operation,
      path: filePath,
      ...(targetPath === undefined ? {} : { targetPath }),
      entryName: input.entryName,
      cause,
    });

  const symlinkError = (cause: unknown) => fsError("symlink", link, cause, target);

  const verifyConcurrentLinkOrFail = (originalError: CodexShadowHomeError) =>
    readLinkState({ ...input, linkPath: link }).pipe(
      Effect.flatMap((current) =>
        current._tag === "Symlink" &&
        samePath(platform, path.resolve(path.dirname(link), current.target), path.resolve(target))
          ? Effect.void
          : Effect.fail(originalError),
      ),
    );

  const persistManifest = () =>
    input.copiedFiles === undefined || input.manifestPath === undefined
      ? Effect.void
      : persistSharedConfigCopiesManifest({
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
    const copiedFiles = input.copiedFiles;
    const previous = copiedFiles?.get(input.entryName);
    if (previous === undefined && copiedFiles !== undefined) {
      // Reserve ownership and the exact content being copied before writing the destination so an
      // interrupted copy can distinguish unmodified copies from subsequent local edits.
      copiedFiles.set(input.entryName, { pending: true, content: source });
      yield* persistManifest().pipe(
        Effect.tapError(() =>
          Effect.sync(() => {
            copiedFiles.delete(input.entryName);
          }),
        ),
      );
    } else if (previous !== undefined) {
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
        // Keep local edits (or pending entries whose baseline cannot be proved) untouched.
        if (!matchesCopiedBaseline(previous, current.value)) return;
        if (current.value === source) {
          if (isPendingCopyEntry(previous) && copiedFiles !== undefined) {
            copiedFiles.set(input.entryName, source);
            yield* persistManifest();
          }
          return;
        }
        if (copiedFiles !== undefined) {
          const priorBaseline = typeof previous === "string" ? previous : previous.content;
          copiedFiles.set(input.entryName, {
            pending: true,
            content: source,
            ...(priorBaseline !== undefined ? { previous: priorBaseline } : {}),
          });
          yield* persistManifest().pipe(
            Effect.tapError(() =>
              Effect.sync(() => {
                copiedFiles.set(input.entryName, previous);
              }),
            ),
          );
        }
      } else if (copiedFiles !== undefined) {
        copiedFiles.set(input.entryName, { pending: true, content: source });
        yield* persistManifest().pipe(
          Effect.tapError(() =>
            Effect.sync(() => {
              copiedFiles.set(input.entryName, previous);
            }),
          ),
        );
      }
    }
    yield* input.fileSystem
      .writeFileString(link, source)
      .pipe(Effect.mapError((cause) => fsError("writeFile", link, cause, target)));
    if (copiedFiles !== undefined) {
      copiedFiles.set(input.entryName, source);
      yield* persistManifest();
    }
  });

  const createLink: Effect.Effect<void, CodexShadowHomeError> = input.fileSystem
    .symlink(target, link)
    .pipe(
      Effect.catchTags({
        PlatformError: (cause) => {
          if (isAlreadyExistsError(cause)) {
            return verifyConcurrentLinkOrFail(symlinkError(cause));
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
                          ? verifyConcurrentLinkOrFail(symlinkError(junctionCause))
                          : Effect.fail(symlinkError(junctionCause)),
                      ),
                    )
                  : syncCopiedFile,
              ),
            );
          }
          return Effect.fail(symlinkError(cause));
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
    yield* createLink;
  }
});

const isRolloutFileName = (entryName: string) =>
  entryName.endsWith(".jsonl") || entryName.endsWith(COMPRESSED_ROLLOUT_SUFFIX);

const siblingRolloutPath = (filePath: string) =>
  filePath.endsWith(COMPRESSED_ROLLOUT_SUFFIX)
    ? filePath.slice(0, -".zst".length)
    : `${filePath}.zst`;

type RolloutMetaCheckResult =
  | { readonly _tag: "Match" }
  | { readonly _tag: "NoMatch" }
  | { readonly _tag: "ReadError"; readonly cause: unknown };

const readCompleteFirstLine = (
  filePath: string,
): Effect.Effect<
  | { readonly _tag: "Line"; readonly line: string }
  | { readonly _tag: "Missing" }
  | { readonly _tag: "Error"; readonly cause: unknown }
> =>
  Effect.promise(
    () =>
      new Promise((resolve) => {
        const compressed = filePath.endsWith(COMPRESSED_ROLLOUT_SUFFIX);
        const fileStream = NodeFS.createReadStream(filePath);
        const inputStream = compressed
          ? fileStream.pipe(NodeZlib.createZstdDecompress())
          : fileStream;
        const decoder = new NodeStringDecoder.StringDecoder("utf8");
        let settled = false;
        let totalBytes = 0;
        let lineBuffer = "";

        const finish = (
          result:
            | { readonly _tag: "Line"; readonly line: string }
            | { readonly _tag: "Missing" }
            | { readonly _tag: "Error"; readonly cause: unknown },
        ) => {
          if (settled) return;
          settled = true;
          fileStream.destroy();
          if (inputStream !== fileStream) inputStream.destroy();
          resolve(result);
        };

        const onError = (cause: unknown) => {
          const code =
            typeof cause === "object" && cause !== null && "code" in cause ? cause.code : undefined;
          if (code === "ENOENT") {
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
    const id = meta.value.payload.id ?? meta.value.payload.session_id;
    return {
      _tag: "Meta",
      id,
      modelProvider: meta.value.payload.model_provider,
    };
  },
);

const checkRolloutModelProvider = Effect.fn("CodexHomeLayout.checkRolloutModelProvider")(function* (
  filePath: string,
  expectedModelProvider: string,
): Effect.fn.Return<RolloutMetaCheckResult> {
  const meta = yield* readCodexRolloutSessionMeta(filePath);
  if (meta._tag === "ReadError") return meta;
  return meta._tag === "Meta" && meta.modelProvider === expectedModelProvider
    ? { _tag: "Match" }
    : { _tag: "NoMatch" };
});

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
          // Hard link publishes atomically with preserved timestamps and fails with EEXIST without overwriting.
          await NodeFSP.link(tempPath, input.destPath);
        } catch (linkError) {
          const code =
            typeof linkError === "object" && linkError !== null && "code" in linkError
              ? linkError.code
              : undefined;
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
        const code =
          typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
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

const migrateLegacyManagedRollouts = Effect.fn("CodexHomeLayout.migrateLegacyManagedRollouts")(
  function* (input: {
    readonly fileSystem: FileSystem.FileSystem;
    readonly sharedHomePath: string;
    readonly effectiveHomePath: string;
    readonly modelProvider: string;
  }): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
    const path = yield* Path.Path;
    const platform = yield* HostProcess.Platform;
    const markerPath = path.join(input.effectiveHomePath, LEGACY_ROLLOUT_MIGRATION_MARKER);
    const existingMarker = yield* input.fileSystem.readFileString(markerPath).pipe(
      Effect.map((content) => decodeLegacyRolloutMigrationMarker(content)),
      Effect.orElseSucceed(() => Option.none()),
    );
    if (
      Option.isSome(existingMarker) &&
      samePath(platform, existingMarker.value.sharedHomePath, input.sharedHomePath) &&
      existingMarker.value.modelProvider === input.modelProvider
    ) {
      return;
    }

    const pendingDirs: Array<{ readonly sourceDir: string; readonly destDir: string }> =
      LEGACY_ROLLOUT_SUBDIRECTORIES.map((subdirectory) => ({
        sourceDir: path.join(input.sharedHomePath, subdirectory),
        destDir: path.join(input.effectiveHomePath, subdirectory),
      }));
    let migrationIncomplete = false;

    while (pendingDirs.length > 0) {
      const current = pendingDirs.pop()!;
      const dirEntries = yield* input.fileSystem.readDirectory(current.sourceDir).pipe(
        Effect.catchTags({
          PlatformError: (cause) => {
            if (cause.reason._tag === "NotFound") {
              return Effect.succeed<ReadonlyArray<string>>([]);
            }
            migrationIncomplete = true;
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
          migrationIncomplete = true;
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
            migrationIncomplete = true;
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

        const destOrSiblingExists =
          (yield* input.fileSystem.exists(destEntry).pipe(Effect.orElseSucceed(() => false))) ||
          (yield* input.fileSystem
            .exists(siblingRolloutPath(destEntry))
            .pipe(Effect.orElseSucceed(() => false)));
        if (destOrSiblingExists) continue;

        const metaCheck = yield* checkRolloutModelProvider(sourceEntry, input.modelProvider);
        if (metaCheck._tag === "ReadError") {
          migrationIncomplete = true;
          yield* Effect.logWarning(
            "Could not read legacy Codex rollout metadata during migration; will retry.",
            { path: sourceEntry, cause: metaCheck.cause },
          );
          continue;
        }
        if (metaCheck._tag !== "Match") continue;

        const publishResult = yield* publishMigratedRolloutExclusive({
          fileSystem: input.fileSystem,
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          sourcePath: sourceEntry,
          destPath: destEntry,
          entryName,
        }).pipe(Effect.result);
        if (publishResult._tag === "Failure") {
          migrationIncomplete = true;
          yield* Effect.logWarning(
            "Could not copy legacy Codex rollout during migration; will retry.",
            { sourcePath: sourceEntry, destPath: destEntry, cause: publishResult.failure },
          );
        }
      }
    }

    if (migrationIncomplete) return;

    yield* input.fileSystem
      .writeFileString(
        markerPath,
        encodeLegacyRolloutMigrationMarker({
          version: 1,
          sharedHomePath: input.sharedHomePath,
          modelProvider: input.modelProvider,
        }),
      )
      .pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            new CodexShadowHomeFileSystemError({
              sharedHomePath: input.sharedHomePath,
              effectiveHomePath: input.effectiveHomePath,
              operation: "writeFile",
              path: markerPath,
              cause,
            }),
        }),
      );
  },
);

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
          if (isConfigOverlaySharedEntry(entryName)) {
            entries.add(entryName);
          }
        } else if (!isPrivateEntryName(entryName) && !SHADOW_LOCAL_ENTRY_NAMES.has(entryName)) {
          entries.add(entryName);
        }
      }

      const copiedFilesManifestPath = path.join(effectiveHomePath, SHARED_CONFIG_COPIES_MANIFEST);
      const initialCopiedFiles =
        mode === "configOverlay"
          ? yield* fileSystem.readFileString(copiedFilesManifestPath).pipe(
              Effect.map((content) =>
                Option.getOrElse(decodeSharedConfigCopies(content), () => ({})),
              ),
              Effect.orElseSucceed((): Record<string, SharedConfigCopyEntry> => ({})),
            )
          : {};
      const copiedFiles = new Map<string, SharedConfigCopyEntry>(
        Object.entries(initialCopiedFiles),
      );
      let cleanupMutatedManifest = false;

      yield* Effect.forEach(
        shadowEntryNames,
        (entryName) => {
          if (entryName === "auth.json") return Effect.void;
          if (mode === "configOverlay") {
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
        // Also drop stale manifest entries whose shadow file no longer exists and source is absent.
        for (const entryName of copiedFiles.keys()) {
          if (!entries.has(entryName) && !shadowEntryNames.includes(entryName)) {
            copiedFiles.delete(entryName);
            cleanupMutatedManifest = true;
          }
        }
        if (cleanupMutatedManifest) {
          yield* persistSharedConfigCopiesManifest({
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
              ? {
                  copiedFiles,
                  manifestPath: copiedFilesManifestPath,
                }
              : {}),
          });
        },
        { discard: true },
      );

      if (mode === "configOverlay") {
        const bundledEntryName = path.join(".tmp", BUNDLED_MARKETPLACES_DIR);
        const sharedBundledDir = path.join(layout.sharedHomePath, bundledEntryName);
        const sharedBundledExists = yield* fileSystem
          .exists(sharedBundledDir)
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

        if (layout.modelProvider !== undefined) {
          yield* migrateLegacyManagedRollouts({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            modelProvider: layout.modelProvider,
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

export function codexContinuationIdentity(layout: CodexHomeLayout) {
  return {
    driverKind: ProviderDriverKind.make("codex"),
    continuationKey: layout.continuationKey,
  };
}
