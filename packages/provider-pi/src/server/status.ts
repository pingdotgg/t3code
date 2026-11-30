import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import {
  type CustomModelSetting,
  PositiveInt,
  type ServerProvider,
  type ServerProviderModel,
} from "@t3tools/contracts";
import type { PiSettings } from "../settings.ts";
import { PI_FAMILY, type PiFamily } from "./family.ts";
import { causeErrorTag } from "@t3tools/shared/observability";
import { resolveSpawnCommand } from "@t3tools/shared/shell";
import {
  brokenVersionDetail,
  noCompatibilityPolicy,
  type ProviderCompatibilityLookup,
} from "@t3tools/provider-core/server/compatibility";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Stream from "effect/Stream";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as Option from "effect/Option";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as HttpClient from "effect/http/HttpClient";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import { buildPiRpcLaunch, resolvePiLaunchArgs } from "./mcpInjection.ts";
import {
  makePiRpcConnection,
  PiRpcError,
  PiRpcTimeoutError,
  piRecordField as recordField,
  piRecordString as recordString,
} from "./rpc.ts";
import * as ProviderLatestVersions from "@t3tools/provider-core/server/ProviderLatestVersions";
import {
  buildServerProvider,
  DEFAULT_TIMEOUT_MS,
  isCommandMissingCause,
  parseCliVersionResult,
  providerModelsFromSettings,
  providerProbeEnvironment,
  spawnAndCollect,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import {
  enrichProviderSnapshotWithVersionAdvisory,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import { EMPTY_PI_MODEL_CAPABILITIES, piModelCapabilities } from "./modelCapabilities.ts";
import {
  parsePiDiscoveredCommands,
  withPiBuiltinSlashCommands,
  type PiDiscoveredCommands,
} from "./commands.ts";

const piPresentation = (family: PiFamily) =>
  ({
    displayName: PI_FAMILY[family].label,
    showInteractionModeToggle: false,
    supportedRuntimeModes:
      family === "codey"
        ? (["approval-required", "auto-accept-edits", "auto", "full-access"] as const)
        : (["approval-required", "auto-accept-edits", "full-access"] as const),
    ...(family === "codey" ? { runtimeModesWithoutSlashCommands: ["auto"] as const } : {}),
    reportsContextWindow: true,
  }) as const;

const VERSION_PROBE_TIMEOUT_MS = 10_000;
const PI_RPC_DISCOVERY_TIMEOUT_MS = 30_000;
const PI_TEXT_GENERATION_DISCOVERY_TIMEOUT_MS = 5_000;
const CODEY_PASSIVE_PROBE_ARGS = [
  "--mode",
  "rpc",
  "--no-session",
  "--no-extensions",
  "--no-tools",
  "--no-mcp",
  "--no-approve",
  "--offline",
] as const;
const CODEY_PASSIVE_PROBE_TIMEOUT_MS = 5_000;
const CODEY_CUSTOM_CATALOG_MAX_BYTES = 256 * 1024;

const decodePiAuthCheck = Schema.decodeUnknownOption(
  Schema.fromJsonString(Schema.Struct({ reason: Schema.optional(Schema.String) })),
);

const decodeCodeySpeed = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      auth: Schema.Literal("chatgpt-oauth"),
      eligibility: Schema.Literal("unverified"),
      models: Schema.Record(
        Schema.String,
        Schema.Array(Schema.Literals(["priority", "ultrafast"])),
      ),
    }),
  ),
);
type CodeySpeedModels = Readonly<Record<string, ReadonlyArray<"priority" | "ultrafast">>>;

const catalogText = (maxLength: number) =>
  Schema.String.check(
    Schema.makeFilter((value) => value.trim().length > 0),
    Schema.isMaxLength(maxLength),
    Schema.isPattern(/^[^\p{Cc}\p{Cf}\p{Zl}\p{Zp}]+$/u),
  );
