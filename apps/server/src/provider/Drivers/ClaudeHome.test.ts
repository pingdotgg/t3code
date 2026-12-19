import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
  resolveClaudeAutoMemoryDirectory,
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";

it.layer(NodeServices.layer)("ClaudeHome", (it) => {
  describe("Claude home resolution", () => {
    it.effect("resolves configured Claude HOME and stamps continuation/cache keys with it", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const homePath = "~/.claude-work";
        const resolved = path.resolve(NodeOS.homedir(), ".claude-work");

        expect(yield* resolveClaudeHomePath({ homePath })).toBe(resolved);
        expect((yield* makeClaudeEnvironment({ homePath })).CLAUDE_CONFIG_DIR).toBe(resolved);
        expect(yield* makeClaudeContinuationGroupKey({ homePath })).toBe(`claude:home:${resolved}`);
        expect(yield* makeClaudeCapabilitiesCacheKey({ binaryPath: "claude", homePath })).toBe(
          `claude\0${resolved}\0`,
        );
      }),
    );

    it.effect("uses inherited CLAUDE_CONFIG_DIR when homePath is empty", () =>
      Effect.gen(function* () {
        const path = yield* Path.Path;
        const inherited = path.resolve("/tmp/claude-inherited");
        const environment = { CLAUDE_CONFIG_DIR: inherited };

        expect(yield* resolveClaudeHomePath({ homePath: "" }, environment)).toBe(inherited);
        expect(yield* makeClaudeContinuationGroupKey({ homePath: "" }, environment)).toBe(
          `claude:home:${inherited}`,
        );

        const explicit = path.resolve(NodeOS.homedir(), ".claude-work");
        expect(yield* resolveClaudeHomePath({ homePath: "~/.claude-work" }, environment)).toBe(
          explicit,
        );
      }),
    );
  });

  it.effect(
    "resolves autoMemoryDirectory from managed, then local in cwd, then user settings",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-memory-" });
        const home = path.join(root, "home");
        const configDir = path.join(root, "config");
        const repo = path.join(root, "repo");
        const sub = path.join(repo, "sub");
        for (const directory of [
          home,
          configDir,
          path.join(repo, ".git"),
          path.join(sub, ".claude"),
        ]) {
          yield* fileSystem.makeDirectory(directory, { recursive: true });
        }
        yield* fileSystem.makeDirectory(path.join(repo, ".claude"));
        const write = (filePath: string, autoMemoryDirectory: string) =>
          fileSystem.writeFileString(filePath, JSON.stringify({ autoMemoryDirectory }));
        const resolve = resolveClaudeAutoMemoryDirectory({ configDir, cwd: repo, home });
        // From a subdirectory Claude Code reads the root local file only after an ownership check
        // this does not repeat, so that file must not pick what rollback deletes.
        const resolveFromSub = resolveClaudeAutoMemoryDirectory({ configDir, cwd: sub, home });

        yield* write(path.join(repo, ".claude", "settings.json"), "~/project");
        yield* write(path.join(sub, ".claude", "settings.json"), "~/project");
        expect(yield* resolve).toEqual([]);
        yield* write(path.join(configDir, "settings.json"), "~/user");
        expect(yield* resolve).toEqual([path.join(home, "user")]);
        yield* write(path.join(repo, ".claude", "settings.local.json"), "~/local");
        expect(yield* resolve).toEqual([path.join(home, "local")]);
        expect(yield* resolveFromSub).toEqual([path.join(home, "user")]);
        yield* write(path.join(configDir, "remote-settings.json"), "~/managed");
        expect(yield* resolve).toEqual([path.join(home, "managed")]);

        const target = path.join(root, "shared-memory");
        yield* fileSystem.makeDirectory(target);
        yield* fileSystem.symlink(target, path.join(home, "managed"));
        expect(yield* resolve).toEqual([
          path.join(home, "managed"),
          yield* fileSystem.realPath(target),
        ]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "drops the launching Claude session and Electron's run-as-Node flag, and labels processes t3-code unless overridden, without reading settings while turned off",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-home-" });
        const host = {
          CLAUDE_CODE_ENTRYPOINT: "claude-desktop",
          CLAUDECODE: "1",
          CLAUDE_CODE_SESSION_ID: "host-session",
          CLAUDE_CODE_MESSAGING_SOCKET: "/tmp/host-claude.sock",
          CLAUDE_EFFORT: "high",
          ELECTRON_RUN_AS_NODE: "1",
          KEEP: "1",
        };
        const instance = [
          { name: "CLAUDE_CODE_ENTRYPOINT", value: "instance", sensitive: false },
          { name: "CLAUDE_EFFORT", value: "low", sensitive: false },
        ];

        expect(
          yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, undefined, host),
        ).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "t3-code",
          KEEP: "1",
        });
        expect(
          yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, host),
        ).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "instance",
          CLAUDE_EFFORT: "low",
          KEEP: "1",
        });

        yield* fileSystem.writeFileString(
          path.join(homePath, "settings.json"),
          JSON.stringify({ env: { CLAUDE_CODE_ENTRYPOINT: "custom" } }),
        );
        expect(
          (yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, host))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBe("custom");
        expect(
          (yield* mergeClaudeProcessEnvironment({ homePath, enabled: false }, instance, host))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBe("instance");
      }),
  );
});
