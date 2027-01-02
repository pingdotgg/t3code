import { errorDisplayMessage, thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { useSyncExternalStore, use } from "react";
import { useSyncExternalStoreWithSelector } from "use-sync-external-store/with-selector";
import { RegistryContext, useAtomValue } from "@effect/atom-react";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type {
  ProviderInstanceMutation,
  ProviderInstanceId,
} from "@t3tools/contracts/providerInstance";
import {
  DEFAULT_SERVER_SETTINGS,
  requiredScopesForServerSettingsPatch,
  ServerSettings,
  DEFAULT_CLIENT_SETTINGS,
  type ServerSettingsPatch,
  type ClientSettingsPatch,
  type ClientSettings,
  type EnvironmentIdentificationMode,
  type UnifiedSettings,
} from "@t3tools/contracts/settings";
import { safeErrorLogAttributes } from "@t3tools/client-runtime/errors";
import {
  createModelFavoriteWrites,
  mirrorModelFavorites,
  shownModelFavorites,
} from "@t3tools/client-runtime/provider-models";
import {
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { ensureLocalApi } from "~/localApi";
import type { MessageResolver } from "~/i18n/messages";
import { subscribeBrowserClientSettingsWrites } from "~/clientPersistenceStorage";
import {
  getThemeDefinition,
  getThemePreviewSidebarArtwork,
  resolveThemeHalf,
  subscribeToThemePreview,
  themeAllowsSidebarArtwork,
} from "~/themePalette";
import {
  modelPreferencesMigrationPatch,
  resolveModelPreferences,
} from "@t3tools/shared/serverSettings";
import * as Equal from "effect/Equal";
import * as Struct from "effect/Struct";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { toastManager } from "~/components/ui/toast";
import { isHostedStaticApp } from "~/hostedPairing";
import { environmentCatalog } from "~/connection/catalog";
import { primaryServerSettingsAtom, serverEnvironment } from "~/state/server";
import { useEnvironments, usePrimaryEnvironment } from "~/state/environments";
import { useAtomCommand } from "~/state/use-atom-command";
import { useTheme } from "./useTheme";
import { type M, mSource, useMessages, msg } from "gt-react";
import { readEnvironmentScope, useEnvironmentScope } from "~/state/session";
import { appAtomRegistry } from "~/rpc/atomRegistry";
import {
  applyPendingScopedWrites,
  pendingScopedWritesAtom,
} from "@t3tools/client-runtime/state/scoped-settings-writer";
import { saveEnvironmentSettings } from "~/state/settingsWriter";

const CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE = "[CLIENT_SETTINGS]";

type UnifiedSettingsPatch = ServerSettingsPatch & ClientSettingsPatch;

const clientSettingsListeners = new Set<() => void>();
const clientSettingsHydrationListeners = new Set<() => void>();
type ClientSettingsHydrationStatus = "pending" | "ready" | "failed" | "retrying";
let clientSettingsSnapshot = DEFAULT_CLIENT_SETTINGS;
let clientSettingsHydrationStatus: ClientSettingsHydrationStatus = "pending";
let clientSettingsHydrationPromise: Promise<void> | null = null;
let clientSettingsHydrationGeneration = 0;
let clientSettingsPersistenceQueue: Promise<void> = Promise.resolve();
const queuedClientSettingsPatches: Array<{
  patch: ClientSettingsPatch;
  persist: typeof defaultClientSettingsPersistence;
  saved: Promise<void>;
}> = [];
let deferredClientSettingsPatchCount = 0;
let unsubscribeOtherTabClientSettings: (() => void) | null = null;

function emitClientSettingsChange() {
  for (const listener of clientSettingsListeners) {
    listener();
  }
}

function emitClientSettingsHydrationChange() {
  for (const listener of clientSettingsHydrationListeners) {
    listener();
  }
}

function getClientSettingsSnapshot(): ClientSettings {
  return clientSettingsSnapshot;
}

function replaceClientSettingsSnapshot(settings: ClientSettings): void {
  clientSettingsSnapshot = settings;
  emitClientSettingsChange();
}

function setClientSettingsHydrationStatus(nextStatus: ClientSettingsHydrationStatus): void {
  if (clientSettingsHydrationStatus === nextStatus) {
    return;
  }
  clientSettingsHydrationStatus = nextStatus;
  emitClientSettingsHydrationChange();
}

export function subscribeClientSettings(listener: () => void): () => void {
  clientSettingsListeners.add(listener);
  void hydrateClientSettings().catch(() => undefined);
  return () => {
    clientSettingsListeners.delete(listener);
  };
}

export function getClientSettingsHydratedSnapshot(): boolean {
  return clientSettingsHydrationStatus === "ready";
}

function getClientSettingsHydrationStatusSnapshot(): ClientSettingsHydrationStatus {
  return clientSettingsHydrationStatus;
}

export function subscribeClientSettingsHydration(listener: () => void): () => void {
  clientSettingsHydrationListeners.add(listener);
  void hydrateClientSettings().catch(() => undefined);
  return () => {
    clientSettingsHydrationListeners.delete(listener);
  };
}

async function hydrateClientSettings(): Promise<void> {
  if (clientSettingsHydrationStatus === "ready") {
    return;
  }
  if (clientSettingsHydrationPromise) {
    return clientSettingsHydrationPromise;
  }

  const hydrationGeneration = clientSettingsHydrationGeneration;
  setClientSettingsHydrationStatus(
    clientSettingsHydrationStatus === "failed" || clientSettingsHydrationStatus === "retrying"
      ? "retrying"
      : "pending",
  );
  const nextHydration = (async () => {
    try {
      const persistedSettings = await ensureLocalApi().persistence.getClientSettings();
      if (hydrationGeneration !== clientSettingsHydrationGeneration) {
        return;
      }
      if (persistedSettings) {
        replaceClientSettingsSnapshot({ ...DEFAULT_CLIENT_SETTINGS, ...persistedSettings });
      }
      unsubscribeOtherTabClientSettings ??= subscribeBrowserClientSettingsWrites(
        refreshClientSettingsFromOtherTab,
      );
      setClientSettingsHydrationStatus("ready");
    } catch (error) {
      if (hydrationGeneration === clientSettingsHydrationGeneration) {
        setClientSettingsHydrationStatus("failed");
      }
      console.error(`${CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE} hydrate failed`, {
        operation: "hydrate",
        ...safeErrorLogAttributes(error),
      });
      throw error;
    }
  })();

  const hydrationPromise = nextHydration.finally(() => {
    if (clientSettingsHydrationPromise === hydrationPromise) {
      clientSettingsHydrationPromise = null;
    }
  });
  clientSettingsHydrationPromise = hydrationPromise;

  return clientSettingsHydrationPromise;
}

// A refresh or update may finish after the user has already edited the same settings.
function publishPersistedClientSettings(settings: ClientSettings): void {
  const next = queuedClientSettingsPatches.length === 0 ? settings : { ...settings };
  for (const { patch } of queuedClientSettingsPatches) Object.assign(next, patch);
  replaceClientSettingsSnapshot(next);
}

function refreshClientSettingsFromOtherTab(): void {
  void enqueueClientSettingsPersistence(async () => {
    const persistedSettings = await ensureLocalApi().persistence.getClientSettings();
    if (persistedSettings) {
      publishPersistedClientSettings({ ...DEFAULT_CLIENT_SETTINGS, ...persistedSettings });
    }
  }).catch((error) => {
    console.error(`${CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE} refresh failed`, {
      operation: "refresh",
      ...safeErrorLogAttributes(error),
    });
  });
}

const defaultClientSettingsPersistence = (settings: ClientSettings): Promise<void> =>
  ensureLocalApi().persistence.setClientSettings(settings);

function enqueueClientSettingsPersistence<A>(work: () => Promise<A>): Promise<A> {
  const result = clientSettingsPersistenceQueue.then(work);
  clientSettingsPersistenceQueue = result.then(
    () => undefined,
    () => undefined,
  );
  return result;
}

export function persistClientSettingsPatch(
  patch: ClientSettingsPatch,
  persist: (settings: ClientSettings) => Promise<void> = defaultClientSettingsPersistence,
): Promise<void> {
  // Patches queued before hydration must publish before newer optimistic patches.
  const deferPatch =
    clientSettingsHydrationStatus !== "ready" || deferredClientSettingsPatchCount > 0;
  const last = queuedClientSettingsPatches.at(-1);
  if (deferPatch) {
    deferredClientSettingsPatchCount += 1;
  } else if (last?.saved === clientSettingsPersistenceQueue && last.persist === persist) {
    // Combine only adjacent patches whose save hasn't started. Show every input immediately.
    last.patch = { ...last.patch, ...patch };
    replaceClientSettingsSnapshot({ ...getClientSettingsSnapshot(), ...patch });
    return last.saved;
  }
  const saved = enqueueClientSettingsPersistence(async () => {
    if (deferPatch) {
      try {
        if (clientSettingsHydrationStatus !== "ready") {
          await hydrateClientSettings();
        }
      } finally {
        deferredClientSettingsPatchCount -= 1;
      }
      replaceClientSettingsSnapshot({ ...getClientSettingsSnapshot(), ...patch });
    } else {
      queuedClientSettingsPatches.shift();
    }
    await persist(getClientSettingsSnapshot());
  }).catch((error) => {
    console.error(`${CLIENT_SETTINGS_PERSISTENCE_ERROR_SCOPE} persist failed`, {
      operation: "persist",
      ...safeErrorLogAttributes(error),
    });
  });
  if (!deferPatch) {
    queuedClientSettingsPatches.push({ patch, persist, saved: clientSettingsPersistenceQueue });
    replaceClientSettingsSnapshot({ ...getClientSettingsSnapshot(), ...patch });
  }
  return saved;
}

/** Reapply to newer snapshots after pending writes to avoid losing concurrent changes. */
export async function persistClientSettingsUpdate(
  update: (current: ClientSettings) => ClientSettings,
  persist: (settings: ClientSettings) => Promise<void> = defaultClientSettingsPersistence,
): Promise<ClientSettings> {
  return enqueueClientSettingsPersistence(async () => {
    if (clientSettingsHydrationStatus !== "ready") {
      await hydrateClientSettings();
    }
    for (;;) {
      const current = getClientSettingsSnapshot();
      const next = update(current);
      await persist(next);
      if (getClientSettingsSnapshot() === current) {
        publishPersistedClientSettings(next);
        return next;
      }
    }
  });
}

const SERVER_SETTINGS_KEYS = new Set<string>(Struct.keys(ServerSettings.fields));

function splitPatch(patch: UnifiedSettingsPatch): {
  serverPatch: ServerSettingsPatch;
  clientPatch: ClientSettingsPatch;
} {
  const serverPatch: Record<string, unknown> = {};
  const clientPatch: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(patch)) {
    if (SERVER_SETTINGS_KEYS.has(key)) {
      serverPatch[key] = value;
    } else {
      clientPatch[key] = value;
    }
  }
  return {
    serverPatch: serverPatch as ServerSettingsPatch,
    clientPatch: clientPatch as ClientSettingsPatch,
  };
}

export function getClientSettings(): ClientSettings {
  return getClientSettingsSnapshot();
}

export function isClientSettingsHydrated(): boolean {
  return getClientSettingsHydratedSnapshot();
}

/** Failed reads reject and remain retryable so defaults cannot overwrite saved preferences. */
export function ensureClientSettingsHydrated(): Promise<void> {
  return hydrateClientSettings();
}

export function useClientSettingsHydrated(): boolean {
  return useSyncExternalStore(
    subscribeClientSettingsHydration,
    getClientSettingsHydratedSnapshot,
    () => false,
  );
}

export function useClientSettingsHydrationStatus(): ClientSettingsHydrationStatus {
  return useSyncExternalStore(
    subscribeClientSettingsHydration,
    getClientSettingsHydrationStatusSnapshot,
    () => "pending",
  );
}

const getDefaultClientSettings = () => DEFAULT_CLIENT_SETTINGS;
const selectWholeClientSettings = (settings: ClientSettings) => settings;

/** Structurally equal selections retain their reference and skip rendering. */
export function useClientSettings<T = ClientSettings>(
  selector?: (settings: ClientSettings) => T,
): T {
  return useSyncExternalStoreWithSelector(
    subscribeClientSettings,
    getClientSettingsSnapshot,
    getDefaultClientSettings,
    selector ?? (selectWholeClientSettings as (settings: ClientSettings) => T),
    Equal.equals,
  );
}

export function mergeEnvironmentSettings(
  serverSettings: ServerSettings,
  clientSettings: ClientSettings,
): UnifiedSettings {
  // Older untyped adapters can return retired client keys; server values must win.
  return {
    ...clientSettings,
    ...serverSettings,
    ...resolveModelPreferences(serverSettings, clientSettings),
  };
}

const selectLegacyModelPreferences = (settings: ClientSettings) => ({
  favorites: settings.favorites,
  providerModelPreferences: settings.providerModelPreferences,
});

// Servers that predate `migrateModelPreferences` drop it and keep reporting null favorites.
const attemptedMigrationGenerations = new Map<EnvironmentId, number>();

const modelPreferencesMigrationTargetsAtom = Atom.make((get) =>
  [...get(environmentCatalog.catalogValueAtom).entries.keys()].flatMap((environmentId) => {
    const generation = Option.match(
      AsyncResult.value(get(environmentCatalog.stateAtom(environmentId))),
      {
        onNone: () => null,
        onSome: (connection) => (connection.phase === "connected" ? connection.generation : null),
      },
    );
    const settings = get(serverEnvironment.settingsValueAtom(environmentId));
    return generation === null || settings === null
      ? []
      : [{ environmentId, generation, settings }];
  }),
).pipe(Atom.withLabel("web-model-preferences-migration-targets"));

function migrateModelPreferences(): void {
  if (clientSettingsHydrationStatus !== "ready") return;
  for (const { environmentId, generation, settings } of appAtomRegistry.get(
    modelPreferencesMigrationTargetsAtom,
  )) {
    if (attemptedMigrationGenerations.get(environmentId) === generation) continue;
    const patch = modelPreferencesMigrationPatch(settings, clientSettingsSnapshot);
    if (!patch) continue;
    attemptedMigrationGenerations.set(environmentId, generation);
    void saveEnvironmentSettings(environmentId, patch, mSource);
  }
}

/** Moves this client's legacy model preferences onto each server, once per connection. */
export function startModelPreferencesMigration(): () => void {
  const unsubscribes = [
    appAtomRegistry.subscribe(modelPreferencesMigrationTargetsAtom, migrateModelPreferences),
    subscribeClientSettings(migrateModelPreferences),
    subscribeClientSettingsHydration(migrateModelPreferences),
  ];
  migrateModelPreferences();
  return () => {
    for (const unsubscribe of unsubscribes) unsubscribe();
  };
}

export function useMergedSettings<T = UnifiedSettings>(
  serverSettings: ServerSettings,
  selector?: (settings: UnifiedSettings) => T,
): T {
  return useClientSettings((clientSettings) => {
    const merged = mergeEnvironmentSettings(serverSettings, clientSettings);
    return selector ? selector(merged) : (merged as T);
  });
}

function resolveEnvironmentIdentificationMode(input: {
  mode: EnvironmentIdentificationMode;
  settingsHydrated: boolean;
  paletteThemeActive?: boolean;
  paletteThemeAllowsArtwork?: boolean;
}): EnvironmentIdentificationMode {
  if (!input.settingsHydrated) return "none";
  const isArtwork = input.mode !== "pill" && input.mode !== "none";
  return input.paletteThemeActive && !input.paletteThemeAllowsArtwork && isArtwork
    ? "pill"
    : input.mode;
}

export function useEnvironmentIdentificationMode(): EnvironmentIdentificationMode {
  const settingsHydrated = useClientSettingsHydrated();
  const mode = useClientSettings((settings) => settings.environmentIdentificationMode);
  const { resolvedTheme, theme, themeHalves } = useTheme();
  const previewSidebarArtwork = useSyncExternalStore(
    subscribeToThemePreview,
    getThemePreviewSidebarArtwork,
    () => null,
  );
  const activeTheme = resolveThemeHalf(theme, themeHalves, resolvedTheme);
  const activeThemeDefinition = getThemeDefinition(activeTheme);
  return resolveEnvironmentIdentificationMode({
    mode,
    settingsHydrated,
    paletteThemeActive: previewSidebarArtwork !== null || activeThemeDefinition !== null,
    paletteThemeAllowsArtwork: previewSidebarArtwork ?? themeAllowsSidebarArtwork(activeTheme),
  });
}

export async function prepareModelPreferencesPatch(
  settings: ServerSettings,
  patch: ServerSettingsPatch,
): Promise<ServerSettingsPatch> {
  if (settings.favorites === null || settings.providerModelPreferences === null) {
    await ensureClientSettingsHydrated();
  }
  return { ...modelPreferencesMigrationPatch(settings, getClientSettings()), ...patch };
}

async function mirrorWebModelFavorites(
  registry: AtomRegistry.AtomRegistry,
  sourceEnvironmentId: EnvironmentId,
  changes: ServerSettingsPatch["setModelFavorites"],
  m: MessageResolver,
): Promise<void> {
  if (!changes || changes.length === 0) return;
  const catalog = registry.get(environmentCatalog.catalogValueAtom);
  if (catalog.entries.size <= 1) return;
  // An environment with no list yet also takes the favorites this client kept.
  const hydrated = await ensureClientSettingsHydrated().then(
    () => true,
    () => false,
  );
  mirrorModelFavorites({
    sourceEnvironmentId,
    changes,
    environmentIds: [...catalog.entries.keys()],
    isConnected: (environmentId) =>
      Option.match(AsyncResult.value(registry.get(environmentCatalog.stateAtom(environmentId))), {
        onNone: () => false,
        onSome: (connection) => connection.phase === "connected",
      }),
    readConfig: (environmentId) => registry.get(serverEnvironment.configValueAtom(environmentId)),
    canWriteSettings: (environmentId) =>
      registry.get(serverEnvironment.updateSettings.permissionAtom(environmentId)),
    legacyFavorites: hydrated ? getClientSettings().favorites : null,
    send: (environmentId, patch) => {
      void saveEnvironmentSettings(environmentId, patch, m);
    },
  });
}

export function useUpdateEnvironmentModelPreferences(environmentId: EnvironmentId | null) {
  const m = useMessages();
  const registry = use(RegistryContext);
  const settings = useAtomValue(
    environmentId ? serverEnvironment.settingsValueAtom(environmentId) : noEnvironmentSettingsAtom,
  );
  return async (patch: ServerSettingsPatch, options?: { readonly mirrorFavorites?: boolean }) => {
    if (!environmentId || !settings) return;
    let prepared: ServerSettingsPatch;
    try {
      prepared = await prepareModelPreferencesPatch(settings, patch);
    } catch {
      toastManager.add({
        type: "error",
        title: m(msg("Model preferences not saved")),
        description: m(msg("Could not load saved model preferences. Try again.")),
      });
      return;
    }
    const result = await saveEnvironmentSettings(environmentId, prepared, m);
    if (
      AsyncResult.isSuccess(result) &&
      options?.mirrorFavorites !== false &&
      patch.setModelFavorites?.length
    ) {
      void mirrorWebModelFavorites(registry, environmentId, patch.setModelFavorites, m);
    }
    if (AsyncResult.isFailure(result) && !isAtomCommandInterrupted(result)) {
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: m(msg("Model preferences not saved")),
        description:
          error instanceof Error ? (errorDisplayMessage(error, m) ?? error.message) : undefined,
      });
    }
    return result;
  };
}

