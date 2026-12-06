import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import {
  ACP_REGISTRY_LEGACY_SESSION_CURSOR_MAX_LENGTH,
  ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH,
  AcpRegistryListProvidersResult,
  AcpRegistryOperationError,
  type AcpRegistryListSessionsResult,
  AcpRegistryProbeResult,
  type AcpRegistryProbeAuthMethod,
  type AcpRegistryProbeModel,
  type AcpRegistryUrlAuthAction,
  type ProviderInstanceId,
  type ServerProviderSkill,
  type ServerProviderSlashCommand,
} from "@t3tools/contracts";
import { AcpRegistrySettings } from "../settings.ts";
import * as SecureRandom from "effect/crypto/SecureRandom";
import * as Deferred from "effect/Deferred";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Ref from "effect/Ref";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import * as PtyAdapter from "@t3tools/shared/PtyAdapter";
import * as AcpRegistrySupport from "./AcpRegistrySupport.ts";
import {
  findModelConfigOption,
  parseSessionModeState,
} from "@t3tools/provider-acp/server/runtimeModel";
import {
  acpProviderOptionDescriptors,
  flattenSelectChoices,
  isAcpThoughtLevelOption,
} from "@t3tools/provider-acp/server/sessionConfig";
import * as AcpRegistryRuntimeCoordinator from "./AcpRegistryRuntimeCoordinator.ts";
import * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";

const MAX_AUTH_METHODS = 32;
const MAX_MODELS = 256;
const MAX_ID_LENGTH = 128;
const MAX_NAME_LENGTH = 160;
const MAX_DESCRIPTION_LENGTH = 1_024;
const MAX_COMMAND_LINE_LENGTH = 2_048;
const PROBE_TIMEOUT_MS = 60_000;
// Agents that fetch their catalog after session setup (Qoder CLI, OpenCode) settle it in
// seconds, and agents that load many skills on startup can advertise commands as late.
// The probe session is deleted afterwards, so anything later is lost until a turn runs.
const COMMAND_ADVERTISEMENT_GRACE = "5 seconds";
const MODEL_ADVERTISEMENT_GRACE = "5 seconds";
const PROBE_SESSION_DELETE_TIMEOUT = "5 seconds";
const MODEL_DISCOVERY_BATCH_TIMEOUT = "30 seconds";
// Large catalogs list well over a hundred models; batches let the picker fill in as they finish.
const MODEL_DISCOVERY_BATCH_SIZE = 24;
const encodeJson = Schema.encodeEffect(Schema.fromJsonString(Schema.Unknown));

const boundedText = (value: string, maximumLength: number): string =>
  value.trim().slice(0, maximumLength);

const boundedOpaqueValue = (value: string, maximumLength: number): string | undefined =>
  value.length > 0 && value === value.trim() && value.length <= maximumLength ? value : undefined;

const boundedNonBlankPath = (value: string, maximumLength: number): string | undefined =>
  value.length <= maximumLength && value.trim().length > 0 ? value : undefined;

/**
 * The session's reasoning option with the levels a model advertises in `_meta`, in the
 * shape Grok uses. Null when the model has none, undefined when it says nothing.
 */
function advertisedReasoningEffort(
  option: EffectAcpSchema.SessionConfigOption | undefined,
  meta: Readonly<Record<string, unknown>> | null | undefined,
): AcpRegistryProbeModel["reasoningEffort"] {
  if (option?.type !== "select" || meta == null) return undefined;
  if (meta.supportsReasoningEffort === false) return null;
  if (!Array.isArray(meta.reasoningEfforts)) return undefined;
  const options = meta.reasoningEfforts.flatMap((level: unknown) =>
    typeof level === "object" &&
    level !== null &&
    "value" in level &&
    typeof level.value === "string"
      ? [
          {
            value: level.value,
            name: "label" in level && typeof level.label === "string" ? level.label : level.value,
          },
        ]
      : [],
  );
  const currentValue = typeof meta.reasoningEffort === "string" ? meta.reasoningEffort : "";
  return (
    acpProviderOptionDescriptors({
      configOptions: [{ ...option, options, currentValue }],
      modeState: undefined,
    })[0] ?? null
  );
}

export function normalizeAcpRegistryWebUrl(value: string): string | undefined {
  if (value.length > 2_048 || !URL.canParse(value)) return undefined;
  const url = new URL(value);
  return url.protocol === "https:" || url.protocol === "http:" ? url.href : undefined;
}

function normalizedModel(id: string, candidate: AcpRegistryProbeModel): AcpRegistryProbeModel {
  return {
    id,
    name: boundedText(candidate.name, MAX_NAME_LENGTH) || id,
    description:
      candidate.description === null
        ? null
        : boundedText(candidate.description, MAX_DESCRIPTION_LENGTH) || null,
  };
}

function normalizeModels(
  candidates: ReadonlyArray<AcpRegistryProbeModel>,
  currentModelId: string | null,
): ReadonlyArray<AcpRegistryProbeModel> {
  const seen = new Set<string>();
  const models: Array<AcpRegistryProbeModel> = [];
  for (const candidate of candidates) {
    if (models.length === MAX_MODELS) break;
    const id = boundedOpaqueValue(candidate.id, MAX_ID_LENGTH);
    if (id === undefined || seen.has(id)) continue;
    seen.add(id);
    models.push(normalizedModel(id, candidate));
  }
  // Keep the running model visible even when its advertised position exceeds the cap.
  if (currentModelId !== null && models.length === MAX_MODELS && !seen.has(currentModelId)) {
    const current = candidates.find((candidate) => candidate.id === currentModelId);
    if (current !== undefined) {
      models[MAX_MODELS - 1] = normalizedModel(currentModelId, current);
    }
  }
  return models;
}

