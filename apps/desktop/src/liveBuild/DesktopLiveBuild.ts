// @effect-diagnostics nodeBuiltinImport:off -- Content hashes tell a client-only build from a server change.
import * as NodeCrypto from "node:crypto";

import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import type * as PlatformError from "effect/PlatformError";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";

const { logInfo, logWarning } = makeComponentLogger("desktop-live-build");

/** A build of the source checkout, staged outside the app bundle. */
export const LiveBuildRecord = Schema.Struct({
  id: Schema.String,
  createdAt: Schema.String,
  sourceCommit: Schema.NullOr(Schema.String),
  sourceDirty: Schema.Boolean,
  serverHash: Schema.String,
  clientHash: Schema.String,
});
export type LiveBuildRecord = typeof LiveBuildRecord.Type;

// A staged build belongs to the shell that made it: a reinstalled app starts from its own bundle.
// `previous` is the build that ran before `build`, kept for when `build` cannot start.
const ActiveBuildFile = Schema.fromJsonString(
  Schema.Struct({
    shellId: Schema.String,
    build: LiveBuildRecord,
    previous: Schema.optional(LiveBuildRecord),
  }),
);
const decodeActiveBuildFile = Schema.decodeEffect(ActiveBuildFile);
const encodeActiveBuildFile = Schema.encodeEffect(ActiveBuildFile);

// Written by scripts/build-desktop-artifact.ts when T3CODE_DESKTOP_LIVE_BUILD is set.
const ShellPackageMetadata = Schema.fromJsonString(
  Schema.Struct({
    t3codeCommitHash: Schema.optional(Schema.String),
    t3codeLiveBuildSource: Schema.optional(Schema.String),
    t3codeLiveBuildShellId: Schema.optional(Schema.String),
  }),
);
const decodeShellPackageMetadata = Schema.decodeEffect(ShellPackageMetadata);

const SERVER_DIST_SEGMENTS = ["apps", "server", "dist"] as const;
const HASH_LENGTH = 16;

export class DesktopLiveBuild extends Context.Service<
  DesktopLiveBuild,
  {
    /** The source checkout this app was packaged from, when packaging recorded one. */
    readonly sourceRoot: Option.Option<string>;
    /** The commit this app's own shell was packaged from. */
    readonly shellCommit: Option.Option<string>;
    readonly bundledServerDistDir: string;
    /** Where the build `id` is staged: its root, and the server dist inside it. */
    readonly stagedBuildDir: (id: string) => string;
    readonly stagedServerDistDir: (id: string) => string;
    /** The staged build that owns `entryPath`, when it is inside one. */
    readonly stagedBuildIdOf: (entryPath: string) => Option.Option<string>;
    readonly active: Effect.Effect<Option.Option<LiveBuildRecord>>;
    /** The build that ran before the active one, which `rejectActive` returns to. */
    readonly previous: Effect.Effect<Option.Option<LiveBuildRecord>>;
    /** The server dist the backend and the window load now: the active build's, else the bundled. */
    readonly serverDistDir: Effect.Effect<string>;
    readonly backendEntryPath: Effect.Effect<string>;
    readonly clientAssetsDir: Effect.Effect<string>;
    readonly activate: (build: LiveBuildRecord) => Effect.Effect<void, PlatformError.PlatformError>;
    readonly deactivate: Effect.Effect<void>;
    /**
     * For a backend that cannot start: returns to the build that ran before, else to the bundled
     * copy. True when a build was active.
     */
    readonly rejectActive: (reason: string) => Effect.Effect<boolean>;
    /** Why the last active build was dropped, until another one activates. */
    readonly rejection: Effect.Effect<Option.Option<string>>;
    /** Deletes every staged build except `keep`. */
    readonly prune: (keep: ReadonlyArray<string>) => Effect.Effect<void>;
  }
>()("@t3tools/desktop/liveBuild/DesktopLiveBuild") {}

const byName = (left: { readonly name: string }, right: { readonly name: string }) =>
  left.name < right.name ? -1 : left.name > right.name ? 1 : 0;

/** The content hash of one file's bytes. */
export const hashBytes = (data: Uint8Array) =>
  NodeCrypto.createHash("sha256").update(data).digest("hex").slice(0, HASH_LENGTH);

/** Hashes the server half of a server dist: everything but `client/` and source maps. */
export const hashServerDist = Effect.fn("desktop.liveBuild.hashServerDist")(function* (
  distDir: string,
): Effect.fn.Return<string, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hash = NodeCrypto.createHash("sha256");
  const visit: (
    directory: string,
    prefix: string,
  ) => Effect.Effect<void, PlatformError.PlatformError> = Effect.fn(
    "desktop.liveBuild.hashServerDist.visit",
  )(function* (directory: string, prefix: string) {
    const entries = (yield* fileSystem.readDirectoryEntries(directory)).toSorted(byName);
    for (const entry of entries) {
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      if (relative === "client" || entry.name.endsWith(".map")) continue;
      const absolute = path.join(directory, entry.name);
      if (entry.type === "Directory") {
        yield* visit(absolute, relative);
      } else if (entry.type === "File") {
        hash.update(`${relative}\0`);
        hash.update(yield* fileSystem.readFile(absolute));
      }
    }
  });
  yield* visit(distDir, "");
  return hash.digest("hex").slice(0, HASH_LENGTH);
});

