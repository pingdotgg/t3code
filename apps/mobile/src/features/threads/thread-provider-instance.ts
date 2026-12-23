import { useMemo } from "react";

import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import {
  createThreadRowProviderInstanceResolver,
  type ThreadRowProviderInstance,
} from "@t3tools/client-runtime/state/thread-provider-instance";
import type { EnvironmentId } from "@t3tools/contracts";

import type { ThreadListProvider } from "../../state/thread-list-environments";

export {
  createThreadRowProviderInstanceResolver,
  resolveThreadProviderInstance,
  resolveThreadRowSubagents,
  type ThreadRowProviderInstance,
  type ThreadRowSubagents,
} from "@t3tools/client-runtime/state/thread-provider-instance";

export function useThreadRowProviderInstanceResolver(
  providersByEnvironmentId: ReadonlyMap<EnvironmentId, ReadonlyArray<ThreadListProvider>>,
): (thread: EnvironmentThreadShell) => ThreadRowProviderInstance | null {
  return useMemo(
    () => createThreadRowProviderInstanceResolver(providersByEnvironmentId),
    [providersByEnvironmentId],
  );
}