const CatalogThinkingLevel = Schema.Literals([
  "off",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
]);
const CatalogThinkingMapping = Schema.optionalKey(Schema.NullOr(CatalogThinkingLevel));
const CodeyCatalogModel = Schema.Struct({
  provider: Schema.String.check(Schema.isPattern(/^[a-z][a-z0-9_-]{0,39}$/)),
  providerLabel: Schema.String.check(Schema.isPattern(/^[A-Za-z][A-Za-z0-9_-]{0,39}$/)),
  api: Schema.Literals(["openai-completions", "openai-responses", "anthropic-messages"]),
  id: catalogText(256),
  name: catalogText(297),
  reasoning: Schema.Boolean,
  thinkingLevelMap: Schema.optionalKey(
    Schema.Struct({
      off: CatalogThinkingMapping,
      minimal: CatalogThinkingMapping,
      low: CatalogThinkingMapping,
      medium: CatalogThinkingMapping,
      high: CatalogThinkingMapping,
      xhigh: CatalogThinkingMapping,
      max: CatalogThinkingMapping,
    }),
  ),
  contextWindow: PositiveInt,
  maxTokens: PositiveInt,
});
const decodeCodeyCustomCatalog = Schema.decodeUnknownOption(
  Schema.fromJsonString(
    Schema.Struct({
      version: Schema.Literal(1),
      models: Schema.Array(CodeyCatalogModel),
    }),
  ),
  { onExcessProperty: "error" },
);

interface PiDiscovery extends PiDiscoveredCommands {
  readonly models: ReadonlyArray<ServerProviderModel>;
  readonly authenticated: boolean;
  /** Pi's active model when Pi lists no model of its provider, so it cannot start a turn. */
  readonly unavailableActiveModel: { readonly provider: string; readonly id: string } | undefined;
  /** Pi without extensions can load no model, so text generation fails for every entry. */
  readonly textGenerationUnavailable: boolean;
}

function piModelsFromSettings(
  family: PiFamily,
  customModels: ReadonlyArray<CustomModelSetting> | undefined,
  discovered: ReadonlyArray<ServerProviderModel> = [],
): ReadonlyArray<ServerProviderModel> {
  return providerModelsFromSettings(
    [
      {
        slug: "default",
        name: `${PI_FAMILY[family].label} default`,
        isCustom: false,
        capabilities: EMPTY_PI_MODEL_CAPABILITIES,
      },
      ...discovered,
    ],
    customModels ?? [],
    EMPTY_PI_MODEL_CAPABILITIES,
  );
}

function parseDiscoveredModels(
  data: unknown,
  state: unknown,
  codeySpeed?: CodeySpeedModels,
): Result.Result<ReadonlyArray<ServerProviderModel>, PiRpcError> {
  const models = recordField(data, "models");
  if (!Array.isArray(models)) {
    return Result.fail(
      new PiRpcError({ operation: "get_available_models", detail: "Invalid model inventory" }),
    );
  }
  const activeModel = recordField(state, "model");
  const activeProvider = recordString(activeModel, "provider");
  const activeModelId = recordString(activeModel, "id");
  const seen = new Set<string>();
  const parsed: Array<ServerProviderModel> = [];
  for (const model of models) {
    const provider = recordString(model, "provider");
    const id = recordString(model, "id");
    if (provider === undefined || id === undefined || provider.trim() === "" || id.trim() === "") {
      return Result.fail(
        new PiRpcError({ operation: "get_available_models", detail: "Invalid model identity" }),
      );
    }
    const slug = `${provider}/${id}`;
    if (seen.has(slug)) continue;
    seen.add(slug);
    const codexSpeedRoute = codeySpeed !== undefined && provider === "openai-codex";
    const tiers =
      codexSpeedRoute &&
      recordString(model, "api") === "openai-codex-responses" &&
      recordString(model, "baseUrl") === "https://chatgpt.com/backend-api" &&
      Object.hasOwn(codeySpeed, id)
        ? codeySpeed[id]
        : undefined;
    parsed.push({
      slug,
      name: recordString(model, "name") ?? slug,
      subProvider: provider,
      isCustom: false,
      capabilities: piModelCapabilities(
        model,
        provider === activeProvider && id === activeModelId
          ? recordString(state, "thinkingLevel")
          : undefined,
        codexSpeedRoute
          ? {
              tiers: tiers?.map((id) => ({
                id,
                name: id === "priority" ? "Fast" : "Ultrafast",
                description:
                  "Requests this speed for ChatGPT. Account eligibility is unverified. May use more of your allowance.",
              })),
            }
          : undefined,
      ),
    });
  }
  return Result.succeed(parsed);
}

