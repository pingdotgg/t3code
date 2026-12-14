// oxlint-disable effecttsgo/node-builtin-import -- resolves fixture agent script paths from import.meta.url at module load
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { ProviderInstanceId } from "@t3tools/contracts";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import { describe, expect, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Schema from "effect/Schema";
import * as EffectAcpErrors from "effect-acp/errors";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  acpRegistryProbeFailure,
  acpRegistryProbeResult,
  listAcpRegistrySessions,
  logoutAcpRegistry,
  makeAcpRegistryTextGeneration,
  normalizeAcpRegistryAuthMethods,
  normalizeAcpRegistryCommands,
  probeAcpRegistryConfiguration,
} from "@t3tools/provider-acp-registry/testing";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";

const instanceId = ProviderInstanceId.make("acpRegistry_codex");
const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../../scripts/acp-mock-agent.ts");
const decodeSettings = Schema.decodeSync(AcpRegistrySettings);

describe("ACP Registry probe", () => {
  it("returns advertised auth methods and de-duplicated models", () => {
    const result = acpRegistryProbeResult(instanceId, {
      sessionId: "probe-session",
      initializeResult: {
        protocolVersion: 1,
        agentCapabilities: {
          loadSession: true,
          auth: { logout: {} },
          sessionCapabilities: { list: {}, resume: {} },
        },
        authMethods: [
          { id: "chatgpt", name: "ChatGPT" },
          {
            id: "api-key",
            name: "API key",
            type: "env_var",
            vars: [{ name: "OPENAI_API_KEY", label: "OpenAI API key" }],
          },
          { id: "login", name: "Terminal login", type: "terminal" },
        ],
      },
      sessionSetupResult: {
        sessionId: "probe-session",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: "gpt-5.4",
            options: [
              { value: "gpt-5.4", name: "GPT-5.4" },
              { value: "gpt-5.4", name: "Duplicate" },
            ],
          },
          {
            id: "effort",
            name: "Effort",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [{ value: "high", name: "High" }],
          },
          {
            id: "mode",
            name: "Mode",
            category: "mode",
            type: "select",
            currentValue: "ask",
            options: [{ value: "ask", name: "Ask" }],
          },
        ],
      },
      modelConfigId: "model",
    } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);

    expect(result).toEqual({
      instanceId,
      ready: true,
      icon: null,
      authMethods: [
        { id: "chatgpt", name: "ChatGPT", description: null, type: "agent" },
        {
          id: "api-key",
          name: "API key",
          description: null,
          type: "env_var",
          envVarNames: ["OPENAI_API_KEY"],
        },
        { id: "login", name: "Terminal login", description: null, type: "terminal" },
      ],
      models: [{ id: "gpt-5.4", name: "GPT-5.4", description: null }],
      currentModelId: "gpt-5.4",
      configOptions: [
        {
          id: "effort",
          label: "Effort",
          type: "select",
          options: [{ id: "high", label: "High" }],
          currentValue: "high",
          role: "reasoning",
        },
        {
          id: "mode",
          label: "Mode",
          type: "select",
          options: [{ id: "ask", label: "Ask" }],
          currentValue: "ask",
          role: "mode",
        },
      ],
      modelOptionIds: ["effort"],
      sessionManagement: {
        canList: true,
        canLoad: true,
        canResume: true,
        canLogout: true,
        canDelete: false,
        canConfigureProviders: false,
      },
    });
  });

  it("composes runnable terminal auth commands from the resolved spawn recipe", () => {
    const methods = normalizeAcpRegistryAuthMethods(
      [
        {
          id: "login",
          name: "Terminal login",
          type: "terminal",
          args: ["auth", "log in"],
          env: { FORCE_TTY: "1" },
        },
      ],
      { command: "/opt/agents/devin", args: ["--acp"] },
    );

    expect(methods).toEqual([
      {
        id: "login",
        name: "Terminal login",
        description: null,
        type: "terminal",
        command: "FORCE_TTY=1 /opt/agents/devin --acp auth 'log in'",
      },
    ]);
  });

  it("preserves grouped model values and advertises reasoning choices", () => {
    const codexModel = '["codex","gpt-6.1-sol"]';
    const goModel = '["opencode-go","deepseek-v4.1-flash"]';
    const apiModel = "openai-api:gpt-6.1-sol";
    const subscriptionModel = "openai:gpt-6.1-sol";
    const result = acpRegistryProbeResult(instanceId, {
      sessionId: "probe-session",
      initializeResult: { protocolVersion: 1 },
      sessionSetupResult: {
        sessionId: "probe-session",
        configOptions: [
          {
            id: "model",
            name: "Model",
            category: "model",
            type: "select",
            currentValue: goModel,
            options: [
              {
                groupId: "codex",
                name: "Codex",
                options: [
                  { value: codexModel, name: "GPT-6.1 Sol" },
                  { value: apiModel, name: "GPT-6.1 Sol" },
                  { value: subscriptionModel, name: "GPT-6.1 Sol" },
                ],
              },
              {
                groupId: "opencode-go",
                name: "OpenCode Go",
                options: [{ value: goModel, name: "DeepSeek V4.1 Flash" }],
              },
            ],
          },
          {
            id: "reasoning",
            name: "Reasoning",
            category: "thought_level",
            type: "select",
            currentValue: "high",
            options: [
              {
                groupId: "effort",
                name: "Effort",
                options: [
                  { value: "medium", name: "Medium" },
                  { value: "high", name: "High" },
                ],
              },
            ],
          },
        ],
      },
      modelConfigId: "model",
    } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);

    expect(result.models).toEqual([
      { id: codexModel, name: "GPT-6.1 Sol", description: null },
      { id: apiModel, name: "GPT-6.1 Sol", description: null },
      { id: subscriptionModel, name: "GPT-6.1 Sol", description: null },
      { id: goModel, name: "DeepSeek V4.1 Flash", description: null },
    ]);
    expect(result.currentModelId).toBe(goModel);
    expect(result.configOptions).toEqual([
      {
        id: "reasoning",
        label: "Reasoning",
        type: "select",
        currentValue: "high",
        options: [
          { id: "medium", label: "Medium" },
          { id: "high", label: "High" },
        ],
        role: "reasoning",
      },
    ]);
  });

  it.each(
    (["config option", "session model state"] as const).flatMap((source) =>
      [730, 4_097].map((count) => ({ source, count })),
    ),
  )(
    "retains advertised models and the current model from $source with $count models",
    ({ source, count }) => {
      const currentModelId = `model-${count - 1}`;
      const models = Array.from({ length: count }, (_, index) => ({
        modelId: `model-${index}`,
        name: `Model ${index}`,
      }));
      const result = acpRegistryProbeResult(instanceId, {
        sessionId: "probe-session",
        initializeResult: { protocolVersion: 1 },
        sessionSetupResult: {
          sessionId: "probe-session",
          ...(source === "config option"
            ? {
                configOptions: [
                  {
                    id: "model",
                    name: "Model",
                    category: "model",
                    type: "select",
                    currentValue: currentModelId,
                    options: models.map(({ modelId, name }) => ({ value: modelId, name })),
                  },
                ],
              }
            : { models: { currentModelId, availableModels: models } }),
        },
        modelConfigId: source === "config option" ? "model" : undefined,
      } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);

      expect(result.models).toHaveLength(Math.min(count, 4_096));
      expect(result.models[0]?.id).toBe("model-0");
      expect(result.models.at(-1)?.id).toBe(currentModelId);
      expect(result.currentModelId).toBe(currentModelId);
    },
  );

  it("routes dollar-prefixed and Devin skill-category ACP commands to the provider skill menu", () => {
    expect(
      normalizeAcpRegistryCommands([
        { name: "$workspace-skill", description: "Run the workspace skill" },
        { name: "$WORKSPACE-SKILL", description: "duplicate" },
        { name: "$", description: "empty" },
        { name: "review", description: "Review changes" },
        {
          name: "full-send",
          description: "Ship it",
          _meta: { "cognition.ai/icon": "zap", "cognition.ai/category": "Skills" },
        },
        {
          name: "plan",
          description: "Plan first",
          input: { type: "text", hint: "[prompt]" },
          _meta: { "cognition.ai/icon": "file-text", "cognition.ai/category": "Session" },
        },
      ]),
    ).toEqual({
      slashCommands: [
        { name: "review", description: "Review changes" },
        { name: "plan", description: "Plan first", input: { hint: "[prompt]" } },
      ],
      skills: [
        {
          name: "workspace-skill",
          description: "Run the workspace skill",
          path: "acp://skill/workspace-skill",
          scope: "agent",
          enabled: true,
        },
        {
          name: "full-send",
          description: "Ship it",
          path: "acp://skill/full-send",
          scope: "agent",
          enabled: true,
        },
      ],
    });
  });

  const pathCase = it.effect.each(["project", "project "]);
  pathCase("preserves edge whitespace in native session directory paths (%j)", (name) => {
    const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
      search: () => Effect.die("unused search"),
      prepare: () => Effect.die("unused prepare"),
      refreshIndex: () => Effect.succeed(false),
      invalidateIndex: () => Effect.void,
      inspect: () => Effect.die("unused inspect"),
      uninstallManagedBinary: () => Effect.die("unused uninstall"),
      resolve: () =>
        Effect.succeed({
          agent: {
            id: "mock-agent",
            name: "Mock Agent",
            version: "1.0.0",
            description: "ACP session management test agent",
            distribution: { npx: { package: "mock-agent@1.0.0" } },
          },
          distribution: "npx" as const,
          spawn: {
            command: "node",
            args: [mockAgentPath],
            env: {
              ...process.env,
              T3_ACP_SESSION_LIFECYCLE: "1",
              T3_ACP_AUTH_METHOD_ID: "mock-login",
              T3_ACP_LIST_ADDITIONAL_DIRECTORY: "/tmp/extra ",
            },
          },
        }),
    });
    return Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-session-path-" });
      const cwd = NodePath.join(directory, name);
      yield* fs.makeDirectory(cwd);
      const input = {
        instanceId,
        settings: decodeSettings({ agentId: "mock-agent" }),
        cwd,
        environment: process.env,
      };
      const listed = yield* listAcpRegistrySessions(input);
      expect(listed).toMatchObject({
        canLoad: true,
        canResume: true,
        nextCursor: null,
        sessions: [
          {
            sessionId: "mock-session-1",
            cwd,
            additionalDirectories: ["/tmp/extra "],
            importedThreadId: null,
          },
        ],
      });
      yield* logoutAcpRegistry(input);
    }).pipe(
      Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
      Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
    );
  });

  it.live.each(["fails"] as const)(
    "deletes its health-probe session when deletion is advertised and %s",
    (deleteOutcome) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-probe-delete-" });
        const requestLogPath = NodePath.join(directory, "requests.ndjson");
        const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
          search: () => Effect.die("unused search"),
          prepare: () => Effect.die("unused prepare"),
          refreshIndex: () => Effect.succeed(false),
          invalidateIndex: () => Effect.void,
          inspect: () => Effect.die("unused inspect"),
          uninstallManagedBinary: () => Effect.die("unused uninstall"),
          resolve: () =>
            Effect.succeed({
              agent: {
                id: "mock-agent",
                name: "Mock Agent",
                version: "1.0.0",
                description: "ACP probe cleanup test agent",
                distribution: { npx: { package: "mock-agent@1.0.0" } },
              },
              distribution: "npx" as const,
              spawn: {
                command: "node",
                args: [mockAgentPath],
                env: {
                  ...process.env,
                  T3_ACP_V2_MANAGEMENT: "1",
                  T3_ACP_REQUEST_LOG_PATH: requestLogPath,
                  ...(deleteOutcome === "fails" ? { T3_ACP_FAIL_DELETE_SESSION: "1" } : {}),
                },
              },
            }),
        });

        const result = yield* probeAcpRegistryConfiguration({
          instanceId,
          settings: decodeSettings({ agentId: "mock-agent" }),
          cwd: process.cwd(),
          environment: process.env,
        }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));
        expect(result.probe.ready).toBe(true);
        expect(result.probe.sessionManagement.canDelete).toBe(true);

        const requests = (yield* fs.readFileString(requestLogPath))
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line));
        expect(requests.filter((request) => request.method === "session/delete")).toEqual([
          expect.objectContaining({ params: { sessionId: "mock-session-1" } }),
        ]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live.each([
    { model: "default", omitModelOptions: false, customModels: [], writes: 0 },
    { model: "composer-2", omitModelOptions: false, customModels: [], writes: 1 },
  ])(
    "generates text and deletes its session with $model and omitted options $omitModelOptions",
    ({ model, omitModelOptions, customModels, writes }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-title-" });
        const requestLogPath = NodePath.join(directory, "requests.ndjson");
        let failResolution = false;
        const catalog = AcpRegistrySupport.AcpRegistryCatalog.of({
          search: () => Effect.die("unused search"),
          prepare: () => Effect.die("unused prepare"),
          refreshIndex: () => Effect.succeed(false),
          invalidateIndex: () => Effect.void,
          inspect: () => Effect.die("unused inspect"),
          uninstallManagedBinary: () => Effect.die("unused uninstall"),
          resolve: () =>
            failResolution
              ? Effect.fail(
                  new AcpRegistrySupport.AcpRegistryError({
                    reason: "runner_unavailable",
                    detail: "private provider failure",
                  }),
                )
              : Effect.succeed({
                  distribution: "local" as const,
                  spawn: {
                    command: "node",
                    args: [mockAgentPath],
                    env: {
                      ...process.env,
                      T3_ACP_SESSION_LIFECYCLE: "1",
                      T3_ACP_V2_MANAGEMENT: "1",
                      T3_ACP_REQUEST_LOG_PATH: requestLogPath,
                      T3_ACP_PROMPT_RESPONSE_TEXT: '{"title":"Migrate Sessions to Postgres"}',
                      T3_ACP_OMIT_MODEL_OPTIONS: omitModelOptions ? "1" : "0",
                    },
                  },
                }),
        });
        const textGeneration = yield* makeAcpRegistryTextGeneration({
          instanceId,
          settings: decodeSettings({ agentId: "mock-agent", customModels }),
          environment: process.env,
        }).pipe(Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog));

        const result = yield* textGeneration.generateThreadTitle({
          cwd: process.cwd(),
          message: "Move session storage from Redis to Postgres",
          modelSelection: { instanceId, model },
        });

        expect(result.title).toBe("Migrate Sessions to Postgres");
        failResolution = true;
        const failure = yield* textGeneration
          .generateThreadTitle({
            cwd: process.cwd(),
            message: "Generate a title",
            modelSelection: { instanceId, model: "default" },
          })
          .pipe(Effect.result);
        expect(failure).toMatchObject({
          _tag: "Failure",
          failure: { detail: "The ACP text generation request failed." },
        });
        const requests = (yield* fs.readFileString(requestLogPath))
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line));
        expect(
          requests.filter((request) => request.method === "session/set_config_option"),
        ).toHaveLength(writes);
        expect(requests.filter((request) => request.method === "session/set_model")).toHaveLength(
          0,
        );
        expect(requests.filter((request) => request.method === "session/delete")).toEqual([
          expect.objectContaining({ params: { sessionId: "mock-session-1" } }),
        ]);
      }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it.live("times only the agent's answer, not its startup, against a response timeout", () =>
    Effect.gen(function* () {
      const catalogFor = (env: Record<string, string>) =>
        AcpRegistrySupport.AcpRegistryCatalog.of({
          search: () => Effect.die("unused search"),
          prepare: () => Effect.die("unused prepare"),
          refreshIndex: () => Effect.succeed(false),
          invalidateIndex: () => Effect.void,
          inspect: () => Effect.die("unused inspect"),
          uninstallManagedBinary: () => Effect.die("unused uninstall"),
          resolve: () =>
            Effect.succeed({
              distribution: "local" as const,
              spawn: {
                command: "node",
                args: [mockAgentPath],
                env: {
                  ...process.env,
                  T3_ACP_SESSION_LIFECYCLE: "1",
                  T3_ACP_V2_MANAGEMENT: "1",
                  T3_ACP_PROMPT_RESPONSE_TEXT: '{"branch":"add-contributing-guide"}',
                  ...env,
                },
              },
            }),
        });
      const generateBranchName = (env: Record<string, string>) =>
        makeAcpRegistryTextGeneration({
          instanceId,
          settings: decodeSettings({ agentId: "mock-agent" }),
          environment: process.env,
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalogFor(env)),
          Effect.flatMap((textGeneration) =>
            textGeneration.generateBranchName({
              cwd: process.cwd(),
              message: "Add a CONTRIBUTING.md that explains how to run the tests",
              modelSelection: { instanceId, model: "default" },
              responseTimeout: "1 second",
            }),
          ),
        );

      const slowStartup = yield* generateBranchName({ T3_ACP_INITIALIZE_DELAY_MS: "1500" });
      expect(slowStartup.branch).toBe("add-contributing-guide");

      const slowAnswer = yield* generateBranchName({ T3_ACP_HANG_PROMPT_FOREVER: "1" }).pipe(
        Effect.result,
      );
      expect(slowAnswer).toMatchObject({
        _tag: "Failure",
        failure: { detail: "Timed out after 1 second." },
      });
    }).pipe(Effect.scoped, Effect.provide(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer))),
  );

  it("distinguishes authentication failures from generic probe failures", () => {
    const advertised = normalizeAcpRegistryAuthMethods([
      { id: "grok-login", name: "Log in with Grok" },
    ]);
    const cause = new EffectAcpErrors.AcpRequestError({
      code: -32000,
      errorMessage: "login required",
    });
    const authFailure = acpRegistryProbeFailure(cause, advertised);
    expect(authFailure.reason).toBe("authentication_failed");
    expect(authFailure.message).toBe("The ACP agent could not complete authentication.");
    expect(authFailure.cause).toBe(cause);
    expect(authFailure.authMethods).toEqual([
      {
        id: "grok-login",
        name: "Log in with Grok",
        description: null,
        type: "agent",
      },
    ]);
    expect(
      acpRegistryProbeFailure(
        new EffectAcpErrors.AcpTransportError({
          detail: "Authentication required",
          cause: "credentials missing",
        }),
      ).reason,
    ).toBe("authentication_failed");
    const genericCause = new EffectAcpErrors.AcpTransportError({
      detail: "connection closed",
      cause: "closed",
    });
    const genericFailure = acpRegistryProbeFailure(genericCause);
    expect(genericFailure.reason).toBe("probe_failed");
    expect(genericFailure.message).toBe("The ACP agent could not create a test session.");
    expect(genericFailure.cause).toBe(genericCause);
    expect(
      acpRegistryProbeFailure(
        new EffectAcpErrors.AcpTransportError({
          detail: "Failed while logging request",
          cause: "logging failed",
        }),
      ).reason,
    ).toBe("probe_failed");
  });
});
