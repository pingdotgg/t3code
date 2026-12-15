import { ProviderDriverKind, type CodexSettings } from "@t3tools/contracts";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as PlatformError from "effect/PlatformError";
import * as Stream from "effect/Stream";
import { parse as parseToml } from "smol-toml";

import { expandHomePath } from "@t3tools/provider-core/server/pathExpansion";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { removeEmptyDirectory } from "../../vcs/removeEmptyDirectory.ts";
import { withWorkspaceLease } from "../../workspace/workspaceLease.ts";

export interface CodexHomeLayout {
  readonly mode: "direct" | "authOverlay";
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string | undefined;
  readonly continuationKey: string;
}

const KNOWN_SHARED_DIRECTORIES = [
  "sessions",
  "archived_sessions",
  "sqlite",
  "shell_snapshots",
  "worktrees",
  "skills",
  "cache",
  "logs",
  "mcp-oauth-locks",
  "thread-writer-locks",
] as const;

// Codex prunes these plugin caches at startup down to what the signed-in account has
// installed, so a shadow that shared them would delete the other accounts' plugins.
const ACCOUNT_PLUGIN_MARKETPLACES = new Set([
  "openai-curated-remote",
  "created-by-me-remote",
  "workspace-directory",
  "workspace-shared-with-me",
  "workspace-shared-with-me-private",
  "workspace-shared-with-me-unlisted",
]);
// Codex moves a staged download into the account's cache, so staging stays beside it.
const SHADOW_PRIVATE_PLUGIN_ENTRIES = new Set(["cache", ".remote-plugin-install-staging"]);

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
  return {
    mode: "authOverlay",
    sharedHomePath,
    effectiveHomePath,
    continuationKey: `codex:home:${sharedHomePath}`,
  };
});

// Codex accepts bundled plugins only from this path under CODEX_HOME. The shared
// config names the original home, so shadow homes must override it through their .tmp link.
const BUNDLED_MARKETPLACE = "openai-bundled";

const quoteCliArg = (value: string) => `"${value.replace(/["\\$`]/g, "\\$&")}"`;

export function codexHomeLaunchArgs(path: Path.Path, layout: CodexHomeLayout, launchArgs: string) {
  const homePath = layout.effectiveHomePath;
  if (layout.mode !== "authOverlay" || homePath === undefined) return launchArgs;
  const source = path.join(homePath, ".tmp", "bundled-marketplaces", BUNDLED_MARKETPLACE);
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
    operation: Schema.Literals(["readLink", "makeDirectory", "readDirectory", "remove", "symlink"]),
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

const ensureSymlink = Effect.fn("CodexHomeLayout.ensureSymlink")(function* (input: {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
  readonly entryName: string;
}): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const target = path.join(input.sharedHomePath, input.entryName);
  const link = path.join(input.effectiveHomePath, input.entryName);
  const state = yield* readLinkState({
    ...input,
    linkPath: link,
  });

  const createLink = input.fileSystem.symlink(target, link).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "symlink",
          path: link,
          targetPath: target,
          entryName: input.entryName,
          cause,
        }),
    }),
  );

  if (state._tag === "NotSymlink") {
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
  if (resolvedExisting !== target) {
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

interface ShadowPluginContext {
  readonly fileSystem: FileSystem.FileSystem;
  readonly sharedHomePath: string;
  readonly effectiveHomePath: string;
}

const readShadowDirectory = (
  input: ShadowPluginContext,
  directoryPath: string,
): Effect.Effect<ReadonlyArray<string>, CodexShadowHomeFileSystemError> =>
  input.fileSystem.readDirectory(directoryPath).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "readDirectory",
          path: directoryPath,
          cause,
        }),
    }),
  );

