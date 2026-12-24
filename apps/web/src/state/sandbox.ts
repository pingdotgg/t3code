import { canWakeDisconnectedSandbox } from "@t3tools/client-runtime/state/sandbox-logic";
import { startSandboxConnectionPruning } from "@t3tools/client-runtime/state/connections";
import {
  EnvironmentSupervisor,
  RelayConnectionRegistration,
  RelayConnectionTarget,
  type ConnectionCatalogEntry,
  type EnvironmentConnectionPresentation,
  type EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { scopeProjectRef, scopedThreadKey } from "@t3tools/client-runtime/environment";
import {
  markedTextEnglish,
  thrownErrorMessage,
  type MarkedText,
} from "@t3tools/client-runtime/errors";
import { request, requestGuarded } from "@t3tools/client-runtime/rpc";
import {
  createEnvironmentRpcCommand,
  createEnvironmentRpcQueryAtomFamily,
  createEnvironmentRpcStreamCommand,
  executeAtomQuery,
  isAtomCommandInterrupted,
  runAtomCommand,
  selectEnvironmentQueryData,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import {
  deriveLogicalProjectKeyFromSettings,
  derivePhysicalProjectKeyFromPath,
  selectProjectGroupingSettings,
} from "@t3tools/client-runtime/state/project-grouping";
import {
  findCatalogEnvironmentForSandboxConnection,
  matchSandboxConnectedEnvironment,
  sandboxProfileMemoryKey,
} from "@t3tools/client-runtime/state/sandbox-logic";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { type EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { type ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  type SandboxAddTeamMemberInput,
  type SandboxConnectionInfo,
  type SandboxCreateProfileInput,
  type SandboxEnsureEvent,
  type SandboxEnsureInput,
  type SandboxEntry,
  SandboxOperationError,
  type SandboxProfileSettingsInput,
  type SandboxRemoveProfileInput,
  type SandboxRemoveTeamMemberInput,
  type SandboxSearchSessionsInput,
  type SandboxSetProfileSettingInput,
  type SandboxShowSessionInput,
  type SandboxSleepThreadSnapshot,
  type SandboxStatusInput,
  type SandboxStatusResult,
  type SandboxTeamInput,
} from "@t3tools/contracts/sandbox";
import { type ScopedThreadRef } from "@t3tools/contracts/environment";
import { type ServerProvider } from "@t3tools/contracts/server";
import { WS_METHODS } from "@t3tools/contracts/rpc";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useLocalStorage, writeLocalStorageValue } from "../hooks/useLocalStorage";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useAtomValue } from "@effect/atom-react";
import { getMessages, msg } from "gt-react";
import { useEffect } from "react";

import { repoMatchesSandbox } from "../components/BranchToolbarSandboxSelector.logic";
import { areSandboxProvidersSettled } from "../components/chat/useSandboxDispatch.logic";
import { stackedThreadToast, toastManager } from "../components/ui/toast";
import { environmentCatalog } from "../connection/catalog";
import { connectPairing, connectSshEnvironment } from "../connection/onboarding";
import { connectionAtomRuntime } from "../connection/runtime";
import { displaySandboxName } from "@t3tools/shared/sandbox/sandboxNames";
import {
  getClientSettings,
  subscribeClientSettings,
  updateClientSettings,
  useClientSettings,
} from "../hooks/useSettings";
import { newProjectId } from "../lib/utils";
import { appAtomRegistry } from "../rpc/atomRegistry";
import { readProjects, readThreadShells, waitForProject } from "./entities";
import { readEnvironmentProviders } from "./environments";
import { environmentPresentations } from "./presentation";
import { localEnvironmentIdAtom, primaryEnvironmentIdAtom } from "./primaryEnvironment";
import { projectEnvironment } from "./projects";
import {
  collectMatchedSandboxEnvironmentIds,
  collectSandboxEnvironmentIds,
  DELETED_SANDBOX_ENVIRONMENT_IDS_STORAGE_KEY,
  extractSandboxNameFromCatalogEntry,
  findDeletedSandboxEnvironmentIds,
  findMatchingSandboxEnvironmentIds,
  findSandboxEntryForEnvironment,
  formatSandboxDisplayLabel,
  isSandboxCatalogEntry,
  isSandboxDeletedErrorMessage,
  LAST_USED_NON_SANDBOX_ENVIRONMENT_STORAGE_KEY,
  resolveSandboxSleepState,
  SANDBOX_ENVIRONMENT_IDS_STORAGE_KEY,
  SANDBOX_ENVIRONMENT_NAMES_STORAGE_KEY,
  selectSandboxHostEnvironmentId,
  shouldForgetDeletedSandboxEnvironment,
  shouldRefreshSandboxStatusOnDisconnect,
  shouldSleepSandboxAfterSettlingThread,
  type SandboxSleepState,
} from "./sandbox.logic";
import { serverEnvironment } from "./server";
import { environmentSession, sessionHasScope } from "./session";
import { environmentShell } from "./shell";
import { waitForAtomValue } from "./waitForAtomValue";
import { relayEnvironmentDiscovery } from "./relay";
import {
  S3_CONNECT_ACCOUNT_SETTING,
  syncS3ConnectAccount,
} from "@t3tools/shared/sandbox/controlPlaneSandboxes";
import {
  configuredControlPlaneUrl,
  controlPlaneForRequest,
  readS3ConnectAccountEmail,
  withControlPlane,
} from "./sandboxControlPlane";

export function shownSandboxName(name: string): string {
  return displaySandboxName(name, getClientSettings().sandboxNameScript);
}

/** The control plane set in Settings for one request, failing as a sandbox error. */
const controlPlaneEffect = <T extends object>(input: T) =>
  Effect.tryPromise({
    try: () => withControlPlane(input),
    catch: (cause) =>
      new SandboxOperationError({
        message: cause instanceof Error ? cause.message : String(cause),
      }),
  });

const SANDBOX_ENV_READY_TIMEOUT_MS = 30_000;
const SANDBOX_PROJECT_WAIT_TIMEOUT_MS = 15_000;
const SANDBOX_PROVIDER_SETTLE_TIMEOUT_MS = 8_000;

export { matchSandboxConnectedEnvironment };

export class SandboxCancelledError extends Schema.TaggedError<SandboxCancelledError>()(
  "SandboxCancelledError",
  {},
) {
  override get message(): string {
    return markedTextEnglish(this.i18nMessage);
  }

  get i18nMessage(): MarkedText {
    return [msg("Sandbox setup was cancelled.")];
  }
}

export const isSandboxCancelledError = Schema.is(SandboxCancelledError);

const sandboxStatusRevisionAtom = Atom.family((_environmentId: EnvironmentId) =>
  Atom.make(0).pipe(Atom.keepAlive, Atom.withLabel("sandbox:status-revision")),
);

const pendingForceRefreshEnvironments = new Set<EnvironmentId>();

function readStorageObject(): Storage | null {
  try {
    if (typeof window !== "undefined" && window.localStorage) {
      return window.localStorage;
    }
    if (typeof localStorage !== "undefined") {
      return localStorage;
    }
  } catch {
    return null;
  }
  return null;
}

function readPersistedEnvironmentIdsFromStorage(storageKey: string): ReadonlySet<EnvironmentId> {
  const storage = readStorageObject();
  if (!storage) return new Set();
  try {
    const raw = storage.getItem(storageKey);
    if (!raw) return new Set();
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return new Set();
    return new Set(
      parsed.filter(
        (entry): entry is EnvironmentId => typeof entry === "string" && entry.length > 0,
      ),
    );
  } catch {
    return new Set();
  }
}

function writePersistedEnvironmentIdsToStorage(
  storageKey: string,
  ids: ReadonlySet<EnvironmentId>,
): void {
  const storage = readStorageObject();
  if (!storage) return;
  try {
    storage.setItem(storageKey, JSON.stringify([...ids]));
  } catch {
    // Ignore storage quota or security errors in restricted environments.
  }
}

function readPersistedSandboxNamesFromStorage(): ReadonlyMap<EnvironmentId, string> {
  const storage = readStorageObject();
  if (!storage) return new Map();
  try {
    const raw = storage.getItem(SANDBOX_ENVIRONMENT_NAMES_STORAGE_KEY);
    if (!raw) return new Map();
    const parsed = JSON.parse(raw) as unknown;
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return new Map();
    const entries: Array<readonly [EnvironmentId, string]> = [];
    for (const [id, name] of Object.entries(parsed)) {
      if (id.length > 0 && typeof name === "string" && name.trim().length > 0) {
        entries.push([id as EnvironmentId, name.trim()]);
      }
    }
    return new Map(entries);
  } catch {
    return new Map();
  }
}

function writePersistedSandboxNamesToStorage(names: ReadonlyMap<EnvironmentId, string>): void {
  const storage = readStorageObject();
  if (!storage) return;
  try {
    storage.setItem(
      SANDBOX_ENVIRONMENT_NAMES_STORAGE_KEY,
      JSON.stringify(Object.fromEntries(names)),
    );
  } catch {
    // Ignore storage quota or security errors in restricted environments.
  }
}

const persistedSandboxIdsAtom = Atom.make<ReadonlySet<EnvironmentId>>(
  readPersistedEnvironmentIdsFromStorage(SANDBOX_ENVIRONMENT_IDS_STORAGE_KEY),
).pipe(Atom.keepAlive, Atom.withLabel("sandbox:persisted-environment-ids"));

const persistedSandboxNamesAtom = Atom.make<ReadonlyMap<EnvironmentId, string>>(
  readPersistedSandboxNamesFromStorage(),
).pipe(Atom.keepAlive, Atom.withLabel("sandbox:persisted-environment-names"));

const persistedDeletedSandboxIdsAtom = Atom.make<ReadonlySet<EnvironmentId>>(
  readPersistedEnvironmentIdsFromStorage(DELETED_SANDBOX_ENVIRONMENT_IDS_STORAGE_KEY),
).pipe(Atom.keepAlive, Atom.withLabel("sandbox:persisted-deleted-environment-ids"));

function readLocalEnvironmentIdSafe(override?: EnvironmentId | null): EnvironmentId | null {
  if (override !== undefined) return override;
  const raw = appAtomRegistry.get(localEnvironmentIdAtom);
  return typeof raw === "string" ? (raw as EnvironmentId) : null;
}

function readPrimaryEnvironmentIdSafe(): EnvironmentId | null {
  const raw = appAtomRegistry.get(primaryEnvironmentIdAtom);
  return typeof raw === "string" ? (raw as EnvironmentId) : null;
}

const sandboxHostEnvironmentIdAtom = Atom.make((get): EnvironmentId | null => {
  const rawLocalEnvId = get(localEnvironmentIdAtom);
  const rawPrimaryEnvId = get(primaryEnvironmentIdAtom);
  const localEnvironmentId =
    typeof rawLocalEnvId === "string" ? (rawLocalEnvId as EnvironmentId) : null;
  const primaryEnvironmentId =
    typeof rawPrimaryEnvId === "string" ? (rawPrimaryEnvId as EnvironmentId) : null;
  const catalogEntries = get(environmentCatalog.catalogValueAtom).entries;
  const presentations = get(environmentPresentations.presentationsAtom);
  const connectionPhases = new Map<EnvironmentId, string>();
  for (const [envId, presentation] of presentations) {
    connectionPhases.set(envId, presentation.connection.phase);
  }
  return selectSandboxHostEnvironmentId({
    localEnvironmentId,
    primaryEnvironmentId,
    catalogEntries,
    connectionPhases,
    sandboxEnvironmentIds: get(persistedSandboxIdsAtom),
  });
}).pipe(Atom.withLabel("sandbox:host-environment-id"));

export function useSandboxHostEnvironmentId(): EnvironmentId | null {
  return useAtomValue(sandboxHostEnvironmentIdAtom);
}

export function readSandboxHostEnvironmentId(
  excludeEnvironmentId?: EnvironmentId | null,
): EnvironmentId | null {
  if (excludeEnvironmentId === undefined || excludeEnvironmentId === null) {
    return appAtomRegistry.get(sandboxHostEnvironmentIdAtom);
  }
  const catalogEntries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const connectionPhases = new Map<EnvironmentId, string>();
  for (const [envId, presentation] of presentations) {
    connectionPhases.set(envId, presentation.connection.phase);
  }
  return selectSandboxHostEnvironmentId({
    localEnvironmentId: readLocalEnvironmentIdSafe(),
    primaryEnvironmentId: readPrimaryEnvironmentIdSafe(),
    catalogEntries,
    connectionPhases,
    sandboxEnvironmentIds: appAtomRegistry.get(persistedSandboxIdsAtom),
    excludeEnvironmentId,
  });
}

/**
 * Sets the S3 Connect account in each of the control plane's profiles to the signed-in S3
 * account's email, where it is the person's own to set, so the sandboxes they make there appear
 * in their S3 Connect. Quiet: without a control plane, a sign-in to it or an S3 account, nothing
 * happens, and a failure is only logged.
 */
export async function syncControlPlaneS3ConnectAccount(): Promise<void> {
  const email = readS3ConnectAccountEmail();
  const environmentId = readLocalEnvironmentIdSafe();
  if (email === null || environmentId === null || configuredControlPlaneUrl() === null) return;
  const quiet = { reportFailure: false, reportDefect: false } as const;
  try {
    await syncS3ConnectAccount(email, {
      profiles: async () => {
        const status = await executeAtomQuery(
          appAtomRegistry,
          sandboxEnvironment.status({ environmentId, input: {} }),
          quiet,
        );
        return status._tag === "Success" ? status.value.profiles.map((one) => one.name) : [];
      },
      settings: async (profile) => {
        const settings = await executeAtomQuery(
          appAtomRegistry,
          sandboxEnvironment.profileSettings({ environmentId, input: { profile } }),
          quiet,
        );
        return settings._tag === "Success" ? settings.value.settings : [];
      },
      set: async (profile, value) => {
        const result = await runAtomCommand(
          appAtomRegistry,
          sandboxEnvironment.setProfileSetting,
          { environmentId, input: { profile, setting: S3_CONNECT_ACCOUNT_SETTING, value } },
          quiet,
        );
        if (result._tag !== "Success") throw squashAtomCommandFailure(result);
      },
    });
  } catch (cause) {
    console.warn("Could not set the S3 Connect account on the control plane.", cause);
  }
}

const removingDeletedSandboxIds = new Set<EnvironmentId>();

function prunePersistedEnvironmentIds(
  atom: Atom.Writable<ReadonlySet<EnvironmentId>>,
  storageKey: string,
  removeIds: Iterable<EnvironmentId>,
  validCatalogIds?: ReadonlySet<EnvironmentId>,
): void {
  const removeSet = new Set(removeIds);
  const current = appAtomRegistry.get(atom);
  let next: Set<EnvironmentId> | null = null;
  for (const id of current) {
    const shouldDrop =
      removeSet.has(id) || (validCatalogIds !== undefined && !validCatalogIds.has(id));
    if (!shouldDrop) continue;
    next ??= new Set(current);
    next.delete(id);
  }
  if (!next) return;
  appAtomRegistry.set(atom, next);
  writePersistedEnvironmentIdsToStorage(storageKey, next);
}

function recordPersistedEnvironmentIds(
  atom: Atom.Writable<ReadonlySet<EnvironmentId>>,
  storageKey: string,
  environmentIds: Iterable<EnvironmentId>,
): void {
  const localEnvId = readLocalEnvironmentIdSafe();
  const current = appAtomRegistry.get(atom);
  let next: Set<EnvironmentId> | null = null;
  for (const id of environmentIds) {
    if (!id || id === localEnvId || current.has(id)) continue;
    next ??= new Set(current);
    next.add(id);
  }
  if (!next) return;
  appAtomRegistry.set(atom, next);
  writePersistedEnvironmentIdsToStorage(storageKey, next);
}

function prunePersistedSandboxNames(
  removeIds: Iterable<EnvironmentId>,
  validCatalogIds?: ReadonlySet<EnvironmentId>,
): void {
  const removeSet = new Set(removeIds);
  const current = appAtomRegistry.get(persistedSandboxNamesAtom);
  let next: Map<EnvironmentId, string> | null = null;
  for (const id of current.keys()) {
    const shouldDrop =
      removeSet.has(id) || (validCatalogIds !== undefined && !validCatalogIds.has(id));
    if (!shouldDrop) continue;
    next ??= new Map(current);
    next.delete(id);
  }
  if (!next) return;
  appAtomRegistry.set(persistedSandboxNamesAtom, next);
  writePersistedSandboxNamesToStorage(next);
}

function recordSandboxEnvironmentNames(entries: Iterable<readonly [EnvironmentId, string]>): void {
  const localEnvId = readLocalEnvironmentIdSafe();
  const current = appAtomRegistry.get(persistedSandboxNamesAtom);
  let next: Map<EnvironmentId, string> | null = null;
  for (const [id, rawName] of entries) {
    const trimmed = rawName.trim();
    if (!id || id === localEnvId || trimmed.length === 0 || current.get(id) === trimmed) continue;
    next ??= new Map(current);
    next.set(id, trimmed);
  }
  if (!next) return;
  appAtomRegistry.set(persistedSandboxNamesAtom, next);
  writePersistedSandboxNamesToStorage(next);
}

function prunePersistedSandboxIds(
  removeIds: Iterable<EnvironmentId>,
  validCatalogIds?: ReadonlySet<EnvironmentId>,
): void {
  prunePersistedEnvironmentIds(
    persistedSandboxIdsAtom,
    SANDBOX_ENVIRONMENT_IDS_STORAGE_KEY,
    removeIds,
    validCatalogIds,
  );
  prunePersistedSandboxNames(removeIds, validCatalogIds);
}

function pruneDeletedSandboxIds(
  removeIds: Iterable<EnvironmentId>,
  validCatalogIds?: ReadonlySet<EnvironmentId>,
): void {
  prunePersistedEnvironmentIds(
    persistedDeletedSandboxIdsAtom,
    DELETED_SANDBOX_ENVIRONMENT_IDS_STORAGE_KEY,
    removeIds,
    validCatalogIds,
  );
}

function recordDeletedSandboxEnvironmentIds(environmentIds: Iterable<EnvironmentId>): void {
  recordPersistedEnvironmentIds(
    persistedDeletedSandboxIdsAtom,
    DELETED_SANDBOX_ENVIRONMENT_IDS_STORAGE_KEY,
    environmentIds,
  );
}

/**
 * Threads this client holds from an environment, cached or live. A deleted sandbox never
 * connects, so a shell that never loaded holds none.
 */
function localThreadCount(environmentId: EnvironmentId): number {
  return Option.match(
    appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)).snapshot,
    {
      onNone: () => 0,
      onSome: (snapshot) => snapshot.threads.length + snapshot.archivedThreads.length,
    },
  );
}