const makePiDiscoveryConnection = Effect.fnUntraced(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd?: string,
  textGenerationLaunch = false,
  family: PiFamily = "pi",
) {
  const launch = buildPiRpcLaunch({
    launchArgs,
    environment,
    mcpSession: undefined,
    extensionPath: undefined,
    ephemeral: true,
    disableExtensions: textGenerationLaunch || family === "codey",
    disableTools: textGenerationLaunch || family === "codey",
    family,
    shortLived: true,
  });
  const connection = yield* makePiRpcConnection({
    command: piSettings.binaryPath || family,
    args: launch.args,
    cwd,
    env: launch.env,
  });
  yield* Stream.fromQueue(connection.events).pipe(
    Stream.runDrain,
    Effect.ignore,
    Effect.forkScoped,
  );
  return connection;
});

// A failed response echoes Pi's own `command` field as the operation, so log only names we sent.
const PI_LOGGED_RPC_OPERATIONS = new Set([
  "spawn",
  "read",
  "write",
  "exit",
  "terminate",
  "get_state",
  "get_available_models",
  "get_commands",
]);

const PI_PROJECT_TRUST_ARGUMENTS = new Set(["--approve", "-a", "--no-approve", "-na"]);

const readPiInventory = Effect.fn("PiProviderStatus.readPiInventory")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  timeoutMs: number,
  cwd: string | undefined,
  family: PiFamily,
) {
  const connection = yield* makePiDiscoveryConnection(
    piSettings,
    environment,
    launchArgs,
    cwd,
    false,
    family,
  );
  const stateData = yield* connection.request({ type: "get_state" }, timeoutMs);
  const modelsData = yield* connection.request({ type: "get_available_models" }, timeoutMs);
  const commandsData = yield* connection
    .request({ type: "get_commands" }, timeoutMs)
    .pipe(Effect.orElseSucceed(() => undefined));
  return { stateData, modelsData, commandsData };
}, Effect.scoped);

// Text generation runs Pi with --no-extensions, so it cannot load models that an
// extension or package registers. Listing models with that launch tells them apart.
const discoverPiTextGenerationModelSlugs = Effect.fn(
  "PiProviderStatus.discoverPiTextGenerationModelSlugs",
)(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd?: string,
) {
  const connection = yield* makePiDiscoveryConnection(
    piSettings,
    environment,
    launchArgs,
    cwd,
    true,
  );
  const modelsData = yield* connection.request({ type: "get_available_models" });
  const models = yield* Effect.fromResult(parseDiscoveredModels(modelsData, undefined));
  return new Set(models.map((model) => model.slug));
}, Effect.scoped);

