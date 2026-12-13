import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import type { ServerProviderModel } from "@t3tools/contracts/provider";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type { ServerProvider, ServerProviderSlashCommand } from "@t3tools/contracts/server";
import type { AntigravitySettings } from "@t3tools/contracts/settings";
import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import { antigravityModelFamily, createModelCapabilities } from "@t3tools/shared/model";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Fiber from "effect/Fiber";
import * as FiberHandle from "effect/FiberHandle";
import * as Equal from "effect/Equal";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import { parseSessionModeState } from "@t3tools/provider-acp/server/runtimeModel";
import { acpProviderOptionDescriptors } from "@t3tools/provider-acp/server/sessionConfig";
import {
  DeferringFailedCheck,
  makeManagedServerProvider,
} from "@t3tools/provider-core/server/managedProvider";
import { makeManualOnlyProviderMaintenanceCapabilities } from "@t3tools/provider-core/server/maintenanceResolver";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import {
  haveProviderSnapshotSettingsChanged,
  makeProviderSnapshotSettingsSource,
} from "@t3tools/provider-core/server/snapshotSettings";
import {
  buildServerProvider,
  isCommandMissingCause,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import { resolveUsageLimitsAfterProbe } from "@t3tools/provider-core/server/usageLimits";

import { antigravityThinkingConfig } from "./acp/AntigravityAcpSupport.ts";

const EMPTY_MODEL_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });
const MAX_WORKSPACE_SNAPSHOTS = 32;
const HEALTH_CHECK_TIMEOUT_MS = 90_000;
const SIGN_IN_MESSAGE = "Sign in with Google to use Antigravity.";
const AUTH_UNCHECKED_MESSAGE =
  "Antigravity is installed. Google account access is not checked yet.";
const CATALOG_DEGRADED_MESSAGE =
  "Antigravity could not load its model catalog. Using cached models until a refresh succeeds.";
const CATALOG_UNAVAILABLE_MESSAGE =
  "Antigravity could not load its model catalog. Retry or refresh models once connectivity returns.";

type SessionSetupResult = Pick<
  AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"],
  "configOptions" | "models"
>;

type ThinkingConfig = NonNullable<ReturnType<typeof antigravityThinkingConfig>>;

/** Thinking options each model reported when selected; `null` means it has none. */
export type AntigravityThinkingLevels = ReadonlyMap<string, ThinkingConfig | null>;

function thinkingCapabilities(config: ThinkingConfig | null | undefined) {
  if (config === undefined) return null;
  const descriptor = config
    ? acpProviderOptionDescriptors({ configOptions: [config], modeState: undefined })[0]
    : undefined;
  if (descriptor?.type !== "select") return EMPTY_MODEL_CAPABILITIES;
  return createModelCapabilities({ optionDescriptors: [descriptor] });
}

function selectOptionValues(config: ThinkingConfig): ReadonlyArray<string> {
  return config.options.flatMap((entry) =>
    "value" in entry ? [entry.value] : entry.options.map((option) => option.value),
  );
}

function mergeLiveThinkingConfig(
  existing: ThinkingConfig | null | undefined,
  next: ThinkingConfig | null,
): ThinkingConfig | null | undefined {
  if (existing === undefined) return undefined;
  if (next === null) return null;
  if (existing === null) return undefined;
  return selectOptionValues(next).includes(existing.currentValue)
    ? { ...next, currentValue: existing.currentValue }
    : next;
}

function sessionModelSlug(setup: SessionSetupResult): string | undefined {
  const config = setup.configOptions?.find(
    (option) => option.id === "model" || option.category === "model",
  );
  return config?.type === "select" ? config.currentValue : setup.models?.currentModelId;
}

