import { useAtomValue } from "@effect/atom-react";
import { isCloudEnvironment } from "@t3tools/client-runtime/operations/repositories";
import type { EnvironmentId } from "@t3tools/contracts";

import { serverEnvironment } from "./server";

/** Threads there run on machines the environment starts itself; its paths are not on any computer. */
export function useIsCloudEnvironment(environmentId: EnvironmentId | null): boolean {
  return useAtomValue(serverEnvironment.configValueAtom(environmentId), isCloudEnvironment);
}