function filterForgettableDeletedSandboxIds(
  environmentIds: ReadonlyArray<EnvironmentId>,
  catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>,
): EnvironmentId[] {
  return environmentIds.filter((environmentId) => {
    const entry = catalogEntries.get(environmentId);
    if (!entry || entry.target._tag === "PrimaryConnectionTarget") return false;
    return shouldForgetDeletedSandboxEnvironment({
      enabled: entry.enabled,
      threadCount: localThreadCount(environmentId),
    });
  });
}

function forgetDeletedSandboxEnvironments(environmentIds: ReadonlyArray<EnvironmentId>): void {
  if (environmentIds.length === 0) return;
  prunePersistedSandboxIds(environmentIds);
  pruneDeletedSandboxIds(environmentIds);
  const entries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  for (const environmentId of environmentIds) {
    const entry = entries.get(environmentId);
    if (!entry || entry.target._tag === "PrimaryConnectionTarget") continue;
    if (removingDeletedSandboxIds.has(environmentId)) continue;
    removingDeletedSandboxIds.add(environmentId);
    void runAtomCommand(appAtomRegistry, environmentCatalog.remove, environmentId, {
      label: "sandbox:forget-deleted-environment",
      reportFailure: false,
      reportDefect: false,
    }).finally(() => {
      removingDeletedSandboxIds.delete(environmentId);
    });
  }
}

export function forgetDeletedSandboxEnvironment(environmentId: EnvironmentId): void {
  forgetDeletedSandboxEnvironments([environmentId]);
}

function recordSandboxEnvironmentIds(environmentIds: Iterable<EnvironmentId>): void {
  recordPersistedEnvironmentIds(
    persistedSandboxIdsAtom,
    SANDBOX_ENVIRONMENT_IDS_STORAGE_KEY,
    environmentIds,
  );
}

export function recordSandboxEnvironmentId(
  environmentId: EnvironmentId,
  sandboxName?: string | null,
): void {
  recordSandboxEnvironmentIds([environmentId]);
  if (sandboxName) {
    recordSandboxEnvironmentNames([[environmentId, sandboxName]]);
  }
}

export function readSandboxEnvironmentIds(
  localEnvironmentIdOverride?: EnvironmentId | null,
): ReadonlySet<EnvironmentId> {
  const catalogEntries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  const persistedSandboxIds = appAtomRegistry.get(persistedSandboxIdsAtom);
  const localEnvironmentId = readLocalEnvironmentIdSafe(localEnvironmentIdOverride);
  const hostEnvironmentId =
    localEnvironmentIdOverride !== undefined
      ? localEnvironmentIdOverride
      : readSandboxHostEnvironmentId();
  const statusData =
    hostEnvironmentId === null
      ? null
      : selectEnvironmentQueryData(
          appAtomRegistry.get(
            sandboxEnvironment.status({
              environmentId: hostEnvironmentId,
              input: EMPTY_SANDBOX_STATUS_INPUT,
            }),
          ),
        );
  const persistedSandboxNames = appAtomRegistry.get(persistedSandboxNamesAtom);
  const matchedSandboxEnvironmentIds = statusData
    ? collectMatchedSandboxEnvironmentIds({
        sandboxes: statusData.sandboxes,
        catalogEntries,
        hostEnvironmentId,
        persistedSandboxNames,
      })
    : undefined;
  return collectSandboxEnvironmentIds({
    catalogEntries,
    persistedSandboxIds,
    matchedSandboxEnvironmentIds,
    localEnvironmentId,
  });
}

export function isSandboxEnvironmentId(
  environmentId: EnvironmentId,
  localEnvironmentIdOverride?: EnvironmentId | null,
): boolean {
  return readSandboxEnvironmentIds(localEnvironmentIdOverride).has(environmentId);
}

function setsEqual<T>(left: ReadonlySet<T>, right: ReadonlySet<T>): boolean {
  if (left === right) return true;
  if (left.size !== right.size) return false;
  for (const item of left) {
    if (!right.has(item)) return false;
  }
  return true;
}

const sandboxEnvironmentIdsAtomFamily = Atom.family(
  (localEnvironmentIdOverride: EnvironmentId | null | undefined) =>
    Atom.make((get) => {
      const catalogEntries = get(environmentCatalog.catalogValueAtom).entries;
      const persistedSandboxIds = get(persistedSandboxIdsAtom);
      const atomLocalEnvId =
        localEnvironmentIdOverride === undefined ? get(localEnvironmentIdAtom) : null;
      const localEnvironmentId =
        localEnvironmentIdOverride !== undefined
          ? localEnvironmentIdOverride
          : typeof atomLocalEnvId === "string"
            ? (atomLocalEnvId as EnvironmentId)
            : null;
      const hostEnvironmentId =
        localEnvironmentIdOverride !== undefined
          ? localEnvironmentIdOverride
          : get(sandboxHostEnvironmentIdAtom);
      const statusData =
        hostEnvironmentId === null
          ? null
          : selectEnvironmentQueryData(
              get(
                sandboxEnvironment.status({
                  environmentId: hostEnvironmentId,
                  input: EMPTY_SANDBOX_STATUS_INPUT,
                }),
              ),
            );
      const persistedSandboxNames = get(persistedSandboxNamesAtom);
      const matchedSandboxEnvironmentIds = statusData
        ? collectMatchedSandboxEnvironmentIds({
            sandboxes: statusData.sandboxes,
            catalogEntries,
            hostEnvironmentId,
            persistedSandboxNames,
          })
        : undefined;
      const next: ReadonlySet<EnvironmentId> = collectSandboxEnvironmentIds({
        catalogEntries,
        persistedSandboxIds,
        matchedSandboxEnvironmentIds,
        localEnvironmentId,
      });
      const previous = Option.getOrNull(get.self<ReadonlySet<EnvironmentId>>());
      return previous !== null && setsEqual(previous, next) ? previous : next;
    }).pipe(Atom.withLabel(`web-sandbox-env-ids:${String(localEnvironmentIdOverride ?? "")}`)),
);

export function useSandboxEnvironmentIds(
  localEnvironmentIdOverride?: EnvironmentId | null,
): ReadonlySet<EnvironmentId> {
  return useAtomValue(sandboxEnvironmentIdsAtomFamily(localEnvironmentIdOverride));
}

export function readCachedSandboxStatus(hostEnvironmentId: EnvironmentId | null) {
  return hostEnvironmentId === null
    ? null
    : selectEnvironmentQueryData(
        appAtomRegistry.get(
          sandboxEnvironment.status({
            environmentId: hostEnvironmentId,
            input: EMPTY_SANDBOX_STATUS_INPUT,
          }),
        ),
      );
}

