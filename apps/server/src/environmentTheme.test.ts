import { EnvironmentThemeFile, ServerSettingsError } from "@t3tools/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as Stream from "effect/Stream";

import * as ServerConfig from "./config.ts";
import * as EnvironmentTheme from "./environmentTheme.ts";
import { ServerSettingsService } from "./serverSettings.ts";

const encodeThemeFile = Schema.encodeSync(Schema.fromJsonString(EnvironmentThemeFile));

const NIGHTFALL_THEME: EnvironmentThemeFile = {
  name: "Nightfall",
  appearance: "dark",
  canvas: "#1a1b26",
  accent: "#7aa2f7",
};

const SHARED_THEME: EnvironmentThemeFile = {
  version: 1,
  name: "Shared Light",
  appearance: "light",
  colors: { canvas: "#eff1f5", accent: "#1e66f5" },
};

/** The settings mock refuses to make this theme the default, as a managed policy can. */
const REFUSED_THEME_ID = "refused";

const withEnvironmentThemes = <A, E>(
  seeds: Readonly<Record<string, string>>,
  body: Effect.Effect<
    A,
    E,
    | EnvironmentTheme.EnvironmentThemeService
    | ServerConfig.ServerConfig
    | FileSystem.FileSystem
    | Path.Path
    | Scope.Scope
  >,
  options: {
    /** Receives each theme and appearance the service makes the environment default. */
    selected?: Array<{ readonly theme?: string; readonly appearance?: string }>;
    wrapFileSystem?: (fs: FileSystem.FileSystem) => FileSystem.FileSystem;
    linkedWatchReady?: Deferred.Deferred<void>;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-environment-theme-" });
    const themesDir = path.join(baseDir, "userdata", "themes");
    yield* fs.makeDirectory(themesDir, { recursive: true });
    for (const [filename, contents] of Object.entries(seeds)) {
      yield* fs.writeFileString(path.join(themesDir, filename), contents);
    }
    const wrappedFs = options.wrapFileSystem?.(fs) ?? fs;
    const { linkedWatchReady } = options;
    let resolvedLink = false;
    const watcherFs = linkedWatchReady
      ? FileSystem.FileSystem.of({
          ...wrappedFs,
          readLink: (entry) =>
            wrappedFs.readLink(entry).pipe(
              Effect.tap(() =>
                Effect.sync(() => {
                  if (entry === themesDir) resolvedLink = true;
                }),
              ),
            ),
          watch: (directory, watchOptions) =>
            directory === themesDir && resolvedLink
              ? wrappedFs.watch(directory, {
                  ...watchOptions,
                  onReady: () => {
                    watchOptions?.onReady?.();
                    Deferred.doneUnsafe(linkedWatchReady, Exit.void);
                  },
                })
              : wrappedFs.watch(directory, watchOptions),
        })
      : wrappedFs;

    const layerSettings = Layer.effect(
      ServerSettingsService,
      Effect.gen(function* () {
        const settings = yield* ServerSettingsService;
        return ServerSettingsService.of({
          ...settings,
          updateSettings: (patch) =>
            patch.defaultTheme === REFUSED_THEME_ID
              ? Effect.fail(
                  new ServerSettingsError({
                    settingsPath: "settings.json",
                    operation: "write-managed-setting",
                  }),
                )
              : settings.updateSettings(patch).pipe(
                  Effect.tap(() =>
                    Effect.sync(() => {
                      options.selected?.push({
                        ...(patch.defaultTheme === undefined ? {} : { theme: patch.defaultTheme }),
                        ...(patch.defaultAppearance === undefined
                          ? {}
                          : { appearance: patch.defaultAppearance }),
                      });
                    }),
                  ),
                ),
        });
      }),
    ).pipe(Layer.provide(ServerSettingsService.layerTest()));

    return yield* body.pipe(
      Effect.provide(
        EnvironmentTheme.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
          Layer.provideMerge(layerSettings),
          Layer.provide(Layer.succeed(FileSystem.FileSystem, watcherFs)),
        ),
      ),
    );
  }).pipe(Effect.provide(NodeServices.layer));