/**
 * Hashes the client half: `index.html` and the name and size of every other file. Vite names
 * its output by content, so a changed chunk shows up as a changed name.
 */
export const hashClientDist = Effect.fn("desktop.liveBuild.hashClientDist")(function* (
  clientDir: string,
): Effect.fn.Return<string, PlatformError.PlatformError, FileSystem.FileSystem | Path.Path> {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const hash = NodeCrypto.createHash("sha256");
  hash.update(yield* fileSystem.readFile(path.join(clientDir, "index.html")));
  const visit: (
    directory: string,
    prefix: string,
  ) => Effect.Effect<void, PlatformError.PlatformError> = Effect.fn(
    "desktop.liveBuild.hashClientDist.visit",
  )(function* (directory: string, prefix: string) {
    const entries = (yield* fileSystem.readDirectoryEntries(directory)).toSorted(byName);
    for (const entry of entries) {
      if (entry.name.endsWith(".map")) continue;
      const relative = prefix === "" ? entry.name : `${prefix}/${entry.name}`;
      const absolute = path.join(directory, entry.name);
      if (entry.type === "Directory") {
        yield* visit(absolute, relative);
      } else if (entry.type === "File") {
        const info = yield* fileSystem.stat(absolute);
        hash.update(`${relative}\0${info.size}\0`);
      }
    }
  });
  yield* visit(clientDir, "");
  return hash.digest("hex").slice(0, HASH_LENGTH);
});

