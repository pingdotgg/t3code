import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { CodexSettings, ProviderInstanceId } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveManagedCodexHomeLayout } from "../CodexManagedHome.ts";
import {
  CodexShadowHomeEntryConflictError,
  CodexShadowHomePathConflictError,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
  withCodexSqliteHome,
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

    it.effect.skipIf(!symlinksSupported)(
      "drops only the shadow links T3 created for a previous shared home",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const oldHome = yield* makeTempDir("t3code-codex-old-home-");
          const newHome = yield* makeTempDir("t3code-codex-new-home-");
          const elsewhere = yield* makeTempDir("t3code-codex-elsewhere-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* writeTextFile(path.join(oldHome, "config.toml"), 'model = "old"\n');
          yield* writeTextFile(path.join(oldHome, "rules.md"), "old\n");
          yield* writeTextFile(path.join(elsewhere, "hooks.json"), "{}\n");
          yield* writeTextFile(path.join(newHome, "rules.md"), "new\n");

          const materialize = (homePath: string) =>
            resolveCodexHomeLayout(
              decodeCodexSettings({ homePath, shadowHomePath: shadowHome }),
            ).pipe(Effect.flatMap(materializeCodexShadowHome));

          // A link the user created themselves, pointing into the old home before T3 ran.
          yield* writeTextFile(path.join(oldHome, "notes.md"), "notes\n");
          yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
          yield* fileSystem.symlink(
            path.join(oldHome, "notes.md"),
            path.join(shadowHome, "notes.md"),
          );

          yield* materialize(oldHome);
          yield* writeTextFile(path.join(shadowHome, "local-note.txt"), "keep\n");
          yield* fileSystem.symlink(
            path.join(elsewhere, "hooks.json"),
            path.join(shadowHome, "hooks.json"),
          );
          expect(yield* fileSystem.readLink(path.join(shadowHome, "config.toml"))).toBe(
            path.join(oldHome, "config.toml"),
          );

          // Re-materializing against the same home keeps every link.
          yield* materialize(oldHome);
          expect(yield* fileSystem.readLink(path.join(shadowHome, "config.toml"))).toBe(
            path.join(oldHome, "config.toml"),
          );

          yield* materialize(newHome);

          expect(yield* fileSystem.exists(path.join(shadowHome, "config.toml"))).toBe(false);
          expect(yield* fileSystem.readLink(path.join(shadowHome, "rules.md"))).toBe(
            path.join(newHome, "rules.md"),
          );
          expect(yield* fileSystem.readLink(path.join(shadowHome, "hooks.json"))).toBe(
            path.join(elsewhere, "hooks.json"),
          );
          // The user-created link into the old home is not T3's to remove.
          expect(yield* fileSystem.readLink(path.join(shadowHome, "notes.md"))).toBe(
            path.join(oldHome, "notes.md"),
          );
          expect(yield* fileSystem.readFileString(path.join(shadowHome, "local-note.txt"))).toBe(
            "keep\n",
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "keeps the ownership manifest shadow-local and replaces it atomically",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-manifest-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-manifest-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          // A shared home that was itself a shadow home carries its own bookkeeping files.
          yield* writeTextFile(path.join(sharedHome, "config.toml"), "x\n");
          yield* writeTextFile(path.join(sharedHome, ".t3-owned-links.json"), '{"keep":"me"}');
          yield* writeTextFile(path.join(sharedHome, ".t3-owned-links.json.tmp"), "{}");

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          yield* materializeCodexShadowHome(layout);
          yield* materializeCodexShadowHome(layout);

          expect(
            yield* fileSystem.readFileString(path.join(sharedHome, ".t3-owned-links.json")),
          ).toBe('{"keep":"me"}');
          const manifest = path.join(shadowHome, ".t3-owned-links.json");
          expect(yield* fileSystem.readLink(manifest).pipe(Effect.result)).toMatchObject({
            _tag: "Failure",
          });
          const owned = JSON.parse(yield* fileSystem.readFileString(manifest));
          expect(owned).toMatchObject({ "config.toml": path.join(sharedHome, "config.toml") });
          expect(owned).not.toHaveProperty(".t3-owned-links.json");
          expect(yield* fileSystem.exists(path.join(shadowHome, ".t3-owned-links.json.tmp"))).toBe(
            false,
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "retains ownership of links created before a later step failed",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const oldHome = yield* makeTempDir("t3code-codex-partial-old-");
          const newHome = yield* makeTempDir("t3code-codex-partial-new-");
          const shadowRoot = yield* makeTempDir("t3code-codex-partial-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          yield* writeTextFile(path.join(oldHome, "config.toml"), "old\n");
          yield* writeTextFile(path.join(oldHome, "auth.json"), "{}\n");
          yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
          // A linked auth.json makes materialization fail after the other links are created.
          yield* fileSystem.symlink(
            path.join(oldHome, "auth.json"),
            path.join(shadowHome, "auth.json"),
          );

          const materialize = (homePath: string) =>
            resolveCodexHomeLayout(
              decodeCodexSettings({ homePath, shadowHomePath: shadowHome }),
            ).pipe(Effect.flatMap(materializeCodexShadowHome));

          expect((yield* materialize(oldHome).pipe(Effect.result))._tag).toBe("Failure");
          expect(yield* fileSystem.readLink(path.join(shadowHome, "config.toml"))).toBe(
            path.join(oldHome, "config.toml"),
          );

          yield* fileSystem.remove(path.join(shadowHome, "auth.json"));
          yield* writeTextFile(path.join(shadowHome, "auth.json"), "{}\n");
          yield* materialize(oldHome);
          yield* materialize(newHome);

          expect(yield* fileSystem.exists(path.join(shadowHome, "config.toml"))).toBe(false);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "reports a failed ownership write and leaves no untracked links behind",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-persist-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-persist-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          yield* writeTextFile(path.join(sharedHome, "config.toml"), "x\n");
          // A directory in the temp file's place makes the manifest write fail.
          yield* fileSystem.makeDirectory(path.join(shadowHome, ".t3-owned-links.json.tmp"), {
            recursive: true,
          });

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          expect((yield* materializeCodexShadowHome(layout).pipe(Effect.result))._tag).toBe(
            "Failure",
          );
          expect(yield* fileSystem.exists(path.join(shadowHome, "config.toml"))).toBe(false);

          yield* fileSystem.remove(path.join(shadowHome, ".t3-owned-links.json.tmp"));
          yield* materializeCodexShadowHome(layout);
          expect(
            JSON.parse(
              yield* fileSystem.readFileString(path.join(shadowHome, ".t3-owned-links.json")),
            ),
          ).toMatchObject({ "config.toml": path.join(sharedHome, "config.toml") });
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "records a link whose creation is interrupted while symlink is in flight",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-interrupt-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-interrupt-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          yield* writeTextFile(path.join(sharedHome, "config.toml"), "x\n");
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );

          const started = yield* Deferred.make<void>();
          const release = yield* Deferred.make<void>();
          // The symlink call pauses after the link exists, so the interruption lands mid-flight.
          const pausedFileSystem: FileSystem.FileSystem = {
            ...fileSystem,
            symlink: (target, link) =>
              path.basename(link) === "config.toml"
                ? fileSystem
                    .symlink(target, link)
                    .pipe(
                      Effect.andThen(Deferred.succeed(started, undefined)),
                      Effect.andThen(Deferred.await(release)),
                    )
                : fileSystem.symlink(target, link),
          };

          const fiber = yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, pausedFileSystem),
            Effect.forkChild,
          );
          yield* Deferred.await(started);
          const interrupting = yield* Effect.forkChild(Fiber.interrupt(fiber));
          // Let the interruption reach the paused symlink call before it is allowed to finish.
          for (let turn = 0; turn < 20; turn += 1) yield* Effect.yieldNow;
          yield* Deferred.succeed(release, undefined);
          yield* Fiber.join(interrupting);

          expect(
            JSON.parse(
              yield* fileSystem.readFileString(path.join(shadowHome, ".t3-owned-links.json")),
            ),
          ).toMatchObject({ "config.toml": path.join(sharedHome, "config.toml") });
        }),
    );

    it.effect("managed homes share the inherited CODEX_HOME instead of ~/.codex", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const sharedHome = yield* makeTempDir("t3code-codex-env-home-");
        const stateDir = yield* makeTempDir("t3code-codex-state-");
        const resolve = (instanceId: string, homePath: string, environment: NodeJS.ProcessEnv) =>
          resolveManagedCodexHomeLayout(
            stateDir,
            ProviderInstanceId.make(instanceId),
            decodeCodexSettings({ homePath }),
            environment,
          );

        expect(yield* resolve("codex", "", { CODEX_HOME: sharedHome })).toMatchObject({
          mode: "direct",
          sharedHomePath: sharedHome,
          effectiveHomePath: sharedHome,
        });
        expect(yield* resolve("codex-work", "", { CODEX_HOME: sharedHome })).toMatchObject({
          mode: "authOverlay",
          sharedHomePath: sharedHome,
          effectiveHomePath: path.join(stateDir, "providers", "codex", "codex-work", "shadow"),
        });
        // A configured home wins over the environment.
        expect(
          (yield* resolve("codex-work", "/configured/home", { CODEX_HOME: sharedHome }))
            .sharedHomePath,
        ).toBe("/configured/home");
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