const discoverPiViaRpc = Effect.fn("PiProviderStatus.discoverPiViaRpc")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  launchArgs: ReadonlyArray<string>,
  cwd: string | undefined,
  family: PiFamily,
) {
  const timeoutMs = resolveProviderProbeTimeoutMs(family, PI_RPC_DISCOVERY_TIMEOUT_MS, environment);
  // This optional probe must finish before the normal discovery deadline so
  // it cannot discard an otherwise usable catalog and authentication state.
  const textGenerationModelSlugsFiber =
    family === "codey"
      ? undefined
      : yield* discoverPiTextGenerationModelSlugs(piSettings, environment, launchArgs, cwd).pipe(
          // Pi exits before answering when launch args name a provider only an extension registers.
          Effect.catchIf(
            (error) =>
              error._tag === "PiRpcError" &&
              (error.operation === "read" || error.operation === "exit"),
            () => Effect.succeed(new Set<string>()),
          ),
          Effect.orElseSucceed(() => undefined),
          Effect.timeoutOrElse({
            duration: PI_TEXT_GENERATION_DISCOVERY_TIMEOUT_MS,
            orElse: () => Effect.void,
          }),
          Effect.forkScoped,
        );
  const speedCatalog =
    family === "codey" && !launchArgs.includes("--api-key")
      ? yield* runCodeyPassiveProbe(
          piSettings,
          environment,
          cwd,
          "--codex-speed-capabilities",
          16_384,
        ).pipe(
          Effect.map(
            (result) =>
              Option.getOrUndefined(Option.flatMap(result, decodeCodeySpeed))?.models ?? {},
          ),
          Effect.forkScoped,
        )
      : undefined;
  const customCatalog =
    family === "codey"
      ? yield* runCodeyPassiveProbe(
          piSettings,
          environment,
          cwd,
          "--custom-provider-catalog",
          CODEY_CUSTOM_CATALOG_MAX_BYTES,
        ).pipe(
          Effect.map(
            (result) =>
              Option.getOrUndefined(Option.flatMap(result, decodeCodeyCustomCatalog))?.models ?? [],
          ),
          Effect.forkScoped,
        )
      : undefined;
  const { stateData, modelsData, commandsData } = yield* readPiInventory(
    piSettings,
    environment,
    launchArgs,
    timeoutMs,
    cwd,
    family,
  ).pipe(
    // Pi's RPC mode reads stdin only after session_start, so a startup dialog (an MCP adapter asking
    // to approve a project server) can never be answered and Pi exits. Retry declining project trust
    // unless the user chose a trust mode, so trusted projects keep their project-local models.
    Effect.catchIf(
      (error) =>
        error._tag === "PiRpcError" &&
        (error.operation === "read" || error.operation === "exit") &&
        !launchArgs.some((arg) => PI_PROJECT_TRUST_ARGUMENTS.has(arg)),
      () =>
        readPiInventory(
          piSettings,
          environment,
          [...launchArgs, "--no-approve"],
          timeoutMs,
          cwd,
          family,
        ),
    ),
  );
  const rpcModels = yield* Effect.fromResult(
    parseDiscoveredModels(
      modelsData,
      stateData,
      speedCatalog ? yield* Fiber.join(speedCatalog) : family === "codey" ? {} : undefined,
    ),
  );
  const { slashCommands, skills } = parsePiDiscoveredCommands(commandsData);
  const textGenerationModelSlugs =
    textGenerationModelSlugsFiber === undefined
      ? undefined
      : yield* Fiber.join(textGenerationModelSlugsFiber);
  // Pi lists only models of providers it holds credentials for, including extension, virtual and
  // --api-key ones. Turns need only the provider's credentials, so uncatalogued model ids still run.
  const activeModel = recordField(stateData, "model");
  const activeProvider = recordString(activeModel, "provider");
  const activeModelId = recordString(activeModel, "id");
  const modelsBySlug = new Map(rpcModels.map((model) => [model.slug, model]));
  for (const model of customCatalog === undefined ? [] : yield* Fiber.join(customCatalog)) {
    const slug = `${model.provider}/${model.id}`;
    modelsBySlug.set(slug, {
      ...(modelsBySlug.get(slug) ?? { supportsTextGeneration: false }),
      slug,
      name: model.name,
      subProvider: model.provider,
      subProviderLabel: model.providerLabel,
      contextWindow: model.contextWindow,
      maxTokens: model.maxTokens,
      isCustom: false,
      capabilities: piModelCapabilities(
        model,
        model.provider === activeProvider && model.id === activeModelId
          ? recordString(stateData, "thinkingLevel")
          : undefined,
      ),
    });
  }
  const discoveredModels = [...modelsBySlug.values()];
  return {
    models:
      textGenerationModelSlugs === undefined
        ? discoveredModels
        : discoveredModels.map((model) =>
            textGenerationModelSlugs.has(model.slug)
              ? model
              : { ...model, supportsTextGeneration: false },
          ),
    slashCommands: withPiBuiltinSlashCommands(slashCommands),
    skills,
    authenticated: discoveredModels.length > 0,
    unavailableActiveModel:
      activeProvider !== undefined &&
      activeModelId !== undefined &&
      !discoveredModels.some((model) => model.subProvider === activeProvider)
        ? { provider: activeProvider, id: activeModelId }
        : undefined,
    textGenerationUnavailable:
      family === "codey" ? rpcModels.length === 0 : textGenerationModelSlugs?.size === 0,
  } satisfies PiDiscovery;
}, Effect.scoped);