export function buildAntigravityModelsFromSession(
  setup: SessionSetupResult,
  thinkingLevels: AntigravityThinkingLevels = new Map(),
  options?: {
    readonly defaultModel?: string | undefined;
    readonly authoritative?: boolean;
  },
): ReadonlyArray<ServerProviderModel> {
  const config = setup.configOptions?.find(
    (option) => option.id === "model" || option.category === "model",
  );
  const currentValue =
    config?.type === "select" ? config.currentValue : setup.models?.currentModelId;
  const entries =
    config?.type === "select"
      ? config.options.flatMap((entry) => ("value" in entry ? [entry] : entry.options))
      : config === undefined
        ? (setup.models?.availableModels.map((model) => ({
            value: model.modelId,
            name: model.name,
          })) ?? [])
        : [];
  const authoritative = options?.authoritative ?? true;
  const defaultModel =
    options?.defaultModel !== undefined
      ? entries.some((entry) => entry.value === options.defaultModel)
        ? options.defaultModel
        : currentValue
      : authoritative
        ? currentValue
        : undefined;
  const currentThinking = antigravityThinkingConfig(setup.configOptions);
  const seen = new Set<string>();
  // The agent can list two IDs under one name; label the later ones so the picker tells them apart.
  const names = new Set<string>();
  return entries.flatMap((entry): ServerProviderModel[] => {
    if (!entry.value.trim() || seen.has(entry.value)) return [];
    seen.add(entry.value);
    const baseName = entry.name.trim() ? entry.name : entry.value;
    const nativeModelFamily =
      antigravityModelFamily(entry.value) === undefined
        ? antigravityModelFamily(baseName)
        : undefined;
    const name = names.has(baseName) ? `${baseName} (${entry.value})` : baseName;
    names.add(baseName);
    const observed =
      authoritative && entry.value === currentValue
        ? (currentThinking ?? null)
        : thinkingLevels.get(entry.value);
    return [
      {
        slug: entry.value,
        name,
        ...(nativeModelFamily === undefined ? {} : { nativeModelFamily }),
        isCustom: false,
        ...(entry.value === defaultModel
          ? { isDefault: true, aliases: [ANTIGRAVITY_DEFAULT_MODEL] }
          : {}),
        // Levels differ per model; an unobserved model reports none so the registry keeps its cached ones.
        capabilities: thinkingCapabilities(observed),
      },
    ];
  });
}

function nativeCommands(
  commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
): ReadonlyArray<ServerProviderSlashCommand> {
  const seen = new Set<string>();
  return commands.flatMap((command): ServerProviderSlashCommand[] => {
    if (!command.name.trim() || seen.has(command.name)) return [];
    seen.add(command.name);
    const description = command.description.trim();
    const hint = command.input?.hint.trim();
    return [
      {
        name: command.name,
        ...(description ? { description } : {}),
        ...(hint ? { input: { hint } } : {}),
      },
    ];
  });
}

function isMissingInstallation(error: EffectAcpErrors.AcpError | ProviderSetupError): boolean {
  if (error._tag === "AcpSpawnError") {
    return (
      isCommandMissingCause(error.cause) ||
      (Predicate.isObject(error.cause) && error.cause.code === "ENOENT")
    );
  }
  return (
    error._tag === "ProviderSetupError" &&
    error.operation === "resolve" &&
    /not installed|missing|incomplete|changed on disk|does not publish/i.test(error.detail)
  );
}

interface AntigravityProviderState {
  readonly draft: ServerProviderDraft;
  readonly authRevision: number;
  readonly catalogDegraded: boolean;
}

interface AntigravityProviderOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly stampIdentity: (snapshot: ServerProviderDraft) => Effect.Effect<ServerProvider>;
  readonly probe: Effect.Effect<
    EffectAcpSchema.InitializeResponse,
    EffectAcpErrors.AcpError | ProviderSetupError
  >;
  readonly supportsTextGeneration: Effect.Effect<boolean>;
  readonly probeUsage?: Effect.Effect<ServerProviderUsageLimits>;
  readonly clearUsage?: Effect.Effect<void>;
  readonly resolveMaintenance?: ManagedServerProvider["resolveMaintenance"];
  readonly enrichVersionAdvisory?: (
    snapshot: ServerProvider,
    enableUpdateChecks: boolean,
  ) => Effect.Effect<ServerProvider>;
  readonly auth?: { readonly type: string; readonly label: string };
  /** Modes the last session advertised, saved because initialize alone does not report them. */
  readonly rememberedRuntimeModes?: ReadonlyArray<RuntimeMode>;
  readonly rememberRuntimeModes?: (modes: ReadonlyArray<RuntimeMode>) => Effect.Effect<void>;
}

const RUNTIME_MODES_WITHOUT_AUTO = [
  "approval-required",
  "auto-accept-edits",
  "full-access",
] as const;