export interface AcpRegistryAuthSpawnContext {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
}

const SHELL_SAFE_TOKEN = /^[A-Za-z0-9_@%+=:,./-]+$/u;

function shellDisplayToken(token: string): string {
  return SHELL_SAFE_TOKEN.test(token) ? token : `'${token.replaceAll("'", `'\\''`)}'`;
}

function terminalAuthCommand(
  method: Extract<EffectAcpSchema.AuthMethod, { readonly type: "terminal" }>,
  spawn: AcpRegistryAuthSpawnContext,
): string | undefined {
  const environmentPrefix = Object.entries(method.env ?? {}).map(
    ([name, value]) => `${name}=${shellDisplayToken(value)}`,
  );
  const command = [spawn.command, ...spawn.args, ...(method.args ?? [])].map(shellDisplayToken);
  const displayCommand = [...environmentPrefix, ...command].join(" ");
  return displayCommand.length <= MAX_COMMAND_LINE_LENGTH ? displayCommand : undefined;
}

export function normalizeAcpRegistryAuthMethods(
  methods: ReadonlyArray<EffectAcpSchema.AuthMethod> | undefined,
  spawn?: AcpRegistryAuthSpawnContext,
): ReadonlyArray<AcpRegistryProbeAuthMethod> {
  const normalized: Array<AcpRegistryProbeAuthMethod> = [];
  for (const method of methods ?? []) {
    const id = boundedOpaqueValue(method.id, MAX_ID_LENGTH);
    if (id === undefined) continue;
    const type = method.type ?? "agent";
    const envVarNames =
      type === "env_var" && "vars" in method
        ? method.vars
            .flatMap((variable) => {
              const name = boundedOpaqueValue(variable.name, MAX_ID_LENGTH);
              return name === undefined ? [] : [name];
            })
            .slice(0, 16)
        : [];
    const command =
      spawn !== undefined && "type" in method && method.type === "terminal"
        ? terminalAuthCommand(method, spawn)
        : undefined;
    const link =
      type === "env_var" && "link" in method && method.link
        ? normalizeAcpRegistryWebUrl(method.link)
        : undefined;
    normalized.push({
      id,
      name: boundedText(method.name, MAX_NAME_LENGTH) || id,
      description:
        method.description == null
          ? null
          : boundedText(method.description, MAX_DESCRIPTION_LENGTH) || null,
      type,
      ...(command === undefined ? {} : { command }),
      ...(envVarNames.length > 0 ? { envVarNames } : {}),
      ...(link === undefined ? {} : { link }),
    });
    if (normalized.length === MAX_AUTH_METHODS) break;
  }
  return normalized;
}

export interface AcpRegistryAvailableCommands {
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
}

export interface AcpRegistryLiveConfiguration {
  readonly models: ReadonlyArray<AcpRegistryProbeModel>;
  readonly currentModelId: string | null;
  readonly configOptions: AcpRegistryProbeResult["configOptions"];
  readonly modelOptionIds?: NonNullable<AcpRegistryProbeResult["modelOptionIds"]>;
  // A single model from an explicit select is the agent's deliberate catalog
  // (e.g. an entitlement change), not a cold-start placeholder.
  readonly modelsFromModelSelect?: boolean;
}

export function acpRegistryLiveCatalogKey(
  configuration: Pick<AcpRegistryLiveConfiguration, "models" | "modelsFromModelSelect">,
): string {
  if (configuration.models.length === 0) return "";
  return `${configuration.modelsFromModelSelect ? "select" : "list"}:${configuration.models
    .map((model) => `${model.id}\0${model.name}`)
    .join("\u001f")}`;
}

export function normalizeAcpRegistryLiveConfiguration(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
  modeState?: Parameters<typeof acpProviderOptionDescriptors>[0]["modeState"],
  modelState?: EffectAcpSchema.SessionModelState | null,
  options?: { readonly includeCatalog?: boolean },
): AcpRegistryLiveConfiguration {
  const modelOption = findModelConfigOption(configOptions);
  const currentModelId =
    modelOption?.type === "select" ? modelOption.currentValue : modelState?.currentModelId;
  const candidates =
    modelOption === undefined
      ? (modelState?.availableModels ?? []).map((model) => ({
          id: model.modelId,
          name: model.name,
          description: model.description ?? null,
        }))
      : flattenSelectChoices(modelOption.options).map((model) => ({
          id: model.value,
          name: model.name,
          description: model.description ?? null,
        }));
  const boundedCurrentModelId =
    currentModelId === undefined
      ? null
      : (boundedOpaqueValue(currentModelId, MAX_ID_LENGTH) ?? null);
  const effortOption =
    configOptions.find((option) => option.category === "thought_level") ??
    configOptions.find(isAcpThoughtLevelOption);
  const models = normalizeModels(candidates, boundedCurrentModelId).map((model) => {
    const reasoningEffort = advertisedReasoningEffort(
      effortOption,
      modelState?.availableModels.find((info) => info.modelId === model.id)?._meta,
    );
    return reasoningEffort === undefined ? model : { ...model, reasoningEffort };
  });
  const descriptors = acpProviderOptionDescriptors({ configOptions, modeState });
  const modelOptionIds = new Set(
    configOptions
      .filter((option) => isAcpThoughtLevelOption(option) || option.category === "model_config")
      .map((option) => option.id),
  );
  const includeCatalog = options?.includeCatalog !== false;
  return {
    models: includeCatalog ? models : [],
    currentModelId: models.some((model) => model.id === boundedCurrentModelId)
      ? boundedCurrentModelId
      : null,
    configOptions: descriptors,
    modelOptionIds: descriptors
      .filter((descriptor) => modelOptionIds.has(descriptor.id))
      .map((descriptor) => descriptor.id),
    modelsFromModelSelect: includeCatalog && modelOption !== undefined,
  };
}

const emptyAcpRegistryAvailableCommands = (): AcpRegistryAvailableCommands => ({
  slashCommands: [],
  skills: [],
});

function acpRegistryAdvertisesModelCatalog(
  configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
  modelState?: EffectAcpSchema.SessionModelState | null,
): boolean {
  const modelOption = findModelConfigOption(configOptions);
  return (
    (modelOption !== undefined && flattenSelectChoices(modelOption.options).length > 1) ||
    (modelState?.availableModels?.length ?? 0) > 1
  );
}

export function normalizeAcpRegistryCommands(
  commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
): AcpRegistryAvailableCommands {
  const seen = new Set<string>();
  const slashCommands: Array<ServerProviderSlashCommand> = [];
  const skills: Array<ServerProviderSkill> = [];
  for (const command of commands) {
    const name = boundedOpaqueValue(command.name, MAX_ID_LENGTH);
    if (name === undefined) continue;
    const key = name.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    const description = boundedText(command.description, MAX_DESCRIPTION_LENGTH);
    const hint = command.input ? boundedText(command.input.hint, MAX_DESCRIPTION_LENGTH) : "";
    if (name.startsWith("$")) {
      const skillName = boundedOpaqueValue(name.slice(1), MAX_ID_LENGTH);
      if (skillName === undefined) continue;
      skills.push({
        name: skillName,
        ...(description ? { description } : {}),
        path: `acp://skill/${encodeURIComponent(skillName)}`,
        scope: "agent",
        enabled: true,
      });
    } else {
      slashCommands.push({
        name,
        ...(description ? { description } : {}),
        ...(hint ? { input: { hint } } : {}),
      });
    }
  }
  return { slashCommands, skills };
}

