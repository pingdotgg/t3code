import {
  type ConnectionCatalogEntry,
  RelayConnectionRegistration,
  RelayConnectionTarget,
} from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { buildProjectCreateCommand } from "@t3tools/client-runtime/operations/projects";
import {
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
  type AtomCommand,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import { matchSandboxModel } from "@t3tools/client-runtime/multiple-models";
import { startSandboxConnectionPruning } from "@t3tools/client-runtime/state/connections";
import {
  createSandboxEnvironmentAtoms,
  normalizeSandboxControlPlaneUrl,
} from "@t3tools/client-runtime/state/sandbox";
import {
  collectMatchedSandboxEnvironmentIds,
  findCatalogEnvironmentForSandboxConnection,
  findSandboxEntryForEnvironment,
  isSandboxCatalogEntry,
  isSandboxDeletedErrorMessage,
  matchSandboxConnectedEnvironment,
} from "@t3tools/client-runtime/state/sandbox-logic";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import { CommandId, type EnvironmentId, ProjectId } from "@t3tools/contracts/baseSchemas";
import { DEFAULT_SANDBOX_CONNECTION_RETENTION_DAYS } from "@t3tools/contracts/settings";
import { type ModelSelection } from "@t3tools/contracts/modelSelection";
import { type ProviderDriverKind } from "@t3tools/contracts/providerInstance";
import {
  type SandboxActionResult,
  type SandboxAddTeamMemberInput,
  type SandboxConnectionInfo,
  type SandboxControlPlane,
  type SandboxControlPlaneSignInState,
  type SandboxCreateProfileInput,
  type SandboxEnsureEvent,
  type SandboxEnsureInput,
  type SandboxEntry,
  SandboxOperationError,
  type SandboxProfileSettingsResult,
  type SandboxRemoveInput,
  type SandboxRemoveProfileInput,
  type SandboxRemoveTeamMemberInput,
  type SandboxSetProfileSettingInput,
  type SandboxSleepInput,
  type SandboxSleepThreadSnapshot,
  type SandboxStatusInput,
  type SandboxStatusResult,
  type SandboxTeamResult,
} from "@t3tools/contracts/sandbox";
import type { ControlPlaneFetch } from "@t3tools/shared/sandbox/controlPlane";
import * as ControlPlaneSandboxes from "@t3tools/shared/sandbox/controlPlaneSandboxes";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import type * as AtomRegistry from "effect/reactivity/AtomRegistry";
import { useAtomValue } from "@effect/atom-react";
import { fetch as expoFetch, type FetchRequestInit } from "expo/fetch";
import { type M, getMessages, msg } from "gt-react-native";

import { environmentCatalog } from "../connection/catalog";
import { connectPairingUrl } from "../connection/onboarding";
import { connectionAtomRuntime } from "../connection/runtime";
import { uuidv4 } from "../lib/uuid";
import { appAtomRegistry } from "./atom-registry";
import { waitForProject } from "./entities";
import { mobilePreferencesAtom, sandboxDisplayName, saveMobilePreferences } from "./preferences";
import { tryOpenExternalUrl } from "../lib/openExternalUrl";
import { createSandboxOperations, sandboxOperationAtom } from "./sandbox-operation";
import { controlPlaneSignIns } from "./sandboxControlPlaneSignIn";
import { environmentProjects, projectEnvironment } from "./projects";
import { relayEnvironmentDiscovery } from "./relay";
import { environmentPresentations } from "./presentation";
import { isControlPlaneSandboxHost } from "./sandbox-host";
import { serverEnvironment } from "./server";
import { environmentSession, sessionHasScope } from "./session";
import { environmentShell } from "./shell";
import { environmentThreadShells } from "./threads";

const SANDBOX_ENV_READY_TIMEOUT_MS = 30_000;
const SANDBOX_PROJECT_WAIT_TIMEOUT_MS = 15_000;
const CONNECT_ALL_CONCURRENCY = 3;

function savedPreferences() {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  return AsyncResult.isSuccess(preferences) ? preferences.value : {};
}

/** The control plane's address as saved: what the direct atoms are read again for. */
const controlPlaneUrlAtom = Atom.make((get) => {
  const preferences = get(mobilePreferencesAtom);
  return normalizeSandboxControlPlaneUrl(
    AsyncResult.isSuccess(preferences) ? preferences.value.sandboxControlPlaneUrl : undefined,
  );
}).pipe(Atom.withLabel("sandbox:control-plane-url"));

const controlPlaneAccountRevisionAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("sandbox:control-plane-account-revision"),
);

/** Whether this device is signed in to the control plane set in Settings, and as whom. */
export const controlPlaneAccountAtom = Atom.make((get) => {
  get(controlPlaneAccountRevisionAtom);
  const url = get(controlPlaneUrlAtom);
  return Effect.promise((): Promise<SandboxControlPlaneSignInState | null> =>
    url === null ? Promise.resolve(null) : controlPlaneSignIns.state(url).catch(() => null),
  );
}).pipe(Atom.keepAlive, Atom.withLabel("sandbox:control-plane-account"));

/** Whether this device is signed in to the control plane set in Settings. */
export const controlPlaneSignedInAtom = Atom.make((get) => {
  const account = get(controlPlaneAccountAtom);
  return AsyncResult.isSuccess(account) && account.value?.signedIn === true;
}).pipe(Atom.keepAlive, Atom.withLabel("sandbox:control-plane-signed-in"));

function controlPlaneAccountChanged(): void {
  appAtomRegistry.update(controlPlaneAccountRevisionAtom, (revision) => revision + 1);
  // What was read without a sign-in, or as another person, is not this one's.
  invalidateDirectSandboxStatus();
}

/**
 * Signs this device in to the control plane set in Settings, at the issuer it names: `onCode`
 * gets the code to check, the issuer's page is opened, and this waits until it is approved.
 */
export async function signInToControlPlane(options: {
  readonly onCode: (code: string, verificationUri: string) => void;
  readonly signal?: AbortSignal;
}): Promise<SandboxControlPlaneSignInState> {
  const url = normalizeSandboxControlPlaneUrl(savedPreferences().sandboxControlPlaneUrl);
  if (url === null) {
    const m = await getMessages();
    throw new SandboxOperationError({
      message: m(msg("Set a control plane in Settings → Sandboxes first.")),
    });
  }
  const pending = await controlPlaneSignIns.start(url);
  options.onCode(pending.userCode, pending.verificationUri);
  await tryOpenExternalUrl(pending.verificationUri, "provider-auth");
  const state = await controlPlaneSignIns.finish(pending, options.signal);
  controlPlaneAccountChanged();
  void syncControlPlaneS3ConnectAccount();
  return state;
}

let s3ConnectAccountEmail: string | null = null;

/** The signed-in S3 Connect account's email: set by the S3 account service, null when signed out. */
export function setS3ConnectAccountEmail(email: string | null): void {
  s3ConnectAccountEmail = email;
}

/**
 * Sets the S3 Connect account in each of the control plane's profiles to the signed-in S3
 * account's email, where it is the person's own to set, so the sandboxes they make appear in
 * their S3 Connect. Only with this device's own sign-in to the control plane; quiet otherwise.
 */
export async function syncControlPlaneS3ConnectAccount(): Promise<void> {
  const email = s3ConnectAccountEmail;
  const url = normalizeSandboxControlPlaneUrl(savedPreferences().sandboxControlPlaneUrl);
  if (email === null || url === null) return;
  try {
    const controlPlane = await controlPlaneSignIns.controlPlane(url);
    if (!controlPlane) return;
    await ControlPlaneSandboxes.syncS3ConnectAccountDirect(controlPlane, email, {
      fetch: controlPlaneFetch,
    });
  } catch (cause) {
    console.warn("Could not set the S3 Connect account on the control plane.", cause);
  }
}

