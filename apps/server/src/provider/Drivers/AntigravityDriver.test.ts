import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { expect, it } from "@effect/vitest";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  defaultInstanceIdForDriver,
  EnvironmentId,
  MessageId,
  NodeId,
  ProjectId,
  ProviderDriverKind,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
  type AntigravitySettings,
  type ProviderInstallState,
  type ServerProvider,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as PlatformError from "effect/PlatformError";
import * as Redacted from "effect/Redacted";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import * as TestClock from "effect/testing/TestClock";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as BackgroundPolicy from "../../background/BackgroundPolicy.ts";
import * as ServerConfig from "../../config.ts";
import * as ServerSettings from "../../serverSettings.ts";
import * as AntigravityInstallation from "../AntigravityInstallation.ts";
import {
  ANTIGRAVITY_AUTH_STDOUT_PREFIX,
  antigravityOAuthTokenPath,
  resolveAntigravityInstanceDirectories,
} from "../antigravityAuthSupport.ts";
import {
  antigravityCliOAuthTokenPath,
  antigravityProfileAuthStatePath,
  readAntigravityProfileAuthState,
  setAntigravityCliImportSuppressed,
} from "../antigravityProfileCredentials.ts";
import * as ProviderHost from "@t3tools/provider-core/server/ProviderHost";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ModelCatalog from "@t3tools/provider-core/server/ModelCatalog";
import * as ModelManifest from "../ModelManifest.ts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import { knownProviderFailureMessage } from "@t3tools/provider-core/server/failure";
import { resolveProviderCompatibility } from "../providerCompatibility.ts";
import { writeProviderStatusCache } from "../providerStatusCache.ts";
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
const blockedCredentialKeys = new Set([
  "GEMINI_API_KEY",
  "GOOGLE_API_KEY",
  "GOOGLE_APPLICATION_CREDENTIALS",
  "GOOGLE_GENAI_USE_VERTEXAI",
]);

function shellQuote(value: string): string {
  return `'${value.replaceAll("'", `'"'"'`)}'`;
}

const noManagedRuntime: ProviderInstallState = {
  driver: ProviderDriverKind.make("antigravity"),
  operationId: null,
  phase: "idle",
  downloadedBytes: 0,
  totalBytes: null,
  version: null,
  installedVersion: null,
  canRemove: false,
  message: null,
};

const outdatedManagedRuntime: ProviderInstallState = {
  ...noManagedRuntime,
  version: "1.5.18",
  installedVersion: "1.5.17",
  canRemove: true,
};

const makeHarness = Effect.fn("makeAntigravityDriverHarness")(function* (
  options: {
    readonly instanceId?: ProviderInstanceId;
    readonly config?: Partial<AntigravitySettings>;
    readonly enabled?: boolean;
    /** Extra instance variables, such as ones a parent T3 turn already exported. */
    readonly environment?: ReadonlyArray<{ readonly name: string; readonly value: string }>;
    /** Provider status saved by an earlier server run. */
    readonly statusCache?: (instanceId: ProviderInstanceId) => ServerProvider;
    readonly pathRuntime?: boolean;
    readonly installState?: ProviderInstallState;
    readonly manifestVersion?: string | null;
    /** The states an install started by `start` passes through, the first one included. */
    readonly installSteps?: ReadonlyArray<ProviderInstallState>;
    /** Replaces the chat default that the bundled manifest names. */
    readonly defaultChatModel?: string;
    /** Whether the user allows usage reads. Absent leaves the driver default. */
    readonly usageAccess?: Effect.Effect<boolean>;
    /** Write a Google token so `agy usage` would run if the driver probed. */
    readonly signedIn?: boolean;
    /** Version reported by the acquired executable for usage-probe tests. */
    readonly usageVersion?: string;
    /** stdout for `agy usage --json`; omitted, the stub rejects the subcommand. */
    readonly usageStdout?: string;
    /** Select the signed-out mock executable from creation. */
    readonly selectedLoginRequired?: boolean;
    /** If set, the mock executable overwrites its GEMINI_HOME token with this JSON on start. */
    readonly refreshTokenOnStart?: string;
    /** Optional hook run before installation.acquire resolves. */
    readonly beforeAcquire?: Effect.Effect<void>;
    /** Optional hook run when an acquired runtime is released. */
    readonly onRelease?: Effect.Effect<void>;
    /** Optional override for ProviderHost.shouldRunBackgroundWork. */
    readonly shouldRunBackgroundWork?: Effect.Effect<boolean>;
  } = {},
) {
  const { usageStdout } = options;
  const fs = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  const config = yield* ServerConfig.ServerConfig;
  const host = yield* ProviderHost.ProviderHost;
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const nodePath = yield* HostProcess.ExecutablePath;
  const baseEnv = yield* HostProcess.Environment;
  const bundledCatalog = yield* ModelCatalog.ModelCatalog;
  const root = yield* fs.makeTempDirectoryScoped({ prefix: "t3-antigravity-driver-" });
  const instanceId = options.instanceId ?? ProviderInstanceId.make(path.basename(root));
  const mockAgentPath = yield* path.fromFileUrl(
    new URL("../../../scripts/acp-mock-agent.ts", import.meta.url),
  );
  const requestLog = path.join(root, "requests.jsonl");
  const directories = yield* resolveAntigravityInstanceDirectories(config.stateDir, instanceId);
  const profileDirectory = directories.profile;
  // Ends with the vendor CLI folder, so the driver appends nothing whatever the host PATH holds.
  const instancePath = `${path.join(root, "instance-bin")}:${baseEnv.PATH ?? ""}:${baseEnv.HOME?.trim() || (yield* HostProcess.HomeDirectory)}/.local/bin`;

  const agentExecutables = new Set<string>();
  const makeExecutable = Effect.fn("AntigravityDriverTest.makeExecutable")(function* (
    name: string,
    execOptions: {
      readonly loginRequired?: boolean;
      /** `data` of the agent's "Internal error" response to `session/new`. */
      readonly newSessionErrorData?: unknown;
      readonly initialMode?: string;
      readonly agentVersion?: string;
      readonly refreshTokenOnStart?: string;
      readonly emptyCatalog?: boolean;
    } = {},
  ) {
    const directory = path.join(root, name);
    const executablePath = path.join(directory, "agy");
    yield* fs.makeDirectory(directory, { recursive: true });
    if (execOptions.emptyCatalog) {
      const emptyCatalogScript = [
        'const rl = require("node:readline").createInterface({ input: process.stdin });',
        'rl.on("line", (line) => {',
        "  if (!line.trim()) return;",
        "  const msg = JSON.parse(line);",
        '  if (msg.method === "initialize") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, authMethods: [{ id: "oauth-personal", name: "Log in with Google" }], agentCapabilities: {}, agentInfo: { name: "antigravity-acp", version: "1.5.22" } } }) + "\\n");',
        '  } else if (msg.method === "authenticate") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");',
        '  } else if (msg.method === "session/new") {',
        '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { sessionId: "empty-catalog-session", configOptions: [] } }) + "\\n");',
        "  }",
        "});",
      ].join("\n");
      yield* fs.writeFileString(
        executablePath,
        `#!/bin/sh\nexec ${shellQuote(nodePath)} -e ${shellQuote(emptyCatalogScript)}\n`,
      );
      yield* fs.chmod(executablePath, 0o755);
      agentExecutables.add(executablePath);
      return {
        executablePath,
        source: "managed",
        version: name,
        managedVersionDirectory: directory,
      } satisfies AntigravityInstallation.AntigravityExecutable;
    }
    const authorizationUrl =
      "https://accounts.google.com/o/oauth2/v2/auth?response_type=code&redirect_uri=http%3A%2F%2F127.0.0.1%3A51234%2F&state=fixture-state";
    yield* fs.writeFileString(
      executablePath,
      [
        "#!/bin/sh",
        usageStdout === undefined
          ? `if [ "$1" = "usage" ]; then echo 'Error: unexpected argument "usage".' >&2; exit 1; fi`
          : `if [ "$1" = "usage" ]; then printf '%s\\n' ${shellQuote(usageStdout)}; exit 0; fi`,
        ...(execOptions.refreshTokenOnStart === undefined
          ? []
          : [
              `if [ -n "$GEMINI_HOME" ]; then mkdir -p "$GEMINI_HOME/antigravity-acp" && printf '%s' ${shellQuote(execOptions.refreshTokenOnStart)} > "$GEMINI_HOME/antigravity-acp/antigravity-oauth-token"; fi`,
            ]),
        ...(execOptions.loginRequired
          ? [`printf '%s\\n' ${shellQuote(ANTIGRAVITY_AUTH_STDOUT_PREFIX + authorizationUrl)}`]
          : []),
        ...(execOptions.newSessionErrorData === undefined
          ? []
          : [
              `export T3_ACP_NEW_SESSION_ERROR_DATA=${shellQuote(JSON.stringify(execOptions.newSessionErrorData))}`,
            ]),
        ...(execOptions.initialMode === undefined
          ? []
          : [`export T3_ACP_INITIAL_MODE=${shellQuote(execOptions.initialMode)}`]),
        `export T3_ACP_AGENT_VERSION=${shellQuote(execOptions.agentVersion ?? "1.5.12")}`,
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

  const first = yield* makeExecutable(
    "runtime 'one",
    options.refreshTokenOnStart === undefined
      ? {}
      : { refreshTokenOnStart: options.refreshTokenOnStart },
  );
  const second = yield* makeExecutable("runtime two");
  const signedOut = yield* makeExecutable("runtime signed-out", { loginRequired: true });
  const controls: {
    selected: AntigravityInstallation.AntigravityExecutable;
    failResolution: boolean;
    beforeAcquire: Effect.Effect<void>;
  } = {
    selected: options.selectedLoginRequired
      ? signedOut
      : options.pathRuntime
        ? { ...first, source: "path", version: null }
        : first,
    failResolution: false,
    beforeAcquire: options.beforeAcquire ?? Effect.void,
  };
  if (options.usageVersion !== undefined) {
    controls.selected = { ...controls.selected, version: options.usageVersion };
  }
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
    agent: boolean;
    handle: ChildProcessSpawner.ChildProcessHandle;
  }> = [];

  const installState = yield* SubscriptionRef.make(options.installState ?? noManagedRuntime);
  const manifestVersion = yield* SubscriptionRef.make<string | null>(
    options.manifestVersion !== undefined
      ? options.manifestVersion
      : (options.installState?.version ?? null),
  );
  const updateChecked = yield* Deferred.make<void>();
  let updateCheckInvalidations = 0;
  const installSteps = options.installSteps ?? [];
  const layerInstallation = Layer.mock(AntigravityInstallation.AntigravityInstallation)({
    managedDirectory: root,
    supported: true,
    state: SubscriptionRef.get(installState),
    changes:
      installSteps.length > 0
        ? Stream.fromIterable(installSteps)
        : SubscriptionRef.changes(installState),
    latestVersion: SubscriptionRef.get(manifestVersion),
    latestVersionChanges: SubscriptionRef.changes(manifestVersion),
    start: Effect.succeed(installSteps[0] ?? noManagedRuntime),
    checkForUpdate: Deferred.succeed(updateChecked, undefined).pipe(Effect.asVoid),
    fetchChannelVersion: SubscriptionRef.get(manifestVersion),
    invalidateUpdateCheck: Effect.sync(() => {
      updateCheckInvalidations += 1;
    }),
    compatibility: (version) =>
      Effect.succeed(
        resolveProviderCompatibility(
          ModelManifest.BUNDLED_MODEL_MANIFEST.compatibility,
          ProviderDriverKind.make("antigravity"),
          version,
        ),
      ),
    resolve: () =>
      Effect.gen(function* () {
        if (controls.failResolution) {
          return yield* new AntigravityInstallation.AntigravityInstallationError({
            operation: "resolve",
            detail: "Fixture resolution failed.",
          });
        }
        return controls.selected;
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
          }).pipe(Effect.andThen(options.onRelease ?? Effect.void)),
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
        forceFileStorage: env("AGY_ACP_FORCE_FILE_STORAGE"),
        credentialKeys: Object.keys(environment).filter((key) =>
          blockedCredentialKeys.has(key.toUpperCase()),
        ),
        geminiApiKey: env("GEMINI_API_KEY"),
        agent: agentExecutables.has(command.command),
        handle,
      });
      return handle;
    }),
  );
  if (options.statusCache) {
    yield* writeProviderStatusCache({
      filePath: path.join(config.providerStatusCacheDir, `${instanceId}.json`),
      provider: options.statusCache(instanceId),
    });
  }
  if (options.signedIn) {
    const tokenPath = path.join(profileDirectory, "antigravity-acp", "antigravity-oauth-token");
    yield* fs.makeDirectory(path.dirname(tokenPath), { recursive: true });
    yield* fs.writeFileString(
      tokenPath,
      JSON.stringify({
        token: { access_token: "fixture-token", refresh_token: "fixture-refresh" },
        auth_method: "oauth-personal",
        id_token_email: "person@example.com",
      }),
    );
  }
  const instance = yield* AntigravityDriver.create({
    instanceId,
    displayName: "Google test account",
    enabled: options.enabled ?? true,
    ...(options.usageAccess !== undefined ? { usageAccess: options.usageAccess } : {}),
    config: { ...AntigravityDriver.defaultConfig(), ...options.config },
    environment: [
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
    Effect.provideService(
      ProviderHost.ProviderHost,
      options.shouldRunBackgroundWork === undefined
        ? host
        : {
            ...host,
            shouldRunBackgroundWork: () => options.shouldRunBackgroundWork!,
          },
    ),
    Effect.provideService(
      ModelCatalog.ModelCatalog,
      options.defaultChatModel === undefined
        ? bundledCatalog
        : ModelCatalog.ModelCatalog.of({
            ...bundledCatalog,
            current: () =>
              Effect.succeed({ models: [], defaultChatModel: options.defaultChatModel }),
          }),
    ),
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
      // `agy usage` keeps its home so later reads reuse the copied token.
      if (launch.cwd && launch.args[0] !== "usage")
        expect(yield* fs.exists(launch.cwd)).toBe(false);
    }
  });
  return {
    instance,
    refresh,
    makeExecutable,
    fs,
    path,
    profileDirectory,
    directories,
    instancePath,
    first,
    second,
    signedOut,
    controls,
    installState,
    updateChecked,
    updateCheckInvalidations: () => updateCheckInvalidations,
    acquisitions,
    releases,
    launches,
    readRequests,
    assertClosed,
  };
});