export function readLastUsedNonSandboxEnvironmentId(): EnvironmentId | null {
  const storage = readStorageObject();
  if (!storage) return null;
  try {
    const raw = storage.getItem(LAST_USED_NON_SANDBOX_ENVIRONMENT_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as unknown;
    return typeof parsed === "string" && parsed.length > 0 ? (parsed as EnvironmentId) : null;
  } catch {
    return null;
  }
}

export function recordLastUsedNonSandboxEnvironmentId(environmentId: EnvironmentId): void {
  if (!environmentId) return;
  const localEnvId = readLocalEnvironmentIdSafe();
  if (localEnvId !== null && environmentId === localEnvId) return;
  if (isSandboxEnvironmentId(environmentId, localEnvId)) return;
  const storage = readStorageObject();
  if (!storage) return;
  try {
    storage.setItem(LAST_USED_NON_SANDBOX_ENVIRONMENT_STORAGE_KEY, JSON.stringify(environmentId));
  } catch {
    // Ignore storage quota or security errors in restricted environments.
  }
}

function bumpSandboxStatusRevision(
  registry: AtomRegistry.AtomRegistry,
  environmentId: EnvironmentId,
  forceRefresh: boolean,
): void {
  if (forceRefresh) {
    pendingForceRefreshEnvironments.add(environmentId);
  }
  registry.update(sandboxStatusRevisionAtom(environmentId), (n) => n + 1);
}

function resolveSandboxDefaultProfileOverride(settings: {
  readonly sandboxDefaultProfile: string;
}): string | null {
  const profile = settings.sandboxDefaultProfile.trim();
  return profile.length > 0 ? profile : null;
}

export function useSandboxDefaultProfileOverride(): string | null {
  const sandboxDefaultProfile = useClientSettings((settings) => settings.sandboxDefaultProfile);
  return resolveSandboxDefaultProfileOverride({ sandboxDefaultProfile });
}

export function readSandboxDefaultProfileOverride(): string | null {
  return resolveSandboxDefaultProfileOverride(getClientSettings());
}

export function invalidateSandboxStatus(environmentId: EnvironmentId, forceRefresh = false): void {
  bumpSandboxStatusRevision(appAtomRegistry, environmentId, forceRefresh);
}

export const sandboxEnvironment = {
  status: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "sandbox:status",
    tag: WS_METHODS.sandboxStatus,
    staleTimeMs: 15_000,
    idleTtlMs: 2 * 60_000,
    refreshTrigger: ({ environmentId }) => sandboxStatusRevisionAtom(environmentId),
    execute: (input: SandboxStatusInput) =>
      EnvironmentSupervisor.EnvironmentSupervisor.pipe(
        Effect.flatMap((supervisor) => {
          const forceRefresh = pendingForceRefreshEnvironments.delete(
            supervisor.target.environmentId,
          );
          return controlPlaneEffect(forceRefresh ? { ...input, refresh: true } : input).pipe(
            Effect.flatMap((payload) => request(WS_METHODS.sandboxStatus, payload)),
          );
        }),
        Effect.tap((result) =>
          Effect.sync(() => {
            const entries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
            const hostEnvironmentId = readSandboxHostEnvironmentId();
            const persistedSandboxNames = appAtomRegistry.get(persistedSandboxNamesAtom);
            const matchedIds = collectMatchedSandboxEnvironmentIds({
              sandboxes: result.sandboxes,
              catalogEntries: entries,
              hostEnvironmentId,
              persistedSandboxNames,
            });
            if (matchedIds.length > 0) {
              const matchedNames: Array<readonly [EnvironmentId, string]> = [];
              for (const id of matchedIds) {
                const matched = findSandboxEntryForEnvironment({
                  environmentId: id,
                  sandboxes: result.sandboxes,
                  catalogEntries: entries,
                  knownSandboxName: persistedSandboxNames.get(id),
                });
                if (matched) {
                  matchedNames.push([id, matched.name]);
                }
              }
              recordSandboxEnvironmentIds(matchedIds);
              if (matchedNames.length > 0) {
                recordSandboxEnvironmentNames(matchedNames);
              }
              pruneDeletedSandboxIds(matchedIds);
            }
            if (result.available && result.error === null) {
              const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
              const activeEnvironmentIds = new Set<EnvironmentId>();
              for (const [id, presentation] of presentations) {
                if (
                  presentation.connection.phase === "connected" ||
                  presentation.connection.phase === "connecting"
                ) {
                  activeEnvironmentIds.add(id);
                }
              }
              const deletedIds = findDeletedSandboxEnvironmentIds({
                catalogEntries: entries,
                liveSandboxes: result.sandboxes,
                hostEnvironmentId,
                persistedSandboxIds: appAtomRegistry.get(persistedSandboxIdsAtom),
                persistedSandboxNames,
                activeEnvironmentIds,
              });
              const forgettableIds = filterForgettableDeletedSandboxIds(deletedIds, entries);
              const forgettableSet = new Set(forgettableIds);
              const retainedDeletedIds = deletedIds.filter((id) => !forgettableSet.has(id));
              if (retainedDeletedIds.length > 0) {
                recordDeletedSandboxEnvironmentIds(retainedDeletedIds);
              }
              forgetDeletedSandboxEnvironments(forgettableIds);
              // Pauses the retained ones, so they stop retrying a sandbox that is gone.
              if (retainedDeletedIds.length > 0) pruneSandboxConnectionsNow();
              if (entries.size > 0) {
                const validCatalogIds = new Set(entries.keys());
                prunePersistedSandboxIds(forgettableIds, validCatalogIds);
                pruneDeletedSandboxIds([...matchedIds, ...forgettableIds], validCatalogIds);
              }
            }
          }),
        ),
      ),
  }),
  sleep: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "sandbox:sleep",
    tag: WS_METHODS.sandboxSleep,
    execute: (input) =>
      controlPlaneEffect(input).pipe(
        Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxSleep, payload)),
      ),
    onSuccess: (target, registry) =>
      Effect.sync(() => {
        bumpSandboxStatusRevision(registry, target.environmentId, true);
      }),
  }),
  remove: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "sandbox:remove",
    tag: WS_METHODS.sandboxRemove,
    execute: (input) =>
      controlPlaneEffect(input).pipe(
        Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxRemove, payload)),
      ),
    onSuccess: (target, registry) =>
      Effect.sync(() => {
        const entries = registry.get(environmentCatalog.catalogValueAtom).entries;
        const primaryStatusData = target.input.projectCwd
          ? selectEnvironmentQueryData(
              registry.get(
                sandboxEnvironment.status({
                  environmentId: target.environmentId,
                  input: { projectCwd: target.input.projectCwd },
                }),
              ),
            )
          : null;
        const statusData =
          primaryStatusData ??
          selectEnvironmentQueryData(
            registry.get(
              sandboxEnvironment.status({
                environmentId: target.environmentId,
                input: EMPTY_SANDBOX_STATUS_INPUT,
              }),
            ),
          );
        const removedSandbox = statusData?.sandboxes.find(
          (candidate) => candidate.name === target.input.name,
        );
        const matchedIds = findMatchingSandboxEnvironmentIds({
          sandboxName: target.input.name,
          sshHost: removedSandbox?.sshHost ?? null,
          s3EnvironmentId: removedSandbox?.s3EnvironmentId ?? null,
          profile: removedSandbox?.profile ?? target.input.profile ?? null,
          persistedSandboxNames: registry.get(persistedSandboxNamesAtom),
          catalogEntries: entries,
          hostEnvironmentId: target.environmentId,
        });
        const forgettableIds = filterForgettableDeletedSandboxIds(matchedIds, entries);
        const forgettableSet = new Set(forgettableIds);
        const retainedDeletedIds = matchedIds.filter((id) => !forgettableSet.has(id));
        if (retainedDeletedIds.length > 0) {
          recordDeletedSandboxEnvironmentIds(retainedDeletedIds);
        }
        forgetDeletedSandboxEnvironments(forgettableIds);
        if (appAtomRegistry.get(lastCreatedSandboxNameAtom) === target.input.name) {
          recordCreatedSandboxName(null);
        }
        bumpSandboxStatusRevision(registry, target.environmentId, true);
      }),
  }),
  runPluginAction: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "sandbox:run-plugin-action",
    tag: WS_METHODS.sandboxRunPluginAction,
    execute: (input) =>
      controlPlaneEffect(input).pipe(
        Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxRunPluginAction, payload)),
      ),
    onSuccess: (target, registry) =>
      Effect.sync(() => {
        bumpSandboxStatusRevision(registry, target.environmentId, true);
      }),
  }),
  syncSessions: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "sandbox:sync-sessions",
    tag: WS_METHODS.sandboxSyncSessions,
    onSuccess: (target, registry) =>
      Effect.sync(() => {
        bumpSandboxStatusRevision(registry, target.environmentId, false);
      }),
  }),
  searchSessions: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "sandbox:search-sessions",
    tag: WS_METHODS.sandboxSearchSessions,
    staleTimeMs: 15_000,
    idleTtlMs: 60_000,
    execute: (input: SandboxSearchSessionsInput) =>
      controlPlaneEffect(input).pipe(
        Effect.flatMap((payload) => request(WS_METHODS.sandboxSearchSessions, payload)),
      ),
  }),
  /** A profile's settings, from the control plane set in Settings (only there). */
  profileSettings: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "sandbox:profile-settings",
    tag: WS_METHODS.sandboxProfileSettings,
    staleTimeMs: 10_000,
    idleTtlMs: 60_000,
    // Read again after a change (setProfileSetting), as the profiles' status is.
    refreshTrigger: ({ environmentId }) => sandboxStatusRevisionAtom(environmentId),
    execute: (input: SandboxProfileSettingsInput) =>
      controlPlaneEffect(input).pipe(
        Effect.flatMap((payload) => request(WS_METHODS.sandboxProfileSettings, payload)),
      ),
  }),
  setProfileSetting: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "sandbox:set-profile-setting",
    tag: WS_METHODS.sandboxSetProfileSetting,
    execute: (input: SandboxSetProfileSettingInput) =>
      controlPlaneEffect(input).pipe(
        Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxSetProfileSetting, payload)),
      ),
    // The settings shown, and the profiles (a team change can move where they run), anew.
    onSuccess: (target, registry) =>
      Effect.sync(() => {
        bumpSandboxStatusRevision(registry, target.environmentId, true);
      }),
  }),
  createProfile: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "sandbox:create-profile",
    tag: WS_METHODS.sandboxCreateProfile,
    execute: (input: SandboxCreateProfileInput) =>
      controlPlaneEffect(input).pipe(
        Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxCreateProfile, payload)),
      ),
    onSuccess: (target, registry) =>
      Effect.sync(() => {
        bumpSandboxStatusRevision(registry, target.environmentId, true);
      }),
  }),
  removeProfile: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "sandbox:remove-profile",
    tag: WS_METHODS.sandboxRemoveProfile,
    execute: (input: SandboxRemoveProfileInput) =>
      controlPlaneEffect(input).pipe(
        Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxRemoveProfile, payload)),
      ),
    onSuccess: (target, registry) =>
      Effect.sync(() => {
        bumpSandboxStatusRevision(registry, target.environmentId, true);
      }),
  }),
  team: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "sandbox:team",
    tag: WS_METHODS.sandboxTeam,
    staleTimeMs: 15_000,
    idleTtlMs: 60_000,
    refreshTrigger: ({ environmentId }) => sandboxStatusRevisionAtom(environmentId),
    execute: (input: SandboxTeamInput) =>
      controlPlaneEffect(input).pipe(
        Effect.flatMap((payload) => request(WS_METHODS.sandboxTeam, payload)),
      ),
  }),
  addTeamMember: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "sandbox:add-team-member",
    tag: WS_METHODS.sandboxAddTeamMember,
    execute: (input: SandboxAddTeamMemberInput) =>
      controlPlaneEffect(input).pipe(
        Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxAddTeamMember, payload)),
      ),
    onSuccess: (target, registry) =>
      Effect.sync(() => {
        bumpSandboxStatusRevision(registry, target.environmentId, true);
      }),
  }),
  removeTeamMember: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "sandbox:remove-team-member",
    tag: WS_METHODS.sandboxRemoveTeamMember,
    execute: (input: SandboxRemoveTeamMemberInput) =>
      controlPlaneEffect(input).pipe(
        Effect.flatMap((payload) => requestGuarded(WS_METHODS.sandboxRemoveTeamMember, payload)),
      ),
    onSuccess: (target, registry) =>
      Effect.sync(() => {
        bumpSandboxStatusRevision(registry, target.environmentId, true);
      }),
  }),
  /** Whether the environment's server is signed in to a control plane, and as whom. */
  controlPlaneSignInState: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "sandbox:control-plane-sign-in",
    tag: WS_METHODS.sandboxControlPlaneSignInState,
    staleTimeMs: 30_000,
    idleTtlMs: 2 * 60_000,
    refreshTrigger: ({ environmentId }) => sandboxStatusRevisionAtom(environmentId),
  }),
  /** Begins the server's sign-in: the code to show, and where to approve it. */
  startControlPlaneSignIn: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "sandbox:control-plane-sign-in-start",
    tag: WS_METHODS.sandboxControlPlaneSignInStart,
  }),
  /** Waits for the sign-in begun to be approved. */
  finishControlPlaneSignIn: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "sandbox:control-plane-sign-in-finish",
    tag: WS_METHODS.sandboxControlPlaneSignInFinish,
    onSuccess: (target, registry) =>
      Effect.sync(() => {
        bumpSandboxStatusRevision(registry, target.environmentId, true);
      }),
  }),
  signOutOfControlPlane: createEnvironmentRpcCommand(connectionAtomRuntime, {
    label: "sandbox:control-plane-sign-out",
    tag: WS_METHODS.sandboxControlPlaneSignOut,
    onSuccess: (target, registry) =>
      Effect.sync(() => {
        bumpSandboxStatusRevision(registry, target.environmentId, true);
      }),
  }),
  showSession: createEnvironmentRpcQueryAtomFamily(connectionAtomRuntime, {
    label: "sandbox:show-session",
    tag: WS_METHODS.sandboxShowSession,
    staleTimeMs: 60_000,
    idleTtlMs: 2 * 60_000,
    execute: (input: SandboxShowSessionInput) =>
      controlPlaneEffect(input).pipe(
        Effect.flatMap((payload) => request(WS_METHODS.sandboxShowSession, payload)),
      ),
  }),
};

const sandboxEnsureCommand = createEnvironmentRpcStreamCommand(connectionAtomRuntime, {
  label: "sandbox:ensure",
  tag: WS_METHODS.sandboxEnsure,
});

export function useCanEnsureSandbox(hostEnvironmentId: EnvironmentId | null) {
  return useAtomValue(sandboxEnsureCommand.permissionAtom(hostEnvironmentId));
}

function defaultPreferServerSshBridge(): boolean {
  return typeof window === "undefined" ? true : window.desktopBridge === undefined;
}

