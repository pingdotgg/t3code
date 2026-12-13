import { useAtomValue } from "@effect/atom-react";
import { createComputerEnvironmentAtoms } from "@t3tools/client-runtime/state/computer";
import type { ComputerStateSnapshot, EnvironmentId } from "@t3tools/contracts";

import { connectionAtomRuntime } from "../connection/runtime.ts";

export const computerEnvironment = createComputerEnvironmentAtoms(connectionAtomRuntime);

export function useComputerSnapshot(
  environmentId: EnvironmentId | null,
): ComputerStateSnapshot | null {
  return useAtomValue(computerEnvironment.snapshot(environmentId));
}