const noEnvironmentSettingsAtom = Atom.make<ServerSettings | null>(null);

const favoriteWrites = createModelFavoriteWrites();
const subscribeToNothing = () => () => {};

/**
 * A picker's favorites and the star toggle. A toggle sends the desired state, so two clients
 * adding a favorite do not cancel each other, and shows before the environment reports it.
 * A picker mounted ahead of its opening (`preparing`) does not follow other pickers' stars.
 */
export function useEnvironmentModelFavorites(
  environmentId: EnvironmentId | null,
  preparing = false,
) {
  const m = useMessages();
  const registry = use(RegistryContext);
  const settingsAtom = environmentId
    ? serverEnvironment.settingsValueAtom(environmentId)
    : noEnvironmentSettingsAtom;
  const settings = useAtomValue(settingsAtom);
  const legacy = useClientSettings(selectLegacyModelPreferences);
  const shown = useSyncExternalStore(
    preparing ? subscribeToNothing : favoriteWrites.subscribe,
    favoriteWrites.read,
    favoriteWrites.read,
  );
  const toggle = async (provider: ProviderInstanceId, model: string) => {
    if (!environmentId) return;
    const settings = registry.get(settingsAtom);
    if (!settings) return;
    if (settings.favorites === null) {
      try {
        await ensureClientSettingsHydrated();
      } catch {
        toastManager.add({
          type: "error",
          title: m(msg("Favorites not saved")),
          description: m(msg("Could not load saved model preferences. Try again.")),
        });
        return;
      }
    }
    const currentSettings = registry.get(settingsAtom) ?? settings;
    const favorite = !shownModelFavorites(
      favoriteWrites.read(),
      environmentId,
      currentSettings,
      getClientSettings(),
    ).some((entry) => entry.provider === provider && entry.model === model);
    const change = [{ provider, model, favorite }];
    const failed = await favoriteWrites.save({
      environmentId,
      registry,
      settings: settingsAtom,
      sessions: environmentCatalog.sessionGenerationAtom(environmentId),
      patch: {
        // Shown too: the first write claims the list with the favorites this client kept.
        ...modelPreferencesMigrationPatch(currentSettings, getClientSettings()),
        setModelFavorites: change,
      },
      send: (patch) => saveEnvironmentSettings(environmentId, patch, m),
      onSaved: () => void mirrorWebModelFavorites(registry, environmentId, change, m),
    });
    if (failed && !isAtomCommandInterrupted(failed)) {
      const error = squashAtomCommandFailure(failed);
      toastManager.add({
        type: "error",
        title: m(msg("Model preferences not saved")),
        description:
          error instanceof Error ? (errorDisplayMessage(error, m) ?? error.message) : undefined,
      });
    }
  };
  return {
    favorites: shownModelFavorites(
      shown,
      environmentId,
      settings ?? DEFAULT_SERVER_SETTINGS,
      legacy,
    ),
    toggle,
  };
}