export async function streamSandboxEnsure(input: {
  readonly environmentId: EnvironmentId;
  readonly rpcInput: SandboxEnsureInput;
  readonly onEvent?: (event: SandboxEnsureEvent) => void;
  readonly signal?: AbortSignal;
}): Promise<SandboxEnsureEvent> {
  if (input.signal?.aborted) {
    throw new SandboxCancelledError({});
  }

  let readyEvent: SandboxEnsureEvent | null = null;
  let lastEvent: SandboxEnsureEvent | null = null;
  const controlPlane = await controlPlaneForRequest();
  const rpcInput: SandboxEnsureInput = {
    ...(input.rpcInput.mode === "new" ? { nameStyle: getClientSettings().sandboxNameStyle } : {}),
    ...input.rpcInput,
    ...(!controlPlane && input.rpcInput.preferServerSshBridge === undefined
      ? { preferServerSshBridge: defaultPreferServerSshBridge() }
      : {}),
    ...(controlPlane ? { controlPlane } : {}),
  };

  const result = await runAtomCommand(
    appAtomRegistry,
    sandboxEnsureCommand,
    {
      environmentId: input.environmentId,
      input: rpcInput,
      ...(input.signal ? { signal: input.signal } : {}),
      onEvent: (event) => {
        lastEvent = event;
        if (event.stage === "ready" && event.connection) {
          readyEvent = event;
        }
        input.onEvent?.(event);
      },
    },
    {
      label: sandboxEnsureCommand.label,
      reportFailure: false,
      reportDefect: true,
    },
  );

  if (result._tag === "Failure") {
    if (isAtomCommandInterrupted(result) || input.signal?.aborted) {
      throw new SandboxCancelledError({});
    }
    const cause = squashAtomCommandFailure(result);
    if (isSandboxCancelledError(cause)) {
      throw cause;
    }
    throw new Error(
      thrownErrorMessage(cause, await getMessages()) ??
        (await getMessages())(msg("Failed to start or connect to sandbox.")),
    );
  }

  const finalEvent = readyEvent ?? Option.getOrUndefined(result.value) ?? lastEvent;
  if (!finalEvent) {
    throw new Error(
      (await getMessages())(msg("Sandbox setup finished without returning connection details.")),
    );
  }
  if (finalEvent.stage === "error") {
    throw new Error(finalEvent.error ?? finalEvent.message);
  }
  if (finalEvent.stage !== "ready" || !finalEvent.connection) {
    throw new Error(
      (await getMessages())(msg("Sandbox did not become ready with an S3 Code connection.")),
    );
  }

  if (input.rpcInput.mode === "new" && finalEvent.sandboxName) {
    recordCreatedSandboxName(finalEvent.sandboxName);
  }
  if (input.rpcInput.mode === "new" && input.rpcInput.profile) {
    rememberSandboxProfile(input.rpcInput.repo, input.rpcInput.projectCwd, input.rpcInput.profile);
  }
  invalidateSandboxStatus(input.environmentId, true);
  return finalEvent;
}

function normalizeWorkspaceRoot(path: string): string {
  return path.replace(/\/+$/, "") || "/";
}

function findReusableEnvironmentForConnection(
  connection: SandboxConnectionInfo,
  sandboxName: string,
): EnvironmentId | null {
  return findCatalogEnvironmentForSandboxConnection({
    connection,
    sandboxName,
    entries: appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries,
    usable: (environmentId) =>
      appAtomRegistry.get(environmentShell.statusAtom(environmentId)) === "live" &&
      Option.isSome(appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)).snapshot) &&
      appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)) !== null,
  });
}

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) {
    throw new SandboxCancelledError({});
  }
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal);
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      const onAbort = () => reject(new SandboxCancelledError({}));
      signal.addEventListener("abort", onAbort, { once: true });
      void promise.finally(() => {
        signal.removeEventListener("abort", onAbort);
      });
    }),
  ]);
}

function projectTitleFromWorkdir(workdir: string, sandboxName: string): string {
  const segment = workdir.replace(/\/+$/, "").split("/").filter(Boolean).pop();
  if (!segment || segment === "work") return sandboxName;
  return segment;
}

export interface ConnectSandboxEnvironmentInput {
  readonly connection: SandboxConnectionInfo;
  readonly sandboxName: string;
  readonly sourceEnvironmentId?: EnvironmentId | null;
  readonly sourceProject?: EnvironmentProject | null;
  readonly signal?: AbortSignal;
  readonly onStage?: (stage: "connecting" | "opening_project", message: string) => void;
}

async function linkSandboxProjectToSourceProject(input: {
  readonly sourceProject: EnvironmentProject | null | undefined;
  readonly environmentId: EnvironmentId;
  readonly workspaceRoot: string;
}): Promise<void> {
  const { sourceProject, environmentId, workspaceRoot } = input;
  if (!sourceProject) return;
  const currentSettings = getClientSettings();
  const sourceLogicalKey = deriveLogicalProjectKeyFromSettings(
    sourceProject,
    selectProjectGroupingSettings(currentSettings),
  );
  const remotePhysicalKey = derivePhysicalProjectKeyFromPath(environmentId, workspaceRoot);
  if (
    !sourceLogicalKey ||
    !remotePhysicalKey ||
    sourceLogicalKey === remotePhysicalKey ||
    currentSettings.sidebarProjectGroupLinks[remotePhysicalKey] === sourceLogicalKey
  ) {
    return;
  }
  await updateClientSettings({
    sidebarProjectGroupLinks: {
      ...currentSettings.sidebarProjectGroupLinks,
      [remotePhysicalKey]: sourceLogicalKey,
    },
  });
}

const EMPTY_SANDBOX_STATUS_INPUT: SandboxStatusInput = {};
const SANDBOX_ASLEEP_STATUS_REFRESH_COOLDOWN_MS = 15_000;
const SANDBOX_DISCONNECT_REFRESH_RETRY_DELAYS_MS = [5_000, 15_000, 30_000, 60_000] as const;
const sandboxDisconnectLastRefreshAt = new Map<EnvironmentId, number>();

interface DisconnectRefreshHostState {
  readonly registrations: Set<{ readonly key: string }>;
  lastObservedNames: Set<string>;
  retryIndex: number;
  initialFired: boolean;
  lastTriggeredAt: number;
  timer: ReturnType<typeof globalThis.setTimeout> | null;
}

const disconnectRefreshHosts = new Map<EnvironmentId, DisconnectRefreshHostState>();

function scheduleDisconnectRefresh(
  hostEnvironmentId: EnvironmentId,
  state: DisconnectRefreshHostState,
  delayMs: number,
): void {
  if (state.timer !== null) {
    globalThis.clearTimeout(state.timer);
    state.timer = null;
  }
  if (state.registrations.size === 0) return;
  state.timer = globalThis.setTimeout(() => {
    state.timer = null;
    if (state.registrations.size === 0) return;
    const now = Date.now();
    state.lastTriggeredAt = now;
    sandboxDisconnectLastRefreshAt.set(hostEnvironmentId, now);
    invalidateSandboxStatus(hostEnvironmentId, true);
    if (!state.initialFired) {
      state.initialFired = true;
      scheduleDisconnectRefresh(
        hostEnvironmentId,
        state,
        SANDBOX_DISCONNECT_REFRESH_RETRY_DELAYS_MS[0]!,
      );
      return;
    }
    state.retryIndex += 1;
    if (state.retryIndex < SANDBOX_DISCONNECT_REFRESH_RETRY_DELAYS_MS.length) {
      scheduleDisconnectRefresh(
        hostEnvironmentId,
        state,
        SANDBOX_DISCONNECT_REFRESH_RETRY_DELAYS_MS[state.retryIndex]!,
      );
    }
  }, delayMs);
}

function registerSandboxDisconnectRefresh(
  hostEnvironmentId: EnvironmentId,
  key: string,
): () => void {
  const names = key.split("\n");
  let state = disconnectRefreshHosts.get(hostEnvironmentId);
  if (!state) {
    state = {
      registrations: new Set(),
      lastObservedNames: new Set(),
      retryIndex: 0,
      initialFired: false,
      lastTriggeredAt: sandboxDisconnectLastRefreshAt.get(hostEnvironmentId) ?? 0,
      timer: null,
    };
    disconnectRefreshHosts.set(hostEnvironmentId, state);
  }
  const registration = { key };
  state.registrations.add(registration);
  const hasNewTarget = names.some((name) => !state.lastObservedNames.has(name));
  state.lastObservedNames = new Set(names);

  if (hasNewTarget) {
    state.retryIndex = 0;
    const now = Date.now();
    const elapsed = now - state.lastTriggeredAt;
    if (elapsed >= SANDBOX_ASLEEP_STATUS_REFRESH_COOLDOWN_MS) {
      state.initialFired = true;
      state.lastTriggeredAt = now;
      sandboxDisconnectLastRefreshAt.set(hostEnvironmentId, now);
      invalidateSandboxStatus(hostEnvironmentId, true);
      scheduleDisconnectRefresh(
        hostEnvironmentId,
        state,
        SANDBOX_DISCONNECT_REFRESH_RETRY_DELAYS_MS[0]!,
      );
    } else {
      state.initialFired = false;
      scheduleDisconnectRefresh(
        hostEnvironmentId,
        state,
        SANDBOX_ASLEEP_STATUS_REFRESH_COOLDOWN_MS - elapsed,
      );
    }
  } else if (
    state.timer === null &&
    (!state.initialFired || state.retryIndex < SANDBOX_DISCONNECT_REFRESH_RETRY_DELAYS_MS.length)
  ) {
    const now = Date.now();
    const elapsed = now - state.lastTriggeredAt;
    const targetDelay = !state.initialFired
      ? SANDBOX_ASLEEP_STATUS_REFRESH_COOLDOWN_MS
      : SANDBOX_DISCONNECT_REFRESH_RETRY_DELAYS_MS[state.retryIndex]!;
    scheduleDisconnectRefresh(hostEnvironmentId, state, Math.max(0, targetDelay - elapsed));
  }

  return () => {
    const current = disconnectRefreshHosts.get(hostEnvironmentId);
    if (!current) return;
    current.registrations.delete(registration);
    if (current.registrations.size === 0) {
      if (current.timer !== null) {
        globalThis.clearTimeout(current.timer);
        current.timer = null;
      }
      queueMicrotask(() => {
        const latest = disconnectRefreshHosts.get(hostEnvironmentId);
        if (latest && latest.registrations.size === 0) {
          disconnectRefreshHosts.delete(hostEnvironmentId);
        }
      });
    }
  };
}

const wakingSandboxNamesAtom = Atom.make<ReadonlySet<string>>(new Set<string>()).pipe(
  Atom.keepAlive,
  Atom.withLabel("sandbox:waking-names"),
);

function markSandboxWaking(name: string, waking: boolean): void {
  const trimmed = formatSandboxDisplayLabel(name) ?? name.trim();
  if (!trimmed) return;
  const current = appAtomRegistry.get(wakingSandboxNamesAtom);
  if (current.has(trimmed) === waking) return;
  const next = new Set(current);
  if (waking) next.add(trimmed);
  else next.delete(trimmed);
  appAtomRegistry.set(wakingSandboxNamesAtom, next);
}

function useWakingSandboxNames(): ReadonlySet<string> {
  return useAtomValue(wakingSandboxNamesAtom);
}

const lastCreatedSandboxNameAtom = Atom.make<string | null>(null).pipe(
  Atom.keepAlive,
  Atom.withLabel("sandbox:last-created-name"),
);

function recordCreatedSandboxName(name: string | null): void {
  const trimmed = name?.trim() ?? "";
  appAtomRegistry.set(lastCreatedSandboxNameAtom, trimmed.length > 0 ? trimmed : null);
}

export function useLastCreatedSandboxName(): string | null {
  return useAtomValue(lastCreatedSandboxNameAtom);
}

const SANDBOX_PROFILE_BY_PROJECT_KEY = "t3code:sandbox-profile-by-project";
const SandboxProfileByProject = Schema.Record(Schema.String, Schema.String);
const NO_SANDBOX_PROFILES: Readonly<Record<string, string>> = {};

function rememberSandboxProfile(
  repo: string | undefined,
  projectCwd: string | undefined,
  profile: string,
): void {
  const key = sandboxProfileMemoryKey({ repo, fallback: projectCwd });
  if (key === null) return;
  writeLocalStorageValue(
    SANDBOX_PROFILE_BY_PROJECT_KEY,
    (current) => (current[key] === profile ? current : { ...current, [key]: profile }),
    NO_SANDBOX_PROFILES,
    SandboxProfileByProject,
  );
}

/** The profile this browser last made a sandbox with for a project, offered first next time. */
export function useLastSandboxProfile(input: {
  readonly repo: string | null | undefined;
  readonly projectCwd: string | null | undefined;
}): string | undefined {
  const [byProject] = useLocalStorage(
    SANDBOX_PROFILE_BY_PROJECT_KEY,
    NO_SANDBOX_PROFILES,
    SandboxProfileByProject,
  );
  const key = sandboxProfileMemoryKey({ repo: input.repo, fallback: input.projectCwd });
  return key === null ? undefined : byProject[key];
}

const armedAutoSleepThreadKeys = new Set<string>();
const sleepingSandboxNames = new Set<string>();
const inFlightSandboxSleeps = new Map<string, Promise<unknown>>();

export function armSandboxAutoSleepForThread(threadRef: ScopedThreadRef): void {
  armedAutoSleepThreadKeys.add(scopedThreadKey(threadRef));
}

export function cancelSandboxAutoSleepForThread(threadRef: ScopedThreadRef): void {
  armedAutoSleepThreadKeys.delete(scopedThreadKey(threadRef));
}