export async function signOutOfControlPlane(): Promise<void> {
  const url = normalizeSandboxControlPlaneUrl(savedPreferences().sandboxControlPlaneUrl);
  if (url !== null) await controlPlaneSignIns.signOut(url);
  controlPlaneAccountChanged();
}

/**
 * What a sandbox request to a host's server carries to use the control plane set in Settings:
 * this device's sign-in, or (without one) only the address, for the server's own sign-in.
 */
const deletedSandboxOverridesAtom = Atom.make<ReadonlyMap<EnvironmentId, boolean>>(new Map()).pipe(
  Atom.keepAlive,
  Atom.withLabel("sandbox:deleted-overrides"),
);

function setDeletedSandboxOverrides(
  environmentIds: ReadonlyArray<EnvironmentId>,
  deleted: boolean,
): void {
  if (environmentIds.length === 0) return;
  appAtomRegistry.update(deletedSandboxOverridesAtom, (current) => {
    let next: Map<EnvironmentId, boolean> | null = null;
    for (const id of environmentIds) {
      if (current.get(id) === deleted) continue;
      next ??= new Map(current);
      next.set(id, deleted);
    }
    return next ?? current;
  });
}

async function recordDeletedSandboxEnvironmentIds(
  environmentIds: ReadonlyArray<EnvironmentId>,
): Promise<void> {
  const unique = [...new Set(environmentIds)];
  if (unique.length === 0) return;
  setDeletedSandboxOverrides(unique, true);
  const saved = savedPreferences().deletedSandboxEnvironmentIds ?? [];
  const savedSet = new Set(saved);
  if (unique.every((id) => savedSet.has(id))) return;
  await runAtomCommand(
    appAtomRegistry,
    saveMobilePreferences,
    {
      transform: (current) => ({
        deletedSandboxEnvironmentIds: [
          ...new Set([...(current.deletedSandboxEnvironmentIds ?? []), ...unique]),
        ],
      }),
    },
    { label: "sandbox:record-deleted-environments", reportFailure: false, reportDefect: false },
  );
}

async function pruneDeletedSandboxEnvironmentIds(
  environmentIds: ReadonlyArray<EnvironmentId>,
): Promise<void> {
  const unique = [...new Set(environmentIds)];
  if (unique.length === 0) return;
  setDeletedSandboxOverrides(unique, false);
  const removeSet = new Set<string>(unique);
  const saved = savedPreferences().deletedSandboxEnvironmentIds ?? [];
  if (!saved.some((id) => removeSet.has(id))) return;
  await runAtomCommand(
    appAtomRegistry,
    saveMobilePreferences,
    {
      transform: (current) => ({
        deletedSandboxEnvironmentIds: (current.deletedSandboxEnvironmentIds ?? []).filter(
          (id) => !removeSet.has(id),
        ),
      }),
    },
    { label: "sandbox:prune-deleted-environments", reportFailure: false, reportDefect: false },
  );
}

export const liveSandboxNamesByEnvironmentIdAtom = Atom.make<ReadonlyMap<EnvironmentId, string>>(
  new Map(),
).pipe(Atom.keepAlive, Atom.withLabel("sandbox:live-names"));

export const liveSandboxProfilesByEnvironmentIdAtom = Atom.make<ReadonlyMap<EnvironmentId, string>>(
  new Map(),
).pipe(Atom.keepAlive, Atom.withLabel("sandbox:live-profiles"));

export const liveSandboxSleepStatusByEnvironmentIdAtom = Atom.make<
  ReadonlyMap<EnvironmentId, SandboxEntry["status"]>
>(new Map()).pipe(Atom.keepAlive, Atom.withLabel("sandbox:live-sleep-status"));

export const liveSandboxSleepThreadsByEnvironmentIdAtom = Atom.make<
  ReadonlyMap<EnvironmentId, ReadonlyMap<string, SandboxSleepThreadSnapshot>>
>(new Map()).pipe(Atom.keepAlive, Atom.withLabel("sandbox:live-sleep-threads"));

function sameSleepThreadsMap(
  left: ReadonlyMap<EnvironmentId, ReadonlyMap<string, SandboxSleepThreadSnapshot>>,
  right: ReadonlyMap<EnvironmentId, ReadonlyMap<string, SandboxSleepThreadSnapshot>>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [envId, leftThreads] of left) {
    const rightThreads = right.get(envId);
    if (!rightThreads || leftThreads.size !== rightThreads.size) return false;
    for (const [threadId, leftThread] of leftThreads) {
      const rightThread = rightThreads.get(threadId);
      if (
        !rightThread ||
        leftThread.status !== rightThread.status ||
        leftThread.updatedAt !== rightThread.updatedAt
      ) {
        return false;
      }
    }
  }
  return true;
}

function sameStringMap(
  left: ReadonlyMap<EnvironmentId, string>,
  right: ReadonlyMap<EnvironmentId, string>,
): boolean {
  if (left.size !== right.size) return false;
  for (const [key, value] of left) {
    if (right.get(key) !== value) return false;
  }
  return true;
}

function setLiveSandboxName(environmentId: EnvironmentId, sandboxName: string): void {
  const current = appAtomRegistry.get(liveSandboxNamesByEnvironmentIdAtom);
  if (current.get(environmentId) === sandboxName) return;
  const next = new Map(current);
  next.set(environmentId, sandboxName);
  appAtomRegistry.set(liveSandboxNamesByEnvironmentIdAtom, next);
}

function reconcileSandboxStatus(status: SandboxStatusResult): void {
  if (!status.available || status.error !== null) return;
  if (!environmentCatalog.catalogValueAtom) return;
  const entries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  const sandboxEnvironments = savedPreferences().sandboxEnvironments ?? {};
  const liveIds = new Set<EnvironmentId>(
    collectMatchedSandboxEnvironmentIds({ sandboxes: status.sandboxes, catalogEntries: entries }),
  );
  const nextLiveNames = new Map<EnvironmentId, string>();
  const nextLiveProfiles = new Map<EnvironmentId, string>();
  const nextLiveSleepStatuses = new Map<EnvironmentId, SandboxEntry["status"]>();
  const nextLiveSleepThreads = new Map<
    EnvironmentId,
    ReadonlyMap<string, SandboxSleepThreadSnapshot>
  >();
  const recordSandboxEntry = (id: EnvironmentId, sandbox: SandboxEntry) => {
    liveIds.add(id);
    nextLiveNames.set(id, sandbox.name);
    if (sandbox.profile) nextLiveProfiles.set(id, sandbox.profile);
    nextLiveSleepStatuses.set(id, sandbox.status);
    if (sandbox.status === "asleep" && sandbox.sleepThreads && sandbox.sleepThreads.length > 0) {
      nextLiveSleepThreads.set(id, new Map(sandbox.sleepThreads.map((t) => [t.threadId, t])));
    }
  };
  for (const sandbox of status.sandboxes) {
    const id = findSandboxEnvironmentId({ sandbox, entries, sandboxEnvironments });
    if (id !== null && entries.get(id)?.target._tag !== "PrimaryConnectionTarget") {
      recordSandboxEntry(id, sandbox);
    }
  }
  for (const [environmentId, entry] of entries) {
    if (entry.target._tag === "PrimaryConnectionTarget") continue;
    const matched = findSandboxEntryForEnvironment({
      environmentId,
      sandboxes: status.sandboxes,
      catalogEntries: entries,
      knownSandboxName: sandboxEnvironments[environmentId],
    });
    if (matched) {
      recordSandboxEntry(environmentId, matched);
    }
  }
  if (!sameStringMap(appAtomRegistry.get(liveSandboxNamesByEnvironmentIdAtom), nextLiveNames)) {
    appAtomRegistry.set(liveSandboxNamesByEnvironmentIdAtom, nextLiveNames);
  }
  if (
    !sameStringMap(appAtomRegistry.get(liveSandboxProfilesByEnvironmentIdAtom), nextLiveProfiles)
  ) {
    appAtomRegistry.set(liveSandboxProfilesByEnvironmentIdAtom, nextLiveProfiles);
  }
  if (
    !sameStringMap(
      appAtomRegistry.get(liveSandboxSleepStatusByEnvironmentIdAtom),
      nextLiveSleepStatuses,
    )
  ) {
    appAtomRegistry.set(liveSandboxSleepStatusByEnvironmentIdAtom, nextLiveSleepStatuses);
  }
  if (
    !sameSleepThreadsMap(
      appAtomRegistry.get(liveSandboxSleepThreadsByEnvironmentIdAtom),
      nextLiveSleepThreads,
    )
  ) {
    appAtomRegistry.set(liveSandboxSleepThreadsByEnvironmentIdAtom, nextLiveSleepThreads);
  }
  const newlyDiscovered = [...nextLiveNames.entries()].filter(
    ([id, name]) => sandboxEnvironments[id] !== name,
  );
  if (newlyDiscovered.length > 0) {
    void rememberSandboxEnvironments(newlyDiscovered);
  }
  const pruneIds: EnvironmentId[] = [];
  const recordIds: EnvironmentId[] = [];
  for (const [environmentId, entry] of entries) {
    if (entry.target._tag === "PrimaryConnectionTarget") continue;
    if (liveIds.has(environmentId)) {
      pruneIds.push(environmentId);
      continue;
    }
    if (!isSandboxCatalogEntry(entry) && !(environmentId in sandboxEnvironments)) continue;
    const presentation = environmentPresentations.presentationAtom
      ? appAtomRegistry.get(environmentPresentations.presentationAtom(environmentId))
      : null;
    if (
      presentation?.connection.phase !== "connected" &&
      presentation?.connection.phase !== "connecting"
    ) {
      recordIds.push(environmentId);
    }
  }
  void pruneDeletedSandboxEnvironmentIds(pruneIds);
  // A deleted sandbox never connects: without threads held here it is dropped, and with them it
  // stays, paused, so its chats remain readable without retrying.
  const forgettableIds = recordIds.filter(
    (id) => entries.get(id)?.enabled !== true || localThreadCount(id) === 0,
  );
  const retainedIds = recordIds.filter((id) => !forgettableIds.includes(id));
  void forgetDeletedSandboxEnvironments(forgettableIds);
  void recordDeletedSandboxEnvironmentIds(retainedIds).then(() => {
    if (retainedIds.length > 0) pruneSandboxConnectionsNow();
  });
}