export function acpRegistryProbeResult(
  instanceId: ProviderInstanceId,
  started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
  icon: string | null = null,
  spawn?: AcpRegistryAuthSpawnContext,
  liveConfiguration?: AcpRegistryLiveConfiguration,
): AcpRegistryProbeResult {
  const configuration =
    liveConfiguration ??
    normalizeAcpRegistryLiveConfiguration(
      started.sessionSetupResult.configOptions ?? [],
      parseSessionModeState(started.sessionSetupResult),
      started.sessionSetupResult.models,
    );
  return AcpRegistryProbeResult.make({
    instanceId,
    ready: true,
    icon,
    ...reportedAgentVersion(started.initializeResult),
    authMethods: normalizeAcpRegistryAuthMethods(started.initializeResult.authMethods, spawn),
    sessionManagement: {
      ...nativeSessionCapabilities(started.initializeResult),
      canLogout: started.initializeResult.agentCapabilities?.auth?.logout != null,
      canDelete: started.initializeResult.agentCapabilities?.sessionCapabilities?.delete != null,
      canConfigureProviders: started.initializeResult.agentCapabilities?.providers != null,
    },
    ...configuration,
  });
}

export function reportedAgentVersion(initialized: EffectAcpSchema.InitializeResponse) {
  const version = initialized.agentInfo?.version;
  return version?.trim() ? { agentVersion: boundedText(version, MAX_ID_LENGTH) } : {};
}

export function nativeSessionCapabilities(initialized: EffectAcpSchema.InitializeResponse) {
  const capabilities = initialized.agentCapabilities;
  return {
    canList: capabilities?.sessionCapabilities?.list != null,
    canLoad: capabilities?.loadSession === true,
    canResume: capabilities?.sessionCapabilities?.resume != null,
  };
}

function probeCapabilities(initialized: EffectAcpSchema.InitializeResponse | undefined) {
  if (!initialized) return {};
  const capabilities = initialized.agentCapabilities;
  return {
    ...reportedAgentVersion(initialized),
    nativeSessions: {
      ...nativeSessionCapabilities(initialized),
      ...(capabilities?.sessionCapabilities?.delete != null ? { canDelete: true } : {}),
    },
    canLogout: capabilities?.auth?.logout != null,
    configurableProviders: capabilities?.providers != null,
  };
}

export function acpRegistryProbeFailure(
  error: EffectAcpErrors.AcpError,
  {
    authMethods = [],
    authAction,
    initialized,
    canReadSessions = false,
    operation = "create",
  }: {
    authMethods?: ReadonlyArray<AcpRegistryProbeAuthMethod>;
    authAction?: AcpRegistryUrlAuthAction | undefined;
    initialized?: EffectAcpSchema.InitializeResponse | undefined;
    canReadSessions?: boolean;
    operation?: "create" | "reopen" | "list";
  } = {},
): AcpRegistryOperationError {
  const detail = error._tag === "AcpTransportError" && error.detail ? error.detail : error.message;
  const authenticationFailed =
    !canReadSessions &&
    ((error._tag === "AcpRequestError" && error.code === -32000) ||
      /\b(?:authenticat(?:e|ed|es|ing|ion)|credentials?|log(?:[\s-]+)?in)\b/iu.test(detail));
  return new AcpRegistryOperationError({
    reason: authenticationFailed ? "authentication_failed" : "probe_failed",
    message: authenticationFailed
      ? "The ACP agent could not complete authentication."
      : operation === "list"
        ? "The ACP agent could not list sessions."
        : operation === "reopen"
          ? "The ACP agent could not reopen the conversation."
          : "The ACP agent could not create a test session.",
    cause: error,
    ...(authMethods.length > 0 ? { authMethods } : {}),
    ...(authAction === undefined ? {} : { authAction }),
    ...probeCapabilities(initialized),
  });
}

