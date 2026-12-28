import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { CodexSettings } from "@t3tools/contracts/settings";
import * as HostProcess from "@t3tools/shared/HostProcess";
import {
  CodexShadowHomeEntryConflictError,
  CodexShadowHomePathConflictError,
  codexHomeLaunchArgs,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
  withCodexSqliteHome,
} from "./CodexHomeLayout.ts";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";

const decodeCodexSettings = Schema.decodeSync(CodexSettings);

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

// Windows without Developer Mode: every symlink fails with EPERM, as Effect reports it there.
const onWindowsWithoutSymlinks = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const refusingFileSystem = FileSystem.FileSystem.of({
      ...fileSystem,
      symlink: (_target, link) =>
        Effect.fail(
          PlatformError.systemError({
            _tag: "Unknown",
            module: "FileSystem",
            method: "symlink",
            pathOrDescriptor: link,
            cause: Object.assign(new Error("EPERM: operation not permitted, symlink"), {
              code: "EPERM",
            }),
          }),
        ),
    });
    return yield* effect.pipe(
      Effect.provideService(FileSystem.FileSystem, refusingFileSystem),
      Effect.provideService(HostProcess.Platform, "win32"),
    );
  });

it.layer(NodeServices.layer)("CodexHomeLayout", (it) => {
  describe("resolveCodexHomeLayout", () => {
    it.effect("only isolates the default home when a server and instance own it", () =>
      Effect.gen(function* () {
        const stateDir = yield* makeTempDir("pipeline-state-");
        const options = { stateDir, instanceId: "work" };
        const settings = decodeCodexSettings({});
        expect(settings.isolateSessions).toBe(true);
        expect((yield* resolveCodexHomeLayout(settings)).mode).toBe("direct");
        expect((yield* resolveCodexHomeLayout(settings, { stateDir })).mode).toBe("direct");
        expect(
          (yield* resolveCodexHomeLayout({ ...settings, isolateSessions: false }, options)).mode,
        ).toBe("direct");
        expect(
          (yield* resolveCodexHomeLayout({ ...settings, homePath: stateDir }, options)).mode,
        ).toBe("direct");
        expect(
          (yield* resolveCodexHomeLayout({ ...settings, shadowHomePath: stateDir }, options)).mode,
        ).toBe("authOverlay");
      }),
    );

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
      "shares only Codex resources and sign-in while keeping Pipeline state and refreshed files local",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* makeTempDir("pipeline-home-");
          const shared = path.join(root, ".codex");
          const local = path.join(root, "providers", "codex", "work", "isolated-home");
          const layout = yield* resolveCodexHomeLayout(decodeCodexSettings({}), {
            stateDir: root,
            instanceId: "work",
          }).pipe(Effect.provideService(HostProcess.HomeDirectory, root));
          expect(layout).toEqual({
            mode: "sessionIsolated",
            sharedHomePath: shared,
            effectiveHomePath: local,
            continuationKey: `codex:home:${local}`,
          });
          expect(withCodexSqliteHome(layout, { CODEX_SQLITE_HOME: shared }).CODEX_SQLITE_HOME).toBe(
            local,
          );
          expect(codexHomeLaunchArgs(path, layout, "")).toContain(
            "marketplaces.openai-bundled.source",
          );

          const privateFiles = ["AGENTS.md", "hooks.json", "state_5.sqlite", "state_5.sqlite-wal"];
          const credentials = ["auth.json", "config.toml"];
          for (const file of [...privateFiles, ...credentials]) {
            yield* writeTextFile(path.join(shared, file), "shared");
          }
          yield* fs.makeDirectory(path.join(shared, ".tmp"));
          yield* writeTextFile(path.join(shared, "sessions", "outside.jsonl"), "outside");
          yield* fs.makeDirectory(path.dirname(local), { recursive: true });
          yield* fs.symlink(shared, local);
          yield* materializeCodexShadowHome(layout);
          expect(yield* fs.realPath(local)).toBe(
            path.join(yield* fs.realPath(root), "providers", "codex", "work", "isolated-home"),
          );
          for (const name of [
            "skills",
            "plugins",
            "cache",
            "mcp-oauth-locks",
            ".tmp",
            ...credentials,
          ]) {
            expect(yield* fs.readLink(path.join(local, name))).toBe(path.join(shared, name));
            expect(yield* fs.exists(path.join(local, name))).toBe(true);
          }
          for (const file of privateFiles) {
            expect(yield* fs.exists(path.join(local, file))).toBe(false);
            yield* fs.symlink(path.join(shared, file), path.join(local, file));
          }
          yield* fs.remove(path.join(local, "sessions"), { recursive: true });
          yield* fs.symlink(path.join(shared, "sessions"), path.join(local, "sessions"));
          yield* fs.remove(path.join(local, "auth.json"));
          yield* fs.symlink(path.join(root, "stale"), path.join(local, "auth.json"));
          yield* materializeCodexShadowHome(layout);
          expect(yield* fs.readLink(path.join(local, "auth.json"))).toBe(
            path.join(shared, "auth.json"),
          );
          for (const name of [
            "sessions",
            "archived_sessions",
            "memories",
            "sqlite",
            "log",
            "logs",
            "tmp",
            "shell_snapshots",
            "worktrees",
          ]) {
            expect((yield* fs.stat(path.join(local, name))).type).toBe("Directory");
            expect(yield* fs.realPath(path.join(local, name))).toBe(
              path.join(yield* fs.realPath(local), name),
            );
          }
          expect(yield* fs.exists(path.join(local, "sessions", "outside.jsonl"))).toBe(false);
          expect(yield* fs.readFileString(path.join(shared, "sessions", "outside.jsonl"))).toBe(
            "outside",
          );
          for (const file of privateFiles)
            expect(yield* fs.exists(path.join(local, file))).toBe(false);
          for (const file of credentials) {
            yield* writeTextFile(path.join(local, "replacement"), "refreshed");
            yield* fs.rename(path.join(local, "replacement"), path.join(local, file));
          }
          yield* materializeCodexShadowHome(layout);
          for (const file of credentials) {
            expect(yield* fs.readFileString(path.join(local, file))).toBe("refreshed");
            expect(yield* fs.readFileString(path.join(shared, file))).toBe("shared");
          }
        }),
    );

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

    // Windows SQLite names -wal/-shm after the path it opens, not the symlink target, so a
    // linked database gets a second WAL in the shadow home and two writers corrupt it.
    it.effect.skipIf(!symlinksSupported)(
      "does not give the shadow home a second path to a shared SQLite database",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
          yield* writeTextFile(path.join(sharedHome, "state_5.sqlite"), "");
          yield* writeTextFile(path.join(sharedHome, "goals_1.sqlite"), "");
          yield* writeTextFile(path.join(sharedHome, "goals_1.sqlite-wal"), "");
          yield* writeTextFile(path.join(sharedHome, "goals_1.sqlite-shm"), "");

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
          );

          yield* materializeCodexShadowHome(layout);

          const linkedSqliteEntries: Array<string> = [];
          for (const entryName of yield* fileSystem.readDirectory(shadowHome)) {
            if (!/\.sqlite(-wal|-shm|-journal)?$/i.test(entryName)) continue;
            const link = yield* fileSystem
              .readLink(path.join(shadowHome, entryName))
              .pipe(Effect.result);
            if (link._tag === "Success") linkedSqliteEntries.push(entryName);
          }

          expect(yield* fileSystem.readLink(path.join(shadowHome, "config.toml"))).toBe(
            path.join(sharedHome, "config.toml"),
          );
          expect(linkedSqliteEntries.sort()).toEqual([]);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "drops old SQLite links and points the shadow at the shared databases",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* writeTextFile(path.join(sharedHome, "state_5.sqlite"), "");
          yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
          yield* fileSystem.symlink(
            path.join(sharedHome, "state_5.sqlite"),
            path.join(shadowHome, "state_5.sqlite"),
          );

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          yield* materializeCodexShadowHome(layout);

          expect(yield* fileSystem.exists(path.join(shadowHome, "state_5.sqlite"))).toBe(false);
          expect(withCodexSqliteHome(layout, {}).CODEX_SQLITE_HOME).toBe(sharedHome);
          expect(
            withCodexSqliteHome(layout, { CODEX_SQLITE_HOME: "/custom" }).CODEX_SQLITE_HOME,
          ).toBe("/custom");
          const direct = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome }),
          );
          expect(withCodexSqliteHome(direct, {}).CODEX_SQLITE_HOME).toBeUndefined();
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

          const error = yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.flip,
          );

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

    it.effect("links shared directories as junctions when Windows refuses symlinks", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");
        yield* fileSystem.makeDirectory(path.join(sharedHome, "sessions"));

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        yield* onWindowsWithoutSymlinks(materializeCodexShadowHome(layout));
        // A second pass finds the junctions already in place.
        yield* onWindowsWithoutSymlinks(materializeCodexShadowHome(layout));
        yield* writeTextFile(path.join(shadowHome, "sessions", "rollout.jsonl"), "{}\n");

        expect(yield* fileSystem.readLink(path.join(shadowHome, "sessions"))).toBe(
          path.join(sharedHome, "sessions"),
        );
        expect(yield* fileSystem.exists(path.join(sharedHome, "sessions", "rollout.jsonl"))).toBe(
          true,
        );
      }),
    );

    it.effect("keeps shared files local when Windows refuses symlinks", () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-shared-");
        const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
        const shadowHome = path.join(shadowRoot, "shadow");
        yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');
        yield* writeTextFile(path.join(sharedHome, "installation_id"), "shared\n");
        // Codex created its own copy after an earlier pass could not link the shared one.
        yield* writeTextFile(path.join(shadowHome, "installation_id"), "shadow\n");

        const layout = yield* resolveCodexHomeLayout(
          decodeCodexSettings({
            homePath: sharedHome,
            shadowHomePath: shadowHome,
          }),
        );

        yield* onWindowsWithoutSymlinks(materializeCodexShadowHome(layout));

        expect(yield* fileSystem.exists(path.join(shadowHome, "config.toml"))).toBe(false);
        expect(yield* fileSystem.readFileString(path.join(shadowHome, "installation_id"))).toBe(
          "shadow\n",
        );
      }),
    );
  });
});
