import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Cause from "effect/Cause";
import * as Effect from "effect/Effect";
import * as Deferred from "effect/Deferred";
import * as Fiber from "effect/Fiber";
import * as TestClock from "effect/testing/TestClock";
import * as Queue from "effect/Queue";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { checkPiProviderStatus } from "./status.ts";

const encoder = new TextEncoder();
const decodeRpcRequest = Schema.decodeSync(
  Schema.fromJsonString(Schema.Struct({ id: Schema.String, type: Schema.String })),
);
const encodeJsonLine = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const STARTUP_DIALOG = `${encodeJsonLine({
  type: "extension_ui_request",
  id: "ui-1",
  method: "select",
  title: "Allow project MCP server “github”?",
  options: ["Don't allow", "Allow"],
})}\n`;

function processHandle(input: {
  readonly stdout?: string | undefined;
  readonly stderr?: string;
  readonly exitCode?: number;
  /** Holds stdout and the exit back until it completes, like a CLI slow to answer. */
  readonly answered?: Effect.Effect<void>;
}) {
  const answered = input.answered ?? Effect.void;
  const bytes = (value: string | undefined) =>
    value === undefined || value.length === 0
      ? Stream.empty
      : Stream.succeed(encoder.encode(value));
  return ChildProcessSpawner.makeHandle({
    pid: ChildProcessSpawner.ProcessId(900_000_001),
    exitCode: Effect.as(answered, ChildProcessSpawner.ExitCode(input.exitCode ?? 0)),
    isRunning: Effect.succeed(false),
    kill: () => Effect.void,
    unref: Effect.succeed(Effect.void),
    stdin: Sink.drain,
    stdout: Stream.unwrap(Effect.as(answered, bytes(input.stdout))),
    stderr: bytes(input.stderr),
    all: Stream.empty,
    getInputFd: () => Sink.drain,
    getOutputFd: () => Stream.empty,
  });
}

function piProbeSpawner(version: string) {
  return ChildProcessSpawner.make((command) => {
    const args = ChildProcess.isStandardCommand(command) ? command.args : [];
    return Effect.succeed(
      args.includes("--version")
        ? processHandle({ stdout: `pi ${version}\n` })
        : processHandle({ stderr: "RPC startup failed", exitCode: 1 }),
    );
  });
}

const piRpcProcess = (
  inventory: unknown,
  onModelRequest: Effect.Effect<void> = Effect.void,
  state: unknown = {},
) =>
  Effect.gen(function* () {
    const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    let stdinBuffer = "";
    const stdin = Sink.forEach((chunk: Uint8Array) =>
      Effect.gen(function* () {
        stdinBuffer += new TextDecoder().decode(chunk);
        while (true) {
          const newline = stdinBuffer.indexOf("\n");
          if (newline === -1) return;
          const line = stdinBuffer.slice(0, newline);
          stdinBuffer = stdinBuffer.slice(newline + 1);
          if (line.length === 0) continue;
          const request = decodeRpcRequest(line);
          if (request.type === "get_available_models") {
            yield* onModelRequest;
            if (inventory === null) continue;
          }
          const data =
            request.type === "get_available_models"
              ? inventory
              : request.type === "get_commands"
                ? { commands: [] }
                : request.type === "get_state"
                  ? state
                  : {};
          yield* Queue.offer(
            stdout,
            encoder.encode(
              `${encodeJsonLine({ type: "response", id: request.id, command: request.type, success: true, data })}\n`,
            ),
          );
        }
      }),
    );
    return ChildProcessSpawner.makeHandle({
      ...processHandle({}),
      exitCode: Effect.never,
      isRunning: Effect.succeed(true),
      stdin,
      stdout: Stream.fromQueue(stdout),
    });
  });

/** Makes the extension-free launch exit before answering, like launch args naming an extension provider. */
const exitsWithoutExtensions = Symbol("exitsWithoutExtensions");

