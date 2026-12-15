// oxlint-disable-next-line effecttsgo/node-builtin-import -- Test verifies lstat symlink/mode invariants and hard-link race semantics.
import * as NodeFSP from "node:fs/promises";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  defaultInstanceIdForDriver,
  ProviderDriverKind,
  ProviderInstanceId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";

import { antigravityOAuthTokenPath } from "./antigravityAuthSupport.ts";
import {
  antigravityCliOAuthTokenPath,
  antigravityProfileAuthStatePath,
  importAntigravityCliTokenIfEligible,
  readAntigravityProfileAuthState,
  readAntigravityTokenFingerprint,
  removeAntigravityOAuthToken,
  setAntigravityCliImportSuppressed,
  writeBackRefreshedAntigravityToken,
} from "./antigravityProfileCredentials.ts";
import { resolveAntigravityUserHome } from "./Drivers/AntigravitySkills.ts";

const DEFAULT_ANTIGRAVITY_INSTANCE = defaultInstanceIdForDriver(
  ProviderDriverKind.make("antigravity"),
);
const SECONDARY_ANTIGRAVITY_INSTANCE = ProviderInstanceId.make("antigravity-work");
const SAMPLE_TOKEN = JSON.stringify({
  token: { access_token: "cli-access-1", refresh_token: "cli-refresh-1" },
  id_token_email: "cli@example.com",
});
const UPDATED_TOKEN = JSON.stringify({
  token: { access_token: "cli-access-2", refresh_token: "cli-refresh-2" },
  id_token_email: "cli@example.com",
});

