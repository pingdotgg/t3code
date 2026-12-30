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
  resolveClaudeHomePath,
} from "./ClaudeHome.ts";
import { readClaudeSettingsEnv } from "./ClaudeSkills.ts";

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
      }),
  );

  it.effect(
    "leaves the entrypoint unset for API-key auth, so subscriber API credits accept the requests",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-home-" });
        const config = { homePath, enabled: true };
        const host = { CLAUDE_CODE_ENTRYPOINT: "claude-desktop", KEEP: "1" };
        const apiKey = [{ name: "ANTHROPIC_API_KEY", value: "k", sensitive: true }];

        expect(yield* mergeClaudeProcessEnvironment(config, apiKey, host)).toEqual({
          ANTHROPIC_API_KEY: "k",
          CLAUDE_CODE_MCP_APPS_HOST: "1",
          KEEP: "1",
        });
        expect(
          (yield* mergeClaudeProcessEnvironment(config, undefined, {
            ...host,
            ANTHROPIC_API_KEY: "k",
          })).CLAUDE_CODE_ENTRYPOINT,
        ).toBeUndefined();

        const openRouter = yield* mergeClaudeProcessEnvironment(
          config,
          [
            { name: "ANTHROPIC_BASE_URL", value: "https://openrouter.ai/api", sensitive: false },
            { name: "ANTHROPIC_AUTH_TOKEN", value: "t", sensitive: true },
            { name: "ANTHROPIC_API_KEY", value: "", sensitive: false },
          ],
          { ...host, ANTHROPIC_API_KEY: "host-key" },
        );
        expect(openRouter.CLAUDE_CODE_ENTRYPOINT).toBe("t3-code");
        expect(openRouter.ANTHROPIC_AUTH_TOKEN).toBe("t");
        expect(openRouter.ANTHROPIC_API_KEY).toBe("");

        yield* fileSystem.writeFileString(
          path.join(homePath, "settings.json"),
          JSON.stringify({ env: { ANTHROPIC_API_KEY: "k" } }),
        );
        expect(
          (yield* mergeClaudeProcessEnvironment(config, undefined, host)).CLAUDE_CODE_ENTRYPOINT,
        ).toBeUndefined();
      }),
  );

  it.effect(
    "keeps a settings file's other env values when its ANTHROPIC_API_KEY is not a string",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const homePath = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-home-" });
        const config = { homePath, enabled: true };
        const settingsPath = path.join(homePath, "settings.json");

        yield* fileSystem.writeFileString(
          settingsPath,
          JSON.stringify({
            env: {
              ANTHROPIC_API_KEY: 123,
              ANTHROPIC_BASE_URL: "https://gateway.example",
              CLAUDE_CODE_ENTRYPOINT: "custom",
            },
          }),
        );
        expect((yield* readClaudeSettingsEnv(config, undefined, {})).ANTHROPIC_BASE_URL).toBe(
          "https://gateway.example",
        );
        expect(
          (yield* mergeClaudeProcessEnvironment(config, undefined, {})).CLAUDE_CODE_ENTRYPOINT,
        ).toBe("custom");

        // A key that is not a string is not API-key auth; one in the process env still is.
        yield* fileSystem.writeFileString(
          settingsPath,
          JSON.stringify({ env: { ANTHROPIC_API_KEY: 123 } }),
        );
        expect(
          (yield* mergeClaudeProcessEnvironment(config, undefined, {})).CLAUDE_CODE_ENTRYPOINT,
        ).toBe("t3-code");
        expect(
          (yield* mergeClaudeProcessEnvironment(config, undefined, { ANTHROPIC_API_KEY: "k" }))
            .CLAUDE_CODE_ENTRYPOINT,
        ).toBeUndefined();
      }),
  );
});
