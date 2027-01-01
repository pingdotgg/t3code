import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import {
  createProviderWorkspaceSnapshotRefreshAtomFamily,
  isProviderWorkspaceSnapshotScanning,
  type ProviderWorkspaceSnapshotRefreshState,
} from "@t3tools/client-runtime/providerSkills";
import * as Atom from "effect/reactivity/Atom";

import { serverEnvironment } from "../../state/server";

const providerWorkspaceSnapshotRefresh = createProviderWorkspaceSnapshotRefreshAtomFamily({
  providers: serverEnvironment.providersValueAtom,
  refreshProviders: serverEnvironment.refreshProviders,
});

const idleRefreshAtom: Atom.Atom<ProviderWorkspaceSnapshotRefreshState | undefined> = Atom.make<
  ProviderWorkspaceSnapshotRefreshState | undefined
>(undefined).pipe(Atom.withLabel("provider-workspace-snapshot-refresh:idle"));

/**
 * Keeps a provider's workspace snapshot fresh for the composer's cwd while
 * mounted. Returns a check to run when the user types, and whether the cwd's
 * skills are still being scanned.
 */
export function useProviderWorkspaceSnapshotRefresh(input: {
  readonly environmentId: EnvironmentId | null;
  readonly gitCwd: string | null;
  readonly instanceId: ProviderInstanceId | undefined;
}): { readonly refresh: () => void; readonly scanning: boolean } {
  const { environmentId, gitCwd, instanceId } = input;
  const atom =
    environmentId && gitCwd && instanceId
      ? providerWorkspaceSnapshotRefresh({ environmentId, instanceId, cwd: gitCwd })
      : idleRefreshAtom;
  return {
    refresh: useAtomRefresh(atom),
    scanning: isProviderWorkspaceSnapshotScanning(useAtomValue(atom)),
  };
}

// Keyed by content: callers derive the list every render.
const workspaceSnapshotsRefresh = Atom.family((targets: string) =>
  Atom.make((get) => {
    for (const target of targets === "" ? [] : targets.split("\n")) {
      const [environmentId, instanceId, cwd] = target.split("\0");
      if (!environmentId || !instanceId || !cwd) continue;
      get(
        providerWorkspaceSnapshotRefresh({
          environmentId: environmentId as EnvironmentId,
          instanceId: instanceId as ProviderInstanceId,
          cwd,
        }),
      );
    }
  }),
);

/** Keeps the workspace snapshots of several providers fresh while mounted. */
export function useProviderWorkspaceSnapshotsRefresh(
  targets: ReadonlyArray<{
    readonly environmentId: EnvironmentId;
    readonly instanceId: ProviderInstanceId;
    readonly cwd: string;
  }>,
): void {
  useAtomValue(
    workspaceSnapshotsRefresh(
      targets
        .map(({ environmentId, instanceId, cwd }) => `${environmentId}\0${instanceId}\0${cwd}`)
        .join("\n"),
    ),
  );
}