async function controlPlaneForRequest(): Promise<SandboxControlPlane | undefined> {
  const url = normalizeSandboxControlPlaneUrl(savedPreferences().sandboxControlPlaneUrl);
  if (url === null) return undefined;
  return (await controlPlaneSignIns.controlPlane(url).catch(() => null)) ?? { url };
}

export const sandboxEnvironment = createSandboxEnvironmentAtoms(connectionAtomRuntime, {
  controlPlane: controlPlaneForRequest,
  onStatus: reconcileSandboxStatus,
});

// Direct mode: with a control plane set, this device asks it itself (the same requests an S3
// Code server would make), so sandboxes work with no computer online. The sandbox "host" is then
// `CONTROL_PLANE_SANDBOX_HOST`; the functions below take either it or a real environment.

/** expo/fetch: unlike the global fetch in React Native, it streams a response's body. */
const controlPlaneFetch: ControlPlaneFetch = (url, init) =>
  expoFetch(url, init as FetchRequestInit) as unknown as Promise<Response>;

/** The control plane set in Settings, with this device's sign-in: a failure without either. */
async function requireControlPlane(): Promise<SandboxControlPlane> {
  const url = normalizeSandboxControlPlaneUrl(savedPreferences().sandboxControlPlaneUrl);
  if (url === null) {
    const m = await getMessages();
    throw new SandboxOperationError({
      message: m(msg("Set a control plane in Settings → Sandboxes to manage sandboxes from here.")),
    });
  }
  const controlPlane = await controlPlaneSignIns.controlPlane(url).catch(() => null);
  if (!controlPlane) {
    const m = await getMessages();
    throw new SandboxOperationError({
      message: m(msg`Sign in to the control plane at ${{ url }} to manage sandboxes from here.`),
    });
  }
  return controlPlane;
}

const isSandboxOperationError = Schema.is(SandboxOperationError);

const toSandboxOperationError = (cause: unknown) =>
  isSandboxOperationError(cause)
    ? cause
    : new SandboxOperationError({
        message: cause instanceof Error ? cause.message : String(cause),
      });

/** A control plane operation as an Effect; interrupting it aborts its request. */
const viaControlPlane = <A>(
  run: (controlPlane: SandboxControlPlane, signal: AbortSignal) => Promise<A>,
) =>
  Effect.tryPromise({
    try: async (signal) => run(await requireControlPlane(), signal),
    catch: toSandboxOperationError,
  });

const directStatusRevisionAtom = Atom.make(0).pipe(
  Atom.keepAlive,
  Atom.withLabel("sandbox:direct-status-revision"),
);

function invalidateDirectSandboxStatus(): void {
  appAtomRegistry.update(directStatusRevisionAtom, (revision) => revision + 1);
}

const directSandboxStatusAtom = Atom.make((get) => {
  get(directStatusRevisionAtom);
  get(controlPlaneUrlAtom);
  return viaControlPlane(async (controlPlane) => {
    const [statusResult, signIn] = await Promise.all([
      ControlPlaneSandboxes.status(controlPlane, { fetch: controlPlaneFetch }),
      controlPlaneSignIns.state(controlPlane.url).catch(() => null),
    ]);
    const currentOwner = signIn?.person?.trim() || signIn?.email?.trim() || null;
    return currentOwner ? { ...statusResult, currentOwner } : statusResult;
  }).pipe(Effect.tap((result) => Effect.sync(() => reconcileSandboxStatus(result))));
}).pipe(Atom.setIdleTTL(2 * 60_000), Atom.withLabel("sandbox:direct-status"));

const directProfileSettingsAtom = Atom.family((profile: string) =>
  Atom.make((get) => {
    get(directStatusRevisionAtom);
    get(controlPlaneUrlAtom);
    return viaControlPlane((controlPlane) =>
      ControlPlaneSandboxes.profileSettings(controlPlane, profile, { fetch: controlPlaneFetch }),
    );
  }).pipe(Atom.setIdleTTL(60_000), Atom.withLabel("sandbox:direct-profile-settings")),
);

const directTeamAtom = Atom.make((get) => {
  get(directStatusRevisionAtom);
  get(controlPlaneUrlAtom);
  return viaControlPlane((controlPlane) =>
    ControlPlaneSandboxes.team(controlPlane, { fetch: controlPlaneFetch }),
  );
}).pipe(Atom.setIdleTTL(60_000), Atom.withLabel("sandbox:direct-team"));

/** The sandboxes and profiles a host lists: the control plane's own in direct mode. */
export function sandboxStatusAtom(
  hostEnvironmentId: EnvironmentId,
  input: SandboxStatusInput = {},
): Atom.Atom<AsyncResult.AsyncResult<SandboxStatusResult, unknown>> {
  return isControlPlaneSandboxHost(hostEnvironmentId)
    ? directSandboxStatusAtom
    : sandboxEnvironment.status({ environmentId: hostEnvironmentId, input });
}

/** A profile's settings, as the control plane keeps them, through a host or directly. */
export function sandboxProfileSettingsAtom(
  hostEnvironmentId: EnvironmentId,
  profile: string,
): Atom.Atom<AsyncResult.AsyncResult<SandboxProfileSettingsResult, unknown>> {
  return isControlPlaneSandboxHost(hostEnvironmentId)
    ? directProfileSettingsAtom(profile)
    : sandboxEnvironment.profileSettings({ environmentId: hostEnvironmentId, input: { profile } });
}

