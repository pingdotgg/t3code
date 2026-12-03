import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  ClaudeSettings,
  type ModelSelection,
  MessageId,
  NodeId,
  type OrchestrationV2AppThread,
  type OrchestrationV2ProviderThread,
  ProjectId,
  ProviderInstanceId,
  ProviderSessionId,
  RunAttemptId,
  RunId,
  ThreadId,
} from "@t3tools/contracts";
import * as IdAllocator from "@t3tools/provider-core/server/IdAllocator";
import * as McpProviderSessions from "@t3tools/provider-core/server/McpProviderSessions";
import * as ProviderAdapter from "@t3tools/provider-core/server/ProviderAdapter";
import * as ProviderEventLoggers from "@t3tools/provider-core/server/ProviderEventLoggers";
import * as HostProcess from "@t3tools/shared/HostProcess";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { ChildProcess, ChildProcessSpawner } from "effect/process";

import * as ServerConfig from "../../../config.ts";
import * as PortScanner from "../../../preview/PortScanner.ts";
import * as ProviderInstallationGate from "../../../provider/ProviderInstallationGate.ts";
import * as ClaudeAdapterV2 from "../ClaudeAdapterV2.ts";
import type { FakeMessagesApi } from "./fakeMessagesApi.ts";

export const CLAUDE_REAL_PROCESS_PROBE_ENV = "RUCODE_CLAUDE_REAL_PROCESS_PROBE";
const CLAUDE_PROBE_BINARY_ENV = "RUCODE_CLAUDE_PROBE_BINARY";

// RUCODE_ is outside the provider prefixes the test setup strips from process.env, so the gate survives it.
export const claudeRealProcessProbeEnabled = (env: NodeJS.ProcessEnv) =>
  env[CLAUDE_REAL_PROCESS_PROBE_ENV] === "1";

type AppContext = NonNullable<ProviderAdapter.ProviderAdapterV2TurnInput["appContext"]>;

interface ClaudeRealProcessHarness {
  readonly cliVersion: string;
  readonly binaryPath: string;
  readonly configDir: string;
  readonly cwd: string;
  /** Resolves when that turn's `turn.terminal` arrives; fails unless the turn completed. */
  readonly startTurn: (input: {
    readonly text: string;
    readonly appContext?: AppContext;
  }) => Effect.Effect<void, unknown>;
  readonly compact: Effect.Effect<void, unknown>;
  readonly events: Effect.Effect<ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>>;
}

class ClaudeRealProcessHarnessError extends Schema.TaggedError<ClaudeRealProcessHarnessError>()(
  "ClaudeRealProcessHarnessError",
  { reason: Schema.String, cause: Schema.optional(Schema.Defect()) },
) {
  override get message(): string {
    return `Claude real-process harness: ${this.reason}`;
  }
}

interface ClaudeManagedSettingsLocations {
  readonly directory: string;
  /** macOS only: holds the machine-wide plist and one subdirectory per user. */
  readonly preferencesDirectory: string | undefined;
}

const hostManagedSettingsLocations = (
  platform: NodeJS.Platform,
): ClaudeManagedSettingsLocations => ({
  directory: platform === "darwin" ? "/Library/Application Support/ClaudeCode" : "/etc/claude-code",
  preferencesDirectory: platform === "darwin" ? "/Library/Managed Preferences" : undefined,
});

const ALLOWED_MANAGED_KEYS: ReadonlySet<string> = new Set([
  "autoUpdatesChannel",
  "channelsEnabled",
  "feedbackSurveyRate",
  "env",
]);

const ALLOWED_MANAGED_ENV_NAMES: ReadonlySet<string> = new Set([
  "MCP_TIMEOUT",
  "MCP_TOOL_TIMEOUT",
  "CLAUDE_CODE_ENABLE_TELEMETRY",
  "CLAUDE_CODE_DISABLE_FEEDBACK_SURVEY",
  "DISABLE_TELEMETRY",
  "DISABLE_ERROR_REPORTING",
  "DISABLE_FEEDBACK_COMMAND",
  "DISABLE_BUG_COMMAND",
]);

