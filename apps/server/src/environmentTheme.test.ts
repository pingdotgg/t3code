import { EnvironmentThemeFile } from "@t2code/contracts/server";
import { ServerSettingsError } from "@t2code/contracts/settings";
import { DEFAULT_SERVER_SETTINGS } from "@t2code/contracts";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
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
    /** When returning true, `updateSettings` fails so `apply` exercises its rollback path. */
    failSelect?: () => boolean;
  } = {},
) =>
  Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t2code-environment-theme-" });
    const themesDir = path.join(baseDir, "userdata", "themes");
    yield* fs.makeDirectory(themesDir, { recursive: true });
    for (const [filename, contents] of Object.entries(seeds)) {
      yield* fs.writeFileString(path.join(themesDir, filename), contents);
    }

    const layerSettings =
      options.selected === undefined && options.failSelect === undefined
        ? ServerSettingsService.layerTest()
        : Layer.effect(
            ServerSettingsService,
            Effect.map(ServerSettingsService, (settings) =>
              ServerSettingsService.of({
                ...settings,
                updateSettings: (patch) =>
                  (options.failSelect?.()
                    ? Effect.fail(
                        new ServerSettingsError({
                          operation: "write-file",
                          settingsPath: path.join(baseDir, "settings.json"),
                        }),
                      )
                    : settings.updateSettings(patch)
                  ).pipe(
                    Effect.tap(() =>
                      Effect.sync(() => {
                        options.selected?.push({
                          ...(patch.defaultTheme === undefined
                            ? {}
                            : { theme: patch.defaultTheme }),
                          ...(patch.defaultAppearance === undefined
                            ? {}
                            : { appearance: patch.defaultAppearance }),
                        });
                      }),
                    ),
                  ),
              }),
            ),
          ).pipe(Layer.provide(ServerSettingsService.layerTest()));

    return yield* body.pipe(
      Effect.provide(
        EnvironmentTheme.layer.pipe(
          Layer.provideMerge(ServerConfig.layerTest(process.cwd(), baseDir)),
          Layer.provideMerge(
            Layer.mock(ServerSettingsService)({
              updateSettings: (patch) =>
                patch.defaultTheme === REFUSED_THEME_ID
                  ? Effect.fail(
                      new ServerSettingsError({
                        settingsPath: "settings.json",
                        operation: "write-managed-setting",
                      }),
                    )
                  : Effect.sync(() => {
                      options.selected?.push({
                        ...(patch.defaultTheme === undefined ? {} : { theme: patch.defaultTheme }),
                        ...(patch.defaultAppearance === undefined
                          ? {}
                          : { appearance: patch.defaultAppearance }),
                      });
                      return DEFAULT_SERVER_SETTINGS;
                    }),
            }),
          ),
          Layer.provide(Layer.succeed(FileSystem.FileSystem, options.wrapFileSystem?.(fs) ?? fs)),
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
        yield* themes.apply({ themeId: "t2-code" });
        assert.deepEqual(selected, [{ theme: "agent-look" }, { theme: "" }]);
      }),
      { selected },
    );
  });

  it.effect(
    "does not broadcast a refused publish, and still broadcasts updates and reverts",
    () => {
      let failSelect = false;
      const seeds = Object.fromEntries(
        Array.from({ length: 32 }, (_, index) => [
          `t${String(index).padStart(2, "0")}.json`,
          encodeThemeFile(NIGHTFALL_THEME),
        ]),
      );
      const expectedIds = Object.keys(seeds).map((name) => name.slice(0, -5));
      return withEnvironmentThemes(
        seeds,
        Effect.gen(function* () {
          const themes = yield* EnvironmentTheme.EnvironmentThemeService;
          const seen =
            yield* Queue.unbounded<ReadonlyArray<{ readonly id: string; readonly name: string }>>();
          yield* Stream.runForEach(themes.streamChanges, (next) => Queue.offer(seen, next)).pipe(
            Effect.forkScoped,
          );
          assert.deepEqual(
            (yield* Queue.take(seen)).map((theme) => theme.id),
            expectedIds,
          );

          const refused = yield* themes
            .apply({ themeId: "a-overflow", theme: SHARED_THEME })
            .pipe(Effect.flip);
          assert.equal(refused._tag, "EnvironmentThemeRefusedError");

          // The next broadcast is the valid update, so the refused set never reached subscribers.
          yield* themes.apply({ themeId: "t00", theme: SHARED_THEME });
          const updated = yield* Queue.take(seen);
          assert.deepEqual(
            updated.map((theme) => theme.id),
            expectedIds,
          );
          assert.equal(updated.find((theme) => theme.id === "t00")?.name, "Shared Light");

          failSelect = true;
          const unselected = yield* themes
            .apply({ themeId: "t00", theme: NIGHTFALL_THEME })
            .pipe(Effect.flip);
          assert.equal(unselected._tag, "EnvironmentThemeNotSelectedError");
          assert.equal(
            (yield* themes.current).find((theme) => theme.id === "t00")?.name,
            "Shared Light",
          );
        }),
        { failSelect: () => failSelect },
      );
    },
  );
});