export const discoverPiCommandsForCwd = Effect.fn("discoverPiCommandsForCwd")(
  function* (
    piSettings: PiSettings,
    environment: NodeJS.ProcessEnv,
    cwd: string,
    family: PiFamily = "pi",
  ) {
    const launchArgs = resolvePiLaunchArgs(piSettings.launchArgs, family);
    if (!launchArgs.ok) {
      return yield* new PiRpcError({ operation: "launch", detail: launchArgs.message });
    }
    const connection = yield* makePiDiscoveryConnection(
      piSettings,
      providerProbeEnvironment(environment),
      launchArgs.args,
      cwd,
      false,
      family,
    );
    // A failed read must not replace a previously usable workspace catalog with an empty one.
    const commandsData = yield* connection.request(
      { type: "get_commands" },
      resolveProviderProbeTimeoutMs(family, PI_RPC_DISCOVERY_TIMEOUT_MS, environment),
    );
    const { slashCommands, skills } = parsePiDiscoveredCommands(commandsData);
    return { slashCommands: withPiBuiltinSlashCommands(slashCommands), skills };
  },
  Effect.scoped,
  (effect, _settings, environment, _cwd, family = "pi") => {
    const timeoutMs = resolveProviderProbeTimeoutMs(
      family,
      PI_RPC_DISCOVERY_TIMEOUT_MS,
      environment,
    );
    return effect.pipe(
      Effect.timeoutOrElse({
        duration: timeoutMs,
        orElse: () => Effect.fail(new PiRpcTimeoutError({ operation: "discovery", timeoutMs })),
      }),
    );
  },
);

export const runPiVersionCommand = Effect.fn("PiProviderStatus.runPiVersionCommand")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  cwd?: string,
  family: PiFamily = "pi",
  flags: string | ReadonlyArray<string> = "--version",
  maxStdoutBytes?: number,
) {
  const command = piSettings.binaryPath || family;
  const spawnCommand = yield* resolveSpawnCommand(
    command,
    typeof flags === "string" ? [flags] : [...flags],
    {
      env: environment,
    },
  );
  return yield* spawnAndCollect(
    command,
    ChildProcess.make(spawnCommand.command, spawnCommand.args, {
      env: environment,
      ...(family === "codey" ? { extendEnv: false } : {}),
      shell: spawnCommand.shell,
      ...(cwd === undefined ? {} : { cwd }),
    }),
    maxStdoutBytes === undefined ? undefined : { maxStdoutBytes },
  );
});

