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
import * as FetchHttpClient from "effect/http/FetchHttpClient";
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
  type AcpRegistryProbeSession,
} from "@t3tools/provider-acp-registry/testing";
import * as AcpRegistrySupport from "@t3tools/provider-acp-registry/server/AcpRegistrySupport";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";

const instanceId = ProviderInstanceId.make("acpRegistry_codex");
const __dirname = NodePath.dirname(NodeURL.fileURLToPath(import.meta.url));
const mockAgentPath = NodePath.join(__dirname, "../../scripts/acp-mock-agent.ts");
const decodeSettings = Schema.decodeSync(AcpRegistrySettings);
const localMockSettings = decodeSettings({
  source: "local",
  commandPath: process.execPath,
  commandArgs: [mockAgentPath],
});
const layerCatalog = AcpRegistrySupport.layerFromHost.pipe(
  Layer.provide(TestProviderHost.layer()),
  Layer.provide(FetchHttpClient.layer),
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);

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
                options: [{ value: codexModel, name: "GPT-6.1 Sol" }],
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

  it("keeps every model a large catalog advertises", () => {
    const options = Array.from({ length: 435 }, (_, index) => ({
      value: `kilo/model-${index}`,
      name: `Model ${index}`,
    }));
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
            currentValue: "kilo/model-0",
            options,
          },
        ],
      },
      modelConfigId: "model",
    } satisfies AcpSessionRuntime.AcpSessionRuntimeStartResult);

    expect(result.models.map((model) => model.id)).toEqual(options.map((option) => option.value));
  });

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

  it.effect("preserves edge whitespace in native session directory paths", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-session-path-" });
      const cwd = NodePath.join(directory, "project ");
      yield* fs.makeDirectory(cwd);
      const input = {
        instanceId,
        settings: localMockSettings,
        cwd,
        environment: {
          ...process.env,
          T3_ACP_SESSION_LIFECYCLE: "1",
          T3_ACP_AUTH_METHOD_ID: "mock-login",
          T3_ACP_LIST_ADDITIONAL_DIRECTORY: "/tmp/extra ",
        },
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
    }).pipe(Effect.provide(layerCatalog)),
  );

  it.live(
    "deletes its health-probe session when deletion is advertised even if deletion fails",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-probe-delete-" });
        const requestLogPath = NodePath.join(directory, "requests.ndjson");

        const result = yield* probeAcpRegistryConfiguration({
          instanceId,
          settings: localMockSettings,
          cwd: process.cwd(),
          environment: {
            ...process.env,
            T3_ACP_V2_MANAGEMENT: "1",
            T3_ACP_REQUEST_LOG_PATH: requestLogPath,
            T3_ACP_FAIL_DELETE_SESSION: "1",
          },
        });
        expect(result.probe.ready).toBe(true);
        expect(result.probe.sessionManagement.canDelete).toBe(true);

        const requests = (yield* fs.readFileString(requestLogPath))
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line));
        expect(requests.filter((request) => request.method === "session/delete")).toEqual([
          expect.objectContaining({ params: { sessionId: "mock-session-1" } }),
        ]);
      }).pipe(Effect.scoped, Effect.provide(layerCatalog)),
  );

  it.live("reopens its health-probe session when the agent cannot delete it", () =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-probe-reopen-" });
      const requestLogPath = NodePath.join(directory, "requests.ndjson");
      let kept: AcpRegistryProbeSession | null | undefined;
      const probe = (environment: NodeJS.ProcessEnv = {}) =>
        probeAcpRegistryConfiguration({
          instanceId,
          settings: localMockSettings,
          cwd: process.cwd(),
          environment: {
            ...process.env,
            T3_ACP_ANTIGRAVITY: "1",
            T3_ACP_REQUEST_LOG_PATH: requestLogPath,
            ...environment,
          },
          probeSession: {
            get: Effect.sync(() => kept),
            set: (session) =>
              Effect.sync(() => {
                kept = session;
              }),
          },
        }).pipe(Effect.scoped);
      let seen = 0;
      const sessionRequests = Effect.gen(function* () {
        const requests = (yield* fs.readFileString(requestLogPath))
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line): { readonly method?: string } => JSON.parse(line))
          .flatMap(({ method }) => (method?.startsWith("session/") ? [method] : []));
        const added = requests.slice(seen);
        seen = requests.length;
        return added;
      });

      const first = yield* probe();
      expect(first.probe.sessionManagement.canDelete).toBe(false);
      expect(first.probe.currentModelId).toBe("gemini-test-low");
      expect(first.slashCommands.map((command) => command.name)).toEqual(["plan", "logout"]);
      expect(yield* sessionRequests).toEqual(["session/new"]);

      // A reopened session keeps its own model and need not advertise its commands again.
      const quiet = yield* probe({ T3_ACP_NEW_SESSION_MODEL_ID: "gemini-test-high" });
      expect(quiet).toEqual(first);
      expect(yield* sessionRequests).toEqual(["session/resume"]);

      const cleared = yield* probe({ T3_ACP_LOADED_COMMANDS: "empty" });
      expect(cleared.slashCommands).toEqual([]);
      expect(cleared.probe).toEqual(first.probe);
      expect(yield* sessionRequests).toEqual(["session/resume"]);

      // Only a new session shows a default the agent has changed, so a kept one expires.
      const changedDefault = { T3_ACP_NEW_SESSION_MODEL_ID: "gemini-test-high" };
      if (kept != null) kept = { ...kept, openedAt: kept.openedAt - 24 * 60 * 60 * 1_000 };
      const refreshed = yield* probe(changedDefault);
      expect(refreshed.probe.currentModelId).toBe("gemini-test-high");
      expect(yield* sessionRequests).toEqual(["session/new"]);

      // The kept session reports another model than it started on (the user continued it
      // elsewhere): the probe asks for a new session and keeps that one instead.
      const continued = yield* probe(changedDefault);
      expect(continued.probe.currentModelId).toBe("gemini-test-high");
      expect(yield* sessionRequests).toEqual(["session/resume", "session/new"]);
      expect(kept).toMatchObject({ modelId: "gemini-test-high", replacement: true });

      yield* probe({ ...changedDefault, T3_ACP_LOADED_MODEL_ID: "gemini-test-high" });
      expect(yield* sessionRequests).toEqual(["session/resume"]);
      expect(kept).toMatchObject({ modelId: "gemini-test-high", replacement: false });

      // A replacement that cannot be reopened either ends reuse: no second process per probe.
      yield* probe(changedDefault);
      expect(yield* sessionRequests).toEqual(["session/resume", "session/new"]);
      expect(kept).toMatchObject({ replacement: true });
      yield* probe(changedDefault);
      expect(yield* sessionRequests).toEqual(["session/resume", "session/new"]);
      expect(kept).toBeNull();
      yield* probe(changedDefault);
      expect(yield* sessionRequests).toEqual(["session/new"]);
    }).pipe(Effect.scoped, Effect.provide(layerCatalog)),
  );

  it.live.each([
    { model: "default", writes: 0 },
    { model: "composer-2", writes: 1 },
  ])("generates text and deletes its session with $model", ({ model, writes }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-title-" });
      const requestLogPath = NodePath.join(directory, "requests.ndjson");
      const textGeneration = yield* makeAcpRegistryTextGeneration({
        instanceId,
        settings: localMockSettings,
        environment: {
          ...process.env,
          T3_ACP_SESSION_LIFECYCLE: "1",
          T3_ACP_V2_MANAGEMENT: "1",
          T3_ACP_REQUEST_LOG_PATH: requestLogPath,
          T3_ACP_PROMPT_RESPONSE_TEXT: '{"title":"Migrate Sessions to Postgres"}',
        },
      });

      const result = yield* textGeneration.generateThreadTitle({
        cwd: process.cwd(),
        message: "Move session storage from Redis to Postgres",
        modelSelection: { instanceId, model },
      });

      expect(result.title).toBe("Migrate Sessions to Postgres");
      const brokenTextGeneration = yield* makeAcpRegistryTextGeneration({
        instanceId,
        settings: decodeSettings({ source: "local", commandPath: "/nonexistent/acp-mock-agent" }),
        environment: process.env,
      });
      const failure = yield* brokenTextGeneration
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
      expect(requests.filter((request) => request.method === "session/set_model")).toHaveLength(0);
      expect(requests.filter((request) => request.method === "session/delete")).toEqual([
        expect.objectContaining({ params: { sessionId: "mock-session-1" } }),
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerCatalog)),
  );

  it.live("times only the agent's answer, not its startup, against a response timeout", () =>
    Effect.gen(function* () {
      const generateBranchName = (env: Record<string, string>) =>
        makeAcpRegistryTextGeneration({
          instanceId,
          settings: localMockSettings,
          environment: {
            ...process.env,
            T3_ACP_SESSION_LIFECYCLE: "1",
            T3_ACP_V2_MANAGEMENT: "1",
            T3_ACP_PROMPT_RESPONSE_TEXT: '{"branch":"add-contributing-guide"}',
            ...env,
          },
        }).pipe(
          Effect.flatMap((textGeneration) =>
            textGeneration.generateBranchName({
              cwd: process.cwd(),
              message: "Add a CONTRIBUTING.md that explains how to run the tests",
              modelSelection: { instanceId, model: "default" },
              responseTimeout: "300 millis",
            }),
          ),
        );

      const slowStartup = yield* generateBranchName({ T3_ACP_INITIALIZE_DELAY_MS: "500" });
      expect(slowStartup.branch).toBe("add-contributing-guide");

      const slowAnswer = yield* generateBranchName({ T3_ACP_HANG_PROMPT_FOREVER: "1" }).pipe(
        Effect.result,
      );
      expect(slowAnswer).toMatchObject({
        _tag: "Failure",
        failure: { detail: "Timed out after 300 millis." },
      });
    }).pipe(Effect.scoped, Effect.provide(layerCatalog)),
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
