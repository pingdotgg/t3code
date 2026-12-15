import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";

import { CodexSettings } from "@t3tools/contracts";
import {
  CodexShadowHomeEntryConflictError,
  CodexShadowHomePathConflictError,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
  watchCodexShadowHome,
} from "./CodexHomeLayout.ts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
const decodeCodexSettingsValue = Schema.decodeSync(CodexSettings);

const decodeCodexSettings = (input: {
  readonly enabled?: boolean;
  readonly homePath?: string;
  readonly shadowHomePath?: string;
  readonly customModels?: readonly string[];
  readonly binaryPath?: string;
}): CodexSettings => decodeCodexSettingsValue(input);

const makeTempDir = Effect.fn("CodexHomeLayout.test.makeTempDir")(function* (prefix: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  return yield* fileSystem.makeTempDirectoryScoped({ prefix });
});

const writeTextFile = Effect.fn("CodexHomeLayout.test.writeTextFile")(function* (
  filePath: string,
  contents: string,
) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  yield* fileSystem.makeDirectory(path.dirname(filePath), { recursive: true });
  yield* fileSystem.writeFileString(filePath, contents);
});

it.layer(NodeServices.layer)("CodexHomeLayout", (it) => {
  describe("resolveCodexHomeLayout", () => {
    it.effect("uses the shared home for continuation and the shadow home for runtime", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        expect(layout).toMatchObject({
          mode: "authOverlay",
          sharedHomePath: sharedHome,
          effectiveHomePath: shadowHome,
          continuationKey: `codex:home:${sharedHome}`,
        });
      }),
    );
  });

  describe("materializeCodexShadowHome", () => {
    it.effect.skipIf(!symlinksSupported)(
      "materializes a shadow home with shared state links and private auth",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* fileSystem.makeDirectory(path.join(sharedHome, "sessions"));
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(
            path.join(sharedHome, "models_cache.json"),
            '{"models":["shared"]}\n',
          );
          yield* writeTextFile(path.join(sharedHome, "auth.json"), '{"shared":true}\n');
          yield* writeTextFile(path.join(sharedHome, "auth.lock"), "");
          yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
          yield* writeTextFile(path.join(shadowHome, "auth.lock"), "");
          yield* fileSystem.symlink(
            path.join(sharedHome, "models_cache.json"),
            path.join(shadowHome, "models_cache.json"),
          );

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);

          const sessionsTarget = yield* fileSystem.readLink(path.join(shadowHome, "sessions"));
          const configTarget = yield* fileSystem.readLink(path.join(shadowHome, "config.toml"));
          const mcpOauthLocksTarget = yield* fileSystem.readLink(
            path.join(shadowHome, "mcp-oauth-locks"),
          );
          const modelsCacheExists = yield* fileSystem.exists(
            path.join(shadowHome, "models_cache.json"),
          );
          const authLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "auth.json"))
            .pipe(Effect.result);
          const authContents = yield* fileSystem.readFileString(path.join(shadowHome, "auth.json"));
          const authLockLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "auth.lock"))
            .pipe(Effect.result);

          expect(sessionsTarget).toBe(path.join(sharedHome, "sessions"));
          expect(configTarget).toBe(path.join(sharedHome, "config.toml"));
          expect(mcpOauthLocksTarget).toBe(path.join(sharedHome, "mcp-oauth-locks"));
          expect(modelsCacheExists).toBe(false);
          expect(authLinkResult._tag).toBe("Failure");
          expect(authContents).toContain("shadow");
          expect(authLockLinkResult._tag).toBe("Failure");
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "replaces a Codex-created local sqlite maintenance lock with the shared lock",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const sharedLock = path.join(sharedHome, ".sqlite-maintenance.lock");
          const shadowLock = path.join(shadowHome, ".sqlite-maintenance.lock");

          yield* writeTextFile(sharedLock, "");
          yield* writeTextFile(shadowLock, "");

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);

          expect(yield* fileSystem.readLink(shadowLock)).toBe(sharedLock);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "accepts Codex-created shadow-local runtime directories",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* fileSystem.makeDirectory(path.join(sharedHome, "log"));
          yield* fileSystem.makeDirectory(path.join(sharedHome, "memories"));
          yield* fileSystem.makeDirectory(path.join(sharedHome, "tmp"));
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadow":true}\n');
          yield* fileSystem.makeDirectory(path.join(shadowHome, "log"), { recursive: true });
          yield* fileSystem.makeDirectory(path.join(shadowHome, "memories"), { recursive: true });
          yield* fileSystem.makeDirectory(path.join(shadowHome, "tmp"), { recursive: true });

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);

          const configTarget = yield* fileSystem.readLink(path.join(shadowHome, "config.toml"));
          const logLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "log"))
            .pipe(Effect.result);
          const memoriesLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "memories"))
            .pipe(Effect.result);
          const tmpLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "tmp"))
            .pipe(Effect.result);

          expect(configTarget).toBe(path.join(sharedHome, "config.toml"));
          expect(logLinkResult._tag).toBe("Failure");
          expect(memoriesLinkResult._tag).toBe("Failure");
          expect(tmpLinkResult._tag).toBe("Failure");
        }),
    );

    const makeAccountHomes = Effect.fn("CodexHomeLayout.test.makeAccountHomes")(function* () {
      const path = yield* Path.Path;
      const sharedHome = yield* makeTempDir("t3code-codex-shared-");
      const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
      const layout = (name: string) =>
        resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: path.join(shadowRoot, name),
          }),
        );
      const setUp = (name: string) => layout(name).pipe(Effect.flatMap(materializeCodexShadowHome));
      const plugin = (home: string, marketplace: string, name: string) =>
        path.join(home, "plugins", "cache", marketplace, name, "plugin.json");
      return {
        sharedHome,
        homeA: path.join(shadowRoot, "a"),
        homeB: path.join(shadowRoot, "b"),
        layout,
        setUp,
        plugin,
      };
    });

    it.effect.skipIf(!symlinksSupported)(
      "gives a shadow that linked all of plugins its own account plugin caches",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, homeA, setUp, plugin } = yield* makeAccountHomes();
          yield* writeTextFile(plugin(sharedHome, "openai-curated-remote", "figma"), "shared");
          yield* writeTextFile(plugin(sharedHome, "localtest", "sample"), "sample");
          yield* writeTextFile(path.join(sharedHome, "plugins", "data", "sample", "state"), "1");
          yield* fileSystem.makeDirectory(homeA, { recursive: true });
          yield* fileSystem.symlink(path.join(sharedHome, "plugins"), path.join(homeA, "plugins"));

          yield* setUp("a");
          // What Codex does at startup for an account that has no remote plugins installed.
          yield* fileSystem.remove(path.join(homeA, "plugins", "cache", "openai-curated-remote"), {
            recursive: true,
            force: true,
          });
          yield* writeTextFile(plugin(homeA, "openai-curated-remote", "linear"), "a");

          expect(
            yield* fileSystem.readFileString(plugin(sharedHome, "openai-curated-remote", "figma")),
          ).toBe("shared");
          expect(
            yield* fileSystem.exists(plugin(sharedHome, "openai-curated-remote", "linear")),
          ).toBe(false);
          expect(yield* fileSystem.readFileString(plugin(homeA, "localtest", "sample"))).toBe(
            "sample",
          );
          expect(yield* fileSystem.readLink(path.join(homeA, "plugins", "data"))).toBe(
            path.join(sharedHome, "plugins", "data"),
          );
          expect(
            yield* fileSystem.readLink(path.join(homeA, "plugins", "cache", "openai-bundled")),
          ).toBe(path.join(sharedHome, "plugins", "cache", "openai-bundled"));
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "shares local plugins installed through different homes before the next setup",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const { sharedHome, homeA, homeB, setUp, layout, plugin } = yield* makeAccountHomes();
          yield* setUp("a");
          yield* setUp("b");
          const refreshed = yield* Queue.unbounded<string>();
          for (const name of ["a", "b"]) {
            yield* watchCodexShadowHome(yield* layout(name), Queue.offer(refreshed, name));
          }

          // A marketplace added while the server runs is linked before its first install.
          yield* writeTextFile(
            path.join(sharedHome, "config.toml"),
            '[marketplaces.localtest]\nsource = "/tmp/localtest"\n',
          );
          const seen = new Set<string>();
          while (seen.size < 2) seen.add(yield* Queue.take(refreshed));
          yield* writeTextFile(plugin(homeA, "localtest", "sample"), "sample");
          for (const home of [sharedHome, homeB]) {
            expect(yield* fileSystem.readFileString(plugin(home, "localtest", "sample"))).toBe(
              "sample",
            );
          }
          yield* writeTextFile(plugin(sharedHome, "localtest", "second"), "second");
          yield* writeTextFile(plugin(homeB, "other", "third"), "third");

          yield* setUp("a");
          yield* setUp("b");
          yield* setUp("a");

          for (const home of [sharedHome, homeA, homeB]) {
            expect(yield* fileSystem.readFileString(plugin(home, "localtest", "sample"))).toBe(
              "sample",
            );
            expect(yield* fileSystem.readFileString(plugin(home, "localtest", "second"))).toBe(
              "second",
            );
            expect(yield* fileSystem.readFileString(plugin(home, "other", "third"))).toBe("third");
          }
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "keeps a shadow's plugin when the shared home has a different copy of it",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const { sharedHome, homeA, setUp, plugin } = yield* makeAccountHomes();
          yield* setUp("a");
          yield* writeTextFile(plugin(homeA, "localtest", "sample"), "from a");
          yield* writeTextFile(plugin(sharedHome, "localtest", "sample"), "from shared");
          yield* writeTextFile(plugin(sharedHome, "localtest", "second"), "second");

          yield* setUp("a");
          yield* setUp("a");

          expect(yield* fileSystem.readFileString(plugin(homeA, "localtest", "sample"))).toBe(
            "from a",
          );
          expect(yield* fileSystem.readFileString(plugin(sharedHome, "localtest", "sample"))).toBe(
            "from shared",
          );
          expect(yield* fileSystem.readFileString(plugin(homeA, "localtest", "second"))).toBe(
            "second",
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "keeps a plugin written to the shadow while its marketplace is being moved",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const { sharedHome, homeA, setUp, plugin } = yield* makeAccountHomes();
          yield* setUp("a");
          yield* writeTextFile(plugin(homeA, "localtest", "sample"), "sample");
          yield* writeTextFile(plugin(sharedHome, "localtest", "second"), "second");

          // A second writer lands after setup listed the directory and before it removes it.
          const path = yield* Path.Path;
          const latePlugin = plugin(homeA, "localtest", "late");
          const writeLate = fileSystem
            .makeDirectory(path.dirname(latePlugin))
            .pipe(Effect.andThen(fileSystem.writeFileString(latePlugin, "late")), Effect.orDie);
          const lateWriter: FileSystem.FileSystem = {
            ...fileSystem,
            rename: (from, to) => fileSystem.rename(from, to).pipe(Effect.tap(() => writeLate)),
          };
          yield* setUp("a").pipe(Effect.provideService(FileSystem.FileSystem, lateWriter));
          expect(yield* fileSystem.readFileString(plugin(homeA, "localtest", "late"))).toBe("late");
          yield* setUp("a");

          for (const home of [sharedHome, homeA]) {
            for (const name of ["sample", "second", "late"]) {
              expect(yield* fileSystem.readFileString(plugin(home, "localtest", name))).toBe(name);
            }
          }
        }),
    );

    it.effect("rejects shadow homes that point at the shared home", () =>
      Effect.gen(function* () {
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: sharedHome,
          }),
        );

        const error = yield* materializeCodexShadowHome(layout).pipe(Effect.flip);

        expect(error).toBeInstanceOf(CodexShadowHomePathConflictError);
        expect(error).toMatchObject({
          sharedHomePath: sharedHome,
          effectiveHomePath: sharedHome,
        });
        expect(error.message).toBe(
          `Codex shadow home path '${sharedHome}' must be different from the shared home path '${sharedHome}'.`,
        );
      }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects shared entries that already exist in the shadow home as real files",
      () =>
        Effect.gen(function* () {
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(path.join(shadowHome, "config.toml"), 'model = "local"\n');

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          const error = yield* materializeCodexShadowHome(layout).pipe(Effect.flip);

          expect(error).toBeInstanceOf(CodexShadowHomeEntryConflictError);
          expect(error).toMatchObject({
            sharedHomePath: sharedHome,
            effectiveHomePath: shadowHome,
            entryName: "config.toml",
            linkPath: path.join(shadowHome, "config.toml"),
            targetPath: path.join(sharedHome, "config.toml"),
          });
          expect(error.message).toBe(
            `Cannot create Codex shadow home entry 'config.toml' because '${path.join(shadowHome, "config.toml")}' already exists and is not a symlink.`,
          );
        }),
    );
  });
});