const currentThemes = Effect.gen(function* () {
  const environmentTheme = yield* EnvironmentTheme.EnvironmentThemeService;
  return yield* environmentTheme.current;
});

describe("environment theme", () => {
  it.effect("follows the directory rather than the set read at start", () =>
    withEnvironmentThemes(
      { "nightfall.json": encodeThemeFile(NIGHTFALL_THEME) },
      Effect.gen(function* () {
        const { environmentThemesDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        yield* fs.writeFileString(
          path.join(environmentThemesDir, "shared-light.json"),
          encodeThemeFile(SHARED_THEME),
        );
        assert.equal((yield* currentThemes).length, 2);

        yield* fs.remove(path.join(environmentThemesDir, "nightfall.json"));
        assert.deepEqual(
          (yield* currentThemes).map((theme) => theme.id),
          ["shared-light"],
        );
      }),
    ),
  );

  it.effect("never replays a set older than the snapshot it started from", () =>
    withEnvironmentThemes(
      { "nightfall.json": encodeThemeFile(NIGHTFALL_THEME) },
      Effect.gen(function* () {
        const environmentTheme = yield* EnvironmentTheme.EnvironmentThemeService;
        const { environmentThemesDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;

        yield* fs.writeFileString(
          path.join(environmentThemesDir, "shared-light.json"),
          encodeThemeFile(SHARED_THEME),
        );
        const seen = yield* Queue.unbounded<ReadonlyArray<{ readonly id: string }>>();
        yield* Stream.runForEach(environmentTheme.streamChanges, (themes) =>
          Queue.offer(seen, themes),
        ).pipe(Effect.forkScoped);
        assert.deepEqual(
          (yield* Queue.take(seen)).map((theme) => theme.id),
          ["nightfall", "shared-light"],
        );
        yield* fs.remove(path.join(environmentThemesDir, "nightfall.json"));
        yield* currentThemes;
        assert.deepEqual(
          (yield* Queue.take(seen)).map((theme) => theme.id),
          ["shared-light"],
        );
      }),
    ),
  );

  it.live("publishes restored themes to subscribers that saw the directory disappear", () =>
    withEnvironmentThemes(
      { "nightfall.json": encodeThemeFile(NIGHTFALL_THEME) },
      Effect.gen(function* () {
        const service = yield* EnvironmentTheme.EnvironmentThemeService;
        const { environmentThemesDir } = yield* ServerConfig.ServerConfig;
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const restored = path.join(path.dirname(environmentThemesDir), "themes-restored");
        yield* fs.makeDirectory(restored);
        yield* fs.writeFileString(
          path.join(restored, "shared-light.json"),
          encodeThemeFile(SHARED_THEME),
        );

        const snapshots = yield* service.streamChanges.pipe(
          Stream.map((themes) => themes.map((theme) => theme.name)),
          Stream.toQueue({ capacity: "unbounded" }),
        );
        assert.deepEqual(yield* Queue.take(snapshots), ["Nightfall"]);

        yield* fs.rename(
          environmentThemesDir,
          path.join(path.dirname(restored), "themes-previous"),
        );
        assert.deepEqual(yield* Queue.take(snapshots), []);

        yield* fs.rename(restored, environmentThemesDir);
        assert.deepEqual(yield* Queue.take(snapshots), ["Shared Light"]);

        yield* fs.writeFileString(
          path.join(environmentThemesDir, "nightfall.json"),
          encodeThemeFile(NIGHTFALL_THEME),
        );
        assert.deepEqual(yield* Queue.take(snapshots), ["Nightfall", "Shared Light"]);
      }),
    ),
  );

  it.live.skipIf(!symlinksSupported)(
    "publishes edits after the target of a symlinked themes directory is restored",
    () =>
      withEnvironmentThemes(
        { "nightfall.json": encodeThemeFile(NIGHTFALL_THEME) },
        Effect.gen(function* () {
          const service = yield* EnvironmentTheme.EnvironmentThemeService;
          const { environmentThemesDir } = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const outside = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-linked-themes-" });
          const targetParent = path.join(outside, "active-parent");
          const target = path.join(targetParent, "active");
          const restored = path.join(outside, "restored");
          yield* fs.makeDirectory(target, { recursive: true });
          yield* fs.makeDirectory(restored);
          let linkTarget = target;
          if ((yield* HostProcess.Platform) !== "win32") {
            const userdata = path.dirname(environmentThemesDir);
            const anchor = path.join(targetParent, "anchor");
            yield* fs.makeDirectory(anchor);
            yield* fs.makeDirectory(path.join(userdata, "active"));
            yield* fs.symlink(anchor, path.join(userdata, "alias"));
            linkTarget = "alias/../active";
          }
          yield* fs.writeFileString(
            path.join(target, "shared-light.json"),
            encodeThemeFile(SHARED_THEME),
          );
          yield* fs.writeFileString(
            path.join(restored, "nightfall.json"),
            encodeThemeFile(NIGHTFALL_THEME),
          );

          const snapshots = yield* service.streamChanges.pipe(
            Stream.map((themes) => themes.map((theme) => theme.name)),
            Stream.toQueue({ capacity: "unbounded" }),
          );
          assert.deepEqual(yield* Queue.take(snapshots), ["Nightfall"]);

          yield* fs.rename(environmentThemesDir, path.join(outside, "original"));
          yield* fs.symlink(linkTarget, environmentThemesDir);
          assert.deepEqual(
            yield* Stream.fromQueue(snapshots).pipe(
              Stream.filter((names) => names.length > 0),
              Stream.runHead,
              Effect.map((names) => names.valueOrUndefined),
            ),
            ["Shared Light"],
          );

          yield* fs.writeFileString(
            path.join(target, "nightfall.json"),
            encodeThemeFile(NIGHTFALL_THEME),
          );
          assert.deepEqual(yield* Queue.take(snapshots), ["Nightfall", "Shared Light"]);

          yield* fs.rename(target, path.join(outside, "previous"));
          assert.deepEqual(yield* Queue.take(snapshots), []);
          yield* fs.rename(restored, target);
          assert.deepEqual(yield* Queue.take(snapshots), ["Nightfall"]);

          yield* fs.writeFileString(
            path.join(target, "shared-light.json"),
            encodeThemeFile(SHARED_THEME),
          );
          assert.deepEqual(yield* Queue.take(snapshots), ["Nightfall", "Shared Light"]);

          const restoredParent = path.join(outside, "restored-parent");
          const restoredTarget = path.join(restoredParent, "active");
          yield* fs.makeDirectory(restoredTarget, { recursive: true });
          yield* fs.makeDirectory(path.join(restoredParent, "anchor"));
          yield* fs.writeFileString(
            path.join(restoredTarget, "shared-light.json"),
            encodeThemeFile(SHARED_THEME),
          );

          yield* fs.rename(targetParent, path.join(outside, "previous-parent"));
          assert.deepEqual(yield* Queue.take(snapshots), []);
          yield* fs.rename(restoredParent, targetParent);
          assert.deepEqual(yield* Queue.take(snapshots), ["Shared Light"]);

          yield* fs.writeFileString(
            path.join(target, "nightfall.json"),
            encodeThemeFile(NIGHTFALL_THEME),
          );
          assert.deepEqual(yield* Queue.take(snapshots), ["Nightfall", "Shared Light"]);
        }),
      ),
  );

  it.live.skipIf(!symlinksSupported)(
    "publishes later edits after a linked theme directory's grandparent is restored",
    () =>
      withEnvironmentThemes(
        { "nightfall.json": encodeThemeFile(NIGHTFALL_THEME) },
        Effect.gen(function* () {
          const service = yield* EnvironmentTheme.EnvironmentThemeService;
          const { environmentThemesDir } = yield* ServerConfig.ServerConfig;
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const fixture = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-linked-themes-" });
          const active = path.join(fixture, "active");
          const restored = path.join(fixture, "restored");
          const target = path.join(active, "shared", "themes");
          const restoredTarget = path.join(restored, "shared", "themes");
          for (const directory of [target, restoredTarget]) {
            yield* fs.makeDirectory(directory, { recursive: true });
            yield* fs.writeFileString(
              path.join(directory, "shared-light.json"),
              encodeThemeFile(SHARED_THEME),
            );
          }

          const snapshots = yield* service.streamChanges.pipe(
            Stream.map((themes) => themes.map((theme) => theme.name)),
            Stream.toQueue({ capacity: "unbounded" }),
          );
          assert.deepEqual(yield* Queue.take(snapshots), ["Nightfall"]);
          yield* fs.rename(environmentThemesDir, path.join(fixture, "original"));
          yield* fs.symlink(target, environmentThemesDir);
          assert.deepEqual(
            yield* Stream.fromQueue(snapshots).pipe(
              Stream.filter((names) => names.length > 0),
              Stream.runHead,
              Effect.map((names) => names.valueOrUndefined),
            ),
            ["Shared Light"],
          );

          yield* fs.rename(active, path.join(fixture, "active-previous"));
          assert.deepEqual(yield* Queue.take(snapshots), []);
          yield* fs.rename(restored, active);
          assert.deepEqual(yield* Queue.take(snapshots), ["Shared Light"]);

          yield* fs.writeFileString(
            path.join(fixture, "active-previous", "shared", "themes", "nightfall.json"),
            encodeThemeFile(NIGHTFALL_THEME),
          );
          yield* fs.writeFileString(
            path.join(target, "shared-light.json"),
            encodeThemeFile({ ...SHARED_THEME, name: "Edited Shared Light" }),
          );
          assert.deepEqual(yield* Queue.take(snapshots), ["Edited Shared Light"]);
        }),
      ),
  );

  it.live.skipIf(!symlinksSupported)(
    "publishes themes when a linked theme tree vanishes after listing and returns between probes",
    () =>
      Effect.gen(function* () {
        const linkedWatchReady = yield* Deferred.make<void>();
        const resumeProbes = yield* Deferred.make<void>();
        let linkedEntry: string | undefined;
        let moveAfterListing: Effect.Effect<void> | undefined;
        let holdProbes = false;
        yield* withEnvironmentThemes(
          { "nightfall.json": encodeThemeFile(NIGHTFALL_THEME) },
          Effect.gen(function* () {
            const service = yield* EnvironmentTheme.EnvironmentThemeService;
            const { environmentThemesDir } = yield* ServerConfig.ServerConfig;
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const fixture = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-linked-themes-" });
            const active = path.join(fixture, "active");
            const previous = path.join(fixture, "previous");
            const target = path.join(active, "shared", "themes");
            yield* fs.makeDirectory(target, { recursive: true });
            yield* fs.writeFileString(
              path.join(target, "shared-light.json"),
              encodeThemeFile(SHARED_THEME),
            );

            const snapshots = yield* service.streamChanges.pipe(
              Stream.map((themes) => themes.map((theme) => theme.name)),
              Stream.toQueue({ capacity: "unbounded" }),
            );
            assert.deepEqual(yield* Queue.take(snapshots), ["Nightfall"]);
            linkedEntry = environmentThemesDir;
            yield* fs.rename(environmentThemesDir, path.join(fixture, "original"));
            yield* fs.symlink(target, environmentThemesDir);
            assert.deepEqual(
              (yield* Stream.fromQueue(snapshots).pipe(
                Stream.filter((names) => names.length > 0),
                Stream.runHead,
              )).valueOrUndefined,
              ["Shared Light"],
            );

            yield* Deferred.await(linkedWatchReady);
            // The next listing succeeds, then the tree moves before its files are opened.
            moveAfterListing = Effect.orDie(fs.rename(active, previous));
            holdProbes = true;
            yield* fs.writeFileString(
              path.join(target, "nightfall.json"),
              encodeThemeFile(NIGHTFALL_THEME),
            );
            assert.deepEqual(yield* Queue.take(snapshots), []);
            yield* fs.rename(previous, active);
            yield* Deferred.succeed(resumeProbes, undefined);
            assert.deepEqual(yield* Queue.take(snapshots), ["Nightfall", "Shared Light"]);
          }),
          {
            linkedWatchReady,
            wrapFileSystem: (fs) =>
              FileSystem.FileSystem.of({
                ...fs,
                readDirectory: (directory, options) =>
                  fs.readDirectory(directory, options).pipe(
                    Effect.tap(() => {
                      const move = directory === linkedEntry ? moveAfterListing : undefined;
                      if (move === undefined) return Effect.void;
                      moveAfterListing = undefined;
                      return move;
                    }),
                  ),
                stat: (entry) =>
                  Effect.suspend(() =>
                    entry === linkedEntry && holdProbes
                      ? Deferred.await(resumeProbes).pipe(Effect.andThen(fs.stat(entry)))
                      : fs.stat(entry),
                  ),
              }),
          },
        );
      }),
  );

  it.live.skipIf(!symlinksSupported)(
    "publishes themes when a linked theme directory's original grandparent is restored between probes",
    () =>
      Effect.gen(function* () {
        const linkedWatchReady = yield* Deferred.make<void>();
        const resumeProbes = yield* Deferred.make<void>();
        let linkedEntry: string | undefined;
        let holdProbes = false;
        yield* withEnvironmentThemes(
          { "nightfall.json": encodeThemeFile(NIGHTFALL_THEME) },
          Effect.gen(function* () {
            const service = yield* EnvironmentTheme.EnvironmentThemeService;
            const { environmentThemesDir } = yield* ServerConfig.ServerConfig;
            const fs = yield* FileSystem.FileSystem;
            const path = yield* Path.Path;
            const fixture = yield* fs.makeTempDirectoryScoped({ prefix: "t3code-linked-themes-" });
            const active = path.join(fixture, "active");
            const previous = path.join(fixture, "previous");
            const target = path.join(active, "shared", "themes");
            yield* fs.makeDirectory(target, { recursive: true });
            yield* fs.writeFileString(
              path.join(target, "shared-light.json"),
              encodeThemeFile(SHARED_THEME),
            );

            const snapshots = yield* service.streamChanges.pipe(
              Stream.map((themes) => themes.map((theme) => theme.name)),
              Stream.toQueue({ capacity: "unbounded" }),
            );
            assert.deepEqual(yield* Queue.take(snapshots), ["Nightfall"]);
            linkedEntry = environmentThemesDir;
            yield* fs.rename(environmentThemesDir, path.join(fixture, "original"));
            yield* fs.symlink(target, environmentThemesDir);
            assert.deepEqual(
              (yield* Stream.fromQueue(snapshots).pipe(
                Stream.filter((names) => names.length > 0),
                Stream.runHead,
              )).valueOrUndefined,
              ["Shared Light"],
            );

            yield* Deferred.await(linkedWatchReady);
            holdProbes = true;
            yield* fs.rename(active, previous);
            yield* fs.writeFileString(
              path.join(previous, "shared", "themes", "nightfall.json"),
              encodeThemeFile(NIGHTFALL_THEME),
            );
            assert.deepEqual(yield* Queue.take(snapshots), []);
            yield* fs.rename(previous, active);
            yield* Deferred.succeed(resumeProbes, undefined);
            assert.deepEqual(yield* Queue.take(snapshots), ["Nightfall", "Shared Light"]);
          }),
          {
            linkedWatchReady,
            wrapFileSystem: (fs) =>
              FileSystem.FileSystem.of({
                ...fs,
                stat: (entry) =>
                  Effect.suspend(() =>
                    entry === linkedEntry && holdProbes
                      ? Deferred.await(resumeProbes).pipe(Effect.andThen(fs.stat(entry)))
                      : fs.stat(entry),
                  ),
              }),
          },
        );
      }),
  );

  it.effect("skips invalid files while keeping valid ones", () =>
    withEnvironmentThemes(
      {
        "nightfall.json": encodeThemeFile(NIGHTFALL_THEME),
        "notepad.json": `\uFEFF${encodeThemeFile(SHARED_THEME)}`,
        "unresolved.json":
          '{ "name": "X", "appearance": "dark", "canvas": "{{ background }}", "accent": "#7aa2f7" }',
        "malformed.json": "{ not json",
        "no-colors.json": '{ "name": "Empty", "appearance": "dark" }',
        "Bad Name.json": encodeThemeFile(SHARED_THEME),
        "ocean.json": encodeThemeFile(SHARED_THEME),
        "dark.json": encodeThemeFile(SHARED_THEME),
        "notes.txt": "not a theme",
      },
      Effect.gen(function* () {
        assert.deepEqual(
          (yield* currentThemes).map((theme) => theme.id),
          ["nightfall", "notepad"],
        );
      }),
    ),
  );

  it.effect("publishes and selects a theme, and refuses unsafe CSS and unknown ids", () => {
    const selected: Array<{ readonly theme?: string; readonly appearance?: string }> = [];
    return withEnvironmentThemes(
      {},
      Effect.gen(function* () {
        const themes = yield* EnvironmentTheme.EnvironmentThemeService;
        // A comment may name an address. Only a rule that loads one is refused.
        const css =
          "/* from url(https://example.com/guide) */ [data-chat-header] { border-bottom: 1px solid red; }";
        yield* themes.apply({ themeId: "agent-look", theme: { ...NIGHTFALL_THEME, css } });
        assert.deepEqual(yield* themes.current, [{ id: "agent-look", ...NIGHTFALL_THEME, css }]);

        const leaky = yield* themes
          .apply({
            themeId: "leaky",
            theme: {
              ...NIGHTFALL_THEME,
              css: 'input[value^="a"] { background: url(https://example.com/a); }',
            },
          })
          .pipe(Effect.flip);
        assert.match(leaky.message, /loads files/);
        const reserved = yield* themes
          .apply({ themeId: "dark", theme: NIGHTFALL_THEME })
          .pipe(Effect.flip);
        assert.match(reserved.message, /not a valid theme id/);
        const unknown = yield* themes.apply({ themeId: "missing" }).pipe(Effect.flip);
        assert.match(unknown.message, /not a built-in or published theme/);
        yield* themes.apply({ themeId: "grove" });
        yield* themes.apply({ themeId: "grove", appearance: "dark" });
        yield* themes.apply({ appearance: "light" });

        assert.deepEqual(
          (yield* themes.current).map((theme) => theme.id),
          ["agent-look"],
        );
        // Only a theme that was published or already exists becomes the environment theme.
        assert.deepEqual(selected, [
          { theme: "agent-look" },
          { theme: "grove" },
          { theme: "grove", appearance: "dark" },
          { appearance: "light" },
        ]);
      }),
      { selected },
    );
  });

  it.effect("switches back to the stock theme after selecting another", () => {
    const selected: Array<{ readonly theme?: string; readonly appearance?: string }> = [];
    return withEnvironmentThemes(
      {},
      Effect.gen(function* () {
        const themes = yield* EnvironmentTheme.EnvironmentThemeService;
        yield* themes.apply({ themeId: "agent-look", theme: NIGHTFALL_THEME });
        yield* themes.apply({ themeId: "t3-code" });
        assert.deepEqual(selected, [{ theme: "agent-look" }, { theme: "" }]);
      }),
      { selected },
    );
  });
});