const runCodeyPassiveProbe = Effect.fn("PiProviderStatus.runCodeyPassiveProbe")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv,
  cwd: string | undefined,
  flag: "--codex-speed-capabilities" | "--custom-provider-catalog",
  maxStdoutBytes: number,
) {
  const launch = buildPiRpcLaunch({
    launchArgs: [],
    environment,
    mcpSession: undefined,
    extensionPath: undefined,
  });
  return yield* runPiVersionCommand(
    piSettings,
    launch.env,
    cwd,
    "codey",
    [flag, ...CODEY_PASSIVE_PROBE_ARGS],
    maxStdoutBytes,
  ).pipe(
    Effect.filterOrFail(
      (result) => result.code === 0,
      () => undefined,
    ),
    Effect.map((result) => result.stdout),
    Effect.timeout(CODEY_PASSIVE_PROBE_TIMEOUT_MS),
    Effect.option,
  );
});

/**
 * Explains why Pi's active model cannot start a turn. Asks `pi auth check` whether credentials
 * are missing, without refreshing or printing them. That command cannot see
 * extension providers or a runtime --api-key, so it only refines Pi's own unavailable verdict,
 * and is skipped when launch args supply the key.
 */
const describeUnavailablePiModel = Effect.fn("PiProviderStatus.describeUnavailablePiModel")(
  function* (
    piSettings: PiSettings,
    environment: NodeJS.ProcessEnv,
    launchArgs: ReadonlyArray<string>,
    model: { readonly provider: string; readonly id: string },
    family: PiFamily,
  ) {
    const name = PI_FAMILY[family].label;
    const label = `${name} default (${model.provider}/${model.id})`;
    const unavailable = `${label} uses ${model.provider}, which has no available models in ${name}. Choose another model, or check that provider's setup and the ${name} launch arguments.`;
    if (launchArgs.includes("--api-key")) {
      return unavailable;
    }
    const command = piSettings.binaryPath || family;
    const output = yield* resolveSpawnCommand(
      command,
      ["auth", "check", "--provider", model.provider, "--json", "--no-refresh"],
      { env: environment },
    ).pipe(
      Effect.flatMap((spawnCommand) =>
        spawnAndCollect(
          command,
          ChildProcess.make(spawnCommand.command, spawnCommand.args, {
            env: environment,
            ...(family === "codey" ? { extendEnv: false } : {}),
            shell: spawnCommand.shell,
          }),
        ),
      ),
      Effect.timeout(resolveProviderProbeTimeoutMs(family, DEFAULT_TIMEOUT_MS, environment)),
      Effect.option,
    );
    const missingCredentials = Option.exists(
      Option.flatMap(output, (result) => decodePiAuthCheck(result.stdout)),
      (check) => check.reason === "credentials_not_configured",
    );
    return missingCredentials
      ? `${label} has no credentials configured for ${model.provider}. Choose another model, or run \`${family}\` in a terminal and use /login or configure its API key.`
      : unavailable;
  },
);

export const buildInitialPiProviderSnapshot = Effect.fn(
  "PiProviderStatus.buildInitialPiProviderSnapshot",
)(function* (
  piSettings: PiSettings,
  family: PiFamily = "pi",
): Effect.fn.Return<ServerProviderDraft> {
  const { label } = PI_FAMILY[family];
  const checkedAt = yield* Effect.map(DateTime.now, DateTime.formatIso);
  const models = piModelsFromSettings(family, piSettings.customModels);
  if (!piSettings.enabled) {
    return buildServerProvider({
      presentation: piPresentation(family),
      enabled: false,
      checkedAt,
      models,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: `${label} is disabled in T3 Code settings.`,
      },
    });
  }
  return buildServerProvider({
    presentation: piPresentation(family),
    enabled: true,
    checkedAt,
    models,
    probe: {
      installed: true,
      version: null,
      status: "warning",
      auth: { status: "unknown" },
      message: `Checking ${label} CLI availability...`,
    },
  });
});