// The telemetry prefixes must not admit a name that could carry a program to run.
const isAllowedManagedEnvName = (name: string) =>
  ALLOWED_MANAGED_ENV_NAMES.has(name) ||
  (/^(CLAUDE_CODE_)?OTEL_/.test(name) && !/HELPER|COMMAND/.test(name));

const JsonObject = Schema.Record(Schema.String, Schema.Unknown);
const decodeManagedSettings = Schema.decodeUnknownEffect(Schema.fromJsonString(JsonObject));
const decodeManagedEnv = Schema.decodeUnknownEffect(JsonObject);

// Managed settings outrank HOME and CLAUDE_CONFIG_DIR, so they could send a real credential out.
const refuseRedirectingManagedSettings = Effect.fnUntraced(function* (
  locations: ClaudeManagedSettingsLocations,
) {
  if (yield* HostProcess.isWindows) {
    return yield* new ClaudeRealProcessHarnessError({
      reason: "Windows registry policy is not inspected, so the probe never runs on Windows",
    });
  }
  // WSL can inherit Windows policy. A custom kernel may not name Microsoft, and systemd drops the variables.
  const { WSL_DISTRO_NAME, WSL_INTEROP } = yield* HostProcess.Environment;
  if (
    (yield* HostProcess.KernelRelease).toLowerCase().includes("microsoft") ||
    WSL_DISTRO_NAME !== undefined ||
    WSL_INTEROP !== undefined
  ) {
    return yield* new ClaudeRealProcessHarnessError({
      reason: "inherited Windows policy is not inspected, so the probe never runs under WSL",
    });
  }
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  // No cause is attached: a parse error quotes the file, which can hold credentials.
  const refuse = (file: string, problem: string) =>
    new ClaudeRealProcessHarnessError({ reason: `managed settings ${file} ${problem}` });

  const { directory, preferencesDirectory } = locations;
  if (preferencesDirectory !== undefined) {
    const username = yield* HostProcess.Username;
    if (username === null) {
      return yield* refuse(preferencesDirectory, "cannot be checked: the current user is unknown");
    }
    for (const owner of [preferencesDirectory, path.join(preferencesDirectory, username)]) {
      const plist = path.join(owner, "com.anthropic.claudecode.plist");
      const present = yield* fileSystem
        .exists(plist)
        .pipe(Effect.mapError(() => refuse(plist, "cannot be read")));
      if (present) return yield* refuse(plist, "may redirect the probe");
    }
  }

  const listIfPresent = (target: string) =>
    fileSystem.readDirectory(target).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.succeed<Array<string>>([]),
      ),
      Effect.mapError(() => refuse(target, "cannot be read")),
    );

  // The CLI also loads managed-mcp.json, CLAUDE.md and .claude/ from here, which can run commands.
  const unexpected = (yield* listIfPresent(directory)).find(
    (name) => name !== "managed-settings.json" && name !== "managed-settings.d",
  );
  if (unexpected !== undefined) {
    return yield* refuse(path.join(directory, unexpected), "may redirect the probe");
  }

  const dropInDirectory = path.join(directory, "managed-settings.d");
  const dropIns = yield* listIfPresent(dropInDirectory);
  const files = [
    path.join(directory, "managed-settings.json"),
    ...dropIns
      .filter((name) => name.endsWith(".json"))
      .map((name) => path.join(dropInDirectory, name)),
  ];
  for (const file of files) {
    const text = yield* fileSystem.readFileString(file).pipe(
      Effect.catchIf(
        (error) => error.reason._tag === "NotFound",
        () => Effect.undefined,
      ),
      Effect.mapError(() => refuse(file, "cannot be read")),
    );
    if (text === undefined) continue;
    const settings = yield* decodeManagedSettings(text).pipe(
      Effect.mapError(() => refuse(file, "cannot be parsed as a JSON object")),
    );
    const env = Object.hasOwn(settings, "env")
      ? yield* decodeManagedEnv(settings.env).pipe(
          Effect.mapError(() => refuse(file, "sets env to something other than an object")),
        )
      : {};
    const disallowed = [
      ...Object.keys(settings).filter((key) => !ALLOWED_MANAGED_KEYS.has(key)),
      ...Object.keys(env)
        .filter((name) => !isAllowedManagedEnvName(name))
        .map((name) => `env.${name}`),
    ];
    if (disallowed.length > 0) {
      return yield* refuse(file, `sets disallowed keys: ${disallowed.join(", ")}`);
    }
  }
});

