import { assert, describe, it } from "@effect/vitest";
import { SourceControlProviderKind, VcsProcessSpawnError } from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as PlatformError from "effect/PlatformError";
import { TestClock } from "effect/testing";
import { ChildProcessSpawner } from "effect/process";

import { parseGitRemoteHost, unknownRemoteProvider } from "../shared/definition.ts";
import { SpawnExecutableResolution } from "@t3tools/shared/shell";
import {
  probeSourceControlProvider,
  providerAuth,
  refineUnknownRemoteProvider,
  type SourceControlCliDiscoverySpec,
} from "./discovery.ts";
import type * as SourceControlHost from "./SourceControlHost.ts";
import type * as SourceControlProvider from "./SourceControlProvider.ts";

type ProcessService = SourceControlHost.SourceControlHost["Service"]["process"];

const discoverySpec: SourceControlCliDiscoverySpec = {
  type: "cli",
  kind: SourceControlProviderKind.make("gitlab"),
  label: "GitLab",
  installHint: "Install glab.",
  executable: "glab",
  versionArgs: ["--version"],
  authArgs: ["auth", "status"],
  parseAuth: () => providerAuth({ status: "unknown" }),
  refineUnknownRemote: () => null,
};

const processOutput = (stdout = ""): SourceControlHost.SourceControlProcessOutput => ({
  exitCode: ChildProcessSpawner.ExitCode(0),
  stdout,
  stderr: "",
  stdoutTruncated: false,
  stderrTruncated: false,
});

const missingExecutableError = (command: string) =>
  new VcsProcessSpawnError({
    operation: "source-control.discovery.refine-unknown-remote",
    command,
    cwd: "/repo",
    cause: PlatformError.systemError({
      _tag: "NotFound",
      module: "ChildProcess",
      method: "spawn",
      pathOrDescriptor: command,
    }),
  });

const contextFor = (
  host: string,
  requestedHost?: string,
): SourceControlProvider.SourceControlProviderContext => {
  const remoteUrl = `https://${host}/group/project.git`;
  const remote = parseGitRemoteHost(remoteUrl);
  assert.ok(remote);
  return {
    provider: unknownRemoteProvider(remote),
    remoteName: "origin",
    remoteUrl,
    ...(requestedHost === undefined ? {} : { requestedHost }),
  };
};

const refine = (
  process: ProcessService,
  context: SourceControlProvider.SourceControlProviderContext,
  path = "/usr/bin",
) =>
  refineUnknownRemoteProvider({
    specs: [discoverySpec],
    process,
    cwd: "/repo",
    context,
  }).pipe(
    Effect.provideService(SpawnExecutableResolution, (command) =>
      Promise.resolve(`${path}/${command}`),
    ),
    Effect.provideService(HostProcess.Environment, { PATH: path }),
  );

describe("refineUnknownRemoteProvider", () => {
  it.effect("probes a loopback remote so a locally forwarded GitLab is identified", () =>
    Effect.gen(function* () {
      // `localhost:8080` may front a self-hosted service through a port forward, and the CLI's
      // host-specific auth status is what identifies it.
      let calls = 0;
      const process: ProcessService = {
        run: () => {
          calls += 1;
          return Effect.succeed(processOutput());
        },
      };
      const verdict = yield* refine(process, contextFor("localhost:8080"));
      assert.deepEqual(verdict, { provider: null, settled: true });
      assert.equal(calls, 1, "a loopback host still asks the CLI");
    }),
  );

  it.effect("probes a requested host that only looks local behind credentials and a port", () =>
    Effect.gen(function* () {
      let calls = 0;
      const process: ProcessService = {
        run: () => {
          calls += 1;
          return Effect.succeed(processOutput());
        },
      };
      const verdict = yield* refine(
        process,
        contextFor("self-hosted.example.test", "user@example.test:22"),
      );
      assert.deepEqual(verdict, { provider: null, settled: true });
      assert.equal(calls, 1, "a non-loopback requested host still probes");
    }),
  );

  it.effect("remembers a missing CLI for five minutes on the same PATH", () => {
    let calls = 0;
    const process: ProcessService = {
      run: ({ command }) => {
        calls += 1;
        return Effect.fail(missingExecutableError(command));
      },
    };

    return Effect.gen(function* () {
      const context = contextFor("self-hosted.example.test");
      const first = yield* refine(process, context);
      assert.deepEqual(first, { provider: null, settled: true });
      assert.equal(calls, 1);

      const repeated = yield* refine(process, context);
      assert.deepEqual(repeated, { provider: null, settled: true });
      assert.equal(calls, 1, "a cached miss spawns nothing");

      yield* TestClock.adjust(Duration.minutes(5));
      yield* refine(process, context);
      assert.equal(calls, 2, "the cache expires after five minutes");

      yield* refine(process, context, "/opt/other-bin");
      assert.equal(calls, 3, "a new PATH probes again");
    });
  });

  it.effect("probes again after a CLI that failed for another reason", () => {
    let calls = 0;
    const process: ProcessService = {
      run: ({ command }) => {
        calls += 1;
        return Effect.fail(
          new VcsProcessSpawnError({
            operation: "source-control.discovery.refine-unknown-remote",
            command,
            cwd: "/repo",
            cause: PlatformError.systemError({
              _tag: "Unknown",
              module: "ChildProcess",
              method: "spawn",
              description: "spawn failed",
            }),
          }),
        );
      },
    };

    return Effect.gen(function* () {
      const context = contextFor("self-hosted.example.test");
      const first = yield* refine(process, context);
      assert.deepEqual(first, { provider: null, settled: false });
      assert.equal(calls, 1);
      const second = yield* refine(process, context);
      assert.deepEqual(second, { provider: null, settled: false });
      assert.equal(calls, 2, "only a missing executable is cached");
    });
  });

  it.effect("clears a cached missing CLI when an explicit probe finds it", () => {
    let installed = false;
    let refineCalls = 0;
    const process: ProcessService = {
      run: ({ operation, command }) => {
        if (operation === "source-control.discovery.refine-unknown-remote") {
          refineCalls += 1;
          return installed
            ? Effect.succeed(processOutput("glab 1.0"))
            : Effect.fail(missingExecutableError(command));
        }
        return Effect.succeed(processOutput("glab 1.0"));
      },
    };
    return Effect.gen(function* () {
      const context = contextFor("self-hosted.example.test");
      // Identification records the CLI as missing.
      assert.deepEqual(yield* refine(process, context), { provider: null, settled: true });
      assert.equal(refineCalls, 1);

      // The user installs glab; the settings probe resolves and runs it successfully.
      installed = true;
      const probe = yield* probeSourceControlProvider({
        spec: discoverySpec,
        process,
        cwd: "/repo",
      }).pipe(
        Effect.provideService(SpawnExecutableResolution, () => Promise.resolve("/usr/bin/glab")),
        Effect.provideService(HostProcess.Environment, { PATH: "/usr/bin" }),
      );
      assert.equal(probe.status, "available");

      // Identification probes again instead of serving the stale five-minute miss.
      assert.deepEqual(yield* refine(process, context), { provider: null, settled: true });
      assert.equal(refineCalls, 2);
    });
  });
});