/** Who may sign in to the control plane, through a host or directly. */
export function sandboxTeamAtom(
  hostEnvironmentId: EnvironmentId,
): Atom.Atom<AsyncResult.AsyncResult<SandboxTeamResult, unknown>> {
  return isControlPlaneSandboxHost(hostEnvironmentId)
    ? directTeamAtom
    : sandboxEnvironment.team({ environmentId: hostEnvironmentId, input: {} });
}

type SandboxHostTarget<Input> = {
  readonly environmentId: EnvironmentId;
  readonly input: Input;
};

/**
 * A sandbox command that goes to the control plane in direct mode, and to the host's server
 * otherwise; `permissionAtom` is the signed-in state in direct mode.
 */
function sandboxHostCommand<Input, A, E>(
  hostCommand: AtomCommand<SandboxHostTarget<Input>, A, E> & {
    readonly permissionAtom: (environmentId: EnvironmentId | null) => Atom.Atom<boolean>;
  },
  direct: (controlPlane: SandboxControlPlane, input: Input, signal: AbortSignal) => Promise<A>,
) {
  return {
    label: hostCommand.label,
    run: (registry: AtomRegistry.AtomRegistry, target: SandboxHostTarget<Input>) =>
      isControlPlaneSandboxHost(target.environmentId)
        ? viaControlPlane((controlPlane, signal) =>
            direct(controlPlane, target.input, signal),
          ).pipe(Effect.tap(() => Effect.sync(invalidateDirectSandboxStatus)))
        : hostCommand.run(registry, target),
    permissionAtom: (environmentId: EnvironmentId | null) =>
      isControlPlaneSandboxHost(environmentId)
        ? controlPlaneSignedInAtom
        : hostCommand.permissionAtom(environmentId),
  } satisfies AtomCommand<SandboxHostTarget<Input>, A, E | SandboxOperationError> & {
    readonly permissionAtom: (environmentId: EnvironmentId | null) => Atom.Atom<boolean>;
  };
}

/** What can be done to sandboxes through a host, or the control plane in direct mode. */
export const sandboxHostCommands = {
  sleep: sandboxHostCommand<SandboxSleepInput, SandboxActionResult, unknown>(
    sandboxEnvironment.sleep,
    (controlPlane, input, signal) =>
      ControlPlaneSandboxes.sleep(controlPlane, input.name, {
        ...(input.profile ? { profile: input.profile } : {}),
        fetch: controlPlaneFetch,
        signal,
      }),
  ),
  remove: sandboxHostCommand<SandboxRemoveInput, SandboxActionResult, unknown>(
    sandboxEnvironment.remove,
    (controlPlane, input, signal) =>
      // Only after the person said yes: the control plane cannot ask.
      ControlPlaneSandboxes.remove(controlPlane, input.name, input.force ?? true, {
        ...(input.profile ? { profile: input.profile } : {}),
        fetch: controlPlaneFetch,
        signal,
      }),
  ),
  setProfileSetting: sandboxHostCommand<
    SandboxSetProfileSettingInput,
    SandboxActionResult,
    unknown
  >(sandboxEnvironment.setProfileSetting, (controlPlane, input) =>
    ControlPlaneSandboxes.setProfileSetting(controlPlane, input, { fetch: controlPlaneFetch }),
  ),
  createProfile: sandboxHostCommand<SandboxCreateProfileInput, SandboxActionResult, unknown>(
    sandboxEnvironment.createProfile,
    (controlPlane, input) =>
      ControlPlaneSandboxes.createProfile(controlPlane, input, { fetch: controlPlaneFetch }),
  ),
  removeProfile: sandboxHostCommand<SandboxRemoveProfileInput, SandboxActionResult, unknown>(
    sandboxEnvironment.removeProfile,
    (controlPlane, input) =>
      ControlPlaneSandboxes.removeProfile(controlPlane, input.name, { fetch: controlPlaneFetch }),
  ),
  addTeamMember: sandboxHostCommand<SandboxAddTeamMemberInput, SandboxActionResult, unknown>(
    sandboxEnvironment.addTeamMember,
    (controlPlane, input) =>
      ControlPlaneSandboxes.addTeamMember(controlPlane, input, { fetch: controlPlaneFetch }),
  ),
  removeTeamMember: sandboxHostCommand<SandboxRemoveTeamMemberInput, SandboxActionResult, unknown>(
    sandboxEnvironment.removeTeamMember,
    (controlPlane, input) =>
      ControlPlaneSandboxes.removeTeamMember(controlPlane, input.email, {
        fetch: controlPlaneFetch,
      }),
  ),
};

/**
 * Of these environments, in the order they are tried as hosts, the leading ones whose server
 * failed its sandbox status request. It stops at the first that did not, so later ones are
 * never asked.
 */
export const failedSandboxHostsAtom = Atom.family((orderedEnvironmentIds: string) =>
  Atom.make((get) => {
    const failed: EnvironmentId[] = [];
    for (const environmentId of orderedEnvironmentIds.split("\n").filter(Boolean)) {
      const id = environmentId as EnvironmentId;
      if (get(sandboxEnvironment.status({ environmentId: id, input: {} }))._tag !== "Failure") {
        break;
      }
      failed.push(id);
    }
    return failed;
  }),
);

export function invalidateSandboxStatus(environmentId: EnvironmentId, forceRefresh = false): void {
  if (isControlPlaneSandboxHost(environmentId)) {
    invalidateDirectSandboxStatus();
    return;
  }
  sandboxEnvironment.invalidateStatus(appAtomRegistry, environmentId, forceRefresh);
}

class SandboxCancelled extends Schema.TaggedError<SandboxCancelled>()("SandboxCancelled", {}) {}
const isSandboxCancelled = Schema.is(SandboxCancelled);

function throwIfAborted(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new SandboxCancelled({});
}

async function raceWithAbort<T>(promise: Promise<T>, signal: AbortSignal | undefined): Promise<T> {
  if (!signal) return promise;
  throwIfAborted(signal);
  return Promise.race([
    promise,
    new Promise<never>((_resolve, reject) => {
      const onAbort = () => reject(new SandboxCancelled({}));
      signal.addEventListener("abort", onAbort, { once: true });
      void promise.finally(() => signal.removeEventListener("abort", onAbort)).catch(() => {});
    }),
  ]);
}

function waitForAtom(atom: Atom.Atom<boolean>, timeoutMs: number): Promise<boolean> {
  if (appAtomRegistry.get(atom)) return Promise.resolve(true);
  return new Promise((resolve) => {
    let unsubscribe: (() => void) | null = null;
    const finish = (value: boolean) => {
      clearTimeout(timeout);
      unsubscribe?.();
      resolve(value);
    };
    const timeout = setTimeout(() => finish(false), timeoutMs);
    unsubscribe = appAtomRegistry.subscribe(atom, (value) => {
      if (value) finish(true);
    });
    if (appAtomRegistry.get(atom)) finish(true);
  });
}

function commandFailureMessage(
  result: Parameters<typeof squashAtomCommandFailure>[0],
  fallback: string,
  m: M,
): string {
  return thrownErrorMessage(squashAtomCommandFailure(result), m) ?? fallback;
}

/** The last event of a sandbox stream that reached `ready`, or a thrown reason it did not. */
function settleSandboxStream<Event extends { readonly stage: string; readonly message: string }>(
  result: AtomCommandResult<Option.Option<Event>, unknown>,
  input: {
    readonly signal: AbortSignal | undefined;
    readonly ready: Event | null;
    readonly last: Event | null;
    readonly failed: string;
    readonly incomplete: string;
  },
  m: M,
): Event {
  if (result._tag === "Failure") {
    if (isAtomCommandInterrupted(result) || input.signal?.aborted) throw new SandboxCancelled({});
    throw new Error(commandFailureMessage(result, input.failed, m));
  }
  const event = input.ready ?? Option.getOrUndefined(result.value) ?? input.last;
  if (!event) throw new Error(input.incomplete);
  if (event.stage === "error") {
    throw new Error((event as { readonly error?: string }).error ?? event.message);
  }
  if (input.ready === null) throw new Error(input.incomplete);
  return event;
}