export function readEnvironmentSettings(environmentId: EnvironmentId): UnifiedSettings {
  const serverSettings =
    appAtomRegistry.get(serverEnvironment.settingsValueAtom(environmentId)) ??
    DEFAULT_SERVER_SETTINGS;
  return mergeEnvironmentSettings(serverSettings, getClientSettings());
}

export function useEnvironmentSettings<T = UnifiedSettings>(
  environmentId: EnvironmentId,
  selector?: (settings: UnifiedSettings) => T,
): T {
  const serverSettings = useAtomValue(serverEnvironment.settingsValueAtom(environmentId));
  return useMergedSettings(serverSettings ?? DEFAULT_SERVER_SETTINGS, selector);
}

/** One environment's server settings with the saves still on their way, for what a control shows. */
export function useShownServerSettings(environmentId: EnvironmentId): ServerSettings {
  const settings =
    useAtomValue(serverEnvironment.settingsValueAtom(environmentId)) ?? DEFAULT_SERVER_SETTINGS;
  const [shown] = applyPendingScopedWrites(
    [
      {
        environmentId,
        label: environmentId,
        connection: { phase: "connected" as const },
        serverConfig: { settings },
      },
    ],
    useAtomValue(pendingScopedWritesAtom),
  );
  return shown?.serverConfig.settings ?? settings;
}

