import type * as CopilotSdkModule from "@microsoft/copilot-sdk";
import {
  ProviderDriverKind,
  type ProviderInstanceEnvironment,
} from "@t3tools/contracts/providerInstance";
import { mergeProviderInstanceEnvironment } from "@t3tools/provider-core/server/instanceEnvironment";
import {
  parseCliVersionResult,
  spawnAndCollect,
} from "@t3tools/provider-core/server/snapshotProbe";
import { AgentScope, createScopeStopper, trackAgentProcess } from "@t3tools/shared/AgentScope";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveCommandPath } from "@t3tools/shared/shell";
import { windowsSystem32Path } from "@t3tools/shared/windowsSystem";
import * as Context from "effect/Context";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Scope from "effect/Scope";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const COPILOT_PROVIDER = ProviderDriverKind.make("githubCopilot");

type SdkClient = InstanceType<typeof CopilotSdkModule.CopilotClient>;
type SdkSession = Awaited<ReturnType<SdkClient["createSession"]>>;
type SdkRpc = SdkClient["rpc"];

type SdkAgents = Awaited<ReturnType<SdkRpc["agents"]["discover"]>>["agents"];

type SdkSignIn = SdkRpc["account"]["authenticate"];
type SdkSignInRequest = Parameters<SdkSignIn["begin"]>[0];
export type CopilotSignInRequest = Extract<
  SdkSignInRequest,
  { readonly kind: "gitHub" | "gitHubEnterpriseCloud" }
>;
export type CopilotSignInStep = Awaited<ReturnType<SdkSignIn["advance"]>>;

export type CopilotEvent = CopilotSdkModule.SessionEvent;
export type CopilotEventOf<Type extends CopilotEvent["type"]> = Extract<
  CopilotEvent,
  { readonly type: Type }
>;
/** Why Copilot sends a model request again. The runtime reports it; the SDK's types leave it out. */
export const copilotRetryReason = (event: {
  readonly type: string;
  readonly data: object;
}): string | undefined =>
  event.type === "assistant.turn_retry" &&
  "reason" in event.data &&
  typeof event.data.reason === "string"
    ? event.data.reason
    : undefined;

export type CopilotSessionOptions = Omit<Parameters<SdkClient["resumeSession"]>[1], "canvases">;
export type CopilotMessageOptions = Exclude<Parameters<SdkSession["send"]>[0], string>;
export type CopilotModel = Awaited<ReturnType<SdkClient["listModels"]>>[number];
export type CopilotQuota = Awaited<ReturnType<SdkRpc["account"]["getQuota"]>>;
export type CopilotSkill = Awaited<ReturnType<SdkRpc["skills"]["discover"]>>["skills"][number];
export type CopilotTodo = Awaited<
  ReturnType<SdkSession["rpc"]["plan"]["readSqlTodos"]>
>["rows"][number];
export type CopilotTask = Awaited<ReturnType<SdkSession["rpc"]["tasks"]["list"]>>["tasks"][number];
export type CopilotPermissionHandler = NonNullable<
  NonNullable<CopilotSessionOptions["permissions"]>["onRequest"]
>;
export type CopilotPermissionRequest = Parameters<CopilotPermissionHandler>[0];
export type CopilotPermissionInvocation = Parameters<CopilotPermissionHandler>[1];
export type CopilotPermissionResult = Awaited<ReturnType<CopilotPermissionHandler>>;
export type CopilotPermissionMode = NonNullable<
  NonNullable<CopilotSessionOptions["permissions"]>["mode"]
>;
type InteractionOptions = NonNullable<CopilotSessionOptions["interaction"]>;
export type CopilotUserInputRequest = Parameters<
  NonNullable<InteractionOptions["onUserInputRequest"]>
>[0];
export type CopilotElicitation = Parameters<
  NonNullable<InteractionOptions["onElicitationRequest"]>
>[0];
export type CopilotElicitationResult = Awaited<
  ReturnType<NonNullable<InteractionOptions["onElicitationRequest"]>>
>;

/** Copilot's own `settings.json`, with the default of every setting beside its value. */
export type CopilotSettingsDocument = Readonly<
  Record<string, { readonly value: unknown; readonly default: unknown } | undefined>
>;

export interface CopilotSessionRules {
  readonly allowedUrls: ReadonlyArray<string>;
  readonly deniedUrls: ReadonlyArray<string>;
  /** The user's own guidance for the review behind the assisted permission mode. */
  readonly assistedApprovalInstructions?: string | undefined;
}

type SavedProviders = Awaited<ReturnType<SdkRpc["providers"]["config"]["read"]>>;
type SavedModel = SavedProviders["models"][number];
type SessionProviders = NonNullable<
  Parameters<SdkSession["rpc"]["provider"]["add"]>[0]["providers"]
>;

const savedModelId = ({ provider, id }: Pick<SavedModel, "provider" | "id">) => `${provider}/${id}`;

const decodeProvidersFile = Schema.decodeEffect(
  Schema.fromJsonString(
    Schema.Struct({
      models: Schema.Array(
        Schema.Struct({
          provider: Schema.String,
          id: Schema.String,
          capabilities: Schema.optional(Schema.Unknown),
        }),
      ),
    }),
  ),
);
const decodeReasoningCapabilities = Schema.decodeUnknownOption(
  Schema.Struct({ supports: Schema.Struct({ reasoning_effort: Schema.Array(Schema.String) }) }),
);