// Codex creates a plugin directory inside the shadow when the shared home has none yet to
// link to. Renaming a directory never replaces a populated one, and rmdir never removes one,
// so nothing written by another home in the meantime can be lost. Returns true once the
// shadow's directory is gone and the caller may link the shared one in its place.
const moveShadowPluginDirectory = Effect.fn("CodexHomeLayout.moveShadowPluginDirectory")(function* (
  input: ShadowPluginContext & { readonly entryName: string },
): Effect.fn.Return<boolean, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const { fileSystem } = input;
  const sharedDirectory = path.join(input.sharedHomePath, input.entryName);
  const shadowDirectory = path.join(input.effectiveHomePath, input.entryName);
  const moveDirectory = (name: string) =>
    fileSystem.stat(path.join(input.effectiveHomePath, name)).pipe(
      Effect.filterOrFail((info) => info.type === "Directory"),
      Effect.flatMap(() =>
        fileSystem.rename(
          path.join(input.effectiveHomePath, name),
          path.join(input.sharedHomePath, name),
        ),
      ),
      Effect.as(true),
      Effect.orElseSucceed(() => false),
    );

  if (yield* moveDirectory(input.entryName)) return true;
  const sharedIsDirectory = yield* fileSystem.stat(sharedDirectory).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );
  const shadowIsDirectory = yield* fileSystem.stat(shadowDirectory).pipe(
    Effect.map((info) => info.type === "Directory"),
    Effect.orElseSucceed(() => false),
  );
  if (!sharedIsDirectory || !shadowIsDirectory) return false;

  // The shared directory already has entries of its own: merge one level down, and keep
  // local whatever both sides have.
  const childStates = yield* Effect.forEach(
    yield* readShadowDirectory(input, shadowDirectory),
    Effect.fnUntraced(function* (name) {
      const entryName = path.join(input.entryName, name);
      const linkPath = path.join(input.effectiveHomePath, entryName);
      const state = yield* readLinkState({ ...input, entryName, linkPath });
      const shared = state._tag === "NotSymlink" ? yield* moveDirectory(entryName) : true;
      return { linkPath, entryName, shared };
    }),
  );
  if (childStates.every((child) => child.shared)) {
    yield* Effect.forEach(
      childStates,
      (child) => fileSystem.remove(child.linkPath).pipe(Effect.ignore),
      { discard: true },
    );
    const removed = yield* removeEmptyDirectory(shadowDirectory).pipe(
      Effect.orElseSucceed(() => false),
    );
    if (removed) return true;
  }
  yield* Effect.forEach(
    yield* readShadowDirectory(input, sharedDirectory),
    Effect.fnUntraced(function* (name) {
      const entryName = path.join(input.entryName, name);
      const linkPath = path.join(input.effectiveHomePath, entryName);
      const state = yield* readLinkState({ ...input, entryName, linkPath });
      if (state._tag !== "NotSymlink") yield* ensureSymlink({ ...input, entryName });
    }),
    { discard: true },
  );
  return false;
});

const sharePluginEntries = Effect.fn("CodexHomeLayout.sharePluginEntries")(function* (
  input: ShadowPluginContext & {
    readonly directory: string;
    readonly privateNames: ReadonlySet<string>;
  },
): Effect.fn.Return<void, CodexShadowHomeError, Path.Path> {
  const path = yield* Path.Path;
  const shadowDirectory = path.join(input.effectiveHomePath, input.directory);
  yield* input.fileSystem.makeDirectory(shadowDirectory, { recursive: true }).pipe(
    Effect.catchTags({
      PlatformError: (cause) =>
        new CodexShadowHomeFileSystemError({
          sharedHomePath: input.sharedHomePath,
          effectiveHomePath: input.effectiveHomePath,
          operation: "makeDirectory",
          path: shadowDirectory,
          cause,
        }),
    }),
  );
  yield* Effect.forEach(
    input.privateNames,
    (name) => removePrivateSymlink({ ...input, entryName: path.join(input.directory, name) }),
    { discard: true },
  );

  const shadowNames = yield* readShadowDirectory(input, shadowDirectory);
  const sharedNames = new Set(
    yield* readShadowDirectory(input, path.join(input.sharedHomePath, input.directory)),
  );
  for (const name of new Set([...shadowNames, ...sharedNames])) {
    if (input.privateNames.has(name.toLowerCase()) || name === ".DS_Store") continue;
    const entryName = path.join(input.directory, name);
    const linkPath = path.join(input.effectiveHomePath, entryName);
    const state = yield* readLinkState({ ...input, entryName, linkPath });
    const linkable =
      state._tag === "NotSymlink"
        ? yield* moveShadowPluginDirectory({ ...input, entryName })
        : sharedNames.has(name);
    if (linkable) yield* ensureSymlink({ ...input, entryName });
  }
});

export const materializeCodexShadowHome = Effect.fn("materializeCodexShadowHome")(function* (
  layout: CodexHomeLayout,
) {
  if (layout.mode !== "authOverlay") return;
  const effectiveHomePath = layout.effectiveHomePath;
  if (!effectiveHomePath) return;
  if (layout.sharedHomePath === effectiveHomePath) {
    return yield* new CodexShadowHomePathConflictError({
      sharedHomePath: layout.sharedHomePath,
      effectiveHomePath,
    });
  }

  // Setup moves and relinks plugin directories, so two callers must not work on one shadow at once.
  return yield* withWorkspaceLease(
    `codex-shadow-home:${effectiveHomePath}`,
    linkShadowHome(layout, effectiveHomePath),
  );
});