/**
 * Agents report model-specific options only for the session's current model, so the
 * probe opens each requested model once in its session to read them.
 */
export interface AcpRegistryModelDiscovery {
  /**
   * Publishes the probe result with what discovery has learned so far and answers the models
   * still to open, in priority order; asked again after each batch until none are left.
   */
  readonly onProbed: (
    result: AcpRegistryConfigurationProbeResult,
  ) => Effect.Effect<ReadonlyArray<string>>;
  readonly onDiscovered: (configuration: AcpRegistryLiveConfiguration) => Effect.Effect<void>;
}

export interface AcpRegistryConfigurationProbeInput {
  readonly verifiedAnotherSession?: Effect.Effect<boolean>;
  readonly sessionExtraRoots?: AcpSessionRuntime.AcpSessionRuntimeOptions["sessionExtraRoots"];
  readonly requireDisposableSession?: boolean;
  readonly existingSessionId?: string;
  readonly onSessionRead?: (error?: EffectAcpErrors.AcpError) => Effect.Effect<void>;
  readonly instanceId: ProviderInstanceId;
  readonly settings: AcpRegistrySettings;
  readonly cwd: string;
  readonly environment: NodeJS.ProcessEnv;
  readonly modelDiscovery?: AcpRegistryModelDiscovery;
}

type AcpRegistryManagementInput = AcpRegistryConfigurationProbeInput & {
  readonly terminalAuthentication?: boolean;
};

export interface AcpRegistryConfigurationProbeResult {
  readonly probe: AcpRegistryProbeResult;
  readonly slashCommands: ReadonlyArray<ServerProviderSlashCommand>;
  readonly skills: ReadonlyArray<ServerProviderSkill>;
  readonly modelsFromModelSelect?: boolean;
}

export type AcpRegistryConfigurationProbe<Requirements = never> = (
  input: AcpRegistryConfigurationProbeInput,
) => Effect.Effect<AcpRegistryConfigurationProbeResult, AcpRegistryOperationError, Requirements>;

const discoverAcpRegistryModelOptions = Effect.fn("AcpRegistryProbe.discoverModelOptions")(
  function* (
    runtime: AcpSessionRuntime.AcpSessionRuntime["Service"],
    originalModelId: string | null,
    result: AcpRegistryConfigurationProbeResult,
    discovery: AcpRegistryModelDiscovery,
  ) {
    const modelOption = findModelConfigOption(yield* runtime.getConfigOptions);
    if (modelOption === undefined || originalModelId === null) return;
    const offered = new Set(flattenSelectChoices(modelOption.options).map(({ value }) => value));
    const attempted = new Set([originalModelId]);
    const discoverBatches = Effect.gen(function* () {
      // Each answer is a bounded batch; asking again after it publishes progress and
      // continues, and every model is tried at most once per probe.
      while (true) {
        const modelIds = (yield* discovery.onProbed(result))
          .filter((modelId) => !attempted.has(modelId) && offered.has(modelId))
          .slice(0, MODEL_DISCOVERY_BATCH_SIZE);
        if (modelIds.length === 0) return;
        for (const modelId of modelIds) attempted.add(modelId);
        const finished = yield* Effect.forEach(
          modelIds,
          (modelId) =>
            runtime.setConfigOption(modelOption.id, modelId).pipe(
              Effect.andThen(Effect.all([runtime.getConfigOptions, runtime.getModeState])),
              Effect.flatMap(([configOptions, modeState]) => {
                const configuration = normalizeAcpRegistryLiveConfiguration(
                  configOptions,
                  modeState,
                );
                return configuration.currentModelId === modelId
                  ? discovery.onDiscovered(configuration)
                  : Effect.void;
              }),
              // A model the agent refuses keeps no options; the rest still count.
              Effect.ignore,
            ),
          { discard: true },
        ).pipe(Effect.timeoutOption(MODEL_DISCOVERY_BATCH_TIMEOUT));
        // An agent too slow for one batch is left for a later probe.
        if (Option.isNone(finished)) return;
      }
    });
    yield* discoverBatches.pipe(
      // Some agents save the selected model as the user's default. A switch that timed out
      // may still have landed while the runtime reports the original, so always resend.
      Effect.ensuring(
        Effect.suspend(() =>
          attempted.size === 1
            ? Effect.void
            : runtime
                .setConfigOption(modelOption.id, originalModelId, { resendCurrentValue: true })
                .pipe(Effect.timeoutOption(PROBE_SESSION_DELETE_TIMEOUT), Effect.ignore),
        ),
      ),
    );
  },
);

const isolateDeepSeekProbeHistory = Effect.fn("AcpRegistryProbe.isolateDeepSeekProbeHistory")(
  function* (commandPath: string, spawn: AcpSessionRuntime.AcpSpawnInput) {
    const executable = (commandPath || spawn.command).split(/[\\/]/u).at(-1) ?? "";
    if (!/^dsh(?:\.cmd|\.exe)?$/iu.test(executable)) return spawn;

    const argumentSeparator = spawn.args.indexOf("--");
    const launcherArgs =
      argumentSeparator === -1 ? spawn.args : spawn.args.slice(0, argumentSeparator);
    const usesAcpProfile =
      launcherArgs[0] === "acp" ||
      launcherArgs.includes("--profile=acp") ||
      launcherArgs.some((arg, index) => arg === "--profile" && launcherArgs[index + 1] === "acp");
    if (!usesAcpProfile) return spawn;

    // DeepSeek persists session/new before any prompt and does not advertise session/delete.
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const directory = yield* fs.makeTempDirectoryScoped({ prefix: "t3-dsh-acp-probe-" });
    const patchPath = path.join(directory, "probe.json");
    const patch = yield* encodeJson([
      { id: "session-persistence-jsonl", config: { root: path.join(directory, "sessions") } },
      { id: "session-projection-cache", disabled: true },
    ]);
    yield* fs.writeFileString(patchPath, patch);
    return {
      ...spawn,
      args: [...launcherArgs, "--patch", patchPath, ...spawn.args.slice(launcherArgs.length)],
    };
  },
);

