import {
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { ProviderDriverKind, ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";
import type { AntigravitySettings } from "@t3tools/contracts/settings";
import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { collectLimitAccounts } from "@t3tools/shared/usageLimits";
import { markWindowsJobSpawner } from "@t3tools/shared/windowsJobSpawner";
import type * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Queue from "effect/Queue";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Sink from "effect/Sink";
import * as Stream from "effect/Stream";
import * as TestClock from "effect/testing/TestClock";
import { HttpClient, HttpClientResponse } from "effect/http";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import {
  ANTIGRAVITY_AUTH_BROWSER_MARKER,
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  resolveAntigravityInstanceDirectories,
} from "../antigravityAuthSupport.ts";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ModelManifest from "../ModelManifest.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { knownProviderFailureMessage } from "@t3tools/provider-core/server/failure";
import { resolveProviderCompatibility } from "../providerCompatibility.ts";
import { AntigravityDriver } from "./AntigravityDriver.ts";
import * as ProviderHostLive from "../ProviderHostLive.ts";
import * as ServerSecretStore from "../../auth/ServerSecretStore.ts";

const hostPlatform = HostProcess.Platform.defaultValue();
const windowsHost = hostPlatform === "win32";
const decodeRequest = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      method: Schema.optional(Schema.String),
      params: Schema.optional(Schema.Record(Schema.String, Schema.Unknown)),
    }),
  ),
);
const isSessionNewStarted = Schema.is(
  Schema.Struct({
    event: Schema.Struct({
      payload: Schema.Struct({
        method: Schema.Literal("session/new"),
        status: Schema.Literal("started"),
      }),
    }),
  }),
);
const blockedCredentialKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
]);

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

const makeHarness = Effect.fn("makeAntigravityDriverHarness")(function* (
  options: {
    readonly config?: Partial<AntigravitySettings>;
    readonly enabled?: boolean;
    /** Extra instance variables, such as ones a parent T3 turn already exported. */
    readonly environment?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    readonly source?: AntigravityInstallation.AntigravityExecutable["source"];
  } = {},
) {
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const nodePath = yield* HostProcess.ExecutablePath;
  const baseEnv = yield* HostProcess.Environment;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-driver-" });
  const userHome = path.join(root, "user");
  const userConfigDirectory = path.join(userHome, ".gemini", "config");
  yield* fs.makeDirectory(userConfigDirectory, { recursive: true });
  const userMcpConfig = path.join(userConfigDirectory, "mcp_config.json");
  yield* fs.writeFileString(userMcpConfig, JSON.stringify({ mcpServers: {} }));
  const instanceId = ProviderInstanceId.make(path.basename(root));
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const requestLog = path.join(root, "requests.jsonl");
  const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);
  const profileDirectory = directories.profile;
  const instancePath = `${path.join(root, "instance-bin")}:${baseEnv.PATH ?? ""}`;

  const agentExecutables = new Set<string>();
  const makeExecutable = Effect.fn("AntigravityDriverTest.makeExecutable")(function* (
    name: string,
    options: {
      readonly loginRequired?: boolean;
      /** `data` of the agent's "Internal error" response to `session/new`. */
      readonly newSessionErrorData?: unknown;
      readonly initialMode?: string;
      readonly agentVersion?: string;
      readonly omitModelOptions?: boolean;
    } = {},
  ) {
    const directory = path.join(root, name);
    const executablePath = path.join(directory, "agy");
    yield* fs.makeDirectory(directory, { recursive: true });
    const authorizationUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2F&state=fixture-state";
    yield* fs.writeFileString(
      executablePath,
      [
        "#!/bin/sh",
        ...(options.loginRequired
          ? [`printf '%s\\n' ${shellQuote(ANTIGRAVITY_AUTH_STDOUT_PREFIX + authorizationUrl)}`]
          : []),
        ...(options.newSessionErrorData === undefined
          ? []
          : [
              `export T3_ACP_NEW_SESSION_ERROR_DATA=${shellQuote(JSON.stringify(options.newSessionErrorData))}`,
            ]),
        ...(options.initialMode === undefined
          ? []
          : [`export T3_ACP_INITIAL_MODE=${shellQuote(options.initialMode)}`]),
        ...(options.omitModelOptions === true ? ["export T3_ACP_OMIT_MODEL_OPTIONS=1"] : []),
        `export T3_ACP_AGENT_VERSION=${shellQuote(options.agentVersion ?? "1.5.12")}`,
        `exec ${shellQuote(nodePath)} ${shellQuote(mockAgentPath)} "$@"`,
        "",
      ].join("\n"),
    );
    yield* fs.chmod(executablePath, 0o755);
    agentExecutables.add(executablePath);
    return {
      executablePath,
      source: "managed",
      version: name,
      managedVersionDirectory: directory,
    } satisfies AntigravityInstallation.AntigravityExecutable;
  });

  const first = yield* makeExecutable("runtime 'one");
  const second = yield* makeExecutable("runtime two");
  const signedOut = yield* makeExecutable("runtime signed-out", { loginRequired: true });
  const controls: {
    selected: AntigravityInstallation.AntigravityExecutable;
    failResolution: boolean;
    beforeAcquire: Effect.Effect<void>;
  } = { selected: first, failResolution: false, beforeAcquire: Effect.void };
  const installedUpdates: string[] = [];
  const acquisitions: Array<{ binaryPath: string | undefined; path: string | undefined }> = [];
  const releases: Array<string | null> = [];
  const launches: Array<{
    command: string;
    args: ReadonlyArray<string>;
    cwd: string | undefined;
    extendEnv: boolean | undefined;
    environment: Record<string, string | undefined>;
    profileDirectory: string | undefined;
    forceFileStorage: string | undefined;
    credentialKeys: ReadonlyArray<string>;
    geminiApiKey: string | undefined;
    tempDirectory: string | undefined;
    handle: ChildProcessSpawner.ChildProcessHandle;
  }> = [];

  const layerInstallation = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: root,
    compatibility: (version) =>
      Effect.succeed(
        resolveProviderCompatibility(
          ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
          ProviderDriverKind.make("antigravity"),
          version,
        ),
      ),
    latestVersion: Effect.succeed("1.5.3"),
    upgrade: (version) => Effect.sync(() => void installedUpdates.push(version)),
    withQuotaProbePermit: (effect) => effect,
    resolve: () =>
      Effect.gen(function* () {
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        return {
          ...controls.selected,
          source: options.source ?? controls.selected.source,
        };
      }),
    acquire: (binaryPath, environment) =>
      Effect.gen(function* () {
        acquisitions.push({ binaryPath, path: environment?.PATH });
        yield* controls.beforeAcquire;
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        const selected = controls.selected;
        yield* Effect.addFinalizer(() =>
          Effect.sync(() => {
            releases.push(selected.version);
          }),
        );
        return selected;
      }),
  });
  const observedSpawner = ChildProcessSpawner.make((command) =>
    Effect.gen(function* () {
      if (command._tag !== "StandardCommand")
        return yield* Effect.die("Unexpected process pipeline.");
      const handle = yield* spawner.spawn(command);
      const environment = command.options.env ?? {};
      const env = (name: string) => {
        const value = environment[name];
        return Redacted.isRedacted(value) ? Redacted.value(value) : value;
      };
      launches.push({
        command: command.command,
        args: command.args.map(String),
        cwd: command.options.cwd,
        extendEnv: command.options.extendEnv,
        environment: Object.fromEntries(Object.keys(environment).map((name) => [name, env(name)])),
        profileDirectory: env("GEMINI_HOME"),
        forceFileStorage: env("AGY_CLI_FORCE_FILE_TOKEN_STORAGE"),
        credentialKeys: Object.keys(environment).filter((key) =>
          blockedCredentialKeys.has(key.toUpperCase()),
        ),
        geminiApiKey: env("GEMINI_API_KEY"),
        tempDirectory: agentExecutables.has(command.command) ? env("TMPDIR") : undefined,
        handle,
      });
      return handle;
    }),
  );
  const instance = yield* AntigravityDriver.create({
    instanceId,
    displayName: "Google test account",
    enabled: options.enabled ?? true,
    config: { ...AntigravityDriver.defaultConfig(), ...options.config },
    environment: [
      { name: "HOME", value: userHome },
      { name: "USERPROFILE", value: userHome },
      { name: "PATH", value: instancePath },
      { name: "T3_ACP_ANTIGRAVITY", value: "1" },
      { name: "T3_ACP_REQUEST_LOG_PATH", value: requestLog },
      { name: "GEMINI_API_KEY", value: "must-not-be-used" },
      { name: "google_api_key", value: "must-not-be-used" },
      { name: "GOOGLE_APPLICATION_CREDENTIALS", value: "/must-not-be-used.json" },
      { name: "GOOGLE_GENAI_USE_VERTEXAI", value: "true" },
      { name: "GEMINI_HOME", value: "/must-not-be-used" },
      { name: "BROWSER", value: "must-not-run" },
      ...(options.environment ?? []),
    ].map((variable) => ({ ...variable, sensitive: false })),
  }).pipe(
    Effect.provide(layerInstallation),
    Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, observedSpawner),
  );
  const refresh = instance.refreshModels;
  if (!refresh) return yield* Effect.die("Antigravity does not expose model refresh.");
  const readRequests = Effect.gen(function* () {
    if (!(yield* fs.exists(requestLog))) return [];
    const text = yield* fs.readFileString(requestLog);
    return yield* Effect.forEach(text.split(/\r?\n/u).filter(Boolean), (line) =>
      decodeRequest(line),
    );
  });
  const assertClosed = Effect.gen(function* () {
    for (const launch of launches) {
      yield* launch.handle.exitCode.pipe(Effect.ignore);
      expect(yield* launch.handle.isRunning).toBe(false);
      if (launch.cwd) expect(yield* fs.exists(launch.cwd)).toBe(false);
      if (launch.tempDirectory) expect(yield* fs.exists(launch.tempDirectory)).toBe(false);
    }
  });
  return {
    instance,
    refresh,
    makeExecutable,
    fs,
    path,
    profileDirectory,
    userMcpConfig,
    directories,
    instancePath,
    first,
    second,
    signedOut,
    controls,
    acquisitions,
    releases,
    launches,
    readRequests,
    assertClosed,
    installedUpdates,
  };
});