export async function streamSandboxEnsure(input: {
  readonly environmentId: EnvironmentId;
  readonly rpcInput: SandboxEnsureInput;
  readonly onEvent?: (event: SandboxEnsureEvent) => void;
  readonly signal?: AbortSignal;
}): Promise<SandboxEnsureEvent & { readonly connection: SandboxConnectionInfo }> {
  throwIfAborted(input.signal);
  const rpcInput =
    input.rpcInput.mode === "new"
      ? { nameStyle: savedPreferences().sandboxNameStyle, ...input.rpcInput }
      : input.rpcInput;
  if (isControlPlaneSandboxHost(input.environmentId)) return ensureDirectly({ ...input, rpcInput });
  let ready: SandboxEnsureEvent | null = null;
  let last: SandboxEnsureEvent | null = null;
  const controlPlane = await controlPlaneForRequest();
  const result = await runAtomCommand(
    appAtomRegistry,
    sandboxEnvironment.ensure,
    {
      environmentId: input.environmentId,
      input: {
        ...rpcInput,
        ...(!controlPlane && input.rpcInput.preferServerSshBridge === undefined
          ? { preferServerSshBridge: true }
          : {}),
        ...(controlPlane ? { controlPlane } : {}),
      },
      ...(input.signal ? { signal: input.signal } : {}),
      onEvent: (event) => {
        last = event;
        if (event.stage === "ready" && event.connection) ready = event;
        input.onEvent?.(event);
      },
    },
    { label: sandboxEnvironment.ensure.label, reportFailure: false, reportDefect: true },
  );
  const m = await getMessages();
  const event = settleSandboxStream(
    result,
    {
      signal: input.signal,
      ready,
      last,
      failed: m(msg("Could not start or connect to the sandbox.")),
      incomplete: m(msg("The sandbox did not become ready with a connection.")),
    },
    m,
  );
  invalidateSandboxStatus(input.environmentId, true);
  if (!event.connection)
    throw new Error(m(msg("The sandbox did not become ready with a connection.")));
  return { ...event, connection: event.connection };
}

/** `streamSandboxEnsure` in direct mode: the control plane makes or wakes it, asked from here. */
async function ensureDirectly(input: {
  readonly rpcInput: SandboxEnsureInput;
  readonly onEvent?: (event: SandboxEnsureEvent) => void;
  readonly signal?: AbortSignal;
}): Promise<SandboxEnsureEvent & { readonly connection: SandboxConnectionInfo }> {
  const controlPlane = await requireControlPlane();
  try {
    return await raceWithAbort(
      ControlPlaneSandboxes.ensure(controlPlane, input.rpcInput, {
        fetch: controlPlaneFetch,
        onEvent: (event) => input.onEvent?.(event),
        signal: input.signal,
        uuid: uuidv4,
      }),
      input.signal,
    );
  } catch (error) {
    if (input.signal?.aborted) throw new SandboxCancelled({});
    throw error;
  } finally {
    invalidateDirectSandboxStatus();
  }
}

function environmentIsLive(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(environmentShell.statusAtom(environmentId)) === "live" &&
    Option.isSome(appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)).snapshot) &&
    appAtomRegistry.get(serverEnvironment.configValueAtom(environmentId)) !== null
  );
}

function normalizeWorkspaceRoot(path: string): string {
  return path.replace(/\/+$/, "") || "/";
}

function projectTitleFromWorkdir(workdir: string, sandboxName: string): string {
  const segment = workdir.replace(/\/+$/, "").split("/").findLast(Boolean);
  return !segment || segment === "work" ? sandboxName : segment;
}

async function rememberSandboxEnvironments(
  entries: ReadonlyArray<readonly [EnvironmentId, string]>,
): Promise<void> {
  const saved = savedPreferences().sandboxEnvironments ?? {};
  const missing = entries.filter(
    ([environmentId, sandboxName]) => saved[environmentId] !== sandboxName,
  );
  if (missing.length === 0) return;
  await runAtomCommand(
    appAtomRegistry,
    saveMobilePreferences,
    {
      transform: (current) => ({
        sandboxEnvironments: {
          ...current.sandboxEnvironments,
          ...Object.fromEntries(missing),
        },
      }),
    },
    { label: "sandbox:remember-environment", reportFailure: false, reportDefect: false },
  );
}

async function rememberSandboxEnvironment(
  environmentId: EnvironmentId,
  sandboxName: string,
): Promise<void> {
  await rememberSandboxEnvironments([[environmentId, sandboxName]]);
}