export const probeAcpRegistryConfiguration = Effect.fn("AcpRegistryProbe.probeConfiguration")(
  function* (input: AcpRegistryConfigurationProbeInput) {
    const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
    const probeTimeoutMs = resolveProviderProbeTimeoutMs(
      "acp_registry",
      PROBE_TIMEOUT_MS,
      input.environment,
    );
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const random = yield* SecureRandom.SecureRandom;
    const pty = yield* Effect.serviceOption(PtyAdapter.PtyAdapter);

    // Downloads and package installs have their own bounded timeouts inside AcpRegistryCatalog.
    const resolved = yield* catalog
      .resolve(input.settings, input.cwd, input.environment)
      .pipe(Effect.mapError(AcpRegistrySupport.toAcpRegistryOperationError));

    const initialization = yield* Ref.make<EffectAcpSchema.InitializeResponse | undefined>(
      undefined,
    );
    const authActionRef = yield* Ref.make<AcpRegistryUrlAuthAction | undefined>(undefined);
    let listing = false;
    const openSession = Effect.gen(function* () {
      const spawn = input.existingSessionId
        ? resolved.spawn
        : yield* isolateDeepSeekProbeHistory(input.settings.commandPath, resolved.spawn).pipe(
            Effect.mapError(
              (cause) =>
                new AcpRegistryOperationError({
                  reason: "probe_failed",
                  message: "Could not prepare temporary history for the DeepSeek Harness probe.",
                  cause,
                }),
            ),
          );
      const runtimeCoordinator = yield* Effect.serviceOption(
        AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
      );
      const runtimeContext = yield* Layer.build(
        AcpSessionRuntime.layer({
          spawn,
          cwd: input.cwd,
          ...(input.sessionExtraRoots ? { sessionExtraRoots: input.sessionExtraRoots } : {}),
          ...(input.existingSessionId
            ? { resumeSessionId: input.existingSessionId, resumeMethod: "resume" as const }
            : {}),
          clientCapabilities: {
            auth: { terminal: Option.isSome(pty) },
            elicitation: { url: {} },
            fs: { readTextFile: false, writeTextFile: false },
            terminal: false,
          },
          clientInfo: { name: "t3-code-provider-test", version: "0.0.0" },
          authenticateOnAuthRequired: false,
          onInitialized: (result) => Ref.set(initialization, result),
          ...(input.settings.authMethodId ? { authMethodId: input.settings.authMethodId } : {}),
        }).pipe(
          Layer.provide(
            Layer.mergeAll(
              Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
              Layer.succeed(SecureRandom.SecureRandom, random),
            ),
          ),
        ),
      );
      const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
        Effect.provide(runtimeContext),
      );
      const commandsRef = yield* Ref.make<AcpRegistryAvailableCommands>(
        emptyAcpRegistryAvailableCommands(),
      );
      const commandsAdvertised = yield* Deferred.make<void>();
      const configOptionsRef = yield* Ref.make<
        ReadonlyArray<EffectAcpSchema.SessionConfigOption> | undefined
      >(undefined);
      const modelsAdvertised = yield* Deferred.make<void>();
      yield* runtime.handleElicitation((request) =>
        Effect.gen(function* () {
          if (
            request.mode !== "url" ||
            !("url" in request) ||
            !("elicitationId" in request) ||
            typeof request.url !== "string" ||
            typeof request.elicitationId !== "string"
          ) {
            return { action: "decline" } as const;
          }
          const url = normalizeAcpRegistryWebUrl(request.url);
          const elicitationId = boundedOpaqueValue(request.elicitationId, MAX_ID_LENGTH);
          if (url === undefined || elicitationId === undefined) {
            return { action: "decline" } as const;
          }
          const action: AcpRegistryUrlAuthAction = {
            elicitationId,
            url,
            message: boundedText(request.message, MAX_DESCRIPTION_LENGTH),
          };
          yield* Ref.set(authActionRef, action);
          const accepted = yield* Option.match(runtimeCoordinator, {
            onNone: () => Effect.succeed(false),
            onSome: (coordinator) => coordinator.requestUrlAuthentication(input.instanceId, action),
          });
          return accepted ? ({ action: "accept" } as const) : ({ action: "decline" } as const);
        }),
      );
      yield* runtime.handleSessionUpdate((notification) => {
        const update = notification.update;
        if (update.sessionUpdate === "available_commands_update") {
          return Ref.set(commandsRef, normalizeAcpRegistryCommands(update.availableCommands)).pipe(
            Effect.andThen(Deferred.succeed(commandsAdvertised, undefined)),
            Effect.asVoid,
          );
        }
        if (update.sessionUpdate === "config_option_update") {
          const hasAdvertisedModels = acpRegistryAdvertisesModelCatalog(update.configOptions);
          return Ref.set(configOptionsRef, update.configOptions).pipe(
            Effect.andThen(
              hasAdvertisedModels
                ? Deferred.succeed(modelsAdvertised, undefined).pipe(Effect.asVoid)
                : Effect.void,
            ),
          );
        }
        return Effect.void;
      });
      if (input.requireDisposableSession) {
        const initialized = yield* runtime.initialize();
        if (initialized.agentCapabilities?.sessionCapabilities?.delete == null)
          return yield* new AcpRegistryOperationError({
            reason: "probe_failed",
            message: "The ACP agent cannot delete a temporary discovery session.",
          });
      }
      const startResult = yield* Effect.result(runtime.start());
      if (input.existingSessionId && input.onSessionRead)
        yield* input.onSessionRead(Result.isFailure(startResult) ? startResult.failure : undefined);
      if (Result.isFailure(startResult)) {
        const initialized = yield* Ref.get(initialization);
        const verifiedAnotherSession = input.verifiedAnotherSession
          ? yield* input.verifiedAnotherSession
          : false;
        listing =
          !verifiedAnotherSession &&
          startResult.failure._tag === "AcpRequestError" &&
          startResult.failure.code === -32000 &&
          initialized?.agentCapabilities?.sessionCapabilities?.list != null;
        const read = listing ? yield* Effect.result(runtime.listSessions()) : undefined;
        return yield* acpRegistryProbeFailure(
          read && Result.isFailure(read) ? read.failure : startResult.failure,
          {
            authMethods: normalizeAcpRegistryAuthMethods(initialized?.authMethods, resolved.spawn),
            authAction: yield* Ref.get(authActionRef),
            initialized,
            canReadSessions:
              verifiedAnotherSession || (read !== undefined && Result.isSuccess(read)),
            operation:
              read && Result.isFailure(read)
                ? "list"
                : input.existingSessionId
                  ? "reopen"
                  : "create",
          },
        );
      }
      const started = startResult.success;
      // Agents that persist sessions (OpenCode) would otherwise keep one empty session per probe.
      // The runtime only sends session/delete when the agent advertises it.
      if (!input.existingSessionId)
        yield* Effect.addFinalizer(() =>
          runtime
            .deleteSession(started.sessionId)
            .pipe(Effect.timeoutOption(PROBE_SESSION_DELETE_TIMEOUT), Effect.ignore),
        );
      const hasInitialModels = acpRegistryAdvertisesModelCatalog(
        started.sessionSetupResult.configOptions,
        started.sessionSetupResult.models,
      );

      yield* Effect.all(
        [
          hasInitialModels
            ? Effect.void
            : Deferred.await(modelsAdvertised).pipe(
                Effect.timeoutOption(MODEL_ADVERTISEMENT_GRACE),
              ),
          Deferred.await(commandsAdvertised).pipe(
            Effect.timeoutOption(COMMAND_ADVERTISEMENT_GRACE),
          ),
        ],
        { concurrency: "unbounded" },
      );

      // config_option_update replaces the full option set, so an empty notice is authoritative.
      const liveConfiguration = normalizeAcpRegistryLiveConfiguration(
        (yield* Ref.get(configOptionsRef)) ?? (yield* runtime.getConfigOptions),
        (yield* runtime.getModeState) ?? parseSessionModeState(started.sessionSetupResult),
        started.sessionSetupResult.models,
      );

      return {
        resolved,
        started,
        commands: yield* Ref.get(commandsRef),
        liveConfiguration,
        runtime,
      };
    }).pipe(
      Effect.timeoutOrElse({
        duration: probeTimeoutMs,
        orElse: Effect.fn("AcpRegistryProbe.timeout")(function* () {
          const initialized = yield* Ref.get(initialization);
          const authAction = yield* Ref.get(authActionRef);
          return yield* new AcpRegistryOperationError({
            reason: "probe_failed",
            message: `The ACP agent did not ${listing ? "list sessions" : input.existingSessionId ? "reopen the conversation" : "create a test session"} within ${probeTimeoutMs / 1_000} seconds. Agent startup may be slow; this check retries on the next provider refresh.`,
            ...probeCapabilities(initialized),
            authMethods: normalizeAcpRegistryAuthMethods(initialized?.authMethods, resolved.spawn),
            ...(authAction ? { authAction } : {}),
          });
        }),
      }),
    );
    return yield* Effect.gen(function* () {
      const session = yield* openSession;
      const result: AcpRegistryConfigurationProbeResult = {
        probe: acpRegistryProbeResult(
          input.instanceId,
          session.started,
          session.resolved.agent?.icon ?? null,
          {
            command: session.resolved.spawn.command,
            args: session.resolved.spawn.args,
          },
          session.liveConfiguration,
        ),
        slashCommands: session.commands.slashCommands,
        skills: session.commands.skills,
        modelsFromModelSelect: session.liveConfiguration.modelsFromModelSelect === true,
      };
      // Runs in the probe session before it is deleted, outside the setup deadline.
      if (input.modelDiscovery !== undefined && !input.existingSessionId) {
        yield* discoverAcpRegistryModelOptions(
          session.runtime,
          session.liveConfiguration.currentModelId,
          result,
          input.modelDiscovery,
        );
      }
      return result;
    }).pipe(
      Effect.mapError((error) =>
        error._tag === "AcpRegistryOperationError"
          ? error
          : acpRegistryProbeFailure(error, {
              operation: input.existingSessionId ? "reopen" : "create",
            }),
      ),
    );
  },
  Effect.scoped,
);

