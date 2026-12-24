import { useAtomValue } from "@effect/atom-react";
import {
  presentThreadShell,
  scopeProject,
  type EnvironmentProject,
  type EnvironmentThreadShell,
} from "@t3tools/client-runtime/state/shell";
import {
  type ArchivedSnapshotEntry,
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { orchestrationEnvironment } from "../state/orchestration";
import { environmentPresentations } from "../state/presentation";
import { serverEnvironment } from "../state/server";
import { environmentThreadShells } from "../state/threads";
import { appAtomRegistry } from "../rpc/atomRegistry";

function archivedSnapshotAtom(environmentId: EnvironmentId, familyOf?: ThreadId) {
  return orchestrationEnvironment.archivedShellSnapshot({
    environmentId,
    input: familyOf === undefined ? {} : { familyOf },
  });
}

const archivedSnapshotsAtom = createArchivedThreadSnapshotsAtomFamily({
  getSnapshotAtom: archivedSnapshotAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  liveThreadRefsAtom: environmentThreadShells.threadRefsAtom,
  anyEnvironmentHidingAtom: environmentThreadShells.anyEnvironmentHidingAtom,
  labelPrefix: "web:archived-thread-snapshots",
});

/** The archived threads of one thread's tree, without loading the rest of the archive. */
export function useArchivedThreadFamily(environmentId: EnvironmentId, threadId: ThreadId) {
  // An older server answers every family read with the whole archive, so its threads share one
  // read. Until the config says which server this is, nothing is read.
  const servesFamily = useAtomValue(serverEnvironment.configValueAtom(environmentId), (config) =>
    config === null ? null : config.archivedThreadFamily === true,
  );
  const awaitsConfig = useAtomValue(
    environmentPresentations.connectionAtom(environmentId),
    (connection) => connection?.phase === "connecting" || connection?.phase === "connected",
  );
  const key = makeArchivedThreadsEnvironmentKey(
    servesFamily === null ? [] : [environmentId],
    servesFamily === true ? threadId : undefined,
  );
  const { snapshots, error } = useAtomValue(archivedSnapshotsAtom(key));
  return {
    threads: snapshots[0]?.snapshot.threads,
    /** Neither answered nor failed yet. A later refresh keeps the last answer. */
    isPending: snapshots.length === 0 && error === null && (servesFamily !== null || awaitsConfig),
  };
}

export function refreshArchivedThreadsForEnvironment(environmentId: EnvironmentId): void {
  appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
}

function readArchivedSnapshot(environmentId: EnvironmentId) {
  return AsyncResult.getOrElse(
    appAtomRegistry.get(archivedSnapshotAtom(environmentId)),
    () => null,
  );
}

export function readArchivedThreadShell(target: ScopedThreadRef): EnvironmentThreadShell | null {
  const snapshot = readArchivedSnapshot(target.environmentId);
  const thread = snapshot?.threads.find((entry) => entry.id === target.threadId);
  return thread ? presentThreadShell(target.environmentId, thread) : null;
}

export function readArchivedThreadShells(
  environmentId: EnvironmentId,
): ReadonlyArray<EnvironmentThreadShell> {
  const snapshot = readArchivedSnapshot(environmentId);
  return snapshot
    ? snapshot.threads.map((thread) => presentThreadShell(environmentId, thread))
    : [];
}

export function readArchivedProject(ref: ScopedProjectRef): EnvironmentProject | null {
  const snapshot = readArchivedSnapshot(ref.environmentId);
  const project = snapshot?.projects.find((entry) => entry.id === ref.projectId);
  return project ? scopeProject(ref.environmentId, project) : null;
}

export function readArchivedProjects(
  environmentId: EnvironmentId,
): ReadonlyArray<EnvironmentProject> {
  const snapshot = readArchivedSnapshot(environmentId);
  return snapshot ? snapshot.projects.map((project) => scopeProject(environmentId, project)) : [];
}

export function useArchivedThreadSnapshots(environmentIds: ReadonlyArray<EnvironmentId>): {
  readonly snapshots: ReadonlyArray<ArchivedSnapshotEntry>;
  readonly error: string | null;
  readonly isLoading: boolean;
  readonly refresh: () => void;
} {
  const environmentKey = makeArchivedThreadsEnvironmentKey(environmentIds);
  const result = useAtomValue(archivedSnapshotsAtom(environmentKey));
  const refresh = () => {
    for (const environmentId of environmentIds) {
      appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
    }
  };

  return {
    ...result,
    refresh,
  };
}
