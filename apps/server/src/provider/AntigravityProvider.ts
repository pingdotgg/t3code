import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import {
  ANTIGRAVITY_DEFAULT_MODEL,
  ProviderDriverKind,
  type AntigravitySettings,
  type ProviderSetupError,
  type RuntimeMode,
  type ServerProvider,
  type ServerProviderModel,
  type ServerProviderSlashCommand,
  type ServerProviderUsageLimits,
} from "@t3tools/contracts";
import { createModelCapabilities } from "@t3tools/shared/model";
import * as Clock from "effect/Clock";
import * as Context from "effect/Context";
import * as DateTime from "effect/DateTime";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Equal from "effect/Equal";
import * as FiberHandle from "effect/FiberHandle";
import * as Option from "effect/Option";
import * as Predicate from "effect/Predicate";
import * as Result from "effect/Result";
import * as Schema from "effect/Schema";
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
import {
  makeManualOnlyProviderMaintenanceCapabilities,
  type ProviderMaintenanceCapabilities,
} from "@t3tools/provider-core/server/maintenanceResolver";
import {
  buildServerProvider,
  isCommandMissingCause,
  type ServerProviderDraft,
} from "@t3tools/provider-core/server/snapshotProbe";
import type { ManagedServerProvider } from "@t3tools/provider-core/server/snapshot";
import {
  resolveUsageLimitsAfterProbe,
  withUsageAccess,
} from "@t3tools/provider-core/server/usageLimits";

import { antigravityThinkingConfig } from "./acp/AntigravityAcpSupport.ts";

const EMPTY_MODEL_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });
const MAX_WORKSPACE_SNAPSHOTS = 32;
const HEALTH_CHECK_TIMEOUT_MS = 90_000;
const SIGN_IN_MESSAGE = "Sign in with Google to use Antigravity.";
const AUTH_UNCHECKED_MESSAGE =
  "Antigravity is installed. Google account access is not checked yet.";
// Set while a finished quota read republishes, so that health check does not read again.
// Each read launches agy, which unpacks about 1 GB, so minute-long health checks read less often.
const USAGE_REFRESH_INTERVAL_MS = 5 * 60_000;
/** A second address means another sign-in, whose limits the cached windows do not describe. */
const isOtherAccount = (previous: string | undefined, next: string | undefined) =>
  previous !== undefined && next !== undefined && previous !== next;

const PublishingUsage = Context.Reference<boolean>("t3/provider/AntigravityPublishingUsage", {
  defaultValue: () => false,
});

type SessionSetupResult = Pick<
  AcpSessionRuntime.AcpSessionRuntimeStartResult["sessionSetupResult"],
  "configOptions" | "models"
>;

type RawThinkingConfig = NonNullable<ReturnType<typeof antigravityThinkingConfig>>;
/** Live and resumed observations omit `currentValue` until an authoritative default is known. */
type ThinkingConfig = Omit<RawThinkingConfig, "currentValue"> & {
  readonly currentValue?: string | undefined;
};

/** Thinking options each model reported when selected; `null` means it has none. */
export type AntigravityThinkingLevels = ReadonlyMap<string, ThinkingConfig | null>;

function thinkingCapabilities(config: ThinkingConfig | null | undefined) {
  const descriptor = config
    ? acpProviderOptionDescriptors({
        configOptions: [{ ...config, currentValue: config.currentValue ?? "" }],
        modeState: undefined,
      })[0]
    : undefined;
  if (descriptor?.type !== "select") return EMPTY_MODEL_CAPABILITIES;
  if (config?.currentValue === undefined) {
    const { currentValue: _placeholder, ...withoutDefault } = descriptor;
    return createModelCapabilities({ optionDescriptors: [withoutDefault] });
  }
  return createModelCapabilities({ optionDescriptors: [descriptor] });
}

function selectOptionValues(config: ThinkingConfig): ReadonlyArray<string> {
  return config.options.flatMap((entry) =>
    "value" in entry ? [entry.value] : entry.options.map((option) => option.value),
  );
}