async function reconnectExistingCatalogEntry(input: {
  readonly environmentId: EnvironmentId;
  readonly existingEntry: ConnectionCatalogEntry;
  readonly labelPrefix: string;
  readonly retryErrorMessage: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<void> {
  if (!input.existingEntry.enabled) {
    const enabled = await raceWithAbort(
      runAtomCommand(
        appAtomRegistry,
        environmentCatalog.setEnabled,
        { environmentId: input.environmentId, enabled: true },
        { label: `${input.labelPrefix}:enable`, reportFailure: false, reportDefect: true },
      ),
      input.signal,
    );
    if (enabled._tag !== "Success") {
      if (isAtomCommandInterrupted(enabled) || input.signal?.aborted) {
        throw new SandboxCancelled({});
      }
      throw new Error(commandFailureMessage(enabled, input.retryErrorMessage, await getMessages()));
    }
    return;
  }
  const presentation = environmentPresentations.presentationAtom
    ? appAtomRegistry.get(environmentPresentations.presentationAtom(input.environmentId))
    : null;
  if (presentation?.connection.phase !== "connected") {
    const retried = await raceWithAbort(
      runAtomCommand(appAtomRegistry, environmentCatalog.retryNow, input.environmentId, {
        label: `${input.labelPrefix}:retry`,
        reportFailure: false,
        reportDefect: true,
      }),
      input.signal,
    );
    if (retried._tag !== "Success") {
      if (isAtomCommandInterrupted(retried) || input.signal?.aborted) {
        throw new SandboxCancelled({});
      }
      throw new Error(commandFailureMessage(retried, input.retryErrorMessage, await getMessages()));
    }
  }
}

async function ensureRelayCatalogConnection(input: {
  readonly environmentId: EnvironmentId;
  readonly targetEnvironmentId?: EnvironmentId;
  readonly sandboxName: string;
  readonly labelPrefix: string;
  readonly registerErrorMessage: string;
  readonly retryErrorMessage: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<void> {
  const existingEntry = appAtomRegistry
    .get(environmentCatalog.catalogValueAtom)
    .entries.get(input.environmentId);
  if (!existingEntry) {
    const registered = await raceWithAbort(
      runAtomCommand(
        appAtomRegistry,
        environmentCatalog.register,
        new RelayConnectionRegistration({
          target: new RelayConnectionTarget({
            environmentId: input.targetEnvironmentId ?? input.environmentId,
            label: input.sandboxName,
          }),
        }),
        { label: `${input.labelPrefix}:register-relay`, reportFailure: false, reportDefect: true },
      ),
      input.signal,
    );
    if (registered._tag !== "Success") {
      if (isAtomCommandInterrupted(registered) || input.signal?.aborted) {
        throw new SandboxCancelled({});
      }
      throw new Error(
        commandFailureMessage(registered, input.registerErrorMessage, await getMessages()),
      );
    }
    return;
  }
  await reconnectExistingCatalogEntry({
    environmentId: input.environmentId,
    existingEntry,
    labelPrefix: input.labelPrefix,
    retryErrorMessage: input.retryErrorMessage,
    signal: input.signal,
  });
}

const inFlightSandboxWakes = new Map<string, Promise<void>>();

async function runWakeExistingSandboxEnvironment(input: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly sandboxName: string;
  readonly sandboxProfile?: string | null | undefined;
  readonly sandboxEnvironmentId: EnvironmentId;
}): Promise<void> {
  const ready = await streamSandboxEnsure({
    environmentId: input.hostEnvironmentId,
    rpcInput: {
      mode: "existing",
      name: input.sandboxName,
      ...(input.sandboxProfile ? { profile: input.sandboxProfile } : {}),
    },
  });
  const sandboxName = ready.sandboxName ?? input.sandboxName;
  const m = await getMessages();

  let didRelayWake = false;
  if (ready.connection.kind === "relay") {
    await ensureRelayCatalogConnection({
      environmentId: input.sandboxEnvironmentId,
      targetEnvironmentId:
        (ready.connection.environmentId as EnvironmentId) ?? input.sandboxEnvironmentId,
      sandboxName,
      labelPrefix: "sandbox:wake",
      registerErrorMessage: m(
        msg`Could not connect to the sandbox through ${{ connect: "S3 Connect" }}.`,
      ),
      retryErrorMessage: m(msg("Could not start or connect to the sandbox.")),
    });
    didRelayWake = true;
  } else if (ready.connection.kind === "pairing") {
    const presentation = environmentPresentations.presentationAtom
      ? appAtomRegistry.get(environmentPresentations.presentationAtom(input.sandboxEnvironmentId))
      : null;
    if (presentation?.connection.phase !== "connected") {
      const paired = await runAtomCommand(
        appAtomRegistry,
        connectPairingUrl,
        {
          pairingUrl: ready.connection.pairingUrl,
          expectedEnvironmentId: input.sandboxEnvironmentId,
        },
        { label: connectPairingUrl.label, reportFailure: false, reportDefect: true },
      );
      if (paired._tag !== "Success") {
        throw new Error(
          commandFailureMessage(paired, m(msg("Could not pair with the sandbox.")), m),
        );
      }
    }
  } else {
    const existingEntry = appAtomRegistry
      .get(environmentCatalog.catalogValueAtom)
      .entries.get(input.sandboxEnvironmentId);
    if (!existingEntry) {
      throw new Error(
        m(msg("This sandbox is reachable only over SSH, which needs the desktop app.")),
      );
    }
    await reconnectExistingCatalogEntry({
      environmentId: input.sandboxEnvironmentId,
      existingEntry,
      labelPrefix: "sandbox:wake",
      retryErrorMessage: m(msg("Could not start or connect to the sandbox.")),
    });
  }

  setDeletedSandboxOverrides([input.sandboxEnvironmentId], false);
  setLiveSandboxName(input.sandboxEnvironmentId, sandboxName);

  const readyAtom = Atom.make((get) => {
    const presentation = environmentPresentations.presentationAtom
      ? get(environmentPresentations.presentationAtom(input.sandboxEnvironmentId))
      : null;
    return (
      presentation?.connection.phase === "connected" &&
      get(environmentShell.statusAtom(input.sandboxEnvironmentId)) === "live" &&
      Option.isSome(get(environmentShell.stateValueAtom(input.sandboxEnvironmentId)).snapshot) &&
      get(serverEnvironment.configValueAtom(input.sandboxEnvironmentId)) !== null &&
      sessionHasScope(
        get(environmentSession.sessionStateAtom(input.sandboxEnvironmentId)),
        AuthOrchestrationOperateScope,
      )
    );
  });
  const [, readyOk] = await Promise.all([
    rememberSandboxEnvironment(input.sandboxEnvironmentId, sandboxName),
    waitForAtom(readyAtom, SANDBOX_ENV_READY_TIMEOUT_MS),
  ]);
  if (!readyOk) {
    throw new Error(
      m(
        msg`Timed out waiting for ${{ sandbox: sandboxDisplayName(sandboxName) }} to finish syncing.`,
      ),
    );
  }

  if (didRelayWake) {
    void runAtomCommand(appAtomRegistry, relayEnvironmentDiscovery.refresh, undefined, {
      label: "sandbox:relay-discovery-refresh",
      reportFailure: false,
      reportDefect: false,
    }).catch(() => undefined);
  }
  invalidateSandboxStatus(input.hostEnvironmentId, true);
}

/**
 * Wakes a sleeping sandbox and waits until its connection, shell snapshot, config, and operate
 * session are live again. Concurrent wake requests for the same sandbox share one operation.
 */
export async function wakeExistingSandboxEnvironment(input: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly sandboxName: string;
  readonly sandboxProfile?: string | null | undefined;
  readonly sandboxEnvironmentId: EnvironmentId;
}): Promise<void> {
  const wakeKey = `${input.hostEnvironmentId}:${input.sandboxName}`;
  const existing = inFlightSandboxWakes.get(wakeKey);
  if (existing) return existing;
  const wake = runWakeExistingSandboxEnvironment(input).finally(() => {
    if (inFlightSandboxWakes.get(wakeKey) === wake) {
      inFlightSandboxWakes.delete(wakeKey);
    }
  });
  inFlightSandboxWakes.set(wakeKey, wake);
  return wake;
}

/** Remembers the profile a project's last new sandbox used, so the next one offers it first. */
export async function rememberSandboxProfile(projectKey: string, profile: string): Promise<void> {
  if (savedPreferences().sandboxProfileByProject?.[projectKey] === profile) return;
  await runAtomCommand(
    appAtomRegistry,
    saveMobilePreferences,
    {
      transform: (current) => ({
        sandboxProfileByProject: { ...current.sandboxProfileByProject, [projectKey]: profile },
      }),
    },
    { label: "sandbox:remember-profile", reportFailure: false, reportDefect: false },
  );
}

export interface PreparedSandboxWorkspace {
  readonly environmentId: EnvironmentId;
  readonly project: EnvironmentProject;
  readonly sandboxName: string;
}

/**
 * Saves and connects the environment a ready sandbox reports, waits for it to sync, and opens
 * its workspace as a project.
 */
async function connectAndPrepareSandboxEnvironment(input: {
  readonly connection: SandboxConnectionInfo;
  readonly sandboxName: string;
  readonly signal?: AbortSignal;
  readonly onStage?: (message: string) => void;
}): Promise<PreparedSandboxWorkspace> {
  const { connection, sandboxName, signal } = input;
  throwIfAborted(signal);
  const m = await getMessages();
  input.onStage?.(m(msg`Connecting to ${{ sandbox: sandboxDisplayName(sandboxName) }}…`));

  const entries = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries;
  let environmentId = findCatalogEnvironmentForSandboxConnection({
    connection,
    sandboxName,
    entries,
    usable: environmentIsLive,
  });
  let didRelayConnect = false;
  if (environmentId === null) {
    if (connection.kind === "relay") {
      // Made by a control plane and linked to this S3 account: reached through S3 Connect.
      const targetEnvironmentId = connection.environmentId as EnvironmentId;
      await ensureRelayCatalogConnection({
        environmentId: targetEnvironmentId,
        sandboxName,
        labelPrefix: "sandbox:connect-relay",
        registerErrorMessage: m(
          msg`Could not connect to the sandbox through ${{ connect: "S3 Connect" }}.`,
        ),
        retryErrorMessage: m(msg("Could not start or connect to the sandbox.")),
        signal,
      });
      environmentId = targetEnvironmentId;
      didRelayConnect = true;
    } else if (connection.kind === "pairing") {
      const paired = await raceWithAbort(
        runAtomCommand(
          appAtomRegistry,
          connectPairingUrl,
          { pairingUrl: connection.pairingUrl },
          { label: connectPairingUrl.label, reportFailure: false, reportDefect: true },
        ),
        signal,
      );
      if (paired._tag !== "Success") {
        if (isAtomCommandInterrupted(paired) || signal?.aborted) {
          throw new SandboxCancelled({});
        }
        throw new Error(
          commandFailureMessage(paired, m(msg("Could not pair with the sandbox.")), m),
        );
      }
      environmentId = paired.value;
    } else {
      throw new Error(
        m(msg("This sandbox is reachable only over SSH, which needs the desktop app.")),
      );
    }
  }

  const connectedEnvironmentId = environmentId;
  throwIfAborted(signal);

  const readyAtom = Atom.make(
    (get) =>
      get(environmentShell.statusAtom(connectedEnvironmentId)) === "live" &&
      Option.isSome(get(environmentShell.stateValueAtom(connectedEnvironmentId)).snapshot) &&
      get(serverEnvironment.configValueAtom(connectedEnvironmentId)) !== null &&
      sessionHasScope(
        get(environmentSession.sessionStateAtom(connectedEnvironmentId)),
        AuthOrchestrationOperateScope,
      ),
  );
  const [, readyOk] = await Promise.all([
    raceWithAbort(rememberSandboxEnvironment(connectedEnvironmentId, sandboxName), signal),
    raceWithAbort(waitForAtom(readyAtom, SANDBOX_ENV_READY_TIMEOUT_MS), signal),
  ]);
  if (!readyOk) {
    throw new Error(
      m(
        msg`Timed out waiting for ${{ sandbox: sandboxDisplayName(sandboxName) }} to finish syncing.`,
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

  input.onStage?.(
    m(msg`Opening the workspace in ${{ sandbox: sandboxDisplayName(sandboxName) }}…`),
  );
  const workdir = normalizeWorkspaceRoot(connection.sandboxWorkdir);
  const findProject = () =>
    appAtomRegistry
      .get(environmentProjects.projectsAtom)
      .find(
        (project) =>
          project.environmentId === connectedEnvironmentId &&
          normalizeWorkspaceRoot(project.workspaceRoot) === workdir,
      );
  const existing = findProject();
  if (existing) return { environmentId: connectedEnvironmentId, project: existing, sandboxName };

  const projectId = ProjectId.make(uuidv4());
  const created = await raceWithAbort(
    runAtomCommand(
      appAtomRegistry,
      projectEnvironment.create,
      {
        environmentId: connectedEnvironmentId,
        input: {
          ...buildProjectCreateCommand({
            commandId: CommandId.make(uuidv4()),
            projectId,
            workspaceRoot: connection.sandboxWorkdir,
          }),
          title: projectTitleFromWorkdir(connection.sandboxWorkdir, sandboxName),
          createWorkspaceRootIfMissing: false,
        },
      },
      { label: projectEnvironment.create.label, reportFailure: false, reportDefect: true },
    ),
    signal,
  );
  if (created._tag !== "Success") {
    // Another device can open the same workspace first.
    const raced = findProject();
    if (raced) return { environmentId: connectedEnvironmentId, project: raced, sandboxName };
    throw new Error(
      commandFailureMessage(created, m(msg("Could not open the workspace inside the sandbox.")), m),
    );
  }
  const project = await raceWithAbort(
    waitForProject(
      { environmentId: connectedEnvironmentId, projectId },
      SANDBOX_PROJECT_WAIT_TIMEOUT_MS,
    ),
    signal,
  );
  if (project === null) {
    throw new Error(m(msg("The sandbox workspace has not reached this device yet.")));
  }
  return { environmentId: connectedEnvironmentId, project, sandboxName };
}

/**
 * A sandbox that is already connected and synced, with the project to open in it: its `/work`
 * checkout when there is one. Null means it has to be woken or connected first.
 */
export function findLiveSandboxWorkspace(
  sandbox: Pick<SandboxEntry, "name" | "sshHost" | "s3EnvironmentId">,
): PreparedSandboxWorkspace | null {
  const environmentId = sandboxConnectedEnvironmentId(sandbox);
  if (environmentId === null || !environmentIsLive(environmentId)) return null;
  const projects = appAtomRegistry
    .get(environmentProjects.projectsAtom)
    .filter((project) => project.environmentId === environmentId && project.archivedAt == null);
  const project =
    projects.find((candidate) => candidate.workspaceRoot.startsWith("/work")) ?? projects[0];
  return project ? { environmentId, project, sandboxName: sandbox.name } : null;
}

/** The saved environment that reaches a sandbox: the one remembered for it, else one that matches. */
export function findSandboxEnvironmentId(input: {
  readonly sandbox: Pick<SandboxEntry, "name" | "sshHost" | "s3EnvironmentId"> & {
    readonly profile?: string | null | undefined;
  };
  readonly entries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
  readonly sandboxEnvironments: Readonly<Record<string, string>>;
}): EnvironmentId | null {
  const remembered = Object.entries(input.sandboxEnvironments).find(
    ([environmentId, name]) =>
      name === input.sandbox.name && input.entries.has(environmentId as EnvironmentId),
  );
  return remembered
    ? (remembered[0] as EnvironmentId)
    : matchSandboxConnectedEnvironment(input.sandbox, input.entries);
}

function sandboxConnectedEnvironmentId(
  sandbox: Pick<SandboxEntry, "name" | "sshHost" | "s3EnvironmentId"> & {
    readonly profile?: string | null | undefined;
  },
): EnvironmentId | null {
  return findSandboxEnvironmentId({
    sandbox,
    entries: appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries,
    sandboxEnvironments: savedPreferences().sandboxEnvironments ?? {},
  });
}

export { sandboxOperationAtom };

const sandboxOperations = createSandboxOperations(appAtomRegistry);
export const cancelSandboxOperation = sandboxOperations.cancel;
export const dismissSandboxOperation = sandboxOperations.dismiss;

function failureText(error: unknown, fallback: string): string {
  return error instanceof Error && error.message.length > 0 ? error.message : fallback;
}

/**
 * Creates a sandbox, or wakes an existing one, then connects it and opens its workspace. Returns
 * null when another operation is running, it was cancelled, or it failed (the failure stays in
 * `sandboxOperationAtom`).
 */
export async function openSandbox(input: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly rpcInput: SandboxEnsureInput;
  readonly model?: { readonly driver: ProviderDriverKind; readonly selection: ModelSelection };
}): Promise<PreparedSandboxWorkspace | null> {
  const creating = input.rpcInput.mode === "new";
  const name = input.rpcInput.name ?? null;
  const m = await getMessages();
  const operation = sandboxOperations.begin({
    kind: creating ? "create" : "open",
    sandboxName: name,
    message: creating
      ? m(msg("Creating sandbox…"))
      : m(msg`Waking ${{ sandbox: name === null ? "" : sandboxDisplayName(name) }}…`),
  });
  if (operation === null) return null;
  try {
    const ready = await streamSandboxEnsure({
      environmentId: input.hostEnvironmentId,
      rpcInput: input.rpcInput,
      signal: operation.signal,
      onEvent: (event) => {
        operation.stage(event.message);
        operation.log(event.logLine);
      },
    });
    const prepared = await connectAndPrepareSandboxEnvironment({
      connection: ready.connection,
      sandboxName: ready.sandboxName ?? name ?? m(msg("sandbox")),
      signal: operation.signal,
      onStage: operation.stage,
    });
    if (input.model) {
      const { selection, driver } = input.model;
      const ready = Atom.make((get) => {
        const providers =
          get(serverEnvironment.configValueAtom(prepared.environmentId))?.providers ?? [];
        return matchSandboxModel(providers, driver, selection) !== null;
      });
      if (
        !(await raceWithAbort(waitForAtom(ready, SANDBOX_ENV_READY_TIMEOUT_MS), operation.signal))
      ) {
        throw new Error(m(msg`Provider for ${{ model: selection.model }} is unavailable.`));
      }
    }
    operation.finish();
    return prepared;
  } catch (error) {
    operation.finish(
      isSandboxCancelled(error)
        ? undefined
        : failureText(error, m(msg("Could not open the sandbox."))),
    );
    return null;
  }
}

/** Wakes and connects each sandbox this device has no connection for, a few at a time. */
export async function connectAllSandboxes(input: {
  readonly hostEnvironmentId: EnvironmentId;
  readonly sandboxes: ReadonlyArray<Pick<SandboxEntry, "name" | "profile">>;
}): Promise<void> {
  const total = input.sandboxes.length;
  const m = await getMessages();
  const operation = sandboxOperations.begin({
    kind: "connect-all",
    sandboxName: null,
    message: m(msg`Connecting ${{ count: total }} sandboxes…`),
  });
  if (operation === null) return;
  const queue = [...input.sandboxes];
  let completed = 0;
  let failed = 0;
  const worker = async () => {
    for (let sandbox = queue.shift(); sandbox; sandbox = queue.shift()) {
      if (operation.signal.aborted) return;
      try {
        const ready = await streamSandboxEnsure({
          environmentId: input.hostEnvironmentId,
          rpcInput: { mode: "existing", name: sandbox.name, profile: sandbox.profile },
          signal: operation.signal,
        });
        await connectAndPrepareSandboxEnvironment({
          connection: ready.connection,
          sandboxName: sandbox.name,
          signal: operation.signal,
        });
        operation.log(m(msg`[${{ sandbox: sandboxDisplayName(sandbox.name) }}] Connected`));
      } catch (error) {
        if (isSandboxCancelled(error)) return;
        failed += 1;
        operation.log(
          m(
            msg`[${{ sandbox: sandboxDisplayName(sandbox.name) }}] Failed: ${{ message: failureText(error, m(msg("unknown error"))) }}`,
          ),
        );
      }
      completed += 1;
      operation.stage(m(msg`${{ completed }} of ${{ total }} connected…`));
    }
  };
  await Promise.all(Array.from({ length: Math.min(CONNECT_ALL_CONCURRENCY, total) }, worker));
  invalidateSandboxStatus(input.hostEnvironmentId, true);
  operation.finish(
    failed > 0 && !operation.signal.aborted
      ? m(msg`${{ failed }} of ${{ total }} sandboxes could not be connected.`)
      : undefined,
  );
}

export const isDeletedSandboxEnvironmentAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): boolean => {
    const entry = get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
    if (!entry || entry.target._tag === "PrimaryConnectionTarget") return false;
    const presentation = get(environmentPresentations.presentationAtom(environmentId));
    if (presentation?.connection.phase === "connected") return false;
    const prefsResult = get(mobilePreferencesAtom);
    const prefs = AsyncResult.isSuccess(prefsResult) ? prefsResult.value : {};
    if (!isSandboxCatalogEntry(entry) && !(environmentId in (prefs.sandboxEnvironments ?? {}))) {
      return false;
    }
    if (isSandboxDeletedErrorMessage(presentation?.connection.error)) {
      return true;
    }
    const override = get(deletedSandboxOverridesAtom).get(environmentId);
    if (override !== undefined) return override;
    return (prefs.deletedSandboxEnvironmentIds ?? []).includes(environmentId);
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

/** Drops a deleted sandbox environment from the saved catalog and preferences. */
export async function forgetDeletedSandboxEnvironment(environmentId: EnvironmentId): Promise<void> {
  await forgetDeletedSandboxEnvironments([environmentId]);
}

async function forgetDeletedSandboxEnvironments(
  environmentIds: ReadonlyArray<EnvironmentId>,
): Promise<void> {
  if (environmentIds.length === 0) return;
  const removed = new Set<string>(environmentIds);
  setDeletedSandboxOverrides(environmentIds, false);
  for (const environmentId of environmentIds) {
    await runAtomCommand(appAtomRegistry, environmentCatalog.remove, environmentId, {
      label: "sandbox:forget-environment",
      reportFailure: false,
      reportDefect: false,
    });
  }
  await runAtomCommand(
    appAtomRegistry,
    saveMobilePreferences,
    {
      transform: (current) => ({
        sandboxEnvironments: Object.fromEntries(
          Object.entries(current.sandboxEnvironments ?? {}).filter(([id]) => !removed.has(id)),
        ),
        deletedSandboxEnvironmentIds: (current.deletedSandboxEnvironmentIds ?? []).filter(
          (id) => !removed.has(id),
        ),
      }),
    },
    { label: "sandbox:forget-environment", reportFailure: false, reportDefect: false },
  );
}

/** Threads this device holds from an environment; a deleted sandbox that never loaded holds none. */
function localThreadCount(environmentId: EnvironmentId): number {
  const shellSnapshot = Option.getOrNull(
    appAtomRegistry.get(environmentShell.stateValueAtom(environmentId)).snapshot,
  );
  return shellSnapshot !== null
    ? shellSnapshot.threads.length + shellSnapshot.archivedThreads.length
    : appAtomRegistry.get(environmentThreadShells.environmentThreadIndexAtom(environmentId)).size;
}

/**
 * After a sandbox is removed: drops its saved environment when no chats would be lost with it,
 * and tracks deleted ones that still hold chats so their cached chats remain removable.
 */
export async function forgetRemovedSandbox(
  sandbox: Pick<SandboxEntry, "name" | "sshHost"> & {
    readonly s3EnvironmentId?: SandboxEntry["s3EnvironmentId"];
  },
): Promise<void> {
  const environmentId = sandboxConnectedEnvironmentId(sandbox);
  if (environmentId === null) return;
  if (localThreadCount(environmentId) > 0) {
    await recordDeletedSandboxEnvironmentIds([environmentId]);
    pruneSandboxConnectionsNow();
    return;
  }
  await forgetDeletedSandboxEnvironment(environmentId);
}

function sandboxConnectionRetentionDays() {
  const saved = savedPreferences().sandboxConnectionRetentionDays;
  return saved === undefined ? DEFAULT_SANDBOX_CONNECTION_RETENTION_DAYS : saved;
}

function isAsleepSandboxEnvironment(environmentId: EnvironmentId): boolean {
  return (
    appAtomRegistry.get(liveSandboxSleepStatusByEnvironmentIdAtom).get(environmentId) === "asleep"
  );
}

const asleepSandboxIdsAtom = Atom.make((get): string => {
  const sleepStates = get(liveSandboxSleepStatusByEnvironmentIdAtom);
  const ids: Array<EnvironmentId> = [];
  for (const [environmentId, state] of sleepStates) {
    if (state === "asleep") ids.push(environmentId);
  }
  ids.sort();
  return ids.join("\n");
}).pipe(Atom.withLabel("sandbox:asleep-ids"));

function sandboxConnectionPruneOptions() {
  const preferences = savedPreferences();
  return {
    retentionDays: sandboxConnectionRetentionDays(),
    sandboxIds: new Set(Object.keys(preferences.sandboxEnvironments ?? {}) as Array<EnvironmentId>),
    isGone: isDeletedSandboxEnvironment,
    isAsleep: isAsleepSandboxEnvironment,
    hasLocalThreads: (environmentId: EnvironmentId) => localThreadCount(environmentId) > 0,
    ...(preferences.sandboxHostEnvironmentId === undefined
      ? {}
      : { keep: new Set([preferences.sandboxHostEnvironmentId as EnvironmentId]) }),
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

/** Removes this device's sandbox connections older than the preference, for the app's life. */
export function startOldSandboxConnectionPruning(): () => void {
  let retentionDays = sandboxConnectionRetentionDays();
  let asleepIds = appAtomRegistry.get(asleepSandboxIdsAtom);
  return startSandboxConnectionPruning({
    registry: appAtomRegistry,
    command: environmentCatalog.pruneStaleSandboxConnections,
    options: sandboxConnectionPruneOptions,
    subscribe: (onChange) => {
      const stopPreferences = appAtomRegistry.subscribe(mobilePreferencesAtom, () => {
        const next = sandboxConnectionRetentionDays();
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
        stopPreferences();
        stopAsleep();
      };
    },
  });
}