const MANAGEMENT_TIMEOUT = Duration.seconds(60);

export const makeAcpRegistryManagementRuntime = Effect.fn("AcpRegistryProbe.makeManagementRuntime")(
  function* (input: AcpRegistryManagementInput) {
    const catalog = yield* AcpRegistrySupport.AcpRegistryCatalog;
    const childProcessSpawner = yield* ChildProcessSpawner.ChildProcessSpawner;
    const random = yield* SecureRandom.SecureRandom;
    const runtimeCoordinator = yield* Effect.serviceOption(
      AcpRegistryRuntimeCoordinator.AcpRegistryRuntimeCoordinator,
    );
    const resolved = yield* catalog
      .resolve(input.settings, input.cwd, input.environment)
      .pipe(Effect.mapError(AcpRegistrySupport.toAcpRegistryOperationError));
    const runtimeContext = yield* Layer.build(
      AcpSessionRuntime.layer({
        spawn: resolved.spawn,
        cwd: input.cwd,
        ...(input.sessionExtraRoots ? { sessionExtraRoots: input.sessionExtraRoots } : {}),
        clientCapabilities: {
          auth: { terminal: input.terminalAuthentication ?? false },
          elicitation: { url: {} },
          fs: { readTextFile: false, writeTextFile: false },
          terminal: false,
        },
        clientInfo: { name: "t3-code-session-manager", version: "0.0.0" },
        authenticateOnAuthRequired: false,
        ...(input.settings.authMethodId ? { authMethodId: input.settings.authMethodId } : {}),
      }).pipe(
        Layer.provide(
          Layer.mergeAll(
            Layer.succeed(ChildProcessSpawner.ChildProcessSpawner, childProcessSpawner),
            Layer.succeed(SecureRandom.SecureRandom, random),
          ),
        ),
      ),
    );
    const runtime = yield* Effect.service(AcpSessionRuntime.AcpSessionRuntime).pipe(
      Effect.provide(runtimeContext),
    );
    yield* runtime.handleElicitation((request) =>
      Effect.gen(function* () {
        if (
          request.mode !== "url" ||
          !("url" in request) ||
          !("elicitationId" in request) ||
          typeof request.url !== "string" ||
          typeof request.elicitationId !== "string"
        ) {
          return { action: "decline" } as const;
        }
        const url = normalizeAcpRegistryWebUrl(request.url);
        const elicitationId = boundedOpaqueValue(request.elicitationId, MAX_ID_LENGTH);
        if (url === undefined || elicitationId === undefined) {
          return { action: "decline" } as const;
        }
        const action: AcpRegistryUrlAuthAction = {
          elicitationId,
          url,
          message: boundedText(request.message, MAX_DESCRIPTION_LENGTH),
        };
        const accepted = yield* Option.match(runtimeCoordinator, {
          onNone: () => Effect.succeed(false),
          onSome: (coordinator) => coordinator.requestUrlAuthentication(input.instanceId, action),
        });
        return accepted ? ({ action: "accept" } as const) : ({ action: "decline" } as const);
      }),
    );
    return runtime;
  },
);

