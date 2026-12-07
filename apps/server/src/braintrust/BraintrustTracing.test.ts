import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Stream from "effect/Stream";
import { ChildProcessSpawner } from "effect/process";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { symlinksSupported } from "@t3tools/shared/testing/symlinks";
import { materializeCodexShadowHome } from "../provider/Drivers/CodexHomeLayout.ts";
import { resolveBraintrustConfig } from "./BraintrustConfig.ts";
import * as BraintrustTracing from "./BraintrustTracing.ts";

const encoder = new TextEncoder();

function makeRecordedSpawner(
  respond: (args: ReadonlyArray<string>) => {
    readonly exitCode: number;
    readonly stderr?: string;
  },
) {
  const calls: Array<{
    readonly command: string;
    readonly args: ReadonlyArray<string>;
    readonly env: Record<string, string | undefined>;
  }> = [];
  const layer = Layer.succeed(
    ChildProcessSpawner.ChildProcessSpawner,
    ChildProcessSpawner.make((command) =>
      Effect.sync(() => {
        const standard = command as unknown as {
          readonly command: string;
          readonly args: ReadonlyArray<string>;
          readonly options?: { readonly env?: Record<string, string | undefined> };
        };
        calls.push({
          command: standard.command,
          args: standard.args,
          env: standard.options?.env ?? {},
        });
        const result = respond(standard.args);
        const stderr =
          result.stderr === undefined ? Stream.empty : Stream.make(encoder.encode(result.stderr));
        return ChildProcessSpawner.makeHandle({
          pid: ChildProcessSpawner.ProcessId(1),
          exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(result.exitCode)),
          exitStatus: Effect.succeed({
            _tag: "Exited",
            code: ChildProcessSpawner.ExitCode(result.exitCode),
          }),
          isRunning: Effect.succeed(false),
          kill: () => Effect.void,
          unref: Effect.succeed(Effect.void),
          stdin: undefined as never,
          stdout: Stream.empty,
          stderr,
          all: Stream.empty,
          getInputFd: () => undefined as never,
          getOutputFd: () => Stream.empty,
        });
      }),
    ),
  );
  return { calls, layer };
}

const makeTracing = (input: {
  readonly tempHome: string;
  readonly env: Record<string, string>;
  readonly spawner: Layer.Layer<ChildProcessSpawner.ChildProcessSpawner>;
}) =>
  BraintrustTracing.makeBraintrustTracing(resolveBraintrustConfig({ env: input.env })).pipe(
    Effect.provide(
      Layer.mergeAll(
        input.spawner,
        Layer.succeed(HostProcess.HomeDirectory, input.tempHome),
        Layer.succeed(HostProcess.Environment, input.env),
        Layer.succeed(HostProcess.Platform, "linux"),
      ),
    ),
  );

it.effect(
  "BraintrustTracing delegates enable/disable to bt and reads bt's settings for status",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bt-trace-" });
        const codexDir = path.join(tempHome, ".codex");
        const env = {
          BRAINTRUST_API_KEY: "sk-bt-live",
          BRAINTRUST_PROJECT: "plana-development",
        };
        const spawner = makeRecordedSpawner(() => ({ exitCode: 0 }));
        const tracing = yield* makeTracing({ tempHome, env, spawner: spawner.layer });

        assert.deepEqual(yield* tracing.enable(), ["claude", "codex"]);
        const traceCalls = spawner.calls.filter((call) => call.args[0] === "trace");
        assert.deepEqual(
          traceCalls.map((call) => call.args),
          [
            BraintrustTracing.btTraceEnableArgs("claude", "plana-development"),
            BraintrustTracing.btTraceEnableArgs("codex", "plana-development"),
          ],
        );
        assert.equal(traceCalls[0]?.command, "bt");
        assert.equal(traceCalls[0]?.env.BRAINTRUST_API_KEY, "sk-bt-live");
        assert.equal(traceCalls[0]?.env.BRAINTRUST_API_URL, "https://api-eu.braintrust.dev");
        // `codex plugin marketplace` fails when CODEX_HOME does not exist.
        assert.isTrue(yield* fs.exists(codexDir));

        // The shape `bt trace enable` writes.
        yield* fs.writeFileString(
          path.join(codexDir, "braintrust.json"),
          JSON.stringify({
            trace_to_braintrust: true,
            route: { destination: { type: "project_logs", project_name: "plana-development" } },
          }),
        );
        const status = yield* tracing.status();
        assert.isTrue(status.btCliAvailable);
        assert.deepEqual(
          status.agents.map(({ agent, enabled, project }) => ({ agent, enabled, project })),
          [
            { agent: "claude", enabled: undefined, project: undefined },
            { agent: "codex", enabled: true, project: "plana-development" },
          ],
        );

        assert.deepEqual(yield* tracing.disable({ agents: ["codex"] }), ["codex"]);
        assert.deepEqual(spawner.calls.at(-1)?.args, BraintrustTracing.btTraceDisableArgs("codex"));
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);

it.effect("BraintrustTracing surfaces bt failures and a missing project", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bt-trace-" });
      const spawner = makeRecordedSpawner(() => ({ exitCode: 1, stderr: "not logged in" }));

      const withProject = yield* makeTracing({
        tempHome,
        env: { BRAINTRUST_PROJECT: "plana-development" },
        spawner: spawner.layer,
      });
      const failure = yield* withProject.enable({ agents: ["claude"] }).pipe(Effect.flip);
      if (failure._tag !== "BraintrustBtCliError") {
        assert.fail(`Expected BraintrustBtCliError, got ${failure._tag}`);
      }
      assert.equal(failure.exitCode, 1);
      assert.include(failure.message, "exited with code 1");
      assert.notInclude(failure.message, "not logged in");
      assert.include(String(failure.cause), "not logged in");
      assert.isFalse((yield* withProject.status()).btCliAvailable);

      const withoutProject = yield* makeTracing({ tempHome, env: {}, spawner: spawner.layer });
      const missing = yield* withoutProject.enable().pipe(Effect.flip);
      assert.equal(missing._tag, "BraintrustTracingProjectRequiredError");
    }).pipe(Effect.provide(NodeServices.layer)),
  ),
);

it.effect.skipIf(!symlinksSupported)(
  "Codex authOverlay shadow homes see braintrust.json from the shared home",
  () =>
    Effect.scoped(
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const tempHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-bt-shadow-" });
        const codexDir = path.join(tempHome, ".codex");
        const shadowDir = path.join(tempHome, "codex-shadow");
        yield* fs.makeDirectory(codexDir, { recursive: true });
        yield* fs.writeFileString(
          path.join(codexDir, "braintrust.json"),
          JSON.stringify({ trace_to_braintrust: true }),
        );

        yield* materializeCodexShadowHome({
          mode: "authOverlay",
          sharedHomePath: codexDir,
          effectiveHomePath: shadowDir,
          continuationKey: `codex:home:${codexDir}`,
        });

        const shadowJson = JSON.parse(
          yield* fs.readFileString(path.join(shadowDir, "braintrust.json")),
        ) as Record<string, unknown>;
        assert.equal(shadowJson.trace_to_braintrust, true);
      }).pipe(Effect.provide(NodeServices.layer)),
    ),
);
