import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import * as DesktopLiveBuild from "./DesktopLiveBuild.ts";

const build = (id: string): DesktopLiveBuild.LiveBuildRecord => ({
  id,
  createdAt: "2026-11-30T10:00:00.000Z",
  sourceCommit: "abc123def456",
  sourceDirty: false,
  serverHash: `server-${id}`,
  clientHash: `client-${id}`,
});

const writeFile = Effect.fn("writeFile")(function* (filePath: string, contents: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fileSystem.writeFileString(filePath, contents);
});

/** A packaged app under `base`, with the bundle's server entry and its package metadata. */
const writeApp = Effect.fn("writeApp")(function* (
  base: string,
  metadata: Record<string, string> = {
    t3codeLiveBuildSource: "/source",
    t3codeLiveBuildShellId: "shell-a",
    t3codeCommitHash: "0123456789ab",
  },
) {
  const path = yield* Path.Path;
  yield* writeFile(path.join(base, "app", "package.json"), JSON.stringify(metadata));
  yield* writeFile(path.join(base, "app", "apps", "server", "dist", "bin.mjs"), "bundled");
});

/** One launch of the app: every use reads the active build from disk again. */
const launch = <A, E, R>(
  base: string,
  use: (liveBuild: DesktopLiveBuild.DesktopLiveBuild["Service"]) => Effect.Effect<A, E, R>,
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    return yield* Effect.gen(function* () {
      return yield* use(yield* DesktopLiveBuild.DesktopLiveBuild);
    }).pipe(
      Effect.provide(
        DesktopLiveBuild.layer.pipe(
          Layer.provide(
            DesktopEnvironment.layer({
              dirname: "/repo/apps/desktop/dist-electron",
              homeDirectory: base,
              platform: "darwin",
              processArch: "arm64",
              appVersion: "1.2.3",
              appPath: path.join(base, "app"),
              isPackaged: true,
              resourcesPath: "/missing/resources",
              runningUnderArm64Translation: false,
            }).pipe(
              Layer.provide(
                Layer.mergeAll(
                  NodeServices.layer,
                  DesktopConfig.layerTest({ T3CODE_HOME: path.join(base, "home") }),
                ),
              ),
            ),
          ),
        ),
      ),
    );
  });

const withApp = <A, E>(
  test: (base: string) => Effect.Effect<A, E, FileSystem.FileSystem | Path.Path>,
) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    return yield* test(yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-live-build-" }));
  }).pipe(Effect.scoped, Effect.provide(NodeServices.layer));

/** Activates `record` the way an upgrade does: its server entry is staged first. */
const stageAndActivate = (
  liveBuild: DesktopLiveBuild.DesktopLiveBuild["Service"],
  record: DesktopLiveBuild.LiveBuildRecord,
) =>
  Effect.gen(function* () {
    const path = yield* Path.Path;
    yield* writeFile(path.join(liveBuild.stagedServerDistDir(record.id), "bin.mjs"), "staged");
    yield* liveBuild.activate(record);
  });