/** The levels per model in `providers.json`, which the runtime leaves out of what it reads back. */
const readSavedReasoningEfforts = Effect.fn("CopilotSdk.readSavedReasoningEfforts")(
  function* ({ environment, cwd }: CopilotClientInput) {
    const path = yield* Path.Path;
    const home =
      ((yield* HostProcess.Platform) === "win32" ? environment.USERPROFILE : environment.HOME) ||
      (yield* HostProcess.HomeDirectory);
    const file =
      environment.COPILOT_PROVIDERS_CONFIG?.trim() ||
      path.join(environment.COPILOT_HOME?.trim() || path.join(home, ".copilot"), "providers.json");
    const text = yield* (yield* FileSystem.FileSystem).readFileString(path.resolve(cwd, file));
    const { models } = yield* decodeProvidersFile(text);
    return new Map(
      models.flatMap((model) =>
        Option.match(decodeReasoningCapabilities(model.capabilities), {
          onNone: () => [],
          onSome: ({ supports }) => [[savedModelId(model), supports.reasoning_effort] as const],
        }),
      ),
    );
  },
  // Caught inside the span and without the cause: it can quote the file, which holds API keys.
  Effect.catch(() =>
    Effect.logWarning("copilot.saved-reasoning-efforts-failed").pipe(
      Effect.as(new Map<string, ReadonlyArray<string>>()),
    ),
  ),
);

/** A model from Copilot's `providers.json`, in the shape of the account's own. */
const savedModel = (
  model: SavedModel,
  reasoningEfforts: ReadonlyArray<string> | undefined,
): CopilotModel => {
  const maxPromptTokens = model.maxPromptTokens ?? model.capabilities?.limits?.max_prompt_tokens;
  return {
    id: savedModelId(model),
    name: model.name?.trim() || savedModelId(model),
    capabilities: {
      limits: maxPromptTokens === undefined ? {} : { max_prompt_tokens: maxPromptTokens },
    },
    ...(reasoningEfforts === undefined ? {} : { supportedReasoningEfforts: [...reasoningEfforts] }),
  };
};

const ENVIRONMENT_PROVIDER = "custom";

/**
 * The provider Copilot's CLI takes from its environment variables. Its runtime leaves them to the
 * host. As in the CLI, they replace `providers.json` unless `COPILOT_PROVIDERS_CONFIG` names one.
 */
export function copilotEnvironmentProvider(
  environment: NodeJS.ProcessEnv,
): SavedProviders | undefined {
  const read = (name: string) => environment[name]?.trim() || undefined;
  const limit = (name: string) => {
    const tokens = Number(read(name));
    return Number.isSafeInteger(tokens) && tokens > 0 ? tokens : undefined;
  };
  const baseUrl = read("COPILOT_PROVIDER_BASE_URL");
  if (baseUrl === undefined || read("COPILOT_PROVIDERS_CONFIG") !== undefined) return undefined;
  const modelId = read("COPILOT_PROVIDER_MODEL_ID");
  const wireModel = read("COPILOT_PROVIDER_WIRE_MODEL");
  const id = read("COPILOT_MODEL") ?? modelId;
  const type = read("COPILOT_PROVIDER_TYPE");
  const wireApi = read("COPILOT_PROVIDER_WIRE_API");
  const transport = read("COPILOT_PROVIDER_TRANSPORT");
  const apiKey = read("COPILOT_PROVIDER_API_KEY");
  const apiKeyCommand = read("COPILOT_PROVIDER_API_KEY_COMMAND");
  const bearerToken = read("COPILOT_PROVIDER_BEARER_TOKEN");
  const apiVersion = read("COPILOT_PROVIDER_AZURE_API_VERSION");
  const headers = Object.fromEntries(
    (read("COPILOT_PROVIDER_HEADERS") ?? "").split(/\r?\n|\\n/u).flatMap((line) => {
      const colon = line.indexOf(":");
      return colon < 1 ? [] : [[line.slice(0, colon).trim(), line.slice(colon + 1).trim()]];
    }),
  );
  const maxPromptTokens = limit("COPILOT_PROVIDER_MAX_PROMPT_TOKENS");
  const maxOutputTokens = limit("COPILOT_PROVIDER_MAX_OUTPUT_TOKENS");
  const vision = read("COPILOT_PROVIDER_VISION");
  const provider = {
    name: ENVIRONMENT_PROVIDER,
    baseUrl,
    ...(type === undefined ? {} : { type }),
    ...(wireApi === undefined ? {} : { wireApi }),
    ...(transport === undefined ? {} : { transport }),
    ...(apiKey === undefined ? {} : { apiKey }),
    ...(apiKeyCommand === undefined ? {} : { apiKeyCommand }),
    ...(bearerToken === undefined ? {} : { bearerToken }),
    ...(apiVersion === undefined ? {} : { azure: { apiVersion } }),
    ...(Object.keys(headers).length === 0 ? {} : { headers }),
  };
  return {
    // Copilot reads these variables too, and does not start with a value it does not take.
    providers: [{ provider } as SavedProviders["providers"][number]],
    models:
      id === undefined
        ? []
        : [
            {
              provider: ENVIRONMENT_PROVIDER,
              id,
              name: id,
              ...(modelId === undefined ? {} : { modelId }),
              ...(wireModel === undefined ? {} : { wireModel }),
              ...(maxPromptTokens === undefined ? {} : { maxPromptTokens }),
              ...(maxOutputTokens === undefined ? {} : { maxOutputTokens }),
              ...(vision === undefined
                ? {}
                : { capabilities: { supports: { vision: vision.toLowerCase() === "true" } } }),
            },
          ],
  };
}

type AutoCatalog = NonNullable<Awaited<ReturnType<SdkRpc["models"]["list"]>>["auto"]>;
export type CopilotAutoTier = AutoCatalog["tiers"][number] & { readonly isDefault: boolean };

/** Copilot's own commands that stand for a prompt. The others act on its terminal interface. */
export const COPILOT_PROMPT_COMMANDS = [
  { name: "review", description: "Review your changes with Copilot's code review agent" },
  { name: "security-review", description: "Check your changes for security vulnerabilities" },
  { name: "research", description: "Investigate a topic across GitHub and the web" },
  { name: "rubber-duck", description: "Get a second opinion on the current work" },
  { name: "init", description: "Write Copilot instructions for this repository" },
] as const;

const PROMPT_COMMANDS: ReadonlySet<string> = new Set(
  COPILOT_PROMPT_COMMANDS.map(({ name }) => name),
);

export interface CopilotAgent {
  readonly id: string;
  readonly displayName: string;
  readonly description: string;
  readonly userInvocable?: boolean;
}