function managementFailure(
  operation:
    | "list"
    | "delete"
    | "providers_list"
    | "providers_set"
    | "providers_disable"
    | "logout",
  error: EffectAcpErrors.AcpError | AcpRegistryOperationError,
): AcpRegistryOperationError {
  if (error._tag === "AcpRegistryOperationError") return error;
  if (error._tag === "AcpRequestError" && error.code === -32601) {
    if (operation === "list") {
      return new AcpRegistryOperationError({
        reason: "session_list_unsupported",
        message: "The ACP agent does not advertise session listing.",
        cause: error,
      });
    }
    if (operation === "delete") {
      return new AcpRegistryOperationError({
        reason: "session_delete_unsupported",
        message: "The ACP agent does not advertise session deletion.",
        cause: error,
      });
    }
    if (operation.startsWith("providers_")) {
      return new AcpRegistryOperationError({
        reason: "providers_unsupported",
        message: "The ACP agent does not advertise provider configuration.",
        cause: error,
      });
    }
    return new AcpRegistryOperationError({
      reason: "logout_unsupported",
      message: "The ACP agent does not advertise logout.",
      cause: error,
    });
  }
  const classified = acpRegistryProbeFailure(error);
  if (classified.reason === "authentication_failed") return classified;
  const failure =
    operation === "delete"
      ? { reason: "session_delete_failed" as const, message: "Could not delete the ACP session." }
      : operation === "providers_list"
        ? { reason: "providers_list_failed" as const, message: "Could not list ACP providers." }
        : operation === "providers_set" || operation === "providers_disable"
          ? {
              reason: "provider_configuration_failed" as const,
              message: "Could not update the ACP provider configuration.",
            }
          : undefined;
  return failure === undefined
    ? classified
    : new AcpRegistryOperationError({ ...failure, cause: error });
}