export function usePersistEnvironmentProviderInstanceMutation(environmentId: EnvironmentId) {
  const mutateProviderInstance = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
  });
  return (providerInstanceMutation: ProviderInstanceMutation, patch: ServerSettingsPatch = {}) =>
    mutateProviderInstance({
      environmentId,
      input: { patch, providerInstanceMutation },
    });
}

export function usePrimarySettings<T = UnifiedSettings>(
  selector?: (settings: UnifiedSettings) => T,
): T {
  const settings = useAtomValue(primaryServerSettingsAtom);
  return useMergedSettings(settings, selector);
}

export const PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE = msg(
  "This setting is saved on a server, and the hosted app is not anchored to one. Change it from the desktop app or from the server's own address.",
);

/** Hosted clients have no primary: usePrimarySettings reads defaults and cannot write. */
export function usePrimarySettingsAvailable(): boolean {
  const primaryEnvironment = usePrimaryEnvironment();
  return primaryEnvironment !== null || !isHostedStaticApp();
}

function deniedSettingsDescription(environmentLabel: string | null | undefined, m: M): string {
  return environmentLabel == null
    ? m(msg("This connection lacks permission to change settings on the selected environment."))
    : m(
        msg`This connection lacks permission to change settings on ${{ environments: environmentLabel }}.`,
      );
}