const layerDeps = ServerConfig.layerTest(process.cwd(), {
  prefix: "t3-antigravity-driver-config-",
}).pipe(
  Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  Layer.provideMerge(
    Layer.succeed(
      HttpClient.HttpClient,
      HttpClient.make(() => Effect.die("Unexpected provider HTTP request")),
    ),
  ),
  Layer.provideMerge(ServerSettings.layerTest()),
  Layer.provideMerge(
    Layer.mock(BackgroundPolicy.BackgroundPolicy)({
      shouldRunScopeWork: () => Effect.succeed(false),
    }),
  ),
  Layer.provideMerge(
    Layer.succeed(
      ProviderEventLoggers.ProviderEventLoggers,
      ProviderEventLoggers.NoOpProviderEventLoggers,
    ),
  ),
  Layer.provideMerge(ModelManifest.layerTest),
  Layer.provideMerge(ProviderLatestVersions.layer),
  Layer.provideMerge(IdAllocator.layer),
  Layer.provideMerge(McpProviderSessions.layer),
);
const layerTest = ProviderHostLive.layer.pipe(
  Layer.provideMerge(ServerSecretStore.layer),
  Layer.provideMerge(layerDeps),
);

it.layer(layerTest)("AntigravityDriver", (it) => {
  it.effect.each(["managed", "path", "override"] as const)(
    "only updates an existing managed runtime when the executable source is %s",
    (source) =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          source,
          ...(source === "override" ? { config: { binaryPath: "custom-antigravity" } } : {}),
        });
        const maintenance = yield* h.instance.snapshot.resolveMaintenance();
        if (source === "managed") {
          expect(maintenance.lookupLatestVersion).toBeDefined();
          expect(maintenance.builtInUpdate).toBeDefined();
          yield* maintenance.builtInUpdate!.run("1.5.3");
          expect(h.installedUpdates).toEqual(["1.5.3"]);
        } else {
          expect(maintenance.builtInUpdate).toBeUndefined();
          expect(h.installedUpdates).toEqual([]);
        }
      }),
  );

  it.effect.skipIf(windowsHost)(
    "refreshes the selected executable and limits form capabilities to chat",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        expect(
          yield* h.fs.realPath(h.path.join(h.profileDirectory, "config", "mcp_config.json")),
        ).toBe(yield* h.fs.realPath(h.userMcpConfig));
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.status).toBe("ready");
        expect(snapshot.auth.status).toBe("authenticated");
        expect(snapshot.models.map((model) => model.slug)).toEqual([
          "gemini-test-low",
          "gemini-test-high",
        ]);
        expect(snapshot.models[0]?.aliases).toContain(ANTIGRAVITY_DEFAULT_MODEL);
        expect(snapshot.models.every((model) => model.isLegacy !== true)).toBe(true);
        expect(snapshot.slashCommands.map((command) => command.name)).toEqual(["plan", "logout"]);
        expect(snapshot.supportsTextGeneration).toBe(true);
        h.controls.selected = h.second;
        yield* h.refresh();

        expect(h.acquisitions).toEqual([
          { binaryPath: "", path: h.instancePath },
          { binaryPath: "", path: h.instancePath },
        ]);
        const agentLaunches = h.launches.filter((launch) => launch.tempDirectory !== undefined);
        expect(agentLaunches.map((launch) => launch.command)).toEqual([
          h.first.executablePath,
          h.second.executablePath,
        ]);
        for (const launch of agentLaunches) {
          expect(launch.args).toEqual([
            "acp",
            "--gemini-dir",
            h.profileDirectory,
            "--app-data-dir",
            "antigravity-acp",
          ]);
          expect(launch.profileDirectory).toBe(h.profileDirectory);
          expect(launch.forceFileStorage).toBe("true");
          expect(launch.extendEnv).toBe(false);
        }
        for (const launch of h.launches) expect(launch.credentialKeys).toEqual([]);
        expect(h.releases).toEqual([h.first.version, h.second.version]);
        const requests = yield* h.readRequests;
        expect(requests.map((request) => request.method)).toEqual([
          "initialize",
          "auth/login",
          "session/new",
          "session/set_config_option",
          "session/set_config_option",
          "initialize",
          "auth/login",
          "session/new",
          "session/set_config_option",
          "session/set_config_option",
        ]);
        expect(
          requests
            .filter((request) => request.method === "session/set_config_option")
            .map((request) => request.params?.value),
        ).toEqual(["gemini-test-high", "gemini-test-low", "gemini-test-high", "gemini-test-low"]);
        expect(
          requests
            .filter((request) => request.method === "auth/login")
            .map((request) => request.params?.methodId),
        ).toEqual(["oauth-personal", "oauth-personal"]);
        expect(
          requests
            .filter((request) => request.method === "session/new")
            .map((request) => request.params?.mcpServers),
        ).toEqual([[], []]);
        yield* h.assertClosed;
        yield* h.instance.textGeneration
          .generateThreadTitle({
            cwd: h.profileDirectory,
            message: "Name this thread",
            modelSelection: { instanceId: h.instance.instanceId, model: "gemini-test-low" },
          })
          .pipe(Effect.ignore);
        const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-chat-" });
        const threadId = ThreadId.make("thread-antigravity-capabilities");
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: workspace,
        });
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const session = yield* h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-antigravity-capabilities"),
          modelSelection,
          runtimePolicy,
        });
        yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });

        const helper = {
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
          session: { notices: {}, compaction: {} },
        };
        expect(
          (yield* h.readRequests)
            .filter((request) => request.method === "initialize")
            .map((request) => request.params?.clientCapabilities),
        ).toEqual([
          // Two model refreshes, then thread title generation.
          helper,
          helper,
          helper,
          {
            fs: { readTextFile: true, writeTextFile: false },
            terminal: false,
            session: { notices: {}, compaction: {} },
            elicitation: { form: {} },
          },
        ]);

        // The agy CLI rejects `yolo` and `auto_edit`; it stays in `default` and T3 answers its requests.
        h.controls.selected = yield* h.makeExecutable("runtime cli", { initialMode: "auto_edit" });
        for (const runtimeMode of ["full-access", "auto-accept-edits"] as const) {
          const requestsBefore = (yield* h.readRequests).length;
          const cliThreadId = ThreadId.make(`thread-antigravity-cli-${runtimeMode}`);
          const cliPolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
            runtimeMode,
            interactionMode: "default",
            cwd: workspace,
          });
          const cliSession = yield* h.instance.orchestrationAdapter.openSession({
            threadId: cliThreadId,
            providerSessionId: ProviderSessionId.make(`provider-session-cli-${runtimeMode}`),
            modelSelection,
            runtimePolicy: cliPolicy,
          });
          yield* cliSession.ensureThread({
            threadId: cliThreadId,
            modelSelection,
            runtimePolicy: cliPolicy,
          });
          expect(h.launches.at(-1)?.args).toEqual([
            "acp",
            "--gemini-dir",
            h.profileDirectory,
            "--app-data-dir",
            "antigravity-acp",
          ]);
          expect(
            (yield* h.readRequests)
              .slice(requestsBefore)
              .filter(
                (request) =>
                  request.method === "session/set_config_option" &&
                  request.params?.configId === "mode",
              )
              .map((request) => request.params?.value),
          ).toEqual(["default"]);
        }
      }),
  );

  it.effect.skipIf(windowsHost)(
    "gives a thread session its own T3 thread and MCP fallback environment",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "T3CODE_THREAD_ID", value: "thread-antigravity-ambient" },
            { name: "T3_ACP_MCP_ENDPOINT", value: "http://127.0.0.1:9/ambient" },
            { name: "T3_ACP_MCP_AUTHORIZATION", value: "Bearer ambient-token" },
            { name: "T3_ACP_MCP_NODE", value: "/ambient/node" },
            { name: "T3_ACP_MCP_ENTRYPOINT", value: "/ambient/entrypoint.mjs" },
          ],
        });
        yield* h.refresh();
        const endpoint = "http://127.0.0.1:43126/mcp";
        const threadId = ThreadId.make("thread-antigravity-process-environment");
        yield* (yield* McpProviderSessions.McpProviderSessions).set({
          environmentId: EnvironmentId.make("environment-antigravity-process-environment"),
          threadId,
          providerSessionId: "mcp-session-antigravity-process-environment",
          providerInstanceId: h.instance.instanceId,
          endpoint,
          authorizationHeader: "Bearer antigravity-thread-token",
          browserToolsAvailable: false,
        });
        // Running from source, the fallback entrypoint is this process's script.
        const entrypoint = h.path.resolve(process.argv[1]!);
        yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-environment-" });
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-process-environment",
              ),
              modelSelection,
              runtimePolicy,
            });
            yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
          }),
        );

        // Gemini Enterprise can strip the native MCP servers, and the documented `acp-mcp-call`
        // fallback reads these from the shell.
        const agentLaunches = h.launches.filter(
          (launch) => launch.command === h.first.executablePath,
        );
        expect(agentLaunches).toHaveLength(2);
        expect(agentLaunches[1]?.environment).toMatchObject({
          T3CODE_THREAD_ID: threadId,
          T3_ACP_MCP_ENDPOINT: endpoint,
          T3_ACP_MCP_AUTHORIZATION: "Bearer antigravity-thread-token",
          T3_ACP_MCP_NODE: process.execPath,
          T3_ACP_MCP_ENTRYPOINT: entrypoint,
        });
        // Model refresh and sign-in launches are not part of a thread.
        expect(agentLaunches[0]?.environment).toMatchObject({
          T3CODE_THREAD_ID: "thread-antigravity-ambient",
          T3_ACP_MCP_ENDPOINT: "http://127.0.0.1:9/ambient",
          T3_ACP_MCP_AUTHORIZATION: "Bearer ambient-token",
          T3_ACP_MCP_NODE: "/ambient/node",
          T3_ACP_MCP_ENTRYPOINT: "/ambient/entrypoint.mjs",
        });
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "keeps opening a session past 90 seconds while the agent saves its tool files",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const gateDirectory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-ag-slow-open-" });
        const gate = path.join(gateDirectory, "answer");
        const opening = yield* Deferred.make<void>();
        const toolFileReads = yield* Queue.unbounded<void>();
        const toolFileName = path.join("antigravity-acp", "mcp", "t3-code", "ci_logs.json");
        const h = yield* makeHarness({
          environment: [{ name: "T3_ACP_NEW_SESSION_GATE_PATH", value: gate }],
        }).pipe(
          Effect.provideService(FileSystem.FileSystem, {
            ...fs,
            stat: (file) =>
              fs
                .stat(file)
                .pipe(
                  Effect.tap(() =>
                    file.endsWith(toolFileName)
                      ? Queue.offer(toolFileReads, undefined)
                      : Effect.void,
                  ),
                ),
          }),
          Effect.provideService(ProviderEventLoggers.ProviderEventLoggers, {
            canonical: undefined,
            native: {
              filePath: "",
              close: () => Effect.void,
              write: (entry) =>
                isSessionNewStarted(entry) ? Deferred.succeed(opening, undefined) : Effect.void,
            },
          }),
        );
        const toolFile = path.join(h.profileDirectory, toolFileName);
        yield* fs.makeDirectory(path.dirname(toolFile), { recursive: true });
        yield* fs.writeFileString(toolFile, "{}");
        const threadId = ThreadId.make("thread-antigravity-slow-open");
        const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: gateDirectory,
        });
        const open = yield* h.instance.orchestrationAdapter
          .openSession({
            threadId,
            providerSessionId: ProviderSessionId.make("provider-session-antigravity-slow-open"),
            modelSelection,
            runtimePolicy,
          })
          .pipe(
            Effect.flatMap((session) =>
              session.ensureThread({ threadId, modelSelection, runtimePolicy }),
            ),
            Effect.forkScoped,
          );
        yield* Deferred.await(opening);
        yield* TestClock.adjust("60 seconds");
        for (const year of [2100, 2101, 2102]) {
          // Without a reading the open fails below, on its own error.
          yield* Queue.take(toolFileReads).pipe(
            Effect.timeoutOrElse({ duration: "10 seconds", orElse: () => Effect.void }),
            TestClock.withLive,
          );
          const savedAt = Date.UTC(year, 0) / 1_000;
          yield* fs.utimes(toolFile, savedAt, savedAt);
          yield* TestClock.adjust("30 seconds");
        }
        yield* fs.writeFileString(gate, "");
        expect((yield* Fiber.join(open)).providerSessionId).toBe(
          "provider-session-antigravity-slow-open",
        );
      }).pipe(Effect.scoped),
  );

  for (const [agentVersion, expected] of [
    ["1.4.5", "does not work with this T3.CodeShip release"],
    // 1.5.0 offers Claude and GPT only to allowlisted editors such as Zed.
    ["1.5.0", "only serves allowlisted editors, not T3 Code"],
  ] as const) {
    it.effect.skipIf(windowsHost)(
      `refuses to open a session on a PATH executable at ${agentVersion}`,
      () =>
        Effect.gen(function* () {
          const h = yield* makeHarness();
          const old = yield* h.makeExecutable("runtime old", { agentVersion });
          h.controls.selected = { ...old, source: "path", version: null };
          const threadId = ThreadId.make("thread-antigravity-old-runtime");
          const modelSelection = { instanceId: h.instance.instanceId, model: "gemini-test-low" };
          const error = yield* Effect.scoped(
            Effect.gen(function* () {
              const workspace = yield* h.fs.makeTempDirectoryScoped({
                prefix: "t3-ag-old-runtime-",
              });
              const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
                runtimeMode: "approval-required",
                interactionMode: "default",
                cwd: workspace,
              });
              const session = yield* h.instance.orchestrationAdapter.openSession({
                threadId,
                providerSessionId: ProviderSessionId.make(
                  "provider-session-antigravity-old-runtime",
                ),
                modelSelection,
                runtimePolicy,
              });
              yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
            }),
          ).pipe(Effect.flip);
          const target = agentVersion === "1.4.5" ? ">=1.5.22 <2" : "1.5.1 or newer";
          const message = `Antigravity ${agentVersion} ${expected}. Update the Antigravity executable at ${old.executablePath} to ${target}, then retry.`;
          expect(knownProviderFailureMessage(error)).toBe(message);
          expect((yield* h.refresh().pipe(Effect.flip)).detail).toBe(message);
          const methods = (yield* h.readRequests).map((request) => request.method);
          expect(methods).toContain("initialize");
          expect(methods).not.toContain("session/new");
          yield* h.assertClosed;
        }),
    );
  }

  it.effect.skipIf(windowsHost)(
    "closes refresh processes and clears account metadata when Google sign-in is required",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        h.controls.selected = h.signedOut;
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toContain("Sign in to Antigravity");
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth.status).toBe("unauthenticated");
        expect(snapshot.models).toEqual([]);
        expect(snapshot.slashCommands).toEqual([]);
        expect(snapshot.supportsTextGeneration).toBe(false);
        expect(h.acquisitions).toHaveLength(2);
        expect(h.releases).toEqual([h.first.version, h.signedOut.version]);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)("keeps the previous catalog when executable resolution fails", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness();
      yield* h.refresh();
      const before = yield* h.instance.snapshot.getSnapshot;
      h.controls.failResolution = true;
      const error = yield* h.refresh().pipe(Effect.flip);
      expect(error.detail).toBe("Fixture resolution failed.");
      const after = yield* h.instance.snapshot.getSnapshot;
      expect(after.models).toEqual(before.models);
      expect(after.auth).toEqual(before.auth);
      expect(h.acquisitions).toHaveLength(2);
      expect(h.releases).toEqual([h.first.version]);
      yield* h.assertClosed;
    }),
  );

  it.effect.skipIf(windowsHost)(
    "reports the missing SOCKS dependency when session creation fails and keeps the catalog",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const before = yield* h.instance.snapshot.getSnapshot;
        h.controls.selected = yield* h.makeExecutable("runtime socks", {
          newSessionErrorData: { details: "python-socks is required to use a SOCKS proxy" },
        });
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error.detail).toBe(
          "Could not refresh Antigravity models. The previous model list is unchanged. Antigravity reported: python-socks is required to use a SOCKS proxy",
        );
        const after = yield* h.instance.snapshot.getSnapshot;
        expect(after.models).toEqual(before.models);
        expect(after.auth).toEqual(before.auth);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "never copies unrecognized agent error details into the refresh error",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
        const before = yield* h.instance.snapshot.getSnapshot;
        const generic =
          "Could not refresh Antigravity models. The previous model list is unchanged.";
        const secret = "https://accounts.example.test/o/oauth2?code=sk-secret-123";
        h.controls.selected = yield* h.makeExecutable("runtime socks with extra", {
          newSessionErrorData: {
            details: `Traceback (most recent call last):\n  proxy ${secret}\npython-socks is required to use a SOCKS proxy`,
          },
        });
        const known = yield* h.refresh().pipe(Effect.flip);
        expect(known.detail).toBe(
          `${generic} Antigravity reported: python-socks is required to use a SOCKS proxy`,
        );

        for (const [name, data] of [
          ["runtime unknown details", { details: `Token refresh failed for ${secret}` }],
          ["runtime object details", { details: { stack: "secret frame", env: { HOME: "/" } } }],
          ["runtime no details", ["python-socks is required to use a SOCKS proxy"]],
        ] as const) {
          h.controls.selected = yield* h.makeExecutable(name, { newSessionErrorData: data });
          const error = yield* h.refresh().pipe(Effect.flip);
          expect(error.detail).toBe(generic);
        }
        const after = yield* h.instance.snapshot.getSnapshot;
        expect(after.models).toEqual(before.models);
        expect(after.auth).toEqual(before.auth);
        expect(JSON.stringify(after)).not.toContain("sk-secret-123");
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "removes runtime temp directories left by a previous server on create",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const instanceId = ProviderInstanceId.make("antigravity-orphan-sweep");
        const directories = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          instanceId,
        );
        const legacyRoot = path.join(directories.profile, "antigravity-acp", "tmp");
        for (const root of [directories.runtimeTemp, legacyRoot]) {
          const orphan = path.join(root, "run-orphan", "_MEI123", "google3");
          yield* fs.makeDirectory(orphan, { recursive: true });
          yield* fs.writeFileString(path.join(orphan, "payload.bin"), "stale");
        }
        yield* AntigravityDriver.create({
          instanceId,
          displayName: "Sweep",
          enabled: false,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(
          Effect.provide(
            Layer.mock(AntigravityInstallation.AntigravityInstallation)({
              managedDirectory: config.stateDir,
              resolve: () => Effect.die("unused"),
              acquire: () => Effect.die("unused"),
            }),
          ),
        );
        expect(yield* fs.exists(directories.runtimeTemp)).toBe(false);
        expect(yield* fs.exists(legacyRoot)).toBe(false);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "keeps catalog default thinking levels when a chat session selects another level",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "T3_ACP_ANTIGRAVITY_THOUGHT_LEVEL", value: "1" },
            { name: "T3_ACP_RESUME_THOUGHT_LEVEL", value: "xhigh" },
          ],
        });
        yield* h.refresh();
        const levelOf = (snapshot: ServerProvider, slug: string) => {
          const option = snapshot.models
            .find((model) => model.slug === slug)
            ?.capabilities?.optionDescriptors?.find(
              (descriptor) => descriptor.id === "thought_level",
            );
          return option?.type === "select" ? option.currentValue : undefined;
        };

        const refreshed = yield* h.instance.snapshot.getSnapshot;
        expect(levelOf(refreshed, "gemini-test-low")).toBe("high");
        expect(levelOf(refreshed, "gemini-test-high")).toBe("medium");

        const threadId = ThreadId.make("thread-antigravity-thought-level");
        const xhighSelection = {
          instanceId: h.instance.instanceId,
          model: "gemini-test-low",
          options: [{ id: "thought_level", value: "xhigh" }],
        };
        const nativeSessionId = yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-thought-" });
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const session = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-thought-level",
              ),
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            const providerThread = yield* session.ensureThread({
              threadId,
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            const now = yield* DateTime.now;
            yield* session.startTurn({
              appThread: {
                createdBy: "user",
                creationSource: "web",
                id: threadId,
                projectId: ProjectId.make("project-antigravity-thought-level"),
                title: "Antigravity thought level",
                providerInstanceId: h.instance.instanceId,
                modelSelection: xhighSelection,
                runtimeMode: "approval-required",
                interactionMode: "default",
                branch: null,
                worktreePath: null,
                activeProviderThreadId: providerThread.id,
                lineage: {
                  parentThreadId: null,
                  relationshipToParent: null,
                  rootThreadId: threadId,
                },
                forkedFrom: null,
                createdAt: now,
                updatedAt: now,
                archivedAt: null,
                settledOverride: null,
                settledAt: null,
                lastVisitedAt: null,
                deletedAt: null,
              },
              threadId,
              runId: RunId.make("run-antigravity-thought-level"),
              runOrdinal: 1,
              providerTurnOrdinal: 1,
              attemptId: RunAttemptId.make("attempt-antigravity-thought-level"),
              rootNodeId: NodeId.make("node-antigravity-thought-level"),
              providerThread,
              message: {
                createdBy: "user",
                creationSource: "web",
                messageId: MessageId.make("message-antigravity-thought-level"),
                text: "Say ok.",
                attachments: [],
              },
              modelSelection: xhighSelection,
              runtimePolicy,
            });
            yield* session.events.pipe(
              Stream.takeUntil((event) => event.type === "turn.terminal"),
              Stream.runDrain,
            );
            const nativeId = providerThread.nativeThreadRef?.nativeId;
            if (!nativeId) {
              return yield* Effect.die("Expected Antigravity session to have a native thread id");
            }
            return nativeId;
          }),
        );

        const afterLiveSession = yield* h.instance.snapshot.getSnapshot;
        expect(levelOf(afterLiveSession, "gemini-test-low")).toBe("high");
        expect(levelOf(afterLiveSession, "gemini-test-high")).toBe("medium");
        expect(
          afterLiveSession.models.find((model) => model.slug === "gemini-test-low")?.isDefault,
        ).toBe(true);
        expect(
          (yield* h.readRequests)
            .filter(
              (request) =>
                request.method === "session/set_config_option" &&
                request.params?.configId === "thought_level",
            )
            .map((request) => request.params?.value),
        ).toEqual(["xhigh"]);

        // Resuming a session whose saved level is xhigh must also keep the catalog default.
        yield* Effect.scoped(
          Effect.gen(function* () {
            const workspace = yield* h.fs.makeTempDirectoryScoped({
              prefix: "t3-ag-thought-resume-",
            });
            const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
              runtimeMode: "approval-required",
              interactionMode: "default",
              cwd: workspace,
            });
            const resumed = yield* h.instance.orchestrationAdapter.openSession({
              threadId,
              providerSessionId: ProviderSessionId.make(
                "provider-session-antigravity-thought-level-resumed",
              ),
              modelSelection: xhighSelection,
              runtimePolicy,
              initialNativeThreadId: nativeSessionId,
            });
            yield* resumed.ensureThread({
              threadId,
              modelSelection: xhighSelection,
              runtimePolicy,
            });
          }),
        );
        expect(levelOf(yield* h.instance.snapshot.getSnapshot, "gemini-test-low")).toBe("high");
        yield* h.assertClosed;
      }),
  );

  const USAGE_JSON = JSON.stringify({
    status: "SUCCESS",
    command: {
      name: "usage",
      data: {
        groups: [
          {
            name: "Gemini Models",
            buckets: [
              { id: "gemini-5h", window: "5h", remaining_fraction: 0.8 },
              { id: "gemini-weekly", window: "weekly", remaining_fraction: 0.9 },
            ],
          },
        ],
      },
    },
  });

  const makeManagedAntigravityInstallation = Effect.fn("makeManagedAntigravityInstallation")(
    function* (baseDir: string) {
      const fs = yield* FileSystem.FileSystem;
      const path = yield* Path.Path;
      const platform = yield* HostProcess.Platform;
      const arch = yield* HostProcess.Architecture;
      const releaseId = "a".repeat(64);
      const managedDir = path.join(baseDir, "tools", "antigravity-acp", `${platform}-${arch}`);
      const versionDir = path.join(managedDir, "versions", releaseId);
      const executableName = platform === "win32" ? "agy.exe" : "antigravity";
      yield* fs.makeDirectory(versionDir, { recursive: true });
      yield* fs.writeFileString(path.join(versionDir, executableName), "stub");
      if (platform !== "win32") {
        yield* fs.chmod(path.join(versionDir, executableName), 0o755);
      }
      yield* fs.writeFileString(
        path.join(versionDir, ".install-complete.json"),
        JSON.stringify({
          releaseId,
          version: "1.5.25",
          executable: { name: executableName, bytes: 4 },
        }),
      );
      yield* fs.writeFileString(
        path.join(managedDir, "active.json"),
        JSON.stringify({ releaseId }),
      );
      if (platform !== "win32") {
        yield* Effect.addFinalizer(() => fs.chmod(versionDir, 0o700).pipe(Effect.ignore));
      }
      return yield* AntigravityInstallation.makeAntigravityInstallation({ baseDir });
    },
  );

  // Sign-out runs over ACP: the runtime advertises logout, then answers it.
  const makeSignOutRuntime = Effect.fn("makeSignOutRuntime")(function* () {
    const encoder = new TextEncoder();
    const decoder = new TextDecoder();
    const stdout = yield* Queue.unbounded<Uint8Array, Cause.Done>();
    const exited = yield* Deferred.make<ChildProcessSpawner.ExitCode>();
    const close = Queue.end(stdout).pipe(
      Effect.ignore,
      Effect.andThen(Deferred.succeed(exited, ChildProcessSpawner.ExitCode(0))),
      Effect.asVoid,
    );
    yield* Effect.addFinalizer(() => close);
    const reply = (id: unknown, result: unknown) =>
      Queue.offer(stdout, encoder.encode(`${JSON.stringify({ jsonrpc: "2.0", id, result })}\n`));
    let buffer = "";
    const stdin = Sink.forEach<Uint8Array, void, never, never>((chunk) =>
      Effect.gen(function* () {
        buffer += decoder.decode(chunk, { stream: true });
        const lines = buffer.split("\n");
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          if (!line.trim()) continue;
          const message = JSON.parse(line) as { readonly id?: number; readonly method?: string };
          if (message.method === "initialize") {
            yield* reply(message.id, {
              protocolVersion: 1,
              agentInfo: { name: "antigravity-acp", version: "1.5.25" },
              agentCapabilities: { auth: { logout: {} } },
              authMethods: [{ id: "oauth-personal", name: "Log in with Google" }],
            });
          } else if (message.method === "logout") {
            yield* reply(message.id, {});
          }
        }
      }),
    );
    return ChildProcessSpawner.makeHandle({
      pid: ChildProcessSpawner.ProcessId(300),
      exitCode: Deferred.await(exited),
      isRunning: Deferred.isDone(exited).pipe(Effect.map((done) => !done)),
      kill: () => close,
      stdin,
      stdout: Stream.fromQueue(stdout),
      stderr: Stream.empty,
      all: Stream.empty,
      getInputFd: () => Sink.drain,
      getOutputFd: () => Stream.empty,
      unref: Effect.succeed(Effect.void),
    });
  });

  const makeUsageSpawner = (
    onUsageRead: (context: {
      readonly attempt: number;
      readonly tempDirectory: string | undefined;
    }) => {
      readonly beforeExit?: Effect.Effect<void>;
    },
  ) => {
    const encoder = new TextEncoder();
    let attempts = 0;
    let active = 0;
    let maxConcurrent = 0;
    let forceKillAfter: unknown;
    const spawner = markWindowsJobSpawner(
      ChildProcessSpawner.make((command) =>
        Effect.gen(function* () {
          if (command._tag !== "StandardCommand") {
            return yield* Effect.die("Unexpected command");
          }
          if (command.args[0] === "-e") {
            const preflight = `${ANTIGRAVITY_AUTH_BROWSER_MARKER}"https://example.invalid/t3-antigravity-browser-preflight"\n`;
            return ChildProcessSpawner.makeHandle({
              pid: ChildProcessSpawner.ProcessId(100),
              exitCode: Effect.succeed(ChildProcessSpawner.ExitCode(0)),
              isRunning: Effect.succeed(false),
              kill: () => Effect.void,
              stdin: Sink.drain,
              stdout: Stream.empty,
              stderr: Stream.make(encoder.encode(preflight)),
              all: Stream.make(encoder.encode(preflight)),
              getInputFd: () => Sink.drain,
              getOutputFd: () => Stream.empty,
              unref: Effect.succeed(Effect.void),
            });
          }
          if (command.args.join(" ") !== "usage --json") return yield* makeSignOutRuntime();
          attempts++;
          active++;
          maxConcurrent = Math.max(maxConcurrent, active);
          const temp = command.options.env?.[windowsHost ? "TEMP" : "TMPDIR"];
          forceKillAfter = command.options.forceKillAfter;
          const behavior = onUsageRead({
            attempt: attempts,
            tempDirectory: Redacted.isRedacted(temp) ? Redacted.value(temp) : temp,
          });
          let released = false;
          const release = Effect.sync(() => {
            if (released) return;
            released = true;
            active--;
          });
          yield* Effect.addFinalizer(() => release);
          return ChildProcessSpawner.makeHandle({
            pid: ChildProcessSpawner.ProcessId(200 + attempts),
            exitCode: (behavior.beforeExit ?? Effect.void).pipe(
              Effect.andThen(release),
              Effect.as(ChildProcessSpawner.ExitCode(0)),
            ),
            isRunning: Effect.sync(() => !released),
            kill: () => release,
            stdin: Sink.drain,
            stdout: Stream.make(encoder.encode(USAGE_JSON)),
            stderr: Stream.empty,
            all: Stream.empty,
            getInputFd: () => Sink.drain,
            getOutputFd: () => Stream.empty,
            unref: Effect.succeed(Effect.void),
          });
        }),
      ),
    );
    return {
      spawner,
      getAttempts: () => attempts,
      getMaxConcurrent: () => maxConcurrent,
      getForceKillAfter: () => forceKillAfter,
    };
  };

  const writeTokenFile = Effect.fn("writeAntigravityTokenFile")(function* (
    instanceId: ProviderInstanceId,
    refreshToken: string,
    fileName = "acp_token.json",
  ) {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);
    const acpDir = path.join(directories.profile, "antigravity-acp");
    yield* fs.makeDirectory(acpDir, { recursive: true });
    yield* fs.writeFileString(
      path.join(acpDir, fileName),
      JSON.stringify({
        client_id: "google-client-id",
        client_secret: "google-client-secret",
        refresh_token: refreshToken,
      }),
    );
  });

  const makeGoogleIdentityHttpClient = (input: {
    readonly userIdByRefreshToken?: Readonly<Record<string, string>>;
    readonly shouldFailUserInfo?: () => boolean;
  }) => {
    let tokenCalls = 0;
    let userInfoCalls = 0;
    const client = HttpClient.make((request) =>
      Effect.gen(function* () {
        if (request.url === "https://oauth2.googleapis.com/token") {
          tokenCalls++;
          const body =
            request.body._tag === "Uint8Array"
              ? new URLSearchParams(new TextDecoder().decode(request.body.body))
              : new URLSearchParams();
          const refreshToken = body.get("refresh_token") ?? "";
          return HttpClientResponse.fromWeb(
            request,
            new Response(
              JSON.stringify({ access_token: `access:${refreshToken}`, expires_in: 3600 }),
              { status: 200, headers: { "content-type": "application/json" } },
            ),
          );
        }
        if (request.url === "https://www.googleapis.com/oauth2/v2/userinfo") {
          userInfoCalls++;
          if (input.shouldFailUserInfo?.()) {
            return HttpClientResponse.fromWeb(
              request,
              new Response("unavailable", { status: 503 }),
            );
          }
          const auth = request.headers.authorization ?? "";
          const refreshToken = auth.replace(/^Bearer access:/, "");
          const id = input.userIdByRefreshToken?.[refreshToken] ?? "google-user-default";
          return HttpClientResponse.fromWeb(
            request,
            new Response(JSON.stringify({ id }), {
              status: 200,
              headers: { "content-type": "application/json" },
            }),
          );
        }
        return yield* Effect.die(`Unexpected HTTP request: ${request.url}`);
      }),
    );
    return {
      client,
      getTokenCalls: () => tokenCalls,
      getUserInfoCalls: () => userInfoCalls,
    };
  };

  it.effect(
    "removes a timed-out usage runtime's temporary directory and allows a manual retry during backoff",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-retry-" });
        const installation = yield* makeManagedAntigravityInstallation(baseDir);
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const attempt1Started = yield* Deferred.make<string | undefined>();
        const retryStarted = yield* Deferred.make<void>();
        const fake = makeUsageSpawner(({ attempt, tempDirectory }) => ({
          beforeExit:
            attempt === 1
              ? Deferred.succeed(attempt1Started, tempDirectory).pipe(Effect.andThen(Effect.never))
              : Deferred.succeed(retryStarted, undefined).pipe(Effect.asVoid),
        }));
        const google = makeGoogleIdentityHttpClient({});
        const instanceId = ProviderInstanceId.make("agy-retry-test");
        yield* writeTokenFile(instanceId, "refresh-retry");
        const instance = yield* AntigravityDriver.create({
          instanceId,
          displayName: "Retry account",
          enabled: true,
          config: AntigravityDriver.defaultConfig(),
          environment: [],
        }).pipe(
          Effect.provideService(AntigravityInstallation.AntigravityInstallation, installation),
          Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
          Effect.provideService(HttpClient.HttpClient, google.client),
        );

        const firstRefresh = yield* instance.snapshot.refreshUsage!.pipe(Effect.forkChild);
        const { runtimeTemp } = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          instanceId,
        );
        const directory = yield* Deferred.await(attempt1Started);
        expect(path.dirname(directory ?? "")).toBe(runtimeTemp);
        yield* fs.writeFileString(path.join(directory!, "_MEI123"), "unpacked");
        yield* TestClock.adjust("31 seconds");
        yield* Fiber.join(firstRefresh);

        const failedSnapshot = yield* instance.snapshot.getSnapshot;
        expect(failedSnapshot.usageLimits?.unavailable?.reason).toBe("probeFailed");
        expect(yield* fs.readDirectory(runtimeTemp)).toEqual([]);
        yield* instance.snapshot.refreshUsage!;
        expect(fake.getAttempts()).toBe(1);

        yield* instance.retryFailedUsage!;
        // A shared background health pass may already have refreshed this instance.
        yield* Deferred.await(retryStarted);
        yield* instance.snapshot.refreshUsage!;
        const recoveredSnapshot = yield* instance.snapshot.getSnapshot;
        expect(recoveredSnapshot.usageLimits?.unavailable).toBeUndefined();
        expect(recoveredSnapshot.usageLimits?.windows.length).toBeGreaterThan(0);
        expect(fake.getAttempts()).toBe(2);
        expect(fake.getMaxConcurrent()).toBe(1);

        expect(yield* fs.readDirectory(runtimeTemp)).toEqual([]);
        yield* instance.retryFailedUsage!;
        yield* instance.snapshot.refreshUsage!;
        expect(fake.getAttempts()).toBe(2);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "serializes usage reads across drivers and gives a queued 20s read its full 30s timeout budget",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-serial-" });
        const installation = yield* makeManagedAntigravityInstallation(baseDir);
        const firstStarted = yield* Deferred.make<void>();
        const secondStarted = yield* Deferred.make<void>();
        const fake = makeUsageSpawner(({ attempt }) => ({
          beforeExit: (attempt === 1
            ? Deferred.succeed(firstStarted, undefined)
            : Deferred.succeed(secondStarted, undefined)
          ).pipe(Effect.andThen(Effect.sleep("20 seconds"))),
        }));
        const google = makeGoogleIdentityHttpClient({});
        const firstId = ProviderInstanceId.make("agy-serial-1");
        const secondId = ProviderInstanceId.make("agy-serial-2");
        yield* writeTokenFile(firstId, "refresh-serial-1");
        yield* writeTokenFile(secondId, "refresh-serial-2");

        const createDriver = (instanceId: ProviderInstanceId, displayName: string) =>
          AntigravityDriver.create({
            instanceId,
            displayName,
            enabled: true,
            config: AntigravityDriver.defaultConfig(),
            environment: [],
          }).pipe(
            Effect.provideService(AntigravityInstallation.AntigravityInstallation, installation),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
            Effect.provideService(HttpClient.HttpClient, google.client),
          );

        const firstDriver = yield* createDriver(firstId, "Account 1");
        const secondDriver = yield* createDriver(secondId, "Account 2");

        const firstFiber = yield* firstDriver.snapshot.refreshUsage!.pipe(Effect.forkChild);
        yield* Deferred.await(firstStarted);
        expect(fake.getForceKillAfter()).toBe("1 second");
        const secondFiber = yield* secondDriver.snapshot.refreshUsage!.pipe(Effect.forkChild);

        yield* TestClock.adjust("10 seconds");
        expect(fake.getAttempts()).toBe(1);
        expect(fake.getMaxConcurrent()).toBe(1);

        yield* TestClock.adjust("10 seconds");
        yield* Deferred.await(secondStarted);
        expect(fake.getAttempts()).toBe(2);
        expect(fake.getMaxConcurrent()).toBe(1);

        yield* TestClock.adjust("20 seconds");
        yield* Fiber.join(firstFiber);
        yield* Fiber.join(secondFiber);

        const firstSnapshot = yield* firstDriver.snapshot.getSnapshot;
        const secondSnapshot = yield* secondDriver.snapshot.getSnapshot;
        expect(firstSnapshot.usageLimits?.unavailable).toBeUndefined();
        expect(firstSnapshot.usageLimits?.windows.length).toBeGreaterThan(0);
        expect(secondSnapshot.usageLimits?.unavailable).toBeUndefined();
        expect(secondSnapshot.usageLimits?.windows.length).toBeGreaterThan(0);
        expect(fake.getMaxConcurrent()).toBe(1);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "deduplicates Antigravity accounts across environments via Google userinfo, caches identity, and recovers from transient failures",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-identity-" });
        const installation = yield* makeManagedAntigravityInstallation(baseDir);
        const fake = makeUsageSpawner(() => ({}));
        let failUserInfo = false;
        const google = makeGoogleIdentityHttpClient({
          userIdByRefreshToken: {
            "refresh-machine-a": "google-sub-42",
            "refresh-machine-b": "google-sub-42",
            "refresh-transient": "google-sub-99",
          },
          shouldFailUserInfo: () => failUserInfo,
        });

        const createDriver = (instanceId: ProviderInstanceId, displayName: string) =>
          AntigravityDriver.create({
            instanceId,
            displayName,
            enabled: true,
            config: AntigravityDriver.defaultConfig(),
            environment: [],
          }).pipe(
            Effect.provideService(AntigravityInstallation.AntigravityInstallation, installation),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
            Effect.provideService(HttpClient.HttpClient, google.client),
          );

        const idA = ProviderInstanceId.make("agy-env-a");
        const idB = ProviderInstanceId.make("agy-env-b");
        yield* writeTokenFile(idA, "refresh-machine-a");
        yield* writeTokenFile(idB, "refresh-machine-b");

        const driverA = yield* createDriver(idA, "Personal (Mac)");
        const driverB = yield* createDriver(idB, "Personal (Windows)");
        yield* driverA.snapshot.refreshUsage!;
        yield* driverB.snapshot.refreshUsage!;

        const snapA = yield* driverA.snapshot.getSnapshot;
        const snapB = yield* driverB.snapshot.getSnapshot;
        expect(snapA.usageLimits?.credentialFingerprint).toBeDefined();
        expect(snapA.usageLimits?.credentialFingerprint).toBe(
          snapB.usageLimits?.credentialFingerprint,
        );

        const merged = collectLimitAccounts(
          new Map([
            [
              EnvironmentId.make("env-a"),
              {
                entry: { target: { label: "Mac" } },
                serverConfig: {
                  providers: [{ ...snapA, installed: true, status: "ready" as const }],
                },
              },
            ],
            [
              EnvironmentId.make("env-b"),
              {
                entry: { target: { label: "Windows" } },
                serverConfig: {
                  providers: [{ ...snapB, installed: true, status: "ready" as const }],
                },
              },
            ],
          ]),
        );
        expect(merged).toHaveLength(1);

        // Identity lookup is cached across quota TTL expiries until sign-out clears it.
        const callsBeforeSecondTtl = google.getUserInfoCalls();
        yield* TestClock.adjust("6 minutes");
        yield* driverA.snapshot.refreshUsage!;
        expect(google.getUserInfoCalls()).toBe(callsBeforeSecondTtl);

        yield* driverA.auth!.logout!(Effect.void);
        yield* writeTokenFile(idA, "refresh-machine-a");
        yield* driverA.snapshot.refreshUsage!;
        expect(google.getUserInfoCalls()).toBe(callsBeforeSecondTtl + 1);

        // Transient userinfo failure falls back without failing the quota probe and retries next read.
        const idTransient = ProviderInstanceId.make("agy-transient");
        yield* writeTokenFile(idTransient, "refresh-transient");
        const driverTransient = yield* createDriver(idTransient, "Transient");
        failUserInfo = true;
        yield* driverTransient.snapshot.refreshUsage!;
        const fallbackSnap = yield* driverTransient.snapshot.getSnapshot;
        expect(fallbackSnap.usageLimits?.unavailable).toBeUndefined();
        expect(fallbackSnap.usageLimits?.windows.length).toBeGreaterThan(0);
        const fallbackFingerprint = fallbackSnap.usageLimits?.credentialFingerprint;
        expect(fallbackFingerprint).toBeDefined();

        failUserInfo = false;
        yield* TestClock.adjust("6 minutes");
        yield* driverTransient.snapshot.refreshUsage!;
        const resolvedSnap = yield* driverTransient.snapshot.getSnapshot;
        expect(resolvedSnap.usageLimits?.credentialFingerprint).toBeDefined();
        expect(resolvedSnap.usageLimits?.credentialFingerprint).not.toBe(fallbackFingerprint);
      }).pipe(Effect.scoped),
  );

  it.effect.each([
    ["oauth-personal", "acp_token.json"],
    ["oauth-business", "acp_business_token.json"],
  ] as const)(
    "sign-out of %s leaves no sign-in a later launch could restore",
    ([authMethod, name]) =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const config = yield* ServerConfig.ServerConfig;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-sign-out-" });
        const installation = yield* makeManagedAntigravityInstallation(baseDir);
        const instanceId = ProviderInstanceId.make(`agy-sign-out-${authMethod}`);
        yield* writeTokenFile(instanceId, "refresh-sign-out", name);
        const driver = yield* AntigravityDriver.create({
          instanceId,
          displayName: "Signing out",
          enabled: true,
          config: {
            ...AntigravityDriver.defaultConfig(),
            authMethod,
            gcpProject: "project",
            gcpLocation: "us-central1",
          },
          environment: [],
        }).pipe(
          Effect.provideService(AntigravityInstallation.AntigravityInstallation, installation),
          Effect.provideService(
            ChildProcessSpawner.ChildProcessSpawner,
            makeUsageSpawner(() => ({})).spawner,
          ),
        );
        yield* driver.auth!.logout!(Effect.void);
        const { profile } = yield* resolveAntigravityInstanceDirectories(
          config.stateDir,
          instanceId,
        );
        const left = yield* fs.readDirectory(path.join(profile, "antigravity-acp"));
        expect(left.filter((entry) => entry.includes("token"))).toEqual([]);
      }).pipe(Effect.scoped),
  );

  it.effect(
    "names why Gemini Enterprise sign-ins show no limits without starting the CLI or a sign-in",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const baseDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-enterprise-" });
        const installation = yield* makeManagedAntigravityInstallation(baseDir);
        const fake = makeUsageSpawner(() => ({}));
        const google = makeGoogleIdentityHttpClient({
          userIdByRefreshToken: { "refresh-enterprise": "google-enterprise-sub-1" },
        });
        const enterpriseConfig = {
          ...AntigravityDriver.defaultConfig(),
          authMethod: "oauth-business" as const,
          gcpProject: "enterprise-project",
          gcpLocation: "us-central1",
        };
        const createEnterpriseDriver = (instanceId: ProviderInstanceId, displayName: string) =>
          AntigravityDriver.create({
            instanceId,
            displayName,
            enabled: true,
            config: enterpriseConfig,
            environment: [],
          }).pipe(
            Effect.provideService(AntigravityInstallation.AntigravityInstallation, installation),
            Effect.provideService(ChildProcessSpawner.ChildProcessSpawner, fake.spawner),
            Effect.provideService(HttpClient.HttpClient, google.client),
          );

        // A signed-out Enterprise profile with only an unrelated personal token asks for sign-in.
        const signedOutId = ProviderInstanceId.make("agy-enterprise-signed-out");
        yield* writeTokenFile(signedOutId, "refresh-personal-only", "acp_token.json");
        const signedOutDriver = yield* createEnterpriseDriver(signedOutId, "Enterprise Signed Out");
        yield* signedOutDriver.snapshot.refreshUsage!;
        const signedOutSnap = yield* signedOutDriver.snapshot.getSnapshot;
        expect(signedOutSnap.usageLimits?.unavailable).toEqual({
          reason: "unsupported",
          message: "Sign in with Google to see Antigravity limits.",
        });
        expect(fake.getAttempts()).toBe(0);

        // `agy usage` has no business sign-in, so a signed-in Enterprise profile says so.
        const signedInId = ProviderInstanceId.make("agy-enterprise-signed-in");
        yield* writeTokenFile(signedInId, "refresh-enterprise", "acp_business_token.json");
        const signedInDriver = yield* createEnterpriseDriver(signedInId, "Enterprise Signed In");
        yield* signedInDriver.snapshot.refreshUsage!;
        const signedInSnap = yield* signedInDriver.snapshot.getSnapshot;
        expect(signedInSnap.usageLimits?.unavailable).toEqual({
          reason: "unsupported",
          message: "Limits are not available for Antigravity business sign-ins yet.",
        });
        expect(signedInSnap.usageLimits?.credentialFingerprint).toBeDefined();
        expect(fake.getAttempts()).toBe(0);
      }).pipe(Effect.scoped),
  );

  it.effect.skipIf(windowsHost)(
    "fails manual refreshModels loudly on an empty catalog while preserving cached models and exposes control-plane probe hosts",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        expect(h.instance.reachabilityProbeHosts).toEqual(["daily-cloudcode-pa.googleapis.com"]);

        // First populate models via a healthy refresh.
        yield* h.refresh();
        const before = yield* h.instance.snapshot.getSnapshot;
        expect(before.status).toBe("ready");
        expect(before.models.length).toBeGreaterThan(0);

        // Next refresh hits an empty catalog (loadCodeAssist failure).
        h.controls.selected = yield* h.makeExecutable("empty-catalog", {
          omitModelOptions: true,
        });
        const error = yield* h.refresh().pipe(Effect.flip);
        expect(error._tag).toBe("ProviderDriverError");
        expect(error.detail).toContain("returned no models");

        const after = yield* h.instance.snapshot.getSnapshot;
        expect(after.status).toBe("warning");
        expect(after.models).toEqual(before.models);
      }),
  );
});
