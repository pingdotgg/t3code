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
        // The developer's own profile must not decide this test.
      }).pipe(Effect.provideService(HostProcess.Environment, { SHELL: "/bin/false" })),
  );

  it.effect(
    "takes a cloud backend from the login profile only when nothing else names an account",
    () =>
      Effect.gen(function* () {
        const fileSystem = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "t3-claude-home-" });
        // Stands in for a login shell whose profile exports these.
        const shell = path.join(home, "profile-shell");
        const useProfile = Effect.fn(function* (exports: Record<string, string>) {
          const lines = Object.entries(exports).map(([name, value]) => `export ${name}='${value}'`);
          yield* fileSystem.writeFileString(
            shell,
            ["#!/bin/sh", ...lines, 'exec /bin/sh -c "$2"', ""].join("\n"),
          );
          yield* fileSystem.chmod(shell, 0o755);
        });
        // The default Claude home unless a case picks another.
        const merge = (input: {
          readonly instance?: Parameters<typeof mergeClaudeProcessEnvironment>[1];
          readonly host?: NodeJS.ProcessEnv;
          readonly launchArgs?: string;
          readonly homePath?: string;
        }) =>
          mergeClaudeProcessEnvironment(
            {
              homePath: input.homePath ?? "",
              enabled: true,
              launchArgs: input.launchArgs ?? "",
            },
            input.instance,
            input.host ?? {},
          ).pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.HomeDirectory, home),
            Effect.provideService(HostProcess.Environment, { SHELL: shell }),
          );
        yield* useProfile({
          CLAUDE_CODE_USE_FOUNDRY: "1",
          ANTHROPIC_FOUNDRY_RESOURCE: "profile-resource",
          ANTHROPIC_FOUNDRY_API_KEY: "profile-key",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "profile-sonnet",
          AWS_PROFILE: "unrelated",
          ANTHROPIC_API_KEY: "profile-anthropic-key",
        });

        // A desktop, WSL or service launch: nothing but the profile names an account.
        expect(yield* merge({})).toEqual({
          CLAUDE_CODE_ENTRYPOINT: "t3-code",
          CLAUDE_CODE_USE_FOUNDRY: "1",
          ANTHROPIC_FOUNDRY_RESOURCE: "profile-resource",
          ANTHROPIC_FOUNDRY_API_KEY: "profile-key",
          ANTHROPIC_DEFAULT_SONNET_MODEL: "profile-sonnet",
        });

        const untouched = (env: NodeJS.ProcessEnv) => {
          expect(env.CLAUDE_CODE_USE_FOUNDRY).toBeUndefined();
          expect(env.ANTHROPIC_FOUNDRY_API_KEY).toBeUndefined();
          expect(env.ANTHROPIC_DEFAULT_SONNET_MODEL).toBeUndefined();
        };
        // Each of these is an account of its own, which the profile must not replace.
        untouched(yield* merge({ homePath: path.join(home, ".claude_personal") }));
        untouched(
          yield* merge({
            instance: [
              {
                name: "CLAUDE_CONFIG_DIR",
                value: path.join(home, ".claude_personal"),
                sensitive: false,
              },
            ],
          }),
        );
        untouched(
          yield* merge({
            instance: [{ name: "CLAUDE_CODE_OAUTH_TOKEN", value: "oauth", sensitive: true }],
          }),
        );
        untouched(
          yield* merge({
            // Set and left empty, as a router instance does to switch the key off.
            instance: [{ name: "ANTHROPIC_API_KEY", value: "", sensitive: false }],
          }),
        );
        untouched(yield* merge({ host: { ANTHROPIC_AUTH_TOKEN: "host-token" } }));
        untouched(yield* merge({ host: { CLAUDE_CODE_USE_BEDROCK: "1" } }));
        untouched(yield* merge({ launchArgs: "--settings /etc/claude/router.json" }));
        const settingsPath = path.join(home, ".claude", "settings.json");
        yield* fileSystem.makeDirectory(path.dirname(settingsPath));
        yield* fileSystem.writeFileString(
          settingsPath,
          JSON.stringify({ env: { CLAUDE_CODE_USE_VERTEX: 1 } }),
        );
        untouched(yield* merge({}));
        yield* fileSystem.remove(settingsPath);

        // A switch the profile turns off selects nothing, and its settings stay behind.
        yield* useProfile({ CLAUDE_CODE_USE_BEDROCK: "0", AWS_PROFILE: "work" });
        expect(yield* merge({})).toEqual({ CLAUDE_CODE_ENTRYPOINT: "t3-code" });
      }),
  );
});