// Text generation lists models with --no-extensions, so its inventory can differ.
const piDiscoverySpawner = (
  inventory: unknown,
  extensionFreeInventory: unknown = inventory,
  onExtensionFreeModelRequest: Effect.Effect<void> = Effect.void,
  options: {
    readonly version?: string;
    readonly state?: unknown;
    readonly authCheck?: string | undefined;
    readonly codeySpeed?: string;
    readonly codeyCatalog?: Parameters<typeof processHandle>[0];
    readonly codeyCatalogEnvironment?: NodeJS.ProcessEnv;
    /** Without `--no-approve`, print a project-trust dialog and exit 0 as Pi 1.x does. */
    readonly startupDialog?: boolean;
    /** What `--no-approve` lists once project-local extensions are skipped. */
    readonly declinedProjectInventory?: unknown;
  } = {},
) =>
  Effect.succeed(
    ChildProcessSpawner.make((command) => {
      const args = ChildProcess.isStandardCommand(command) ? command.args : [];
      if (args.includes("--version")) {
        return Effect.succeed(processHandle({ stdout: `pi ${options.version ?? "0.84.3"}\n` }));
      }
      if (args[0] === "--pi-version") return Effect.succeed(processHandle({ stdout: "1.7.0\n" }));
      if (args[0] === "--custom-provider-catalog") {
        assert.deepEqual(args.slice(1), [
          "--mode",
          "rpc",
          "--no-session",
          "--no-extensions",
          "--no-tools",
          "--no-mcp",
          "--no-approve",
          "--offline",
        ]);
        if (
          options.codeyCatalogEnvironment !== undefined &&
          ChildProcess.isStandardCommand(command)
        ) {
          assert.include(command.options.env ?? {}, options.codeyCatalogEnvironment);
          assert.equal(command.options.extendEnv, false);
        }
        return Effect.succeed(processHandle(options.codeyCatalog ?? { exitCode: 2 }));
      }
      if (args[0] === "--codex-speed-capabilities") {
        return Effect.succeed(
          processHandle({
            stdout: options.codeySpeed,
            exitCode: options.codeySpeed === undefined ? 1 : 0,
          }),
        );
      }
      if (args[0] === "auth") {
        const expected = ["auth", "check", "--provider", "openai", "--json", "--no-refresh"];
        return options.authCheck === undefined || args.join(" ") !== expected.join(" ")
          ? Effect.die(`Unexpected pi ${args.join(" ")}`)
          : Effect.succeed(processHandle({ stdout: options.authCheck, exitCode: 1 }));
      }
      if (
        options.startupDialog === true &&
        !args.includes("--no-extensions") &&
        !args.includes("--no-approve")
      ) {
        return Effect.succeed(processHandle({ stdout: STARTUP_DIALOG }));
      }
      if (args.includes("--no-extensions") && extensionFreeInventory === exitsWithoutExtensions) {
        return Effect.succeed(
          processHandle({ stderr: 'Error: Unknown provider "demo".', exitCode: 1 }),
        );
      }
      return piRpcProcess(
        args.includes("--no-extensions")
          ? extensionFreeInventory
          : args.includes("--no-approve") && options.declinedProjectInventory !== undefined
            ? options.declinedProjectInventory
            : inventory,
        args.includes("--no-extensions") ? onExtensionFreeModelRequest : Effect.void,
        options.state,
      );
    }),
  );

const settings = {
  enabled: true,
  binaryPath: "pi",
  launchArgs: "",
  customModels: [],
} as const;

const customCatalogModel = {
  provider: "litellm",
  providerLabel: "LiteLLM",
  api: "openai-responses",
  id: "openai/fixture",
  name: "LiteLLM/openai/fixture",
  reasoning: true,
  thinkingLevelMap: { minimal: null, xhigh: "xhigh" },
  contextWindow: 123_456,
  maxTokens: 8192,
};
const customCatalog = (models: ReadonlyArray<unknown>) => JSON.stringify({ version: 1, models });

