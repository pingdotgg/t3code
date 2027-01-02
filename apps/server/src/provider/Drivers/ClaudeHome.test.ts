import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";

import {
  makeClaudeCapabilitiesCacheKey,
  makeClaudeContinuationGroupKey,
  makeClaudeCredentialKey,
  makeClaudeEnvironment,
  mergeClaudeProcessEnvironment,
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
        expect(yield* makeClaudeContinuationGroupKey({ homePath })).toBe(
          `claude:sessions:${path.join(resolved, "projects")}`,
        );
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
          `claude:sessions:${path.join(inherited, "projects")}`,
        );

        const explicit = path.resolve(NodeOS.homedir(), ".claude-work");
        expect(yield* resolveClaudeHomePath({ homePath: "~/.claude-work" }, environment)).toBe(
          explicit,
        );
      }),
    );

    it.effect(
      "continues sessions between homes that link one projects folder and keeps their logins apart",
      () =>
        Effect.gen(function* () {
          const fileSystem = yield* FileSystem.FileSystem;
          const path = yield* Path.Path;
          const root = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-sessions-" });
          const personal = path.join(root, "personal");
          const work = path.join(root, "work");
          const separate = path.join(root, "separate");
          yield* fileSystem.makeDirectory(path.join(personal, "projects"), { recursive: true });
          yield* fileSystem.makeDirectory(work);
          yield* fileSystem.makeDirectory(path.join(separate, "projects"), { recursive: true });
          yield* fileSystem.symlink(path.join(personal, "projects"), path.join(work, "projects"));

          const key = yield* makeClaudeContinuationGroupKey({ homePath: personal });
          expect(yield* makeClaudeContinuationGroupKey({ homePath: work })).toBe(key);
          expect(yield* makeClaudeContinuationGroupKey({ homePath: separate })).not.toBe(key);
          expect((yield* makeClaudeEnvironment({ homePath: work })).CLAUDE_CONFIG_DIR).toBe(work);

          // Signing out of one account must not stop the other's sessions.
          const login = yield* makeClaudeCredentialKey({ homePath: personal });
          expect(yield* makeClaudeCredentialKey({ homePath: work })).not.toBe(login);
          const alias = path.join(root, "alias");
          yield* fileSystem.symlink(personal, alias);
          expect(yield* makeClaudeCredentialKey({ homePath: alias })).toBe(login);
        }),
    );
  });

  // regression: #63619 Claude Code declares io.modelcontextprotocol/ui to MCP servers only with this set
  it.effect("launches Claude Code as an MCP Apps host", () =>
    Effect.gen(function* () {
      const environment = yield* mergeClaudeProcessEnvironment(
        { homePath: "", enabled: false },
        undefined,
        {},
      );
      expect(environment.CLAUDE_CODE_MCP_APPS_HOST).toBe("1");
    }),
  );

  // regression: #67963
  it.effect("does not inherit the config directory of the Claude session that launched T3", () =>
    Effect.gen(function* () {
      const config = { homePath: "", enabled: false };
      const environment = yield* makeClaudeEnvironment(
        config,
        yield* mergeClaudeProcessEnvironment(config, undefined, {
          CLAUDECODE: "1",
          CLAUDE_CONFIG_DIR: "/tmp/claude-b",
        }),
      );
      expect(environment.CLAUDE_CONFIG_DIR).toBeUndefined();
    }),
  );

  it.effect("keeps a config directory the user exported or set on the instance", () =>
    Effect.gen(function* () {
      const config = { homePath: "", enabled: false };
      const exported = yield* mergeClaudeProcessEnvironment(config, undefined, {
        CLAUDE_CONFIG_DIR: "/tmp/claude-exported",
      });
      expect(exported.CLAUDE_CONFIG_DIR).toBe("/tmp/claude-exported");

      const instance = yield* mergeClaudeProcessEnvironment(
        config,
        [{ name: "CLAUDE_CONFIG_DIR", value: "/tmp/claude-instance", sensitive: false }],
        { CLAUDECODE: "1", CLAUDE_CONFIG_DIR: "/tmp/claude-b" },
      );
      expect(instance.CLAUDE_CONFIG_DIR).toBe("/tmp/claude-instance");
    }),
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
          CLAUDE_CODE_MCP_APPS_HOST: "1",
          KEEP: "1",
        });
        expect(
          yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, host),
        ).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "instance",
          CLAUDE_CODE_MCP_APPS_HOST: "1",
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
