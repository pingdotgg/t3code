import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { KiroSettings } from "@t3tools/provider-kiro/settings";
import { normalizeSelectionOptions } from "@t3tools/shared/model";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { checkKiroProviderStatus } from "@t3tools/provider-kiro/testing";

const encoder = new TextEncoder();
const settings = Schema.decodeSync(KiroSettings)({ enabled: true });

interface CliOutput {
  readonly stdout: string;
  readonly code: number;
}

function processHandle(output: CliOutput) {
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_002),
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

const KIRO_ACP_ARGS = "acp --agent-engine=v3 --auth-method=cli";
const decodeRequest = Schema.decodeUnknownSync(
  Schema.fromJsonString(
    Schema.Struct({ id: Schema.Union([Schema.String, Schema.Number]), method: Schema.String }),
  ),
);

/**
 * A `kiro-cli acp` that answers `initialize` and `_kiro/config/template` and
 * fails anything else, so a probe that opened a session would fail.
 */
const acpProcess = (template: unknown) =>
  Effect.gen(function* () {
    const output = yield* Queue.unbounded<Uint8Array>();
    const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
    const terminate = Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0)).pipe(
      Effect.andThen(Queue.shutdown(output)),
      Effect.asVoid,
    );
    const reply = (line: string) => {
      const request = decodeRequest(line);
      const response =
        request.method === "initialize"
          ? { result: { protocolVersion: 1, agentCapabilities: {}, authMethods: [] } }
          : request.method === "_kiro/config/template"
            ? { result: template }
            : { error: { code: -32601, message: `${request.method} is not scripted` } };
      return Queue.offer(
        output,
        encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id: request.id, ...response })}\n`),
      );
    };
    return ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(900_000_003),
      exitCode: Deferred.await(exited),
      exitStatus: Effect.map(Deferred.await(exited), (code) => ({ _tag: "Exited", code })),
      isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
      kill: () => terminate,
      unref: Effect.succeed(Effect.void),
      stdin: Sink.forEach((bytes: Uint8Array) =>
        Effect.forEach(
          new TextDecoder()
            .decode(bytes)
            .split("\n")
            .filter((line) => line.trim().length > 0),
          reply,
        ),
      ),
      stdout: Stream.fromQueue(output),
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
    });
  });

/** Answers `kiro-cli` invocations by their arguments and records which ran. */
function kiroCli(outputs: Record<string, CliOutput>, template?: unknown) {
  const invoked: Array<string> = [];
  const spawner = ChildProcessSpawner.make((command) => {
    const args = ChildProcess.isStandardCommand(command) ? command.args.join(" ") : "";
    invoked.push(args);
    return args === KIRO_ACP_ARGS && template !== undefined
      ? acpProcess(template)
      : Effect.succeed(processHandle(outputs[args] ?? { stdout: "", code: 127 }));
  });
  return { invoked, spawner };
}

const check = (
  outputs: Record<string, CliOutput>,
  options: { readonly template?: unknown; readonly settings?: KiroSettings } = {},
) =>
  Effect.gen(function* () {
    const cli = kiroCli(outputs, options.template);
    const snapshot = yield* checkKiroProviderStatus(options.settings ?? settings, {}).pipe(
      Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, cli.spawner),
    );
    return { snapshot, invoked: cli.invoked };
  }).pipe(Effect.provide(NodeServices.layer));

describe("KiroProvider", () => {
  // `whoami` outputs recorded from Kiro CLI 2.27.0.
  it.effect("asks for kiro-cli login when Kiro is signed out", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check({
        "--version": { stdout: "kiro-cli 2.27.0\n", code: 0 },
        "whoami --format json": { stdout: '{"account":null}\n', code: 1 },
      });
      assert.equal(snapshot.status, "error");
      assert.equal(snapshot.version, "2.27.0");
      assert.equal(snapshot.auth.status, "unauthenticated");
      assert.include(snapshot.message ?? "", "kiro-cli login");
    }),
  );

  it.effect("is ready once Kiro reports a signed-in account", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check({
        "--version": { stdout: "kiro-cli 2.27.0\n", code: 0 },
        "whoami --format json": { stdout: '{"accountType":"ApiKey","email":null}\n', code: 0 },
      });
      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.auth.status, "authenticated");
      // The version advisory is what the compatibility check and update UI read.
      assert.equal(snapshot.versionAdvisory?.currentVersion, "2.27.0");
      assert.isFalse(snapshot.versionAdvisory?.canUpdate);
    }),
  );

  // Shape of `kiro-cli chat --list-models --format json` on Kiro CLI 2.27.0, trimmed to three models.
  const KIRO_MODEL_LIST = JSON.stringify({
    models: [
      { model_name: "auto", model_id: "auto", description: "Models chosen by task" },
      { model_name: "claude-sonnet-4.5", model_id: "claude-sonnet-4.5" },
      { model_name: "claude-haiku-4.5", model_id: "claude-haiku-4.5" },
    ],
    default_model: "auto",
  });

  it.effect("lists the signed-in account's models with auto as the Kiro default", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check({
        "--version": { stdout: "kiro-cli 2.27.0\n", code: 0 },
        "whoami --format json": { stdout: '{"accountType":"SocialGitHub"}\n', code: 0 },
        "chat --list-models --format json": { stdout: `${KIRO_MODEL_LIST}\n`, code: 0 },
      });
      assert.deepEqual(
        snapshot.models.map((model) => [model.slug, model.name, model.isDefault === true]),
        [
          ["default", "auto", true],
          ["claude-sonnet-4.5", "claude-sonnet-4.5", false],
          ["claude-haiku-4.5", "claude-haiku-4.5", false],
        ],
      );
    }),
  );

  it.effect("gives every model, custom ones too, the agent picker Kiro's template lists", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check(
        {
          "--version": { stdout: "kiro-cli 2.27.0\n", code: 0 },
          "whoami --format json": { stdout: '{"accountType":"SocialGitHub"}\n', code: 0 },
          "chat --list-models --format json": { stdout: KIRO_MODEL_LIST, code: 0 },
        },
        {
          template: {
            configOptions: [
              {
                type: "select",
                id: "mode",
                name: "Mode",
                currentValue: "vibe",
                options: [
                  { value: "vibe", name: "Default" },
                  { value: "reviewer", name: "reviewer" },
                ],
              },
            ],
          },
          settings: { ...settings, customModels: ["my-model"] },
        },
      );
      assert.deepEqual(
        snapshot.models.map((model) => [
          model.slug,
          model.capabilities?.optionDescriptors?.flatMap((descriptor) =>
            descriptor.type === "select" && descriptor.id === "mode"
              ? descriptor.options.map((choice) => choice.id)
              : [],
          ),
        ]),
        [
          ["default", ["vibe", "reviewer"]],
          ["claude-sonnet-4.5", ["vibe", "reviewer"]],
          ["claude-haiku-4.5", ["vibe", "reviewer"]],
          ["my-model", ["vibe", "reviewer"]],
        ],
      );
      // The agent belongs to the thread, so picking another model keeps it.
      assert.deepEqual(
        snapshot.models.map(
          (model) =>
            model.capabilities?.optionDescriptors?.find((descriptor) => descriptor.id === "mode")
              ?.scope,
        ),
        ["thread", "thread", "thread", "thread"],
      );
    }),
  );

  it.effect("scopes a custom model's saved copy of the agent picker to the thread", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check(
        {
          "--version": { stdout: "kiro-cli 2.27.0\n", code: 0 },
          "whoami --format json": { stdout: '{"accountType":"SocialGitHub"}\n', code: 0 },
          "chat --list-models --format json": { stdout: KIRO_MODEL_LIST, code: 0 },
        },
        {
          settings: {
            ...settings,
            customModels: [
              {
                slug: "copied-model",
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "mode",
                      label: "Agent",
                      type: "select",
                      options: [
                        { id: "vibe", label: "Default", isDefault: true },
                        { id: "planner", label: "Plan" },
                      ],
                    },
                  ],
                },
              },
            ],
          },
        },
      );
      const copied = snapshot.models.find((model) => model.slug === "copied-model");
      assert.deepEqual(
        copied?.capabilities?.optionDescriptors?.map((descriptor) => [
          descriptor.id,
          descriptor.scope,
        ]),
        [["mode", "thread"]],
      );
    }),
  );

  it.effect("gives a custom model with a saved agent picker the agents Kiro lists now", () =>
    Effect.gen(function* () {
      const { snapshot } = yield* check(
        {
          "--version": { stdout: "kiro-cli 2.27.0\n", code: 0 },
          "whoami --format json": { stdout: '{"accountType":"SocialGitHub"}\n', code: 0 },
          "chat --list-models --format json": { stdout: KIRO_MODEL_LIST, code: 0 },
        },
        {
          template: {
            configOptions: [
              {
                type: "select",
                id: "mode",
                name: "Mode",
                currentValue: "vibe",
                options: [
                  { value: "vibe", name: "Default" },
                  { value: "reviewer", name: "reviewer" },
                ],
              },
            ],
          },
          settings: {
            ...settings,
            customModels: [
              {
                slug: "copied-model",
                capabilities: {
                  optionDescriptors: [
                    {
                      id: "mode",
                      label: "Agent",
                      type: "select",
                      options: [{ id: "vibe", label: "Default", isDefault: true }],
                    },
                  ],
                },
              },
            ],
          },
        },
      );
      const copied = snapshot.models.find((model) => model.slug === "copied-model");
      assert.isDefined(copied?.capabilities?.optionDescriptors);
      // A draft on `reviewer` picking this model keeps `reviewer`.
      assert.deepEqual(
        normalizeSelectionOptions(
          {
            instanceId: ProviderInstanceId.make("kiro"),
            model: "copied-model",
            options: [{ id: "mode", value: "reviewer" }],
          },
          "kiro",
          copied?.capabilities,
        ).options,
        [{ id: "mode", value: "reviewer" }],
      );
    }),
  );

  it.effect("never lists models while signed out, where listing would start a browser login", () =>
    Effect.gen(function* () {
      const { snapshot, invoked } = yield* check({
        "--version": { stdout: "kiro-cli 2.27.0\n", code: 0 },
        "whoami --format json": { stdout: '{"account":null}\n', code: 1 },
        "chat --list-models --format json": { stdout: `${KIRO_MODEL_LIST}\n`, code: 0 },
      });
      assert.notInclude(invoked, "chat --list-models --format json");
      assert.deepEqual(
        snapshot.models.map((model) => model.slug),
        ["default"],
      );
    }),
  );
});