const DEFAULT_CLAUDE_SETTINGS = Schema.decodeSync(ClaudeSettings)({});
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const MODEL_SELECTION = {
  instanceId: ProviderInstanceId.make(ClaudeAdapterV2.CLAUDE_PROVIDER),
  model: "claude-sonnet-4-6",
  options: [],
} satisfies ModelSelection;

const findClaudeOnPath = Effect.fnUntraced(function* (searchPath: string) {
  const fileSystem = yield* FileSystem.FileSystem;
  const path = yield* Path.Path;
  for (const directory of searchPath.split(":")) {
    if (directory.length === 0) continue;
    const candidate = path.join(directory, "claude");
    const info = yield* fileSystem.stat(candidate).pipe(Effect.option);
    if (info._tag === "Some" && info.value.type === "File" && (info.value.mode & 0o111) !== 0) {
      return candidate;
    }
  }
  return yield* new ClaudeRealProcessHarnessError({
    reason: `no executable claude on PATH; set ${CLAUDE_PROBE_BINARY_ENV}`,
  });
});

const makeTurnInput = (input: {
  readonly threadId: ThreadId;
  readonly providerThread: OrchestrationV2ProviderThread;
  readonly cwd: string;
  readonly ordinal: number;
  readonly now: DateTime.Utc;
  readonly text: string;
  readonly appContext: AppContext | undefined;
}): ProviderAdapter.ProviderAdapterV2TurnInput => {
  const attemptId = RunAttemptId.make(`probe-attempt-${input.ordinal}`);
  const runtimePolicy = ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
    runtimeMode: "approval-required",
    interactionMode: "plan",
    cwd: input.cwd,
  });
  const appThread: OrchestrationV2AppThread = {
    createdBy: "user",
    creationSource: "web",
    id: input.threadId,
    projectId: ProjectId.make(`project-${input.threadId}`),
    title: "Claude real-process probe",
    providerInstanceId: MODEL_SELECTION.instanceId,
    modelSelection: MODEL_SELECTION,
    runtimeMode: runtimePolicy.runtimeMode,
    interactionMode: runtimePolicy.interactionMode,
    branch: null,
    worktreePath: null,
    activeProviderThreadId: input.providerThread.id,
    lineage: { parentThreadId: null, relationshipToParent: null, rootThreadId: input.threadId },
    forkedFrom: null,
    createdAt: input.now,
    updatedAt: input.now,
    archivedAt: null,
    settledOverride: null,
    settledAt: null,
    lastVisitedAt: null,
    deletedAt: null,
  };
  return {
    appThread,
    threadId: input.threadId,
    runId: RunId.make(`run-${attemptId}`),
    runOrdinal: input.ordinal,
    providerTurnOrdinal: input.ordinal,
    nativeThreadHasTurns: input.ordinal > 1,
    attemptId,
    rootNodeId: NodeId.make(`node-${attemptId}`),
    providerThread: input.providerThread,
    message: {
      createdBy: "user",
      creationSource: "web",
      messageId: MessageId.make(`message-${attemptId}`),
      text: input.text,
      attachments: [],
    },
    modelSelection: MODEL_SELECTION,
    runtimePolicy,
    ...(input.appContext === undefined ? {} : { appContext: input.appContext }),
  };
};

