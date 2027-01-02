import { useAtomValue } from "@effect/atom-react";
import {
  createComputerEnvironmentAtoms,
  createLinkedComputerApprovalsAtom,
} from "@t3tools/client-runtime/state/computer";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ComputerStateSnapshot } from "@t3tools/contracts/computer";

import { connectionAtomRuntime } from "../connection/runtime.ts";
import { environmentPresentations } from "./environments.ts";

export const computerEnvironment = createComputerEnvironmentAtoms(
  connectionAtomRuntime,
  environmentPresentations.serverConfigsAtom,
);

export function useComputerSnapshot(
  environmentId: EnvironmentId | null,
): ComputerStateSnapshot | null {
  return useAtomValue(computerEnvironment.snapshot(environmentId));
}

const linkedComputerApprovals = createLinkedComputerApprovalsAtom({
  snapshot: computerEnvironment.snapshot,
  serverConfigsAtom: environmentPresentations.serverConfigsAtom,
});

/** This thread's requests to use apps on the other machines this client is connected to. */
export function useLinkedComputerApprovals(environmentId: EnvironmentId, threadId: ThreadId) {
  return useAtomValue(linkedComputerApprovals(environmentId, threadId));
}