export const checkPiProviderStatus = Effect.fn("checkPiProviderStatus")(function* (
  piSettings: PiSettings,
  environment: NodeJS.ProcessEnv = process.env,
  cwd?: string,
  compatibility: ProviderCompatibilityLookup = noCompatibilityPolicy,
  family: PiFamily = "pi",
): Effect.fn.Return<ServerProviderDraft, never, ChildProcessSpawner.ChildProcessSpawner> {
  const { label } = PI_FAMILY[family];
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const fallbackModels = piModelsFromSettings(family, piSettings.customModels);

  if (!piSettings.enabled) {
    return buildServerProvider({
      presentation: piPresentation(family),
      enabled: false,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown" },
        message: `${label} is disabled in T3 Code settings.`,
      },
    });
  }

  const probeEnvironment = providerProbeEnvironment(environment);
  const versionResult = yield* runPiVersionCommand(
    piSettings,
    probeEnvironment,
    undefined,
    family,
  ).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs(family, VERSION_PROBE_TIMEOUT_MS, environment),
    ),
    Effect.result,
  );

  if (Result.isFailure(versionResult)) {
    const error = versionResult.failure;
    yield* Effect.logWarning(`${label} CLI health check failed.`, { errorTag: error._tag });
    return buildServerProvider({
      presentation: piPresentation(family),
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: !isCommandMissingCause(error),
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: isCommandMissingCause(error)
          ? family === "codey"
            ? "Codey CLI (`codey`) is not installed or not on PATH. Install Codey on the T3 Code server or set its binary path."
            : "Pi CLI (`pi`) is not installed or not on PATH. Install with `npm install -g --ignore-scripts @earendil-works/pi-coding-agent`."
          : `Failed to execute ${label} CLI health check.`,
      },
    });
  }

  if (Option.isNone(versionResult.success)) {
    return buildServerProvider({
      presentation: piPresentation(family),
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: `${label} CLI is installed but timed out while running \`${family} --version\`.`,
      },
    });
  }

  const versionOutput = versionResult.success.value;
  const version = parseCliVersionResult(versionOutput);
  if (versionOutput.code !== 0) {
    return buildServerProvider({
      presentation: piPresentation(family),
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: `${label} CLI is installed but failed to run.`,
      },
    });
  }

  if (version === null) {
    return buildServerProvider({
      presentation: piPresentation(family),
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version: null,
        status: "error",
        auth: { status: "unknown" },
        message: `T3 Code could not determine the ${label} version. Update ${label}, then refresh its status.`,
      },
    });
  }

  const runtimeVersion =
    family === "pi"
      ? version
      : yield* runPiVersionCommand(piSettings, probeEnvironment, cwd, family, "--pi-version").pipe(
          Effect.timeout(
            resolveProviderProbeTimeoutMs(family, VERSION_PROBE_TIMEOUT_MS, environment),
          ),
          Effect.map((output) => (output.code === 0 ? parseCliVersionResult(output) : null)),
          Effect.orElseSucceed(() => null),
        );
  // Older Pi runtimes persist background set_thinking_level as the user's global default.
  const broken =
    runtimeVersion === null
      ? "T3 Code could not determine Codey's Pi runtime version from `codey --pi-version`. Update Codey, then refresh its status."
      : brokenVersionDetail({
          name: family === "pi" ? label : "Codey's Pi runtime",
          version: runtimeVersion,
          advisory: yield* compatibility(PI_FAMILY.pi.driver, runtimeVersion),
        });
  if (broken !== undefined) {
    return buildServerProvider({
      presentation: piPresentation(family),
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: broken,
      },
    });
  }

  const resolvedLaunchArgs = resolvePiLaunchArgs(piSettings.launchArgs, family);
  if (!resolvedLaunchArgs.ok) {
    return buildServerProvider({
      presentation: piPresentation(family),
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "error",
        auth: { status: "unknown" },
        message: resolvedLaunchArgs.message,
      },
    });
  }

  const discoveryExit = yield* discoverPiViaRpc(
    piSettings,
    probeEnvironment,
    resolvedLaunchArgs.args,
    cwd,
    family,
  ).pipe(
    Effect.timeoutOption(
      resolveProviderProbeTimeoutMs(family, PI_RPC_DISCOVERY_TIMEOUT_MS, environment),
    ),
    Effect.exit,
  );
  if (Exit.isFailure(discoveryExit)) {
    const failure = Cause.findErrorOption(discoveryExit.cause);
    yield* Effect.logWarning(`${label} RPC discovery failed.`, {
      errorTag: causeErrorTag(discoveryExit.cause),
      ...(Option.isSome(failure) && PI_LOGGED_RPC_OPERATIONS.has(failure.value.operation)
        ? { operation: failure.value.operation }
        : {}),
    });
    return buildServerProvider({
      presentation: piPresentation(family),
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "ready",
        auth: { status: "unknown" },
        message: `${label} is available, but T3 Code could not refresh its models and commands. The live session will retry startup.`,
      },
    });
  }
  if (Option.isNone(discoveryExit.value)) {
    return buildServerProvider({
      presentation: piPresentation(family),
      enabled: piSettings.enabled,
      checkedAt,
      models: fallbackModels,
      probe: {
        installed: true,
        version,
        status: "ready",
        auth: { status: "unknown" },
        message: `${label} is available, but model and command discovery needs interactive input. The live session will handle it.`,
      },
    });
  }

  const discovery = discoveryExit.value.value;
  const models = piModelsFromSettings(family, piSettings.customModels, discovery.models);
  const message = !discovery.authenticated
    ? family === "codey"
      ? "Codey has no usable models. Run `codey auth login <provider>` on the server using this instance’s agent configuration directory."
      : "Pi has no usable models. Run `pi` in a terminal and use /login, or configure an API key in ~/.pi/agent."
    : discovery.unavailableActiveModel === undefined
      ? undefined
      : yield* describeUnavailablePiModel(
          piSettings,
          probeEnvironment,
          resolvedLaunchArgs.args,
          discovery.unavailableActiveModel,
          family,
        );
  return {
    ...buildServerProvider({
      presentation: piPresentation(family),
      enabled: piSettings.enabled,
      checkedAt,
      models,
      slashCommands: discovery.slashCommands,
      skills: discovery.skills,
      probe: {
        installed: true,
        version,
        // Other Pi models still work when only the default is unavailable, so keep the picker usable.
        status: discovery.authenticated ? "ready" : "warning",
        auth: {
          status: discovery.authenticated ? "authenticated" : "unauthenticated",
          type: family,
        },
        ...(message === undefined ? {} : { message }),
      },
    }),
    ...(discovery.textGenerationUnavailable ? { supportsTextGeneration: false } : {}),
  };
});

export const enrichPiSnapshot = (input: {
  readonly snapshot: ServerProvider;
  readonly maintenanceCapabilities: ProviderMaintenanceCapabilities;
  readonly enableProviderUpdateChecks?: boolean;
  readonly publishSnapshot: (snapshot: ServerProvider) => Effect.Effect<void>;
}): Effect.Effect<
  void,
  never,
  HttpClient.HttpClient | ProviderLatestVersions.ProviderLatestVersions
> => {
  const { snapshot, publishSnapshot } = input;
  return enrichProviderSnapshotWithVersionAdvisory(snapshot, input.maintenanceCapabilities, {
    enableProviderUpdateChecks: input.enableProviderUpdateChecks,
  }).pipe(
    Effect.flatMap((enrichedSnapshot) => publishSnapshot(enrichedSnapshot)),
    Effect.catchCause((cause) =>
      Effect.logWarning("Pi version advisory enrichment failed", {
        errorTag: causeErrorTag(cause),
      }),
    ),
    Effect.asVoid,
  );
};
