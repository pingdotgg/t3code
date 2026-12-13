import { useAtomValue } from "@effect/atom-react";
import type {
  ConnectionCatalogEntry,
  EnvironmentPresentation,
} from "@t3tools/client-runtime/connection";
import { thrownErrorMessage } from "@t3tools/client-runtime/errors";
import { executeAtomQuery } from "@t3tools/client-runtime/state/runtime";
import { normalizeSandboxControlPlaneUrl } from "@t3tools/client-runtime/state/sandbox";
import { extractSandboxNameFromCatalogEntry } from "@t3tools/client-runtime/state/sandbox-logic";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult, Atom } from "effect/reactivity";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { environmentCatalog } from "../../connection/catalog";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { mobilePreferencesAtom, sandboxDisplayName } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import {
  dismissSandboxOperation,
  invalidateSandboxStatus,
  isDeletedSandboxEnvironment,
  isDeletedSandboxEnvironmentAtom,
  liveSandboxNamesByEnvironmentIdAtom,
  liveSandboxProfilesByEnvironmentIdAtom,
  openSandbox,
  sandboxOperationAtom,
  sandboxStatusAtom,
  wakeExistingSandboxEnvironment,
} from "../../state/sandbox";
import { environmentServerConfigsAtom } from "../../state/server";
import { environmentShell } from "../../state/shell";
import { resolveSandboxHost } from "./sandbox-presentation";

const SANDBOX_STATUS_WAIT_TIMEOUT_MS = 10_000;

export interface WakeableSandboxTarget {
  readonly hostEnvironmentId: EnvironmentId;
  readonly sandboxEnvironmentId: EnvironmentId;
  readonly sandboxName: string;
  readonly sandboxProfile: string | null;
}

export type WakeSandboxForUnsettleResult =
  | { readonly status: "already-awake" | "woken" | "not-wakeable" }
  | { readonly status: "failed"; readonly sandboxName: string; readonly message: string };

function resolveSandboxHostForEnvironment(
  environmentId: EnvironmentId,
  saved: {
    readonly sandboxHostEnvironmentId?: string | undefined;
    readonly sandboxEnvironments?: Readonly<Record<string, string>> | undefined;
    readonly sandboxControlPlaneUrl?: string | undefined;
  },
  presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentation>,
) {
  return resolveSandboxHost({
    environments: [...presentations]
      .filter(([candidateId]) => candidateId !== environmentId)
      .map(([candidateId, presentation]) => ({
        ...presentation,
        environmentId: candidateId,
        label: presentation.entry.target.label,
      })),
    preferredEnvironmentId: saved.sandboxHostEnvironmentId,
    sandboxEnvironments: saved.sandboxEnvironments ?? {},
    controlPlaneUrl: normalizeSandboxControlPlaneUrl(saved.sandboxControlPlaneUrl),
  });
}

function resolveWakeableSandboxTargetFromState(
  environmentId: EnvironmentId,
  state: {
    readonly catalogEntries: ReadonlyMap<EnvironmentId, ConnectionCatalogEntry>;
    readonly presentations: ReadonlyMap<EnvironmentId, EnvironmentPresentation>;
    readonly saved: {
      readonly sandboxHostEnvironmentId?: string | undefined;
      readonly sandboxEnvironments?: Readonly<Record<string, string>> | undefined;
      readonly sandboxControlPlaneUrl?: string | undefined;
    };
    readonly liveNames: ReadonlyMap<EnvironmentId, string>;
    readonly liveProfiles: ReadonlyMap<EnvironmentId, string>;
    readonly isDeleted: boolean;
  },
): WakeableSandboxTarget | null {
  if (state.isDeleted) return null;
  const entry = state.catalogEntries.get(environmentId);
  if (entry?.target._tag === "PrimaryConnectionTarget") return null;
  const sandboxName =
    state.liveNames.get(environmentId) ??
    state.saved.sandboxEnvironments?.[environmentId] ??
    (entry ? extractSandboxNameFromCatalogEntry(entry) : null);
  if (!sandboxName) return null;
  const { host } = resolveSandboxHostForEnvironment(
    environmentId,
    state.saved,
    state.presentations,
  );
  if (host === null) return null;
  return {
    hostEnvironmentId: host.environmentId,
    sandboxEnvironmentId: environmentId,
    sandboxName,
    sandboxProfile: state.liveProfiles.get(environmentId) ?? null,
  };
}

export function resolveWakeableSandboxTarget(
  environmentId: EnvironmentId,
): WakeableSandboxTarget | null {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  return resolveWakeableSandboxTargetFromState(environmentId, {
    catalogEntries: appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries,
    presentations: appAtomRegistry.get(environmentPresentations.presentationsAtom),
    saved: AsyncResult.isSuccess(preferences) ? preferences.value : {},
    liveNames: appAtomRegistry.get(liveSandboxNamesByEnvironmentIdAtom),
    liveProfiles: appAtomRegistry.get(liveSandboxProfilesByEnvironmentIdAtom),
    isDeleted: isDeletedSandboxEnvironment(environmentId),
  });
}

