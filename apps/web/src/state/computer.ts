import { useAtomValue } from "@effect/atom-react";
import {
  createComputerEnvironmentAtoms,
  createLinkedComputerApprovalsAtom,
  type ThreadComputerApproval,
} from "@t3tools/client-runtime/state/computer";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type {
  ComputerApprovalRequest,
  ComputerControlState,
  ComputerStateSnapshot,
} from "@t3tools/contracts/computer";
import * as Atom from "effect/reactivity/Atom";

import { connectionAtomRuntime } from "../connection/runtime";
import { environmentPresentations } from "./presentation";

export const computerEnvironment = createComputerEnvironmentAtoms(
  connectionAtomRuntime,
  environmentPresentations.serverConfigsAtom,
);

export function useComputerUseEnabled(environmentId: EnvironmentId): boolean {
  return useAtomValue(computerEnvironment.enabled(environmentId));
}

const anyComputerUseAtom = Atom.make((get) =>
  [...get(environmentPresentations.serverConfigsAtom).values()].some(
    ({ settings }) => settings.enableCua,
  ),
);

/** Whether any environment has Computer Use on; its settings page and grouping exist only then. */
export function useAnyComputerUse(): boolean {
  return useAtomValue(anyComputerUseAtom);
}

export function useComputerSnapshot(
  environmentId: EnvironmentId | null,
): ComputerStateSnapshot | null {
  return useAtomValue(computerEnvironment.snapshot(environmentId));
}

const computerSnapshotsAtom = Atom.family((key: string) => {
  const environmentIds = key === "" ? [] : (key.split("\n") as EnvironmentId[]);
  return Atom.make((get) =>
    environmentIds.map(
      (environmentId) => [environmentId, get(computerEnvironment.snapshot(environmentId))] as const,
    ),
  );
});

/** Subscribes to each environment's computer stream while the list names it. */
export function useComputerSnapshots(environmentIds: ReadonlyArray<EnvironmentId>) {
  return useAtomValue(computerSnapshotsAtom(environmentIds.join("\n")));
}

export interface ComputerThreadSummary {
  readonly enabled: boolean;
  readonly control: ComputerControlState | null;
  readonly pendingApprovals: ReadonlyArray<ComputerApprovalRequest>;
}

const EMPTY_SUMMARY: ComputerThreadSummary = {
  enabled: false,
  control: null,
  pendingApprovals: [],
};

const idleSummaryAtom = Atom.make<ComputerThreadSummary>(EMPTY_SUMMARY);

// Narrow atom so ChatView / ComputerThreadBanner do not rerender on journal or window-list updates.
const computerThreadSummaryAtom = Atom.family((environmentId: EnvironmentId) => {
  let prev: ComputerThreadSummary = EMPTY_SUMMARY;
  return Atom.make((get) => {
    const snap = get(computerEnvironment.snapshot(environmentId));
    const enabled = snap?.enabled ?? false;
    const control = snap?.control ?? null;
    const pendingApprovals = snap?.pendingApprovals ?? EMPTY_SUMMARY.pendingApprovals;
    if (
      prev.enabled === enabled &&
      prev.control === control &&
      prev.pendingApprovals === pendingApprovals
    ) {
      return prev;
    }
    prev = { enabled, control, pendingApprovals };
    return prev;
  });
});

export function useComputerThreadSummary(
  environmentId: EnvironmentId | null,
): ComputerThreadSummary {
  return useAtomValue(
    environmentId === null ? idleSummaryAtom : computerThreadSummaryAtom(environmentId),
  );
}

const linkedComputerApprovals = createLinkedComputerApprovalsAtom({
  snapshot: computerEnvironment.snapshot,
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
});
const noLinkedApprovalsAtom = Atom.make<ReadonlyArray<ThreadComputerApproval>>([]);

/** This thread's requests to use apps on the other machines this client is connected to. */
export function useLinkedComputerApprovals(
  environmentId: EnvironmentId,
  threadId: ThreadId | null,
) {
  return useAtomValue(
    threadId === null ? noLinkedApprovalsAtom : linkedComputerApprovals(environmentId, threadId),
  );
}