export async function maybeSleepSandboxAfterSettlingThread(
  threadRef: ScopedThreadRef,
): Promise<boolean> {
  const threadKey = scopedThreadKey(threadRef);
  if (!armedAutoSleepThreadKeys.delete(threadKey)) {
    return false;
  }

  const hostEnvironmentId = readSandboxHostEnvironmentId(threadRef.environmentId);
  if (!hostEnvironmentId || hostEnvironmentId === threadRef.environmentId) {
    return false;
  }

  const catalogEntries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  const persistedSandboxNames = appAtomRegistry.get(persistedSandboxNamesAtom);
  const entry = catalogEntries.get(threadRef.environmentId);
  const statusData = selectEnvironmentQueryData(
    appAtomRegistry.get(
      sandboxEnvironment.status({
        environmentId: hostEnvironmentId,
        input: EMPTY_SANDBOX_STATUS_INPUT,
      }),
    ),
  );
  const matchedSandbox = statusData
    ? findSandboxEntryForEnvironment({
        environmentId: threadRef.environmentId,
        sandboxes: statusData.sandboxes,
        catalogEntries,
        knownSandboxName: persistedSandboxNames.get(threadRef.environmentId),
      })
    : null;
  if (
    matchedSandbox === null &&
    !isSandboxEnvironmentId(threadRef.environmentId, hostEnvironmentId)
  ) {
    return false;
  }

  const sandboxName =
    matchedSandbox?.name ??
    persistedSandboxNames.get(threadRef.environmentId) ??
    (entry
      ? (extractSandboxNameFromCatalogEntry(entry) ?? formatSandboxDisplayLabel(entry.target.label))
      : null);
  if (!sandboxName) {
    return false;
  }

  if (
    appAtomRegistry.get(wakingSandboxNamesAtom).has(sandboxName) ||
    sleepingSandboxNames.has(sandboxName)
  ) {
    return false;
  }

  if (statusData?.available === true && statusData.error === null) {
    if (!matchedSandbox || matchedSandbox.status === "asleep") {
      return false;
    }
  }

  const sandboxThreads = readThreadShells().filter(
    (thread) => thread.environmentId === threadRef.environmentId,
  );
  if (
    !shouldSleepSandboxAfterSettlingThread({
      settledThreadId: threadRef.threadId,
      sandboxThreads,
      now: new Date().toISOString(),
    })
  ) {
    return false;
  }

  sleepingSandboxNames.add(sandboxName);
  const sleepPromise = runAtomCommand(
    appAtomRegistry,
    sandboxEnvironment.sleep,
    {
      environmentId: hostEnvironmentId,
      input: {
        name: sandboxName,
        ...(matchedSandbox?.profile ? { profile: matchedSandbox.profile } : {}),
      },
    },
    {
      label: "sandbox:auto-sleep-on-settle",
      reportFailure: false,
      reportDefect: false,
    },
  );
  inFlightSandboxSleeps.set(sandboxName, sleepPromise);
  try {
    const result = await sleepPromise;
    if (result._tag === "Success") {
      toastManager.add({
        type: "info",
        title: (await getMessages())(
          msg`Put sandbox ${{ sandbox: shownSandboxName(sandboxName) }} to sleep`,
        ),
      });
      return true;
    }
    if (!isAtomCommandInterrupted(result)) {
      toastManager.add(
        stackedThreadToast({
          type: "error",
          title: (await getMessages())(
            msg`Could not sleep ${{ sandbox: shownSandboxName(sandboxName) }}`,
          ),
          description:
            thrownErrorMessage(squashAtomCommandFailure(result), await getMessages()) ?? undefined,
        }),
      );
    }
    return false;
  } finally {
    if (inFlightSandboxSleeps.get(sandboxName) === sleepPromise) {
      inFlightSandboxSleeps.delete(sandboxName);
    }
    sleepingSandboxNames.delete(sandboxName);
  }
}

export interface SandboxSleepStateSnapshot {
  readonly byEnvironmentId: ReadonlyMap<EnvironmentId, SandboxSleepState>;
  readonly bySandboxName: ReadonlyMap<string, SandboxSleepState>;
  readonly sandboxNameByEnvironmentId: ReadonlyMap<EnvironmentId, string>;
  readonly sleepThreadsByEnvironmentId: ReadonlyMap<
    EnvironmentId,
    ReadonlyMap<string, SandboxSleepThreadSnapshot>
  >;
}

function computeSandboxSleepStateSnapshot(input: {
  readonly hostEnvironmentId: EnvironmentId | null;
  readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentation>;
  readonly wakingNames: ReadonlySet<string>;
  readonly persistedSandboxIds: ReadonlySet<EnvironmentId>;
  readonly persistedSandboxNames: ReadonlyMap<EnvironmentId, string>;
  readonly persistedDeletedSandboxIds: ReadonlySet<EnvironmentId>;
  readonly statusData: SandboxStatusResult | null;
}): {
  readonly snapshot: SandboxSleepStateSnapshot;
  readonly statusRefreshKey: string | null;
} {
  const {
    hostEnvironmentId,
    catalogEntries,
    presentations,
    wakingNames,
    persistedSandboxIds,
    persistedSandboxNames,
    persistedDeletedSandboxIds,
    statusData,
  } = input;
  const statusAuthoritative = statusData?.available === true && statusData.error === null;

  const sandboxEntryByName = new Map<string, SandboxEntry>();
  const sandboxEntryByEnvironmentId = new Map<EnvironmentId, SandboxEntry>();
  for (const sandbox of statusData?.sandboxes ?? []) {
    sandboxEntryByName.set(sandbox.name, sandbox);
    if (sandbox.s3EnvironmentId) {
      sandboxEntryByEnvironmentId.set(sandbox.s3EnvironmentId as EnvironmentId, sandbox);
    }
  }

  const sandboxNameByEnvironmentId = new Map<EnvironmentId, string>();
  const bestPresentationByName = new Map<
    string,
    {
      readonly environmentId: EnvironmentId;
      readonly presentation: EnvironmentPresentation;
    }
  >();
  const recordPresentation = (name: string, envId: EnvironmentId) => {
    const presentation = presentations.get(envId);
    if (!presentation) return;
    const existing = bestPresentationByName.get(name);
    if (
      !existing ||
      (existing.presentation.connection.phase !== "connected" &&
        presentation.connection.phase === "connected")
    ) {
      bestPresentationByName.set(name, { environmentId: envId, presentation });
    }
  };

  for (const [envId, entry] of catalogEntries) {
    if (envId === hostEnvironmentId || entry.target._tag === "PrimaryConnectionTarget") continue;
    if (!isSandboxCatalogEntry(entry) && !persistedSandboxIds.has(envId)) continue;
    const name =
      persistedSandboxNames.get(envId) ??
      extractSandboxNameFromCatalogEntry(entry) ??
      formatSandboxDisplayLabel(entry.target.label);
    if (!name) continue;
    sandboxNameByEnvironmentId.set(envId, name);
    recordPresentation(name, envId);
  }

  for (const sandbox of statusData?.sandboxes ?? []) {
    if (sandbox.s3EnvironmentId) {
      const s3EnvId = sandbox.s3EnvironmentId as EnvironmentId;
      const entry = catalogEntries.get(s3EnvId);
      if (
        entry &&
        s3EnvId !== hostEnvironmentId &&
        entry.target._tag !== "PrimaryConnectionTarget"
      ) {
        sandboxNameByEnvironmentId.set(s3EnvId, sandbox.name);
        sandboxEntryByEnvironmentId.set(s3EnvId, sandbox);
        recordPresentation(sandbox.name, s3EnvId);
      }
    }
    const matchedEnvId = matchSandboxConnectedEnvironment(sandbox, catalogEntries);
    if (matchedEnvId !== null && matchedEnvId !== hostEnvironmentId) {
      sandboxNameByEnvironmentId.set(matchedEnvId, sandbox.name);
      sandboxEntryByEnvironmentId.set(matchedEnvId, sandbox);
      recordPresentation(sandbox.name, matchedEnvId);
    }
  }

  const resolveSleepStateFor = (
    name: string,
    envId: EnvironmentId | null,
    sandboxStatus: SandboxEntry["status"] | null,
    presentation: EnvironmentPresentation | undefined,
  ) =>
    !wakingNames.has(name) &&
    presentation?.connection.phase !== "connected" &&
    sandboxStatus === null &&
    envId !== null &&
    persistedDeletedSandboxIds.has(envId)
      ? "deleted"
      : resolveSandboxSleepState({
          sandboxStatus,
          connectionPhase: presentation?.connection.phase ?? null,
          connectionError: presentation?.connection.error ?? null,
          isWaking: wakingNames.has(name),
          isDeleted: statusAuthoritative && sandboxStatus === null,
        });

  const knownSandboxNames = new Set<string>([
    ...sandboxEntryByName.keys(),
    ...sandboxNameByEnvironmentId.values(),
    ...wakingNames,
  ]);
  const bySandboxName = new Map<string, SandboxSleepState>();
  for (const name of knownSandboxNames) {
    const best = bestPresentationByName.get(name);
    const sandboxStatus =
      (best ? sandboxEntryByEnvironmentId.get(best.environmentId) : undefined)?.status ??
      sandboxEntryByName.get(name)?.status ??
      null;
    const sleepState = resolveSleepStateFor(
      name,
      best?.environmentId ?? null,
      sandboxStatus,
      best?.presentation,
    );
    if (sleepState !== null) {
      bySandboxName.set(name, sleepState);
    }
  }

  const byEnvironmentId = new Map<EnvironmentId, SandboxSleepState>();
  const sleepThreadsByEnvironmentId = new Map<
    EnvironmentId,
    ReadonlyMap<string, SandboxSleepThreadSnapshot>
  >();
  const refreshTargets = new Set<string>();
  for (const [envId, name] of sandboxNameByEnvironmentId) {
    const presentation = presentations.get(envId);
    const sandbox = sandboxEntryByEnvironmentId.get(envId) ?? sandboxEntryByName.get(name);
    const sandboxStatus = sandbox?.status ?? null;
    const sleepState = resolveSleepStateFor(name, envId, sandboxStatus, presentation);
    if (sleepState !== null) {
      byEnvironmentId.set(envId, sleepState);
      if (sleepState === "asleep" && sandbox?.sleepThreads && sandbox.sleepThreads.length > 0) {
        sleepThreadsByEnvironmentId.set(
          envId,
          new Map(sandbox.sleepThreads.map((t) => [t.threadId, t])),
        );
      }
    }
    if (
      presentation?.entry.enabled &&
      shouldRefreshSandboxStatusOnDisconnect({
        sandboxStatus,
        connectionPhase: presentation.connection.phase,
        connectionError: presentation.connection.error,
      })
    ) {
      refreshTargets.add(name);
    }
  }

  const statusRefreshKey = refreshTargets.size > 0 ? [...refreshTargets].sort().join("\n") : null;

  return {
    snapshot: {
      byEnvironmentId,
      bySandboxName,
      sandboxNameByEnvironmentId,
      sleepThreadsByEnvironmentId,
    },
    statusRefreshKey,
  };
}

const sandboxSleepStateSnapshotAtomFamily = Atom.family((hostEnvironmentId: EnvironmentId | null) =>
  Atom.make((get) => {
    const catalogEntries = get(environmentCatalog.catalogValueAtom).entries;
    const presentations = get(environmentPresentations.presentationsAtom);
    const wakingNames = get(wakingSandboxNamesAtom);
    const persistedSandboxIds = get(persistedSandboxIdsAtom);
    const persistedSandboxNames = get(persistedSandboxNamesAtom);
    const persistedDeletedSandboxIds = get(persistedDeletedSandboxIdsAtom);
    const statusData: SandboxStatusResult | null =
      hostEnvironmentId === null
        ? null
        : selectEnvironmentQueryData(
            get(
              sandboxEnvironment.status({
                environmentId: hostEnvironmentId,
                input: EMPTY_SANDBOX_STATUS_INPUT,
              }),
            ),
          );
    return computeSandboxSleepStateSnapshot({
      hostEnvironmentId,
      catalogEntries,
      presentations,
      wakingNames,
      persistedSandboxIds,
      persistedSandboxNames,
      persistedDeletedSandboxIds,
      statusData,
    });
  }).pipe(Atom.withLabel(`sandbox:sleep-state-snapshot:${String(hostEnvironmentId ?? "")}`)),
);

export const sandboxSleepStatesAtom = Atom.make((get) => {
  const hostEnvironmentId = get(sandboxHostEnvironmentIdAtom);
  return get(sandboxSleepStateSnapshotAtomFamily(hostEnvironmentId)).snapshot;
}).pipe(Atom.withLabel("sandbox:sleep-states"));

/**
 * Combines live connection presentations, local waking overrides, and cached `sbx status` results
 * into uniform per-environment and per-sandbox sleep states (`awake`, `asleep`, `waking`, `deleted`).
 */
export function useSandboxSleepStates(
  hostEnvironmentId: EnvironmentId | null,
): SandboxSleepStateSnapshot {
  const { snapshot, statusRefreshKey } = useAtomValue(
    sandboxSleepStateSnapshotAtomFamily(hostEnvironmentId),
  );

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- refreshes cached sbx status (with bounded retries) when a sandbox disconnects or reports asleep/deleted
  useEffect(() => {
    if (hostEnvironmentId === null || statusRefreshKey === null) return;
    return registerSandboxDisconnectRefresh(hostEnvironmentId, statusRefreshKey);
  }, [hostEnvironmentId, statusRefreshKey]);

  return snapshot;
}

export interface WakeableSandboxTarget {
  readonly hostEnvironmentId: EnvironmentId;
  readonly sandboxEnvironmentId: EnvironmentId;
  readonly sandboxName: string;
  readonly sandboxProfile?: string | null | undefined;
  readonly sleepState: SandboxSleepState | null;
  readonly connectionPhase: EnvironmentConnectionPresentation["phase"] | null;
}

