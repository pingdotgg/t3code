import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import type { ServerProviderModel } from "@t3tools/contracts/server";
import { TrogonAiSettings } from "@t3tools/provider-trogonai/settings";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { checkTrogonAiProviderStatus } from "@t3tools/provider-trogonai/testing";

const encoder = new TextEncoder();
const settings = Schema.decodeSync(TrogonAiSettings)({ enabled: true });

interface CliOutput {
  readonly stdout: string;
  readonly code: number;
}

function processHandle(output: CliOutput) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_004),
    exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(output.code)),
    exitStatus: Effect.succeed({
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(output.code),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout:
      output.stdout.length === 0 ? Stream.empty : Stream.succeed(encoder.encode(output.stdout)),
    stderr: Stream.empty,
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

/** Answers `trogonai-agent` invocations by their arguments and records which ran. */
function trogonAiCli(outputs: Record<string, CliOutput>) {
  const invoked: Array<string> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    const args = ChildProcess.isStandardCommand(command) ? command.args.join(" ") : "";
    invoked.push(args);
    return Effect.succeed(processHandle(outputs[args] ?? { stdout: "", code: 127 }));
  });
  return { invoked, spawner };
}

const check = (outputs: Record<string, CliOutput>, checkSettings: TrogonAiSettings = settings) =>
  Effect.gen(function* () {
    const cli = trogonAiCli(outputs);
    const snapshot = yield* checkTrogonAiProviderStatus(checkSettings, {}).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, cli.spawner),
    );
    return { snapshot, invoked: cli.invoked };
  }).pipe(Effect.provide(NodeServices.layer));

// Outputs recorded from trogonai-agent 0.0.1 (TrogonStack/trogonai cfacb627e), trimmed.
const VERSION = { stdout: "0.0.1\n", code: 0 };
const SIGNED_OUT_STATUS = {
  stdout: `${JSON.stringify({
    kind: "status",
    model: "zai/glm-5.2",
    model_origin: "default",
    auth: "missing",
    auth_help:
      "trogonai-agent needs access to Vercel AI Gateway. Run trogonai-agent login to sign in, trogonai-agent setup to use an API key, or set AI_GATEWAY_API_KEY.",
    mode: "auto",
  })}\n`,
  code: 0,
};
const SIGNED_IN_STATUS = {
  stdout: `${JSON.stringify({
    kind: "status",
    model: "zai/glm-5.2",
    model_origin: "default",
    auth: "AI_GATEWAY_API_KEY",
    mode: "auto",
  })}\n`,
  code: 0,
};
const MODELS = {
  stdout: `${JSON.stringify({
    kind: "models",
    count: 2,
    ids: ["anthropic/claude-sonnet-5.5", "anthropic/claude-sonnet-4.5"],
    models: [
      {
        id: "anthropic/claude-sonnet-5.5",
        name: "Claude Sonnet 5.5",
        efforts: ["low", "medium", "high", "xhigh", "max"],
        fast: false,
      },
      { id: "anthropic/claude-sonnet-4.5", name: "Claude Sonnet 4.5", efforts: [], fast: false },
    ],
  })}\n`,
  code: 0,
};

const effortChoices = (model: ServerProviderModel | undefined) =>
  model?.capabilities?.optionDescriptors?.flatMap((descriptor) =>
    descriptor.type === "select" && descriptor.id === "effort"
      ? descriptor.options.map((option) => option.id)
      : [],
  );

describe("TrogonAiProvider", () => {
  it.effect("shows the harness's own sign-in help and lists no models while signed out", () =>
    Effect.gen(function* () {
      const { snapshot, invoked } = yield* check({
        "--version": VERSION,
        "status --json": SIGNED_OUT_STATUS,
        "models --json": MODELS,
      });
      assert.equal(snapshot.status, "error");
      assert.equal(snapshot.version, "0.0.1");
      assert.equal(snapshot.auth.status, "unauthenticated");
      assert.include(snapshot.message ?? "", "trogonai-agent login");
      assert.notInclude(invoked, "models --json");
      assert.deepEqual(
        snapshot.models.map((model) => model.slug),
        ["default"],
      );
    }),
  );

  it.effect("is ready once signed in and lists the harness's models with their efforts", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check({
        "--version": VERSION,
        "status --json": SIGNED_IN_STATUS,
        "models --json": MODELS,
      });
      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.auth.status, "authenticated");
      assert.equal(snapshot.versionAdvisory?.currentVersion, "0.0.1");
      assert.deepEqual(
        snapshot.models.map((model) => [model.slug, model.name, model.isDefault === true]),
        [
          ["default", "Default (zai/glm-5.2)", true],
          ["anthropic/claude-sonnet-5.5", "Claude Sonnet 5.5", false],
          ["anthropic/claude-sonnet-4.5", "Claude Sonnet 4.5", false],
        ],
      );
      assert.deepEqual(effortChoices(snapshot.models[1]), [
        "auto",
        "low",
        "medium",
        "high",
        "xhigh",
        "max",
      ]);
      assert.deepEqual(effortChoices(snapshot.models[2]), []);
    }),
  );

  it.effect("names Default after the instance's model setting", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check(
        { "--version": VERSION, "status --json": SIGNED_IN_STATUS, "models --json": MODELS },
        { ...settings, model: "anthropic/claude-sonnet-5.5" },
      );
      assert.equal(snapshot.models[0]?.name, "Default (anthropic/claude-sonnet-5.5)");
    }),
  );

  it.effect("warns instead of failing when the model listing fails", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check({
        "--version": VERSION,
        "status --json": SIGNED_IN_STATUS,
        "models --json": { stdout: "", code: 1 },
      });
      assert.equal(snapshot.status, "warning");
      assert.equal(snapshot.auth.status, "authenticated");
    }),
  );
});