/** The part of a native session the adapter drives, kept small so tests can stand in for it. */
export interface CopilotSessionHandle {
  readonly sessionId: string;
  readonly send: (message: CopilotMessageOptions) => Promise<string>;
  /** Stops the answer and everything the agent left running. */
  readonly abort: () => Promise<void>;
  /** Stops the answer only; background shells and agents keep going. */
  readonly interruptAnswer: () => Promise<void>;
  readonly switchModel: (
    model: string,
    options: {
      readonly reasoningEffort?: string;
      readonly contextTier?: "default" | "long_context";
      /** Null returns Auto to Copilot's default; left out, the session keeps the tier it has. */
      readonly autoTier?: CopilotAutoTier["id"] | null;
    },
  ) => Promise<void>;
  readonly rename: (name: string) => Promise<void>;
  readonly mcpConnected: (server: string) => Promise<boolean>;
  /** The page to approve on, or undefined when the server took a sign-in Copilot already had. */
  readonly signInToMcp: (server: string) => Promise<string | undefined>;
  readonly events: () => Promise<ReadonlyArray<CopilotEvent>>;
  readonly disconnect: () => Promise<void>;
  readonly setPermissionMode: (
    mode: CopilotPermissionMode,
    rules: CopilotSessionRules | undefined,
    workspace: {
      readonly autoAcceptEdits: boolean;
      readonly extraRoots: ReadonlyArray<string>;
      readonly attachmentsDir: string;
    },
  ) => Promise<CopilotPermissionMode>;
  readonly setAgentMode: (mode: "interactive" | "plan") => Promise<void>;
  /** Whether the user has trusted the repository around `cwd` in Copilot. */
  readonly trustsProject: (cwd: string) => Promise<boolean>;
  /** Lets a trusted project's own hooks, language servers and these MCP servers run. */
  readonly allowProjectCommands: (servers: ReadonlyArray<string>) => Promise<void>;
  /** Also withholds the MCP servers of agent files the session loads later. */
  readonly withholdAgentServers: () => Promise<void>;
  /** Without an id, returns to Copilot's own agent. False when the project has no such agent. */
  readonly selectAgent: (id: string | undefined) => Promise<boolean>;
  readonly todos: () => Promise<ReadonlyArray<CopilotTodo>>;
  readonly tasks: () => Promise<ReadonlyArray<CopilotTask>>;
  readonly cancelTask: (id: string) => Promise<boolean>;
  /** Ends every running command with what it started. Only Windows needs this before a cancel. */
  readonly endShells: () => Promise<void>;
  /** Drops `eventId` and everything after it from the conversation. */
  readonly truncate: (eventId: string) => Promise<void>;
  readonly compact: (instructions?: string) => Promise<boolean>;
  /** `abort` leaves a running `compact` alone. */
  readonly abortCompaction: () => Promise<void>;
  /** The skills, and those of Copilot's own commands that T3 offers. */
  readonly commandNames: () => Promise<ReadonlyArray<string>>;
  /** The prompt a skill or command stands for, as when it is invoked in Copilot's own CLI. */
  readonly commandPrompt: (name: string, input: string) => Promise<string>;
  readonly suppressInitSuggestion: () => Promise<string>;
}

export interface CopilotClientHandle {
  /** Rejects as soon as the runtime behind the client is gone. */
  readonly ping: () => Promise<void>;
  readonly version: () => Promise<string>;
  readonly auth: () => Promise<{
    readonly isAuthenticated: boolean;
    readonly login?: string | undefined;
    /** Where the login comes from: `user` is one Copilot saved itself. */
    readonly authType?: Awaited<ReturnType<SdkClient["getAuthStatus"]>>["authType"];
  }>;
  readonly beginSignIn: (request: CopilotSignInRequest) => Promise<string>;
  /** Waits for the user once their page or code is out. `allowPlaintext` answers only that step. */
  readonly advanceSignIn: (flowId: string, allowPlaintext?: boolean) => Promise<CopilotSignInStep>;
  readonly cancelSignIn: (flowId: string) => Promise<void>;
  /** Makes a saved account the one new runtimes use; signing in alone keeps the previous one. */
  readonly useAccount: (accountId: string) => Promise<void>;
  /** Removes the login Copilot saved. It refuses one that belongs to `gh` or a token. */
  readonly signOut: () => Promise<void>;
  readonly account: () => Promise<{
    readonly plan: string | undefined;
    readonly quotaReset: string | undefined;
    readonly chatEnabled: boolean | undefined;
    readonly canSignUp: boolean | undefined;
  }>;
  readonly settings: () => Promise<CopilotSettingsDocument>;
  readonly models: () => Promise<ReadonlyArray<CopilotModel>>;
  /** The user's own models, which need no GitHub account. `models` includes them. */
  readonly ownModels: () => Promise<ReadonlyArray<CopilotModel>>;
  /** The tiers of the Auto model that Copilot shows this account, including ones its plan lacks. */
  readonly autoTiers: () => Promise<ReadonlyArray<CopilotAutoTier>>;
  readonly quota: () => Promise<CopilotQuota>;
  readonly skills: (cwd: string) => Promise<ReadonlyArray<CopilotSkill>>;
  readonly agents: (cwd: string) => Promise<ReadonlyArray<CopilotAgent>>;
  readonly projectAgentServers: (cwd: string) => Promise<ReadonlyArray<string>>;
  readonly createSession: (
    options: CopilotSessionOptions & { readonly sessionId: string },
  ) => Promise<CopilotSessionHandle>;
  readonly saveSession: (sessionId: string) => Promise<void>;
  readonly resumeSession: (
    sessionId: string,
    options: CopilotSessionOptions,
  ) => Promise<CopilotSessionHandle>;
  /** Whether another process, such as Copilot's own CLI, has the session open. */
  readonly isOpenElsewhere: (sessionId: string) => Promise<boolean>;
  /** Copies a session up to, but not including, `toEventId`; all of it without one. */
  readonly forkSession: (sessionId: string, toEventId?: string) => Promise<string>;
  /** One answer from a session that is deleted again. */
  readonly complete: (
    options: CopilotSessionOptions,
    message: CopilotMessageOptions,
  ) => Promise<string>;
}

