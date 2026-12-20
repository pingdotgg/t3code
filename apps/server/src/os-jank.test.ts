import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { CommandAvailability, WindowsShellEnvironment } from "@t3tools/shared/shell";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";

import { fixPath, PosixShellProbeExecFile, refreshWindowsPath } from "./os-jank.ts";

it.effect("hydrates PATH when the desktop handoff is absent", () =>
  Effect.gen(function* () {
    let calls = 0;
    const env: NodeJS.ProcessEnv = { SHELL: "/bin/bash", PATH: "/usr/bin" };

    yield* fixPath().pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(PosixShellProbeExecFile, () => {
        calls += 1;
        return "__T3CODE_ENV_PATH_START__\n/opt/tools/bin\n__T3CODE_ENV_PATH_END__\n";
      }),
      Effect.provide(NodeServices.layer),
    );

    assert.equal(calls, 1);
    assert.equal(env.PATH, "/opt/tools/bin:/usr/bin");
  }),
);

it.effect(
  "brings a Claude cloud backend from the login shell to a server launched without it",
  () =>
    Effect.gen(function* () {
      const shellValues: Record<string, string> = {
        PATH: "/usr/bin",
        CLAUDE_CODE_USE_FOUNDRY: "1",
        ANTHROPIC_FOUNDRY_RESOURCE: "my-resource",
        ANTHROPIC_FOUNDRY_API_KEY: "foundry-key",
        ANTHROPIC_DEFAULT_SONNET_MODEL: "my-sonnet-deployment",
        AWS_PROFILE: "unrelated",
      };
      const shellOutput = Object.entries(shellValues)
        .map(
          ([name, value]) => `__T3CODE_ENV_${name}_START__\n${value}\n__T3CODE_ENV_${name}_END__`,
        )
        .join("\n");
      // As a WSL backend starts: wsl.exe --exec passes PATH and nothing from the profile.
      const env: NodeJS.ProcessEnv = { SHELL: "/bin/bash", PATH: "/usr/bin" };

      yield* fixPath().pipe(
        Effect.provideService(HostProcess.Platform, "linux"),
        Effect.provideService(HostProcess.Environment, env),
        Effect.provideService(PosixShellProbeExecFile, () => shellOutput),
        Effect.provide(NodeServices.layer),
      );

      assert.equal(env.CLAUDE_CODE_USE_FOUNDRY, "1");
      assert.equal(env.ANTHROPIC_FOUNDRY_RESOURCE, "my-resource");
      assert.equal(env.ANTHROPIC_FOUNDRY_API_KEY, "foundry-key");
      assert.equal(env.ANTHROPIC_DEFAULT_SONNET_MODEL, "my-sonnet-deployment");
      assert.isUndefined(env.AWS_PROFILE);
    }),
);

it.effect("leaves a Claude cloud backend the login shell turns off", () =>
  Effect.gen(function* () {
    const shellOutput = [
      ["PATH", "/usr/bin"],
      ["CLAUDE_CODE_USE_BEDROCK", "0"],
      ["AWS_PROFILE", "work"],
    ]
      .map(([name, value]) => `__T3CODE_ENV_${name}_START__\n${value}\n__T3CODE_ENV_${name}_END__`)
      .join("\n");
    const env: NodeJS.ProcessEnv = { SHELL: "/bin/bash", PATH: "/usr/bin" };

    yield* fixPath().pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(PosixShellProbeExecFile, () => shellOutput),
      Effect.provide(NodeServices.layer),
    );

    assert.isUndefined(env.CLAUDE_CODE_USE_BEDROCK);
    assert.isUndefined(env.AWS_PROFILE);
  }),
);

