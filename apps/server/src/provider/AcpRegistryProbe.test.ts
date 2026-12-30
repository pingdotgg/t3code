// oxlint-disable effecttsgo/node-builtin-import -- resolves fixture agent script paths from import.meta.url at module load
import * as NodePath from "node:path";
import * as NodeURL from "node:url";

import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import * as Layer from "effect/Layer";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import { AcpRegistrySettings } from "@t3tools/provider-acp-registry/settings";
import { describe, expect, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as FetchHttpClient from "effect/http/FetchHttpClient";
import * as HttpClient from "effect/http/HttpClient";
import * as HttpClientResponse from "effect/http/HttpClientResponse";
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
import * as HostProcess from "@t3tools/shared/HostProcess";
import type { PtyExitEvent } from "@t3tools/shared/PtyAdapter";
import { RequireExactModel } from "@t3tools/provider-core/server/textGenerationOperations";
import { writeFakeCli } from "@t3tools/provider-testing/fakeCli";
import * as TestProviderHost from "@t3tools/provider-testing/TestProviderHost";

import * as ProcessRunner from "../processRunner.ts";
import * as TerminalManager from "../terminal/Manager.ts";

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
const layerNpmAgentHost = Layer.merge(TestProviderHost.layer(), ProcessRunner.layer).pipe(
  Layer.provideMerge(NodeServices.layer),
  Layer.provideMerge(NodeCrypto.layer),
);
const npmAgentRegistry = {
  version: "1.0.0",
  agents: [
    {
      id: "example-agent",
      name: "Example Agent",
      version: "1.2.3",
      description: "ACP Registry test agent",
      distribution: { npx: { package: "@example/acp@1.2.3" } },
    },
  ],
};
// Like npm, exits 0 without the optional native package; only `--include=optional` adds it here.
// FAKE_NPM_FIRST_REPAIR spoils the first such install: "no-native" skips the package again and
// "no-command" does not create the command at all.
const fakeNpm = `#!/bin/sh
prefix="$npm_config_prefix"
case "$1" in
  root) echo "$prefix/lib/node_modules" ;;
  prefix) echo "$prefix" ;;
  install)
    echo "$*" >> "$FAKE_NPM_LOG"
    case "$*" in *--include=optional*) native=1 ;; esac
    if [ -n "$native" ] && [ -n "$FAKE_NPM_FIRST_REPAIR" ] && [ ! -f "$FAKE_NPM_LOG.repaired" ]; then
      touch "$FAKE_NPM_LOG.repaired"
      [ "$FAKE_NPM_FIRST_REPAIR" = no-command ] && exit 0
      native=
    fi
    root="$prefix/lib/node_modules/@example/acp"
    mkdir -p "$root" "$prefix/bin"
    echo '{"name":"@example/acp","version":"1.2.3","bin":{"example-agent":"cli.js"}}' > "$root/package.json"
    if [ -n "$native" ]; then touch "$root/native"; fi
    cat > "$prefix/bin/example-agent" <<EOF
#!/bin/sh
if [ ! -f "\\$(dirname "\\$0")/../lib/node_modules/@example/acp/native" ] || [ -n "\\$FAKE_AGENT_ERROR" ]; then
  echo "\\\${FAKE_AGENT_ERROR:-no platform package found}" >&2
  exit 1
fi
exec "$FAKE_AGENT_NODE" "$FAKE_AGENT_SCRIPT"
EOF
    chmod 755 "$prefix/bin/example-agent" ;;
esac
`;
const npmRepairCases: ReadonlyArray<{
  readonly name: string;
  readonly error?: string;
  readonly inUse?: "session" | "terminal";
  readonly firstRepair?: "no-native" | "no-command";
  /** One entry per consecutive probe. A terminal in use closes after the first. */
  readonly outcomes: ReadonlyArray<string>;
  readonly repairs: number;
}> = [
  {
    name: "repairs an npm agent that cannot start",
    outcomes: ["ready", "ready"],
    repairs: 1,
  },
  {
    name: "retries an npm agent repair that silently added nothing",
    firstRepair: "no-native",
    outcomes: ["probe_failed", "ready"],
    repairs: 2,
  },
  {
    name: "keeps an npm agent's install when its repair creates no command",
    firstRepair: "no-command",
    outcomes: ["probe_failed", "ready"],
    repairs: 2,
  },
  {
    name: "does not reinstall an npm agent under a running session",
    inUse: "session",
    outcomes: ["probe_failed", "probe_failed"],
    repairs: 0,
  },
  {
    name: "repairs an npm agent only after the terminal exposed to it closes",
    inUse: "terminal",
    outcomes: ["probe_failed", "ready"],
    repairs: 1,
  },
  {
    name: "stops repairing an npm agent that never starts",
    error: "unsupported configuration",
    outcomes: ["probe_failed", "probe_failed", "probe_failed", "probe_failed"],
    repairs: 3,
  },
  {
    name: "does not reinstall an npm agent that needs credentials",
    error: "credentials missing",
    outcomes: ["authentication_failed", "authentication_failed"],
    repairs: 0,
  },
];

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

  // The fake npm and its generated launcher both require a POSIX shell.
  describe.skipIf(HostProcess.Platform.defaultValue() === "win32")("managed npm repair", () => {
    it.live.each(npmRepairCases)("$name", ({ error, inUse, firstRepair, outcomes, repairs }) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-npm-repair-" });
        const npmLogPath = NodePath.join(directory, "npm.log");
        yield* fs.writeFileString(NodePath.join(directory, "npm"), fakeNpm);
        yield* fs.chmod(NodePath.join(directory, "npm"), 0o755);
        const toolsDir = NodePath.join(directory, "tools");
        const terminalExited = yield* Deferred.make<void>();
        let terminalPath: string | undefined;
        const terminals = yield* TerminalManager.makeWithOptions({
          logsDir: NodePath.join(directory, "logs"),
          shellResolver: () => "/bin/sh",
          managedBinaryCacheDir: directory,
          managedBinaryToolsDir: toolsDir,
          ptyAdapter: {
            spawn: ({ env }) =>
              Effect.sync(() => {
                terminalPath = env.PATH;
                const exitListeners = new Set<(event: PtyExitEvent) => void>();
                return {
                  pid: 42,
                  write: () => {},
                  resize: () => {},
                  kill: () => {
                    for (const listener of exitListeners) listener({ exitCode: 0, signal: null });
                    Deferred.doneUnsafe(terminalExited, Effect.void);
                  },
                  onData: () => () => {},
                  onExit: (listener) => {
                    exitListeners.add(listener);
                    return () => exitListeners.delete(listener);
                  },
                };
              }),
          },
        });
        const terminal = { cwd: directory, threadId: "thread", terminalId: "terminal" };
        const catalog = yield* AcpRegistrySupport.makeAcpRegistryCatalog({
          cacheDir: directory,
          toolsDir,
        }).pipe(
          Effect.provideService(
            HttpClient.HttpClient,
            HttpClient.make((request) =>
              Effect.succeed(HttpClientResponse.fromWeb(request, Response.json(npmAgentRegistry))),
            ),
          ),
        );
        const settings = decodeSettings({ agentId: "example-agent" });
        const hostEnvironment = yield* HostProcess.Environment;
        const environment = {
          ...hostEnvironment,
          PATH: `${directory}${NodePath.delimiter}${hostEnvironment.PATH}`,
          FAKE_NPM_LOG: npmLogPath,
          FAKE_NPM_FIRST_REPAIR: firstRepair ?? "",
          FAKE_AGENT_NODE: process.execPath,
          FAKE_AGENT_SCRIPT: mockAgentPath,
          FAKE_AGENT_ERROR: error ?? "",
          // This profile publishes commands at once; the probe otherwise waits 5 seconds for them.
          T3_ACP_ANTIGRAVITY: "1",
        };
        if (inUse === "terminal") {
          yield* Effect.scoped(catalog.resolve(settings, directory, environment));
          yield* terminals.open(terminal);
          expect(terminalPath?.split(NodePath.delimiter)).toContain(
            NodePath.join(toolsDir, "example-agent", "1.2.3", "npm", "bin"),
          );
        } else if (inUse === "session") {
          yield* catalog.resolve(settings, directory, environment);
        }
        const probe = probeAcpRegistryConfiguration({
          instanceId,
          settings,
          cwd: directory,
          environment,
        }).pipe(
          Effect.provideService(AcpRegistrySupport.AcpRegistryCatalog, catalog),
          Effect.match({
            onFailure: (failure) => failure.reason,
            onSuccess: () => "ready" as const,
          }),
        );

        const [firstOutcome, ...laterOutcomes] = outcomes;
        expect(yield* probe).toBe(firstOutcome);
        if (inUse === "terminal") {
          yield* terminals.close(terminal);
          yield* Deferred.await(terminalExited);
        }
        expect(yield* Effect.forEach(laterOutcomes, () => probe)).toEqual(laterOutcomes);
        const installs = (yield* fs.readFileString(npmLogPath)).trim().split("\n");
        expect(installs).toHaveLength(1 + repairs);
        expect(installs.filter((args) => args.includes("--include=optional"))).toHaveLength(
          repairs,
        );
      }).pipe(Effect.scoped, Effect.provide(layerNpmAgentHost)),
    );
  });

  it.live.each([
    { model: "default", exact: false, retained: false, writes: 0 },
    { model: "composer-2", exact: false, retained: false, writes: 1 },
    { model: "default", exact: true, retained: false, writes: 1 },
    { model: "composer-2", exact: true, retained: true, writes: 1 },
  ])("selects $model (exact $exact, retained $retained)", ({ model, writes, exact, retained }) =>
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
          T3_ACP_RETAIN_MODEL: retained ? "1" : "0",
          T3_ACP_PROMPT_RESPONSE_TEXT: '{"title":"Migrate Sessions to Postgres"}',
        },
      });

      const result = yield* textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "Move session storage from Redis to Postgres",
          modelSelection: { instanceId, model },
        })
        .pipe(Effect.provideService(RequireExactModel, exact), Effect.result);

      if (retained) expect(result._tag).toBe("Failure");
      else expect(result).toMatchObject({ success: { title: "Migrate Sessions to Postgres" } });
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
      expect(requests.filter((request) => request.method === "session/prompt")).toHaveLength(
        retained ? 0 : 1,
      );
      expect(requests.filter((request) => request.method === "session/set_model")).toHaveLength(0);
      expect(requests.filter((request) => request.method === "session/delete")).toEqual([
        expect.objectContaining({ params: { sessionId: "mock-session-1" } }),
      ]);
    }).pipe(Effect.scoped, Effect.provide(layerCatalog)),
  );

  // ACP v1 agents can report models without a config option; the mock agent speaks v2.
  it.live.each([
    { model: "m1", prompts: 1 },
    { model: "m2", prompts: 0 },
  ])("exact $model sends $prompts prompts to a session started on m1", ({ model, prompts }) =>
    Effect.gen(function* () {
      const fs = yield* FileSystem.FileSystem;
      const directory = yield* fs.makeTempDirectoryScoped({ prefix: "acp-v1-models-" });
      const promptLog = NodePath.join(directory, "prompts.log");
      yield* fs.writeFileString(promptLog, "");
      const agent = writeFakeCli({
        directory,
        name: "acp-v1",
        env: { PROMPT_LOG: promptLog },
        source: `
import { appendFileSync } from "node:fs";
import { createInterface } from "node:readline";
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...message }) + "\\n");
const models = {
  currentModelId: "m1",
  availableModels: [{ modelId: "m1", name: "One" }, { modelId: "m2", name: "Two" }],
};
createInterface({ input: process.stdin }).on("line", (line) => {
  const { id, method } = JSON.parse(line);
  if (id === undefined) return;
  if (method === "initialize") return send({ id, result: { protocolVersion: 1, agentCapabilities: {} } });
  if (method === "session/new") return send({ id, result: { sessionId: "s1", models } });
  if (method !== "session/prompt") return send({ id, error: { code: -32601, message: method } });
  appendFileSync(process.env.PROMPT_LOG, "prompt\\n");
  const content = { type: "text", text: JSON.stringify({ title: "Named" }) };
  send({
    method: "session/update",
    params: { sessionId: "s1", update: { sessionUpdate: "agent_message_chunk", content } },
  });
  send({ id, result: { stopReason: "end_turn" } });
});
`,
      });
      const textGeneration = yield* makeAcpRegistryTextGeneration({
        instanceId,
        settings: decodeSettings({ source: "local", commandPath: agent }),
        environment: process.env,
      });
      const result = yield* textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "Name this",
          modelSelection: { instanceId, model },
        })
        .pipe(Effect.provideService(RequireExactModel, true), Effect.result);
      expect(result._tag).toBe(prompts === 1 ? "Success" : "Failure");
      expect((yield* fs.readFileString(promptLog)).split("\n").filter(Boolean)).toHaveLength(
        prompts,
      );
    }).pipe(Effect.scoped, Effect.provide(layerCatalog)),
  );

  it.live.each([
    { code: -32003, usageLimit: true },
    { code: -32603, usageLimit: false },
  ])("reports prompt error $code as a usage limit: $usageLimit", ({ code, usageLimit }) =>
    Effect.gen(function* () {
      const textGeneration = yield* makeAcpRegistryTextGeneration({
        instanceId,
        settings: localMockSettings,
        environment: { ...process.env, T3_ACP_PROMPT_ERROR_CODE: String(code) },
      });
      const failure = yield* textGeneration
        .generateThreadTitle({
          cwd: process.cwd(),
          message: "Generate a title",
          modelSelection: { instanceId, model: "default" },
        })
        .pipe(Effect.flip);
      expect(failure.usageLimit).toBe(usageLimit);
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