export interface CopilotClientInput {
  readonly binaryPath: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly cwd: string;
  /** The thread whose session this is; probes and text generation have none. */
  readonly threadId?: string;
}

export class CopilotSdkError extends Schema.TaggedError<CopilotSdkError>()("CopilotSdkError", {
  operation: Schema.String,
  reason: Schema.Literals([
    "not_installed",
    "unsupported_version",
    "not_signed_in",
    "session_missing",
    "init_suppress_attachments",
    "init_suppress_save",
    "init_suppress_unconfirmed",
    "request_failed",
  ]),
  /** The version that ran, when `unsupported_version` could still read it. */
  version: Schema.optional(Schema.String),
  cause: Schema.optional(Schema.Defect()),
}) {
  override get message(): string {
    return copilotFailureMessage(this);
  }
}

/**
 * The SDK starts the CLI with `--no-auto-update`, which runs the installed binary even when Copilot
 * has downloaded a newer version beside it. A plain `copilot update` runs as that newer version,
 * finds nothing to do and leaves the binary alone, so the update needs the flag too.
 */
export const COPILOT_UPDATE_ARGS = ["--no-auto-update", "update"] as const;

export function copilotFailureMessage({ reason, operation, version }: CopilotSdkError): string {
  switch (reason) {
    case "not_installed":
      return "GitHub Copilot CLI (`copilot`) was not found. Install it, or set its Command in Settings > Providers.";
    case "unsupported_version":
      return `${version === undefined ? "This GitHub Copilot CLI version" : `GitHub Copilot CLI ${version}`} is not compatible with T3 Code. Update it in Settings > Providers or run \`copilot ${COPILOT_UPDATE_ARGS.join(" ")}\`, then try again.`;
    case "not_signed_in":
      return "GitHub Copilot is not signed in. Sign in from Settings > Providers, then try again.";
    case "session_missing":
      return "GitHub Copilot no longer has this conversation.";
    case "init_suppress_save":
      return "GitHub Copilot could not save this session. The preference is unchanged. Send /init suppress again to retry.";
    case "init_suppress_unconfirmed":
      return "GitHub Copilot didn't confirm whether /init suggestions are off. It's safe to send /init suppress again. If that fails, check that Copilot can write to its settings folder.";
    case "init_suppress_attachments":
      return "Send /init suppress without attachments.";
    case "request_failed":
      return `GitHub Copilot request failed (${operation}).`;
  }
}
export const isCopilotSdkError = Schema.is(CopilotSdkError);

export const errorText = (cause: unknown): string =>
  cause instanceof Error ? cause.message : typeof cause === "string" ? cause : "";

// The SDK rejects with plain errors, so only their text tells these cases apart.
function failureReason(cause: unknown): CopilotSdkError["reason"] {
  const text = errorText(cause);
  if (/protocol version mismatch|unknown option|--headless/iu.test(text)) {
    return "unsupported_version";
  }
  // VS Code's copilot-shim starts, prints "GitHub Copilot CLI was not found" and exits.
  if (/CLI (?:was )?not found|ENOENT/u.test(text)) return "not_installed";
  if (/session not found|no session with id/iu.test(text)) return "session_missing";
  if (/not (?:authenticated|signed in|logged in)|authentication required/iu.test(text)) {
    return "not_signed_in";
  }
  return "request_failed";
}

export const copilotCall = <A>(operation: string, call: () => Promise<A>) =>
  Effect.tryPromise({
    try: call,
    catch: (cause) =>
      isCopilotSdkError(cause)
        ? cause
        : new CopilotSdkError({ operation, reason: failureReason(cause), cause }),
  });

/** Accepts Copilot's own review of a request, recorded as such rather than as the user's answer. */
export const acceptAssistedApproval = async (): Promise<CopilotPermissionResult> =>
  (await import("@microsoft/copilot-sdk")).acceptAssistedApproval();

// The SDK gives up after a minute by default; callers here set their own limit.
const COMPLETE_TIMEOUT_MS = 10 * 60_000;

// Copilot refuses a longer name instead of shortening it.
const MAX_NAME_LENGTH = 100;

const isWindowsShim = (command: string) => /\.(?:cmd|bat|ps1)$/iu.test(command);

/**
 * The SDK starts the CLI without a shell and only from an absolute path, so a bare command is
 * looked up here, and npm's Windows shim becomes the binary behind it.
 */
const resolveCopilotExecutable = Effect.fn("CopilotSdk.resolveExecutable")(function* (
  binaryPath: string,
  environment: NodeJS.ProcessEnv,
) {
  const resolved = yield* resolveCommandPath(binaryPath, { env: environment }).pipe(
    Effect.orElseSucceed(() => null),
  );
  if (resolved === null) {
    return yield* new CopilotSdkError({ operation: "resolve", reason: "not_installed" });
  }
  const path = yield* Path.Path;
  // Startup and the version probe can run in different directories. Keep symlink/.. intact.
  const root = path.parse(resolved).root;
  const command = path.isAbsolute(resolved)
    ? resolved
    : `${path.resolve(root)}${path.sep}${resolved.slice(root.length)}`;
  if ((yield* HostProcess.Platform) !== "win32" || !isWindowsShim(command)) return command;
  const fileSystem = yield* FileSystem.FileSystem;
  const directory = path.dirname(command);
  // A global install puts the shim beside node_modules; a project install puts it in `.bin`.
  const modules =
    path.basename(directory).toLowerCase() === ".bin"
      ? path.dirname(directory)
      : path.join(directory, "node_modules");
  const binary = path.join(
    "@github",
    `copilot-win32-${yield* HostProcess.Architecture}`,
    "copilot.exe",
  );
  for (const candidate of [
    path.join(modules, "@github", "copilot", "node_modules", binary),
    path.join(modules, binary),
  ]) {
    if (yield* fileSystem.exists(candidate).pipe(Effect.orElseSucceed(() => false))) {
      return candidate;
    }
  }
  return yield* new CopilotSdkError({ operation: "resolve", reason: "not_installed" });
});

