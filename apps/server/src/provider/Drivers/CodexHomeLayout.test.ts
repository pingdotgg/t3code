// @effect-diagnostics nodeBuiltinImport:off - Tests verify zstd rollout migration, mtime preservation, and symlink denial fallback.
import * as NodeFSP from "node:fs/promises";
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
import {
  CodexShadowHomeEntryConflictError,
  CodexShadowHomePathConflictError,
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
          yield* writeTextFile(path.join(sharedHome, "AGENTS.md"), "# Rules\n");
          yield* writeTextFile(path.join(sharedHome, "sessions", "rollout.jsonl"), "{}\n");
          yield* writeTextFile(path.join(sharedHome, "state_5.sqlite"), "shared-db");
          yield* writeTextFile(
            path.join(
              sharedHome,
              ".tmp",
              "bundled-marketplaces",
              "openai-bundled",
              "manifest.json",
            ),
            "{}",
          );

          // Pre-upgrade authOverlay shadow home had symlinks to shared sessions and SQLite.
          yield* fileSystem.makeDirectory(shadowHome, { recursive: true });
          yield* fileSystem.symlink(
            path.join(sharedHome, "sessions"),
            path.join(shadowHome, "sessions"),
          );
          yield* fileSystem.symlink(
            path.join(sharedHome, "state_5.sqlite"),
            path.join(shadowHome, "state_5.sqlite"),
          );

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );
          expect(layout.continuationKey).toBe(
            `codex:home:${shadowHome}:provider:openai_token_sharing`,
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
          expect(
            yield* fileSystem.readLink(path.join(shadowHome, ".tmp", "bundled-marketplaces")),
          ).toBe(path.join(sharedHome, ".tmp", "bundled-marketplaces"));
          expect(yield* fileSystem.exists(path.join(shadowHome, "sessions"))).toBe(false);
          expect(yield* fileSystem.exists(path.join(shadowHome, "state_5.sqlite"))).toBe(false);
          expect(yield* fileSystem.exists(path.join(sharedHome, "sessions", "rollout.jsonl"))).toBe(
            true,
          );
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "configOverlay shares .credentials.json while keeping auth.json isolated",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* writeTextFile(
            path.join(sharedHome, ".credentials.json"),
            '{"mcp":{"oauth":"token"}}\n',
          );
          yield* writeTextFile(path.join(sharedHome, "auth.json"), '{"sharedAuth":true}\n');
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadowAuth":true}\n');

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );

          yield* materializeCodexShadowHome(layout);

          expect(yield* fileSystem.readLink(path.join(shadowHome, ".credentials.json"))).toBe(
            path.join(sharedHome, ".credentials.json"),
          );
          expect(yield* fileSystem.readLink(path.join(shadowHome, "mcp-oauth-locks"))).toBe(
            path.join(sharedHome, "mcp-oauth-locks"),
          );
          const authLinkResult = yield* fileSystem
            .readLink(path.join(shadowHome, "auth.json"))
            .pipe(Effect.result);
          expect(authLinkResult._tag).toBe("Failure");
          expect(yield* fileSystem.readFileString(path.join(shadowHome, "auth.json"))).toContain(
            "shadowAuth",
          );

          // Switching to a new shared home that has no .credentials.json must unlink the stale
          // symlink to the old home (leaving the old target intact) and detach mcp-oauth-locks so
          // locks stay private rather than pointing to the new home.
          const nextSharedHome = yield* makeTempDir("t3code-codex-shared-next-");
          const nextLayout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: nextSharedHome, shadowHomePath: shadowHome }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );
          yield* materializeCodexShadowHome(nextLayout);

          expect(yield* fileSystem.exists(path.join(shadowHome, ".credentials.json"))).toBe(false);
          expect(
            (yield* fileSystem
              .readLink(path.join(shadowHome, ".credentials.json"))
              .pipe(Effect.result))._tag,
          ).toBe("Failure");
          expect(yield* fileSystem.readFileString(path.join(sharedHome, ".credentials.json"))).toBe(
            '{"mcp":{"oauth":"token"}}\n',
          );
          expect(yield* fileSystem.exists(path.join(shadowHome, "mcp-oauth-locks"))).toBe(false);
          expect(
            (yield* fileSystem
              .readLink(path.join(shadowHome, "mcp-oauth-locks"))
              .pipe(Effect.result))._tag,
          ).toBe("Failure");

          // An independent regular per-home .credentials.json in the shadow home must be retained
          // across materializations while keeping mcp-oauth-locks private.
          yield* writeTextFile(
            path.join(shadowHome, ".credentials.json"),
            '{"mcp":{"oauth":"private-shadow-token"}}\n',
          );
          yield* fileSystem.makeDirectory(path.join(shadowHome, "mcp-oauth-locks"), {
            recursive: true,
          });
          yield* materializeCodexShadowHome(nextLayout);

          expect(
            (yield* fileSystem
              .readLink(path.join(shadowHome, ".credentials.json"))
              .pipe(Effect.result))._tag,
          ).toBe("Failure");
          expect(yield* fileSystem.readFileString(path.join(shadowHome, ".credentials.json"))).toBe(
            '{"mcp":{"oauth":"private-shadow-token"}}\n',
          );
          expect(
            (yield* fileSystem
              .readLink(path.join(shadowHome, "mcp-oauth-locks"))
              .pipe(Effect.result))._tag,
          ).toBe("Failure");
          expect(yield* fileSystem.exists(path.join(shadowHome, "mcp-oauth-locks"))).toBe(true);
        }),
    );

    it.effect(
      "migrates legacy managed .jsonl, .jsonl.zst, and rewound history_base rollouts with mtimes and exclusive publish",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          const plainId = "019a5f00-0000-7000-8000-000000000001";
          const compressedId = "019a5f00-0000-7000-8000-000000000002";
          const parentThreadId = "019a5f00-0000-7000-8000-000000000010";
          const parentRolloutId = "019a5f00-0000-7000-8000-000000000011";
          const forkChildId = "019a5f00-0000-7000-8000-000000000012";
          const cliId = "019a5f00-0000-7000-8000-000000000099";

          const plainRel = path.join("sessions", "2026", "11", "08", `rollout-${plainId}.jsonl`);
          const compressedRel = path.join(
            "sessions",
            "2026",
            "11",
            "08",
            `rollout-${compressedId}.jsonl.zst`,
          );
          const grandparentRel = path.join("archived_sessions", `rollout-${parentThreadId}.jsonl`);
          const rewoundParentRel = path.join(
            "archived_sessions",
            `rollout-${parentThreadId}_${parentRolloutId}.jsonl`,
          );
          const forkChildRel = path.join(
            "sessions",
            "2026",
            "11",
            "08",
            `rollout-${forkChildId}.jsonl`,
          );
          const cliRel = path.join("sessions", "2026", "11", "08", `rollout-${cliId}.jsonl`);
          const existingRel = path.join("sessions", "2026", "11", "08", "rollout-existing.jsonl");

          const plainContent = `${JSON.stringify({
            type: "session_meta",
            payload: { id: plainId, model_provider: "openai_token_sharing" },
          })}\n{"type":"event_msg"}\n`;
          yield* writeTextFile(path.join(sharedHome, plainRel), plainContent);
          const legacyMtimeSeconds = Math.floor(Date.parse("2026-09-01T10:00:00.000Z") / 1000);
          yield* fileSystem.utimes(
            path.join(sharedHome, plainRel),
            legacyMtimeSeconds,
            legacyMtimeSeconds,
          );

          const compressedContent = `${JSON.stringify({
            type: "session_meta",
            payload: { id: compressedId, model_provider: "openai_token_sharing" },
          })}\n{"type":"event_msg"}\n`;
          yield* fileSystem.makeDirectory(path.dirname(path.join(sharedHome, compressedRel)), {
            recursive: true,
          });
          yield* Effect.promise(() =>
            NodeFSP.writeFile(
              path.join(sharedHome, compressedRel),
              NodeZlib.zstdCompressSync(Buffer.from(compressedContent, "utf8")),
            ),
          );

          // Fork child references rewound parent by rollout ID (`parentRolloutId`), whose meta.id
          // is `parentThreadId` and whose own history_base points to the archived grandparent.
          yield* writeTextFile(
            path.join(sharedHome, grandparentRel),
            `${JSON.stringify({
              type: "session_meta",
              payload: { id: parentThreadId, model_provider: "openai" },
            })}\n`,
          );
          yield* writeTextFile(
            path.join(sharedHome, rewoundParentRel),
            `${JSON.stringify({
              type: "session_meta",
              payload: {
                id: parentThreadId,
                model_provider: "openai",
                history_base: { thread_id: parentThreadId },
              },
            })}\n`,
          );
          yield* writeTextFile(
            path.join(sharedHome, forkChildRel),
            `${JSON.stringify({
              type: "session_meta",
              payload: {
                id: forkChildId,
                model_provider: "openai_token_sharing",
                history_base: { thread_id: parentRolloutId },
              },
            })}\n`,
          );

          // Standard CLI rollout must NOT be copied into the managed shadow home.
          yield* writeTextFile(
            path.join(sharedHome, cliRel),
            `${JSON.stringify({
              type: "session_meta",
              payload: { id: cliId, model_provider: "openai" },
            })}\n`,
          );

          // Pre-existing newer rollout in shadow home must NOT be clobbered or have its mtime reset.
          const newerShadowContent = `${JSON.stringify({
            type: "session_meta",
            payload: { id: "existing-id", model_provider: "openai_token_sharing" },
          })}\n{"turn":"newer-shadow-turn"}\n`;
          yield* writeTextFile(
            path.join(sharedHome, existingRel),
            `${JSON.stringify({
              type: "session_meta",
              payload: { id: "existing-id", model_provider: "openai_token_sharing" },
            })}\n{"turn":"older-shared-turn"}\n`,
          );
          yield* writeTextFile(path.join(shadowHome, existingRel), newerShadowContent);
          const newerMtimeSeconds = Math.floor(Date.parse("2026-11-15T12:00:00.000Z") / 1000);
          yield* fileSystem.utimes(
            path.join(shadowHome, existingRel),
            newerMtimeSeconds,
            newerMtimeSeconds,
          );

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );
          yield* materializeCodexShadowHome(layout);

          expect(yield* fileSystem.readFileString(path.join(shadowHome, plainRel))).toBe(
            plainContent,
          );
          const migratedStat = yield* fileSystem.stat(path.join(shadowHome, plainRel));
          expect(Math.floor(Option.getOrThrow(migratedStat.mtime).getTime() / 1000)).toBe(
            legacyMtimeSeconds,
          );

          expect(yield* fileSystem.exists(path.join(shadowHome, compressedRel))).toBe(true);
          expect(yield* fileSystem.exists(path.join(shadowHome, forkChildRel))).toBe(true);
          expect(yield* fileSystem.exists(path.join(shadowHome, rewoundParentRel))).toBe(true);
          expect(yield* fileSystem.exists(path.join(shadowHome, grandparentRel))).toBe(true);
          expect(yield* fileSystem.exists(path.join(shadowHome, cliRel))).toBe(false);

          // Existing shadow file kept both newer content and newer mtime.
          expect(yield* fileSystem.readFileString(path.join(shadowHome, existingRel))).toBe(
            newerShadowContent,
          );
          const existingStat = yield* fileSystem.stat(path.join(shadowHome, existingRel));
          expect(Math.floor(Option.getOrThrow(existingStat.mtime).getTime() / 1000)).toBe(
            newerMtimeSeconds,
          );

          // On-demand single-thread migration also resolves rewound history_base by rollout ID.
          yield* fileSystem.remove(path.join(shadowHome, forkChildRel));
          yield* fileSystem.remove(path.join(shadowHome, rewoundParentRel));
          yield* fileSystem.remove(path.join(shadowHome, grandparentRel));
          const migratedOnDemand = yield* migrateLegacyManagedRolloutByThreadId(
            layout,
            forkChildId,
          );
          expect(migratedOnDemand).toBe(true);
          expect(yield* fileSystem.exists(path.join(shadowHome, forkChildRel))).toBe(true);
          expect(yield* fileSystem.exists(path.join(shadowHome, rewoundParentRel))).toBe(true);
          expect(yield* fileSystem.exists(path.join(shadowHome, grandparentRel))).toBe(true);
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "detaches legacy sessions symlink pointing to a changed shared home, persists pending roots on EACCES, and recovers on demand and retry",
      () =>
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const hostPlatform = yield* HostProcess.Platform;
          const oldSharedHome = yield* makeTempDir("t3code-codex-old-shared-");
          const newSharedHome = yield* makeTempDir("t3code-codex-new-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          const managedOnDemandRel = path.join(
            "sessions",
            "2026",
            "11",
            "08",
            "rollout-old-managed-1.jsonl",
          );
          const managedRetryRel = path.join(
            "sessions",
            "2026",
            "11",
            "08",
            "rollout-old-managed-2.jsonl",
          );
          const cliRel = path.join("sessions", "2026", "11", "08", "rollout-old-cli.jsonl");
          yield* writeTextFile(
            path.join(oldSharedHome, managedOnDemandRel),
            `${JSON.stringify({
              type: "session_meta",
              payload: { id: "old-managed-1", model_provider: "openai_token_sharing" },
            })}\n`,
          );
          yield* writeTextFile(
            path.join(oldSharedHome, managedRetryRel),
            `${JSON.stringify({
              type: "session_meta",
              payload: { id: "old-managed-2", model_provider: "openai_token_sharing" },
            })}\n`,
          );
          yield* writeTextFile(
            path.join(oldSharedHome, cliRel),
            `${JSON.stringify({
              type: "session_meta",
              payload: { id: "old-cli", model_provider: "openai" },
            })}\n`,
          );
          yield* writeTextFile(path.join(oldSharedHome, "state_5.sqlite"), "old-sqlite");

          yield* realFs.makeDirectory(shadowHome, { recursive: true });
          yield* realFs.symlink(
            path.join(oldSharedHome, "sessions"),
            path.join(shadowHome, "sessions"),
          );
          yield* realFs.symlink(
            path.join(oldSharedHome, "state_5.sqlite"),
            path.join(shadowHome, "state_5.sqlite"),
          );

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: newSharedHome, shadowHomePath: shadowHome }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );

          // Inject EACCES reading oldSharedHome/sessions on first materialization.
          const oldSessionsDir = path.join(oldSharedHome, "sessions");
          const eaccesFs = FileSystem.FileSystem.of({
            ...realFs,
            readDirectory: (target, options) =>
              target === oldSessionsDir
                ? Effect.fail(
                    PlatformError.systemError({
                      _tag: "PermissionDenied",
                      module: "FileSystem",
                      method: "readDirectory",
                      pathOrDescriptor: target,
                      cause: Object.assign(new Error(`EACCES: readDirectory '${target}'`), {
                        code: "EACCES",
                      }),
                    }),
                  )
                : realFs.readDirectory(target, options),
          });

          yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, eaccesFs),
          );

          // Symlinks detached without deleting oldSharedHome files, and pending roots persisted.
          const sessionsLinkResult = yield* realFs
            .readLink(path.join(shadowHome, "sessions"))
            .pipe(Effect.result);
          expect(sessionsLinkResult._tag).toBe("Failure");
          expect(yield* realFs.exists(path.join(shadowHome, "state_5.sqlite"))).toBe(false);
          expect(yield* realFs.exists(path.join(oldSharedHome, managedOnDemandRel))).toBe(true);
          expect(yield* realFs.exists(path.join(oldSharedHome, "state_5.sqlite"))).toBe(true);
          expect(yield* realFs.exists(path.join(shadowHome, managedOnDemandRel))).toBe(false);
          expect(yield* realFs.exists(path.join(shadowHome, managedRetryRel))).toBe(false);

          const pendingRootsPath = path.join(shadowHome, ".t3-pending-legacy-rollout-roots.json");
          expect(yield* realFs.exists(pendingRootsPath)).toBe(true);
          if (hostPlatform !== "win32") {
            expect((yield* realFs.stat(pendingRootsPath)).mode & 0o777).toBe(0o600);
          }

          // Once the transient fault clears, on-demand migration recovers from the persisted old root
          // without discarding pending roots for remaining threads.
          expect(yield* migrateLegacyManagedRolloutByThreadId(layout, "old-managed-1")).toBe(true);
          expect(yield* realFs.exists(path.join(shadowHome, managedOnDemandRel))).toBe(true);
          expect(yield* realFs.exists(path.join(shadowHome, managedRetryRel))).toBe(false);
          expect(yield* realFs.exists(pendingRootsPath)).toBe(true);

          // Subsequent materialization retries the persisted old root, copies remaining managed
          // rollouts (leaving CLI rollouts out), and consumes the pending roots manifest.
          yield* materializeCodexShadowHome(layout);
          expect(yield* realFs.exists(path.join(shadowHome, managedRetryRel))).toBe(true);
          expect(yield* realFs.exists(path.join(shadowHome, cliRel))).toBe(false);
          expect(yield* realFs.exists(pendingRootsPath)).toBe(false);
        }),
    );

    it.effect(
      "serializes concurrent materialization for the same shadow home and preserves newer local rollouts",
      () =>
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const sharedHome = yield* makeTempDir("t3code-codex-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");
          const rel = path.join("sessions", "2026", "11", "08", "rollout-race.jsonl");
          yield* writeTextFile(
            path.join(sharedHome, rel),
            `${JSON.stringify({
              type: "session_meta",
              payload: { id: "race-id", model_provider: "openai_token_sharing" },
            })}\n{"turn":"legacy"}\n`,
          );
          yield* realFs.makeDirectory(shadowHome, { recursive: true });

          const firstEntered = yield* Deferred.make<void>();
          const releaseFirst = yield* Deferred.make<void>();
          let readDirCount = 0;
          let secondEnteredBeforeRelease = false;
          let firstReleased = false;

          const gatedFs = FileSystem.FileSystem.of({
            ...realFs,
            readDirectory: (target, options) => {
              if (target === shadowHome) {
                readDirCount += 1;
                if (readDirCount === 1) {
                  return Deferred.succeed(firstEntered, undefined).pipe(
                    Effect.andThen(Deferred.await(releaseFirst)),
                    Effect.andThen(realFs.readDirectory(target, options)),
                  );
                }
                if (!firstReleased) {
                  secondEnteredBeforeRelease = true;
                }
              }
              return realFs.readDirectory(target, options);
            },
          });

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );

          const firstFiber = yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, gatedFs),
            Effect.forkChild,
          );
          yield* Deferred.await(firstEntered);

          const secondFiber = yield* materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, gatedFs),
            Effect.forkChild,
          );
          // Yield to let secondFiber reach the semaphore and prove it cannot enter protected work.
          for (let i = 0; i < 5; i += 1) {
            yield* Effect.yieldNow;
          }
          expect(readDirCount).toBe(1);
          expect(secondEnteredBeforeRelease).toBe(false);

          const newerTurn = `${JSON.stringify({
            type: "session_meta",
            payload: { id: "race-id", model_provider: "openai_token_sharing" },
          })}\n{"turn":"newer-turn"}\n`;
          yield* writeTextFile(path.join(shadowHome, rel), newerTurn);

          firstReleased = true;
          yield* Deferred.succeed(releaseFirst, undefined);
          yield* Fiber.join(firstFiber);
          yield* Fiber.join(secondFiber);

          expect(readDirCount).toBe(2);
          expect(secondEnteredBeforeRelease).toBe(false);
          expect(yield* realFs.readFileString(path.join(shadowHome, rel))).toBe(newerTurn);
        }),
    );

    it.effect(
      "falls back to junctions, hash-tracked config copies, and independent restrictive MCP credentials on symlink EPERM",
      () =>
        Effect.gen(function* () {
          const realFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const hostPlatform = yield* HostProcess.Platform;
          const sharedHome = yield* makeTempDir("t3code-codex-eperm-shared-");
          const shadowRoot = yield* makeTempDir("t3code-codex-eperm-shadow-root-");
          const shadowHome = path.join(shadowRoot, "shadow");

          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "v1"\n');
          yield* writeTextFile(path.join(sharedHome, "AGENTS.md"), "# Shared agents\n");
          yield* writeTextFile(
            path.join(sharedHome, ".credentials.json"),
            '{"mcpToken":"super-secret-oauth-token"}\n',
          );
          yield* writeTextFile(path.join(sharedHome, "auth.json"), '{"sharedAuth":true}\n');
          yield* writeTextFile(path.join(shadowHome, "auth.json"), '{"shadowAuth":true}\n');
          if (hostPlatform !== "win32") {
            yield* realFs.chmod(path.join(sharedHome, ".credentials.json"), 0o600);
            yield* realFs.chmod(path.join(sharedHome, "config.toml"), 0o600);
          }
          if (symlinksSupported) {
            yield* realFs.makeDirectory(path.join(sharedHome, "mcp-oauth-locks"), {
              recursive: true,
            });
            yield* realFs.symlink(
              path.join(sharedHome, "mcp-oauth-locks"),
              path.join(shadowHome, "mcp-oauth-locks"),
            );
          }

          const epermFs = FileSystem.FileSystem.of({
            ...realFs,
            symlink: (from, to) =>
              Effect.fail(
                PlatformError.systemError({
                  _tag: "PermissionDenied",
                  module: "FileSystem",
                  method: "symlink",
                  pathOrDescriptor: to,
                  cause: Object.assign(new Error(`EPERM: symlink '${from}' -> '${to}'`), {
                    code: "EPERM",
                  }),
                }),
              ),
          });

          const layout = yield* resolveCodexHomeLayout(
            decodeCodexSettings({ homePath: sharedHome, shadowHomePath: shadowHome }),
            { mode: "configOverlay", modelProvider: "openai_token_sharing" },
          );
          const runMaterialize = materializeCodexShadowHome(layout).pipe(
            Effect.provideService(FileSystem.FileSystem, epermFs),
            Effect.provideService(HostProcess.Platform, "win32"),
          );

          yield* runMaterialize;

          // Shared config copied with hash tracking; MCP OAuth credentials seeded once independently
          // (never tracked in the editable-config copy manifest) and mcp-oauth-locks kept private.
          expect(yield* realFs.readFileString(path.join(shadowHome, "config.toml"))).toBe(
            'model = "v1"\n',
          );
          expect(yield* realFs.readFileString(path.join(shadowHome, ".credentials.json"))).toBe(
            '{"mcpToken":"super-secret-oauth-token"}\n',
          );
          expect(yield* realFs.readFileString(path.join(shadowHome, "auth.json"))).toContain(
            "shadowAuth",
          );
          const manifestPath = path.join(shadowHome, ".t3-shared-config-copies.json");
          const manifestRaw = yield* realFs.readFileString(manifestPath);
          expect(manifestRaw).not.toContain("super-secret-oauth-token");
          expect(manifestRaw).not.toContain(".credentials.json");
          expect(yield* realFs.exists(path.join(shadowHome, "skills"))).toBe(true);
          expect(yield* realFs.exists(path.join(shadowHome, "mcp-oauth-locks"))).toBe(false);

          if (hostPlatform !== "win32") {
            expect(
              (yield* realFs.stat(path.join(shadowHome, ".credentials.json"))).mode & 0o777,
            ).toBe(0o600);
            expect((yield* realFs.stat(path.join(shadowHome, "config.toml"))).mode & 0o777).toBe(
              0o600,
            );
            expect((yield* realFs.stat(manifestPath)).mode & 0o777).toBe(0o600);
            expect(
              (yield* realFs.stat(path.join(shadowHome, ".t3-legacy-rollouts-migrated.json")))
                .mode & 0o777,
            ).toBe(0o600);
          }

          // Shadow MCP credential refreshes/re-auths stay independent across materializations and
          // are never clobbered or deleted by shared .credentials.json updates/removal.
          yield* writeTextFile(
            path.join(shadowHome, ".credentials.json"),
            '{"mcpToken":"refreshed-shadow-token"}\n',
          );
          yield* writeTextFile(
            path.join(sharedHome, ".credentials.json"),
            '{"mcpToken":"updated-shared-token"}\n',
          );
          yield* runMaterialize;
          expect(yield* realFs.readFileString(path.join(shadowHome, ".credentials.json"))).toBe(
            '{"mcpToken":"refreshed-shadow-token"}\n',
          );
          expect(yield* realFs.exists(path.join(shadowHome, "mcp-oauth-locks"))).toBe(false);

          yield* realFs.remove(path.join(sharedHome, ".credentials.json"));
          yield* runMaterialize;
          expect(yield* realFs.readFileString(path.join(shadowHome, ".credentials.json"))).toBe(
            '{"mcpToken":"refreshed-shadow-token"}\n',
          );

          // Unmodified shadow config copy refreshes when shared config updates and preserves
          // restrictive permissions even when source becomes looser.
          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "v2"\n');
          if (hostPlatform !== "win32") {
            yield* realFs.chmod(path.join(sharedHome, "config.toml"), 0o644);
          }
          yield* runMaterialize;
          expect(yield* realFs.readFileString(path.join(shadowHome, "config.toml"))).toBe(
            'model = "v2"\n',
          );
          if (hostPlatform !== "win32") {
            expect((yield* realFs.stat(path.join(shadowHome, "config.toml"))).mode & 0o777).toBe(
              0o600,
            );
          }

          // Unmodified tracked config copy is removed when its shared source is removed.
          yield* realFs.remove(path.join(sharedHome, "AGENTS.md"));
          yield* runMaterialize;
          expect(yield* realFs.exists(path.join(shadowHome, "AGENTS.md"))).toBe(false);

          // Interrupted `{ pending: true }` manifest entry + local user edit + removed shared source
          // must preserve the local shadow file and never overwrite or fail on conflict if re-added.
          yield* writeTextFile(manifestPath, JSON.stringify({ "config.toml": { pending: true } }));
          yield* writeTextFile(path.join(shadowHome, "config.toml"), 'model = "user-local-edit"\n');
          yield* realFs.remove(path.join(sharedHome, "config.toml"));
          yield* runMaterialize;
          expect(yield* realFs.readFileString(path.join(shadowHome, "config.toml"))).toBe(
            'model = "user-local-edit"\n',
          );

          yield* writeTextFile(path.join(sharedHome, "config.toml"), 'model = "re-added-v3"\n');
          yield* runMaterialize;
          expect(yield* realFs.readFileString(path.join(shadowHome, "config.toml"))).toBe(
            'model = "user-local-edit"\n',
          );
        }),
    );
  });
});
