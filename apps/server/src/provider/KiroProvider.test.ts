import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import { KiroSettings } from "@t3tools/provider-kiro/settings";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Queue from "effect/Queue";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import { checkKiroProviderStatus, type KiroAgentProbe } from "@t3tools/provider-kiro/testing";
import { ProviderDriverKind, ProviderInstanceId, type ServerProvider } from "@t3tools/contracts";
import { mergeProviderSnapshot } from "./ProviderRegistry.ts";

const encoder = new TextEncoder();
const settings = Schema.decodeSync(KiroSettings)({ enabled: true });

interface CliOutput {
  readonly stdout: string;
  readonly code: number;
}

function processHandle(output: CliOutput) {
  const answered = Effect.void;
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_002),
    exitCode: Effect.as(answered, ChildProcessSpawner.ExitCode(output.code)),
    exitStatus: Effect.as(answered, {
      _tag: "Exited",
      code: ChildProcessSpawner.ExitCode(output.code),
    }),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.unwrap(
      Effect.as(
        answered,
        output.stdout.length === 0 ? Stream.empty : Stream.succeed(encoder.encode(output.stdout)),
      ),
    ),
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
  options: {
    readonly template?: unknown;
    readonly settings?: KiroSettings;
    readonly lastAgents?: Ref.Ref<KiroAgentProbe>;
  } = {},
) =>
  Effect.gen(function* () {
    const cli = kiroCli(outputs, options.template);
    const snapshot = yield* checkKiroProviderStatus(
      options.settings ?? settings,
      {},
      options.lastAgents,
    ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, cli.spawner));
    return { snapshot, invoked: cli.invoked };
  }).pipe(Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)));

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

  it.effect("clears cached agents only when Kiro's template lists none", () =>
    Effect.gen(function* () {
      const capabilitiesFor = (template: unknown) =>
        check(
          {
            "--version": { stdout: "kiro-cli 2.27.0\n", code: 0 },
            "whoami --format json": { stdout: '{"accountType":"SocialGitHub"}\n', code: 0 },
            "chat --list-models --format json": { stdout: `${KIRO_MODEL_LIST}\n`, code: 0 },
          },
          { template },
        ).pipe(
          Effect.map(
            ({ snapshot }) =>
              snapshot.models.find((model) => model.slug === "default")?.capabilities,
          ),
        );
      assert.isNull(yield* capabilitiesFor(undefined));
      assert.isNull(yield* capabilitiesFor({ configOptions: "not a list" }));
      assert.deepEqual(yield* capabilitiesFor({ configOptions: [] }), { optionDescriptors: [] });
    }),
  );

  it.effect("drops the cached agent picker once a refresh finds a single agent", () =>
    Effect.gen(function* () {
      const refresh = (agents: ReadonlyArray<string>) =>
        check(
          {
            "--version": { stdout: "kiro-cli 2.27.0\n", code: 0 },
            "whoami --format json": { stdout: '{"accountType":"SocialGitHub"}\n', code: 0 },
            "chat --list-models --format json": { stdout: `${KIRO_MODEL_LIST}\n`, code: 0 },
          },
          {
            template: {
              configOptions: [
                {
                  type: "select",
                  id: "mode",
                  name: "Mode",
                  currentValue: agents[0],
                  options: agents.map((value) => ({ value, name: value })),
                },
              ],
            },
          },
        ).pipe(
          Effect.map(({ snapshot }) => ({
            ...snapshot,
            instanceId: ProviderInstanceId.make("kiro"),
            driver: ProviderDriverKind.make("kiro"),
          })),
        );
      const cached = yield* refresh(["vibe", "reviewer"]);
      const optionsOfDefault = (provider: ServerProvider) =>
        provider.models.find((model) => model.slug === "default")?.capabilities?.optionDescriptors;
      assert.deepEqual(
        optionsOfDefault(cached)?.map((option) => option.id),
        ["mode"],
      );
      assert.deepEqual(
        optionsOfDefault(mergeProviderSnapshot(cached, yield* refresh(["vibe"]))),
        [],
      );
    }),
  );

  it.effect("keeps the last agents beside a model's effort when the template cannot be read", () =>
    Effect.gen(function* () {
      const lastAgents = yield* Ref.make<KiroAgentProbe>("unprobed");
      const sonnetOptionsFor = (template: unknown) =>
        check(
          {
            "--version": { stdout: "kiro-cli 2.27.0\n", code: 0 },
            "whoami --format json": { stdout: '{"accountType":"SocialGitHub"}\n', code: 0 },
            "chat --list-models --format json": {
              stdout: JSON.stringify({
                models: [{ model_id: "auto" }, { model_id: "claude-sonnet-4.6" }],
                default_model: "auto",
              }),
              code: 0,
            },
          },
          { template, lastAgents },
        ).pipe(
          Effect.map(({ snapshot }) =>
            snapshot.models
              .find((model) => model.slug === "claude-sonnet-4.6")
              ?.capabilities?.optionDescriptors?.map((descriptor) => descriptor.id),
          ),
        );
      const agents = {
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
      };
      assert.deepEqual(yield* sonnetOptionsFor(agents), ["reasoningEffort", "mode"]);
      assert.deepEqual(yield* sonnetOptionsFor({ configOptions: "not a list" }), [
        "reasoningEffort",
        "mode",
      ]);
      assert.deepEqual(yield* sonnetOptionsFor({ configOptions: [] }), ["reasoningEffort"]);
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