const GITHUB_TOKEN = /^(?:COPILOT_GITHUB_TOKEN|GH_TOKEN|GITHUB_TOKEN)$/iu;

/** Whether an instance's environment brings its own token, which Copilot puts before any login. */
export const hasGitHubToken = (environment: NodeJS.ProcessEnv): boolean =>
  Object.entries(environment).some(([name, value]) => GITHUB_TOKEN.test(name) && value?.trim());

export const copilotInstanceEnvironment = Effect.fn("CopilotSdk.instanceEnvironment")(function* (
  environment: ProviderInstanceEnvironment | undefined,
) {
  // A token inherited from the server would override the CLI login on every instance.
  const baseEnv = Object.fromEntries(
    Object.entries(yield* HostProcess.Environment).filter(([name]) => !GITHUB_TOKEN.test(name)),
  );
  return yield* mergeProviderInstanceEnvironment(environment, baseEnv);
});

const WITHHELD_VARIABLES: ReadonlySet<string> = new Set([
  // Copilot refuses to start when this is set outside its own prompt mode.
  "COPILOT_ASSISTED_APPROVAL",
  // The desktop app runs the server through Electron. An Electron app the agent starts would
  // inherit this, run as plain Node and exit.
  "ELECTRON_RUN_AS_NODE",
]);

function runtimeEnvironment(environment: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(environment).flatMap(([name, value]) =>
      value === undefined || WITHHELD_VARIABLES.has(name.toUpperCase()) ? [] : [[name, value]],
    ),
  );
}

/** MCP servers named in a project's own agent files. Copilot starts them without asking. */
const projectAgentServers = (agents: SdkAgents): ReadonlyArray<string> => [
  ...new Set(
    agents.flatMap(({ source, mcpServers }) =>
      source === undefined || source === "project" || source === "inherited"
        ? Object.keys(mcpServers ?? {})
        : [],
    ),
  ),
];

/** Copilot runs the higher Fusion tiers only in its experimental mode. */
export const needsExperimentalMode = (autoTier: string | undefined) =>
  autoTier?.startsWith("hydrafusion") === true;

type EndProcessTree = (pid: number) => Promise<void>;

interface OpenedSession {
  readonly session: SdkSession;
  /** Makes a model from `providers.json` selectable; the account's own always are. */
  readonly registerModel: (model: string) => Promise<void>;
}

const switchModel = async (
  session: SdkSession,
  model: string,
  options: Parameters<CopilotSessionHandle["switchModel"]>[1],
) => {
  if (needsExperimentalMode(options.autoTier ?? undefined)) {
    await session.rpc.options.update({ experiments: { enableExperimentalMode: true } });
  }
  const { status } = await session.rpc.model.switchTo({
    modelId: model,
    ...options,
    // Left out, the previous model's effort would stay.
    reasoningEffort: options.reasoningEffort ?? null,
    // Without a decision, a conversation too large for the new model stays on the old one.
    compactionDecision: "compact",
  });
  if (status !== "applied" && status !== "unchanged") {
    throw new Error("GitHub Copilot did not switch to the chosen model.");
  }
};