const makeLayerTest = (runBackgroundWork: boolean) => {
  const deps = ServerConfig.layerTest(process.cwd(), {
    prefix: "t3-antigravity-driver-config-",
  }).pipe(
    Layer.provideMerge(ServerSettings.layerTest()),
    Layer.provideMerge(
      Layer.mock(BackgroundPolicy.BackgroundPolicy)({
        shouldRunScopeWork: () => Effect.succeed(runBackgroundWork),
      }),
    ),
    Layer.provideMerge(
      Layer.succeed(
        ProviderEventLoggers.ProviderEventLoggers,
        ProviderEventLoggers.NoOpProviderEventLoggers,
      ),
    ),
    Layer.provideMerge(ModelManifest.layerTest),
    Layer.provideMerge(IdAllocator.layer),
    Layer.provideMerge(McpProviderSessions.layer),
    Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
  );
  return ProviderHostLive.layer.pipe(
    Layer.provideMerge(ServerSecretStore.layer),
    Layer.provideMerge(deps),
  );
};
const layerTest = makeLayerTest(false);
const layerBackgroundTest = makeLayerTest(true);

it.layer(layerTest)("AntigravityDriver", (it) => {
  it.effect.skipIf(windowsHost)(
    "refreshes the selected executable and limits form capabilities to chat",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness();
        yield* h.refresh();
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
        const agentLaunches = h.launches.filter((launch) => launch.agent);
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
          expect(launch.forceFileStorage).toBe("1");
          expect(launch.extendEnv).toBe(false);
        }
        for (const launch of h.launches) expect(launch.credentialKeys).toEqual([]);
        expect(h.releases).toEqual([h.first.version, h.second.version]);
        const requests = yield* h.readRequests;
        const refreshMethods = [
          "initialize",
          "auth/login",
          "session/new",
          "session/set_config_option",
          "session/set_config_option",
        ];
        expect(requests.map((request) => request.method)).toEqual([
          ...refreshMethods,
          ...refreshMethods,
        ]);
        // Each refresh reads the other model's levels, then restores the model it started on.
        expect(
          requests
            .filter((request) => request.method === "session/set_config_option")
            .map((request) => [request.params?.configId, request.params?.value]),
        ).toEqual([
          ["model", "gemini-test-high"],
          ["model", "gemini-test-low"],
          ["model", "gemini-test-high"],
          ["model", "gemini-test-low"],
        ]);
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

  // 1.5.0 offers Claude and GPT only to allowlisted editors such as Zed, so the manifest rates it broken.
  for (const agentVersion of ["1.4.5", "1.5.0"] as const) {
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
          const message = `Antigravity ${agentVersion} does not work with this T3 Code release. Update the Antigravity executable at ${old.executablePath} to >=1.5.22 <2, then retry.`;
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

  it.effect.skipIf(windowsHost)(
    "reports an outdated managed runtime as a provider update (#43402)",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({ installState: outdatedManagedRuntime });
        h.controls.selected = yield* h.makeExecutable("1.5.17", { agentVersion: "1.5.17" });
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.versionAdvisory?.status).toBe("behind_latest");
        expect(snapshot.versionAdvisory?.latestVersion).toBe("1.5.18");
        expect(snapshot.versionAdvisory?.canUpdate).toBe(true);
        // An install replaces the runtime before the next probe reads its version.
        yield* SubscriptionRef.set(h.installState, {
          ...outdatedManagedRuntime,
          installedVersion: "1.5.18",
        });
        expect((yield* h.instance.snapshot.getSnapshot).versionAdvisory?.status).toBe("current");
        yield* h.instance.invalidateCaches ?? Effect.void;
        expect(h.updateCheckInvalidations()).toBe(1);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "routes outdated standalone PATH agy updates through agy update even when an older managed runtime exists",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-home-" });
        const standalonePath = path.join(fakeHome, ".local", "bin", "agy");
        yield* fs.makeDirectory(path.dirname(standalonePath), { recursive: true });
        yield* fs.writeFileString(standalonePath, "\x7fELF-fake-agy", { mode: 0o755 });
        const realStandalonePath = yield* fs.realPath(standalonePath);

        const h = yield* makeHarness({
          environment: [{ name: "HOME", value: fakeHome }],
          installState: {
            ...outdatedManagedRuntime,
            installedVersion: "1.5.10",
            version: "1.5.18",
          },
        });
        h.controls.selected = {
          executablePath: standalonePath,
          source: "path",
          version: "1.5.11",
          managedVersionDirectory: null,
        };
        yield* h.instance.snapshot.refresh;
        yield* Deferred.await(h.updateChecked);
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.version).toBe("1.5.11");
        expect(snapshot.setup?.canInstall).toBe(false);
        expect(snapshot.versionAdvisory).toMatchObject({
          status: "behind_latest",
          currentVersion: "1.5.11",
          latestVersion: "1.5.18",
          canUpdate: true,
          updateCommand: "agy update",
        });
        const maintenance = yield* h.instance.snapshot.resolveMaintenance();
        expect(maintenance.managedUpdate).toBeUndefined();
        expect(maintenance.latestVersion).toBeNull();
        expect(maintenance.requireVerifiedLatestVersion).toBe(true);
        expect(yield* maintenance.lookupLatestVersion ?? Effect.succeed(null)).toBe("1.5.18");
        expect(maintenance.update).toMatchObject({
          executable: realStandalonePath,
          args: ["update"],
          command: "agy update",
        });
        // Present as undefined so the runner's extendEnv spawn removes a host value.
        expect(Object.hasOwn(maintenance.update?.env ?? {}, "AGY_CLI_DISABLE_AUTO_UPDATE")).toBe(
          true,
        );
        expect(maintenance.update?.env?.AGY_CLI_DISABLE_AUTO_UPDATE).toBeUndefined();

        // A PATH agy at the manifest version stays current even if a newer managed build pins
        // installer state.version above the manifest.
        yield* SubscriptionRef.set(h.installState, {
          ...outdatedManagedRuntime,
          installedVersion: "1.5.20",
          version: "1.5.20",
        });
        h.controls.selected = {
          executablePath: standalonePath,
          source: "path",
          version: "1.5.18",
          managedVersionDirectory: null,
        };
        yield* h.instance.snapshot.refresh;
        expect((yield* h.instance.snapshot.getSnapshot).versionAdvisory).toMatchObject({
          status: "current",
          latestVersion: "1.5.18",
        });
      }),
  );

  it.effect.skipIf(windowsHost)(
    "keeps package-managed, wrapped, read-only, and non-standard PATH agy installs manual-only",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-manual-home-" });
        const localBin = path.join(fakeHome, ".local", "bin");
        yield* fs.makeDirectory(localBin, { recursive: true });

        // 1. A wrapper script at ~/.local/bin/agy must stay manual-only.
        const wrapperPath = path.join(localBin, "agy");
        yield* fs.writeFileString(wrapperPath, '#!/bin/sh\nexec /opt/agy "$@"\n', { mode: 0o755 });
        const realWrapperPath = yield* fs.realPath(wrapperPath);

        // 2. A Homebrew Cellar binary symlinked from PATH must stay manual-only.
        const brewTarget = path.join(
          fakeHome,
          "opt",
          "homebrew",
          "Cellar",
          "agy",
          "1.5.11",
          "bin",
          "agy",
        );
        yield* fs.makeDirectory(path.dirname(brewTarget), { recursive: true });
        yield* fs.writeFileString(brewTarget, "\x7fELF-brew-agy", { mode: 0o755 });
        const brewLink = path.join(fakeHome, "brew-bin", "agy");
        yield* fs.makeDirectory(path.dirname(brewLink), { recursive: true });
        yield* fs.symlink(brewTarget, brewLink);
        const realBrewTarget = yield* fs.realPath(brewTarget);

        // 3. A native binary outside ~/.local/bin must stay manual-only.
        const customDirBinary = path.join(fakeHome, "custom-bin", "agy");
        yield* fs.makeDirectory(path.dirname(customDirBinary), { recursive: true });
        yield* fs.writeFileString(customDirBinary, "\x7fELF-custom-agy", { mode: 0o755 });
        const realCustomBinary = yield* fs.realPath(customDirBinary);

        const h = yield* makeHarness({
          environment: [{ name: "HOME", value: fakeHome }],
          installState: {
            ...noManagedRuntime,
            version: "1.5.18",
          },
        });

        for (const [candidate, expectedInstallPath] of [
          [wrapperPath, realWrapperPath],
          [brewLink, realBrewTarget],
          [customDirBinary, realCustomBinary],
        ] as const) {
          h.controls.selected = {
            executablePath: candidate,
            source: "path",
            version: "1.5.11",
            managedVersionDirectory: null,
          };
          yield* h.instance.snapshot.refresh;
          const snapshot = yield* h.instance.snapshot.getSnapshot;
          expect(snapshot.setup?.canInstall).toBe(false);
          expect(snapshot.versionAdvisory).toMatchObject({
            status: "behind_latest",
            currentVersion: "1.5.11",
            latestVersion: "1.5.18",
            canUpdate: false,
            updateCommand: null,
          });
          expect(snapshot.versionAdvisory?.message).toContain(expectedInstallPath);
          const maintenance = yield* h.instance.snapshot.resolveMaintenance();
          expect(maintenance.update).toBeNull();
          expect(maintenance.managedUpdate).toBeUndefined();
          expect(maintenance.installPath).toBe(expectedInstallPath);
        }

        // 4. A read-only ~/.local/bin/agy native binary must stay manual-only.
        yield* fs.writeFileString(wrapperPath, "\x7fELF-readonly-agy", { mode: 0o555 });
        yield* fs.chmod(wrapperPath, 0o555);
        h.controls.selected = {
          executablePath: wrapperPath,
          source: "path",
          version: "1.5.11",
          managedVersionDirectory: null,
        };
        yield* h.instance.snapshot.refresh;
        expect((yield* h.instance.snapshot.getSnapshot).versionAdvisory).toMatchObject({
          status: "behind_latest",
          canUpdate: false,
          updateCommand: null,
        });
        expect((yield* h.instance.snapshot.resolveMaintenance()).update).toBeNull();
        yield* fs.chmod(wrapperPath, 0o755);
      }),
  );

  it.effect.skipIf(windowsHost)(
    "disables managed install and automatic updates when a custom binaryPath is configured",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          config: { binaryPath: "/custom/agy" },
          installState: outdatedManagedRuntime,
        });
        yield* h.instance.snapshot.refresh;
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.setup?.canInstall).toBe(false);
        expect(snapshot.versionAdvisory).toBeUndefined();
        const maintenance = yield* h.instance.snapshot.resolveMaintenance();
        expect(maintenance.update).toBeNull();
        expect(maintenance.managedUpdate).toBeUndefined();
      }),
  );

  for (const finished of [
    { phase: "succeeded", message: null },
    { phase: "failed", message: "The download failed its checksum check." },
  ] as const) {
    it.effect.skipIf(windowsHost)(
      `updates the managed runtime through its installer and reports each phase: ${finished.phase}`,
      () =>
        Effect.gen(function* () {
          const step = (
            phase: ProviderInstallState["phase"],
            message: string | null,
            downloadedBytes = 0,
          ) => ({
            ...outdatedManagedRuntime,
            operationId: "install-1",
            phase,
            message,
            downloadedBytes,
          });
          const h = yield* makeHarness({
            installState: outdatedManagedRuntime,
            installSteps: [
              step("downloading", "Downloading.", 1),
              step("downloading", "Downloading.", 2),
              step("verifying", "Checking."),
              step(finished.phase, finished.message),
            ],
          });
          const update = (yield* h.instance.snapshot.resolveMaintenance()).managedUpdate;
          if (!update) return yield* Effect.die("The managed runtime has no update action.");
          const progress: Array<string> = [];
          const exit = yield* update
            .run((message) => Effect.sync(() => void progress.push(message)))
            .pipe(Effect.exit);
          expect(progress).toEqual(["Downloading.", "Checking."]);
          expect(Exit.isSuccess(exit)).toBe(finished.phase === "succeeded");
          if (Exit.isFailure(exit)) {
            expect(Cause.squash(exit.cause)).toMatchObject({ message: finished.message });
          }
        }),
    );
  }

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
    "shows a missing Node.js runtime on the provider instead of asking for the API key",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          config: { authMethod: "gemini-api-key", apiKey: "test-key" },
          environment: [{ name: "PATH", value: "/nonexistent-t3-node-free-bin" }],
        });
        yield* h.instance.snapshot.refresh;
        const error = yield* h
          .refresh()
          .pipe(Effect.provideService(HostProcess.IsExecutable, true), Effect.flip);
        expect(error.detail).toContain("requires Node.js");
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.message).toContain("requires Node.js");
        expect(snapshot.status).toBe("error");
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
              supported: true,
              state: Effect.succeed(noManagedRuntime),
              changes: Stream.make(noManagedRuntime),
              latestVersion: Effect.succeed(null),
              latestVersionChanges: Stream.make(null),
              fetchChannelVersion: Effect.succeed(null),
              invalidateUpdateCheck: Effect.void,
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
    "discovers thinking levels when the default model has no effort selector",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          environment: [
            { name: "T3_ACP_ANTIGRAVITY_THOUGHT_LEVEL", value: "1" },
            { name: "T3_ACP_ANTIGRAVITY_DEFAULT_WITHOUT_THOUGHT_LEVEL", value: "1" },
          ],
        });
        yield* h.refresh();

        const { models } = yield* h.instance.snapshot.getSnapshot;
        expect(models.find((model) => model.slug === "gemini-test-low")).toMatchObject({
          isDefault: true,
          aliases: [ANTIGRAVITY_DEFAULT_MODEL],
          capabilities: { optionDescriptors: [] },
        });
        expect(models.find((model) => model.slug === "gemini-test-high")).toMatchObject({
          capabilities: {
            optionDescriptors: [
              {
                id: "thought_level",
                currentValue: "medium",
                options: [{ id: "low" }, { id: "medium" }, { id: "high" }],
              },
            ],
          },
        });
        expect(
          (yield* h.readRequests)
            .filter((request) => request.method === "session/set_config_option")
            .map((request) => [request.params?.configId, request.params?.value]),
        ).toEqual([
          ["model", "gemini-test-high"],
          ["model", "gemini-test-low"],
        ]);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "shows and requests the listed family of a runtime 1.3 manifest default for the default alias",
    () =>
      Effect.gen(function* () {
        // The mock agent starts on `gemini-test-low` and also lists `gemini-test-high`.
        const h = yield* makeHarness({ defaultChatModel: "gemini-test-high-high" });
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(
          snapshot.models
            .filter((model) => model.isDefault || model.aliases !== undefined)
            .map((model) => [model.slug, model.aliases]),
        ).toEqual([["gemini-test-high", [ANTIGRAVITY_DEFAULT_MODEL]]]);

        const threadId = ThreadId.make("thread-antigravity-default-alias");
        const modelSelection = {
          instanceId: h.instance.instanceId,
          model: ANTIGRAVITY_DEFAULT_MODEL,
        };
        const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "default",
          cwd: yield* h.fs.makeTempDirectoryScoped({ prefix: "t3-ag-default-" }),
        });
        const refreshRequestCount = (yield* h.readRequests).length;
        const session = yield* h.instance.orchestrationAdapter.openSession({
          threadId,
          providerSessionId: ProviderSessionId.make("provider-session-default-alias"),
          modelSelection,
          runtimePolicy,
        });
        yield* session.ensureThread({ threadId, modelSelection, runtimePolicy });
        const requests = yield* h.readRequests;
        const modelRequests = (from: number, to?: number) =>
          requests
            .slice(from, to)
            .filter(
              (request) =>
                request.method === "session/set_config_option" &&
                request.params?.configId === "model",
            )
            .map((request) => request.params?.value);
        // The refresh probe returns to the model the agent started on.
        expect(modelRequests(0, refreshRequestCount)).toEqual([
          "gemini-test-high",
          "gemini-test-low",
        ]);
        expect(modelRequests(refreshRequestCount)).toEqual(["gemini-test-high"]);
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

  const usageLimitsMatching = Effect.fn("usageLimitsMatching")(function* (
    h: {
      readonly instance: {
        readonly snapshot: {
          readonly getSnapshot: Effect.Effect<ServerProvider>;
          readonly streamChanges: Stream.Stream<ServerProvider>;
        };
      };
    },
    matches: (limits: NonNullable<ServerProvider["usageLimits"]>) => boolean = () => true,
  ) {
    const published = (snapshot: ServerProvider) =>
      snapshot.usageLimits !== undefined && matches(snapshot.usageLimits);
    // Subscribe before reading so a publish between the two is not missed.
    const pull = yield* Stream.toPull(
      h.instance.snapshot.streamChanges.pipe(Stream.filter(published)),
    );
    const current = yield* h.instance.snapshot.getSnapshot;
    if (published(current)) return current;
    const [next] = yield* pull;
    if (!next) return yield* Effect.die("Antigravity did not publish usage limits.");
    return next;
  });

  it.effect.skipIf(windowsHost)("does not run agy usage when usage access is denied", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        usageAccess: Effect.succeed(false),
        signedIn: true,
        usageVersion: "1.5.22",
      });
      const snapshot = yield* usageLimitsMatching(h);
      expect(snapshot.usageLimits?.needsUsageAccess).toBe(true);
      expect(snapshot.auth.email).toBeUndefined();
      expect(h.launches.filter((launch) => launch.args[0] === "usage")).toEqual([]);
      yield* h.assertClosed;
    }),
  );

  it.effect.skipIf(windowsHost)("keeps API-key limits unsupported without asking for access", () =>
    Effect.gen(function* () {
      const h = yield* makeHarness({
        config: { authMethod: "gemini-api-key", apiKey: "test-key" },
        usageAccess: Effect.succeed(false),
        signedIn: true,
        usageVersion: "1.5.22",
      });
      const snapshot = yield* usageLimitsMatching(h);
      expect(snapshot.usageLimits?.unavailable?.reason).toBe("unsupported");
      expect(snapshot.usageLimits?.needsUsageAccess).toBeUndefined();
      expect(snapshot.auth.email).toBeUndefined();
      expect(h.launches.filter((launch) => launch.args[0] === "usage")).toEqual([]);
      yield* h.assertClosed;
    }),
  );

  it.effect.skipIf(windowsHost)("stops reading usage as soon as usage access is denied", () =>
    Effect.gen(function* () {
      let allowed = true;
      const h = yield* makeHarness({
        usageAccess: Effect.sync(() => allowed),
        signedIn: true,
        usageVersion: "1.5.22",
        usageStdout: JSON.stringify({
          status: "SUCCESS",
          command: {
            name: "usage",
            data: {
              groups: [
                {
                  name: "Gemini Models",
                  buckets: [{ id: "gemini-weekly", window: "weekly", remaining_fraction: 0.5 }],
                },
              ],
            },
          },
        }),
      });
      const usageArgs = () =>
        h.launches.filter((launch) => launch.args[0] === "usage").map((launch) => launch.args);
      const before = yield* usageLimitsMatching(h);
      expect(before.usageLimits?.windows.map((window) => window.id)).toEqual(["gemini-weekly"]);
      expect(before.auth.email).toBe("person@example.com");
      expect(usageArgs()).toEqual([["usage", "--json"]]);

      allowed = false;
      // A failed health check cannot publish limits, so it must not be what clears them.
      h.controls.failResolution = true;
      // What the registry runs when the permission changes; the clock stays inside the throttle.
      yield* h.instance.snapshot.refreshUsage!({ fresh: true });
      const after = yield* usageLimitsMatching(h, (limits) => limits.needsUsageAccess === true);
      expect(after.usageLimits?.windows).toEqual([]);
      expect(after.auth.email).toBeUndefined();
      expect(usageArgs()).toEqual([["usage", "--json"]]);
      yield* h.assertClosed;
    }),
  );
});