/**
 * Resolves the wakeable sandbox metadata for a sandbox environment, or `null` if the
 * environment is not a sandbox, has no host environment, or its sandbox was deleted.
 */
export function resolveWakeableSandboxForEnvironment(
  environmentId: EnvironmentId,
): WakeableSandboxTarget | null {
  const hostEnvironmentId = readSandboxHostEnvironmentId(environmentId);
  if (!hostEnvironmentId || hostEnvironmentId === environmentId) {
    return null;
  }

  const catalogEntries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  const entry = catalogEntries.get(environmentId);
  const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
  const presentation = presentations.get(environmentId);
  const wakingNames = appAtomRegistry.get(wakingSandboxNamesAtom);
  const persistedSandboxNames = appAtomRegistry.get(persistedSandboxNamesAtom);
  const statusData = selectEnvironmentQueryData(
    appAtomRegistry.get(
      sandboxEnvironment.status({
        environmentId: hostEnvironmentId,
        input: EMPTY_SANDBOX_STATUS_INPUT,
      }),
    ),
  );
  const statusAuthoritative = statusData?.available === true && statusData.error === null;

  const matchedSandbox = statusData
    ? findSandboxEntryForEnvironment({
        environmentId,
        sandboxes: statusData.sandboxes,
        catalogEntries,
        knownSandboxName: persistedSandboxNames.get(environmentId),
      })
    : null;
  const isSandbox =
    matchedSandbox !== null || isSandboxEnvironmentId(environmentId, hostEnvironmentId);
  if (!isSandbox) {
    return null;
  }

  const sandboxName =
    matchedSandbox?.name ??
    persistedSandboxNames.get(environmentId) ??
    (entry ? extractSandboxNameFromCatalogEntry(entry) : null) ??
    (entry ? formatSandboxDisplayLabel(entry.target.label) : null);
  if (!sandboxName) {
    return null;
  }

  const sandboxStatus = matchedSandbox?.status ?? null;
  const sleepState = sleepingSandboxNames.has(sandboxName)
    ? "asleep"
    : resolveSandboxSleepState({
        sandboxStatus,
        connectionPhase: presentation?.connection.phase ?? null,
        connectionError: presentation?.connection.error ?? null,
        isWaking: wakingNames.has(sandboxName),
        isDeleted: statusAuthoritative && matchedSandbox === null,
      });
  if (sleepState === "deleted") {
    return null;
  }

  return {
    hostEnvironmentId,
    sandboxEnvironmentId: environmentId,
    sandboxName,
    sandboxProfile: matchedSandbox?.profile ?? null,
    sleepState,
    connectionPhase: presentation?.connection.phase ?? null,
  };
}

/**
 * Resolves wakeable sandbox metadata, awaiting sandbox status when it is not cached yet (or when
 * `refreshStatus` is requested) so relay sandboxes match even before a status query has run.
 */
export async function resolveWakeableSandboxForEnvironmentAsync(
  environmentId: EnvironmentId,
  options?: { readonly refreshStatus?: boolean },
): Promise<WakeableSandboxTarget | null> {
  const syncTarget = resolveWakeableSandboxForEnvironment(environmentId);
  const hostEnvironmentId = readSandboxHostEnvironmentId(environmentId);
  if (
    !hostEnvironmentId ||
    hostEnvironmentId === environmentId ||
    configuredControlPlaneUrl() === null
  ) {
    return syncTarget;
  }
  const statusData = selectEnvironmentQueryData(
    appAtomRegistry.get(
      sandboxEnvironment.status({
        environmentId: hostEnvironmentId,
        input: EMPTY_SANDBOX_STATUS_INPUT,
      }),
    ),
  );
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  const persistedSandboxNames = appAtomRegistry.get(persistedSandboxNamesAtom);
  const hasTrustedName =
    persistedSandboxNames.has(environmentId) ||
    (entry !== undefined && extractSandboxNameFromCatalogEntry(entry) !== null);
  if (options?.refreshStatus === true) {
    invalidateSandboxStatus(hostEnvironmentId, true);
    await executeAtomQuery(
      appAtomRegistry,
      sandboxEnvironment.status({
        environmentId: hostEnvironmentId,
        input: EMPTY_SANDBOX_STATUS_INPUT,
      }),
      { reportFailure: false, reportDefect: false },
    );
    return resolveWakeableSandboxForEnvironment(environmentId);
  }
  if (statusData === null && (syncTarget === null || !hasTrustedName)) {
    await executeAtomQuery(
      appAtomRegistry,
      sandboxEnvironment.status({
        environmentId: hostEnvironmentId,
        input: EMPTY_SANDBOX_STATUS_INPUT,
      }),
      { reportFailure: false, reportDefect: false },
    );
    return resolveWakeableSandboxForEnvironment(environmentId);
  }
  return syncTarget;
}

export const isDeletedSandboxEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): boolean => {
    const entry = get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
    if (!entry || entry.target._tag === "PrimaryConnectionTarget") return false;
    const hostEnvironmentId = get(sandboxHostEnvironmentIdAtom);
    if (hostEnvironmentId === environmentId) return false;

    const presentation = get(environmentPresentations.presentationsAtom).get(environmentId);
    if (presentation?.connection.phase === "connected") return false;

    const persistedSandboxIds = get(persistedSandboxIdsAtom);
    const persistedSandboxNames = get(persistedSandboxNamesAtom);
    if (
      !isSandboxCatalogEntry(entry) &&
      !persistedSandboxIds.has(environmentId) &&
      !persistedSandboxNames.has(environmentId)
    ) {
      return false;
    }

    const sandboxName =
      persistedSandboxNames.get(environmentId) ??
      extractSandboxNameFromCatalogEntry(entry) ??
      formatSandboxDisplayLabel(entry.target.label);
    if (sandboxName !== null && get(wakingSandboxNamesAtom).has(sandboxName)) return false;

    const statusData =
      hostEnvironmentId === null
        ? null
        : selectEnvironmentQueryData(
            get(
              sandboxEnvironment.status({
                environmentId: hostEnvironmentId,
                input: EMPTY_SANDBOX_STATUS_INPUT,
              }),
            ),
          );
    const statusAuthoritative = statusData?.available === true && statusData.error === null;
    const matchedLive =
      statusData?.sandboxes.find(
        (candidate) =>
          candidate.s3EnvironmentId === environmentId ||
          matchSandboxConnectedEnvironment(candidate, new Map([[environmentId, entry]])) ===
            environmentId ||
          (sandboxName !== null && candidate.name === sandboxName),
      ) ?? null;
    if (statusAuthoritative && matchedLive !== null) return false;

    if (isSandboxDeletedErrorMessage(presentation?.connection.error)) return true;
    if (get(persistedDeletedSandboxIdsAtom).has(environmentId)) return true;
    return (
      statusAuthoritative && matchedLive === null && presentation?.connection.phase !== "connecting"
    );
  }).pipe(Atom.withLabel(`sandbox:is-deleted:${environmentId}`)),
);

const NOT_DELETED_SANDBOX_ATOM = Atom.make(false).pipe(Atom.withLabel("sandbox:is-deleted:none"));

export function isDeletedSandboxEnvironment(environmentId: EnvironmentId): boolean {
  return appAtomRegistry.get(isDeletedSandboxEnvironmentAtom(environmentId));
}

export function useIsDeletedSandboxEnvironment(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    environmentId === null
      ? NOT_DELETED_SANDBOX_ATOM
      : isDeletedSandboxEnvironmentAtom(environmentId),
  );
}

export function canWakeSandboxEnvironment(environmentId: EnvironmentId): boolean {
  return resolveWakeableSandboxForEnvironment(environmentId) !== null;
}

export function readDisconnectedSandbox(environmentId: EnvironmentId) {
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  if (!entry || entry.target._tag === "PrimaryConnectionTarget") return null;
  const connection = appAtomRegistry.get(
    environmentPresentations.presentationAtom(environmentId),
  )?.connection;
  if (connection?.phase === "connected" || isDeletedSandboxEnvironment(environmentId)) return null;
  const target = resolveWakeableSandboxForEnvironment(environmentId);
  const name =
    target?.sandboxName ??
    appAtomRegistry.get(persistedSandboxNamesAtom).get(environmentId) ??
    extractSandboxNameFromCatalogEntry(entry);
  if (!name) return null;
  const hostEnvironmentId = target?.hostEnvironmentId ?? null;
  const canWake =
    hostEnvironmentId !== null &&
    canWakeDisconnectedSandbox(connection) &&
    appAtomRegistry.get(sandboxEnsureCommand.permissionAtom(hostEnvironmentId));
  return { name, hostEnvironmentId, canWake, isWaking: target?.sleepState === "waking" };
}

export async function wakeDisconnectedSandbox(environmentId: EnvironmentId, sandboxName: string) {
  const sandbox = readDisconnectedSandbox(environmentId);
  if (
    !sandbox?.canWake ||
    sandbox.name !== sandboxName ||
    sandbox.isWaking ||
    !sandbox.hostEnvironmentId
  )
    return;
  const { hostEnvironmentId } = sandbox;
  try {
    await wakeExistingSandboxEnvironment({
      hostEnvironmentId,
      sandboxName,
      sandboxEnvironmentId: environmentId,
      waitForProviders: false,
    });
  } catch (error) {
    if (isSandboxCancelledError(error)) return;
    toastManager.add(
      stackedThreadToast({
        type: "error",
        title: (await getMessages())(
          msg`Could not wake ${{ sandbox: shownSandboxName(sandboxName) }}`,
        ),
        description: error instanceof Error ? error.message : String(error),
      }),
    );
  }
}

export interface SandboxEnvironmentWakeState {
  readonly isSandbox: boolean;
  readonly sandboxName: string | null;
  readonly sleepState: SandboxSleepState | null;
  readonly canWake: boolean;
  readonly isWaking: boolean;
  readonly wake: () => Promise<void>;
}

/** Reactively resolves sandbox sleep state and a manual wake handler for any environment row. */
export function useSandboxEnvironmentWake(
  environmentId: EnvironmentId | null,
): SandboxEnvironmentWakeState {
  const hostEnvironmentId = useSandboxHostEnvironmentId();
  const catalogEntries = useAtomValue(environmentCatalog.catalogValueAtom).entries;
  const sleepStates = useSandboxSleepStates(hostEnvironmentId);
  const wakingNames = useWakingSandboxNames();
  const sandboxIds = useSandboxEnvironmentIds();
  const persistedSandboxNames = useAtomValue(persistedSandboxNamesAtom);

  const canEnsure = useCanEnsureSandbox(hostEnvironmentId);
  const connection = useAtomValue(environmentPresentations.presentationsAtom, (presentations) =>
    environmentId === null ? undefined : presentations.get(environmentId)?.connection,
  );
  const isKnownSandbox = environmentId !== null && sandboxIds.has(environmentId);
  const catalogEntry = environmentId === null ? undefined : catalogEntries.get(environmentId);
  const sandboxName =
    environmentId === null
      ? null
      : (sleepStates.sandboxNameByEnvironmentId.get(environmentId) ??
        persistedSandboxNames.get(environmentId) ??
        (isKnownSandbox ? formatSandboxDisplayLabel(catalogEntry?.target.label) : null));
  const sleepState =
    environmentId === null ? null : (sleepStates.byEnvironmentId.get(environmentId) ?? null);
  const isSandbox =
    environmentId !== null &&
    catalogEntry !== undefined &&
    catalogEntry.target._tag !== "PrimaryConnectionTarget" &&
    hostEnvironmentId !== environmentId &&
    (isKnownSandbox || sandboxName !== null);
  const isWaking =
    sleepState === "waking" || (sandboxName !== null && wakingNames.has(sandboxName));
  const canWake =
    isSandbox &&
    hostEnvironmentId !== null &&
    sandboxName !== null &&
    sleepState !== "deleted" &&
    canEnsure &&
    canWakeDisconnectedSandbox(connection);

  const wake = async () => {
    if (!canWake || isWaking || environmentId === null || sandboxName === null) return;
    await wakeDisconnectedSandbox(environmentId, sandboxName);
  };

  return {
    isSandbox,
    sandboxName,
    sleepState,
    canWake,
    isWaking,
    wake,
  };
}

interface SandboxWakeWaiter {
  readonly onEvent?: ((event: SandboxEnsureEvent) => void) | undefined;
  readonly onStage?: ((stage: "ensuring" | "connecting", label: string) => void) | undefined;
}

interface InFlightSandboxWake {
  readonly controller: AbortController;
  promise: Promise<void>;
  readonly waiters: Set<SandboxWakeWaiter>;
  lastStage: { readonly stage: "ensuring" | "connecting"; readonly label: string } | null;
}

const inFlightSandboxWakes = new Map<EnvironmentId, InFlightSandboxWake>();