function mergeLiveThinkingConfig(
  existing: ThinkingConfig | null | undefined,
  next: RawThinkingConfig | null,
): ThinkingConfig | null {
  if (next === null) return null;
  if (existing?.currentValue !== undefined) {
    return selectOptionValues(next).includes(existing.currentValue)
      ? { ...next, currentValue: existing.currentValue }
      : next;
  }
  // A live session's value is the thread's choice, not the model's default.
  const { currentValue: _selected, ...withoutDefault } = next;
  return withoutDefault;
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
        isCustom: false,
        ...(entry.value === defaultModel
          ? { isDefault: true, aliases: [ANTIGRAVITY_DEFAULT_MODEL] }
          : {}),
        // Levels differ per model. The registry keeps cached levels for a model reported without
        // any, and a cached default for one learned from a live session.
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

function isMissingInstallation(
  error: EffectAcpErrors.AcpError | ProviderSetupError | AntigravityProbeIncompatibility,
): boolean {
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
}

export class AntigravityProbeIncompatibility extends Schema.TaggedError<AntigravityProbeIncompatibility>()(
  "AntigravityProbeIncompatibility",
  { version: Schema.String, detail: Schema.String },
) {}

export type AntigravityProbeResult = EffectAcpSchema.InitializeResponse & {
  readonly invalidatedVersion?: string;
  readonly missingPersonalToken?: boolean;
  readonly signedOut?: boolean;
};

interface AntigravityProviderOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly stampIdentity: (snapshot: ServerProviderDraft) => Effect.Effect<ServerProvider>;
  readonly probe: Effect.Effect<
    AntigravityProbeResult,
    EffectAcpErrors.AcpError | ProviderSetupError | AntigravityProbeIncompatibility
  >;
  readonly supportsTextGeneration: Effect.Effect<boolean>;
  readonly probeUsage?: Effect.Effect<ServerProviderUsageLimits>;
  /** Whether the user lets `probeUsage` read the sign-in. Absent means not allowed. */
  readonly usageAccess?: Effect.Effect<boolean>;
  readonly clearUsage?: Effect.Effect<void>;
  /** The signed-in Google account's email, read only with usage access. */
  readonly readAccountEmail?: Effect.Effect<string | undefined>;
  readonly resolveMaintenance?: Effect.Effect<ProviderMaintenanceCapabilities>;
  /** Republishes the snapshot when something `stampIdentity` reads besides the draft changes. */
  readonly snapshotInputChanges?: Stream.Stream<unknown>;
  readonly canInstall?: boolean;
  readonly auth?: { readonly type: string; readonly label: string };
  /** Modes the last session advertised, saved because initialize alone does not report them. */
  readonly rememberedRuntimeModes?: ReadonlyArray<RuntimeMode>;
  readonly rememberRuntimeModes?: (modes: ReadonlyArray<RuntimeMode>) => Effect.Effect<void>;
  /** Last saved values, because passive health checks do not open an ACP session to observe slash commands or unversioned overrides. */
  readonly rememberedMetadata?: Pick<ServerProvider, "version" | "slashCommands">;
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
      slashCommands: options.rememberedMetadata?.slashCommands ?? [],
      probe: {
        installed: false,
        version: options.rememberedMetadata?.version ?? null,
        status: "warning",
        auth: { status: "unknown", ...(options.auth ? { type: options.auth.type } : {}) },
        message: settings.enabled
          ? "Checking Antigravity availability."
          : "Antigravity is disabled in T3 Code settings.",
      },
    }),
    setup: { canAuthenticate: true, canInstall: options.canInstall ?? true },
    supportsConversationRollback: true,
    supportsTextGeneration: false,
    workspaceSnapshots: [],
  } satisfies ServerProviderDraft;
  const metadata = yield* SubscriptionRef.make<AntigravityProviderState>({
    draft: initialDraft,
    authRevision: 0,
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
    thinkingLevels.set(
      model.currentValue,
      mergeLiveThinkingConfig(thinkingLevels.get(model.currentValue), next),
    );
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
  const getAuthRevision = SubscriptionRef.get(metadata).pipe(
    Effect.map((state) => state.authRevision),
  );

  // The quota read can take 30 seconds, so it never blocks readiness or a session start.
  // One read at a time; sign-in, sign-out and revoked access interrupt it, so no stale read lands.
  const usageRead = yield* FiberHandle.make();
  const republish = yield* Deferred.make<Effect.Effect<ServerProvider>>();
  const applyUsageLimits = yield* Deferred.make<ManagedServerProvider["applyUsageLimits"]>();
  const scope = yield* Effect.scope;
  // API-key and Agent Platform sign-ins have no quota: the probe reports them unsupported
  // without reading a sign-in, so they never ask for access.
  const usageAccess = usesCredentials
    ? Effect.succeed(true)
    : (options.usageAccess ?? Effect.succeed(false));
  const readAccountEmail = usageAccess.pipe(
    Effect.flatMap((allowed) =>
      allowed && options.readAccountEmail ? options.readAccountEmail : Effect.undefined,
    ),
  );
  let lastUsageReadAt: number | undefined;
  // Session starts whose account change has not yet published its cleared limits. A read that
  // fails before then would keep the previous account's windows, so reads wait for it.
  let pendingAccountClears = 0;
  const refreshUsage = Effect.fn("AntigravityProvider.refreshUsage")(function* (throttled = false) {
    if (!options.probeUsage || (yield* PublishingUsage)) return;
    if (!(yield* usageAccess)) return yield* denyUsage;
    if (pendingAccountClears > 0) return;
    const now = yield* Clock.currentTimeMillis;
    if (
      throttled &&
      lastUsageReadAt !== undefined &&
      now - lastUsageReadAt < USAGE_REFRESH_INTERVAL_MS
    ) {
      return;
    }
    lastUsageReadAt = now;
    yield* FiberHandle.run(
      usageRead,
      withUsageAccess(usageAccess, options.probeUsage).pipe(
        Effect.flatMap((probed) =>
          SubscriptionRef.update(metadata, (state) =>
            state.draft.auth.status === "unauthenticated"
              ? state
              : {
                  ...state,
                  draft: {
                    ...state.draft,
                    usageLimits: resolveUsageLimitsAfterProbe({
                      published: state.draft.usageLimits,
                      probed,
                    }),
                  },
                },
          ),
        ),
        // Enrichment cannot change published limits; a health check publishes them.
        Effect.andThen(
          Deferred.await(republish).pipe(
            Effect.flatten,
            Effect.provideService(PublishingUsage, true),
            Effect.ignoreCause({ log: true }),
            Effect.forkIn(scope),
          ),
        ),
      ),
      // Store the fiber before it runs, so a sign-out during the read can interrupt it.
      { onlyIfMissing: true, startImmediately: false },
    );
  });
  const resetUsage = Effect.gen(function* () {
    lastUsageReadAt = undefined;
    yield* FiberHandle.clear(usageRead);
    if (options.clearUsage) yield* options.clearUsage;
  });
  // Publishes directly: the health check that publishes a read can hang for 90 seconds or fail.
  // Also resets the throttle, so a new grant reads at once.
  const denyUsage = Effect.gen(function* () {
    yield* resetUsage;
    const checkedAt = DateTime.formatIso(yield* DateTime.now);
    const denied = { checkedAt, windows: [], needsUsageAccess: true } as const;
    const changed = yield* SubscriptionRef.modify(metadata, (state) => {
      if (state.draft.usageLimits?.needsUsageAccess) return [false, state] as const;
      // The address is read with usage access, so it goes with it.
      const { email: _email, ...auth } = state.draft.auth;
      return [true, { ...state, draft: { ...state.draft, auth, usageLimits: denied } }] as const;
    });
    if (changed) yield* (yield* Deferred.await(applyUsageLimits))(denied);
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
    const failure = Result.isFailure(result) ? result.failure : undefined;
    const incompatible = failure?._tag === "AntigravityProbeIncompatibility" ? failure : undefined;
    const version = incompatible?.version ?? initialized?.agentInfo?.version;
    const missingInstallation = failure !== undefined && isMissingInstallation(failure);
    const detail = failure?._tag === "ProviderSetupError" ? failure.detail : incompatible?.detail;
    const errorMessage =
      initialized !== undefined
        ? undefined
        : detail !== undefined
          ? detail.trim() || "Antigravity could not complete its local health check."
          : missingInstallation
            ? "Antigravity ACP runtime is not installed or its executable could not be found."
            : failure
              ? "Antigravity could not complete its local health check."
              : `Antigravity did not respond to its local health check within ${timeoutMs / 1_000} seconds.`;
    const supportsTextGeneration =
      initialized !== undefined ? yield* options.supportsTextGeneration : false;
    const email = yield* readAccountEmail;
    const accountChanged = isOtherAccount(before.draft.auth.email, email);
    // A read already running belongs to the previous account; stop it before the address changes.
    if (accountChanged) yield* resetUsage;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const applyCheck = (state: AntigravityProviderState) => {
      if (state.authRevision !== before.authRevision) return state;
      const { message: _previousMessage, ...draft } = state.draft;
      const { email: _previousEmail, ...auth } = draft.auth;
      const previousVersion =
        initialized?.invalidatedVersion === draft.version ? null : draft.version;
      const signedOut = initialized?.signedOut === true;
      const nextAuthStatus =
        signedOut || (draft.auth.status === "unknown" && initialized?.missingPersonalToken === true)
          ? "unauthenticated"
          : draft.auth.status;
      const authenticated = nextAuthStatus === "authenticated";
      const message =
        errorMessage ??
        (authenticated
          ? undefined
          : nextAuthStatus === "unauthenticated"
            ? signInMessage
            : authUncheckedMessage);
      return {
        ...state,
        draft: {
          ...draft,
          auth: {
            ...auth,
            status: nextAuthStatus,
            // Usage access can be revoked while this check runs; a denied instance shows no address.
            ...(email &&
            nextAuthStatus !== "unauthenticated" &&
            !draft.usageLimits?.needsUsageAccess
              ? { email }
              : {}),
          },
          installed: !missingInstallation,
          // Lightweight custom-launcher probes lack versions; preserve the real handshake's version.
          version: version === "unknown" ? previousVersion : version || previousVersion,
          status: errorMessage ? "error" : authenticated ? "ready" : "warning",
          checkedAt: updatedAt,
          usageLimits:
            missingInstallation || signedOut || isOtherAccount(draft.auth.email, email)
              ? undefined
              : draft.usageLimits,
          ...(missingInstallation || signedOut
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
                  supportsTextGeneration && nextAuthStatus !== "unauthenticated",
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
    if (initialized !== undefined && next.draft.auth.status !== "unauthenticated") {
      yield* refreshUsage(!accountChanged);
    }
    return yield* options.stampIdentity(next.draft);
  });

  const resolveMaintenance =
    options.resolveMaintenance ??
    Effect.succeed(
      makeManualOnlyProviderMaintenanceCapabilities({
        provider: ProviderDriverKind.make("antigravity"),
        packageName: null,
      }),
    );
  const managed = yield* makeManagedServerProvider({
    resolveMaintenance: () => resolveMaintenance,
    getSettings: Effect.succeed(settings),
    streamSettings: Stream.empty,
    haveSettingsChanged: () => false,
    initialSnapshot: () => getSnapshot,
    checkProvider: checkProvider(),
    enrichSnapshot: ({ publishSnapshot }) =>
      Stream.merge(
        SubscriptionRef.changes(metadata),
        Stream.mapEffect(options.snapshotInputChanges ?? Stream.empty, () =>
          SubscriptionRef.get(metadata),
        ),
      ).pipe(
        Stream.runForEach((state) =>
          options.stampIdentity(state.draft).pipe(Effect.flatMap(publishSnapshot)),
        ),
      ),
  });
  yield* Deferred.succeed(republish, managed.refresh);
  yield* Deferred.succeed(applyUsageLimits, managed.applyUsageLimits);

  const onSessionStarted = Effect.fn("AntigravityProvider.onSessionStarted")(function* (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd?: string,
    session?: { readonly resumed?: boolean; readonly expectedAuthRevision?: number },
  ): Effect.fn.Return<number | undefined> {
    if (!settings.enabled) return undefined;
    const authoritative = session?.resumed !== true;
    const before = yield* SubscriptionRef.get(metadata);
    if (
      session?.expectedAuthRevision !== undefined &&
      before.authRevision !== session.expectedAuthRevision
    ) {
      return undefined;
    }
    const supportsTextGeneration = yield* options.supportsTextGeneration;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const supportedRuntimeModes = antigravityRuntimeModes(started.sessionSetupResult);
    const email = yield* readAccountEmail;
    const accountChanged = isOtherAccount(before.draft.auth.email, email);
    if (accountChanged) yield* resetUsage;
    const storeSession = SubscriptionRef.modify(
      metadata,
      (
        state,
      ): readonly [
        {
          readonly applied: boolean;
          readonly authRevision: number | undefined;
          readonly previousModes: ReadonlyArray<RuntimeMode> | undefined;
        },
        AntigravityProviderState,
      ] => {
        if (
          (session?.expectedAuthRevision !== undefined &&
            state.authRevision !== session.expectedAuthRevision) ||
          (state.authRevision !== before.authRevision &&
            state.draft.auth.status === "unauthenticated")
        ) {
          return [
            {
              applied: false,
              authRevision: undefined,
              previousModes: state.draft.supportedRuntimeModes,
            },
            state,
          ];
        }
        if (authoritative) {
          const modelSlug = sessionModelSlug(started.sessionSetupResult);
          if (modelSlug) defaultModelSlug = modelSlug;
        }
        observeThinkingLevels(started.sessionSetupResult.configOptions, authoritative);
        const { message: _previousMessage, ...draft } = state.draft;
        const workspaces = draft.workspaceSnapshots ?? [];
        const workspace = cwd ? workspaces.find((entry) => entry.cwd === cwd) : undefined;
        const skills = cwd ? discoveredSkills.get(cwd) : undefined;
        const nextAuthRevision = state.authRevision + 1;
        const next: AntigravityProviderState = {
          authRevision: nextAuthRevision,
          draft: {
            ...draft,
            installed: true,
            status: "ready",
            version: started.initializeResult.agentInfo?.version || draft.version,
            auth: {
              status: "authenticated",
              type: options.auth?.type ?? "oauth-personal",
              label: options.auth?.label ?? "Google account",
              ...(email && !draft.usageLimits?.needsUsageAccess ? { email } : {}),
            },
            checkedAt: updatedAt,
            models: buildAntigravityModelsFromSession(started.sessionSetupResult, thinkingLevels, {
              defaultModel: defaultModelSlug,
              authoritative,
            }),
            supportedRuntimeModes,
            supportsTextGeneration,
            ...(isOtherAccount(draft.auth.email, email) ? { usageLimits: undefined } : {}),
            ...(cwd
              ? {
                  workspaceSnapshots: [
                    ...workspaces.filter((entry) => entry.cwd !== cwd),
                    {
                      cwd,
                      checkedAt: updatedAt,
                      slashCommands:
                        workspace?.slashCommands ??
                        workspaceCommands.get(cwd) ??
                        draft.slashCommands,
                      skills: skills ?? workspace?.skills ?? [],
                      ...(skills ? {} : { slashCommandsPending: true }),
                    },
                  ].slice(-MAX_WORKSPACE_SNAPSHOTS),
                }
              : {}),
          },
        };
        return [
          {
            applied: true,
            authRevision: nextAuthRevision,
            previousModes: draft.supportedRuntimeModes,
          },
          next,
        ];
      },
    );
    // Only a health check publishes limits. Publish the cleared ones before any read of the new
    // account, so a failed read cannot leave the previous account's windows under this address.
    // Reads wait from the moment the address is stored; a sign-out meanwhile cancels the read.
    // Forked: a health check can take 90 seconds and the session has already started.
    const stored = yield* accountChanged
      ? Effect.uninterruptible(
          Effect.gen(function* () {
            const outcome = yield* storeSession;
            if (!outcome.applied) return outcome;
            pendingAccountClears += 1;
            yield* Effect.interruptible(
              Deferred.await(republish).pipe(
                Effect.flatten,
                Effect.provideService(PublishingUsage, true),
                Effect.ignoreCause({ log: true }),
              ),
            ).pipe(
              Effect.ensuring(Effect.sync(() => void (pendingAccountClears -= 1))),
              Effect.andThen(SubscriptionRef.get(metadata)),
              Effect.flatMap((state) =>
                state.draft.auth.status === "unauthenticated" ? Effect.void : refreshUsage(),
              ),
              Effect.forkIn(scope),
            );
            return outcome;
          }),
        )
      : storeSession;
    if (!stored.applied) return undefined;
    yield* rememberRuntimeModes(stored.previousModes, supportedRuntimeModes);
    if (!accountChanged && (!before.draft.usageLimits || before.draft.usageLimits.unavailable)) {
      yield* refreshUsage();
    }
    return stored.authRevision;
  });

  const onConfigOptionsUpdated = Effect.fn("AntigravityProvider.onConfigOptionsUpdated")(function* (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
    update?: { readonly fromCatalogProbe?: boolean; readonly expectedAuthRevision?: number },
  ) {
    // Only catalog probes report a model's default level; live sessions carry per-thread overrides.
    const authoritative = update?.fromCatalogProbe === true;
    yield* SubscriptionRef.updateSome(metadata, (state) => {
      if (
        state.draft.auth.status !== "authenticated" ||
        (update?.expectedAuthRevision !== undefined &&
          state.authRevision !== update.expectedAuthRevision)
      ) {
        return Option.none();
      }
      observeThinkingLevels(configOptions, authoritative);
      const models = buildAntigravityModelsFromSession({ configOptions }, thinkingLevels, {
        defaultModel: defaultModelSlug,
        authoritative,
      });
      if (Equal.equals(state.draft.models, models)) {
        return Option.none();
      }
      return Option.some({ ...state, draft: { ...state.draft, models } });
    });
  });

  const onAvailableCommands = Effect.fn("AntigravityProvider.onAvailableCommands")(function* (
    commands: ReadonlyArray<EffectAcpSchema.AvailableCommand>,
    cwd?: string,
    commandOptions?: { readonly expectedAuthRevision?: number },
  ) {
    if (!settings.enabled) return;
    const slashCommands = nativeCommands(commands);
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const skills = cwd ? discoveredSkills.get(cwd) : undefined;
    yield* SubscriptionRef.update(metadata, (state) => {
      if (
        state.draft.auth.status === "unauthenticated" ||
        (commandOptions?.expectedAuthRevision !== undefined &&
          state.authRevision !== commandOptions.expectedAuthRevision)
      ) {
        return state;
      }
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

  const clearAccountMetadata = Effect.fn("AntigravityProvider.clearAccountMetadata")(function* (
    expectedAuthRevision?: number,
  ) {
    if (expectedAuthRevision === undefined) {
      yield* resetUsage;
    }
    if (!settings.enabled) return;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const cleared = yield* SubscriptionRef.modify(
      metadata,
      (
        state,
      ): readonly [
        {
          readonly applied: boolean;
          readonly previousModes: ReadonlyArray<RuntimeMode> | undefined;
        },
        AntigravityProviderState,
      ] => {
        if (expectedAuthRevision !== undefined && state.authRevision !== expectedAuthRevision) {
          return [{ applied: false, previousModes: state.draft.supportedRuntimeModes }, state];
        }
        discoveredSkills.clear();
        workspaceCommands.clear();
        thinkingLevels.clear();
        defaultModelSlug = undefined;
        return [
          { applied: true, previousModes: state.draft.supportedRuntimeModes },
          {
            authRevision: state.authRevision + 1,
            draft: {
              ...state.draft,
              auth: {
                status: "unauthenticated",
                ...(options.auth ? { type: options.auth.type } : {}),
                ...(usesCredentials ? { label: options.auth.label } : {}),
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
          },
        ];
      },
    );
    if (!cleared.applied) return;
    if (expectedAuthRevision !== undefined) {
      yield* resetUsage;
    }
    yield* rememberRuntimeModes(cleared.previousModes, RUNTIME_MODES_WITHOUT_AUTO);
    // Enrichment keeps published limits, so only a health check removes the old account's.
    yield* Deferred.await(republish).pipe(
      Effect.flatten,
      Effect.provideService(PublishingUsage, true),
      Effect.ignoreCause({ log: true }),
      Effect.forkIn(scope),
    );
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
      // A revoked grant clears limits without a health check, which can hang. Each read launches
      // agy, so only a user's refresh skips the interval, and it joins a read already running.
      refreshUsage: ({ fresh = false } = {}) =>
        usageAccess.pipe(
          Effect.flatMap((allowed) => {
            if (!allowed && options.probeUsage && settings.enabled) return denyUsage;
            if (fresh) lastUsageReadAt = undefined;
            return managed.refreshUsage?.() ?? Effect.void;
          }),
        ),
    } satisfies ManagedServerProvider,
    getAuthRevision,
    onSessionStarted,
    onConfigOptionsUpdated,
    onAvailableCommands,
    // The new sign-in may be another account. Clear and republish its limits so a failed read
    // cannot fall back to them; the session start then reads the new account's limits.
    onSignedIn: resetUsage.pipe(
      Effect.andThen(
        SubscriptionRef.update(metadata, (state) => {
          const { usageLimits: _previousAccount, ...draft } = state.draft;
          return { authRevision: state.authRevision + 1, draft };
        }),
      ),
      Effect.andThen(
        Deferred.await(republish).pipe(
          Effect.flatten,
          Effect.provideService(PublishingUsage, true),
        ),
      ),
      Effect.asVoid,
    ),
    onSignedOut: clearAccountMetadata(),
    onAuthRequired: clearAccountMetadata(),
    onAuthRequiredForRevision: (expectedAuthRevision: number) =>
      clearAccountMetadata(expectedAuthRevision),
    snapshotForCwd,
  };
});