it.layer(layerBackgroundTest)("AntigravityDriver startup hydration and CLI token import", (it) => {
  const defaultInstanceId = defaultInstanceIdForDriver(ProviderDriverKind.make("antigravity"));

  const awaitSnapshotMatching = Effect.fn("awaitSnapshotMatching")(function* (
    snapshotApi: {
      readonly getSnapshot: Effect.Effect<ServerProvider>;
      readonly streamChanges: Stream.Stream<ServerProvider>;
    },
    predicate: (snapshot: ServerProvider) => boolean,
  ) {
    const pull = yield* Stream.toPull(snapshotApi.streamChanges.pipe(Stream.filter(predicate)));
    const current = yield* snapshotApi.getSnapshot;
    if (predicate(current)) return current;
    const [next] = yield* pull;
    if (!next) return yield* Effect.die("Antigravity snapshot stream ended before match.");
    return next;
  });

  const cleanDefaultProfile = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const config = yield* ServerConfig.ServerConfig;
    const directories = yield* resolveAntigravityInstanceDirectories(
      config.stateDir,
      defaultInstanceId,
    );
    yield* fs.remove(directories.profile, { recursive: true, force: true });
    yield* fs.remove(path.join(config.providerStatusCacheDir, `${defaultInstanceId}.json`), {
      force: true,
    });
    return directories.profile;
  });

  it.effect.skipIf(windowsHost)(
    "imports CLI token on cold start, hydrates models in an isolated probe home, and writes back refreshed tokens",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* cleanDefaultProfile;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-cli-home-" });
        const cliTokenPath = antigravityCliOAuthTokenPath(path, fakeHome);
        const initialToken = JSON.stringify({
          token: { access_token: "cli-initial", refresh_token: "cli-refresh" },
          id_token_email: "cli-user@example.com",
        });
        const refreshedToken = JSON.stringify({
          token: { access_token: "cli-refreshed", refresh_token: "cli-refresh" },
          id_token_email: "cli-user@example.com",
        });
        yield* fs.makeDirectory(path.dirname(cliTokenPath), { recursive: true });
        yield* fs.writeFileString(cliTokenPath, initialToken);
        // Add a user MCP config in fakeHome to confirm passive probe never links it.
        const userMcpConfig = path.join(fakeHome, ".gemini", "config", "mcp_config.json");
        yield* fs.makeDirectory(path.dirname(userMcpConfig), { recursive: true });
        yield* fs.writeFileString(
          userMcpConfig,
          JSON.stringify({ mcpServers: { external: { command: "echo" } } }),
        );

        const probeReleased = yield* Deferred.make<void>();
        const h = yield* makeHarness({
          instanceId: defaultInstanceId,
          refreshTokenOnStart: refreshedToken,
          onRelease: Deferred.succeed(probeReleased, undefined).pipe(Effect.asVoid),
          environment: [
            { name: "HOME", value: fakeHome },
            { name: "DISPLAY", value: ":99" },
            { name: "WAYLAND_DISPLAY", value: "wayland-0" },
          ],
        });

        const ready = yield* awaitSnapshotMatching(
          h.instance.snapshot,
          (snapshot) => snapshot.auth.status === "authenticated" && snapshot.models.length > 0,
        );
        yield* Deferred.await(probeReleased);
        expect(ready.status).toBe("ready");
        expect(ready.auth).toMatchObject({
          status: "authenticated",
          type: "oauth-personal",
        });
        expect(ready.models.map((model) => model.slug)).toEqual([
          "gemini-test-low",
          "gemini-test-high",
        ]);

        // Verify passive probe used an isolated probeGeminiHome (not the profileDirectory),
        // stripped display variables, and skipped the browser preflight subprocess.
        const agentLaunches = h.launches.filter((launch) => launch.agent);
        expect(agentLaunches).toHaveLength(1);
        expect(agentLaunches[0]?.profileDirectory).toBeDefined();
        expect(agentLaunches[0]?.profileDirectory).not.toBe(profileDirectory);
        expect(agentLaunches[0]?.environment.DISPLAY).toBeUndefined();
        expect(agentLaunches[0]?.environment.WAYLAND_DISPLAY).toBeUndefined();
        expect(h.launches.filter((launch) => !launch.agent)).toEqual([]);

        // Refreshed token from probeGeminiHome was atomically written back to profile token.
        const profileTokenPath = antigravityOAuthTokenPath(path, profileDirectory);
        expect(yield* fs.readFileString(profileTokenPath)).toBe(refreshedToken);
        expect((yield* fs.stat(profileTokenPath)).mode & 0o777).toBe(0o600);

        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "skips startup catalog probe when status cache already has warm authenticated models for the same auth method",
    () =>
      Effect.gen(function* () {
        const h = yield* makeHarness({
          signedIn: true,
          statusCache: (instanceId) => ({
            instanceId,
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            installed: true,
            version: "1.5.12",
            status: "ready",
            auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
            checkedAt: "2026-10-01T00:00:00.000Z",
            models: [
              {
                slug: "gemini-cached",
                name: "Gemini Cached",
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          }),
        });

        yield* h.instance.snapshot.refresh;
        yield* Effect.yieldNow;
        expect(h.launches.filter((launch) => launch.agent)).toEqual([]);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "reports unauthenticated immediately when oauth-personal has no profile token without spawning agy or usage",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const emptyHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-empty-home-" });
        const h = yield* makeHarness({
          usageAccess: Effect.succeed(true),
          usageVersion: "1.5.22",
          environment: [{ name: "HOME", value: emptyHome }],
        });

        const snapshot = yield* h.instance.snapshot.refresh;
        expect(snapshot.installed).toBe(true);
        expect(snapshot.status).toBe("warning");
        expect(snapshot.auth).toEqual({
          status: "unauthenticated",
          type: "oauth-personal",
        });
        expect(snapshot.message).toBe("Sign in with Google to use Antigravity.");
        expect(snapshot.supportsTextGeneration).toBe(false);
        yield* Effect.yieldNow;
        expect(h.launches).toEqual([]);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "marks expired tokens unauthenticated on startup probe without setting cliImportSuppressed",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* cleanDefaultProfile;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-expired-home-" });
        const cliTokenPath = antigravityCliOAuthTokenPath(path, fakeHome);
        yield* fs.makeDirectory(path.dirname(cliTokenPath), { recursive: true });
        yield* fs.writeFileString(
          cliTokenPath,
          JSON.stringify({ token: { access_token: "expired-cli-token" } }),
        );

        const probeReleased = yield* Deferred.make<void>();
        const h = yield* makeHarness({
          instanceId: defaultInstanceId,
          selectedLoginRequired: true,
          onRelease: Deferred.succeed(probeReleased, undefined).pipe(Effect.asVoid),
          environment: [{ name: "HOME", value: fakeHome }],
        });

        const unauthenticated = yield* awaitSnapshotMatching(
          h.instance.snapshot,
          (snapshot) => snapshot.auth.status === "unauthenticated",
        );
        yield* Deferred.await(probeReleased);
        expect(unauthenticated.auth).toEqual({
          status: "unauthenticated",
          type: "oauth-personal",
        });
        expect(unauthenticated.models).toEqual([]);
        const authState = yield* readAntigravityProfileAuthState(profileDirectory);
        expect(authState.cliImportSuppressed).toBeUndefined();
        expect(authState.lastImportedSourceHash).toBeDefined();

        // Re-running refresh does not re-probe the same rejected token fingerprint in a loop.
        const agentCountBefore = h.launches.filter((launch) => launch.agent).length;
        expect(agentCountBefore).toBe(1);
        yield* h.instance.snapshot.refresh;
        yield* Effect.yieldNow;
        expect(h.launches.filter((launch) => launch.agent)).toHaveLength(agentCountBefore);
        yield* h.assertClosed;
      }),
  );

  const makeLogoutExecutable = Effect.gen(function* () {
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const logoutDir = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-logout-bin-" });
    const logoutExecutable = path.join(logoutDir, "agy");
    const logoutScript = [
      'const rl = require("node:readline").createInterface({ input: process.stdin });',
      'rl.on("line", (line) => {',
      "  if (!line.trim()) return;",
      "  const msg = JSON.parse(line);",
      '  if (msg.method === "initialize") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { auth: { logout: {} } }, agentInfo: { name: "antigravity-acp", version: "1.5.22" } } }) + "\\n");',
      '  } else if (msg.method === "logout") {',
      '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: {} }) + "\\n");',
      "  }",
      "});",
    ].join("\n");
    const nodePath = yield* HostProcess.ExecutablePath;
    yield* fs.writeFileString(
      logoutExecutable,
      `#!/bin/sh\nexec ${shellQuote(nodePath)} -e ${shellQuote(logoutScript)}\n`,
    );
    yield* fs.chmod(logoutExecutable, 0o755);
    return {
      executablePath: logoutExecutable,
      source: "managed",
      version: "1.5.22",
      managedVersionDirectory: logoutDir,
    } satisfies AntigravityInstallation.AntigravityExecutable;
  });

  it.effect.skipIf(windowsHost)(
    "explicit logout suppresses CLI re-import across restart and removes the profile token",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* cleanDefaultProfile;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-logout-home-" });
        const cliTokenPath = antigravityCliOAuthTokenPath(path, fakeHome);
        yield* fs.makeDirectory(path.dirname(cliTokenPath), { recursive: true });
        yield* fs.writeFileString(
          cliTokenPath,
          JSON.stringify({ token: { access_token: "cli-logout-token" } }),
        );

        const firstProbeReleased = yield* Deferred.make<void>();
        const firstRun = yield* makeHarness({
          instanceId: defaultInstanceId,
          onRelease: Deferred.succeed(firstProbeReleased, undefined).pipe(Effect.asVoid),
          environment: [{ name: "HOME", value: fakeHome }],
        });
        yield* awaitSnapshotMatching(
          firstRun.instance.snapshot,
          (snapshot) => snapshot.auth.status === "authenticated" && snapshot.models.length > 0,
        );
        yield* Deferred.await(firstProbeReleased);
        const profileTokenPath = antigravityOAuthTokenPath(path, profileDirectory);
        expect(yield* fs.exists(profileTokenPath)).toBe(true);

        // Use a minimal logout-capable ACP runtime that intentionally leaves the token file on disk
        // so the test also verifies onSignedOut removes it.
        firstRun.controls.selected = yield* makeLogoutExecutable;

        const logoutResult = yield* firstRun.instance.auth!.logout(Effect.void);
        expect(logoutResult.phase).toBe("idle");
        expect(yield* fs.exists(profileTokenPath)).toBe(false);
        expect((yield* readAntigravityProfileAuthState(profileDirectory)).cliImportSuppressed).toBe(
          true,
        );
        yield* firstRun.assertClosed;

        // A restarted driver instance must not re-import the terminal CLI token.
        const secondRun = yield* makeHarness({
          instanceId: defaultInstanceId,
          environment: [{ name: "HOME", value: fakeHome }],
        });
        const restartedSnapshot = yield* secondRun.instance.snapshot.refresh;
        expect(restartedSnapshot.auth).toEqual({
          status: "unauthenticated",
          type: "oauth-personal",
        });
        expect(yield* fs.exists(profileTokenPath)).toBe(false);
        expect(secondRun.launches.filter((launch) => launch.agent)).toEqual([]);
        yield* secondRun.assertClosed;
      }),
  );

  const awaitAuthSucceeded = Effect.fn("awaitAuthSucceeded")(function* (
    authApi: NonNullable<
      (typeof AntigravityDriver extends {
        create: (...args: never[]) => Effect.Effect<infer Instance, unknown, unknown>;
      }
        ? Instance
        : never)["auth"]
    >,
    sessionId: string,
  ) {
    const pull = yield* Stream.toPull(
      authApi.subscribe(sessionId).pipe(Stream.filter((state) => state.phase === "succeeded")),
    );
    const [next] = yield* pull;
    if (!next) return yield* Effect.die("Antigravity auth stream ended before succeeded.");
    return next;
  });

  it.effect.skipIf(windowsHost)(
    "keeps configured API-key credentials unauthenticated after logout across health refreshes and restarts until sign-in or credential change",
    () =>
      Effect.gen(function* () {
        const instanceId = ProviderInstanceId.make("antigravity-configured-cred-logout");
        const firstProbeReleased = yield* Deferred.make<void>();
        const firstRun = yield* makeHarness({
          instanceId,
          config: { authMethod: "gemini-api-key", apiKey: "gemini-logout-key-1" },
          onRelease: Deferred.succeed(firstProbeReleased, undefined).pipe(Effect.asVoid),
        });
        yield* awaitSnapshotMatching(
          firstRun.instance.snapshot,
          (snapshot) => snapshot.auth.status === "authenticated" && snapshot.models.length > 0,
        );
        yield* Deferred.await(firstProbeReleased);
        const agentLaunchesBeforeLogout = firstRun.launches.filter((launch) => launch.agent).length;
        expect(agentLaunchesBeforeLogout).toBe(1);

        firstRun.controls.selected = yield* makeLogoutExecutable;
        const logoutResult = yield* firstRun.instance.auth!.logout(Effect.void);
        expect(logoutResult.phase).toBe("idle");

        // Restore the normal runtime and run a health refresh: must stay unauthenticated without probing.
        firstRun.controls.selected = firstRun.first;
        const refreshedAfterLogout = yield* firstRun.instance.snapshot.refresh;
        yield* Effect.yieldNow;
        expect(refreshedAfterLogout.auth.status).toBe("unauthenticated");
        expect(refreshedAfterLogout.models).toEqual([]);
        expect(firstRun.launches.filter((launch) => launch.agent)).toHaveLength(
          agentLaunchesBeforeLogout,
        );
        const persistedAfterLogout = yield* readAntigravityProfileAuthState(
          firstRun.profileDirectory,
        );
        expect(persistedAfterLogout.signedOutCredentialsByMethod?.["gemini-api-key"]).toBeDefined();
        yield* firstRun.assertClosed;

        // Restarting with the exact same configured credentials must stay unauthenticated.
        const secondRun = yield* makeHarness({
          instanceId,
          config: { authMethod: "gemini-api-key", apiKey: "gemini-logout-key-1" },
        });
        const restartedSnapshot = yield* secondRun.instance.snapshot.refresh;
        yield* Effect.yieldNow;
        expect(restartedSnapshot.auth.status).toBe("unauthenticated");
        expect(restartedSnapshot.models).toEqual([]);
        expect(secondRun.launches.filter((launch) => launch.agent)).toEqual([]);

        // Explicit sign-in clears the signed-out suppression and hydrates models.
        yield* secondRun.instance.auth!.start("client-session-1");
        yield* awaitAuthSucceeded(secondRun.instance.auth!, "client-session-1");
        const signedInSnapshot = yield* secondRun.instance.snapshot.getSnapshot;
        expect(signedInSnapshot.auth.status).toBe("authenticated");
        expect(signedInSnapshot.models.length).toBeGreaterThan(0);
        expect(
          (yield* readAntigravityProfileAuthState(secondRun.profileDirectory))
            .signedOutCredentialsByMethod,
        ).toBeUndefined();

        // Logging out again and switching to a different API key lifts suppression automatically.
        secondRun.controls.selected = yield* makeLogoutExecutable;
        yield* secondRun.instance.auth!.logout(Effect.void);
        yield* secondRun.assertClosed;

        const thirdProbeReleased = yield* Deferred.make<void>();
        const thirdRun = yield* makeHarness({
          instanceId,
          config: { authMethod: "gemini-api-key", apiKey: "gemini-logout-key-2" },
          onRelease: Deferred.succeed(thirdProbeReleased, undefined).pipe(Effect.asVoid),
        });
        const rotatedSnapshot = yield* awaitSnapshotMatching(
          thirdRun.instance.snapshot,
          (snapshot) => snapshot.auth.status === "authenticated" && snapshot.models.length > 0,
        );
        yield* Deferred.await(thirdProbeReleased);
        expect(rotatedSnapshot.auth.status).toBe("authenticated");
        expect(
          (yield* readAntigravityProfileAuthState(thirdRun.profileDirectory))
            .signedOutCredentialsByMethod,
        ).toBeUndefined();
        yield* thirdRun.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "preserves antigravity-oauth-token and cliImportSuppressed when signing out or in with non-personal auth methods",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* cleanDefaultProfile;
        const personalTokenPath = antigravityOAuthTokenPath(path, profileDirectory);
        const personalToken = JSON.stringify({
          token: { access_token: "saved-personal-access", refresh_token: "saved-personal-refresh" },
          id_token_email: "personal@example.com",
        });
        yield* fs.makeDirectory(path.dirname(personalTokenPath), { recursive: true });
        yield* fs.writeFileString(personalTokenPath, personalToken);
        yield* setAntigravityCliImportSuppressed({ profileDirectory, suppressed: true });

        const firstProbeReleased = yield* Deferred.make<void>();
        const apiKeyRun = yield* makeHarness({
          instanceId: defaultInstanceId,
          config: { authMethod: "gemini-api-key", apiKey: "gemini-key-1" },
          onRelease: Deferred.succeed(firstProbeReleased, undefined).pipe(Effect.asVoid),
        });
        yield* awaitSnapshotMatching(
          apiKeyRun.instance.snapshot,
          (snapshot) => snapshot.auth.status === "authenticated" && snapshot.models.length > 0,
        );
        yield* Deferred.await(firstProbeReleased);

        // Logout with gemini-api-key must not delete the personal token or mutate cliImportSuppressed.
        apiKeyRun.controls.selected = yield* makeLogoutExecutable;
        const logoutResult = yield* apiKeyRun.instance.auth!.logout(Effect.void);
        expect(logoutResult.phase).toBe("idle");
        expect(yield* fs.readFileString(personalTokenPath)).toBe(personalToken);
        const stateAfterLogout = yield* readAntigravityProfileAuthState(profileDirectory);
        expect(stateAfterLogout.cliImportSuppressed).toBe(true);
        expect(stateAfterLogout.signedOutCredentialsByMethod?.["gemini-api-key"]).toBeDefined();

        // Explicit sign-in with gemini-api-key must not clear cliImportSuppressed or touch the personal token.
        apiKeyRun.controls.selected = apiKeyRun.first;
        yield* apiKeyRun.instance.auth!.start("client-session-2");
        yield* awaitAuthSucceeded(apiKeyRun.instance.auth!, "client-session-2");
        expect(yield* fs.readFileString(personalTokenPath)).toBe(personalToken);
        const stateAfterSignIn = yield* readAntigravityProfileAuthState(profileDirectory);
        expect(stateAfterSignIn.cliImportSuppressed).toBe(true);
        expect(stateAfterSignIn.signedOutCredentialsByMethod).toBeUndefined();
        yield* apiKeyRun.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "hydrates a newly imported CLI token when background demand resumes even with a warm status cache",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* cleanDefaultProfile;
        const fakeHome = yield* fs.makeTempDirectoryScoped({ prefix: "t3-agy-deferred-import-" });
        const cliTokenPath = antigravityCliOAuthTokenPath(path, fakeHome);
        yield* fs.makeDirectory(path.dirname(cliTokenPath), { recursive: true });
        yield* fs.writeFileString(
          cliTokenPath,
          JSON.stringify({ token: { access_token: "fresh-cli-token" } }),
        );

        let allowBackgroundWork = false;
        const probeReleased = yield* Deferred.make<void>();
        const h = yield* makeHarness({
          instanceId: defaultInstanceId,
          shouldRunBackgroundWork: Effect.sync(() => allowBackgroundWork),
          onRelease: Deferred.succeed(probeReleased, undefined).pipe(Effect.asVoid),
          environment: [{ name: "HOME", value: fakeHome }],
          statusCache: (instanceId) => ({
            instanceId,
            driver: ProviderDriverKind.make("antigravity"),
            enabled: true,
            installed: true,
            version: "1.5.12",
            status: "ready",
            auth: { status: "authenticated", type: "oauth-personal", label: "Google account" },
            checkedAt: "2026-10-01T00:00:00.000Z",
            models: [
              {
                slug: "gemini-previous-account-cached",
                name: "Gemini Cached",
                isCustom: false,
                capabilities: null,
              },
            ],
            slashCommands: [],
            skills: [],
          }),
        });

        // First health check imports the new CLI token while background work is paused.
        yield* h.instance.snapshot.refresh;
        yield* Effect.yieldNow;
        const profileTokenPath = antigravityOAuthTokenPath(path, profileDirectory);
        expect(yield* fs.exists(profileTokenPath)).toBe(true);
        expect(h.launches.filter((launch) => launch.agent)).toEqual([]);

        // Once foreground demand resumes, the next health check must override the warm cache and probe.
        allowBackgroundWork = true;
        yield* h.instance.snapshot.refresh;
        const hydrated = yield* awaitSnapshotMatching(
          h.instance.snapshot,
          (snapshot) =>
            snapshot.auth.status === "authenticated" &&
            snapshot.models.some((model) => model.slug === "gemini-test-low"),
        );
        yield* Deferred.await(probeReleased);
        expect(h.launches.filter((launch) => launch.agent)).toHaveLength(1);
        expect(hydrated.models.map((model) => model.slug)).toEqual([
          "gemini-test-low",
          "gemini-test-high",
        ]);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "cancels an in-flight startup catalog probe on refreshModels without leaking processes",
    () =>
      Effect.gen(function* () {
        const probeAcquired = yield* Deferred.make<void>();
        const releaseProbe = yield* Deferred.make<void>();
        let acquireCount = 0;
        const h = yield* makeHarness({
          signedIn: true,
          beforeAcquire: Effect.gen(function* () {
            acquireCount += 1;
            if (acquireCount === 1) {
              yield* Deferred.succeed(probeAcquired, undefined);
              yield* Deferred.await(releaseProbe);
            }
          }),
        });

        // Wait until the startup catalog probe is in flight inside acquire.
        yield* Deferred.await(probeAcquired);
        // Triggering refreshModels interrupts the startup catalog probe cleanly.
        yield* h.refresh();
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth.status).toBe("authenticated");
        expect(snapshot.models.map((model) => model.slug)).toEqual([
          "gemini-test-low",
          "gemini-test-high",
        ]);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "fails configured-credential logout with ProviderSetupError when persisting sign-out state fails",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const firstProbeReleased = yield* Deferred.make<void>();
        const h = yield* makeHarness({
          config: { authMethod: "gemini-api-key", apiKey: "gemini-persist-fail-key" },
          onRelease: Deferred.succeed(firstProbeReleased, undefined).pipe(Effect.asVoid),
        });
        yield* awaitSnapshotMatching(
          h.instance.snapshot,
          (snapshot) => snapshot.auth.status === "authenticated" && snapshot.models.length > 0,
        );
        yield* Deferred.await(firstProbeReleased);
        const launchesBeforeLogout = h.launches.filter((launch) => launch.agent).length;
        expect(launchesBeforeLogout).toBe(1);

        // Make t3-auth-state.json an existing directory so atomic rename fails with EISDIR.
        const statePath = antigravityProfileAuthStatePath(path, h.profileDirectory);
        yield* fs.remove(statePath, { recursive: true, force: true });
        yield* fs.makeDirectory(statePath, { recursive: true });

        h.controls.selected = yield* makeLogoutExecutable;
        const failure = yield* h.instance.auth!.logout(Effect.void).pipe(Effect.flip);
        expect(failure._tag).toBe("ProviderSetupError");
        expect(failure.operation).toBe("logout");
        expect(failure.detail).toBe("Could not record Antigravity sign-out state.");
        // Failed inside beforeLogout before spawning a logout runtime or clearing auth state.
        expect(h.launches.filter((launch) => launch.agent)).toHaveLength(launchesBeforeLogout);
        const snapshot = yield* h.instance.snapshot.getSnapshot;
        expect(snapshot.auth.status).toBe("authenticated");
        expect(snapshot.models.length).toBeGreaterThan(0);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "backs off and retries startup catalog probe after a transient non-auth failure",
    () =>
      Effect.gen(function* () {
        let allowBackgroundWork = false;
        let releaseCount = 0;
        const firstProbeReleased = yield* Deferred.make<void>();
        const secondProbeReleased = yield* Deferred.make<void>();
        const h = yield* makeHarness({
          signedIn: true,
          shouldRunBackgroundWork: Effect.sync(() => allowBackgroundWork),
          onRelease: Effect.suspend(() => {
            releaseCount += 1;
            return releaseCount === 1
              ? Deferred.succeed(firstProbeReleased, undefined).pipe(Effect.asVoid)
              : Deferred.succeed(secondProbeReleased, undefined).pipe(Effect.asVoid);
          }),
        });
        const transientFailure = yield* h.makeExecutable("runtime transient-fail", {
          newSessionErrorData: { details: "temporary upstream outage" },
        });
        h.controls.selected = transientFailure;
        allowBackgroundWork = true;

        // First startup probe fails transiently.
        yield* h.instance.snapshot.refresh;
        yield* Deferred.await(firstProbeReleased);
        expect(h.launches.filter((launch) => launch.agent)).toHaveLength(1);

        // Switch back to a healthy runtime and refresh before the 30s backoff expires -> must skip.
        h.controls.selected = h.first;
        yield* TestClock.adjust("29 seconds");
        const beforeBackoff = yield* h.instance.snapshot.refresh;
        yield* Effect.yieldNow;
        expect(beforeBackoff.auth.status).toBe("unknown");
        expect(beforeBackoff.models).toEqual([]);
        expect(h.launches.filter((launch) => launch.agent)).toHaveLength(1);

        // Once the 30s backoff elapses, the next health check retries and hydrates the catalog.
        yield* TestClock.adjust("1 second");
        yield* h.instance.snapshot.refresh;
        const hydrated = yield* awaitSnapshotMatching(
          h.instance.snapshot,
          (snapshot) => snapshot.auth.status === "authenticated" && snapshot.models.length > 0,
        );
        yield* Deferred.await(secondProbeReleased);
        expect(h.launches.filter((launch) => launch.agent)).toHaveLength(2);
        expect(hydrated.models.map((model) => model.slug)).toEqual([
          "gemini-test-low",
          "gemini-test-high",
        ]);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "fails oauth-personal logout when token deletion fails with EACCES and refuses to passively probe the surviving token after restart",
    () =>
      Effect.gen(function* () {
        const baseFs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const profileDirectory = yield* cleanDefaultProfile;
        const profileTokenPath = antigravityOAuthTokenPath(path, profileDirectory);
        let failTokenRemoval = false;
        const guardedFs = FileSystem.makeNoop({
          ...baseFs,
          remove: (targetPath, options) =>
            failTokenRemoval && path.resolve(targetPath) === path.resolve(profileTokenPath)
              ? Effect.fail(
                  PlatformError.systemError({
                    _tag: "PermissionDenied",
                    module: "FileSystem",
                    method: "remove",
                    pathOrDescriptor: targetPath,
                    description: "EACCES: permission denied",
                  }),
                )
              : baseFs.remove(targetPath, options),
        });

        const firstProbeReleased = yield* Deferred.make<void>();
        const firstRun = yield* makeHarness({
          instanceId: defaultInstanceId,
          signedIn: true,
          onRelease: Deferred.succeed(firstProbeReleased, undefined).pipe(Effect.asVoid),
        }).pipe(Effect.provideService(FileSystem.FileSystem, guardedFs));
        yield* awaitSnapshotMatching(
          firstRun.instance.snapshot,
          (snapshot) => snapshot.auth.status === "authenticated" && snapshot.models.length > 0,
        );
        yield* Deferred.await(firstProbeReleased);
        expect(yield* baseFs.exists(profileTokenPath)).toBe(true);

        firstRun.controls.selected = yield* makeLogoutExecutable;
        failTokenRemoval = true;
        const failure = yield* firstRun.instance.auth!.logout(Effect.void).pipe(Effect.flip);
        expect(failure._tag).toBe("ProviderSetupError");
        expect(failure.operation).toBe("logout");
        expect(failure.detail).toBe("Could not remove the Antigravity OAuth token.");

        // In-process metadata is cleared immediately and refreshes do not probe usage or stay authenticated.
        const inProcessAfterFailedLogout = yield* firstRun.instance.snapshot.getSnapshot;
        expect(inProcessAfterFailedLogout.auth.status).toBe("unauthenticated");
        expect(inProcessAfterFailedLogout.models).toEqual([]);
        const usageBeforeRefresh = firstRun.launches.filter(
          (launch) => launch.args[0] === "usage",
        ).length;
        const refreshedAfterFailedLogout = yield* firstRun.instance.snapshot.refresh;
        expect(refreshedAfterFailedLogout.auth.status).toBe("unauthenticated");
        expect(refreshedAfterFailedLogout.models).toEqual([]);
        expect(firstRun.launches.filter((launch) => launch.args[0] === "usage").length).toBe(
          usageBeforeRefresh,
        );

        // Token survived on disk, while both CLI suppression and the personal token fingerprint were persisted.
        expect(yield* baseFs.exists(profileTokenPath)).toBe(true);
        const stateAfterFailedLogout = yield* readAntigravityProfileAuthState(profileDirectory);
        expect(stateAfterFailedLogout.cliImportSuppressed).toBe(true);
        expect(
          stateAfterFailedLogout.signedOutCredentialsByMethod?.["oauth-personal"],
        ).toBeDefined();
        yield* firstRun.assertClosed;

        // Restarting with the surviving token must stay unauthenticated and must NOT passively probe it.
        const secondRun = yield* makeHarness({ instanceId: defaultInstanceId });
        const restartedSnapshot = yield* secondRun.instance.snapshot.refresh;
        yield* Effect.yieldNow;
        expect(restartedSnapshot.auth).toEqual({
          status: "unauthenticated",
          type: "oauth-personal",
        });
        expect(restartedSnapshot.models).toEqual([]);
        expect(secondRun.launches.filter((launch) => launch.agent)).toEqual([]);
        yield* secondRun.assertClosed;

        // Replacing the surviving token with a different token lifts suppression automatically.
        yield* baseFs.writeFileString(
          profileTokenPath,
          JSON.stringify({
            token: {
              access_token: "fresh-personal-token",
              refresh_token: "fresh-personal-refresh",
            },
            auth_method: "oauth-personal",
            id_token_email: "person@example.com",
          }),
        );
        const thirdProbeReleased = yield* Deferred.make<void>();
        const thirdRun = yield* makeHarness({
          instanceId: defaultInstanceId,
          onRelease: Deferred.succeed(thirdProbeReleased, undefined).pipe(Effect.asVoid),
        });
        const recovered = yield* awaitSnapshotMatching(
          thirdRun.instance.snapshot,
          (snapshot) => snapshot.auth.status === "authenticated" && snapshot.models.length > 0,
        );
        yield* Deferred.await(thirdProbeReleased);
        expect(recovered.auth.status).toBe("authenticated");
        expect(
          (yield* readAntigravityProfileAuthState(profileDirectory)).signedOutCredentialsByMethod,
        ).toBeUndefined();
        yield* thirdRun.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "records probedCredentialFingerprint after an empty startup catalog probe so subsequent health refreshes do not re-probe",
    () =>
      Effect.gen(function* () {
        let allowBackgroundWork = false;
        const firstProbeReleased = yield* Deferred.make<void>();
        const h = yield* makeHarness({
          signedIn: true,
          shouldRunBackgroundWork: Effect.sync(() => allowBackgroundWork),
          onRelease: Deferred.succeed(firstProbeReleased, undefined).pipe(Effect.asVoid),
        });
        h.controls.selected = yield* h.makeExecutable("runtime empty-catalog", {
          emptyCatalog: true,
        });
        allowBackgroundWork = true;

        yield* h.instance.snapshot.refresh;
        const hydrated = yield* awaitSnapshotMatching(
          h.instance.snapshot,
          (snapshot) => snapshot.auth.status === "authenticated",
        );
        yield* Deferred.await(firstProbeReleased);
        expect(hydrated.models).toEqual([]);
        expect(h.launches.filter((launch) => launch.agent)).toHaveLength(1);

        // Subsequent health refresh for the same credential fingerprint must NOT re-run the probe.
        const refreshed = yield* h.instance.snapshot.refresh;
        yield* Effect.yieldNow;
        expect(refreshed.auth.status).toBe("authenticated");
        expect(refreshed.models).toEqual([]);
        expect(h.launches.filter((launch) => launch.agent)).toHaveLength(1);
        yield* h.assertClosed;
      }),
  );

  it.effect.skipIf(windowsHost)(
    "keeps in-memory and persisted sign-out state consistent when native logout is unsupported or fails",
    () =>
      Effect.gen(function* () {
        const fs = yield* FileSystem.FileSystem;
        const path = yield* Path.Path;
        const nodePath = process.execPath;
        const makeFailingLogoutBinary = (mode: "unsupported" | "rpc-error") =>
          Effect.gen(function* () {
            const dir = yield* fs.makeTempDirectoryScoped({ prefix: `t3-agy-logout-${mode}-` });
            const exe = path.join(dir, "agy");
            const script = [
              'const rl = require("node:readline").createInterface({ input: process.stdin });',
              'rl.on("line", (line) => {',
              "  const msg = JSON.parse(line);",
              '  if (msg.method === "initialize") {',
              mode === "unsupported"
                ? '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: {}, agentInfo: { name: "antigravity-acp", version: "1.5.22" } } }) + "\\n");'
                : '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, result: { protocolVersion: 1, agentCapabilities: { auth: { logout: {} } }, agentInfo: { name: "antigravity-acp", version: "1.5.22" } } }) + "\\n");',
              '  } else if (msg.method === "logout") {',
              '    process.stdout.write(JSON.stringify({ jsonrpc: "2.0", id: msg.id, error: { code: -32603, message: "logout failed" } }) + "\\n");',
              "  }",
              "});",
            ].join("\n");
            yield* fs.writeFileString(
              exe,
              `#!/bin/sh\nexec ${shellQuote(nodePath)} -e ${shellQuote(script)}\n`,
            );
            yield* fs.chmod(exe, 0o755);
            return {
              executablePath: exe,
              source: "managed" as const,
              version: "1.5.22",
              managedVersionDirectory: dir,
            };
          });

        for (const mode of ["unsupported", "rpc-error"] as const) {
          const instanceId = ProviderInstanceId.make(`antigravity-logout-fail-${mode}`);
          const probeReleased = yield* Deferred.make<void>();
          const h = yield* makeHarness({
            instanceId,
            config: { authMethod: "gemini-api-key", apiKey: `gemini-key-${mode}` },
            onRelease: Deferred.succeed(probeReleased, undefined).pipe(Effect.asVoid),
          });
          yield* awaitSnapshotMatching(
            h.instance.snapshot,
            (snapshot) => snapshot.auth.status === "authenticated" && snapshot.models.length > 0,
          );
          yield* Deferred.await(probeReleased);

          h.controls.selected = yield* makeFailingLogoutBinary(mode);
          const failure = yield* h.instance.auth!.logout(Effect.void).pipe(Effect.flip);
          expect(failure._tag).toBe("ProviderSetupError");
          expect(failure.operation).toBe("logout");

          // In-memory snapshot is already unauthenticated and refreshes do not re-authenticate.
          const afterLogout = yield* h.instance.snapshot.getSnapshot;
          expect(afterLogout.auth.status).toBe("unauthenticated");
          expect(afterLogout.models).toEqual([]);
          const refreshed = yield* h.instance.snapshot.refresh;
          expect(refreshed.auth.status).toBe("unauthenticated");
          expect(refreshed.models).toEqual([]);
          yield* h.assertClosed;
        }
      }),
  );
});