it.layer(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))(
  "antigravityProfileCredentials",
  (it) => {
    it.effect(
      "atomically copies an eligible CLI token with 0600 permissions and records its hash",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const platform = yield* HostProcess.Platform;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-creds-" });
          const userHome = path.join(root, "home");
          const profileDirectory = path.join(root, "profile");
          const cliTokenPath = antigravityCliOAuthTokenPath(path, userHome);
          yield* fs.makeDirectory(path.dirname(cliTokenPath), { recursive: true });
          yield* fs.writeFileString(cliTokenPath, SAMPLE_TOKEN);

          const result = yield* importAntigravityCliTokenIfEligible({
            instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
            enabled: true,
            authMethod: "oauth-personal",
            profileDirectory,
            userHome,
          });
          expect(result.status).toBe("imported");
          if (result.status !== "imported") return;

          const profileTokenPath = antigravityOAuthTokenPath(path, profileDirectory);
          expect(yield* fs.readFileString(profileTokenPath)).toBe(SAMPLE_TOKEN);
          const lstat = yield* Effect.promise(() => NodeFSP.lstat(profileTokenPath));
          expect(lstat.isSymbolicLink()).toBe(false);
          expect(lstat.isFile()).toBe(true);
          if (platform !== "win32") {
            expect(lstat.mode & 0o777).toBe(0o600);
            expect((yield* fs.stat(profileDirectory)).mode & 0o777).toBe(0o700);
            expect((yield* fs.stat(path.dirname(profileTokenPath))).mode & 0o777).toBe(0o700);
            const statePath = antigravityProfileAuthStatePath(path, profileDirectory);
            expect((yield* fs.stat(statePath)).mode & 0o777).toBe(0o600);
          }

          const state = yield* readAntigravityProfileAuthState(profileDirectory);
          expect(state.lastImportedSourceHash).toBe(result.tokenHash);
          expect(state.cliImportSuppressed).toBeUndefined();

          // A second run sees the profile token already present and does not overwrite it.
          const second = yield* importAntigravityCliTokenIfEligible({
            instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
            enabled: true,
            authMethod: "oauth-personal",
            profileDirectory,
            userHome,
          });
          expect(second).toEqual({ status: "already_present" });
        }),
    );

    it.effect.skipIf(!symlinksSupported)(
      "rejects a symlinked source token file while allowing a symlinked ~/.gemini directory",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-symlink-" });

          // Case 1: ~/.gemini itself is a symlink (common with Nix / Home Manager) and token is a regular file.
          const realGeminiDir = path.join(root, "nix-managed-gemini");
          const managedCliToken = path.join(
            realGeminiDir,
            "antigravity-cli",
            "antigravity-oauth-token",
          );
          yield* fs.makeDirectory(path.dirname(managedCliToken), { recursive: true });
          yield* fs.writeFileString(managedCliToken, SAMPLE_TOKEN);
          const homeWithSymlinkParent = path.join(root, "home-symlink-parent");
          yield* fs.makeDirectory(homeWithSymlinkParent, { recursive: true });
          yield* fs.symlink(realGeminiDir, path.join(homeWithSymlinkParent, ".gemini"));

          const profileForSymlinkParent = path.join(root, "profile-parent");
          const parentResult = yield* importAntigravityCliTokenIfEligible({
            instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
            enabled: true,
            authMethod: "oauth-personal",
            profileDirectory: profileForSymlinkParent,
            userHome: homeWithSymlinkParent,
          });
          expect(parentResult.status).toBe("imported");
          expect(
            yield* fs.readFileString(antigravityOAuthTokenPath(path, profileForSymlinkParent)),
          ).toBe(SAMPLE_TOKEN);

          // Case 2: the token file itself is a symlink -> must be rejected.
          const secretTarget = path.join(root, "other-secret.json");
          yield* fs.writeFileString(secretTarget, SAMPLE_TOKEN);
          const homeWithSymlinkToken = path.join(root, "home-symlink-token");
          const symlinkTokenPath = antigravityCliOAuthTokenPath(path, homeWithSymlinkToken);
          yield* fs.makeDirectory(path.dirname(symlinkTokenPath), { recursive: true });
          yield* fs.symlink(secretTarget, symlinkTokenPath);

          const profileForSymlinkToken = path.join(root, "profile-token");
          const tokenResult = yield* importAntigravityCliTokenIfEligible({
            instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
            enabled: true,
            authMethod: "oauth-personal",
            profileDirectory: profileForSymlinkToken,
            userHome: homeWithSymlinkToken,
          });
          expect(tokenResult).toEqual({ status: "invalid_source" });
          expect(yield* fs.exists(antigravityOAuthTokenPath(path, profileForSymlinkToken))).toBe(
            false,
          );
        }),
    );

    it.effect("rejects empty, malformed, non-object, and oversized CLI token sources", () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-invalid-" });
        for (const [label, contents] of [
          ["empty", ""],
          ["truncated", '{"token":'],
          ["array", '["not-an-object"]'],
          ["empty-object", "{}"],
          ["oversized", JSON.stringify({ pad: "x".repeat(300 * 1024) })],
        ] as const) {
          const userHome = path.join(root, `home-${label}`);
          const profileDirectory = path.join(root, `profile-${label}`);
          const cliTokenPath = antigravityCliOAuthTokenPath(path, userHome);
          yield* fs.makeDirectory(path.dirname(cliTokenPath), { recursive: true });
          yield* fs.writeFileString(cliTokenPath, contents);

          const result = yield* importAntigravityCliTokenIfEligible({
            instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
            enabled: true,
            authMethod: "oauth-personal",
            profileDirectory,
            userHome,
          });
          expect(result, label).toEqual({ status: "invalid_source" });
          expect(yield* fs.exists(antigravityOAuthTokenPath(path, profileDirectory))).toBe(false);
        }
      }),
    );

    it.effect(
      "never imports for secondary instances, disabled instances, or non-personal methods",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-ineligible-" });
          const userHome = path.join(root, "home");
          const cliTokenPath = antigravityCliOAuthTokenPath(path, userHome);
          yield* fs.makeDirectory(path.dirname(cliTokenPath), { recursive: true });
          yield* fs.writeFileString(cliTokenPath, SAMPLE_TOKEN);

          for (const input of [
            {
              label: "secondary instance",
              instanceId: SECONDARY_ANTIGRAVITY_INSTANCE,
              enabled: true,
              authMethod: "oauth-personal" as const,
            },
            {
              label: "disabled default instance",
              instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
              enabled: false,
              authMethod: "oauth-personal" as const,
            },
            {
              label: "oauth-business",
              instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
              enabled: true,
              authMethod: "oauth-business" as const,
            },
            {
              label: "gemini-api-key",
              instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
              enabled: true,
              authMethod: "gemini-api-key" as const,
            },
            {
              label: "agent-platform",
              instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
              enabled: true,
              authMethod: "agent-platform" as const,
            },
          ]) {
            const profileDirectory = path.join(root, `profile-${input.label.replaceAll(" ", "-")}`);
            const result = yield* importAntigravityCliTokenIfEligible({
              ...input,
              profileDirectory,
              userHome,
            });
            expect(result, input.label).toEqual({ status: "ineligible" });
            expect(yield* fs.exists(antigravityOAuthTokenPath(path, profileDirectory))).toBe(false);
          }
        }),
    );

    it.effect(
      "resolves custom HOME and USERPROFILE paths and never overwrites an existing profile token",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-home-" });
          const customHome = resolveAntigravityUserHome(
            "linux",
            { HOME: path.join(root, "custom-linux-home") },
            "/ignored-default-home",
          );
          expect(customHome).toBe(path.join(root, "custom-linux-home"));
          expect(
            resolveAntigravityUserHome(
              "win32",
              { USERPROFILE: "C:\\Users\\Custom" },
              "C:\\Users\\Default",
            ),
          ).toBe("C:\\Users\\Custom");

          const cliTokenPath = antigravityCliOAuthTokenPath(path, customHome);
          yield* fs.makeDirectory(path.dirname(cliTokenPath), { recursive: true });
          yield* fs.writeFileString(cliTokenPath, SAMPLE_TOKEN);

          const profileDirectory = path.join(root, "profile");
          const profileTokenPath = antigravityOAuthTokenPath(path, profileDirectory);
          const existingContent = JSON.stringify({ token: { access_token: "existing-profile" } });
          yield* fs.makeDirectory(path.dirname(profileTokenPath), { recursive: true });
          yield* fs.writeFileString(profileTokenPath, existingContent);

          const result = yield* importAntigravityCliTokenIfEligible({
            instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
            enabled: true,
            authMethod: "oauth-personal",
            profileDirectory,
            userHome: customHome,
          });
          expect(result).toEqual({ status: "already_present" });
          expect(yield* fs.readFileString(profileTokenPath)).toBe(existingContent);
        }),
    );

    it.effect(
      "prevents re-importing an unchanged CLI token after deletion while allowing a fresh CLI token and honoring suppression",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-state-" });
          const userHome = path.join(root, "home");
          const profileDirectory = path.join(root, "profile");
          const cliTokenPath = antigravityCliOAuthTokenPath(path, userHome);
          const profileTokenPath = antigravityOAuthTokenPath(path, profileDirectory);
          yield* fs.makeDirectory(path.dirname(cliTokenPath), { recursive: true });
          yield* fs.writeFileString(cliTokenPath, SAMPLE_TOKEN);

          // First import succeeds and records hash.
          const first = yield* importAntigravityCliTokenIfEligible({
            instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
            enabled: true,
            authMethod: "oauth-personal",
            profileDirectory,
            userHome,
          });
          expect(first.status).toBe("imported");
          if (first.status !== "imported") return;

          // Simulate expired/rejected token removed without explicit logout (cliImportSuppressed stays unset).
          yield* fs.remove(profileTokenPath);
          const sameSource = yield* importAntigravityCliTokenIfEligible({
            instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
            enabled: true,
            authMethod: "oauth-personal",
            profileDirectory,
            userHome,
          });
          expect(sameSource).toEqual({ status: "unchanged_source", tokenHash: first.tokenHash });
          expect(yield* fs.exists(profileTokenPath)).toBe(false);

          // User runs fresh terminal `agy` login -> new hash imports cleanly.
          yield* fs.writeFileString(cliTokenPath, UPDATED_TOKEN);
          const freshSource = yield* importAntigravityCliTokenIfEligible({
            instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
            enabled: true,
            authMethod: "oauth-personal",
            profileDirectory,
            userHome,
          });
          expect(freshSource.status).toBe("imported");
          expect(yield* fs.readFileString(profileTokenPath)).toBe(UPDATED_TOKEN);

          // Explicit logout sets cliImportSuppressed: true and removes profile token.
          yield* setAntigravityCliImportSuppressed({ profileDirectory, suppressed: true });
          yield* fs.remove(profileTokenPath);
          yield* fs.writeFileString(cliTokenPath, SAMPLE_TOKEN);

          const suppressed = yield* importAntigravityCliTokenIfEligible({
            instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
            enabled: true,
            authMethod: "oauth-personal",
            profileDirectory,
            userHome,
          });
          expect(suppressed).toEqual({ status: "suppressed" });
          expect(yield* fs.exists(profileTokenPath)).toBe(false);

          // Clearing suppression (fresh T3 login) lifts the one-way door.
          yield* setAntigravityCliImportSuppressed({ profileDirectory, suppressed: false });
          const afterUnsuppress = yield* importAntigravityCliTokenIfEligible({
            instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
            enabled: true,
            authMethod: "oauth-personal",
            profileDirectory,
            userHome,
          });
          expect(afterUnsuppress.status).toBe("imported");
          expect(yield* fs.readFileString(profileTokenPath)).toBe(SAMPLE_TOKEN);
        }),
    );

    it.effect(
      "writes back a refreshed probe token only when original hash and authRevision are unchanged",
      () =>
        Effect.gen(function* () {
          const fs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const platform = yield* HostProcess.Platform;
          const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-writeback-" });
          const profileTokenPath = path.join(
            root,
            "profile",
            "antigravity-acp",
            "antigravity-oauth-token",
          );
          const probeTokenPath = path.join(
            root,
            "probe",
            "antigravity-acp",
            "antigravity-oauth-token",
          );
          yield* fs.makeDirectory(path.dirname(profileTokenPath), { recursive: true });
          yield* fs.makeDirectory(path.dirname(probeTokenPath), { recursive: true });
          yield* fs.writeFileString(profileTokenPath, SAMPLE_TOKEN);
          yield* fs.writeFileString(probeTokenPath, UPDATED_TOKEN);

          const original = yield* readAntigravityTokenFingerprint(profileTokenPath);
          expect(original).toBeDefined();
          if (!original) return;

          // Revision changed -> must NOT overwrite.
          const skippedRevision = yield* writeBackRefreshedAntigravityToken({
            profileTokenPath,
            probeTokenPath,
            expectedOriginalHash: original.hash,
            checkRevisionStillCurrent: Effect.succeed(false),
          });
          expect(skippedRevision).toBe(false);
          expect(yield* fs.readFileString(profileTokenPath)).toBe(SAMPLE_TOKEN);

          // Profile hash changed concurrently -> must NOT overwrite.
          const concurrentContent = JSON.stringify({ token: { access_token: "concurrent-login" } });
          yield* fs.writeFileString(profileTokenPath, concurrentContent);
          const skippedHash = yield* writeBackRefreshedAntigravityToken({
            profileTokenPath,
            probeTokenPath,
            expectedOriginalHash: original.hash,
            checkRevisionStillCurrent: Effect.succeed(true),
          });
          expect(skippedHash).toBe(false);
          expect(yield* fs.readFileString(profileTokenPath)).toBe(concurrentContent);

          // Hash and revision match -> atomic write-back succeeds with 0600 mode.
          yield* fs.writeFileString(profileTokenPath, SAMPLE_TOKEN);
          const committed = yield* writeBackRefreshedAntigravityToken({
            profileTokenPath,
            probeTokenPath,
            expectedOriginalHash: original.hash,
            checkRevisionStillCurrent: Effect.succeed(true),
          });
          expect(committed).toBe(true);
          expect(yield* fs.readFileString(profileTokenPath)).toBe(UPDATED_TOKEN);
          if (platform !== "win32") {
            expect((yield* fs.stat(profileTokenPath)).mode & 0o777).toBe(0o600);
          }
        }),
    );

    it.effect(
      "serializes concurrent CLI token import, logout suppression, token removal, and write-back per profile",
      () =>
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* baseFs.makeTempDirectoryScoped({ prefix: "t3-agy-lock-" });

          // Case 1: import holds the lock before publishing; concurrent logout waits, then suppresses and removes the token.
          {
            const userHome = path.join(root, "home-import-first");
            const profileDirectory = path.join(root, "profile-import-first");
            const cliTokenPath = antigravityCliOAuthTokenPath(path, userHome);
            const profileTokenPath = antigravityOAuthTokenPath(path, profileDirectory);
            const acpDirectory = path.dirname(profileTokenPath);
            yield* baseFs.makeDirectory(path.dirname(cliTokenPath), { recursive: true });
            yield* baseFs.writeFileString(cliTokenPath, SAMPLE_TOKEN);

            const importPaused = yield* Deferred.make<void>();
            const releaseImport = yield* Deferred.make<void>();
            let pausedOnce = false;
            const delayedFs = FileSystem.makeNoop({
              ...baseFs,
              makeDirectory: (directory, options) =>
                Effect.gen(function* () {
                  if (!pausedOnce && path.resolve(directory) === path.resolve(acpDirectory)) {
                    pausedOnce = true;
                    yield* Deferred.succeed(importPaused, undefined);
                    yield* Deferred.await(releaseImport);
                  }
                  return yield* baseFs.makeDirectory(directory, options);
                }),
            });

            const importFiber = yield* importAntigravityCliTokenIfEligible({
              instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
              enabled: true,
              authMethod: "oauth-personal",
              profileDirectory,
              userHome,
            }).pipe(Effect.provideService(FileSystem.FileSystem, delayedFs), Effect.forkChild);

            yield* Deferred.await(importPaused);

            const logoutFiber = yield* setAntigravityCliImportSuppressed({
              profileDirectory,
              suppressed: true,
            }).pipe(
              Effect.andThen(removeAntigravityOAuthToken(profileDirectory)),
              Effect.provideService(FileSystem.FileSystem, baseFs),
              Effect.forkChild,
            );

            yield* Effect.yieldNow;
            expect(logoutFiber.pollUnsafe()).toBeUndefined();

            yield* Deferred.succeed(releaseImport, undefined);
            const importResult = yield* Fiber.join(importFiber);
            yield* Fiber.join(logoutFiber);

            expect(importResult.status).toBe("imported");
            expect(yield* baseFs.exists(profileTokenPath)).toBe(false);
            const state = yield* readAntigravityProfileAuthState(profileDirectory);
            expect(state.cliImportSuppressed).toBe(true);
            if (importResult.status === "imported") {
              expect(state.lastImportedSourceHash).toBe(importResult.tokenHash);
            }
          }

          // Case 2: logout holds the lock while persisting suppression; concurrent import waits and observes suppressed.
          {
            const userHome = path.join(root, "home-logout-first");
            const profileDirectory = path.join(root, "profile-logout-first");
            const cliTokenPath = antigravityCliOAuthTokenPath(path, userHome);
            const profileTokenPath = antigravityOAuthTokenPath(path, profileDirectory);
            yield* baseFs.makeDirectory(path.dirname(cliTokenPath), { recursive: true });
            yield* baseFs.writeFileString(cliTokenPath, SAMPLE_TOKEN);

            const logoutPaused = yield* Deferred.make<void>();
            const releaseLogout = yield* Deferred.make<void>();
            let pausedOnce = false;
            const delayedFs = FileSystem.makeNoop({
              ...baseFs,
              makeDirectory: (directory, options) =>
                Effect.gen(function* () {
                  if (!pausedOnce && path.resolve(directory) === path.resolve(profileDirectory)) {
                    pausedOnce = true;
                    yield* Deferred.succeed(logoutPaused, undefined);
                    yield* Deferred.await(releaseLogout);
                  }
                  return yield* baseFs.makeDirectory(directory, options);
                }),
            });

            const logoutFiber = yield* setAntigravityCliImportSuppressed({
              profileDirectory,
              suppressed: true,
            }).pipe(Effect.provideService(FileSystem.FileSystem, delayedFs), Effect.forkChild);

            yield* Deferred.await(logoutPaused);

            const importFiber = yield* importAntigravityCliTokenIfEligible({
              instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
              enabled: true,
              authMethod: "oauth-personal",
              profileDirectory,
              userHome,
            }).pipe(Effect.provideService(FileSystem.FileSystem, baseFs), Effect.forkChild);

            yield* Effect.yieldNow;
            expect(importFiber.pollUnsafe()).toBeUndefined();

            yield* Deferred.succeed(releaseLogout, undefined);
            yield* Fiber.join(logoutFiber);
            const importResult = yield* Fiber.join(importFiber);

            expect(importResult).toEqual({ status: "suppressed" });
            expect(yield* baseFs.exists(profileTokenPath)).toBe(false);
            const state = yield* readAntigravityProfileAuthState(profileDirectory);
            expect(state.cliImportSuppressed).toBe(true);

            // Refreshed token write-back also refuses to write while logout suppression is active.
            const probeTokenPath = path.join(
              root,
              "probe-suppressed",
              "antigravity-acp",
              "antigravity-oauth-token",
            );
            yield* baseFs.makeDirectory(path.dirname(profileTokenPath), { recursive: true });
            yield* baseFs.makeDirectory(path.dirname(probeTokenPath), { recursive: true });
            yield* baseFs.writeFileString(profileTokenPath, SAMPLE_TOKEN);
            yield* baseFs.writeFileString(probeTokenPath, UPDATED_TOKEN);
            const original = yield* readAntigravityTokenFingerprint(profileTokenPath);
            expect(original).toBeDefined();
            if (!original) return;
            const wroteBack = yield* writeBackRefreshedAntigravityToken({
              profileDirectory,
              profileTokenPath,
              probeTokenPath,
              expectedOriginalHash: original.hash,
              checkRevisionStillCurrent: Effect.succeed(true),
            });
            expect(wroteBack).toBe(false);
            expect(yield* baseFs.readFileString(profileTokenPath)).toBe(SAMPLE_TOKEN);
          }
        }),
    );

    it.effect(
      "keeps the profile lock held uninterruptibly until an in-flight import write completes before logout runs",
      () =>
        Effect.gen(function* () {
          const baseFs = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* baseFs.makeTempDirectoryScoped({ prefix: "t3-agy-b19-" });
          const userHome = path.join(root, "home");
          const profileDirectory = path.join(root, "profile");
          const cliTokenPath = antigravityCliOAuthTokenPath(path, userHome);
          const profileTokenPath = antigravityOAuthTokenPath(path, profileDirectory);
          const acpDirectory = path.dirname(profileTokenPath);
          yield* baseFs.makeDirectory(path.dirname(cliTokenPath), { recursive: true });
          yield* baseFs.writeFileString(cliTokenPath, SAMPLE_TOKEN);

          let signalWriteEntered!: () => void;
          const writeEntered = new Promise<void>((resolve) => {
            signalWriteEntered = resolve;
          });
          let releaseWrite!: () => void;
          const writeGate = new Promise<void>((resolve) => {
            releaseWrite = resolve;
          });
          let pausedOnce = false;
          const delayedFs = FileSystem.makeNoop({
            ...baseFs,
            makeDirectory: (directory, options) =>
              Effect.gen(function* () {
                if (!pausedOnce && path.resolve(directory) === path.resolve(acpDirectory)) {
                  pausedOnce = true;
                  // Simulates an un-cancellable NodeFSP publication promise running in-flight
                  // while the profile lock is held.
                  yield* Effect.promise(async () => {
                    signalWriteEntered();
                    await writeGate;
                    await NodeFSP.mkdir(acpDirectory, { recursive: true, mode: 0o700 });
                    await NodeFSP.writeFile(profileTokenPath, SAMPLE_TOKEN, { mode: 0o600 });
                  });
                }
                return yield* baseFs.makeDirectory(directory, options);
              }),
          });
          yield* Effect.addFinalizer(() => Effect.sync(() => releaseWrite()));

          const importFiber = yield* importAntigravityCliTokenIfEligible({
            instanceId: DEFAULT_ANTIGRAVITY_INSTANCE,
            enabled: true,
            authMethod: "oauth-personal",
            profileDirectory,
            userHome,
          }).pipe(Effect.provideService(FileSystem.FileSystem, delayedFs), Effect.forkChild);

          yield* Effect.promise(() => writeEntered);

          // Interrupting the in-flight import while a write promise is pending must not release the
          // semaphore before publication finishes, and concurrent logout must wait for the lock.
          const interruptFiber = yield* Fiber.interrupt(importFiber).pipe(Effect.forkChild);
          const logoutFiber = yield* setAntigravityCliImportSuppressed({
            profileDirectory,
            suppressed: true,
          }).pipe(
            Effect.andThen(removeAntigravityOAuthToken(profileDirectory)),
            Effect.provideService(FileSystem.FileSystem, baseFs),
            Effect.forkChild,
          );

          yield* Effect.yieldNow;
          yield* Effect.promise(() => Promise.resolve());
          yield* Effect.yieldNow;
          expect(interruptFiber.pollUnsafe()).toBeUndefined();
          expect(logoutFiber.pollUnsafe()).toBeUndefined();

          releaseWrite();
          yield* Fiber.join(interruptFiber);
          yield* Fiber.join(logoutFiber);

          // Logout ran strictly after the in-flight write finished, leaving no restored token on disk.
          expect(yield* baseFs.exists(profileTokenPath)).toBe(false);
          const state = yield* readAntigravityProfileAuthState(profileDirectory);
          expect(state.cliImportSuppressed).toBe(true);
        }),
    );
  },
);