export const listAcpRegistrySessions = Effect.fn("AcpRegistryProbe.listSessions")(
  function* (input: AcpRegistryManagementInput & { readonly cursor?: string }) {
    const runtime = yield* makeAcpRegistryManagementRuntime(input);
    const initialized = yield* runtime.initialize();
    const listed = yield* runtime.listSessions(input.cursor);
    // Cursors are opaque, so one that does not fit is rejected rather than altered or dropped.
    if ((listed.nextCursor?.length ?? 0) > ACP_REGISTRY_SESSION_CURSOR_MAX_LENGTH) {
      return yield* new AcpRegistryOperationError({
        reason: "probe_failed",
        message: "The ACP agent returned a session page cursor that is too long.",
      });
    }
    const sessions = listed.sessions.flatMap((session) => {
      const sessionId = boundedOpaqueValue(session.sessionId, 1_024);
      const cwd = boundedNonBlankPath(session.cwd, 4_096);
      if (sessionId === undefined || cwd === undefined) return [];
      return [
        {
          sessionId,
          cwd,
          additionalDirectories: (session.additionalDirectories ?? [])
            .flatMap((directory) => {
              const path = boundedNonBlankPath(directory, 4_096);
              return path === undefined ? [] : [path];
            })
            .slice(0, 32),
          title:
            session.title === undefined || session.title === null
              ? null
              : boundedText(session.title, 1_024) || null,
          updatedAt:
            session.updatedAt === undefined || session.updatedAt === null
              ? null
              : boundedText(session.updatedAt, 128) || null,
          importedThreadId: null,
        },
      ];
    });
    // ACP marks a later page by the presence of `nextCursor`, so an empty one still continues.
    const nextCursor = listed.nextCursor ?? null;
    const isLong =
      nextCursor !== null && nextCursor.length > ACP_REGISTRY_LEGACY_SESSION_CURSOR_MAX_LENGTH;
    // Uncapped: the driver's session pages split a large agent page into list results.
    const result: AcpRegistryListSessionsResult = {
      sessions,
      nextCursor: isLong ? null : nextCursor,
      ...(isLong ? { longNextCursor: nextCursor } : {}),
      canLoad: initialized.agentCapabilities?.loadSession === true,
      canResume: initialized.agentCapabilities?.sessionCapabilities?.resume != null,
      canDelete: initialized.agentCapabilities?.sessionCapabilities?.delete != null,
    };
    return result;
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: MANAGEMENT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryOperationError({
              reason: "probe_failed",
              message: "The ACP session list request timed out.",
            }),
          ),
      }),
      Effect.mapError((error) => managementFailure("list", error)),
    ),
);

export const deleteAcpRegistrySession = Effect.fn("AcpRegistryProbe.deleteSession")(
  function* (input: AcpRegistryManagementInput & { readonly sessionId: string }) {
    const runtime = yield* makeAcpRegistryManagementRuntime(input);
    yield* runtime.deleteSession(input.sessionId);
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: MANAGEMENT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryOperationError({
              reason: "session_delete_failed",
              message: "The ACP session delete request timed out.",
            }),
          ),
      }),
      Effect.mapError((error) => managementFailure("delete", error)),
    ),
);

export const listAcpRegistryProviders = Effect.fn("AcpRegistryProbe.listProviders")(
  function* (input: AcpRegistryManagementInput) {
    const runtime = yield* makeAcpRegistryManagementRuntime(input);
    const listed = yield* runtime.listProviders;
    return AcpRegistryListProvidersResult.make({
      providers: listed.providers.slice(0, 64).flatMap((provider) => {
        const providerId = boundedOpaqueValue(provider.providerId, 256);
        if (providerId === undefined) return [];
        const supported = provider.supported
          .flatMap((protocol) => {
            const value = boundedOpaqueValue(protocol, 64);
            return value === undefined ? [] : [value];
          })
          .slice(0, 16);
        const current = provider.current;
        const currentApiType =
          current == null ? undefined : boundedOpaqueValue(current.apiType, 64);
        const currentBaseUrl =
          current == null ? undefined : normalizeAcpRegistryWebUrl(current.baseUrl);
        return [
          {
            providerId,
            supported,
            required: provider.required,
            current:
              currentApiType === undefined || currentBaseUrl === undefined
                ? null
                : { apiType: currentApiType, baseUrl: currentBaseUrl },
          },
        ];
      }),
    });
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: MANAGEMENT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryOperationError({
              reason: "providers_list_failed",
              message: "The ACP provider list request timed out.",
            }),
          ),
      }),
      Effect.mapError((error) => managementFailure("providers_list", error)),
    ),
);

export const setAcpRegistryProvider = Effect.fn("AcpRegistryProbe.setProvider")(
  function* (input: AcpRegistryManagementInput & EffectAcpSchema.SetProviderRequest) {
    const runtime = yield* makeAcpRegistryManagementRuntime(input);
    yield* runtime.setProvider({
      providerId: input.providerId,
      apiType: input.apiType,
      baseUrl: input.baseUrl,
      ...(input.headers === undefined ? {} : { headers: input.headers }),
    });
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: MANAGEMENT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryOperationError({
              reason: "provider_configuration_failed",
              message: "The ACP provider configuration request timed out.",
            }),
          ),
      }),
      Effect.mapError((error) => managementFailure("providers_set", error)),
    ),
);

export const disableAcpRegistryProvider = Effect.fn("AcpRegistryProbe.disableProvider")(
  function* (input: AcpRegistryManagementInput & { readonly providerId: string }) {
    const runtime = yield* makeAcpRegistryManagementRuntime(input);
    yield* runtime.disableProvider(input.providerId);
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: MANAGEMENT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryOperationError({
              reason: "provider_configuration_failed",
              message: "The ACP provider disable request timed out.",
            }),
          ),
      }),
      Effect.mapError((error) => managementFailure("providers_disable", error)),
    ),
);

export const logoutAcpRegistry = Effect.fn("AcpRegistryProbe.logout")(
  function* (input: AcpRegistryManagementInput) {
    const runtime = yield* makeAcpRegistryManagementRuntime(input);
    yield* runtime.logout;
  },
  (effect) =>
    effect.pipe(
      Effect.scoped,
      Effect.timeoutOrElse({
        duration: MANAGEMENT_TIMEOUT,
        orElse: () =>
          Effect.fail(
            new AcpRegistryOperationError({
              reason: "probe_failed",
              message: "The ACP logout request timed out.",
            }),
          ),
      }),
      Effect.mapError((error) => managementFailure("logout", error)),
    ),
);