async function ensureRelayCatalogConnection(input: {
  readonly environmentId: EnvironmentId;
  readonly sandboxName: string;
  readonly labelPrefix: string;
  readonly fallbackErrorMessage: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<void> {
  const currentPhase = appAtomRegistry
    .get(environmentPresentations.presentationsAtom)
    .get(input.environmentId)?.connection.phase;
  if (currentPhase === "connected") {
    return;
  }

  const entry = appAtomRegistry
    .get(environmentCatalog.catalogValueAtom)
    .entries.get(input.environmentId);
  const reconnectResult = !entry
    ? await raceWithAbort(
        runAtomCommand(
          appAtomRegistry,
          environmentCatalog.register,
          new RelayConnectionRegistration({
            target: new RelayConnectionTarget({
              environmentId: input.environmentId,
              label: input.sandboxName,
            }),
          }),
          {
            label: `${input.labelPrefix}:register-relay`,
            reportFailure: false,
            reportDefect: true,
          },
        ),
        input.signal,
      )
    : !entry.enabled
      ? await raceWithAbort(
          runAtomCommand(
            appAtomRegistry,
            environmentCatalog.setEnabled,
            { environmentId: input.environmentId, enabled: true },
            { label: `${input.labelPrefix}:enable`, reportFailure: false, reportDefect: true },
          ),
          input.signal,
        )
      : await raceWithAbort(
          runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, input.environmentId, {
            label: `${input.labelPrefix}:retry`,
            reportFailure: false,
            reportDefect: true,
          }),
          input.signal,
        );
  if (reconnectResult._tag !== "Success") {
    if (isAtomCommandInterrupted(reconnectResult) || input.signal?.aborted) {
      throw new SandboxCancelledError({});
    }
    throw new Error(
      thrownErrorMessage(squashAtomCommandFailure(reconnectResult), await getMessages()) ??
        input.fallbackErrorMessage,
    );
  }
}

async function runWakeExistingSandboxEnvironment(input: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly sandboxName: string;
  readonly sandboxProfile?: string | null | undefined;
  readonly sandboxEnvironmentId: EnvironmentId;
  readonly onEvent?: (event: SandboxEnsureEvent) => void;
  readonly onStage?: (stage: "ensuring" | "connecting", label: string) => void;
  readonly signal?: AbortSignal;
}): Promise<void> {
  const { hostEnvironmentId, sandboxName, sandboxEnvironmentId, onEvent, onStage, signal } = input;
  throwIfAborted(signal);
  markSandboxWaking(sandboxName, true);
  try {
    const pendingSleep = inFlightSandboxSleeps.get(sandboxName);
    if (pendingSleep) {
      await raceWithAbort(
        pendingSleep.catch(() => undefined),
        signal,
      );
    }
    const catalogEntries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
    const persistedSandboxNames = appAtomRegistry.get(persistedSandboxNamesAtom);
    const statusData = selectEnvironmentQueryData(
      appAtomRegistry.get(
        sandboxEnvironment.status({
          environmentId: hostEnvironmentId,
          input: EMPTY_SANDBOX_STATUS_INPUT,
        }),
      ),
    );
    const matchedSandbox = statusData
      ? findSandboxEntryForEnvironment({
          environmentId: sandboxEnvironmentId,
          sandboxes: statusData.sandboxes,
          catalogEntries,
          knownSandboxName: persistedSandboxNames.get(sandboxEnvironmentId) ?? sandboxName,
        })
      : null;
    const sandboxProfile =
      input.sandboxProfile ??
      matchedSandbox?.profile ??
      statusData?.sandboxes.find((candidate) => candidate.name === sandboxName)?.profile ??
      null;
    onStage?.(
      "ensuring",
      (await getMessages())(msg`Waking sandbox ${{ sandbox: shownSandboxName(sandboxName) }}…`),
    );
    const ensureEvent = await streamSandboxEnsure({
      environmentId: hostEnvironmentId,
      rpcInput: {
        mode: "existing",
        name: sandboxName,
        ...(sandboxProfile ? { profile: sandboxProfile } : {}),
      },
      ...(onEvent ? { onEvent } : {}),
      ...(signal ? { signal } : {}),
    });
    throwIfAborted(signal);

    onStage?.(
      "connecting",
      (await getMessages())(msg`Reconnecting to ${{ sandbox: shownSandboxName(sandboxName) }}…`),
    );
    throwIfAborted(signal);

    let didRelayWake = false;
    if (ensureEvent.connection?.kind === "relay") {
      await ensureRelayCatalogConnection({
        environmentId:
          (ensureEvent.connection.environmentId as EnvironmentId | undefined) ??
          sandboxEnvironmentId,
        sandboxName,
        labelPrefix: "sandbox:wake",
        fallbackErrorMessage: (await getMessages())(
          msg`Could not reconnect to ${{ sandbox: shownSandboxName(sandboxName) }}.`,
        ),
        signal,
      });
      didRelayWake = true;
    } else {
      const currentPhase = appAtomRegistry
        .get(environmentPresentations.presentationsAtom)
        .get(sandboxEnvironmentId)?.connection.phase;
      if (currentPhase !== "connected") {
        if (ensureEvent.connection?.kind === "pairing") {
          const pairResult = await raceWithAbort(
            runAtomCommand(
              appAtomRegistry,
              connectPairing,
              {
                pairingUrl: ensureEvent.connection.pairingUrl,
                expectedEnvironmentId: sandboxEnvironmentId,
              },
              { label: connectPairing.label, reportFailure: false, reportDefect: true },
            ),
            signal,
          );
          if (pairResult._tag !== "Success") {
            if (isAtomCommandInterrupted(pairResult) || signal?.aborted) {
              throw new SandboxCancelledError({});
            }
            throw new Error(
              thrownErrorMessage(squashAtomCommandFailure(pairResult), await getMessages()) ??
                (await getMessages())(
                  msg`Could not reconnect to ${{ sandbox: shownSandboxName(sandboxName) }}.`,
                ),
            );
          }
        } else {
          const entry = appAtomRegistry
            .get(environmentCatalog.catalogValueAtom)
            .entries.get(sandboxEnvironmentId);
          if (entry) {
            const reconnectResult = !entry.enabled
              ? await raceWithAbort(
                  runAtomCommand(
                    appAtomRegistry,
                    environmentCatalog.setEnabled,
                    { environmentId: sandboxEnvironmentId, enabled: true },
                    { label: "sandbox:wake:enable", reportFailure: false, reportDefect: true },
                  ),
                  signal,
                )
              : await raceWithAbort(
                  runAtomCommand(
                    appAtomRegistry,
                    environmentCatalog.retryNow,
                    sandboxEnvironmentId,
                    { label: "sandbox:wake:retry", reportFailure: false, reportDefect: true },
                  ),
                  signal,
                );
            if (reconnectResult._tag !== "Success") {
              if (isAtomCommandInterrupted(reconnectResult) || signal?.aborted) {
                throw new SandboxCancelledError({});
              }
              throw new Error(
                thrownErrorMessage(
                  squashAtomCommandFailure(reconnectResult),
                  await getMessages(),
                ) ??
                  (await getMessages())(
                    msg`Could not reconnect to ${{ sandbox: shownSandboxName(sandboxName) }}.`,
                  ),
              );
            }
          } else if (
            ensureEvent.connection?.kind === "ssh" &&
            typeof window !== "undefined" &&
            window.desktopBridge
          ) {
            const target = await raceWithAbort(
              window.desktopBridge.resolveSshHost(ensureEvent.connection.sshHost),
              signal,
            );
            throwIfAborted(signal);
            const sshResult = await raceWithAbort(
              runAtomCommand(
                appAtomRegistry,
                connectSshEnvironment,
                { target, label: sandboxName, expectedEnvironmentId: sandboxEnvironmentId },
                { label: connectSshEnvironment.label, reportFailure: false, reportDefect: true },
              ),
              signal,
            );
            if (sshResult._tag !== "Success") {
              if (isAtomCommandInterrupted(sshResult) || signal?.aborted) {
                throw new SandboxCancelledError({});
              }
              throw new Error(
                thrownErrorMessage(squashAtomCommandFailure(sshResult), await getMessages()) ??
                  (await getMessages())(
                    msg`Could not reconnect to ${{ sandbox: shownSandboxName(sandboxName) }}.`,
                  ),
              );
            }
          } else {
            throw new Error(
              (await getMessages())(
                msg`Could not reconnect to ${{ sandbox: shownSandboxName(sandboxName) }}.`,
              ),
            );
          }
        }
      }
    }

    const readyAtom = Atom.make((get) => {
      const presentation = get(environmentPresentations.presentationsAtom).get(
        sandboxEnvironmentId,
      );
      const status = get(environmentShell.statusAtom(sandboxEnvironmentId));
      const snapshot = get(environmentShell.stateValueAtom(sandboxEnvironmentId)).snapshot;
      const config = get(serverEnvironment.configValueAtom(sandboxEnvironmentId));
      const sessionResult = get(environmentSession.sessionStateAtom(sandboxEnvironmentId));
      return (
        presentation?.connection.phase === "connected" &&
        status === "live" &&
        Option.isSome(snapshot) &&
        config !== null &&
        sessionHasScope(sessionResult, AuthOrchestrationOperateScope)
      );
    }).pipe(Atom.withLabel(`sandbox:wake-ready:${sandboxEnvironmentId}`));

    const becameReady = await raceWithAbort(
      waitForAtomValue({
        registry: appAtomRegistry,
        atom: readyAtom,
        predicate: Boolean,
        timeoutMs: SANDBOX_ENV_READY_TIMEOUT_MS,
      }),
      signal,
    );
    if (!becameReady) {
      throw new Error(
        (await getMessages())(
          msg`Timed out waiting for ${{ sandbox: shownSandboxName(sandboxName) }} to wake and reconnect.`,
        ),
      );
    }

    recordSandboxEnvironmentId(sandboxEnvironmentId, sandboxName);
    if (didRelayWake) {
      void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined, {
        label: "sandbox:wake:relay-discovery-refresh",
        reportFailure: false,
        reportDefect: false,
      }).catch(() => undefined);
    }
    invalidateSandboxStatus(hostEnvironmentId, true);
  } finally {
    markSandboxWaking(sandboxName, false);
  }
}

/**
 * Wakes an existing sleeping sandbox via `sbx ensure` and reconnects its registered client
 * environment until the orchestration session is operable again. Concurrent callers for the
 * same sandbox environment share the in-flight wake.
 */
export async function wakeExistingSandboxEnvironment(input: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly sandboxName: string;
  readonly sandboxProfile?: string | null | undefined;
  readonly sandboxEnvironmentId: EnvironmentId;
  readonly waitForProviders?: boolean | undefined;
  readonly onEvent?: (event: SandboxEnsureEvent) => void;
  readonly onStage?: (stage: "ensuring" | "connecting", label: string) => void;
  readonly signal?: AbortSignal;
}): Promise<void> {
  throwIfAborted(input.signal);
  const waiter: SandboxWakeWaiter = {
    onEvent: input.onEvent,
    onStage: input.onStage,
  };
  let activeWake = inFlightSandboxWakes.get(input.sandboxEnvironmentId);
  if (activeWake) {
    activeWake.waiters.add(waiter);
    if (activeWake.lastStage) {
      waiter.onStage?.(activeWake.lastStage.stage, activeWake.lastStage.label);
    }
  } else {
    const controller = new AbortController();
    const waiters = new Set<SandboxWakeWaiter>([waiter]);
    const record: InFlightSandboxWake = {
      controller,
      waiters,
      lastStage: null,
      promise: Promise.resolve(),
    };
    record.promise = runWakeExistingSandboxEnvironment({
      hostEnvironmentId: input.hostEnvironmentId,
      sandboxName: input.sandboxName,
      sandboxProfile: input.sandboxProfile,
      sandboxEnvironmentId: input.sandboxEnvironmentId,
      signal: controller.signal,
      onEvent: (event) => {
        for (const listener of waiters) {
          listener.onEvent?.(event);
        }
      },
      onStage: (stage, label) => {
        record.lastStage = { stage, label };
        for (const listener of waiters) {
          listener.onStage?.(stage, label);
        }
      },
    }).finally(() => {
      if (inFlightSandboxWakes.get(input.sandboxEnvironmentId) === record) {
        inFlightSandboxWakes.delete(input.sandboxEnvironmentId);
      }
    });
    activeWake = record;
    inFlightSandboxWakes.set(input.sandboxEnvironmentId, activeWake);
  }

  try {
    await raceWithAbort(activeWake.promise, input.signal);
    if (input.waitForProviders !== false) {
      await waitForSandboxProvidersSettled(input.sandboxEnvironmentId, input.signal).catch(
        (error) => {
          if (isSandboxCancelledError(error) || input.signal?.aborted) {
            throw error;
          }
          return [];
        },
      );
    }
  } finally {
    activeWake.waiters.delete(waiter);
    if (activeWake.waiters.size === 0 && input.signal?.aborted) {
      activeWake.controller.abort();
    }
  }
}

export async function waitForSandboxProvidersSettled(
  environmentId: EnvironmentId,
  signal?: AbortSignal,
  preferred?: {
    readonly preferredSelection?: ModelSelection;
    readonly preferredDriver?: ProviderDriverKind;
  },
): Promise<ReadonlyArray<ServerProvider>> {
  const providersAtom = Atom.make(
    (get) => get(serverEnvironment.configValueAtom(environmentId))?.providers ?? [],
  ).pipe(Atom.withLabel(`sandbox:providers-settled:${environmentId}`));

  await raceWithAbort(
    waitForAtomValue({
      registry: appAtomRegistry,
      atom: providersAtom,
      predicate: (providers) => areSandboxProvidersSettled(providers, preferred),
      timeoutMs: SANDBOX_PROVIDER_SETTLE_TIMEOUT_MS,
    }),
    signal,
  );
  return readEnvironmentProviders(environmentId) ?? [];
}

export interface PreparedSandboxWorkspace {
  readonly environmentId: EnvironmentId;
  readonly project: EnvironmentProject;
  readonly sandboxName: string;
  readonly sandboxWorkdir: string;
}

