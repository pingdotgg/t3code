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
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { ScopedProjectRef, ScopedThreadRef } from "@t3tools/contracts/environment";
import type { OrchestrationV2ArchivedShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";

import { orchestrationEnvironment } from "../state/orchestration";
import { isDeletedSandboxEnvironment, isDeletedSandboxEnvironmentAtom } from "../state/sandbox";
import { serverEnvironment } from "../state/server";
import { environmentShell } from "../state/shell";
import { environmentThreadShells } from "../state/threads";
import { appAtomRegistry } from "../rpc/atomRegistry";

function archivedSnapshotAtom(environmentId: EnvironmentId) {
  return orchestrationEnvironment.archivedShellSnapshot({
    environmentId,
    input: {},
  });
}

const localArchivedSnapshotAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get): OrchestrationV2ArchivedShellSnapshot | null => {
    if (!get(isDeletedSandboxEnvironmentAtom(environmentId))) {
      return null;
    }
    const snapshot = Option.getOrNull(get(environmentShell.stateValueAtom(environmentId)).snapshot);
    if (snapshot === null) {
      return {
        schemaVersion: 1,
        snapshotSequence: 0,
        projects: [],
        threads: [],
      };
    }
    return {
      schemaVersion: snapshot.schemaVersion,
      snapshotSequence: snapshot.snapshotSequence,
      projects: snapshot.projects,
      threads: snapshot.archivedThreads,
    };
  }),
);

const archivedSnapshotsAtom = createArchivedThreadSnapshotsAtomFamily({
  getSnapshotAtom: archivedSnapshotAtom,
  getLocalSnapshotAtom: localArchivedSnapshotAtom,
  hiddenThreadTagsAtom: serverEnvironment.hiddenThreadTagsAtom,
  hiddenThreadKeysAtom: environmentThreadShells.hiddenThreadKeysAtom,
  liveThreadRefsAtom: environmentThreadShells.threadRefsAtom,
  anyEnvironmentHidingAtom: environmentThreadShells.anyEnvironmentHidingAtom,
  labelPrefix: "web:archived-thread-snapshots",
});

export function refreshArchivedThreadsForEnvironment(environmentId: EnvironmentId): void {
  if (!isDeletedSandboxEnvironment(environmentId)) {
    appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
  }
}

function readArchivedSnapshot(environmentId: EnvironmentId) {
  return (
    appAtomRegistry.get(localArchivedSnapshotAtom(environmentId)) ??
    AsyncResult.getOrElse(appAtomRegistry.get(archivedSnapshotAtom(environmentId)), () => null)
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
      if (!isDeletedSandboxEnvironment(environmentId)) {
        appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
      }
    }
  };

  return {
    ...result,
    refresh,
  };
}
