import { useAtomValue } from "@effect/atom-react";
import { createComputerEnvironmentAtoms } from "@t3tools/client-runtime/state/computer";
import type {
  ComputerApprovalRequest,
  ComputerControlState,
  ComputerStateSnapshot,
  EnvironmentId,
  ThreadId,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";

import { connectionAtomRuntime } from "../connection/runtime";

export const computerEnvironment = createComputerEnvironmentAtoms(connectionAtomRuntime);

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

const idleApprovalPendingAtom = Atom.make(false);

const computerApprovalPendingAtom = Atom.family((environmentId: EnvironmentId) =>
  Atom.family((threadId: ThreadId) =>
    Atom.make((get) => {
      const summary = get(computerThreadSummaryAtom(environmentId));
      return (
        summary.enabled &&
        summary.pendingApprovals.some((approval) => approval.threadId === threadId)
      );
    }),
  ),
);

/** Computer approvals live outside the thread projection, so the thread shell does not count them. */
export function useComputerApprovalPending(
  environmentId: EnvironmentId | null,
  threadId: ThreadId,
): boolean {
  return useAtomValue(
    environmentId === null
      ? idleApprovalPendingAtom
      : computerApprovalPendingAtom(environmentId)(threadId),
  );
}