/** @public */
export const make = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const fileSystem = yield* FileSystem.FileSystem;
  const path = environment.path;
  const rootDir = path.join(environment.stateDir, "live-build");
  const buildsDir = path.join(rootDir, "builds");
  const activeFilePath = path.join(rootDir, "active.json");
  const bundledServerDistDir = path.dirname(environment.backendEntryPath);
  const stagedBuildDir = (id: string) => path.join(buildsDir, id);
  const stagedServerDistDir = (id: string) => path.join(buildsDir, id, ...SERVER_DIST_SEGMENTS);

  // Only a packaged app has a bundle to stand in for; development already runs from source.
  const metadata = environment.isPackaged
    ? yield* fileSystem
        .readFileString(path.join(environment.appRoot, "package.json"))
        .pipe(Effect.flatMap(decodeShellPackageMetadata), Effect.option)
    : Option.none();
  const sourceRoot = Option.flatMap(metadata, (value) =>
    Option.fromNullishOr(value.t3codeLiveBuildSource?.trim() || undefined),
  );
  const shellCommit = Option.flatMap(metadata, (value) =>
    Option.fromNullishOr(value.t3codeCommitHash?.trim() || undefined),
  );
  const shellId = Option.flatMap(metadata, (value) =>
    Option.fromNullishOr(value.t3codeLiveBuildShellId),
  ).pipe(Option.getOrElse(() => environment.appVersion));

  const removeActiveFile = fileSystem.remove(activeFilePath, { force: true }).pipe(Effect.ignore);
  const hasServerEntry = (build: LiveBuildRecord) =>
    fileSystem
      .exists(path.join(stagedServerDistDir(build.id), "bin.mjs"))
      .pipe(Effect.orElseSucceed(() => false));

  interface Choice {
    readonly active: Option.Option<LiveBuildRecord>;
    readonly previous: Option.Option<LiveBuildRecord>;
  }
  const bundled: Choice = { active: Option.none(), previous: Option.none() };

  const loadChoice = Effect.gen(function* () {
    if (Option.isNone(sourceRoot)) return bundled;
    const saved = yield* fileSystem
      .readFileString(activeFilePath)
      .pipe(Effect.flatMap(decodeActiveBuildFile), Effect.option);
    if (Option.isNone(saved)) return bundled;
    const { build } = saved.value;
    if (saved.value.shellId !== shellId) {
      yield* logInfo("dropping a live build staged by another install of the app", {
        buildId: build.id,
      });
      yield* removeActiveFile;
      return bundled;
    }
    if (!(yield* hasServerEntry(build))) {
      yield* logWarning("the active live build is missing its server entry; using the bundle", {
        buildId: build.id,
      });
      yield* removeActiveFile;
      return bundled;
    }
    return {
      active: Option.some(build),
      previous: Option.fromNullishOr(saved.value.previous),
    } satisfies Choice;
  });

  const choiceRef = yield* Ref.make<Choice>(yield* loadChoice);
  const rejectionRef = yield* Ref.make(Option.none<string>());

  const saveChoice = Effect.fn("desktop.liveBuild.saveChoice")(function* (
    build: LiveBuildRecord,
    previous: Option.Option<LiveBuildRecord>,
  ) {
    // Rename, so a crash mid-write leaves the previous choice and not half a file.
    const temporaryPath = `${activeFilePath}.tmp`;
    yield* fileSystem.makeDirectory(rootDir, { recursive: true });
    yield* fileSystem.writeFileString(
      temporaryPath,
      yield* encodeActiveBuildFile({
        shellId,
        build,
        previous: Option.getOrUndefined(previous),
      }).pipe(Effect.orDie),
    );
    yield* fileSystem.rename(temporaryPath, activeFilePath);
    yield* Ref.set(choiceRef, { active: Option.some(build), previous });
  });

  const active = Ref.get(choiceRef).pipe(Effect.map((choice) => choice.active));
  const serverDistDir = active.pipe(
    Effect.map(
      Option.match({
        onNone: () => bundledServerDistDir,
        onSome: (build) => stagedServerDistDir(build.id),
      }),
    ),
  );

  const deactivate = Ref.set(choiceRef, bundled).pipe(Effect.andThen(removeActiveFile));

  return DesktopLiveBuild.of({
    sourceRoot,
    shellCommit,
    bundledServerDistDir,
    stagedBuildDir,
    stagedServerDistDir,
    stagedBuildIdOf: (entryPath) => {
      const relative = path.relative(buildsDir, entryPath);
      if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) {
        return Option.none();
      }
      return Option.fromNullishOr(relative.split(path.sep)[0] || undefined);
    },
    active,
    previous: Ref.get(choiceRef).pipe(Effect.map((choice) => choice.previous)),
    serverDistDir,
    backendEntryPath: serverDistDir.pipe(
      Effect.map((directory) => path.join(directory, "bin.mjs")),
    ),
    clientAssetsDir: serverDistDir.pipe(Effect.map((directory) => path.join(directory, "client"))),
    activate: Effect.fn("desktop.liveBuild.activate")(function* (build) {
      const current = yield* Ref.get(choiceRef);
      // Activating the active build again keeps the fallback it already had.
      const previous = Option.exists(current.active, (value) => value.id === build.id)
        ? current.previous
        : current.active;
      yield* saveChoice(build, previous);
      yield* Ref.set(rejectionRef, Option.none());
      yield* logInfo("live build activated", { buildId: build.id });
    }),
    deactivate,
    rejectActive: Effect.fn("desktop.liveBuild.rejectActive")(function* (reason) {
      const { active: rejected, previous } = yield* Ref.get(choiceRef);
      if (Option.isNone(rejected)) return false;
      const restored =
        Option.isSome(previous) &&
        (yield* hasServerEntry(previous.value)) &&
        (yield* saveChoice(previous.value, Option.none()).pipe(
          Effect.as(true),
          Effect.orElseSucceed(() => false),
        ));
      if (!restored) yield* deactivate;
      yield* Ref.set(rejectionRef, Option.some(reason));
      yield* logWarning("live build could not start", {
        buildId: rejected.value.id,
        returnedTo: restored ? "the build that ran before it" : "the bundled copy",
        reason,
      });
      return true;
    }),
    rejection: Ref.get(rejectionRef),
    prune: Effect.fn("desktop.liveBuild.prune")(function* (keep) {
      const entries = yield* fileSystem
        .readDirectory(buildsDir)
        .pipe(Effect.orElseSucceed(() => [] as ReadonlyArray<string>));
      yield* Effect.forEach(
        entries.filter((entry) => !keep.includes(entry)),
        (entry) =>
          fileSystem
            .remove(path.join(buildsDir, entry), { recursive: true, force: true })
            .pipe(Effect.ignore),
        { discard: true },
      );
    }),
  });
});

export const layer = Layer.effect(DesktopLiveBuild, make);

/** An app with no source checkout: it only ever runs its bundled copy. */
export const layerTest = (overrides: Partial<DesktopLiveBuild["Service"]> = {}) =>
  Layer.succeed(
    DesktopLiveBuild,
    DesktopLiveBuild.of({
      sourceRoot: Option.none(),
      shellCommit: Option.none(),
      bundledServerDistDir: "/bundled/apps/server/dist",
      stagedBuildDir: (id) => `/live-build/builds/${id}`,
      stagedServerDistDir: (id) => `/live-build/builds/${id}/apps/server/dist`,
      stagedBuildIdOf: () => Option.none(),
      active: Effect.succeedNone,
      previous: Effect.succeedNone,
      serverDistDir: Effect.succeed("/bundled/apps/server/dist"),
      backendEntryPath: Effect.succeed("/bundled/apps/server/dist/bin.mjs"),
      clientAssetsDir: Effect.succeed("/bundled/apps/server/dist/client"),
      activate: Effect.fn("DesktopLiveBuild.activate")(function () {
        return Effect.void;
      }),
      deactivate: Effect.void,
      rejectActive: Effect.fn("DesktopLiveBuild.rejectActive")(function () {
        return Effect.succeed(false);
      }),
      rejection: Effect.succeedNone,
      prune: Effect.fn("DesktopLiveBuild.prune")(function () {
        return Effect.void;
      }),
      ...overrides,
    }),
  );
