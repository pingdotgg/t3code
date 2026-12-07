import * as NodeZlib from "node:zlib";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Schema from "effect/Schema";

import { CodexSettings } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { codexAppServerArgs } from "../codexLaunchArgs.ts";
import {
  CodexShadowHomeEntryConflictError,
  CodexShadowHomeFileSystemError,
  CodexShadowHomePathConflictError,
  codexHomeLaunchArgs,
  materializeCodexShadowHome,
  migrateLegacyManagedRolloutByThreadId,
  resolveCodexHomeLayout,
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

    it.effect("scopes configOverlay continuation to the isolated home and provider", () =>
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
          { mode: "configOverlay", modelProvider: "openai_token_sharing" },
        );

        expect(layout).toMatchObject({
          mode: "configOverlay",
          sharedHomePath: sharedHome,
          effectiveHomePath: shadowHome,
          continuationKey: `codex:home:${shadowHome}:provider:openai_token_sharing`,
          modelProvider: "openai_token_sharing",
        });
        expect(codexAppServerArgs(codexHomeLaunchArgs(path, layout, ""))).toContain(
          `marketplaces.openai-bundled.source=${JSON.stringify(
            path.join(shadowHome, ".tmp", "bundled-marketplaces", "openai-bundled"),
          )}`,
        );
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

    it.effect.skipIf(!symlinksSupported)(
      "configOverlay shares user config while isolating sessions and detaching legacy session symlinks",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const oldSharedHome = yield* makeTempDir("t3code-codex-old-shared-");
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5.4"\n');
          yield* writeTextFile(path.join(sharedHome, "AGENTS.md"), "# Shared rules\n");
          yield* writeTextFile(
            path.join(
              sharedHome,
              ".tmp",
              "bundled-marketplaces",
              "openai-bundled",
              "marketplace.json",
            ),
            '{"name":"openai-bundled"}\n',
          );
          yield* writeTextFile(path.join(sharedHome, "sessions", "rollout.jsonl"), "{}\n");
          yield* writeTextFile(path.join(oldSharedHome, "state_5.sqlite"), "old-shared-db");
          yield* writeTextFile(path.join(sharedHome, "session_index.jsonl"), "{}\n");

          // Simulate a pre-upgrade managed shadow home with symlinks into shared session/SQLite state.
          yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
          yield* fileSystem.symlink(
            path.join(sharedHome, "sessions"),
            path.join(shadowHome, "sessions"),
          );
          yield* fileSystem.symlink(path.join(sharedHome, ".tmp"), path.join(shadowHome, ".tmp"));
          yield* fileSystem.symlink(
            path.join(oldSharedHome, "state_5.sqlite"),
            path.join(shadowHome, "state_5.sqlite"),
          );
          yield* fileSystem.symlink(
            path.join(sharedHome, "session_index.jsonl"),
            path.join(shadowHome, "session_index.jsonl"),
          );
          yield* writeTextFile(path.join(shadowHome, "local-note.txt"), "keep-local");

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );

          yield* materializeCodexShadowHome(layout);

          expect(yield* fileSystem.readLink(path.join(shadowHome, "config.toml"))).toBe(
            path.join(sharedHome, "config.toml"),
          );
          expect(yield* fileSystem.readLink(path.join(shadowHome, "AGENTS.md"))).toBe(
            path.join(sharedHome, "AGENTS.md"),
          );
          expect(yield* fileSystem.readLink(path.join(shadowHome, "skills"))).toBe(
            path.join(sharedHome, "skills"),
          );
          expect(yield* fileSystem.readLink(path.join(shadowHome, "plugins"))).toBe(
            path.join(sharedHome, "plugins"),
          );
          expect(yield* fileSystem.readLink(path.join(shadowHome, "mcp-oauth-locks"))).toBe(
            path.join(sharedHome, "mcp-oauth-locks"),
          );
          expect(
            yield* fileSystem.readLink(path.join(shadowHome, ".tmp", "bundled-marketplaces")),
          ).toBe(path.join(sharedHome, ".tmp", "bundled-marketplaces"));

          // Legacy session/SQLite symlinks were detached without touching any shared home.
          expect(yield* fileSystem.exists(path.join(shadowHome, "sessions"))).toBe(false);
          expect(yield* fileSystem.exists(path.join(shadowHome, "state_5.sqlite"))).toBe(false);
          expect(yield* fileSystem.exists(path.join(shadowHome, "session_index.jsonl"))).toBe(
            false,
          );
          expect(yield* fileSystem.exists(path.join(sharedHome, "sessions", "rollout.jsonl"))).toBe(
            true,
          );
          expect(yield* fileSystem.readFileString(path.join(oldSharedHome, "state_5.sqlite"))).toBe(
            "old-shared-db",
          );
          expect(yield* fileSystem.readFileString(path.join(shadowHome, "local-note.txt"))).toBe(
            "keep-local",
          );
        }),
    );

    it.effect(
      "configOverlay stays usable on Windows when symlink creation is denied with EPERM",
      () =>
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-win-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-win-shadow-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5.4"\n');
          yield* writeTextFile(path.join(sharedHome, "AGENTS.md"), "# Rules\n");
          yield* writeTextFile(path.join(sharedHome, "auth.json"), '{"shared":true}\n');
          yield* writeTextFile(path.join(sharedHome, "sessions", "rollout.jsonl"), "{}\n");

          const epermFs: FileSystem.FileSystem = {
            ...realFs,
            symlink: (_from, to) =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "symlink",
                  pathOrDescriptor: to,
                  cause: Object.assign(new Error("EPERM"), { code: "EPERM" }),
                }),
              ),
          };

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );

          // First run creates junctions for dirs and hash-tracked copies for files, keeping sessions/auth isolated.
          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );

          expect(yield* realFs.readFileString(path.join(shadowHome, "config.toml"))).toBe(
            'model = "gpt-5.4"\n',
          );
          expect(yield* realFs.readFileString(path.join(shadowHome, "AGENTS.md"))).toBe(
            "# Rules\n",
          );
          expect(yield* realFs.exists(path.join(shadowHome, "skills"))).toBe(true);
          expect(yield* realFs.exists(path.join(shadowHome, "plugins"))).toBe(true);
          expect(yield* realFs.exists(path.join(shadowHome, "sessions"))).toBe(false);
          expect(yield* realFs.exists(path.join(shadowHome, "auth.json"))).toBe(false);

          // Atomically replacing shared config.toml via rename refreshes the shadow copy on next setup.
          const tmpConfig = path.join(sharedHome, "config.toml.next");
          yield* writeTextFile(tmpConfig, 'model = "gpt-5.5"\n');
          yield* realFs.rename(tmpConfig, path.join(sharedHome, "config.toml"));
          // Locally editing shadow AGENTS.md preserves the edit across source updates and removal/re-creation.
          yield* writeTextFile(path.join(shadowHome, "AGENTS.md"), "# Local edit\n");
          yield* writeTextFile(path.join(sharedHome, "AGENTS.md"), "# Upstream edit\n");

          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          expect(yield* realFs.readFileString(path.join(shadowHome, "config.toml"))).toBe(
            'model = "gpt-5.5"\n',
          );
          expect(yield* realFs.readFileString(path.join(shadowHome, "AGENTS.md"))).toBe(
            "# Local edit\n",
          );

          // Interrupted config write leaves the prior valid copy intact and cleans up temp files so retry refreshes cleanly.
          const manifestPath = path.join(shadowHome, ".t3-shared-config-copies.json");
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5.6"\n');
          let failConfigWrite = true;
          const partialConfigWriteFs: FileSystem.FileSystem = {
            ...epermFs,
            writeFileString: (filePath, data, options) => {
              if (failConfigWrite && path.basename(filePath).includes("config.toml")) {
                failConfigWrite = false;
                return realFs.writeFileString(filePath, 'model = "', options).pipe(
                  Effect.flatMap(() =>
                    Effect.fail(
                      PlatformError.systemError({
                        _tag: "Unknown",
                        module: "FileSystem",
                        method: "writeFileString",
                        pathOrDescriptor: filePath,
                        cause: Object.assign(new Error("EIO"), { code: "EIO" }),
                      }),
                    ),
                  ),
                );
              }
              return realFs.writeFileString(filePath, data, options);
            },
          };
          const partialConfigErr = yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, partialConfigWriteFs),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.flip,
          );
          expect(partialConfigErr).toBeInstanceOf(CodexShadowHomeFileSystemError);
          expect(yield* realFs.readFileString(path.join(shadowHome, "config.toml"))).toBe(
            'model = "gpt-5.5"\n',
          );
          expect(
            (yield* realFs.readDirectory(shadowHome)).some((entry) =>
              entry.startsWith(".t3-atomic-"),
            ),
          ).toBe(false);
          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          expect(yield* realFs.readFileString(path.join(shadowHome, "config.toml"))).toBe(
            'model = "gpt-5.6"\n',
          );

          // Interrupted manifest write leaves the prior valid manifest intact so retry succeeds without entry conflicts.
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5.7"\n');
          let failManifestWrite = true;
          const partialManifestWriteFs: FileSystem.FileSystem = {
            ...epermFs,
            writeFileString: (filePath, data, options) => {
              if (
                failManifestWrite &&
                path.basename(filePath).includes(".t3-shared-config-copies.json")
              ) {
                failManifestWrite = false;
                return realFs.writeFileString(filePath, '{"config.toml":', options).pipe(
                  Effect.flatMap(() =>
                    Effect.fail(
                      PlatformError.systemError({
                        _tag: "Unknown",
                        module: "FileSystem",
                        method: "writeFileString",
                        pathOrDescriptor: filePath,
                        cause: Object.assign(new Error("EIO"), { code: "EIO" }),
                      }),
                    ),
                  ),
                );
              }
              return realFs.writeFileString(filePath, data, options);
            },
          };
          const partialManifestErr = yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, partialManifestWriteFs),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.flip,
          );
          expect(partialManifestErr).toBeInstanceOf(CodexShadowHomeFileSystemError);
          const manifestAfterFailure = yield* realFs.readFileString(manifestPath);
          expect(JSON.parse(manifestAfterFailure)).toHaveProperty("config.toml");
          expect(yield* realFs.readFileString(path.join(shadowHome, "config.toml"))).toBe(
            'model = "gpt-5.6"\n',
          );
          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          expect(yield* realFs.readFileString(path.join(shadowHome, "config.toml"))).toBe(
            'model = "gpt-5.7"\n',
          );

          // A damaged manifest recovers without overwriting local edits and resumes syncing unmodified copies.
          yield* writeTextFile(manifestPath, '{"config.toml":');
          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          expect(yield* realFs.readFileString(path.join(shadowHome, "AGENTS.md"))).toBe(
            "# Local edit\n",
          );
          expect(JSON.parse(yield* realFs.readFileString(manifestPath))).toEqual({
            "config.toml": [expect.any(String)],
            "AGENTS.md": [],
          });
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5.8"\n');
          yield* writeTextFile(path.join(sharedHome, "AGENTS.md"), "# Upstream edit 2\n");
          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          expect(yield* realFs.readFileString(path.join(shadowHome, "config.toml"))).toBe(
            'model = "gpt-5.8"\n',
          );
          expect(yield* realFs.readFileString(path.join(shadowHome, "AGENTS.md"))).toBe(
            "# Local edit\n",
          );

          // Removing shared files removes unmodified copies while keeping locally edited copies owned.
          yield* realFs.remove(path.join(sharedHome, "config.toml"));
          yield* realFs.remove(path.join(sharedHome, "AGENTS.md"));
          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          expect(yield* realFs.exists(path.join(shadowHome, "config.toml"))).toBe(false);
          expect(yield* realFs.readFileString(path.join(shadowHome, "AGENTS.md"))).toBe(
            "# Local edit\n",
          );
          // Re-adding shared AGENTS.md keeps the local edit without triggering an entry conflict.
          yield* writeTextFile(path.join(sharedHome, "AGENTS.md"), "# Re-added\n");
          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          expect(yield* realFs.readFileString(path.join(shadowHome, "AGENTS.md"))).toBe(
            "# Local edit\n",
          );

          // An unrelated pre-existing untracked shadow file still raises an entry conflict.
          const conflictShadow = path.join(shadowRoot, "conflict-shadow");
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "shared"\n');
          yield* writeTextFile(path.join(conflictShadow, "config.toml"), 'model = "untracked"\n');
          const conflictLayout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: conflictShadow }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );
          const conflictErr = yield* materializeCodexShadowHome(conflictLayout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.flip,
          );
          expect(conflictErr).toBeInstanceOf(CodexShadowHomeEntryConflictError);
        }),
    );

    it.effect(
      "migrates a single legacy managed rollout (and its history_base) on demand without touching unrelated sessions",
      () =>
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-ondemand-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-ondemand-shadow-");
          const shadowHome = path.join(shadowRoot, "shadow");

          const targetId = "019a5f00-0000-7000-8000-000000000010";
          const baseId = "019a5f00-0000-7000-8000-000000000009";
          const otherManagedId = "019a5f00-0000-7000-8000-000000000011";
          const standardOpenAiId = "019a5f00-0000-7000-8000-000000000012";
          const legacyMtimeMs = Date.parse("2026-08-01T00:00:00.000Z");

          const targetPath = path.join(
            sharedHome,
            "sessions",
            "2026",
            "12",
            "06",
            `rollout-2026-12-06T00-00-00-${targetId}.jsonl.zst`,
          );
          const basePath = path.join(
            sharedHome,
            "archived_sessions",
            `rollout-2026-12-05T00-00-00-${baseId}.jsonl`,
          );
          const otherManagedPath = path.join(
            sharedHome,
            "sessions",
            "2026",
            "12",
            "06",
            `rollout-2026-12-06T00-00-01-${otherManagedId}.jsonl`,
          );
          const standardPath = path.join(
            sharedHome,
            "sessions",
            "2026",
            "12",
            "06",
            `rollout-2026-12-06T00-00-02-${standardOpenAiId}.jsonl`,
          );

          yield* realFs.makeDirectory(path.dirname(targetPath), { recursive: true });
          yield* realFs.writeFile(
            targetPath,
            NodeZlib.zstdCompressSync(
              Buffer.from(
                `${JSON.stringify({
                  type: "session_meta",
                  payload: {
                    id: targetId,
                    model_provider: "openai_token_sharing",
                    base_instructions: { text: "x".repeat(72 * 1024) },
                    history_base: { thread_id: baseId },
                  },
                })}\n{"type":"event_msg"}\n`,
                "utf8",
              ),
            ),
          );
          yield* realFs.utimes(targetPath, legacyMtimeMs / 1000, legacyMtimeMs / 1000);
          yield* writeTextFile(
            basePath,
            `${JSON.stringify({
              type: "session_meta",
              payload: { id: baseId, model_provider: "openai_token_sharing" },
            })}\n`,
          );
          yield* writeTextFile(
            otherManagedPath,
            `${JSON.stringify({
              type: "session_meta",
              payload: { id: otherManagedId, model_provider: "openai_token_sharing" },
            })}\n`,
          );
          yield* writeTextFile(
            standardPath,
            `${JSON.stringify({
              type: "session_meta",
              payload: { id: standardOpenAiId, model_provider: "openai" },
            })}\n`,
          );

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );

          // Standard openai threads are never migrated.
          expect(yield* migrateLegacyManagedRolloutByThreadId(layout, standardOpenAiId)).toBe(
            false,
          );
          // Requested managed thread and its archived history_base are migrated with preserved mtime;
          // unrequested managed threads remain untouched.
          expect(yield* migrateLegacyManagedRolloutByThreadId(layout, targetId)).toBe(true);
          const migratedTarget = path.join(
            shadowHome,
            "sessions",
            "2026",
            "12",
            "06",
            `rollout-2026-12-06T00-00-00-${targetId}.jsonl.zst`,
          );
          const migratedBase = path.join(
            shadowHome,
            "archived_sessions",
            `rollout-2026-12-05T00-00-00-${baseId}.jsonl`,
          );
          expect(yield* realFs.exists(migratedTarget)).toBe(true);
          expect(yield* realFs.exists(migratedBase)).toBe(true);
          expect(Option.getOrUndefined((yield* realFs.stat(migratedTarget)).mtime)?.getTime()).toBe(
            legacyMtimeMs,
          );
          expect(
            yield* realFs.exists(
              path.join(
                shadowHome,
                "sessions",
                "2026",
                "12",
                "06",
                `rollout-2026-12-06T00-00-01-${otherManagedId}.jsonl`,
              ),
            ),
          ).toBe(false);
          // Re-running does not overwrite the already-migrated rollout and returns false.
          expect(yield* migrateLegacyManagedRolloutByThreadId(layout, targetId)).toBe(false);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "serializes concurrent materialization and accepts racing EEXIST links for the same target",
      () =>
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-conc-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-conc-shadow-");
          const shadowHome = path.join(shadowRoot, "shadow");
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5.4"\n');

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );

          const enteredSkills = yield* Deferred.make<void>();
          const releaseSkills = yield* Deferred.make<void>();
          let secondEnteredEarly = false;
          const pausedFirstFs: FileSystem.FileSystem = {
            ...realFs,
            symlink: (from, to) =>
              Effect.gen(function* () {
                if (to === path.join(shadowHome, "skills")) {
                  yield* Deferred.succeed(enteredSkills, undefined);
                  yield* Deferred.await(releaseSkills);
                }
                return yield* realFs.symlink(from, to);
              }),
          };
          const secondFs: FileSystem.FileSystem = {
            ...realFs,
            symlink: (from, to) => {
              secondEnteredEarly = true;
              return realFs.symlink(from, to);
            },
          };

          const firstFiber = yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, pausedFirstFs),
            Effect.forkChild,
          );
          yield* Deferred.await(enteredSkills);

          const secondFiber = yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, secondFs),
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(secondEnteredEarly).toBe(false);

          yield* Deferred.succeed(releaseSkills, undefined);
          yield* Fiber.join(firstFiber);
          yield* Fiber.join(secondFiber);

          expect(yield* realFs.readLink(path.join(shadowHome, "skills"))).toBe(
            path.join(sharedHome, "skills"),
          );

          // Cross-process EEXIST race for an already-created link to the same target is also idempotent.
          const raceShadow = path.join(shadowRoot, "race-shadow");
          const raceLayout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: raceShadow,
            }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );
          const racingFs: FileSystem.FileSystem = {
            ...realFs,
            symlink: (from, to) =>
              realFs.symlink(from, to).pipe(
                Effect.andThen(
                  Effect.fail(
                    PlatformError.systemError({
                      _tag: "AlreadyExists",
                      module: "FileSystem",
                      method: "symlink",
                      pathOrDescriptor: to,
                      cause: Object.assign(new Error("EEXIST"), { code: "EEXIST" }),
                    }),
                  ),
                ),
              ),
          };
          yield* materializeCodexShadowHome(raceLayout).pipe(
            Effect.provideService(FileSystem.FileSystem, racingFs),
          );
          expect(yield* realFs.readLink(path.join(raceShadow, "skills"))).toBe(
            path.join(sharedHome, "skills"),
          );
        }),
    );
  });
});
