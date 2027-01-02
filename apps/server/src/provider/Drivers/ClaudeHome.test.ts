import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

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
      }).pipe(Effect.provideService(HostProcess.Environment, { SHELL: "/bin/false" })),
  );

  it.effect("takes a cloud backend from the login profile only when nothing else picks one", () =>
    Effect.gen(function* () {
      const fileSystem = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-home-" });
      const profile = (values: Record<string, string>) =>
        Object.entries(values)
          .map(
            ([name, value]) => `__T3CODE_ENV_${name}_START__\n${value}\n__T3CODE_ENV_${name}_END__`,
          )
          .join("\n");
      const merge = Effect.fn(function* (
        values: Record<string, string>,
        instance?: Array<{ name: string; value: string; sensitive: boolean }>,
      ) {
        const shell = path.join(homePath, "profile-shell");
        yield* fileSystem.writeFileString(
          shell,
          `#!/bin/sh\ncat <<'EOF'\n${profile(values)}\nEOF\n`,
        );
        yield* fileSystem.chmod(shell, 0o755);
        return yield* mergeClaudeProcessEnvironment({ homePath, enabled: true }, instance, {}).pipe(
          Effect.provideService(HostProcess.Platform, "linux"),
          Effect.provideService(HostProcess.Environment, { SHELL: shell }),
        );
      });
      const foundryProfile = {
        CLAUDE_CODE_USE_FOUNDRY: "1",
        ANTHROPIC_FOUNDRY_RESOURCE: "profile-resource",
        ANTHROPIC_FOUNDRY_API_KEY: "profile-key",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "profile-sonnet",
        AWS_PROFILE: "unrelated",
      };

      // A desktop or WSL launch: the server's environment has none of it.
      const launched = yield* merge(foundryProfile);
      expect(launched.CLAUDE_CODE_USE_FOUNDRY).toBe("1");
      expect(launched.ANTHROPIC_FOUNDRY_RESOURCE).toBe("profile-resource");
      expect(launched.ANTHROPIC_FOUNDRY_API_KEY).toBe("profile-key");
      expect(launched.ANTHROPIC_DEFAULT_SONNET_MODEL).toBe("profile-sonnet");
      expect(launched.AWS_PROFILE).toBeUndefined();

      // An instance that picks its own backend keeps the profile's credentials out.
      const configured = yield* merge(foundryProfile, [
        { name: "CLAUDE_CODE_USE_FOUNDRY", value: "1", sensitive: false },
        { name: "ANTHROPIC_FOUNDRY_RESOURCE", value: "instance-resource", sensitive: false },
      ]);
      expect(configured.ANTHROPIC_FOUNDRY_RESOURCE).toBe("instance-resource");
      expect(configured.ANTHROPIC_FOUNDRY_API_KEY).toBeUndefined();

      // The documented router instance: its own endpoint, a token kept as a secret, no API key.
      const router = yield* merge(foundryProfile, [
        { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
        { name: "ANTHROPIC_AUTH_TOKEN", value: "router-token", sensitive: true },
        { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
      ]);
      expect(router.CLAUDE_CODE_USE_FOUNDRY).toBeUndefined();
      expect(router.ANTHROPIC_FOUNDRY_API_KEY).toBeUndefined();
      expect(router.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();

      const disabled = yield* merge({ CLAUDE_CODE_USE_BEDROCK: "0", AWS_PROFILE: "work" });
      expect(disabled.CLAUDE_CODE_USE_BEDROCK).toBeUndefined();
      expect(disabled.AWS_PROFILE).toBeUndefined();
    }),
  );
});
