import { useAtomValue } from "@effect/atom-react";
import { AsyncResult } from "effect/reactivity";

import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom } from "../../state/preferences";
import { failedSandboxHostsAtom } from "../../state/sandbox";
import { resolveSandboxHost } from "./sandbox-presentation";

/** The sandbox preferences this device has saved, empty until they load. */
export function useSandboxPreferences() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : {};
  return {
    controlPlaneUrl: saved.sandboxControlPlaneUrl ?? "",
    hostEnvironmentId: saved.sandboxHostEnvironmentId,
    sandboxEnvironments: saved.sandboxEnvironments ?? {},
  };
}

/**
 * The connected environment sandbox requests go through, and the ones that could take over. An
 * environment that cannot answer them is passed over for the next one.
 */
export function useSandboxHost() {
  const { environments } = useEnvironments();
  const { hostEnvironmentId, sandboxEnvironments } = useSandboxPreferences();
  const selection = {
    environments,
    preferredEnvironmentId: hostEnvironmentId,
    sandboxEnvironments,
  };
  const order = resolveSandboxHost(selection).candidates.map(
    (candidate) => candidate.environmentId,
  );
  const failed = useAtomValue(failedSandboxHostsAtom(order.join("\n")));
  return resolveSandboxHost({ ...selection, failed });
}
