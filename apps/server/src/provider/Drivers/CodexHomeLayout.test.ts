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
  codexHookTrustLaunchArgs,
  materializeCodexShadowHome,
  resolveCodexHomeLayout,
  shareCodexSessionFile,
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

    // Codex keys hook trust by the path it loads hooks.json from, which differs in a shadow home.
    it.effect.skipIf(!symlinksSupported)(
      "keeps hooks approved in the shared home trusted in the shadow home",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const hookKey = (home: string) => `${path.join(home, "hooks.json")}:pre_tool_use:0:0`;

          yield* writeTextFile(path.join(sharedHome, "hooks.json"), '{"hooks":{}}\n');
          yield* writeTextFile(
            path.join(sharedHome, "config.toml"),
            `[hooks.state.${JSON.stringify(hookKey(sharedHome))}]\ntrusted_hash = "sha256:approved"\nenabled = false\n`,
          );

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          yield* materializeCodexShadowHome(layout);

          const config = yield* fileSystem.readFileString(path.join(shadowHome, "config.toml"));
          const launchArgs = yield* codexHookTrustLaunchArgs(layout, "");
          expect(`${config}\n${launchArgs}`).toContain(hookKey(shadowHome));
          expect(launchArgs).toContain("enabled=false");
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

    it.effect(
      "copies session files and keeps other files local when Windows refuses symlinks",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const sharedConfig = path.join(sharedHome, "config.toml");
          const shadowConfig = path.join(shadowHome, "config.toml");
          yield* writeTextFile(sharedConfig, 'model = "gpt-5-codex"\n');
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

          expect(yield* fileSystem.readFileString(shadowConfig)).toBe('model = "gpt-5-codex"\n');
          expect(yield* fileSystem.readFileString(path.join(shadowHome, "installation_id"))).toBe(
            "shadow\n",
          );

          // The copy follows the shared file, and a shared file created later arrives too.
          yield* writeTextFile(sharedConfig, 'model = "gpt-5.4"\n');
          yield* writeTextFile(path.join(sharedHome, "AGENTS.md"), "Answer in French.");
          yield* onWindowsWithoutSymlinks(shareCodexSessionFile(layout, "config.toml"));
          yield* onWindowsWithoutSymlinks(shareCodexSessionFile(layout, "AGENTS.md"));
          expect(yield* fileSystem.readFileString(shadowConfig)).toBe('model = "gpt-5.4"\n');
          expect(yield* fileSystem.readFileString(path.join(shadowHome, "AGENTS.md"))).toBe(
            "Answer in French.",
          );

          // A shared file that is removed takes its copy along, live and at the next setup.
          yield* fileSystem.remove(path.join(sharedHome, "AGENTS.md"));
          yield* onWindowsWithoutSymlinks(shareCodexSessionFile(layout, "AGENTS.md"));
          expect(yield* fileSystem.exists(path.join(shadowHome, "AGENTS.md"))).toBe(false);
          yield* writeTextFile(path.join(sharedHome, "AGENTS.override.md"), "Answer in German.");
          yield* onWindowsWithoutSymlinks(materializeCodexShadowHome(layout));
          yield* fileSystem.remove(path.join(sharedHome, "AGENTS.override.md"));
          yield* onWindowsWithoutSymlinks(materializeCodexShadowHome(layout));
          expect(yield* fileSystem.exists(path.join(shadowHome, "AGENTS.override.md"))).toBe(false);

          // Once Codex or the user changes the copy, it is theirs.
          yield* writeTextFile(shadowConfig, 'model = "local"\n');
          yield* writeTextFile(sharedConfig, 'model = "gpt-5.5"\n');
          yield* onWindowsWithoutSymlinks(materializeCodexShadowHome(layout));
          expect(yield* fileSystem.readFileString(shadowConfig)).toBe('model = "local"\n');
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "drops links to a shared home that is no longer the instance's",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const firstHome = yield* makeTempDir("t3code-codex-shared-");
          const secondHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          yield* writeTextFile(path.join(firstHome, "AGENTS.override.md"), "Answer in French.");
          yield* writeTextFile(path.join(firstHome, "config.toml"), 'model = "first"\n');
          yield* writeTextFile(path.join(secondHome, "config.toml"), 'model = "second"\n');

          for (const homePath of [firstHome, secondHome]) {
            yield* materializeCodexShadowHome(
              yield* resolveCodexHomeLayout(
                decodeCodexSettings({ homePath, shadowHomePath: shadowHome }),
              ),
            );
          }

          expect(yield* fileSystem.readDirectory(shadowHome)).not.toContain("AGENTS.override.md");
          expect(yield* fileSystem.readFileString(path.join(shadowHome, "config.toml"))).toBe(
            'model = "second"\n',
          );
        }),
    );

    // Codex saves project trust to config.toml, and would create a real one in the shadow home.
    it.effect.skipIf(!symlinksSupported)(
      "links a config.toml the shared home does not have yet",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );

          yield* materializeCodexShadowHome(layout);
          // As Codex does through the account folder, then the default provider in the shared home.
          yield* fileSystem.writeFileString(path.join(shadowHome, "config.toml"), "trusted\n");
          yield* materializeCodexShadowHome(layout);

          expect(yield* fileSystem.readFileString(path.join(sharedHome, "config.toml"))).toBe(
            "trusted\n",
          );
        }),
    );

    // Codex writes these in whichever home runs a thread first.
    it.effect.skipIf(!symlinksSupported)(
      "keeps a runtime file local when both homes already have their own",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          yield* writeTextFile(path.join(sharedHome, "session_index.jsonl"), "shared\n");
          yield* writeTextFile(path.join(shadowHome, "session_index.jsonl"), "shadow\n");
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5-codex"\n');

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
          );
          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
          );

          expect(
            yield* fileSystem.readFileString(path.join(shadowHome, "session_index.jsonl")),
          ).toBe("shadow\n");
          expect(yield* fileSystem.readLink(path.join(shadowHome, "config.toml"))).toBe(
            path.join(sharedHome, "config.toml"),
          );
        }),
    );
  });
});