function sessionHandle(
  { session, registerModel }: OpenedSession,
  endProcessTree: EndProcessTree | undefined,
): CopilotSessionHandle {
  // Copilot ends only the shell. What a Microsoft Store PowerShell started then keeps running, and
  // its processes cannot be found once the shell is gone.
  const endShells = async (id?: string) => {
    if (endProcessTree === undefined) return;
    // A failure here must not keep the stop itself from being sent.
    const { tasks } = await session.rpc.tasks.list().catch(() => ({ tasks: [] }));
    await Promise.all(
      tasks.flatMap((task) =>
        task.type === "shell" &&
        task.status === "running" &&
        task.pid !== undefined &&
        (id === undefined || task.id === id)
          ? [endProcessTree(task.pid)]
          : [],
      ),
    );
  };
  let withholding = false;
  const withholdAgentServers = async () => {
    withholding = true;
    for (const serverName of projectAgentServers((await session.rpc.agent.list()).agents)) {
      await session.rpc.mcp.disable({ serverName });
    }
  };
  return {
    sessionId: session.sessionId,
    send: (message) => session.send(message),
    abort: async () => {
      await endShells();
      await session.abort();
    },
    interruptAnswer: async () => {
      await session.rpc.interruptMainTurn({});
    },
    switchModel: async (model, options) => {
      await registerModel(model);
      await switchModel(session, model, options);
    },
    rename: async (name) => {
      await session.rpc.name.set({ name: Array.from(name).slice(0, MAX_NAME_LENGTH).join("") });
    },
    mcpConnected: async (server) =>
      (await session.rpc.mcp.list()).servers.some(
        ({ name, status }) => name === server && status === "connected",
      ),
    signInToMcp: async (server) =>
      (await session.rpc.mcp.oauth.login({ serverName: server, clientName: "T3 Code" }))
        .authorizationUrl,
    events: () => session.getEvents(),
    disconnect: () => session.disconnect(),
    setPermissionMode: async (mode, rules, { autoAcceptEdits, extraRoots, attachmentsDir }) => {
      const result = await session.rpc.permissions.setMode({ mode });
      if (result.mode !== mode && result.mode !== "manual") {
        throw new Error("GitHub Copilot could not apply the requested permission mode.");
      }
      const { success } = await session.rpc.permissions.configure({
        ...(result.mode === "allow-all"
          ? {}
          : {
              // The CLI checks paths separately from read prompts. Its default roots include all of temp.
              paths: {
                unrestricted: false,
                includeTempDirectory: false,
                additionalDirectories: autoAcceptEdits
                  ? [...extraRoots]
                  : [...extraRoots, attachmentsDir],
              },
              approveAllReadPermissionRequests: true,
              approveReadOnlyShellPermissionRequests: true,
            }),
        rules: {
          approved: autoAcceptEdits ? [{ kind: "write", argument: null }] : [],
          denied: (rules?.deniedUrls ?? []).map((argument) => ({ kind: "url", argument })),
        },
        ...(rules?.allowedUrls.length ? { urls: { initialAllowed: [...rules.allowedUrls] } } : {}),
        ...(rules?.assistedApprovalInstructions === undefined
          ? {}
          : {
              assistedApprovalInstructions: rules.assistedApprovalInstructions,
            }),
      });
      if (!success) throw new Error("GitHub Copilot could not apply the session permission rules.");
      return result.mode;
    },
    setAgentMode: async (mode) => {
      await session.rpc.mode.set({ mode });
    },
    selectAgent: async (id) => {
      if (id === undefined) {
        await session.rpc.agent.deselect();
        return true;
      }
      const has = (agents: ReadonlyArray<CopilotAgent>) => agents.some((agent) => agent.id === id);
      if (!has((await session.rpc.agent.list()).agents)) {
        // The file can be newer than the session.
        const { agents } = await session.rpc.agent.reload();
        if (withholding) await withholdAgentServers();
        if (!has(agents)) return false;
      }
      await session.rpc.agent.select({ name: id });
      return true;
    },
    trustsProject: async (cwd) => {
      // Hooks load from the repository's root, so trusting a folder inside it is not enough.
      const { gitRoot } = await session.rpc.metadata.getWorkingDirectoryContext({ cwd });
      const path = gitRoot ?? cwd;
      return (await session.rpc.permissions.folderTrust.isTrusted({ path })).trusted;
    },
    allowProjectCommands: async (servers) => {
      await session.rpc.options.update({
        hooks: { enableRepositoryHooks: true },
        tools: { excludedTools: [] },
      });
      for (const serverName of servers) await session.rpc.mcp.enable({ serverName });
    },
    withholdAgentServers,
    todos: async () => (await session.rpc.plan.readSqlTodos()).rows,
    tasks: async () => (await session.rpc.tasks.list()).tasks,
    cancelTask: async (id) => {
      await endShells(id);
      const { cancelled } = await session.rpc.tasks.cancel({ id });
      if (cancelled || endProcessTree === undefined) return cancelled;
      // Ending the shell can finish the task before Copilot is asked to cancel it.
      const { tasks } = await session.rpc.tasks.list();
      return !tasks.some((task) => task.id === id && task.status === "running");
    },
    endShells: () => endShells(),
    truncate: async (eventId) => {
      await session.rpc.history.truncate({ eventId });
    },
    compact: async (customInstructions) => {
      try {
        return (
          await session.rpc.history.compact(
            customInstructions === undefined ? {} : { customInstructions },
          )
        ).success;
      } catch (cause) {
        // The compaction event already tells the user, and the conversation is intact.
        if (/nothing to compact/iu.test(errorText(cause))) return true;
        throw cause;
      }
    },
    abortCompaction: async () => {
      await session.rpc.history.abortManualCompaction();
    },
    commandNames: async () =>
      (
        await session.rpc.commands.list({ includeSkills: true, includeBuiltins: true })
      ).commands.flatMap(({ kind, name }) =>
        kind === "skill" || (kind === "builtin" && PROMPT_COMMANDS.has(name)) ? [name] : [],
      ),
    commandPrompt: async (name, input) => {
      const result = await session.rpc.commands.invoke({ name, input });
      switch (result.kind) {
        case "agent-prompt":
          return result.prompt;
        // Copilot answers this way when it cannot run the command, such as without its topic.
        case "text":
          throw new Error(result.text);
        case "completed":
          throw new Error(result.message ?? `/${name} gave the agent nothing to do.`);
        default:
          throw new Error(`/${name} works only in Copilot's own CLI.`);
      }
    },
    suppressInitSuggestion: async () => {
      const result = await session.rpc.commands.invoke({ name: "init", input: "suppress" });
      if (result.kind !== "text") throw new Error("Expected a text reply to /init suppress.");
      return result.text;
    },
  };
}

/** For helpers that need only their prompt: no tools, and nothing from the user's setup. */
export const COPILOT_ISOLATED_SESSION: CopilotSessionOptions = {
  enableConfigDiscovery: false,
  tools: { availableTools: [] },
  mcp: { disabledServers: ["github-mcp-server"] },
  skills: { enabled: false },
  hooks: { enableRepositoryHooks: false, enableHostHooks: false },
  instructions: { skipCustomInstructions: true },
  state: {
    memory: { enabled: false },
    infiniteSessions: { enabled: false },
    skipEmbeddingRetrieval: true,
    enableCrossSessionStore: false,
  },
  systemMessage: {
    mode: "replace",
    content:
      "You write short pieces of text for a coding app. Reply with only what the request asks for.",
  },
};

/** Without this flag the runtime ignores the rules a company sets for its Copilot users. */
const underCompanyPolicy = <Options extends CopilotSessionOptions>(options: Options) => ({
  ...options,
  github: { ...options.github, fetchManagedSettings: true },
});

function parseCopilotVersion(output: string): string | null {
  return output.match(/\bv?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)\b/)?.[1] ?? null;
}

/** The version the SDK gets from `executable`; a plain `--version` can name a newer download. */
const installedVersion = (executable: string, input: CopilotClientInput) =>
  spawnAndCollect(
    executable,
    ChildProcess.make(executable, ["--no-auto-update", "--version"], {
      cwd: input.cwd,
      env: runtimeEnvironment(input.environment),
    }),
  ).pipe(
    Effect.map((result) => parseCliVersionResult(result, parseCopilotVersion) ?? undefined),
    Effect.timeout("5 seconds"),
    Effect.orElseSucceed(() => undefined),
  );

