import * as NodeOS from "node:os";

import * as NodeServices from "@effect/platform-node/NodeServices";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Path from "effect/Path";
import * as HostProcess from "@t3tools/shared/HostProcess";

import { fixPath, PosixShellProbeExecFile } from "../../os-jank.ts";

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
    "uses the login shell's Foundry setup only when neither the launch nor the instance picks an account",
    () =>
      Effect.gen(function* () {
        const print = (name: string, value: string) =>
          `__T3CODE_ENV_${name}_START__\n${value}\n__T3CODE_ENV_${name}_END__\n`;
        const profile = {
          CLAUDE_CODE_USE_FOUNDRY: "1",
          ANTHROPIC_FOUNDRY_BASE_URL: "https://profile.example",
          ANTHROPIC_FOUNDRY_API_KEY: "profile-key",
        };
        const hostWith = (inherited: NodeJS.ProcessEnv) => {
          const host: NodeJS.ProcessEnv = { SHELL: "/bin/bash", PATH: "/usr/bin", ...inherited };
          return fixPath().pipe(
            Effect.provideService(HostProcess.Platform, "linux"),
            Effect.provideService(HostProcess.Environment, host),
            Effect.provideService(
              PosixShellProbeExecFile,
              () =>
                print("PATH", "/usr/bin") +
                Object.entries(profile)
                  .map(([name, value]) => print(name, value))
                  .join(""),
            ),
            Effect.as(host),
          );
        };
        const merge = (
          host: NodeJS.ProcessEnv,
          instance?: Parameters<typeof mergeClaudeProcessEnvironment>[1],
          homePath = "",
        ) => mergeClaudeProcessEnvironment({ homePath, enabled: false }, instance, host);
        const foundry = (environment: NodeJS.ProcessEnv) =>
          Object.fromEntries(
            Object.entries(environment).filter(([name]) => name.includes("FOUNDRY")),
          );

        expect(foundry(yield* merge(yield* hostWith({})))).toEqual(profile);

        expect(
          foundry(
            yield* merge(yield* hostWith({}), [
              { name: "CLAUDE_CODE_USE_FOUNDRY", value: "1", sensitive: false },
              { name: "ANTHROPIC_FOUNDRY_RESOURCE", value: "instance-b", sensitive: false },
              { name: "ANTHROPIC_FOUNDRY_API_KEY", value: "instance-key", sensitive: true },
            ]),
          ),
        ).toEqual({
          CLAUDE_CODE_USE_FOUNDRY: "1",
          ANTHROPIC_FOUNDRY_RESOURCE: "instance-b",
          ANTHROPIC_FOUNDRY_API_KEY: "instance-key",
        });

        expect(
          foundry(
            yield* merge(yield* hostWith({}), [
              { name: "ANTHROPIC_API_KEY", value: "instance-key", sensitive: true },
            ]),
          ),
        ).toEqual({});

        expect(foundry(yield* merge(yield* hostWith({}), undefined, "~/.claude-personal"))).toEqual(
          {},
        );
        for (const name of ["CLAUDE_CODE_OAUTH_TOKEN", "CLAUDE_CONFIG_DIR"]) {
          expect(
            foundry(yield* merge(yield* hostWith({}), [{ name, value: "own", sensitive: true }])),
          ).toEqual({});
          expect(foundry(yield* merge(yield* hostWith({ [name]: "inherited" })))).toEqual({});
        }

        expect(
          foundry(yield* merge(yield* hostWith({ ANTHROPIC_FOUNDRY_API_KEY: "inherited-key" }))),
        ).toEqual({ ANTHROPIC_FOUNDRY_API_KEY: "inherited-key" });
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