function useUpdateSettingsTarget(environmentId: EnvironmentId | null) {
  const m = useMessages();
  useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  const { environments } = useEnvironments();
  const persistServerSettings = async (
    target: EnvironmentId,
    patch: ServerSettingsPatch,
    onFailed?: () => void,
  ) => {
    const result = await saveEnvironmentSettings(target, patch, m);
    if (result._tag === "Failure") onFailed?.();
    if (result._tag === "Failure" && !isAtomCommandInterrupted(result)) {
      const label =
        environments.find((environment) => environment.environmentId === target)?.label ?? target;
      const error = squashAtomCommandFailure(result);
      toastManager.add({
        type: "error",
        title: m(msg("Setting not saved")),
        description: m(
          msg`Could not save on ${{ label }}: ${{
            error:
              (error instanceof Error ? thrownErrorMessage(error, m) : null) ??
              m(msg("The save failed. Try reconnecting and saving again.")),
          }}`,
        ),
      });
    }
    return result;
  };
  const updateSettings = (
    patch: UnifiedSettingsPatch,
    options?: { readonly onFailed?: () => void; readonly onSaved?: () => void },
  ) => {
    const { serverPatch, clientPatch } = splitPatch(patch);

    const canWriteServerPatch =
      environmentId === null ||
      requiredScopesForServerSettingsPatch(serverPatch).every((scope) =>
        readEnvironmentScope(environmentId, scope),
      );
    if (Object.keys(serverPatch).length > 0 && !canWriteServerPatch) {
      options?.onFailed?.();
      toastManager.add({
        type: "warning",
        title: m(msg("Setting not saved")),
        description: deniedSettingsDescription(
          environments.find((target) => target.environmentId === environmentId)?.label,
          m,
        ),
      });
    }
    if (Object.keys(serverPatch).length > 0 && canWriteServerPatch) {
      if (environmentId) {
        void persistServerSettings(environmentId, serverPatch, options?.onFailed).then((result) => {
          if (result._tag === "Success") options?.onSaved?.();
        });
      } else {
        // Dropping the write silently leaves the control looking saved.
        options?.onFailed?.();
        toastManager.add({
          type: "warning",
          title: m(msg("Setting not saved")),
          description: m(PRIMARY_SETTINGS_UNAVAILABLE_MESSAGE),
        });
      }
    }
    if (Object.keys(clientPatch).length > 0) {
      void persistClientSettingsPatch(clientPatch);
    }
  };

  return updateSettings;
}

