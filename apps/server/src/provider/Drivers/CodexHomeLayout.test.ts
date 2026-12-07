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
        const launchArgs = codexHomeLaunchArgs(path, layout, "");
        const expectedSource = path.join(
          shadowHome,
          ".tmp",
          "bundled-marketplaces",
          "openai-bundled",
        );
        expect(codexAppServerArgs(launchArgs)).toContain(
          `marketplaces.openai-bundled.source=${JSON.stringify(expectedSource)}`,
        );

        const winPath = {
          ...path,
          join: (...segments: ReadonlyArray<string>) => segments.join("\\"),
        } as Path.Path;
        const winShadowHome = "C:\\Users\\dev\\.t3\\codex-shadow";
        const winLaunchArgs = codexHomeLaunchArgs(
          winPath,
          { ...layout, effectiveHomePath: winShadowHome },
          "",
        );
        expect(codexAppServerArgs(winLaunchArgs)).toContain(
          `marketplaces.openai-bundled.source=${JSON.stringify(
            `${winShadowHome}\\.tmp\\bundled-marketplaces\\openai-bundled`,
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
          yield* writeTextFile(path.join(sharedHome, ".tmp", "git-scratch", "tmp.txt"), "scratch");
          yield* writeTextFile(
            path.join(sharedHome, "sessions", "2026", "12", "06", "rollout-shared.jsonl"),
            `${JSON.stringify({ type: "session_meta", payload: { id: "std-1", model_provider: "openai" } })}\n`,
          );
          yield* writeTextFile(
            path.join(sharedHome, "sessions", "2026", "12", "06", "rollout-managed.jsonl"),
            `${JSON.stringify({ type: "session_meta", payload: { id: "mgd-1", model_provider: "openai_token_sharing" } })}\n{"type":"turn"}\n`,
          );
          yield* writeTextFile(
            path.join(sharedHome, "archived_sessions", "rollout-archived-managed.jsonl"),
            `${JSON.stringify({ type: "session_meta", payload: { id: "mgd-2", model_provider: "openai_token_sharing" } })}\n`,
          );
          yield* writeTextFile(path.join(sharedHome, "state_5.sqlite"), "shared-db");
          yield* writeTextFile(path.join(sharedHome, "session_index.jsonl"), "{}\n");
          yield* writeTextFile(path.join(sharedHome, "auth.json"), '{"shared":true}\n');

          // Simulate a pre-upgrade managed shadow home with symlinks into ~/.codex session state.
          yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
          yield* fileSystem.symlink(
            path.join(sharedHome, "sessions"),
            path.join(shadowHome, "sessions"),
          );
          yield* fileSystem.symlink(path.join(sharedHome, ".tmp"), path.join(shadowHome, ".tmp"));
          yield* fileSystem.symlink(
            path.join(sharedHome, "state_5.sqlite"),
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
          expect(yield* fileSystem.exists(path.join(shadowHome, ".tmp", "git-scratch"))).toBe(
            false,
          );

          // Session and SQLite symlinks were detached; only managed rollouts were migrated locally.
          const sessionsLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "sessions"))
            .pipe(Effect.result);
          expect(sessionsLinkResult._tag).toBe("Failure");
          expect(
            yield* fileSystem.readFileString(
              path.join(shadowHome, "sessions", "2026", "12", "06", "rollout-managed.jsonl"),
            ),
          ).toContain("openai_token_sharing");
          expect(
            yield* fileSystem.exists(
              path.join(shadowHome, "archived_sessions", "rollout-archived-managed.jsonl"),
            ),
          ).toBe(true);
          expect(
            yield* fileSystem.exists(
              path.join(shadowHome, "sessions", "2026", "12", "06", "rollout-shared.jsonl"),
            ),
          ).toBe(false);
          expect(yield* fileSystem.exists(path.join(shadowHome, "state_5.sqlite"))).toBe(false);
          expect(yield* fileSystem.exists(path.join(shadowHome, "session_index.jsonl"))).toBe(
            false,
          );
          expect(yield* fileSystem.exists(path.join(shadowHome, "auth.json"))).toBe(false);
          expect(
            yield* fileSystem.exists(
              path.join(sharedHome, "sessions", "2026", "12", "06", "rollout-shared.jsonl"),
            ),
          ).toBe(true);
          expect(yield* fileSystem.readFileString(path.join(sharedHome, "state_5.sqlite"))).toBe(
            "shared-db",
          );
          expect(yield* fileSystem.readFileString(path.join(shadowHome, "local-note.txt"))).toBe(
            "keep-local",
          );

          // Runtime-state symlinks pointing at an older shared home path must also be detached
          // when the configured shared home changes, without touching the older home's files.
          const oldSharedHome = yield* makeTempDir("t3code-codex-old-shared-");
          const newSharedHome = yield* makeTempDir("t3code-codex-new-shared-");
          const switchedShadow = path.join(shadowRoot, "switched-shadow");
          yield* writeTextFile(
            path.join(oldSharedHome, "sessions", "2026", "12", "06", "rollout-old.jsonl"),
            `${JSON.stringify({ type: "session_meta", payload: { id: "old-1", model_provider: "openai" } })}\n`,
          );
          yield* writeTextFile(path.join(oldSharedHome, "state_5.sqlite"), "old-shared-db");
          yield* writeTextFile(path.join(newSharedHome, "config.toml"), 'model = "gpt-5.5"\n');
          yield* fileSystem.makeDirectory(switchedShadow, { recursive: true });
          yield* fileSystem.symlink(
            path.join(oldSharedHome, "sessions"),
            path.join(switchedShadow, "sessions"),
          );
          yield* fileSystem.symlink(
            path.join(oldSharedHome, "state_5.sqlite"),
            path.join(switchedShadow, "state_5.sqlite"),
          );

          const switchedLayout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: newSharedHome,
              shadowHomePath: switchedShadow,
            }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );
          yield* materializeCodexShadowHome(switchedLayout);

          expect(
            (yield* fileSystem.readLink(path.join(switchedShadow, "sessions")).pipe(Effect.result))
              ._tag,
          ).toBe("Failure");
          expect(yield* fileSystem.exists(path.join(switchedShadow, "state_5.sqlite"))).toBe(false);
          expect(yield* fileSystem.readLink(path.join(switchedShadow, "config.toml"))).toBe(
            path.join(newSharedHome, "config.toml"),
          );
          expect(yield* fileSystem.readFileString(path.join(oldSharedHome, "state_5.sqlite"))).toBe(
            "old-shared-db",
          );
        }),
    );

    it.effect(
      "configOverlay copies and refreshes shared config files on Windows without symlink privileges, and propagates junction errors",
      () =>
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-win-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-win-shadow-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5.4"\n');
          yield* writeTextFile(path.join(sharedHome, "AGENTS.md"), "# Initial rules\n");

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

          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );

          expect(yield* realFs.readFileString(path.join(shadowHome, "config.toml"))).toBe(
            'model = "gpt-5.4"\n',
          );
          expect(yield* realFs.readFileString(path.join(shadowHome, "AGENTS.md"))).toBe(
            "# Initial rules\n",
          );

          // Shared file updates refresh the copied files; deletions remove unmodified copies.
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5.5"\n');
          yield* realFs.remove(path.join(sharedHome, "AGENTS.md"));

          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );

          expect(yield* realFs.readFileString(path.join(shadowHome, "config.toml"))).toBe(
            'model = "gpt-5.5"\n',
          );
          expect(yield* realFs.exists(path.join(shadowHome, "AGENTS.md"))).toBe(false);

          // Deleting a tracked shadow copy recreates it instead of failing to read it.
          yield* realFs.remove(path.join(shadowHome, "config.toml"));
          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          expect(yield* realFs.readFileString(path.join(shadowHome, "config.toml"))).toBe(
            'model = "gpt-5.5"\n',
          );

          // Locally edited copied files stay owned across shared deletion and re-creation.
          yield* writeTextFile(path.join(sharedHome, "AGENTS.md"), "# Recreated rules\n");
          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          yield* writeTextFile(path.join(shadowHome, "AGENTS.md"), "# User local override\n");
          yield* realFs.remove(path.join(sharedHome, "AGENTS.md"));
          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          expect(yield* realFs.readFileString(path.join(shadowHome, "AGENTS.md"))).toBe(
            "# User local override\n",
          );
          yield* writeTextFile(path.join(sharedHome, "AGENTS.md"), "# Shared again\n");
          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          expect(yield* realFs.readFileString(path.join(shadowHome, "AGENTS.md"))).toBe(
            "# User local override\n",
          );

          // A failed manifest write leaves no untracked shadow copy that breaks retry.
          const retryShadow = path.join(shadowRoot, "retry-shadow");
          const retryLayout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: retryShadow,
            }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );
          let failManifestOnce = true;
          const flakyManifestFs: FileSystem.FileSystem = {
            ...epermFs,
            writeFileString: (target, data, options) => {
              if (failManifestOnce && target.endsWith(".t3-shared-config-copies.json")) {
                failManifestOnce = false;
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "writeFileString",
                    pathOrDescriptor: target,
                  }),
                );
              }
              return realFs.writeFileString(target, data, options);
            },
          };
          const manifestErr = yield* materializeCodexShadowHome(retryLayout).pipe(
            Effect.provideService(FileSystem.FileSystem, flakyManifestFs),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.flip,
          );
          expect(manifestErr).toBeInstanceOf(CodexShadowHomeFileSystemError);
          yield* materializeCodexShadowHome(retryLayout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          expect(yield* realFs.readFileString(path.join(retryShadow, "config.toml"))).toBe(
            'model = "gpt-5.5"\n',
          );

          // An interrupted pending copy followed by a local edit must be preserved both on sync
          // and when the shared source file is removed (including legacy pending records without baseline).
          const pendingShadow = path.join(shadowRoot, "pending-shadow");
          const pendingShared = yield* makeTempDir("t3code-codex-win-pending-shared-");
          yield* writeTextFile(path.join(pendingShared, "AGENTS.md"), "# Original shared\n");
          yield* writeTextFile(path.join(pendingShared, "instructions.md"), "# Legacy shared\n");
          yield* writeTextFile(path.join(pendingShared, "rules"), "# Unmodified pending\n");
          yield* writeTextFile(path.join(pendingShadow, "AGENTS.md"), "# Edited after crash\n");
          yield* writeTextFile(
            path.join(pendingShadow, "instructions.md"),
            "# Edited legacy pending\n",
          );
          yield* writeTextFile(path.join(pendingShadow, "rules"), "# Unmodified pending\n");
          yield* writeTextFile(
            path.join(pendingShadow, ".t3-shared-config-copies.json"),
            JSON.stringify({
              "AGENTS.md": { pending: true, content: "# Original shared\n" },
              "instructions.md": { pending: true },
              rules: { pending: true, content: "# Unmodified pending\n" },
            }),
          );
          const pendingLayout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: pendingShared,
              shadowHomePath: pendingShadow,
            }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );
          // Sync with shared sources present must not overwrite locally edited pending copies.
          yield* materializeCodexShadowHome(pendingLayout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          expect(yield* realFs.readFileString(path.join(pendingShadow, "AGENTS.md"))).toBe(
            "# Edited after crash\n",
          );
          expect(yield* realFs.readFileString(path.join(pendingShadow, "instructions.md"))).toBe(
            "# Edited legacy pending\n",
          );
          expect(yield* realFs.readFileString(path.join(pendingShadow, "rules"))).toBe(
            "# Unmodified pending\n",
          );
          // Removing shared sources preserves edited pending files and removes the proved unmodified one.
          yield* realFs.remove(path.join(pendingShared, "AGENTS.md"));
          yield* realFs.remove(path.join(pendingShared, "instructions.md"));
          yield* realFs.remove(path.join(pendingShared, "rules"));
          yield* materializeCodexShadowHome(pendingLayout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );
          expect(yield* realFs.readFileString(path.join(pendingShadow, "AGENTS.md"))).toBe(
            "# Edited after crash\n",
          );
          expect(yield* realFs.readFileString(path.join(pendingShadow, "instructions.md"))).toBe(
            "# Edited legacy pending\n",
          );
          expect(yield* realFs.exists(path.join(pendingShadow, "rules"))).toBe(false);

          // An unrelated pre-existing untracked shadow file still raises an entry conflict.
          const conflictShadow = path.join(shadowRoot, "conflict-shadow");
          yield* writeTextFile(path.join(conflictShadow, "config.toml"), 'model = "untracked"\n');
          const conflictLayout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: conflictShadow,
            }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );
          const conflictErr = yield* materializeCodexShadowHome(conflictLayout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.flip,
          );
          expect(conflictErr).toBeInstanceOf(CodexShadowHomeEntryConflictError);

          // Junction creation errors must propagate rather than being silently ignored.
          const brokenShadow = path.join(shadowRoot, "broken-shadow");
          const brokenLayout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: brokenShadow,
            }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );
          const failingStatFs: FileSystem.FileSystem = {
            ...epermFs,
            stat: (target) =>
              target.endsWith("skills")
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "stat",
                      pathOrDescriptor: target,
                    }),
                  )
                : realFs.stat(target),
          };
          const error = yield* materializeCodexShadowHome(brokenLayout).pipe(
            Effect.provideService(FileSystem.FileSystem, failingStatFs),
            Effect.provideService(HostProcess.Platform, "win32"),
            Effect.flip,
          );
          expect(error).toBeInstanceOf(CodexShadowHomeFileSystemError);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "treats concurrent EEXIST symlink creation for the same target as idempotent",
      () =>
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-race-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-race-shadow-");
          const shadowHome = path.join(shadowRoot, "shadow");
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "gpt-5.4"\n');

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

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );

          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, racingFs),
          );

          expect(yield* realFs.readLink(path.join(shadowHome, "config.toml"))).toBe(
            path.join(sharedHome, "config.toml"),
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "migrates compressed .jsonl.zst rollouts and >64 KiB session_meta headers, and retries after transient read errors",
      () =>
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-mig-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-mig-shadow-");
          const shadowHome = path.join(shadowRoot, "shadow");

          const zstManagedPath = path.join(
            sharedHome,
            "sessions",
            "2026",
            "12",
            "06",
            "rollout-zst-managed.jsonl.zst",
          );
          const zstStandardPath = path.join(
            sharedHome,
            "sessions",
            "2026",
            "12",
            "06",
            "rollout-zst-standard.jsonl.zst",
          );
          const largeHeaderPath = path.join(
            sharedHome,
            "sessions",
            "2026",
            "12",
            "06",
            "rollout-large-meta.jsonl",
          );

          yield* realFs.makeDirectory(path.dirname(zstManagedPath), { recursive: true });
          yield* realFs.writeFile(
            zstManagedPath,
            NodeZlib.zstdCompressSync(
              Buffer.from(
                `${JSON.stringify({
                  type: "session_meta",
                  payload: { id: "zst-managed-1", model_provider: "openai_token_sharing" },
                })}\n{"type":"event_msg"}\n`,
                "utf8",
              ),
            ),
          );
          yield* realFs.writeFile(
            zstStandardPath,
            NodeZlib.zstdCompressSync(
              Buffer.from(
                `${JSON.stringify({
                  type: "session_meta",
                  payload: { id: "zst-std-1", model_provider: "openai" },
                })}\n`,
                "utf8",
              ),
            ),
          );
          yield* writeTextFile(
            largeHeaderPath,
            `${JSON.stringify({
              type: "session_meta",
              payload: {
                id: "large-meta-1",
                base_instructions: { text: "x".repeat(72 * 1024) },
                model_provider: "openai_token_sharing",
              },
            })}\n{"type":"event_msg"}\n`,
          );
          const legacyMtimeMs = Date.parse("2026-08-01T00:00:00.000Z");
          const legacyMtimeSec = legacyMtimeMs / 1000;
          yield* realFs.utimes(zstManagedPath, legacyMtimeSec, legacyMtimeSec);
          yield* realFs.utimes(largeHeaderPath, legacyMtimeSec, legacyMtimeSec);

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );

          // Fail reading sharedHome/sessions once: migration must not write its completion marker.
          let failSessionsReadOnce = true;
          const flakyFs: FileSystem.FileSystem = {
            ...realFs,
            readDirectory: (target, options) => {
              if (failSessionsReadOnce && target === path.join(sharedHome, "sessions")) {
                failSessionsReadOnce = false;
                return Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "readDirectory",
                    pathOrDescriptor: target,
                  }),
                );
              }
              return realFs.readDirectory(target, options);
            },
          };

          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, flakyFs),
          );
          expect(
            yield* realFs.exists(path.join(shadowHome, ".t3-legacy-rollouts-migrated.json")),
          ).toBe(false);
          expect(
            yield* realFs.exists(
              path.join(
                shadowHome,
                "sessions",
                "2026",
                "12",
                "06",
                "rollout-zst-managed.jsonl.zst",
              ),
            ),
          ).toBe(false);

          // Retry succeeds: migrates .jsonl.zst and >64 KiB header, skips standard .jsonl.zst, writes marker.
          yield* materializeCodexShadowHome(layout);
          expect(
            yield* realFs.exists(path.join(shadowHome, ".t3-legacy-rollouts-migrated.json")),
          ).toBe(true);
          const migratedZstPath = path.join(
            shadowHome,
            "sessions",
            "2026",
            "12",
            "06",
            "rollout-zst-managed.jsonl.zst",
          );
          const migratedLargePath = path.join(
            shadowHome,
            "sessions",
            "2026",
            "12",
            "06",
            "rollout-large-meta.jsonl",
          );
          expect(yield* realFs.exists(migratedZstPath)).toBe(true);
          expect(yield* realFs.exists(migratedLargePath)).toBe(true);
          const migratedZstStat = yield* realFs.stat(migratedZstPath);
          const migratedLargeStat = yield* realFs.stat(migratedLargePath);
          expect(Option.getOrUndefined(migratedZstStat.mtime)?.getTime()).toBe(legacyMtimeMs);
          expect(Option.getOrUndefined(migratedLargeStat.mtime)?.getTime()).toBe(legacyMtimeMs);
          expect(
            yield* realFs.exists(
              path.join(
                shadowHome,
                "sessions",
                "2026",
                "12",
                "06",
                "rollout-zst-standard.jsonl.zst",
              ),
            ),
          ).toBe(false);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "publishes migrated rollouts exclusively and serializes concurrent materialization without overwriting newer turns",
      () =>
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-excl-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-excl-shadow-");
          const shadowHome = path.join(shadowRoot, "shadow");

          const relPath = path.join("sessions", "2026", "12", "06", "rollout-concurrent.jsonl");
          const oldTurn = `${JSON.stringify({
            type: "session_meta",
            payload: { id: "conc-1", model_provider: "openai_token_sharing" },
          })}\n{"type":"turn","seq":1}\n`;
          const newerTurn = `${oldTurn}{"type":"turn","seq":2}\n`;
          const sourceMtimeMs = Date.parse("2026-08-01T00:00:00.000Z");
          const newerMtimeMs = Date.parse("2026-12-01T00:00:00.000Z");
          yield* writeTextFile(path.join(sharedHome, relPath), oldTurn);
          yield* realFs.utimes(
            path.join(sharedHome, relPath),
            sourceMtimeMs / 1000,
            sourceMtimeMs / 1000,
          );

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({
              homePath: sharedHome,
              shadowHomePath: shadowHome,
            }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );

          // Pause right before publish (when ensuring the rollout destination directory) and write
          // a newer turn at the destination before NodeFSP.copyFile / NodeFSP.link executes.
          const stagingReached = yield* Deferred.make<void>();
          const releaseStaging = yield* Deferred.make<void>();
          const destRolloutPath = path.join(shadowHome, relPath);
          const pausedFs: FileSystem.FileSystem = {
            ...realFs,
            makeDirectory: (target, options) =>
              Effect.gen(function* () {
                const result = yield* realFs.makeDirectory(target, options);
                if (target === path.dirname(destRolloutPath)) {
                  yield* Deferred.succeed(stagingReached, undefined);
                  yield* Deferred.await(releaseStaging);
                }
                return result;
              }),
          };

          const firstFiber = yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, pausedFs),
            Effect.forkChild,
          );
          yield* Deferred.await(stagingReached);

          // A second materialization for the same shadow home must block behind the semaphore
          // until the first fiber finishes; verify it does not enter protected FS work early.
          let secondEnteredProtectedWork = false;
          const secondFs: FileSystem.FileSystem = {
            ...realFs,
            makeDirectory: (target, options) => {
              secondEnteredProtectedWork = true;
              return realFs.makeDirectory(target, options);
            },
          };
          const secondFiber = yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, secondFs),
            Effect.forkChild,
          );
          yield* Effect.yieldNow;
          yield* Effect.yieldNow;
          expect(secondEnteredProtectedWork).toBe(false);

          // While the first fiber is still paused before publication, an external writer creates
          // the destination with a newer turn and newer mtime.
          yield* writeTextFile(destRolloutPath, newerTurn);
          yield* realFs.utimes(destRolloutPath, newerMtimeMs / 1000, newerMtimeMs / 1000);
          yield* Deferred.succeed(releaseStaging, undefined);

          yield* Fiber.join(firstFiber);
          yield* Fiber.join(secondFiber);

          expect(secondEnteredProtectedWork).toBe(true);
          // Exclusive publication must never clobber the newer destination file or its timestamp.
          expect(yield* realFs.readFileString(destRolloutPath)).toBe(newerTurn);
          const destStat = yield* realFs.stat(destRolloutPath);
          expect(Option.getOrUndefined(destStat.mtime)?.getTime()).toBe(newerMtimeMs);
        }),
    );
  });
});