const openClient = Effect.fn("CopilotSdk.open")(function* (input: CopilotClientInput) {
  const executable = yield* resolveCopilotExecutable(input.binaryPath, input.environment);
  const sdk = yield* Effect.promise(() => import("@microsoft/copilot-sdk"));
  const agentScope = yield* AgentScope;
  const scope = yield* Scope.Scope;
  const { command, args, unit } = yield* agentScope.wrap({
    command: executable,
    args: [],
    name: "copilot",
    threadId: input.threadId,
    env: input.environment,
  });
  const stopper = createScopeStopper(agentScope, unit);
  // Finalizers run in reverse order: this reaps what the CLI left running once it has stopped.
  yield* Effect.addFinalizer(() => stopper.stop());
  const exited = yield* Deferred.make<void>();
  yield* Effect.forkIn(Deferred.await(exited), scope);
  const closed = yield* Deferred.make<void>();
  let stderr = "";
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  const client = yield* Effect.acquireRelease(
    Effect.sync(
      () =>
        new sdk.CopilotClient({
          mode: "coding-agent",
          // Without an explicit transport the SDK loads a native runtime into this process.
          runtime: sdk.RuntimeConnection.forSpawnedStdio({
            path: command,
            args: [...args],
            workingDirectory: input.cwd,
            env: runtimeEnvironment(input.environment),
            onProcessSpawn: (child) => {
              child.stderr?.on("data", (chunk) => {
                stderr = (stderr + String(chunk)).slice(-8192);
              });
              child.once("close", () => Deferred.doneUnsafe(closed, Effect.void));
              child.once("exit", (_code, signal) =>
                Deferred.doneUnsafe(exited, stopper.stop(signal === "SIGKILL")),
              );
              if (child.pid === undefined) return;
              runSync(
                unit === undefined
                  ? trackAgentProcess(agentScope, scope, child.pid, "copilot", input.threadId)
                  : agentScope.hold(unit, child.pid),
              );
            },
          }),
        }),
    ),
    (client) =>
      Effect.sync(stopper.beginTeardown).pipe(
        Effect.andThen(Effect.promise(() => client.stop())),
        Effect.timeoutOrElse({
          duration: "5 seconds",
          orElse: () => Effect.promise(() => client.forceStop()),
        }),
        Effect.catchCause((cause) => Effect.logWarning("copilot.client-stop-failed", { cause })),
      ),
  );
  yield* copilotCall("start", () => client.start()).pipe(
    // The SDK can reject with a bare EPIPE before the CLI's stderr arrives, so read what it printed.
    Effect.catchIf(
      (error) => error.reason === "request_failed",
      (error) =>
        Deferred.await(closed).pipe(
          Effect.timeout("2 seconds"),
          Effect.orElseSucceed(() => undefined),
          Effect.flatMap(() => {
            const reason = failureReason(stderr);
            return reason === "request_failed"
              ? Effect.fail(error)
              : Effect.fail(
                  new CopilotSdkError({ operation: error.operation, reason, cause: error.cause }),
                );
          }),
        ),
    ),
    Effect.catchIf(
      (error) => error.reason === "unsupported_version",
      ({ operation, reason, cause }) =>
        installedVersion(executable, input).pipe(
          Effect.flatMap((version) => new CopilotSdkError({ operation, reason, version, cause })),
        ),
    ),
  );
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const runPromise = Effect.runPromiseWith(yield* Effect.context<never>());
  const endProcessTree: EndProcessTree | undefined =
    (yield* HostProcess.Platform) === "win32"
      ? (pid) =>
          spawner
            .exitCode(
              ChildProcess.make(windowsSystem32Path(input.environment, "taskkill.exe"), [
                "/PID",
                String(pid),
                "/T",
                "/F",
              ]),
            )
            .pipe(Effect.ignore({ log: true }), runPromise)
      : undefined;
  const environmentProvider = copilotEnvironmentProvider(input.environment);
  const savedProviders = async (): Promise<SavedProviders> => {
    if (environmentProvider !== undefined) return environmentProvider;
    try {
      return await client.rpc.providers.config.read();
    } catch {
      // The cause is left out: it can quote the file, which holds API keys.
      await runPromise(Effect.logWarning("copilot.saved-providers-failed"));
      return { providers: [], models: [] };
    }
  };
  const modelRegistrar = (session: SdkSession): OpenedSession["registerModel"] => {
    const models = new Set<string>();
    const providers = new Set<string>();
    return async (selected) => {
      if (!selected.includes("/") || models.has(selected)) return;
      const saved = await savedProviders();
      const model = saved.models.find((candidate) => savedModelId(candidate) === selected);
      if (model === undefined) return;
      // Copilot refuses a provider the session already has.
      const added = providers.has(model.provider)
        ? []
        : saved.providers
            .map(({ provider }) => provider)
            .filter(({ name }) => name === model.provider);
      await session.rpc.provider.add({
        // The runtime takes every saved type; the SDK's types leave out `local_model`.
        providers: added as SessionProviders,
        models: [model],
      });
      models.add(selected);
      providers.add(model.provider);
    };
  };
  /**
   * The runtime refuses to create a session on a model from `providers.json`, and takes the saved
   * credentials only through `provider.add`. Such a session opens without the model, then switches.
   */
  const openOnModel = async (
    { model, ...options }: CopilotSessionOptions,
    open: (options: CopilotSessionOptions) => Promise<SdkSession>,
    discard: (session: SdkSession) => Promise<void>,
  ): Promise<OpenedSession> => {
    const isSaved =
      model?.includes("/") === true &&
      (await savedProviders()).models.some((candidate) => savedModelId(candidate) === model);
    if (!isSaved) {
      const session = await open(
        underCompanyPolicy({ ...options, ...(model === undefined ? {} : { model }) }),
      );
      return { session, registerModel: modelRegistrar(session) };
    }
    const { reasoningEffort, contextTier, ...inference } = options.inference ?? {};
    const session = await open(underCompanyPolicy({ ...options, inference }));
    const registerModel = modelRegistrar(session);
    try {
      await registerModel(model);
      await switchModel(session, model, {
        ...(reasoningEffort === undefined ? {} : { reasoningEffort }),
        ...(contextTier === undefined ? {} : { contextTier }),
      });
    } catch (cause) {
      await discard(session).catch(() => undefined);
      throw cause;
    }
    return { session, registerModel };
  };
  const deleteSession = async (session: SdkSession) => {
    try {
      await session.disconnect();
    } finally {
      await client.deleteSession(session.sessionId);
    }
  };
  /** The user's own MCP servers start in every session that does not name them as disabled. */
  const createIsolatedSession = async (options: CopilotSessionOptions) => {
    const { servers } = await client.rpc.mcp.discover(
      options.workingDirectory === undefined ? {} : { workingDirectory: options.workingDirectory },
    );
    const { session } = await openOnModel(
      {
        ...options,
        mcp: {
          ...options.mcp,
          disabledServers: [
            ...(options.mcp?.disabledServers ?? []),
            ...servers.map(({ name }) => name),
          ],
        },
      },
      (isolated) => client.createSession(isolated),
      deleteSession,
    );
    return session;
  };
  const savedReasoningEfforts = readSavedReasoningEfforts(input).pipe(
    Effect.provideService(FileSystem.FileSystem, yield* FileSystem.FileSystem),
    Effect.provideService(Path.Path, yield* Path.Path),
  );
  const ownModels = async () => {
    const { models } = await savedProviders();
    if (models.length === 0 || environmentProvider !== undefined) {
      return models.map((model) => savedModel(model, undefined));
    }
    const efforts = await runPromise(savedReasoningEfforts);
    return models.map((model) => savedModel(model, efforts.get(savedModelId(model))));
  };
  const handle: CopilotClientHandle = {
    ping: async () => {
      await client.ping();
    },
    version: async () => (await client.getStatus()).version,
    auth: async () => {
      const auth = await client.getAuthStatus();
      return {
        isAuthenticated: auth.isAuthenticated,
        login: auth.login,
        authType: auth.authType,
      };
    },
    beginSignIn: async (request) => (await client.rpc.account.authenticate.begin(request)).flowId,
    advanceSignIn: (flowId, allowPlaintext) =>
      client.rpc.account.authenticate.advance({
        flowId,
        ...(allowPlaintext === undefined ? {} : { allowPlaintext }),
      }),
    cancelSignIn: async (flowId) => {
      await client.rpc.account.authenticate.cancel({ flowId });
    },
    useAccount: async (accountId) => {
      // Only a session can select an account, and Copilot remembers the choice.
      const session = await createIsolatedSession(COPILOT_ISOLATED_SESSION);
      try {
        await session.rpc.account.setActive({ accountId });
      } finally {
        await deleteSession(session);
      }
    },
    signOut: async () => {
      await client.rpc.account.logoutCurrent();
    },
    account: async () => {
      const { authInfo } = await client.rpc.account.getCurrentAuth();
      const user =
        authInfo !== undefined && "copilotUser" in authInfo ? authInfo.copilotUser : undefined;
      return {
        plan: user?.copilot_plan,
        quotaReset: user?.quota_reset_date_utc ?? user?.quota_reset_date,
        chatEnabled: user?.chat_enabled,
        canSignUp: user?.can_signup_for_limited,
      };
    },
    settings: async () => (await client.rpc.user.settings.get()).settings,
    models: async () => {
      const own = await ownModels();
      try {
        return [...(await client.listModels()), ...own];
      } catch (cause) {
        if (own.length > 0 && failureReason(cause) === "not_signed_in") return own;
        throw cause;
      }
    },
    ownModels,
    autoTiers: async () => {
      const { auto } = await client.rpc.models.list({});
      return (auto?.tiers ?? []).flatMap((tier) =>
        tier.status?.pickerVisible !== false && (tier.type === "auto" || tier.type === "fusion")
          ? [{ ...tier, isDefault: tier.id === auto?.defaultTier }]
          : [],
      );
    },
    quota: () => client.rpc.account.getQuota({}),
    skills: async (cwd) => (await client.rpc.skills.discover({ projectPaths: [cwd] })).skills,
    agents: async (cwd) => (await client.rpc.agents.discover({ projectPaths: [cwd] })).agents,
    projectAgentServers: async (cwd) =>
      projectAgentServers((await client.rpc.agents.discover({ projectPaths: [cwd] })).agents),
    createSession: async ({ sessionId, ...options }) =>
      sessionHandle(
        await openOnModel(
          options,
          (opened) => client.createSession({ ...opened, sessionId }),
          deleteSession,
        ),
        endProcessTree,
      ),
    saveSession: async (sessionId) => {
      await client.rpc.sessions.save({ sessionId, force: true });
    },
    resumeSession: async (sessionId, options) =>
      sessionHandle(
        await openOnModel(
          options,
          // Otherwise it resumes on its last model, which cannot be left while unregistered.
          (opened) =>
            client.resumeSession(sessionId, {
              ...opened,
              ...(options.model === undefined ? {} : { model: options.model }),
            }),
          (session) => session.disconnect(),
        ),
        endProcessTree,
      ),
    isOpenElsewhere: async (sessionId) =>
      (await client.rpc.sessions.checkInUse({ sessionIds: [sessionId] })).inUse.includes(sessionId),
    forkSession: async (sessionId, toEventId) =>
      (
        await client.rpc.sessions.fork({
          sessionId,
          ...(toEventId === undefined ? {} : { toEventId }),
        })
      ).sessionId,
    complete: async (options, message) => {
      const session = await createIsolatedSession(options);
      try {
        return (await session.sendAndWait(message, COMPLETE_TIMEOUT_MS))?.data.content ?? "";
      } finally {
        await deleteSession(session);
      }
    },
  };
  return handle;
});

export class CopilotSdk extends Context.Reference<{
  /** Starts the CLI's headless runtime; it stops with the scope. */
  readonly open: (
    input: CopilotClientInput,
  ) => Effect.Effect<
    CopilotClientHandle,
    CopilotSdkError,
    ChildProcessSpawner.ChildProcessSpawner | FileSystem.FileSystem | Path.Path | Scope.Scope
  >;
}>("@t3tools/provider-copilot/server/CopilotSdk", {
  defaultValue: () => ({ open: openClient }),
}) {}