// The inherited PATH already holds the absolute fallback dirs, so each case only
// depends on whether the fixture HOME has ~/.local/bin, not on this host.
it.effect("falls back to existing CLI dirs when probes return no PATH", () =>
  Effect.gen(function* () {
    const fileSystem = yield* FileSystem.FileSystem;
    const cases = [
      {
        localBin: true,
        inherited: (home: string) =>
          `${home}/.nvm/bin:/usr/local/bin:/usr/bin:/opt/homebrew/bin:/usr/bin`,
        probe: "",
        expected: (home: string) =>
          `${home}/.nvm/bin:/usr/local/bin:/usr/bin:/opt/homebrew/bin:${home}/.local/bin`,
      },
      {
        localBin: false,
        inherited: () => "/usr/local/bin:/opt/homebrew/bin:/usr/bin",
        probe: "",
        expected: () => "/usr/local/bin:/opt/homebrew/bin:/usr/bin",
      },
      {
        localBin: true,
        inherited: () => "/usr/bin",
        probe: "__T3CODE_ENV_PATH_START__\n/opt/tools/bin\n__T3CODE_ENV_PATH_END__\n",
        expected: () => "/opt/tools/bin:/usr/bin",
      },
    ];

    for (const testCase of cases) {
      const home = yield* fileSystem.makeTempDirectoryScoped();
      if (testCase.localBin) {
        yield* fileSystem.makeDirectory(`${home}/.local/bin`, { recursive: true });
      }
      const env: NodeJS.ProcessEnv = {
        HOME: home,
        SHELL: "/bin/zsh",
        PATH: testCase.inherited(home),
      };

      yield* fixPath().pipe(
        Effect.provideService(HostProcess.Platform, "darwin"),
        Effect.provideService(HostProcess.Environment, env),
        Effect.provideService(PosixShellProbeExecFile, () => testCase.probe),
      );

      assert.equal(env.PATH, testCase.expected(home));
    }
  }).pipe(Effect.provide(NodeServices.layer)),
);

it.effect("waits longer for a login shell that times out at startup", () =>
  Effect.gen(function* () {
    const env: NodeJS.ProcessEnv = { SHELL: "/bin/zsh", PATH: "/usr/bin" };

    yield* fixPath().pipe(
      Effect.provideService(HostProcess.Platform, "linux"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(PosixShellProbeExecFile, (file, _args, options) => {
        // This profile takes 8 seconds while the machine is under load.
        if (options.timeout < 8_000) {
          throw Object.assign(new Error(`spawnSync ${file} ETIMEDOUT`), { code: "ETIMEDOUT" });
        }
        return "__T3CODE_ENV_PATH_START__\n/opt/tools/bin\n__T3CODE_ENV_PATH_END__\n";
      }),
      Effect.provide(NodeServices.layer),
    );

    assert.equal(env.PATH, "/opt/tools/bin:/usr/bin");
  }),
);

it.effect("replaces a Path-spelled Windows PATH instead of adding a second key", () =>
  Effect.gen(function* () {
    const env: NodeJS.ProcessEnv = { Path: "C:\\Windows" };

    yield* fixPath().pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(WindowsShellEnvironment, () => Effect.succeed({ PATH: "C:\\Tools" })),
      Effect.provideService(CommandAvailability, () => Effect.succeed(true)),
      Effect.provide(NodeServices.layer),
    );

    assert.deepEqual(env, { PATH: "C:\\Tools;C:\\Windows" });
  }),
);

it.effect("adds a directory an installer wrote to the registry after launch", () =>
  Effect.gen(function* () {
    const env: NodeJS.ProcessEnv = { Path: "C:\\Tools;C:\\Windows" };
    const installed = "C:\\Users\\me\\AppData\\Local\\cursor-agent";

    yield* refreshWindowsPath().pipe(
      Effect.provideService(HostProcess.Platform, "win32"),
      Effect.provideService(HostProcess.Environment, env),
      Effect.provideService(WindowsShellEnvironment, () =>
        Effect.succeed({ PATH: `C:\\Windows;${installed}` }),
      ),
    );

    assert.deepEqual(env, { PATH: `C:\\Tools;C:\\Windows;${installed}` });
  }),
);
