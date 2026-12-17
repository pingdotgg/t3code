import {
  readProviderPreparationSelection,
  type ModelSelection,
  type ProviderInstanceConfigMap,
  type ServerProvider,
} from "@t3tools/contracts";

import type { EnvironmentThreadShell } from "./models.ts";

/**
 * An unstarted thread's model is only a seed, such as the Codex default of the thread the server
 * makes at startup. A seed whose agent is disabled or known not to be installed (not one still
 * being checked) gives way to the client's default for a new thread.
 */
export function resolveUnstartedThreadModelSelection(
  thread: Pick<EnvironmentThreadShell, "modelSelection" | "latestRun" | "itemCount" | "runtime">,
  providers: ReadonlyArray<ServerProvider>,
  resolveDefault: () => ModelSelection | null,
  providerInstances?: ProviderInstanceConfigMap,
): ModelSelection {
  const selection = thread.modelSelection;
  if (
    thread.latestRun !== null ||
    thread.itemCount > 0 ||
    thread.runtime ||
    readProviderPreparationSelection(providerInstances?.[selection.instanceId]?.environment) !==
      undefined
  )
    return selection;
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  const unusable =
    provider !== undefined &&
    (!provider.enabled ||
      provider.status === "disabled" ||
      (!provider.installed &&
        // A provider's first status, before its check finishes, also reads as not installed.
        !(provider.status === "warning" && provider.auth.status === "unknown")));
  return (unusable ? resolveDefault() : null) ?? selection;
}