describe("Codey custom provider discovery", () => {
  it.effect("merges the passive catalog with the RPC inventory", () =>
    Effect.gen(function* () {
      const spawner = yield* piDiscoverySpawner(
        {
          models: [
            { provider: "openai", id: "stock" },
            { provider: "litellm", id: "rpc" },
          ],
        },
        undefined,
        Effect.void,
        {
          codeyCatalog: {
            stdout: customCatalog([customCatalogModel, { ...customCatalogModel, id: "rpc" }]),
          },
        },
      );
      const status = yield* checkPiProviderStatus(
        { ...settings, binaryPath: "codey", launchArgs: "--extension user-extension.ts" },
        {},
        undefined,
        undefined,
        "codey",
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      assert.deepEqual(
        status.models.map(({ slug }) => slug),
        ["default", "openai/stock", "litellm/rpc", "litellm/openai/fixture"],
      );
      const model = status.models.at(-1);
      assert.include(model, {
        name: customCatalogModel.name,
        subProvider: "litellm",
        subProviderLabel: "LiteLLM",
        contextWindow: 123_456,
        maxTokens: 8192,
        supportsTextGeneration: false,
      });
      const thinking = model?.capabilities?.optionDescriptors?.find(({ id }) => id === "thinking");
      assert.deepEqual(thinking?.type === "select" && thinking.options.map(({ id }) => id), [
        "off",
        "low",
        "medium",
        "high",
        "xhigh",
      ]);
      assert.include(
        status.models.find(({ slug }) => slug === "litellm/rpc"),
        {
          subProviderLabel: "LiteLLM",
          maxTokens: 8192,
        },
      );
    }),
  );

  it.effect.each([
    { name: "legacy CLI", output: { exitCode: 2 } },
    { name: "alternate profile", output: { stdout: customCatalog([]) } },
    { name: "malformed JSON", output: { stdout: "not JSON" } },
    {
      name: "invalid limits",
      output: { stdout: customCatalog([{ ...customCatalogModel, maxTokens: -1 }]) },
    },
    {
      name: "unexpected fields",
      output: { stdout: customCatalog([{ ...customCatalogModel, key: "fixture" }]) },
    },
    {
      name: "oversized output",
      output: { stdout: customCatalog([customCatalogModel]).padEnd(1024 * 1024, " ") },
    },
  ])("keeps the ordinary models for $name", ({ output }) =>
    Effect.gen(function* () {
      const environment = { CODEY_CODING_AGENT_DIR: "/fixture/alternate" };
      const spawner = yield* piDiscoverySpawner(
        { models: [{ provider: "fixture", id: "ordinary" }] },
        undefined,
        Effect.void,
        { codeyCatalog: output, codeyCatalogEnvironment: environment },
      );
      const status = yield* checkPiProviderStatus(
        { ...settings, binaryPath: "codey" },
        environment,
        undefined,
        undefined,
        "codey",
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      assert.deepEqual(
        status.models.map(({ slug }) => slug),
        ["default", "fixture/ordinary"],
      );
    }),
  );

  it.effect("keeps the RPC inventory if the passive catalog times out", () =>
    Effect.gen(function* () {
      const started = yield* Deferred.make<void>();
      const spawner = yield* piDiscoverySpawner(
        { models: [{ provider: "openai", id: "stock" }] },
        undefined,
        Effect.void,
        {
          codeyCatalog: {
            answered: Deferred.succeed(started, undefined).pipe(Effect.andThen(Effect.never)),
          },
        },
      );
      const status = yield* checkPiProviderStatus(
        { ...settings, binaryPath: "codey" },
        {},
        undefined,
        undefined,
        "codey",
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkScoped,
      );
      yield* Deferred.await(started);
      yield* TestClock.adjust("5 seconds");
      assert.deepEqual(
        (yield* Fiber.join(status)).models.map(({ slug }) => slug),
        ["default", "openai/stock"],
      );
    }),
  );
});

const BROKEN_ADVISORY = {
  status: "broken",
  message: null,
  recommendedVersion: null,
  recommendedRange: ">=1.0.0",
} as const;

describe("PiProvider", () => {
  it.effect("reports a version the policy rates broken as an error", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkPiProviderStatus(settings, undefined, undefined, () =>
        Effect.succeed(BROKEN_ADVISORY),
      ).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, piProbeSpawner("0.84.2")),
      );
      assert.equal(snapshot.status, "error");
      assert.equal(snapshot.version, "0.84.2");
      assert.include(snapshot.message ?? "", "Pi 0.84.2 does not work");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("stops Codey discovery when its underlying Pi runtime is incompatible", () =>
    Effect.gen(function* () {
      const spawner = ChildProcessSpawner.make((command) => {
        if (!ChildProcess.isStandardCommand(command)) return Effect.die("Unexpected pipeline");
        if (command.args.includes("--version")) {
          return Effect.succeed(processHandle({ stdout: "1.0.0\n" }));
        }
        if (command.args.includes("--pi-version")) {
          return Effect.succeed(processHandle({ stdout: "0.84.2\n" }));
        }
        return Effect.die("Incompatible Codey runtime must not start RPC");
      });
      const snapshot = yield* checkPiProviderStatus(
        { ...settings, binaryPath: "codey" },
        {},
        undefined,
        (driver, version) =>
          Effect.succeed(driver === "pi" && version === "0.84.2" ? BROKEN_ADVISORY : undefined),
        "codey",
      ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      assert.equal(snapshot.status, "error");
      assert.equal(snapshot.version, "1.0.0");
      assert.include(snapshot.message ?? "", "Codey's Pi runtime 0.84.2 does not work");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("keeps compatible Pi selectable when optional discovery fails", () =>
    Effect.gen(function* () {
      const snapshot = yield* checkPiProviderStatus(settings).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, piProbeSpawner("0.84.3")),
      );
      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.auth.status, "unknown");
      assert.deepEqual(
        snapshot.models.map((model) => model.slug),
        ["default"],
      );
      assert.include(snapshot.message ?? "", "could not refresh its models and commands");
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      label: "answers after 6 s",
      versionDelay: "6 seconds",
      status: "ready",
      version: "0.84.3",
      message: "could not refresh its models and commands",
      probesAfterVersion: true,
    },
    {
      label: "never answers",
      versionDelay: "Infinity",
      status: "error",
      version: null,
      message: "Pi CLI is installed but timed out while running `pi --version`.",
      probesAfterVersion: false,
    },
  ] as const)("gives `pi --version` 10 s when it $label", (row) =>
    Effect.gen(function* () {
      const spawned: Array<string> = [];
      const spawner = ChildProcessSpawner.make((command) => {
        const args = ChildProcess.isStandardCommand(command) ? command.args : [];
        spawned.push(args.join(" "));
        return Effect.succeed(
          args.includes("--version")
            ? processHandle({ stdout: "pi 0.84.3\n", answered: Effect.sleep(row.versionDelay) })
            : processHandle({ stderr: "RPC startup failed", exitCode: 1 }),
        );
      });
      const fiber = yield* checkPiProviderStatus(settings).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild,
      );
      yield* TestClock.adjust("10 seconds");
      const snapshot = yield* Fiber.join(fiber);
      assert.equal(snapshot.status, row.status);
      assert.equal(snapshot.version, row.version);
      assert.include(snapshot.message ?? "", row.message);
      assert.equal(spawned.length > 1, row.probesAfterVersion);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("reports a known unauthenticated inventory when Pi returns no usable models", () =>
    Effect.gen(function* () {
      const spawner = yield* piDiscoverySpawner({ models: [] });
      const snapshot = yield* checkPiProviderStatus(settings).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.equal(snapshot.status, "warning");
      assert.equal(snapshot.auth.status, "unauthenticated");
      assert.deepEqual(
        snapshot.models.map((model) => model.slug),
        ["default"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    {
      label: "a pinned model without credentials",
      version: "1.4.0",
      activeModel: { provider: "openai", id: "gpt-5" },
      authCheck: '{"status":"not_ready","provider":"openai","reason":"credentials_not_configured"}',
      message: "Pi default (openai/gpt-5) has no credentials configured for openai.",
    },
    {
      label: "a pinned model with a runtime --api-key",
      version: "1.4.0",
      launchArgs: "--provider openai --model gpt-5 --api-key fake-key",
      activeModel: { provider: "openai", id: "gpt-5" },
      authCheck: undefined,
      message: "Pi default (openai/gpt-5) uses openai, which has no available models in Pi.",
    },
    {
      label: "a pinned model whose provider auth check cannot find",
      version: "1.4.0",
      activeModel: { provider: "openai", id: "gpt-5" },
      authCheck: '{"status":"not_ready","provider":"openai","reason":"provider_not_found"}',
      message: "Pi default (openai/gpt-5) uses openai, which has no available models in Pi.",
    },
    {
      label: "an uncatalogued model id of a provider with credentials",
      version: "1.4.0",
      activeModel: { provider: "anthropic", id: "claude-next" },
      authCheck: undefined,
      message: undefined,
    },
    {
      label: "an extension model Pi lists as available",
      version: "1.4.0",
      activeModel: { provider: "router", id: "auto" },
      authCheck: undefined,
      message: undefined,
    },
  ])("diagnoses Pi's active model readiness for $label", (row) =>
    Effect.gen(function* () {
      const spawner = yield* piDiscoverySpawner(
        {
          models: [
            { provider: "anthropic", id: "claude-sonnet-4" },
            { provider: "router", id: "auto" },
          ],
        },
        undefined,
        Effect.void,
        { version: row.version, state: { model: row.activeModel }, authCheck: row.authCheck },
      );
      const snapshot = yield* checkPiProviderStatus({
        ...settings,
        launchArgs: row.launchArgs ?? "",
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.auth.status, "authenticated");
      if (row.message === undefined) assert.isUndefined(snapshot.message);
      else assert.include(snapshot.message ?? "", row.message);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("marks models that only load with Pi extensions as unusable for text generation", () =>
    Effect.gen(function* () {
      const spawner = yield* piDiscoverySpawner(
        {
          models: [
            { provider: "anthropic", id: "claude-sonnet-4" },
            { provider: "demo", id: "demo-model" },
          ],
        },
        { models: [{ provider: "anthropic", id: "claude-sonnet-4" }] },
      );
      const snapshot = yield* checkPiProviderStatus(settings).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.deepEqual(
        snapshot.models.map((model) => [model.slug, model.supportsTextGeneration]),
        [
          ["default", undefined],
          ["anthropic/claude-sonnet-4", undefined],
          ["demo/demo-model", false],
        ],
      );
      assert.equal(snapshot.supportsTextGeneration, undefined);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { label: "exits before answering", extensionFreeInventory: exitsWithoutExtensions },
    { label: "lists no models", extensionFreeInventory: { models: [] } },
  ])("makes Pi unusable for text generation when Pi without extensions $label", (row) =>
    Effect.gen(function* () {
      const spawner = yield* piDiscoverySpawner(
        { models: [{ provider: "demo", id: "extension-model" }] },
        row.extensionFreeInventory,
      );
      const snapshot = yield* checkPiProviderStatus({
        ...settings,
        launchArgs: "--provider demo --model extension-model",
        customModels: ["local/custom-alias"],
      }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.auth.status, "authenticated");
      // Pi default and custom models still run in chat, so the picker keeps them.
      assert.deepEqual(
        snapshot.models.map((model) => model.slug),
        ["default", "demo/extension-model", "local/custom-alias"],
      );
      assert.equal(snapshot.supportsTextGeneration, false);
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("preserves normal discovery when the extension-free model listing times out", () =>
    Effect.gen(function* () {
      const modelRequested = yield* Deferred.make<void>();
      const spawner = yield* piDiscoverySpawner(
        { models: [{ provider: "demo", id: "demo-model" }] },
        null,
        Deferred.succeed(modelRequested, undefined).pipe(Effect.asVoid),
      );
      const fiber = yield* checkPiProviderStatus(settings).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
        Effect.forkChild,
      );
      yield* Deferred.await(modelRequested);
      yield* TestClock.adjust("5 seconds");
      const snapshot = yield* Fiber.join(fiber);
      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.auth.status, "authenticated");
      assert.deepEqual(
        snapshot.models.map((model) => [model.slug, model.supportsTextGeneration]),
        [
          ["default", undefined],
          ["demo/demo-model", undefined],
        ],
      );
      assert.equal(snapshot.supportsTextGeneration, undefined);
      assert.include(
        snapshot.slashCommands.map((command) => command.name),
        "compact",
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect("advertises a model's service tiers beside its thinking levels", () =>
    Effect.gen(function* () {
      const spawner = yield* piDiscoverySpawner({
        models: [
          {
            provider: "columbia-codex",
            id: "gpt-6.1-sol",
            reasoning: true,
            serviceTiers: [
              { id: "priority", name: "Fast", description: "2x speed, increased usage" },
              { id: "ultrafast", name: "Ultrafast" },
            ],
          },
          { provider: "anthropic", id: "claude-sonnet-4", reasoning: true },
        ],
      });
      const snapshot = yield* checkPiProviderStatus(settings).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      const descriptors = (slug: string) =>
        snapshot.models.find((model) => model.slug === slug)?.capabilities?.optionDescriptors ?? [];
      assert.deepEqual(
        descriptors("columbia-codex/gpt-6.1-sol").map((descriptor) => descriptor.id),
        ["thinking", "serviceTier"],
      );
      assert.deepEqual(descriptors("columbia-codex/gpt-6.1-sol")[1], {
        id: "serviceTier",
        label: "Service Tier",
        type: "select",
        options: [
          { id: "default", label: "Standard", isDefault: true },
          { id: "priority", label: "Fast", description: "2x speed, increased usage" },
          { id: "ultrafast", label: "Ultrafast" },
        ],
        currentValue: "default",
      });
      assert.deepEqual(
        descriptors("anthropic/claude-sonnet-4").map((descriptor) => descriptor.id),
        ["thinking"],
      );
    }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { launchArgs: "", enabled: true },
    { launchArgs: "--api-key synthetic-key", enabled: false },
  ])(
    "only offers ChatGPT speed for stock Codey OAuth routes ($launchArgs)",
    ({ launchArgs, enabled }) =>
      Effect.gen(function* () {
        const model = {
          id: "gpt-6.2-sol",
          api: "openai-codex-responses",
          baseUrl: "https://chatgpt.com/backend-api",
          reasoning: true,
          serviceTiers: [{ id: "priority" }],
        };
        const spawner = yield* piDiscoverySpawner(
          {
            models: [
              { ...model, provider: "openai-codex" },
              {
                ...model,
                provider: "openai-codex",
                id: "unknown-id",
                baseUrl: "https://example.test/v1",
              },
              { ...model, provider: "openai", api: "openai-responses", serviceTiers: [] },
            ],
          },
          undefined,
          Effect.void,
          {
            version: "0.1.0",
            codeySpeed: JSON.stringify({
              version: 1,
              auth: "chatgpt-oauth",
              eligibility: "unverified",
              models: { "gpt-6.2-sol": ["priority", "ultrafast"], "unknown-id": ["priority"] },
            }),
          },
        );
        const snapshot = yield* checkPiProviderStatus(
          { ...settings, binaryPath: "codey", launchArgs },
          {},
          undefined,
          undefined,
          "codey",
        ).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
        const options = (slug: string) =>
          snapshot.models.find((entry) => entry.slug === slug)?.capabilities?.optionDescriptors;
        const offered = options("openai-codex/gpt-6.2-sol")?.find(
          (entry) => entry.id === "serviceTier",
        );
        if (enabled) {
          assert.deepEqual(
            offered?.type === "select" && offered.options.map((entry) => entry.label),
            ["Standard", "Fast", "Ultrafast"],
          );
          assert.include(
            offered?.type === "select" ? offered.options[1]?.description : "",
            "eligibility is unverified",
          );
        } else assert.isUndefined(offered);
        assert.deepEqual(
          options("openai/gpt-6.2-sol")?.map((entry) => entry.id),
          ["thinking"],
        );
        assert.deepEqual(
          options("openai-codex/unknown-id")?.map((entry) => entry.id),
          ["thinking"],
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  it.effect.each([
    { launchArgs: "", startupDialog: true, models: ["default", "anthropic/claude-opus"] },
    { launchArgs: "--approve", startupDialog: true, models: ["default"] },
    {
      launchArgs: "",
      startupDialog: false,
      models: ["default", "anthropic/claude-opus", "project/local-model"],
    },
  ])(
    "keeps project trust unless a startup dialog blocks discovery (dialog: $startupDialog, launch args '$launchArgs')",
    (row) =>
      Effect.gen(function* () {
        const spawner = yield* piDiscoverySpawner(
          {
            models: [
              { provider: "anthropic", id: "claude-opus" },
              { provider: "project", id: "local-model" },
            ],
          },
          undefined,
          undefined,
          {
            startupDialog: row.startupDialog,
            declinedProjectInventory: { models: [{ provider: "anthropic", id: "claude-opus" }] },
          },
        );
        const snapshot = yield* checkPiProviderStatus({
          ...settings,
          launchArgs: row.launchArgs,
        }).pipe(Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner));
        assert.deepEqual(
          snapshot.models.map((model) => model.slug),
          row.models,
        );
      }).pipe(Effect.provide(NodeServices.layer)),
  );

  // regression: #18498 a malformed model inventory must not restore stale Pi models
  it.effect.each([
    ["missing models", {}],
    ["missing model id", { models: [{ provider: "anthropic" }] }],
    [
      "mixed valid and invalid models",
      { models: [{ provider: "anthropic", id: "claude-sonnet-4" }, { provider: "openrouter" }] },
    ],
  ] as const)("reports unknown authentication when Pi discovery returns %s", (_label, inventory) =>
    Effect.gen(function* () {
      const spawner = yield* piDiscoverySpawner(inventory);
      const snapshot = yield* checkPiProviderStatus(settings).pipe(
        Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, spawner),
      );
      assert.equal(snapshot.status, "ready");
      assert.equal(snapshot.auth.status, "unknown");
    }).pipe(Effect.provide(NodeServices.layer)),
  );
});
