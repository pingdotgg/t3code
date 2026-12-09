import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import { type EnvironmentId, type ProviderInstanceId } from "@t3tools/contracts";
import {
  createProviderWorkspaceSnapshotRefreshAtomFamily,
  isProviderWorkspaceSnapshotScanning,
  type ProviderWorkspaceSnapshotRefreshState,
} from "@t3tools/client-runtime/providerSkills";
import { Atom } from "effect/reactivity";
import { useEffect, useRef, useState } from "react";

import { useStableCallback } from "../../hooks/useStableCallback";
import { serverEnvironment } from "../../state/server";

const REFRESH_COOLDOWN_MS = 5_000;
// Defer initial workspace provider probes on mount so newly launched worktree threads do not
// fire a heavy server.refreshProviders scan while Turn 1 is waiting for its first word.
// Explicit trigger typing (`/`, `$`) activates the refresh immediately via `refresh()`.
const MOUNT_REFRESH_DELAY_MS = 3_500;

const providerWorkspaceSnapshotRefresh = createProviderWorkspaceSnapshotRefreshAtomFamily({
  providers: serverEnvironment.providersValueAtom,
  refreshProviders: serverEnvironment.refreshProviders,
});

const idleRefreshAtom: Atom.Atom<ProviderWorkspaceSnapshotRefreshState | undefined> = Atom.make<
  ProviderWorkspaceSnapshotRefreshState | undefined
>(undefined).pipe(Atom.withLabel("provider-workspace-snapshot-refresh:idle"));

/**
 * Keeps a provider's workspace snapshot fresh for the composer's cwd while
 * mounted. Returns a cooldown-throttled check to run on trigger typing, and
 * whether the cwd's skills are still being scanned.
 */
export function useProviderWorkspaceSnapshotRefresh(input: {
  readonly environmentId: EnvironmentId | null;
  readonly gitCwd: string | null;
  readonly instanceId: ProviderInstanceId | undefined;
}): { readonly refresh: () => void; readonly scanning: boolean } {
  const { environmentId, gitCwd, instanceId } = input;
  const targetKey =
    environmentId && gitCwd && instanceId
      ? `${environmentId}\u0000${instanceId}\u0000${gitCwd}`
      : null;
  const [readyTargetKey, setReadyTargetKey] = useState<string | null>(null);
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- synchronizes with deferred mount refresh timer to avoid Turn 1 CPU contention
  useEffect(() => {
    if (targetKey === null || readyTargetKey === targetKey) return;
    const timer = globalThis.setTimeout(() => {
      setReadyTargetKey(targetKey);
    }, MOUNT_REFRESH_DELAY_MS);
    return () => {
      globalThis.clearTimeout(timer);
    };
  }, [readyTargetKey, targetKey]);
  const isTargetReady = targetKey !== null && readyTargetKey === targetKey;
  const atom =
    isTargetReady && environmentId && gitCwd && instanceId
      ? providerWorkspaceSnapshotRefresh({ environmentId, instanceId, cwd: gitCwd })
      : idleRefreshAtom;
  const refreshAtom = useAtomRefresh(atom);
  const lastRefreshRef = useRef<{ readonly key: string; readonly at: number } | null>(null);
  const refresh = useStableCallback(() => {
    if (targetKey === null) return;
    const now = Date.now();
    const last = lastRefreshRef.current;
    if (last !== null && last.key === targetKey && now - last.at < REFRESH_COOLDOWN_MS) {
      return;
    }
    lastRefreshRef.current = { key: targetKey, at: now };
    if (readyTargetKey !== targetKey) {
      setReadyTargetKey(targetKey);
      return;
    }
    refreshAtom();
  });
  return {
    refresh,
    scanning: isProviderWorkspaceSnapshotScanning(useAtomValue(atom)),
  };
}