export function useUpdateEnvironmentSettings(environmentId: EnvironmentId | null) {
  return useUpdateSettingsTarget(environmentId);
}

export function useUpdatePrimarySettings() {
  return useUpdateSettingsTarget(usePrimaryEnvironment()?.environmentId ?? null);
}

export function updateClientSettings(patch: ClientSettingsPatch): Promise<void> {
  return persistClientSettingsPatch(patch);
}

export function __resetClientSettingsPersistenceForTests(): void {
  clientSettingsHydrationGeneration += 1;
  clientSettingsSnapshot = DEFAULT_CLIENT_SETTINGS;
  clientSettingsHydrationStatus = "pending";
  clientSettingsHydrationPromise = null;
  clientSettingsPersistenceQueue = Promise.resolve();
  queuedClientSettingsPatches.length = 0;
  deferredClientSettingsPatchCount = 0;
  unsubscribeOtherTabClientSettings?.();
  unsubscribeOtherTabClientSettings = null;
  clientSettingsListeners.clear();
  clientSettingsHydrationListeners.clear();
}

export function __setClientSettingsForTests(settings: ClientSettings): void {
  clientSettingsHydrationGeneration += 1;
  clientSettingsSnapshot = settings;
  clientSettingsHydrationStatus = "ready";
  clientSettingsHydrationPromise = null;
}
