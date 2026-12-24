import type { ModelSelection } from "@t3tools/contracts/modelSelection";
import type { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import type { ServerProvider } from "@t3tools/contracts/server";

import { modelNeedsProviderUpdate } from "../providerUpdateRequiredModels.ts";
import type { EnvironmentThreadShell } from "./models.ts";
import { isProviderCheckPending } from "./providerInstanceDisplay.ts";

/**
 * An unstarted thread's model is only a seed, such as the Codex default of the thread the server
 * makes at startup. A seed whose provider instance is removed, disabled, or known not to be
 * installed (not one still being checked) gives way to the client's default for a new thread. One
 * whose model needs a provider update gives way to the default of its own instance first.
 */
export function resolveUnstartedThreadModelSelection(
  thread: Pick<EnvironmentThreadShell, "modelSelection" | "latestRun" | "itemCount" | "runtime">,
  providers: ReadonlyArray<ServerProvider>,
  resolveDefault: (instanceId?: ProviderInstanceId) => ModelSelection | null,
): ModelSelection {
  const selection = thread.modelSelection;
  if (thread.latestRun !== null || thread.itemCount > 0 || thread.runtime) return selection;
  const provider = providers.find((entry) => entry.instanceId === selection.instanceId);
  const unusable =
    provider === undefined
      ? providers.length > 0
      : !provider.enabled ||
        provider.status === "disabled" ||
        (!provider.installed && !isProviderCheckPending(provider));
  if (unusable) return resolveDefault() ?? selection;
  return modelNeedsProviderUpdate(provider, selection.model)
    ? (resolveDefault(selection.instanceId) ?? resolveDefault() ?? selection)
    : selection;
}