describe("DesktopLiveBuild", () => {
  it.effect("offers no source checkout when packaging recorded none", () =>
    withApp((base) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        yield* writeApp(base, { t3codeCommitHash: "0123456789ab" });
        const liveBuild = yield* launch(base, Effect.succeed);

        assert.isTrue(Option.isNone(liveBuild.sourceRoot));
        assert.strictEqual(
          yield* liveBuild.backendEntryPath,
          path.join(base, "app", "apps", "server", "dist", "bin.mjs"),
        );
      }),
    ),
  );

  it.effect("runs the active build, and still does after the app restarts", () =>
    withApp((base) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        yield* writeApp(base);
        const staged = yield* launch(base, (liveBuild) =>
          Effect.gen(function* () {
            assert.deepStrictEqual(liveBuild.sourceRoot, Option.some("/source"));
            assert.deepStrictEqual(liveBuild.shellCommit, Option.some("0123456789ab"));
            yield* stageAndActivate(liveBuild, build("one"));
            return liveBuild.stagedServerDistDir("one");
          }),
        );

        const relaunched = yield* launch(base, Effect.succeed);
        assert.deepStrictEqual(yield* relaunched.active, Option.some(build("one")));
        assert.strictEqual(yield* relaunched.backendEntryPath, path.join(staged, "bin.mjs"));
        assert.strictEqual(yield* relaunched.clientAssetsDir, path.join(staged, "client"));
        assert.deepStrictEqual(
          relaunched.stagedBuildIdOf(path.join(staged, "bin.mjs")),
          Option.some("one"),
        );
        assert.isTrue(Option.isNone(relaunched.stagedBuildIdOf(relaunched.bundledServerDistDir)));
      }),
    ),
  );

  it.effect("starts from its own bundle after a reinstall", () =>
    withApp((base) =>
      Effect.gen(function* () {
        yield* writeApp(base);
        yield* launch(base, (liveBuild) => stageAndActivate(liveBuild, build("one")));
        yield* writeApp(base, {
          t3codeLiveBuildSource: "/source",
          t3codeLiveBuildShellId: "shell-b",
        });

        const reinstalled = yield* launch(base, Effect.succeed);
        assert.isTrue(Option.isNone(yield* reinstalled.active));
        assert.strictEqual(yield* reinstalled.serverDistDir, reinstalled.bundledServerDistDir);
        // The dropped choice does not come back with the first install's shell id.
        yield* writeApp(base);
        assert.isTrue(Option.isNone(yield* (yield* launch(base, Effect.succeed)).active));
      }),
    ),
  );

  it.effect("uses the bundle when the active build's server entry is gone", () =>
    withApp((base) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        yield* writeApp(base);
        const stagedDir = yield* launch(base, (liveBuild) =>
          stageAndActivate(liveBuild, build("one")).pipe(
            Effect.as(liveBuild.stagedBuildDir("one")),
          ),
        );
        yield* fileSystem.remove(stagedDir, { recursive: true });

        assert.isTrue(Option.isNone(yield* (yield* launch(base, Effect.succeed)).active));
      }),
    ),
  );

  it.effect("returns to the build that ran before when the active one is rejected", () =>
    withApp((base) =>
      Effect.gen(function* () {
        yield* writeApp(base);
        yield* launch(base, (liveBuild) =>
          Effect.gen(function* () {
            assert.isFalse(yield* liveBuild.rejectActive("nothing is active"));
            assert.isTrue(Option.isNone(yield* liveBuild.rejection));

            yield* stageAndActivate(liveBuild, build("one"));
            yield* stageAndActivate(liveBuild, build("two"));
            // Activating the active build again does not make it its own fallback.
            yield* liveBuild.activate(build("two"));
            assert.deepStrictEqual(yield* liveBuild.previous, Option.some(build("one")));

            assert.isTrue(yield* liveBuild.rejectActive("exited with code 1"));
            assert.deepStrictEqual(yield* liveBuild.active, Option.some(build("one")));
            assert.deepStrictEqual(yield* liveBuild.rejection, Option.some("exited with code 1"));
          }),
        );

        // The return holds across a restart of the app, and after it only the bundle is left.
        const relaunched = yield* launch(base, Effect.succeed);
        assert.deepStrictEqual(yield* relaunched.active, Option.some(build("one")));
        assert.isTrue(yield* relaunched.rejectActive("exited with code 1"));
        assert.isTrue(Option.isNone(yield* relaunched.active));
        assert.strictEqual(yield* relaunched.serverDistDir, relaunched.bundledServerDistDir);
        assert.isTrue(Option.isNone(yield* (yield* launch(base, Effect.succeed)).active));
      }),
    ),
  );

  it.effect("returns to the bundle when the build that ran before is gone", () =>
    withApp((base) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        yield* writeApp(base);
        yield* launch(base, (liveBuild) =>
          Effect.gen(function* () {
            yield* stageAndActivate(liveBuild, build("one"));
            yield* stageAndActivate(liveBuild, build("two"));
            yield* fileSystem.remove(liveBuild.stagedBuildDir("one"), { recursive: true });

            assert.isTrue(yield* liveBuild.rejectActive("exited with code 1"));
            assert.isTrue(Option.isNone(yield* liveBuild.active));

            // The next build to activate starts with a clean record.
            yield* stageAndActivate(liveBuild, build("three"));
            assert.isTrue(Option.isNone(yield* liveBuild.rejection));
            assert.isTrue(Option.isNone(yield* liveBuild.previous));
          }),
        );
      }),
    ),
  );

  it.effect("prunes every staged build it is not told to keep", () =>
    withApp((base) =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        yield* writeApp(base);
        const buildsDir = yield* launch(base, (liveBuild) =>
          Effect.gen(function* () {
            yield* liveBuild.prune([]);
            for (const id of ["one", "two", "three"]) {
              yield* stageAndActivate(liveBuild, build(id));
            }
            yield* liveBuild.prune(["two", "three"]);
            return path.dirname(liveBuild.stagedBuildDir("one"));
          }),
        );

        assert.deepStrictEqual((yield* fileSystem.readDirectory(buildsDir)).toSorted(), [
          "three",
          "two",
        ]);
      }),
    ),
  );

  it.effect("tells a client-only change from a server change", () =>
    withApp((base) =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const dist = path.join(base, "dist");
        const client = path.join(dist, "client");
        yield* writeFile(path.join(dist, "bin.mjs"), "server");
        yield* writeFile(path.join(dist, "chunks", "a.mjs"), "chunk");
        yield* writeFile(path.join(client, "index.html"), "<script src=/assets/app-1.js>");
        yield* writeFile(path.join(client, "assets", "app-1.js"), "client");
        const server = yield* DesktopLiveBuild.hashServerDist(dist);
        const web = yield* DesktopLiveBuild.hashClientDist(client);

        // Source maps and the client leave the server hash alone.
        yield* writeFile(path.join(dist, "bin.mjs.map"), "map");
        yield* writeFile(path.join(client, "index.html"), "<script src=/assets/app-2.js>");
        yield* writeFile(path.join(client, "assets", "app-2.js"), "client");
        assert.strictEqual(yield* DesktopLiveBuild.hashServerDist(dist), server);
        assert.notStrictEqual(yield* DesktopLiveBuild.hashClientDist(client), web);

        yield* writeFile(path.join(dist, "chunks", "a.mjs"), "changed");
        assert.notStrictEqual(yield* DesktopLiveBuild.hashServerDist(dist), server);
      }),
    ),
  );
});