export async function tryReuseConnectedSandboxWorkspace(input: {
  readonly sandboxName: string;
  readonly s3EnvironmentId?: EnvironmentId | null;
  readonly sshHost?: string | null;
  readonly sourceEnvironmentId?: EnvironmentId | null;
  readonly sourceProject?: EnvironmentProject | null;
  readonly repoUrl?: string | undefined;
  readonly signal?: AbortSignal;
}): Promise<PreparedSandboxWorkspace | null> {
  const catalogEntries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  const statusData = input.sourceEnvironmentId
    ? selectEnvironmentQueryData(
        appAtomRegistry.get(
          sandboxEnvironment.status({
            environmentId: input.sourceEnvironmentId,
            input: EMPTY_SANDBOX_STATUS_INPUT,
          }),
        ),
      )
    : null;
  const cachedSandbox =
    statusData?.sandboxes.find((candidate) => candidate.name === input.sandboxName) ?? null;
  const sshHost =
    input.sshHost === undefined
      ? (cachedSandbox?.sshHost ?? `sbx-${input.sandboxName}`)
      : input.sshHost;
  const s3EnvironmentId = input.s3EnvironmentId ?? cachedSandbox?.s3EnvironmentId ?? null;
  let environmentId = matchSandboxConnectedEnvironment(
    {
      name: input.sandboxName,
      sshHost,
      s3EnvironmentId,
      profile: cachedSandbox?.profile ?? null,
    },
    catalogEntries,
  );
  if (environmentId === null) {
    for (const [candidateEnvId, persistedName] of appAtomRegistry.get(persistedSandboxNamesAtom)) {
      if (persistedName !== input.sandboxName) continue;
      const entry = catalogEntries.get(candidateEnvId);
      if (
        entry &&
        entry.target._tag !== "PrimaryConnectionTarget" &&
        entry.enabled &&
        entry.unsupportedReason === undefined
      ) {
        environmentId = candidateEnvId;
        break;
      }
    }
  }
  if (environmentId === null) return null;

  const isLive =
    appAtomRegistry.get(environmentShell.statusAtom(environmentId)) === "live" &&
    Option.isSome(appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)).snapshot) &&
    appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)) !== null;
  if (!isLive) return null;

  recordSandboxEnvironmentId(environmentId, input.sandboxName);

  const liveProjects = readProjects().filter(
    (project) =>
      project.environmentId === environmentId && project.archivedAt == null && !project.isScratch,
  );
  if (liveProjects.length === 0) return null;

  const groupingSettings = selectProjectGroupingSettings(getClientSettings());
  const sourceLogicalKey = input.sourceProject
    ? deriveLogicalProjectKeyFromSettings(input.sourceProject, groupingSettings)
    : null;
  const targetRepoUrl =
    input.repoUrl ??
    input.sourceProject?.repositoryIdentity?.origin?.remoteUrl ??
    input.sourceProject?.repositoryIdentity?.locator.remoteUrl ??
    input.sourceProject?.repositoryIdentity?.webUrl;

  const matchedProject =
    (sourceLogicalKey
      ? liveProjects.find(
          (candidate) =>
            deriveLogicalProjectKeyFromSettings(candidate, groupingSettings) === sourceLogicalKey,
        )
      : undefined) ??
    (targetRepoUrl
      ? liveProjects.find((candidate) => {
          const candidateRepo =
            candidate.repositoryIdentity?.origin?.remoteUrl ??
            candidate.repositoryIdentity?.locator.remoteUrl ??
            candidate.repositoryIdentity?.webUrl;
          return repoMatchesSandbox(candidateRepo, targetRepoUrl);
        })
      : undefined) ??
    liveProjects.find((candidate) => candidate.workspaceRoot.startsWith("/work")) ??
    liveProjects[0];

  if (!matchedProject) return null;

  await raceWithAbort(
    linkSandboxProjectToSourceProject({
      sourceProject: input.sourceProject,
      environmentId,
      workspaceRoot: matchedProject.workspaceRoot,
    }),
    input.signal,
  );

  return {
    environmentId,
    project: matchedProject,
    sandboxName: input.sandboxName,
    sandboxWorkdir: matchedProject.workspaceRoot,
  };
}

export async function connectAndPrepareSandboxEnvironment(
  input: ConnectSandboxEnvironmentInput,
): Promise<PreparedSandboxWorkspace> {
  const { connection, sandboxName, signal, onStage } = input;
  throwIfAborted(signal);

  onStage?.(
    "connecting",
    (await getMessages())(msg`Connecting to ${{ sandbox: shownSandboxName(sandboxName) }}…`),
  );

  let environmentId = findReusableEnvironmentForConnection(connection, sandboxName);
  let didRelayConnect = false;
  if (environmentId === null) {
    if (connection.kind === "relay") {
      // Made by a control plane and linked to this S3 account: reached through S3 Connect.
      const targetEnvironmentId = connection.environmentId as EnvironmentId;
      await ensureRelayCatalogConnection({
        environmentId: targetEnvironmentId,
        sandboxName,
        labelPrefix: "sandbox:connect-relay",
        fallbackErrorMessage: (await getMessages())(
          msg("Could not connect to the sandbox through S3 Connect."),
        ),
        signal,
      });
      environmentId = targetEnvironmentId;
      didRelayConnect = true;
    } else if (connection.kind === "pairing") {
      const pairResult = await raceWithAbort(
        runAtomCommand(
          appAtomRegistry,
          connectPairing,
          { pairingUrl: connection.pairingUrl },
          { label: connectPairing.label, reportFailure: false, reportDefect: true },
        ),
        signal,
      );
      if (pairResult._tag !== "Success") {
        if (isAtomCommandInterrupted(pairResult) || signal?.aborted) {
          throw new SandboxCancelledError({});
        }
        throw new Error(
          thrownErrorMessage(squashAtomCommandFailure(pairResult), await getMessages()) ??
            (await getMessages())(msg("Could not pair with sandbox S3 server.")),
        );
      }
      environmentId = pairResult.value;
    } else {
      const bridge = typeof window === "undefined" ? undefined : window.desktopBridge;
      if (!bridge) {
        throw new Error(
          (await getMessages())(
            msg("Direct SSH sandbox connections require the S3 desktop app or host SSH bridge."),
          ),
        );
      }
      const target = await raceWithAbort(bridge.resolveSshHost(connection.sshHost), signal);
      throwIfAborted(signal);
      const sshResult = await raceWithAbort(
        runAtomCommand(
          appAtomRegistry,
          connectSshEnvironment,
          { target, label: sandboxName },
          { label: connectSshEnvironment.label, reportFailure: false, reportDefect: true },
        ),
        signal,
      );
      if (sshResult._tag !== "Success") {
        if (isAtomCommandInterrupted(sshResult) || signal?.aborted) {
          throw new SandboxCancelledError({});
        }
        throw new Error(
          thrownErrorMessage(squashAtomCommandFailure(sshResult), await getMessages()) ??
            (await getMessages())(msg("Could not connect to sandbox over SSH.")),
        );
      }
      environmentId = sshResult.value;
    }
  }

  recordSandboxEnvironmentId(environmentId, sandboxName);
  throwIfAborted(signal);

  const readyAtom = Atom.make((get) => {
    const status = get(environmentShell.statusAtom(environmentId));
    const snapshot = get(environmentShell.stateValueAtom(environmentId)).snapshot;
    const config = get(serverEnvironment.configValueAtom(environmentId));
    const sessionResult = get(environmentSession.sessionStateAtom(environmentId));
    return (
      status === "live" &&
      Option.isSome(snapshot) &&
      config !== null &&
      sessionHasScope(sessionResult, AuthOrchestrationOperateScope)
    );
  }).pipe(Atom.withLabel(`sandbox:env-ready:${environmentId}`));

  const becameReady = await raceWithAbort(
    waitForAtomValue({
      registry: appAtomRegistry,
      atom: readyAtom,
      predicate: Boolean,
      timeoutMs: SANDBOX_ENV_READY_TIMEOUT_MS,
    }),
    signal,
  );
  if (!becameReady) {
    throw new Error(
      (await getMessages())(
        msg`Timed out waiting for ${{ sandbox: shownSandboxName(sandboxName) }} to finish syncing with S3 Code.`,
      ),
    );
  }
  if (didRelayConnect) {
    void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined, {
      label: "sandbox:relay-discovery-refresh",
      reportFailure: false,
      reportDefect: false,
    }).catch(() => undefined);
  }

  throwIfAborted(signal);
  onStage?.(
    "opening_project",
    (await getMessages())(msg`Opening workspace in ${{ sandbox: shownSandboxName(sandboxName) }}…`),
  );

  const normalizedWorkdir = normalizeWorkspaceRoot(connection.sandboxWorkdir);
  const existingProject = readProjects().find(
    (project) =>
      project.environmentId === environmentId &&
      normalizeWorkspaceRoot(project.workspaceRoot) === normalizedWorkdir,
  );
  if (existingProject) {
    await raceWithAbort(
      linkSandboxProjectToSourceProject({
        sourceProject: input.sourceProject,
        environmentId,
        workspaceRoot: existingProject.workspaceRoot,
      }),
      signal,
    );
    if (input.sourceEnvironmentId) {
      invalidateSandboxStatus(input.sourceEnvironmentId, false);
    }
    return {
      environmentId,
      project: existingProject,
      sandboxName,
      sandboxWorkdir: connection.sandboxWorkdir,
    };
  }

  const projectId = newProjectId();
  const title = projectTitleFromWorkdir(
    connection.sandboxWorkdir,
    input.sourceProject?.title ?? sandboxName,
  );
  const [, createResult] = await Promise.all([
    raceWithAbort(
      linkSandboxProjectToSourceProject({
        sourceProject: input.sourceProject,
        environmentId,
        workspaceRoot: connection.sandboxWorkdir,
      }),
      signal,
    ),
    raceWithAbort(
      runAtomCommand(
        appAtomRegistry,
        projectEnvironment.create,
        {
          environmentId,
          input: {
            projectId,
            title,
            workspaceRoot: connection.sandboxWorkdir,
            createWorkspaceRootIfMissing: false,
            defaultModelSelection: null,
          },
        },
        {
          label: projectEnvironment.create.label,
          reportFailure: false,
          reportDefect: true,
        },
      ),
      signal,
    ),
  ]);

  if (createResult._tag !== "Success") {
    const raceWinner = readProjects().find(
      (project) =>
        project.environmentId === environmentId &&
        normalizeWorkspaceRoot(project.workspaceRoot) === normalizedWorkdir,
    );
    if (raceWinner) {
      if (input.sourceEnvironmentId) {
        invalidateSandboxStatus(input.sourceEnvironmentId, false);
      }
      return {
        environmentId,
        project: raceWinner,
        sandboxName,
        sandboxWorkdir: connection.sandboxWorkdir,
      };
    }
    throw new Error(
      thrownErrorMessage(squashAtomCommandFailure(createResult), await getMessages()) ??
        (await getMessages())(msg("Could not open workspace inside sandbox.")),
    );
  }

  const project = await raceWithAbort(
    waitForProject(scopeProjectRef(environmentId, projectId), SANDBOX_PROJECT_WAIT_TIMEOUT_MS),
    signal,
  );

  if (input.sourceEnvironmentId) {
    invalidateSandboxStatus(input.sourceEnvironmentId, false);
  }

  return {
    environmentId,
    project,
    sandboxName,
    sandboxWorkdir: connection.sandboxWorkdir,
  };
}

function isAsleepSandboxEnvironment(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(sandboxSleepStatesAtom).byEnvironmentId.get(environmentId) === "asleep"
  );
}

const asleepSandboxIdsAtom = Atom.make((get): string => {
  const sleepStates = get(sandboxSleepStatesAtom).byEnvironmentId;
  const ids: Array<EnvironmentId> = [];
  for (const [environmentId, state] of sleepStates) {
    if (state === "asleep") ids.push(environmentId);
  }
  ids.sort();
  return ids.join("\n");
}).pipe(Atom.withLabel("sandbox:asleep-ids"));

function sandboxConnectionPruneOptions() {
  const hostEnvironmentId = appAtomRegistry.get(sandboxHostEnvironmentIdAtom);
  return {
    retentionDays: getClientSettings().sandboxConnectionRetentionDays,
    sandboxIds: appAtomRegistry.get(persistedSandboxIdsAtom),
    isGone: isDeletedSandboxEnvironment,
    isAsleep: isAsleepSandboxEnvironment,
    hasLocalThreads: (environmentId: EnvironmentId) => localThreadCount(environmentId) > 0,
    ...(hostEnvironmentId === null ? {} : { keep: new Set([hostEnvironmentId]) }),
  };
}

/** Removes deleted and old sandbox connections now, pausing deleted ones that hold threads. */
function pruneSandboxConnectionsNow(): void {
  void runAtomCommand(
    appAtomRegistry,
    environmentCatalog.pruneStaleSandboxConnections,
    sandboxConnectionPruneOptions(),
    { reportFailure: false, reportDefect: false },
  );
}

/** Removes this device's sandbox connections older than the setting, for the page's life. */
export function startOldSandboxConnectionPruning(): () => void {
  let retentionDays = getClientSettings().sandboxConnectionRetentionDays;
  let asleepIds = appAtomRegistry.get(asleepSandboxIdsAtom);
  return startSandboxConnectionPruning({
    registry: appAtomRegistry,
    command: environmentCatalog.pruneStaleSandboxConnections,
    options: sandboxConnectionPruneOptions,
    subscribe: (onChange) => {
      const stopSettings = subscribeClientSettings(() => {
        const next = getClientSettings().sandboxConnectionRetentionDays;
        if (next === retentionDays) return;
        retentionDays = next;
        onChange();
      });
      const stopAsleep = appAtomRegistry.subscribe(asleepSandboxIdsAtom, (next) => {
        if (next === asleepIds) return;
        asleepIds = next;
        onChange();
      });
      return () => {
        stopSettings();
        stopAsleep();
      };
    },
  });
}