/** Auto is offered only where the session advertises agy's own Auto; elsewhere it runs Supervised. */
function antigravityRuntimeModes(
  sessionSetupResult: AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"],
): ReadonlyArray<RuntimeMode> {
  return parseSessionModeState(sessionSetupResult)?.availableModes.some(
    (mode) => mode.id === "auto",
  )
    ? ["approval-required", "auto-accept-edits", "auto", "full-access"]
    : RUNTIME_MODES_WITHOUT_AUTO;
}

export const makeAntigravityProvider = Effect.fn("makeAntigravityProvider")(function* (
  settings: AntigravitySettings,
  options: AntigravityProviderOptions,
) {
  const usesCredentials =
    options.auth?.type === "gemini-api-key" || options.auth?.type === "agent-platform";
  const authType = options.auth?.type ?? "oauth-personal";
  const funding =
    authType === "oauth-personal" || authType === "oauth-business"
      ? "included"
      : usesCredentials
        ? "metered"
        : "unknown";
  const signInMessage = usesCredentials
    ? `Connect with ${options.auth.label} to use Antigravity and load models.`
    : SIGN_IN_MESSAGE;
  const authUncheckedMessage = usesCredentials
    ? `Antigravity is installed. Connect with ${options.auth.label} to load models.`
    : AUTH_UNCHECKED_MESSAGE;
  const checkedAt = DateTime.formatIso(yield* DateTime.now);
  const initialDraft = {
    ...buildServerProvider({
      presentation: {
        displayName: "Antigravity",
        showInteractionModeToggle: false,
        supportedRuntimeModes: options.rememberedRuntimeModes ?? RUNTIME_MODES_WITHOUT_AUTO,
      },
      enabled: settings.enabled,
      checkedAt,
      models: [],
      probe: {
        installed: false,
        version: null,
        status: "warning",
        auth: { status: "unknown", ...(options.auth ? { type: options.auth.type } : {}) },
        message: settings.enabled
          ? "Checking Antigravity availability."
          : "Antigravity is disabled in T3.CodeShip settings.",
      },
    }),
    // Installation refuses an instance with a custom executable; it would never run the managed runtime.
    setup: { canAuthenticate: true, canInstall: !settings.binaryPath },
    supportsConversationRollback: true,
    supportsTextGeneration: false,
    workspaceSnapshots: [],
  } satisfies ServerProviderDraft;
  const metadata = yield* SubscriptionRef.make<AntigravityProviderState>({
    draft: initialDraft,
    authRevision: 0,
    catalogDegraded: false,
  });
  // Skills from the registry's last scan of each folder. A folder without them stays pending so it is scanned.
  const discoveredSkills = new Map<string, ServerProvider["skills"]>();
  // Commands of folders whose draft entry a skill scan dropped, so later scans still report them.
  const workspaceCommands = new Map<string, ServerProvider["slashCommands"]>();
  const thinkingLevels = new Map<string, ThinkingConfig | null>();
  let defaultModelSlug: string | undefined;
  const observeThinkingLevels = (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption> | null | undefined,
    authoritative: boolean,
  ) => {
    const model = configOptions?.find(
      (option) => option.id === "model" || option.category === "model",
    );
    if (model?.type !== "select" || !model.currentValue) return;
    const next = antigravityThinkingConfig(configOptions) ?? null;
    if (authoritative) {
      thinkingLevels.set(model.currentValue, next);
      return;
    }
    const merged = mergeLiveThinkingConfig(thinkingLevels.get(model.currentValue), next);
    if (merged !== undefined) {
      thinkingLevels.set(model.currentValue, merged);
    }
  };
  const rememberRuntimeModes = Effect.fn("AntigravityProvider.rememberRuntimeModes")(function* (
    previous: ReadonlyArray<RuntimeMode> | undefined,
    next: ReadonlyArray<RuntimeMode>,
  ) {
    if (options.rememberRuntimeModes && previous?.join() !== next.join()) {
      yield* options.rememberRuntimeModes(next);
    }
  });
  const getSnapshot = SubscriptionRef.get(metadata).pipe(
    Effect.flatMap((state) => options.stampIdentity(state.draft)),
  );

  // The quota read can take 30 seconds, so it never blocks readiness or a session start.
  // One read runs at a time; sign-in and sign-out interrupt it so a stale account never lands.
  const usageRead = yield* FiberHandle.make<unknown, never>();
  const republish = yield* Deferred.make<Effect.Effect<ServerProvider>>();
  const scope = yield* Effect.scope;
  const startUsageRead = Effect.fn("AntigravityProvider.startUsageRead")(function* () {
    if (!options.probeUsage || !settings.enabled) return;
    const probe = options.probeUsage.pipe(
      Effect.flatMap((probed) =>
        SubscriptionRef.update(metadata, (state) => ({
          ...state,
          draft: {
            ...state.draft,
            usageLimits: resolveUsageLimitsAfterProbe({
              published: state.draft.usageLimits,
              probed,
            }),
          },
        })),
      ),
      // Enrichment cannot change published limits; a health check publishes them.
      Effect.andThen(
        Deferred.await(republish).pipe(
          Effect.flatten,
          Effect.ignoreCause({ log: true }),
          Effect.forkIn(scope),
        ),
      ),
    );
    return yield* Effect.suspend(() =>
      Option.match(FiberHandle.getUnsafe(usageRead), {
        onSome: Effect.succeed,
        // Store the fiber before it runs, so a sign-out during the read can interrupt it.
        onNone: () => FiberHandle.run(usageRead, probe, { startImmediately: false }),
      }),
    );
  });
  const refreshUsage = startUsageRead().pipe(Effect.asVoid);
  // A background pass may still be publishing the cached failure. Start a fresh read
  // after it finishes, without waiting on the other providers in that pass.
  const retryUsage = Effect.suspend(() =>
    Option.match(FiberHandle.getUnsafe(usageRead), {
      onNone: () => refreshUsage,
      onSome: (current) =>
        Fiber.join(current).pipe(Effect.andThen(refreshUsage), Effect.forkIn(scope), Effect.asVoid),
    }),
  );
  const resetUsage = Effect.gen(function* () {
    yield* FiberHandle.clear(usageRead);
    if (options.clearUsage) yield* options.clearUsage;
  });

  const checkProvider = Effect.fn("checkAntigravityProvider")(function* () {
    if (!settings.enabled) return yield* getSnapshot;
    const before = yield* SubscriptionRef.get(metadata);
    const timeoutMs = resolveProviderProbeTimeoutMs(
      "antigravity",
      HEALTH_CHECK_TIMEOUT_MS,
      options.environment,
    );
    const result = yield* options.probe.pipe(Effect.timeoutOption(timeoutMs), Effect.result);
    const initialized =
      Result.isSuccess(result) && Option.isSome(result.success) ? result.success.value : undefined;
    const version = initialized?.agentInfo?.version;
    const failure = Result.isFailure(result) ? result.failure : undefined;
    const missingInstallation = failure !== undefined && isMissingInstallation(failure);
    const errorMessage =
      initialized !== undefined
        ? undefined
        : failure?._tag === "ProviderSetupError"
          ? failure.detail.trim() || "Antigravity could not complete its local health check."
          : missingInstallation
            ? "Antigravity ACP runtime is not installed or its executable could not be found."
            : failure
              ? "Antigravity could not complete its local health check."
              : `Antigravity did not respond to its local health check within ${timeoutMs / 1_000} seconds.`;
    const supportsTextGeneration =
      initialized !== undefined ? yield* options.supportsTextGeneration : false;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const applyCheck = (state: AntigravityProviderState) => {
      if (state.authRevision !== before.authRevision) return state;
      const { message: _previousMessage, ...draft } = state.draft;
      const authenticated = draft.auth.status === "authenticated";
      const catalogDegraded = missingInstallation ? false : state.catalogDegraded;
      const degraded = authenticated && catalogDegraded;
      const degradedMessage =
        draft.models.length > 0 ? CATALOG_DEGRADED_MESSAGE : CATALOG_UNAVAILABLE_MESSAGE;
      const message =
        errorMessage ??
        (authenticated
          ? degraded
            ? degradedMessage
            : undefined
          : draft.auth.status === "unauthenticated"
            ? signInMessage
            : authUncheckedMessage);
      return {
        ...state,
        catalogDegraded,
        draft: {
          ...draft,
          installed: !missingInstallation,
          // Lightweight custom-launcher probes lack versions; preserve the real handshake's version.
          version: version === "unknown" ? draft.version : version || draft.version,
          status: errorMessage ? "error" : authenticated && !degraded ? "ready" : "warning",
          checkedAt: updatedAt,
          usageLimits: missingInstallation ? undefined : draft.usageLimits,
          ...(missingInstallation
            ? {
                models: [],
                slashCommands: [],
                skills: [],
                workspaceSnapshots: [],
                supportsTextGeneration: false,
              }
            : {}),
          ...(initialized !== undefined
            ? {
                supportsTextGeneration:
                  supportsTextGeneration && draft.auth.status !== "unauthenticated",
              }
            : {}),
          ...(message ? { message } : {}),
        },
      } satisfies AntigravityProviderState;
    };
    // This state is published as it changes, so a failure the managed provider discards stays out.
    const deferFailure = errorMessage !== undefined && (yield* DeferringFailedCheck);
    const next = yield* SubscriptionRef.modifySome(metadata, (state) => {
      const checked = applyCheck(state);
      const stored = deferFailure && state.draft.status === "ready" ? state : checked;
      return [checked, stored === state ? Option.none() : Option.some(stored)];
    });
    return yield* options.stampIdentity(next.draft);
  });

  const snapshotSettings = yield* makeProviderSnapshotSettingsSource(settings);
  const managed = yield* makeManagedServerProvider({
    resolveMaintenance:
      options.resolveMaintenance ??
      (() =>
        Effect.succeed(
          makeManualOnlyProviderMaintenanceCapabilities({
            provider: ProviderDriverKind.make("antigravity"),
            packageName: null,
          }),
        )),
    getSettings: snapshotSettings.getSettings,
    streamSettings: snapshotSettings.streamSettings,
    haveSettingsChanged: haveProviderSnapshotSettingsChanged,
    checkProviderOnSettingsChange: () => false,
    initialSnapshot: () => getSnapshot,
    checkProvider: checkProvider(),
    enrichSnapshot: ({ settings, publishSnapshot }) =>
      SubscriptionRef.changes(metadata).pipe(
        Stream.runForEach((state) =>
          options.stampIdentity(state.draft).pipe(
            Effect.flatMap(
              (snapshot) =>
                options.enrichVersionAdvisory?.(snapshot, settings.enableProviderUpdateChecks) ??
                Effect.succeed(snapshot),
            ),
            Effect.flatMap(publishSnapshot),
          ),
        ),
      ),
  });
  yield* Deferred.succeed(republish, managed.refresh);

  const onSessionStarted = Effect.fn("AntigravityProvider.onSessionStarted")(function* (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd?: string,
    session?: { readonly resumed?: boolean },
  ) {
    if (!settings.enabled) return;
    const authoritative = session?.resumed !== true;
    const hasModels = buildAntigravityModelsFromSession(started.sessionSetupResult).length > 0;
    if (hasModels) {
      if (authoritative) {
        const modelSlug = sessionModelSlug(started.sessionSetupResult);
        if (modelSlug) defaultModelSlug = modelSlug;
      }
      observeThinkingLevels(started.sessionSetupResult.configOptions, authoritative);
    }
    const before = yield* SubscriptionRef.get(metadata);
    const supportsTextGeneration = yield* options.supportsTextGeneration;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const nextModels = hasModels
      ? buildAntigravityModelsFromSession(started.sessionSetupResult, thinkingLevels, {
          defaultModel: defaultModelSlug,
          authoritative,
        })
      : undefined;
    const supportedRuntimeModes = hasModels
      ? antigravityRuntimeModes(started.sessionSetupResult)
      : undefined;
    const previousModes = yield* SubscriptionRef.modify(metadata, (state) => {
      if (
        state.authRevision !== before.authRevision &&
        state.draft.auth.status === "unauthenticated"
      ) {
        return [supportedRuntimeModes, state] as const;
      }
      const { message: _previousMessage, ...draft } = state.draft;
      const workspaces = draft.workspaceSnapshots ?? [];
      const workspace = cwd ? workspaces.find((entry) => entry.cwd === cwd) : undefined;
      const skills = cwd ? discoveredSkills.get(cwd) : undefined;
      const preservedModels = nextModels ?? draft.models;
      const next = {
        authRevision: state.authRevision + 1,
        catalogDegraded: !hasModels,
        draft: {
          ...draft,
          installed: true,
          status: hasModels ? "ready" : "warning",
          ...(hasModels
            ? {}
            : {
                message:
                  preservedModels.length > 0
                    ? CATALOG_DEGRADED_MESSAGE
                    : CATALOG_UNAVAILABLE_MESSAGE,
              }),
          version: started.initializeResult.agentInfo?.version || draft.version,
          auth: {
            status: "authenticated",
            type: authType,
            label: options.auth?.label ?? "Google account",
            funding,
          },
          checkedAt: updatedAt,
          models: preservedModels,
          ...(supportedRuntimeModes === undefined ? {} : { supportedRuntimeModes }),
          supportsTextGeneration,
          ...(cwd
            ? {
                workspaceSnapshots: [
                  ...workspaces.filter((entry) => entry.cwd !== cwd),
                  {
                    cwd,
                    checkedAt: updatedAt,
                    slashCommands:
                      workspace?.slashCommands ?? workspaceCommands.get(cwd) ?? draft.slashCommands,
                    skills: skills ?? workspace?.skills ?? [],
                    ...(skills ? {} : { slashCommandsPending: true }),
                  },
                ].slice(-MAX_WORKSPACE_SNAPSHOTS),
              }
            : {}),
        },
      } satisfies AntigravityProviderState;
      return [draft.supportedRuntimeModes, next] as const;
    });
    if (supportedRuntimeModes !== undefined) {
      yield* rememberRuntimeModes(previousModes, supportedRuntimeModes);
    }
    if (!before.draft.usageLimits || before.draft.usageLimits.unavailable) yield* refreshUsage;
  });

  const onConfigOptionsUpdated = Effect.fn("AntigravityProvider.onConfigOptionsUpdated")(function* (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
    update?: { readonly fromCatalogProbe?: boolean },
  ) {
    // Only catalog probes report a model's default level; live sessions carry per-thread overrides.
    const authoritative = update?.fromCatalogProbe === true;
    const hasModels = buildAntigravityModelsFromSession({ configOptions }).length > 0;
    if (!hasModels) {
      yield* SubscriptionRef.updateSome(metadata, (state) => {
        if (state.draft.auth.status !== "authenticated") {
          return Option.none();
        }
        const message =
          state.draft.models.length > 0 ? CATALOG_DEGRADED_MESSAGE : CATALOG_UNAVAILABLE_MESSAGE;
        if (
          state.catalogDegraded &&
          state.draft.status === "warning" &&
          state.draft.message === message
        ) {
          return Option.none();
        }
        return Option.some({
          ...state,
          catalogDegraded: true,
          draft: { ...state.draft, status: "warning", message },
        });
      });
      return;
    }
    observeThinkingLevels(configOptions, authoritative);
    const models = buildAntigravityModelsFromSession({ configOptions }, thinkingLevels, {
      defaultModel: defaultModelSlug,
      authoritative,
    });
    yield* SubscriptionRef.updateSome(metadata, (state) => {
      if (state.draft.auth.status !== "authenticated") {
        return Option.none();
      }
      if (!state.catalogDegraded && Equal.equals(state.draft.models, models)) {
        return Option.none();
      }
      const { message: _previousMessage, ...draft } = state.draft;
      return Option.some({
        ...state,
        catalogDegraded: false,
        draft: state.catalogDegraded
          ? { ...draft, status: "ready", models }
          : { ...state.draft, models },
      });
    });
  });

  const onAvailableCommands = Effect.fn("AntigravityProvider.onAvailableCommands")(function* (
    commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
    cwd?: string,
  ) {
    if (!settings.enabled) return;
    const slashCommands = nativeCommands(commands);
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const skills = cwd ? discoveredSkills.get(cwd) : undefined;
    yield* SubscriptionRef.update(metadata, (state) => {
      if (state.draft.auth.status === "unauthenticated") return state;
      return {
        ...state,
        draft: {
          ...state.draft,
          slashCommands,
          ...(cwd
            ? {
                workspaceSnapshots: [
                  ...(state.draft.workspaceSnapshots ?? []).filter((entry) => entry.cwd !== cwd),
                  {
                    cwd,
                    checkedAt: updatedAt,
                    slashCommands,
                    skills:
                      skills ??
                      state.draft.workspaceSnapshots?.find((entry) => entry.cwd === cwd)?.skills ??
                      [],
                    ...(skills ? {} : { slashCommandsPending: true }),
                  },
                ].slice(-MAX_WORKSPACE_SNAPSHOTS),
              }
            : {}),
        },
      };
    });
  });

  const clearAccountMetadata = Effect.fn("AntigravityProvider.clearAccountMetadata")(function* () {
    yield* resetUsage;
    if (!settings.enabled) return;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const previousModes = yield* SubscriptionRef.modify(metadata, (state) => [
      state.draft.supportedRuntimeModes,
      {
        authRevision: state.authRevision + 1,
        catalogDegraded: false,
        draft: {
          ...state.draft,
          auth: {
            status: "unauthenticated",
            ...(usesCredentials ? options.auth : {}),
          },
          status: "warning",
          message: signInMessage,
          checkedAt: updatedAt,
          models: [],
          slashCommands: [],
          skills: [],
          workspaceSnapshots: [],
          supportedRuntimeModes: RUNTIME_MODES_WITHOUT_AUTO,
          supportsTextGeneration: false,
          usageLimits: undefined,
        },
      } satisfies AntigravityProviderState,
    ]);
    yield* rememberRuntimeModes(previousModes, RUNTIME_MODES_WITHOUT_AUTO);
    discoveredSkills.clear();
    workspaceCommands.clear();
    thinkingLevels.clear();
    defaultModelSlug = undefined;
  });

  const snapshotForCwd = Effect.fn("AntigravityProvider.snapshotForCwd")(function* (
    cwd: string,
    skills?: ServerProvider["skills"],
  ) {
    const snapshot = yield* getSnapshot;
    const workspace = snapshot.workspaceSnapshots?.find((entry) => entry.cwd === cwd);
    if (skills) {
      discoveredSkills.set(cwd, skills);
      if (workspace) workspaceCommands.set(cwd, workspace.slashCommands);
      // The registry keeps the folder it scans. Changing the entry mid-scan would discard the scan.
      yield* SubscriptionRef.updateSome(metadata, (state) =>
        state.draft.workspaceSnapshots?.some((entry) => entry.cwd === cwd)
          ? Option.some({
              ...state,
              draft: {
                ...state.draft,
                workspaceSnapshots: state.draft.workspaceSnapshots.filter(
                  (entry) => entry.cwd !== cwd,
                ),
              },
            })
          : Option.none(),
      );
    }
    const resolvedSkills = skills ?? workspace?.skills ?? discoveredSkills.get(cwd) ?? [];
    const slashCommands = workspace?.slashCommands ?? workspaceCommands.get(cwd);
    return slashCommands
      ? { ...snapshot, slashCommands, skills: resolvedSkills }
      : { ...snapshot, skills: resolvedSkills };
  });

  return {
    snapshot: {
      ...managed,
      getSnapshot,
      // Only an explicit refresh may launch ACP. Periodic health checks stay local.
      refresh: managed.refresh.pipe(
        Effect.tap((snapshot) =>
          snapshot.enabled && snapshot.installed && snapshot.status !== "error"
            ? refreshUsage
            : Effect.void,
        ),
      ),
      refreshUsage: startUsageRead().pipe(
        Effect.flatMap((fiber) => (fiber ? Fiber.await(fiber) : Effect.void)),
        Effect.asVoid,
      ),
    },
    retryUsage,
    onSessionStarted,
    onConfigOptionsUpdated,
    onAvailableCommands,
    // The new sign-in may be another account. Clear and republish its limits so a failed read
    // cannot fall back to them; the session start then reads the new account's limits.
    onSignedIn: resetUsage.pipe(
      Effect.andThen(
        SubscriptionRef.update(metadata, (state) => {
          const { usageLimits: _previousAccount, ...draft } = state.draft;
          return { ...state, catalogDegraded: false, draft };
        }),
      ),
      Effect.andThen(Deferred.await(republish).pipe(Effect.flatten)),
      Effect.asVoid,
    ),
    onSignedOut: clearAccountMetadata(),
    onAuthRequired: clearAccountMetadata(),
    snapshotForCwd,
  };
});