/** Runs the real Claude adapter and CLI against `fakeApi`, with a temporary HOME, config dir and workspace. */
export const makeClaudeRealProcessHarness = Effect.fn("ClaudeRealProcessHarness.make")(
  function* (input: {
    readonly fakeApi: FakeMessagesApi;
    /** Written before the session opens to `<cwd>/.claude/settings.json`, which the CLI and the adapter both read under a custom home. */
    readonly userSettings?: Record<string, unknown>;
    /** Defaults to this platform's managed-settings locations. */
    readonly managedSettings?: ClaudeManagedSettingsLocations;
  }) {
    const fileSystem = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const hostEnvironment = yield* HostProcess.Environment;

    if (new URL(input.fakeApi.baseUrl).hostname !== "127.0.0.1") {
      return yield* new ClaudeRealProcessHarnessError({
        reason: "the fake Messages API must listen on 127.0.0.1",
      });
    }

    yield* refuseRedirectingManagedSettings(
      input.managedSettings ?? hostManagedSettingsLocations(yield* HostProcess.Platform),
    );

    const explicitBinary = hostEnvironment[CLAUDE_PROBE_BINARY_ENV]?.trim();
    const binaryPath = yield* fileSystem.realPath(
      explicitBinary
        ? path.resolve(explicitBinary)
        : yield* findClaudeOnPath(hostEnvironment.PATH ?? ""),
    );

    const home = yield* fileSystem.makeTempDirectoryScoped({ prefix: "rucode-claude-probe-home-" });
    const configDir = yield* fileSystem.makeTempDirectoryScoped({
      prefix: "rucode-claude-probe-config-",
    });
    const cwd = yield* fileSystem.realPath(
      yield* fileSystem.makeTempDirectoryScoped({ prefix: "rucode-claude-probe-cwd-" }),
    );
    if (input.userSettings !== undefined) {
      yield* fileSystem.makeDirectory(path.join(cwd, ".claude"), { recursive: true });
      yield* fileSystem.writeFileString(
        path.join(cwd, ".claude", "settings.json"),
        yield* encodeJson(input.userSettings),
      );
    }

    const environment: Record<string, string> = {
      PATH: hostEnvironment.PATH ?? "",
      ...(hostEnvironment.TMPDIR === undefined ? {} : { TMPDIR: hostEnvironment.TMPDIR }),
      HOME: home,
      ANTHROPIC_BASE_URL: input.fakeApi.baseUrl,
      ANTHROPIC_API_KEY: input.fakeApi.apiKey,
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "1",
      OTEL_SDK_DISABLED: "true",
    };

    const cliVersion = (yield* spawner.string(
      ChildProcess.make(binaryPath, ["--version"], { cwd, env: environment, extendEnv: false }),
    )).trim();

    const isolatedHost = Layer.mergeAll(
      Layer.succeed(HostProcess.Environment, environment),
      Layer.succeed(HostProcess.HomeDirectory, home),
    );
    const context = yield* Layer.build(
      Layer.mergeAll(
        ClaudeAdapterV2.layerQueryRunner.pipe(
          Layer.provide(PortScanner.layerTest),
          Layer.provide(
            Layer.succeed(ProviderEventLoggers.ProviderEventLoggers, {
              native: undefined,
              canonical: undefined,
            }),
          ),
        ),
        ServerConfig.layerTest(cwd, { prefix: "rucode-claude-probe-server-" }),
        IdAllocator.layer,
        McpProviderSessions.layer,
        ProviderInstallationGate.layer,
      ).pipe(
        Layer.provideMerge(Layer.mergeAll(NodeServices.layer, NodeCrypto.layer)),
        Layer.provideMerge(isolatedHost),
      ),
    );

    const adapter = yield* ClaudeAdapterV2.createClaudeAdapterV2(
      {
        instanceId: ClaudeAdapterV2.CLAUDE_DEFAULT_INSTANCE_ID,
        displayName: undefined,
        environment: [],
        enabled: true,
        config: {
          ...DEFAULT_CLAUDE_SETTINGS,
          binaryPath,
          homePath: configDir,
        },
      },
      {},
    ).pipe(Effect.provide(context));

    const threadId = ThreadId.make("thread-claude-real-process-probe");
    const runtime = yield* adapter
      .openSession({
        threadId,
        providerSessionId: ProviderSessionId.make("provider-session-claude-real-process-probe"),
        modelSelection: MODEL_SELECTION,
        runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
          runtimeMode: "approval-required",
          interactionMode: "plan",
          cwd,
        }),
      })
      .pipe(Effect.provide(context));
    const providerThread = yield* runtime.ensureThread({
      threadId,
      modelSelection: MODEL_SELECTION,
      runtimePolicy: ProviderAdapter.ProviderAdapterV2RuntimePolicy.make({
        runtimeMode: "approval-required",
        interactionMode: "plan",
        cwd,
      }),
    });

    type TerminalEvent = Extract<ProviderAdapter.ProviderAdapterV2Event, { type: "turn.terminal" }>;
    const events = yield* Ref.make<ReadonlyArray<ProviderAdapter.ProviderAdapterV2Event>>([]);
    const waitingAttempts = new Map<string, Deferred.Deferred<TerminalEvent>>();
    const waitingTurns = new Map<string, Deferred.Deferred<TerminalEvent>>();
    const streamEnded = yield* Deferred.make<never, ClaudeRealProcessHarnessError>();
    yield* runtime.events.pipe(
      Stream.runForEach((event) =>
        Effect.gen(function* () {
          yield* Ref.update(events, (seen) => [...seen, event]);
          if (event.type === "provider_turn.updated") {
            const waiting = waitingAttempts.get(event.providerTurn.runAttemptId ?? "");
            if (waiting !== undefined) waitingTurns.set(event.providerTurn.id, waiting);
          }
          if (event.type === "turn.terminal") {
            const waiting = waitingTurns.get(event.providerTurnId);
            if (waiting !== undefined) yield* Deferred.succeed(waiting, event);
          }
        }),
      ),
      Effect.exit,
      Effect.flatMap((exit) =>
        Deferred.fail(
          streamEnded,
          new ClaudeRealProcessHarnessError({
            reason: "the adapter event stream ended",
            cause: exit,
          }),
        ),
      ),
      Effect.forkScoped,
    );

    const ordinal = yield* Ref.make(0);
    const runTurn = Effect.fnUntraced(function* (
      turn: { readonly text: string; readonly appContext?: AppContext },
      start: (
        turnInput: ProviderAdapter.ProviderAdapterV2TurnInput,
      ) => Effect.Effect<void, ProviderAdapter.ProviderAdapterV2Error>,
    ) {
      const next = yield* Ref.updateAndGet(ordinal, (current) => current + 1);
      const turnInput = makeTurnInput({
        threadId,
        providerThread,
        cwd,
        ordinal: next,
        now: yield* DateTime.now,
        text: turn.text,
        appContext: turn.appContext,
      });
      const terminal = yield* Deferred.make<TerminalEvent>();
      waitingAttempts.set(turnInput.attemptId, terminal);
      yield* start(turnInput);
      const settled = yield* Deferred.await(terminal).pipe(
        Effect.raceFirst(Deferred.await(streamEnded)),
      );
      if (settled.status !== "completed") {
        return yield* new ClaudeRealProcessHarnessError({
          reason: `turn ${next} ended ${settled.status}`,
          cause: settled.failure,
        });
      }
    });

    const compactThread = runtime.compactThread;
    if (compactThread === undefined) {
      return yield* new ClaudeRealProcessHarnessError({ reason: "the adapter cannot compact" });
    }

    return {
      cliVersion,
      binaryPath,
      configDir,
      cwd,
      startTurn: (turn) => runTurn(turn, runtime.startTurn),
      compact: runTurn({ text: "/compact" }, compactThread),
      events: Ref.get(events),
    } satisfies ClaudeRealProcessHarness;
  },
);
