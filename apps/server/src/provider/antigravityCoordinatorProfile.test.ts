import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  ANTIGRAVITY_COORDINATOR_HOOK_FILENAME,
  clearAntigravityCoordinatorCredentials,
  formatAntigravityCoordinatorHookCommand,
  prepareAntigravityCoordinatorProfile,
  resolveAntigravityCoordinatorProfileDirectory,
  syncAntigravityCoordinatorCredentials,
} from "./antigravityCoordinatorProfile.ts";

describe("antigravityCoordinatorProfile", () => {
  it("formats hook commands with explicit ELECTRON_RUN_AS_NODE=1 for Windows cmd /c and POSIX sh -c", () => {
    const winNodeCommand = formatAntigravityCoordinatorHookCommand({
      nodeExecutable: "C:/Program Files/nodejs/node.exe",
      scriptPath:
        "C:/Users/Alice Smith/.t3/providers/antigravity/abc/coordinator-readonly/config/hook.cjs",
      platform: "win32",
    });
    expect(winNodeCommand).toBe(
      'set "ELECTRON_RUN_AS_NODE=1" && "C:\\Program Files\\nodejs\\node.exe" "C:\\Users\\Alice Smith\\.t3\\providers\\antigravity\\abc\\coordinator-readonly\\config\\hook.cjs"',
    );
    expect(winNodeCommand.startsWith('"')).toBe(false);

    const winPackagedElectronCommand = formatAntigravityCoordinatorHookCommand({
      nodeExecutable: "C:/Program Files/T3 Code/T3 Code.exe",
      scriptPath:
        "C:/Users/Alice Smith/.t3/providers/antigravity/abc/coordinator-readonly/config/hook.cjs",
      platform: "win32",
    });
    expect(winPackagedElectronCommand).toBe(
      'set "ELECTRON_RUN_AS_NODE=1" && "C:\\Program Files\\T3 Code\\T3 Code.exe" "C:\\Users\\Alice Smith\\.t3\\providers\\antigravity\\abc\\coordinator-readonly\\config\\hook.cjs"',
    );

    expect(
      formatAntigravityCoordinatorHookCommand({
        nodeExecutable: "/opt/my node/bin/node",
        scriptPath: "/home/alice's/.t3/coordinator-readonly/config/hook.cjs",
        platform: "linux",
      }),
    ).toBe(
      `ELECTRON_RUN_AS_NODE=1 '/opt/my node/bin/node' '/home/alice'"'"'s/.t3/coordinator-readonly/config/hook.cjs'`,
    );
  });

  it.live(
    "prepares an isolated Coordinator sub-profile with managed hooks and mirrored OAuth tokens without modifying the main profile",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempRoot = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-coord-profile-" });
        const userHome = path.join(tempRoot, "home");
        const mainProfile = path.join(tempRoot, "providers", "antigravity", "instance-hash");
        const mainAcp = path.join(mainProfile, "antigravity-acp");
        yield* fs.makeDirectory(mainAcp, { recursive: true });
        yield* fs.makeDirectory(path.join(userHome, ".gemini", "config"), { recursive: true });
        const tokenPayload = JSON.stringify({
          token: { access_token: "main-access-1", refresh_token: "refresh-acct-a" },
          auth_method: "oauth-personal",
          id_token_email: "user@example.com",
        });
        yield* fs.writeFileString(path.join(mainAcp, "antigravity-oauth-token"), tokenPayload);
        yield* fs.writeFileString(
          path.join(mainAcp, "antigravity-oauth-token-unified-session"),
          "1\n",
        );

        const profile = yield* prepareAntigravityCoordinatorProfile({
          mainProfileDirectory: mainProfile,
          userHome,
          runtimeExecutablePath: process.execPath,
        });

        const expectedCoordDir = resolveAntigravityCoordinatorProfileDirectory(mainProfile, path);
        expect(profile.geminiHome).toBe(expectedCoordDir);
        // Main profile remains completely free of hooks.json so Workers are unaffected.
        expect(yield* fs.exists(path.join(mainProfile, "config", "hooks.json"))).toBe(false);
        expect(yield* fs.exists(path.join(expectedCoordDir, "config", "hooks.json"))).toBe(true);
        expect(
          yield* fs.exists(
            path.join(expectedCoordDir, "config", ANTIGRAVITY_COORDINATOR_HOOK_FILENAME),
          ),
        ).toBe(true);
        expect(
          yield* fs.readFileString(
            path.join(expectedCoordDir, "antigravity-acp", "antigravity-oauth-token"),
          ),
        ).toBe(tokenPayload);
        expect(
          yield* fs.readFileString(
            path.join(
              expectedCoordDir,
              "antigravity-acp",
              "antigravity-oauth-token-unified-session",
            ),
          ),
        ).toBe("1\n");

        const hooks = JSON.parse(
          yield* fs.readFileString(path.join(expectedCoordDir, "config", "hooks.json")),
        ) as Record<
          string,
          {
            readonly enabled?: boolean;
            readonly PreToolUse?: ReadonlyArray<{
              readonly hooks?: ReadonlyArray<{ readonly command?: string }>;
            }>;
          }
        >;
        expect(hooks["t3-coordinator-readonly"]?.enabled).toBe(true);
        const hookCommand =
          hooks["t3-coordinator-readonly"]?.PreToolUse?.[0]?.hooks?.[0]?.command ?? "";
        expect(hookCommand).toContain("ELECTRON_RUN_AS_NODE=1");

        // Preserves a fresher access-token rotation in Coordinator for the same account.
        const coordTokenPath = path.join(
          expectedCoordDir,
          "antigravity-acp",
          "antigravity-oauth-token",
        );
        const mainTokenPath = path.join(mainAcp, "antigravity-oauth-token");
        const rotatedCoordPayload = JSON.stringify({
          token: { access_token: "coord-access-newer", refresh_token: "refresh-acct-a" },
          auth_method: "oauth-personal",
        });
        yield* fs.utimes(mainTokenPath, 1_700_000_000, 1_700_000_000);
        yield* fs.writeFileString(coordTokenPath, rotatedCoordPayload);
        yield* fs.utimes(coordTokenPath, 1_700_000_060, 1_700_000_060);

        yield* syncAntigravityCoordinatorCredentials({
          mainProfileDirectory: mainProfile,
          coordinatorProfileDirectory: expectedCoordDir,
        });
        expect(yield* fs.readFileString(coordTokenPath)).toBe(rotatedCoordPayload);

        // Account switch on main (different refresh_token) always replaces the Coordinator copy.
        const switchedMainPayload = JSON.stringify({
          token: { access_token: "acct-b-access", refresh_token: "refresh-acct-b" },
          auth_method: "oauth-personal",
        });
        yield* fs.writeFileString(mainTokenPath, switchedMainPayload);
        yield* fs.utimes(mainTokenPath, 1_700_000_000, 1_700_000_000);
        yield* syncAntigravityCoordinatorCredentials({
          mainProfileDirectory: mainProfile,
          coordinatorProfileDirectory: expectedCoordDir,
        });
        expect(yield* fs.readFileString(coordTokenPath)).toBe(switchedMainPayload);

        // Sign-out on main removes the Coordinator copy cleanly.
        yield* fs.remove(mainTokenPath);
        yield* fs.remove(path.join(mainAcp, "antigravity-oauth-token-unified-session"));
        yield* syncAntigravityCoordinatorCredentials({
          mainProfileDirectory: mainProfile,
          coordinatorProfileDirectory: expectedCoordDir,
        });
        expect(yield* fs.exists(coordTokenPath)).toBe(false);
        expect(
          yield* fs.exists(
            path.join(
              expectedCoordDir,
              "antigravity-acp",
              "antigravity-oauth-token-unified-session",
            ),
          ),
        ).toBe(false);

        // Direct clear helper also removes tokens.
        yield* fs.writeFileString(coordTokenPath, switchedMainPayload);
        yield* clearAntigravityCoordinatorCredentials(expectedCoordDir);
        expect(yield* fs.exists(coordTokenPath)).toBe(false);
      }).pipe(Effect.scoped, Effect.provide(NodeServices.layer)),
  );
});