const linkShadowHome = Effect.fn("CodexHomeLayout.linkShadowHome")(function* (
  layout: CodexHomeLayout,
  effectiveHomePath: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;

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
      makeDirectory(path.join(layout.sharedHomePath, "plugins", "cache", BUNDLED_MARKETPLACE)),
      makeDirectory(path.join(layout.sharedHomePath, "plugins", "data")),
      ...KNOWN_SHARED_DIRECTORIES.map((directory) =>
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
  const entries = new Set<string>(KNOWN_SHARED_DIRECTORIES);
  for (const entryName of sharedEntryNames) {
    if (
      entryName.toLowerCase() !== "plugins" &&
      !isPrivateEntryName(entryName) &&
      !SHADOW_LOCAL_ENTRY_NAMES.has(entryName)
    ) {
      entries.add(entryName);
    }
  }

  yield* Effect.forEach(
    shadowEntryNames,
    (entryName) =>
      entryName !== "auth.json" && isPrivateEntryName(entryName)
        ? removePrivateSymlink({
            fileSystem,
            sharedHomePath: layout.sharedHomePath,
            effectiveHomePath,
            entryName,
          })
        : Effect.void,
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
      });
    },
    { discard: true },
  );

  const context = { fileSystem, sharedHomePath: layout.sharedHomePath, effectiveHomePath };
  // Older shadows linked all of plugins. Unlinking leaves the shared directory as it is.
  yield* removePrivateSymlink({ ...context, entryName: "plugins" });
  yield* sharePluginEntries({
    ...context,
    directory: "plugins",
    privateNames: SHADOW_PRIVATE_PLUGIN_ENTRIES,
  });
  // Codex creates a marketplace's cache on the first install. Creating it in the shared home
  // first means that install lands there through the link instead of staying in one shadow.
  const configuredMarketplaces = yield* fileSystem
    .readFileString(path.join(layout.sharedHomePath, "config.toml"))
    .pipe(
      Effect.flatMap((text) =>
        Effect.try({
          try: () => parseToml(text).marketplaces,
          catch: () => "invalid-config" as const,
        }),
      ),
      Effect.map((tables) =>
        typeof tables === "object" && tables !== null && !Array.isArray(tables)
          ? Object.keys(tables)
          : [],
      ),
      Effect.orElseSucceed((): ReadonlyArray<string> => []),
    );
  yield* Effect.forEach(
    configuredMarketplaces,
    (name) =>
      /^[a-zA-Z0-9_-]+$/.test(name) && !ACCOUNT_PLUGIN_MARKETPLACES.has(name.toLowerCase())
        ? makeDirectory(path.join(layout.sharedHomePath, "plugins", "cache", name))
        : Effect.void,
    { discard: true },
  );
  yield* sharePluginEntries({
    ...context,
    directory: path.join("plugins", "cache"),
    privateNames: ACCOUNT_PLUGIN_MARKETPLACES,
  });

  yield* ensureShadowAuthIsPrivate(context);
});

// Codex creates a new marketplace's cache inside whichever home installs from it first, and
// rewrites config.toml when a marketplace is added and after each install. Setting the shadow
// up again on those writes links the new cache before its first install and shares one that
// was made in the shadow anyway, without waiting for a restart.
export const watchCodexShadowHome = Effect.fn("watchCodexShadowHome")(function* (
  layout: CodexHomeLayout,
  onRefreshed: Effect.Effect<void> = Effect.void,
) {
  if (layout.mode !== "authOverlay" || layout.effectiveHomePath === undefined) return;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const watching = yield* Deferred.make<void>();
  const markWatching = () => Deferred.doneUnsafe(watching, Exit.void);
  yield* fileSystem.watch(layout.sharedHomePath, { onReady: markWatching }).pipe(
    Stream.filter((event) => path.basename(event.path) === "config.toml"),
    Stream.runForEach(() =>
      materializeCodexShadowHome(layout).pipe(
        Effect.catch((cause) =>
          Effect.logWarning("Could not refresh the Codex shadow home.", { cause }),
        ),
        Effect.andThen(onRefreshed),
      ),
    ),
    Effect.catch((cause) =>
      Effect.logWarning("Could not watch the Codex home for new marketplaces.", { cause }),
    ),
    Effect.ensuring(Effect.sync(markWatching)),
    Effect.forkScoped,
  );
  yield* Deferred.await(watching);
});

export function codexContinuationIdentity(layout: CodexHomeLayout) {
  return {
    driverKind: ProviderDriverKind.make("codex"),
    continuationKey: layout.continuationKey,
  };
}
