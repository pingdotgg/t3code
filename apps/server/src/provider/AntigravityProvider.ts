import { ANTIGRAVITY_BUILTIN_SKILL_SCOPE } from "./Drivers/AntigravitySkills.ts";
import { resolveProviderProbeTimeoutMs } from "@t3tools/provider-core/server/snapshotProbe";
import { ANTIGRAVITY_DEFAULT_MODEL } from "@t3tools/contracts/model";
import { ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import type { RuntimeMode } from "@t3tools/contracts/providerPolicy";
import type { ProviderSetupError } from "@t3tools/contracts/providerSetup";
import type { ServerProviderUsageLimits } from "@t3tools/contracts/providerUsageLimits";
import type {
  ServerProvider,
  ServerProviderModel,
  ServerProviderSlashCommand,
} from "@t3tools/contracts/server";
import type { AntigravitySettings } from "@t3tools/contracts/settings";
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
import * as Semaphore from "effect/Semaphore";
import * as Stream from "effect/Stream";
import * as SubscriptionRef from "effect/SubscriptionRef";
import type * as EffectAcpErrors from "effect-acp/errors";
import type * as EffectAcpSchema from "effect-acp/compat";

import type * as AcpSessionRuntime from "@t3tools/provider-acp/server/AcpSessionRuntime";
import {
  acpProviderOptionDescriptors,
  parseSessionModeState,
} from "@t3tools/provider-acp/server/sessionConfig";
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
import { resolveUsageLimitsAfterProbe } from "@t3tools/provider-core/server/usageLimits";

import { antigravitySessionMode, antigravityThinkingConfig } from "./acp/AntigravityConfig.ts";

const EMPTY_MODEL_CAPABILITIES = createModelCapabilities({ optionDescriptors: [] });
const MAX_WORKSPACE_SNAPSHOTS = 32;
const HEALTH_CHECK_TIMEOUT_MS = 90_000;
const SIGN_IN_MESSAGE = "Sign in with Google to use Antigravity.";
const AUTH_UNCHECKED_MESSAGE =
  "Antigravity is installed. Google account access is not checked yet.";
// Each read launches agy, which unpacks about 1 GB, so minute-long health checks read less often.
const USAGE_REFRESH_INTERVAL_MS = 5 * 60_000;
// Never relabel existing windows when the profile gains or loses an address.
const isOtherAccount = (draft: ServerProviderDraft, email: string | undefined) =>
  draft.auth.email?.toLowerCase() !== email?.toLowerCase() &&
  (draft.auth.email !== undefined || !!draft.usageLimits?.windows.length);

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
    ? acpProviderOptionDescriptors({ configOptions: [config], modeState: undefined })[0]
    : undefined;
  if (descriptor?.type !== "select") return EMPTY_MODEL_CAPABILITIES;
  return createModelCapabilities({ optionDescriptors: [descriptor] });
}

