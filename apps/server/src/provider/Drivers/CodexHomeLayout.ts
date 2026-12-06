// @effect-diagnostics-next-line nodeBuiltinImport:off - Effect's symlink has no type argument, Windows needs junctions without elevation, and bounded first-line reads use a file handle.
import * as NodeFSP from "node:fs/promises";
import { ProviderDriverKind, type CodexSettings } from "@t3tools/contracts";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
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
const ROLLOUT_HEADER_BYTES = 64 * 1024;

const SharedConfigCopiesSchema = Schema.fromJsonString(Schema.Record(Schema.String, Schema.String));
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

const RolloutSessionMetaLineSchema = Schema.fromJsonString(
  Schema.Struct({
    type: Schema.Literal("session_meta"),
    payload: Schema.Struct({
      model_provider: Schema.String,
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

const ensureSymlink = Effect.fn("CodexHomeLayout.ensureSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
  readonly mode: "authOverlay" | "configOverlay";
  readonly copiedFiles?: Map<string, string>;
  readonly onCopiedFilesMutated?: () => void;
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

  const syncCopiedFile = Effect.gen(function* () {
    const source = yield* input.fileSystem
      .readFileString(target)
      .pipe(Effect.mapError((cause) => fsError("readFile", target, cause)));
    const copiedFiles = input.copiedFiles;
    const previous = copiedFiles?.get(input.entryName);
    if (previous !== undefined) {
      const current = yield* input.fileSystem
        .readFileString(link)
        .pipe(Effect.mapError((cause) => fsError("readFile", link, cause)));
      // Keep local edits to a copied file untouched; refresh unmodified copies from sharedHome.
      if (current !== previous) return;
      if (current === source) return;
    }
    yield* input.fileSystem
      .writeFileString(link, source)
      .pipe(Effect.mapError((cause) => fsError("writeFile", link, cause, target)));
    copiedFiles?.set(input.entryName, source);
    input.onCopiedFilesMutated?.();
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

const readFirstLine = (filePath: string) =>
  Effect.promise(async () => {
    try {
      const handle = await NodeFSP.open(filePath, "r");
      try {
        const buffer = Buffer.allocUnsafe(ROLLOUT_HEADER_BYTES);
        const { bytesRead } = await handle.read(buffer, 0, buffer.length, 0);
        const chunk = buffer.toString("utf8", 0, bytesRead);
        const newlineIndex = chunk.indexOf("\n");
        return (newlineIndex === -1 ? chunk : chunk.slice(0, newlineIndex)).trim();
      } finally {
        await handle.close();
      }
    } catch {
      return "";
    }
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

    while (pendingDirs.length > 0) {
      const current = pendingDirs.pop()!;
      const dirEntries = yield* input.fileSystem.readDirectory(current.sourceDir).pipe(
        Effect.catchTags({
          PlatformError: (cause) =>
            cause.reason._tag === "NotFound"
              ? Effect.succeed<ReadonlyArray<string>>([])
              : Effect.logWarning(
                  "Could not read legacy Codex sessions directory during migration.",
                  { path: current.sourceDir, cause },
                ).pipe(Effect.as<ReadonlyArray<string>>([])),
        }),
      );
      for (const entryName of dirEntries) {
        const sourceEntry = path.join(current.sourceDir, entryName);
        const destEntry = path.join(current.destDir, entryName);
        const linkState = yield* readLinkState({
          fileSystem: input.fileSystem,
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          entryName,
          linkPath: sourceEntry,
        }).pipe(Effect.orElseSucceed((): LinkState => ({ _tag: "Missing" })));
        if (linkState._tag !== "NotSymlink") continue;
        const info = yield* input.fileSystem
          .stat(sourceEntry)
          .pipe(Effect.orElseSucceed(() => undefined));
        if (info === undefined) continue;
        if (info.type === "Directory") {
          pendingDirs.push({ sourceDir: sourceEntry, destDir: destEntry });
          continue;
        }
        if (info.type !== "File" || !entryName.endsWith(".jsonl")) continue;
        const firstLine = yield* readFirstLine(sourceEntry);
        if (firstLine.length === 0) continue;
        const meta = decodeRolloutSessionMetaLine(firstLine);
        if (Option.isNone(meta) || meta.value.payload.model_provider !== input.modelProvider) {
          continue;
        }
        const destExists = yield* input.fileSystem
          .exists(destEntry)
          .pipe(Effect.orElseSucceed(() => false));
        if (destExists) continue;
        yield* input.fileSystem.makeDirectory(path.dirname(destEntry), { recursive: true }).pipe(
          Effect.catchTags({
            PlatformError: (cause) =>
              new CodexShadowHomeFileSystemError({
                sharedHomePath: input.sharedHomePath,
                effectiveHomePath: input.effectiveHomePath,
                operation: "makeDirectory",
                path: path.dirname(destEntry),
                cause,
              }),
          }),
        );
        yield* input.fileSystem.copyFile(sourceEntry, destEntry).pipe(
          Effect.catchTags({
            PlatformError: (cause) =>
              cause.reason._tag === "NotFound" || isAlreadyExistsError(cause)
                ? Effect.void
                : new CodexShadowHomeFileSystemError({
                    sharedHomePath: input.sharedHomePath,
                    effectiveHomePath: input.effectiveHomePath,
                    operation: "copyFile",
                    path: destEntry,
                    targetPath: sourceEntry,
                    entryName,
                    cause,
                  }),
          }),
        );
      }
    }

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
  const mode = layout.mode;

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
          Effect.map((content) => Option.getOrElse(decodeSharedConfigCopies(content), () => ({}))),
          Effect.orElseSucceed((): Record<string, string> => ({})),
        )
      : {};
  const copiedFiles = new Map<string, string>(Object.entries(initialCopiedFiles));
  let copiedFilesMutated = false;

  yield* Effect.forEach(
    shadowEntryNames,
    (entryName) => {
      if (entryName === "auth.json") return Effect.void;
      if (mode === "configOverlay") {
        if (entries.has(entryName)) return Effect.void;
        if (copiedFiles.has(entryName)) {
          const copiedPath = path.join(effectiveHomePath, entryName);
          const previous = copiedFiles.get(entryName);
          return fileSystem.readFileString(copiedPath).pipe(
            Effect.flatMap((current) =>
              current === previous ? fileSystem.remove(copiedPath) : Effect.void,
            ),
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
            Effect.tap(() =>
              Effect.sync(() => {
                copiedFiles.delete(entryName);
                copiedFilesMutated = true;
              }),
            ),
          );
        }
        return removeStaleSharedSymlink({
          fileSystem,
          sharedHomePath: layout.sharedHomePath,
          effectiveHomePath,
          entryName,
          removePrivate: isPrivateEntryName(entryName),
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
              onCopiedFilesMutated: () => {
                copiedFilesMutated = true;
              },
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

    if (copiedFilesMutated) {
      if (copiedFiles.size === 0) {
        yield* fileSystem.remove(copiedFilesManifestPath).pipe(
          Effect.catchTags({
            PlatformError: (cause) =>
              cause.reason._tag === "NotFound"
                ? Effect.void
                : new CodexShadowHomeFileSystemError({
                    sharedHomePath: layout.sharedHomePath,
                    effectiveHomePath,
                    operation: "remove",
                    path: copiedFilesManifestPath,
                    cause,
                  }),
          }),
        );
      } else {
        yield* fileSystem
          .writeFileString(
            copiedFilesManifestPath,
            encodeSharedConfigCopies(Object.fromEntries(copiedFiles)),
          )
          .pipe(
            Effect.catchTags({
              PlatformError: (cause) =>
                new CodexShadowHomeFileSystemError({
                  sharedHomePath: layout.sharedHomePath,
                  effectiveHomePath,
                  operation: "writeFile",
                  path: copiedFilesManifestPath,
                  cause,
                }),
            }),
          );
      }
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
});

export function codexContinuationIdentity(layout: CodexHomeLayout) {
  return {
    driverKind: ProviderDriverKind.make("codex"),
    continuationKey: layout.continuationKey,
  };
}