const wakeableSandboxEnvironmentIdsAtom = (() => {
  let previous = new Set<EnvironmentId>();
  return Atom.make((get): ReadonlySet<EnvironmentId> => {
    const catalogEntries = get(environmentCatalog.catalogValueAtom).entries;
    const presentations = get(environmentPresentations.presentationsAtom);
    const prefsResult = get(mobilePreferencesAtom);
    const saved = AsyncResult.isSuccess(prefsResult) ? prefsResult.value : {};
    const liveNames = get(liveSandboxNamesByEnvironmentIdAtom);
    const liveProfiles = get(liveSandboxProfilesByEnvironmentIdAtom);
    const next = new Set<EnvironmentId>();
    for (const environmentId of catalogEntries.keys()) {
      const target = resolveWakeableSandboxTargetFromState(environmentId, {
        catalogEntries,
        presentations,
        saved,
        liveNames,
        liveProfiles,
        isDeleted: get(isDeletedSandboxEnvironmentAtom(environmentId)),
      });
      if (target !== null) next.add(environmentId);
    }
    if (next.size === previous.size) {
      let unchanged = true;
      for (const id of next) {
        if (!previous.has(id)) {
          unchanged = false;
          break;
        }
      }
      if (unchanged) return previous;
    }
    previous = next;
    return next;
  }).pipe(Atom.withLabel("sandbox:wakeable-environment-ids"));
})();

export function useWakeableSandboxEnvironmentIds(): ReadonlySet<EnvironmentId> {
  return useAtomValue(wakeableSandboxEnvironmentIdsAtom);
}

export function useCanWakeSandboxEnvironment(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(
    wakeableSandboxEnvironmentIdsAtom,
    (ids) => environmentId !== null && ids.has(environmentId),
  );
}

export function canWakeSandboxEnvironment(environmentId: EnvironmentId): boolean {
  return resolveWakeableSandboxTarget(environmentId) !== null;
}

async function refreshHostSandboxStatus(
  hostEnvironmentId: EnvironmentId,
  forceRefresh: boolean,
): Promise<void> {
  if (forceRefresh) {
    invalidateSandboxStatus(hostEnvironmentId, true);
  }
  let timeoutId: ReturnType<typeof setTimeout> | undefined;
  await Promise.race([
    executeAtomQuery(appAtomRegistry, sandboxStatusAtom(hostEnvironmentId), {
      reportFailure: false,
      reportDefect: false,
    }),
    new Promise<void>((resolve) => {
      timeoutId = setTimeout(resolve, SANDBOX_STATUS_WAIT_TIMEOUT_MS);
    }),
  ]);
  if (timeoutId !== undefined) clearTimeout(timeoutId);
}

/**
 * Ensures a thread's sandbox is awake and synced before unsettling it on mobile.
 */
export async function wakeSandboxEnvironmentForUnsettle(
  environmentId: EnvironmentId,
  options?: { readonly force?: boolean; readonly refreshStatus?: boolean },
): Promise<WakeSandboxForUnsettleResult> {
  if (isDeletedSandboxEnvironment(environmentId)) {
    return { status: "not-wakeable" };
  }
  const entry = appAtomRegistry.get(environmentCatalog.catalogValueAtom).entries.get(environmentId);
  if (entry?.target._tag === "PrimaryConnectionTarget") {
    return { status: "not-wakeable" };
  }
  if (options?.force !== true) {
    const presentation = appAtomRegistry
      .get(environmentPresentations.presentationsAtom)
      .get(environmentId);
    const shellStatus = appAtomRegistry.get(environmentShell.statusAtom(environmentId));
    const configLoaded = appAtomRegistry.get(environmentServerConfigsAtom).has(environmentId);
    if (presentation?.connection.phase === "connected" && shellStatus === "live" && configLoaded) {
      return { status: "already-awake" };
    }
  }
  let target = resolveWakeableSandboxTarget(environmentId);
  if (target === null || options?.refreshStatus === true) {
    const preferences = appAtomRegistry.get(mobilePreferencesAtom);
    const saved = AsyncResult.isSuccess(preferences) ? preferences.value : {};
    const presentations = appAtomRegistry.get(environmentPresentations.presentationsAtom);
    const { host } = resolveSandboxHostForEnvironment(environmentId, saved, presentations);
    if (host !== null) {
      await refreshHostSandboxStatus(host.environmentId, options?.refreshStatus === true);
      target = resolveWakeableSandboxTarget(environmentId);
    }
  }
  if (target === null) {
    return { status: "not-wakeable" };
  }
  try {
    await wakeExistingSandboxEnvironment(target);
    return { status: "woken" };
  } catch (error) {
    return {
      status: "failed",
      sandboxName: target.sandboxName,
      message: thrownErrorMessage(error, m) ?? m(msg("Could not start or connect to the sandbox.")),
    };
  }
}

/**
 * Wakes the sandbox behind a saved environment, through a connected host or the control plane
 * itself, and reconnects it. A sandbox that went to sleep cannot be reached by retrying its own
 * connection. False when the environment is not a known sandbox or nothing can wake it.
 */
export async function wakeSandboxEnvironment(environmentId: EnvironmentId): Promise<boolean> {
  const target = resolveWakeableSandboxTarget(environmentId);
  if (target === null) return false;
  const workspace = await openSandbox({
    hostEnvironmentId: target.hostEnvironmentId,
    rpcInput: {
      mode: "existing",
      name: target.sandboxName,
      ...(target.sandboxProfile ? { profile: target.sandboxProfile } : {}),
    },
  });
  if (workspace !== null) return true;
  // Away from the Sandboxes page nothing shows the failed operation, so say it here.
  const operation = appAtomRegistry.get(sandboxOperationAtom);
  if (operation?.phase === "failed" && operation.sandboxName === target.sandboxName) {
    Dialog.alert(
      m(msg`Could not wake ${{ sandbox: sandboxDisplayName(target.sandboxName) }}`),
      operation.message,
    );
    dismissSandboxOperation();
  }
  return false;
}