/** Levels the last run published, so a restart keeps the defaults the picker still shows. */
function rememberedThinkingLevels(
  models: ReadonlyArray<ServerProviderModel>,
): ReadonlyArray<readonly [string, ThinkingConfig]> {
  return models.flatMap((model) => {
    const descriptor = model.capabilities?.optionDescriptors?.find(
      (option) => option.type === "select" && option.role === "reasoning",
    );
    if (descriptor?.type !== "select") return [];
    const { id, label, description, currentValue, options } = descriptor;
    const config: ThinkingConfig = {
      id,
      name: label,
      description: description ?? null,
      category: "thought_level",
      type: "select",
      currentValue,
      options: options.map((option) => ({
        value: option.id,
        name: option.label,
        description: option.description ?? null,
      })),
    };
    return [[model.slug, config] as const];
  });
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
    readonly supportsAudioInput?: boolean;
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
        ...(options?.supportsAudioInput ? { supportsAudioInput: true } : {}),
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

/** Offer a bundled skill only when agy lists it, since agy leaves most of them inactive. */
function offeredSkills(
  skills: ServerProvider["skills"],
  slashCommands: ServerProvider["slashCommands"],
): ServerProvider["skills"] {
  return skills.filter(
    (skill) =>
      skill.scope !== ANTIGRAVITY_BUILTIN_SKILL_SCOPE ||
      slashCommands.some((command) => command.name === skill.name),
  );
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
  readonly authResetRevision: number;
  readonly supportsAudioInput: boolean;
  readonly runtimeModesEmail: string | undefined;
  /** In-memory identity across read failures, cleared when usage access is withdrawn. */
  readonly lastObservedEmail: string | undefined;
  readonly accountChangeRevision: number;
  readonly usageRevocationRevision: number;
}

export class AntigravityProbeIncompatibility extends Schema.TaggedError<AntigravityProbeIncompatibility>()(
  "AntigravityProbeIncompatibility",
  { version: Schema.String, detail: Schema.String },
) {}

type AntigravityUsageResult = ServerProviderUsageLimits & {
  /** Present on successful quota reads, even when agy could not identify the account. */
  readonly cliEmail?: string | undefined;
};

export interface RememberedRuntimeModes {
  readonly modes: ReadonlyArray<RuntimeMode>;
  /** The account that confirmed the saved modes. */
  readonly accountEmail?: string | undefined;
}

interface AntigravityProviderOptions {
  readonly environment?: NodeJS.ProcessEnv;
  readonly stampIdentity: (snapshot: ServerProviderDraft) => Effect.Effect<ServerProvider>;
  readonly probe: Effect.Effect<
    EffectAcpSchema.InitializeResponse & { readonly invalidatedVersion?: string },
    EffectAcpErrors.AcpError | ProviderSetupError | AntigravityProbeIncompatibility
  >;
  readonly supportsTextGeneration: Effect.Effect<boolean>;
  readonly probeUsage?: Effect.Effect<AntigravityUsageResult>;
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
  readonly rememberedRuntimeModes?: RememberedRuntimeModes;
  readonly rememberRuntimeModes?: (remembered: RememberedRuntimeModes) => Effect.Effect<boolean>;
  /** Last saved values, because passive health checks do not open an ACP session to observe slash commands, thinking levels, or unversioned overrides. */
  readonly rememberedMetadata?: Pick<ServerProvider, "version" | "slashCommands" | "models">;
}

const RUNTIME_MODES_WITH_AUTO = [
  "approval-required",
  "auto-accept-edits",
  "auto",
  "full-access",
] as const;
const RUNTIME_MODES_WITHOUT_AUTO = RUNTIME_MODES_WITH_AUTO.filter((mode) => mode !== "auto");

function observedAccountChanged(state: AntigravityProviderState, email: string | undefined) {
  return (
    email !== undefined && (state.runtimeModesEmail ?? state.lastObservedEmail ?? email) !== email
  );
}

function recordAccountObservation(
  state: AntigravityProviderState,
  draft: ServerProviderDraft,
  authRevision = state.authRevision,
): AntigravityProviderState {
  const email = draft.auth.email?.toLowerCase();
  const next = {
    ...state,
    draft,
    authRevision,
    lastObservedEmail: email ?? state.lastObservedEmail,
  };
  if (!observedAccountChanged(state, email)) return next;
  const resetRevision = state.authRevision + 1;
  return {
    ...next,
    authRevision: resetRevision,
    runtimeModesEmail: undefined,
    accountChangeRevision: resetRevision,
    draft: { ...draft, supportedRuntimeModes: RUNTIME_MODES_WITHOUT_AUTO },
  };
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
        supportedRuntimeModes: options.rememberedRuntimeModes?.modes ?? RUNTIME_MODES_WITHOUT_AUTO,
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
    authResetRevision: 0,
    supportsAudioInput: false,
    runtimeModesEmail: options.rememberedRuntimeModes?.accountEmail,
    lastObservedEmail: undefined,
    accountChangeRevision: 0,
    usageRevocationRevision: 0,
  });
  // Skills from the registry's last scan of each folder. A folder without them stays pending so it is scanned.
  const discoveredSkills = new Map<string, ServerProvider["skills"]>();
  // Commands of folders whose draft entry a skill scan dropped, so later scans still report them.
  const workspaceCommands = new Map<string, ServerProvider["slashCommands"]>();
  const thinkingLevels = new Map<string, ThinkingConfig | null>(
    rememberedThinkingLevels(options.rememberedMetadata?.models ?? []),
  );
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
  // One write at a time, each saving the state it finds, so a session's write cannot restore an
  // account that sign-out or revoked access has since cleared.
  const runtimeModesWrite = yield* Semaphore.make(1);
  let savedRuntimeModes: RememberedRuntimeModes = options.rememberedRuntimeModes ?? {
    modes: RUNTIME_MODES_WITHOUT_AUTO,
  };
  const rememberRuntimeModes = Effect.gen(function* () {
    const { draft, runtimeModesEmail: accountEmail } = yield* SubscriptionRef.get(metadata);
    const modes = draft.supportedRuntimeModes;
    if (
      !modes ||
      !options.rememberRuntimeModes ||
      (Equal.equals(savedRuntimeModes.modes, modes) &&
        savedRuntimeModes.accountEmail === accountEmail)
    ) {
      return;
    }
    const remembered = { modes, accountEmail };
    if (yield* options.rememberRuntimeModes(remembered)) savedRuntimeModes = remembered;
  }).pipe(
    runtimeModesWrite.withPermits(1),
    Effect.withSpan("AntigravityProvider.rememberRuntimeModes"),
  );
  const getSnapshot = SubscriptionRef.get(metadata).pipe(
    Effect.flatMap((state) => options.stampIdentity(state.draft)),
  );

  // The quota read can take 30 seconds, so it never blocks readiness or a session start.
  // One read at a time; sign-in, sign-out and revoked access interrupt it, so no stale read lands.
  const usageRead = yield* FiberHandle.make();
  const republish = yield* Deferred.make<Effect.Effect<ServerProvider>>();
  const managedProvider = yield* Deferred.make<ManagedServerProvider>();
  const scope = yield* Effect.scope;
  const saveRuntimeModes = rememberRuntimeModes.pipe(
    Effect.forkIn(scope, { startImmediately: true }),
  );
  const republishUsage = Deferred.await(republish).pipe(
    Effect.flatten,
    Effect.provideService(PublishingUsage, true),
  );
  const republishUsageInScope = republishUsage.pipe(
    Effect.ignoreCause({ log: true }),
    Effect.forkIn(scope),
  );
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
    if (!options.probeUsage) return;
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
      options.probeUsage.pipe(
        Effect.flatMap((result: AntigravityUsageResult) =>
          SubscriptionRef.modify(metadata, (state) => {
            const { cliEmail, ...probed } = result;
            const { draft } = state;
            const cliRead = "cliEmail" in result && draft.auth.status !== "unauthenticated";
            const next = recordAccountObservation(
              state,
              {
                ...draft,
                auth: cliRead ? { ...draft.auth, email: cliEmail } : draft.auth,
                usageLimits: cliRead
                  ? probed
                  : resolveUsageLimitsAfterProbe({ published: draft.usageLimits, probed }),
              },
              // An older health check or session must not relabel these windows.
              cliRead ? state.authRevision + 1 : state.authRevision,
            );
            return [next.accountChangeRevision !== state.accountChangeRevision, next] as const;
          }).pipe(
            Effect.tap((cleared) => (cleared ? saveRuntimeModes : Effect.void)),
            Effect.andThen(publishUsage),
            // A health check publishes the limits of a new account together with its address.
            Effect.andThen(republishUsageInScope),
            // The read can finish after access is withdrawn.
            Effect.when(usageAccess),
          ),
        ),
        // The access-change refresh clears and publishes denied state together.
        Effect.when(usageAccess),
      ),
      // Store the fiber before it runs, so a sign-out during the read can interrupt it.
      { onlyIfMissing: true, startImmediately: false },
    );
  });
  // The health check after a read can hang for 90 seconds, so publish the same account's limits now.
  const publishUsage = Effect.gen(function* () {
    const { auth, usageLimits } = (yield* SubscriptionRef.get(metadata)).draft;
    const managed = yield* Deferred.await(managedProvider);
    const published = yield* managed.getSnapshot;
    if (usageLimits?.windows.length && auth.email === published.auth.email) {
      const { checkedAt, windows } = usageLimits;
      yield* managed.applyUsageLimits({
        checkedAt,
        windows,
        complete: true,
        keepAuthLabel: true,
      });
    }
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
    const draft = yield* SubscriptionRef.modifySome(metadata, (state) => {
      if (state.draft.usageLimits?.needsUsageAccess) return [undefined, Option.none()] as const;
      // The address is read with usage access, so it goes with it.
      const { email, ...auth } = state.draft.auth;
      const { supportedRuntimeModes } = state.draft;
      const dropSavedModes = email !== undefined && email.toLowerCase() !== state.runtimeModesEmail;
      const authRevision = state.authRevision + 1;
      const draft = {
        ...state.draft,
        auth,
        supportedRuntimeModes: dropSavedModes ? RUNTIME_MODES_WITHOUT_AUTO : supportedRuntimeModes,
        usageLimits: denied,
      };
      return [
        draft,
        Option.some({
          ...state,
          authRevision,
          usageRevocationRevision: authRevision,
          runtimeModesEmail: undefined,
          lastObservedEmail: undefined,
          draft,
        }),
      ] as const;
    });
    if (draft) {
      yield* (yield* Deferred.await(managedProvider)).applyUsageLimits(denied, (snapshot) => ({
        ...snapshot,
        auth: { ...snapshot.auth, email: undefined },
        supportedRuntimeModes: draft.supportedRuntimeModes,
      }));
    }
    yield* rememberRuntimeModes;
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
    const accountChanged = isOtherAccount(before.draft, email);
    // A read already running belongs to the previous account; stop it before the address changes.
    if (accountChanged) yield* resetUsage;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const applyCheck = (state: AntigravityProviderState) => {
      if (state.authRevision !== before.authRevision) return state;
      const { message: _previousMessage, ...draft } = state.draft;
      const { email: _previousEmail, ...auth } = draft.auth;
      // Usage access can be revoked while this check runs; a denied instance shows no address.
      const publishedEmail =
        auth.status !== "unauthenticated" && !draft.usageLimits?.needsUsageAccess
          ? email
          : undefined;
      const previousVersion =
        initialized?.invalidatedVersion === draft.version ? null : draft.version;
      const authenticated = draft.auth.status === "authenticated";
      const message =
        errorMessage ??
        (authenticated
          ? undefined
          : draft.auth.status === "unauthenticated"
            ? signInMessage
            : authUncheckedMessage);
      return recordAccountObservation(state, {
        ...draft,
        auth: { ...auth, ...(publishedEmail ? { email: publishedEmail } : {}) },
        installed: !missingInstallation,
        // Lightweight custom-launcher probes lack versions; preserve the real handshake's version.
        version: version === "unknown" ? previousVersion : version || previousVersion,
        status: errorMessage ? "error" : authenticated ? "ready" : "warning",
        checkedAt: updatedAt,
        usageLimits:
          missingInstallation || (draft.usageLimits?.windows.length && isOtherAccount(draft, email))
            ? undefined
            : draft.usageLimits,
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
      });
    };
    // This state is published as it changes, so a failure the managed provider discards stays out.
    const deferFailure = errorMessage !== undefined && (yield* DeferringFailedCheck);
    const [next, changedModeOwner] = yield* SubscriptionRef.modifySome(metadata, (state) => {
      const checked = applyCheck(state);
      const stored = deferFailure && state.draft.status === "ready" ? state : checked;
      return [
        [checked, stored.accountChangeRevision !== state.accountChangeRevision] as const,
        stored === state ? Option.none() : Option.some(stored),
      ];
    });
    if (changedModeOwner) yield* saveRuntimeModes;
    // A republish normally ends the read. If the account switched during the health
    // check, the discarded windows belong to the old account and we need a new read.
    const discarded =
      accountChanged &&
      before.draft.usageLimits?.windows.length &&
      next.draft.auth.status !== "unauthenticated";
    if (initialized && (discarded || !(yield* PublishingUsage))) {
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
    enrichSnapshot: ({ getSnapshot: getPublished, publishSnapshot }) =>
      Stream.merge(
        SubscriptionRef.changes(metadata),
        Stream.mapEffect(options.snapshotInputChanges ?? Stream.empty, () =>
          SubscriptionRef.get(metadata),
        ),
      ).pipe(
        // Enrichment retains the published windows. Let the health check publish a new
        // identity and its windows together.
        Stream.runForEach(
          Effect.fnUntraced(function* ({ draft }) {
            const published = yield* getPublished;
            if (published.usageLimits?.windows.length && published.auth.email !== draft.auth.email)
              return;
            yield* publishSnapshot(yield* options.stampIdentity(draft));
          }),
        ),
      ),
  });
  yield* Deferred.succeed(republish, managed.refresh);
  yield* Deferred.succeed(managedProvider, managed);

  // Publish cleared limits before reading the new account so a failed read cannot retain them.
  const publishClearedAccount = Effect.interruptible(
    republishUsage.pipe(Effect.ignoreCause({ log: true })),
  ).pipe(
    Effect.ensuring(Effect.sync(() => void (pendingAccountClears -= 1))),
    Effect.andThen(SubscriptionRef.get(metadata)),
    Effect.flatMap((state) =>
      state.draft.auth.status === "unauthenticated" ? Effect.void : refreshUsage(),
    ),
    Effect.forkIn(scope),
  );

  const onSessionStarted = Effect.fn("AntigravityProvider.onSessionStarted")(function* (
    started: AcpSessionRuntime.AcpSessionRuntimeStartResult,
    cwd?: string,
    session?: { readonly resumed?: boolean },
    startup?: {
      readonly authRevision: number;
      readonly accountEmail: string | undefined;
      readonly observedEmail: string | undefined;
    },
  ) {
    if (!settings.enabled) return;
    const before = yield* SubscriptionRef.get(metadata);
    const authRevision = startup?.authRevision ?? before.authRevision;
    if (before.authResetRevision > authRevision) return;
    const fresh = session?.resumed !== true;
    const modelSlug = sessionModelSlug(started.sessionSetupResult);
    const supportsAudioInput =
      started.initializeResult.agentCapabilities?.promptCapabilities?.audio === true;
    const supportsTextGeneration = yield* options.supportsTextGeneration;
    const updatedAt = DateTime.formatIso(yield* DateTime.now);
    const sessionEmail = yield* readAccountEmail;
    const startedEmail = startup ? startup.accountEmail : before.lastObservedEmail;
    const readEmail = sessionEmail?.toLowerCase();
    const observedEmail = startup?.observedEmail?.toLowerCase();
    const firstEmail = observedEmail ?? startup?.accountEmail;
    const finalEmail = readEmail ?? startup?.accountEmail;
    const switchedDuringStart =
      firstEmail !== undefined && finalEmail !== undefined && firstEmail !== finalEmail;
    const offeredRuntimeModes =
      !switchedDuringStart &&
      antigravitySessionMode("auto", parseSessionModeState(started.sessionSetupResult)) === "auto"
        ? RUNTIME_MODES_WITH_AUTO
        : undefined;
    const sessionIdentity = (state: AntigravityProviderState) => {
      const { draft } = state;
      const publishedEmail = draft.auth.email?.toLowerCase();
      const freshRead = state.authRevision === before.authRevision;
      const sameStartupRevision = state.authRevision === authRevision;
      const accountChangedSinceStart = state.accountChangeRevision > authRevision;
      // A fresh handshake can confirm the account that health or quota just identified.
      const confirmedStartup =
        (sameStartupRevision || accountChangedSinceStart) &&
        fresh &&
        freshRead &&
        publishedEmail !== undefined &&
        observedEmail === publishedEmail &&
        readEmail === publishedEmail;
      const startupEmail = startedEmail ?? (sameStartupRevision ? readEmail : undefined);
      const staleAccount =
        accountChangedSinceStart ||
        (publishedEmail !== undefined &&
          (startupEmail !== publishedEmail ||
            (!freshRead && readEmail !== undefined && readEmail !== publishedEmail)));
      const staleModes =
        state.usageRevocationRevision > authRevision || (staleAccount && !confirmedStartup);
      // Access can be revoked while this session reads the address.
      const email = draft.usageLimits?.needsUsageAccess
        ? undefined
        : staleModes || !freshRead
          ? draft.auth.email
          : sessionEmail;
      return { email, publishedEmail, staleModes };
    };
    const current = yield* SubscriptionRef.get(metadata);
    if (current.authResetRevision > authRevision) return;
    const accountChanged = isOtherAccount(current.draft, sessionIdentity(current).email);
    if (accountChanged) yield* resetUsage;
    const storeSession = SubscriptionRef.modifySome(metadata, (state) => {
      if (state.authResetRevision > authRevision) return [false, Option.none()] as const;
      // A new chat can start at another level than the one the catalog probe recorded for the model.
      const authoritative =
        fresh &&
        (session === undefined ||
          modelSlug === undefined ||
          thinkingLevels.get(modelSlug)?.currentValue === undefined);
      if (fresh && modelSlug) defaultModelSlug = modelSlug;
      observeThinkingLevels(started.sessionSetupResult.configOptions, authoritative);
      const { message: _previousMessage, ...draft } = state.draft;
      const { email, publishedEmail, staleModes } = sessionIdentity(state);
      const modeEmail = email?.toLowerCase();
      const knownEmail =
        modeEmail ??
        (!draft.usageLimits?.needsUsageAccess &&
        state.authRevision === authRevision &&
        state.lastObservedEmail === startedEmail
          ? observedEmail
          : undefined) ??
        publishedEmail;
      const canRetainModes = knownEmail === undefined || knownEmail === state.runtimeModesEmail;
      // An incomplete session can omit Auto while agy cannot load the account.
      const supportedRuntimeModes =
        (staleModes ? undefined : offeredRuntimeModes) ??
        (canRetainModes ? draft.supportedRuntimeModes : RUNTIME_MODES_WITHOUT_AUTO);
      const workspaces = draft.workspaceSnapshots ?? [];
      const workspace = cwd ? workspaces.find((entry) => entry.cwd === cwd) : undefined;
      const skills = cwd ? discoveredSkills.get(cwd) : undefined;
      const commands =
        (cwd ? (workspace?.slashCommands ?? workspaceCommands.get(cwd)) : undefined) ??
        draft.slashCommands;
      const nextAuthRevision = state.authRevision + 1;
      const next = {
        ...state,
        runtimeModesEmail: supportedRuntimeModes?.includes("auto")
          ? (modeEmail ?? (canRetainModes ? state.runtimeModesEmail : undefined))
          : undefined,
        lastObservedEmail: knownEmail ?? state.lastObservedEmail,
        accountChangeRevision: observedAccountChanged(state, knownEmail)
          ? nextAuthRevision
          : state.accountChangeRevision,
        authRevision: nextAuthRevision,
        supportsAudioInput,
        draft: {
          ...draft,
          installed: true,
          status: "ready",
          version: started.initializeResult.agentInfo?.version || draft.version,
          auth: {
            status: "authenticated",
            type: options.auth?.type ?? "oauth-personal",
            label: options.auth?.label ?? "Google account",
            ...(email ? { email } : {}),
          },
          checkedAt: updatedAt,
          models: buildAntigravityModelsFromSession(started.sessionSetupResult, thinkingLevels, {
            defaultModel: defaultModelSlug,
            authoritative,
            supportsAudioInput,
          }),
          supportedRuntimeModes,
          supportsTextGeneration,
          ...(isOtherAccount(draft, email) ? { usageLimits: undefined } : {}),
          ...(cwd
            ? {
                workspaceSnapshots: [
                  ...workspaces.filter((entry) => entry.cwd !== cwd),
                  {
                    cwd,
                    checkedAt: updatedAt,
                    slashCommands: commands,
                    skills: skills ? offeredSkills(skills, commands) : (workspace?.skills ?? []),
                    ...(skills ? {} : { slashCommandsPending: true }),
                  },
                ].slice(-MAX_WORKSPACE_SNAPSHOTS),
              }
            : {}),
        },
      } satisfies AntigravityProviderState;
      if (accountChanged) pendingAccountClears += 1;
      return [true, Option.some(next)] as const;
    });
    const stored = yield* accountChanged
      ? storeSession.pipe(
          Effect.tap((stored) => (stored ? publishClearedAccount : Effect.void)),
          Effect.uninterruptible,
        )
      : storeSession;
    if (!stored) return;
    // Only a restart reads the file, so the session does not wait for it.
    yield* saveRuntimeModes;
    if (!accountChanged && (!before.draft.usageLimits || before.draft.usageLimits.unavailable)) {
      yield* refreshUsage();
    }
  });

  const observeSessionStart = Effect.fn("AntigravityProvider.observeSessionStart")(function* <E, R>(
    start: Effect.Effect<AcpSessionRuntime.AcpSessionRuntimeStartResult, E, R>,
    cwd?: string,
    resumeSessionId?: string,
  ) {
    const startup = yield* SubscriptionRef.get(metadata).pipe(
      Effect.map(({ authRevision, lastObservedEmail }) => ({
        authRevision,
        accountEmail: lastObservedEmail,
      })),
    );
    const observedEmail = yield* readAccountEmail;
    const started = yield* start;
    yield* onSessionStarted(
      started,
      cwd,
      cwd === undefined ? undefined : { resumed: started.sessionId === resumeSessionId },
      { ...startup, observedEmail },
    );
    return started;
  });

  const onConfigOptionsUpdated = Effect.fn("AntigravityProvider.onConfigOptionsUpdated")(function* (
    configOptions: ReadonlyArray<EffectAcpSchema.SessionConfigOption>,
    update?: { readonly fromCatalogProbe?: boolean },
  ) {
    // Only catalog probes report a model's default level; live sessions carry per-thread overrides.
    const authoritative = update?.fromCatalogProbe === true;
    observeThinkingLevels(configOptions, authoritative);
    yield* SubscriptionRef.updateSome(metadata, (state) => {
      if (state.draft.auth.status !== "authenticated") return Option.none();
      const models = buildAntigravityModelsFromSession({ configOptions }, thinkingLevels, {
        defaultModel: defaultModelSlug,
        authoritative,
        supportsAudioInput: state.supportsAudioInput,
      });
      if (Equal.equals(state.draft.models, models)) return Option.none();
      return Option.some({ ...state, draft: { ...state.draft, models } });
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
                    skills: skills
                      ? offeredSkills(skills, slashCommands)
                      : (state.draft.workspaceSnapshots?.find((entry) => entry.cwd === cwd)
                          ?.skills ?? []),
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
    yield* SubscriptionRef.update(metadata, (state): AntigravityProviderState => ({
      ...state,
      authRevision: state.authRevision + 1,
      authResetRevision: state.authRevision + 1,
      supportsAudioInput: false,
      runtimeModesEmail: undefined,
      lastObservedEmail: undefined,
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
    }));
    discoveredSkills.clear();
    workspaceCommands.clear();
    thinkingLevels.clear();
    defaultModelSlug = undefined;
    // Enrichment keeps published limits, so only a health check removes the old account's.
    yield* republishUsageInScope;
    yield* rememberRuntimeModes;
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
    const slashCommands = workspace?.slashCommands ?? workspaceCommands.get(cwd);
    const resolvedSkills = offeredSkills(
      skills ?? workspace?.skills ?? discoveredSkills.get(cwd) ?? [],
      slashCommands ?? snapshot.slashCommands,
    );
    return slashCommands
      ? { ...snapshot, slashCommands, skills: resolvedSkills }
      : { ...snapshot, skills: resolvedSkills };
  });

  return {
    snapshot: {
      ...managed,
      // The registry applies snapshots by arrival. A reading returned before the stream publishes
      // it would be replaced by the older one on the next session update.
      getSnapshot: Effect.zipWith(getSnapshot, managed.getSnapshot, (current, published) =>
        current.usageLimits?.windows.length &&
        published.usageLimits?.windows.length &&
        current.auth.email === published.auth.email
          ? { ...current, usageLimits: published.usageLimits }
          : current,
      ),
      // A revoked grant clears limits without a health check, which can hang. Each read launches
      // agy, so only a user's refresh skips the interval, and it joins a read already running.
      refreshUsage: Effect.fn("AntigravityProvider.requestUsage")(function* ({
        fresh = false,
      }: { readonly fresh?: boolean } = {}) {
        if (!settings.enabled || !options.probeUsage || usesCredentials) return;
        if (!(yield* usageAccess)) return yield* denyUsage;
        if (!fresh) return yield* managed.refreshUsage?.() ?? Effect.void;
        // The managed refresh skips unsupported or missing limits, including after CLI logout.
        const { draft } = yield* SubscriptionRef.get(metadata);
        if (draft.installed && draft.auth.status !== "unauthenticated") yield* refreshUsage();
      }),
    } satisfies ManagedServerProvider,
    observeSessionStart,
    onSessionStarted,
    onConfigOptionsUpdated,
    onAvailableCommands,
    // The new sign-in may be another account. Clear and republish its limits so a failed read
    // cannot fall back to them; the session start then reads the new account's limits.
    onSignedIn: resetUsage.pipe(
      Effect.andThen(
        SubscriptionRef.update(metadata, (state) => {
          const { usageLimits: _previousAccount, ...draft } = state.draft;
          return {
            ...state,
            runtimeModesEmail: undefined,
            lastObservedEmail: undefined,
            authRevision: state.authRevision + 1,
            authResetRevision: state.authRevision + 1,
            draft: { ...draft, supportedRuntimeModes: RUNTIME_MODES_WITHOUT_AUTO },
          };
        }),
      ),
      Effect.andThen(
        Effect.all([republishUsage, rememberRuntimeModes], { concurrency: 2, discard: true }),
      ),
    ),
    onSignedOut: clearAccountMetadata(),
    onAuthRequired: clearAccountMetadata(),
    snapshotForCwd,
  };
});
