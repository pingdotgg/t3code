import { useAtomValue } from "@effect/atom-react";
import {
  type ArchivedSnapshotEntry,
  createArchivedThreadSnapshotsAtomFamily,
  makeArchivedThreadsEnvironmentKey,
} from "@t3tools/client-runtime/state/threads";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import type { OrchestrationV2ArchivedShellSnapshot } from "@t3tools/contracts/orchestrationV2";
import * as Option from "effect/Option";
import * as Atom from "effect/reactivity/Atom";
import { useMemo } from "react";

import { appAtomRegistry } from "../../state/atom-registry";
import { orchestrationEnvironment } from "../../state/orchestration";
import { isDeletedSandboxEnvironment, isDeletedSandboxEnvironmentAtom } from "../../state/sandbox";
import { serverEnvironment } from "../../state/server";
import { environmentShell } from "../../state/shell";
import { environmentThreadShells } from "../../state/threads";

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
  labelPrefix: "mobile:archived-thread-snapshots",
});

export function refreshArchivedThreadsForEnvironment(environmentId: EnvironmentId): void {
  if (!isDeletedSandboxEnvironment(environmentId)) {
    appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
  }
}

export function useArchivedThreadSnapshots(environmentIds: ReadonlyArray<EnvironmentId>): {
  readonly snapshots: ReadonlyArray<ArchivedSnapshotEntry>;
  readonly error: string | null;
  readonly isLoading: boolean;
  readonly refresh: () => void;
} {
  const environmentKey = useMemo(
    () => makeArchivedThreadsEnvironmentKey(environmentIds),
    [environmentIds],
  );
  const result = useAtomValue(archivedSnapshotsAtom(environmentKey));
  const refresh = () => {
    for (const environmentId of environmentIds) {
      if (!isDeletedSandboxEnvironment(environmentId)) {
        appAtomRegistry.refresh(archivedSnapshotAtom(environmentId));
      }
    }
  };

  return { ...result, refresh };
}
