import { useAtomValue } from "@effect/atom-react";
import { normalizeSandboxControlPlaneUrl } from "@t3tools/client-runtime/state/sandbox";
import * as AsyncResult from "effect/reactivity/AsyncResult";

import { useEnvironments } from "../../state/environments";
import { mobilePreferencesAtom } from "../../state/preferences";
import { failedSandboxHostsAtom } from "../../state/sandbox";
import { resolveSandboxHost } from "./sandbox-presentation";

/** The sandbox preferences this device has saved, empty until they load. */
export function useSandboxPreferences() {
  const preferences = useAtomValue(mobilePreferencesAtom);
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : {};
  const controlPlaneUrl = saved.sandboxControlPlaneUrl ?? "";
  const defaultProfile = saved.sandboxDefaultProfile ?? "";
  return {
    controlPlaneUrl,
    nameStyle: saved.sandboxNameStyle,
    defaultProfile,
    defaultProfileOverride: defaultProfile.trim() || null,
    hostEnvironmentId: saved.sandboxHostEnvironmentId,
    sandboxEnvironments: saved.sandboxEnvironments ?? {},
    sandboxProfileByProject: saved.sandboxProfileByProject ?? {},
  };
}

/**
 * Where sandbox requests go: the control plane itself, asked from this device, when one is set
 * (`CONTROL_PLANE_SANDBOX_HOST`); otherwise the connected environment whose server runs them,
 * and the ones that could take over. An environment that cannot answer them is passed over for
 * the next one.
 */
export function useSandboxHost() {
  const { environments } = useEnvironments();
  const { controlPlaneUrl, hostEnvironmentId, sandboxEnvironments } = useSandboxPreferences();
  const controlPlane = normalizeSandboxControlPlaneUrl(controlPlaneUrl);
  const selection = {
    environments,
    preferredEnvironmentId: hostEnvironmentId,
    sandboxEnvironments,
    controlPlaneUrl: controlPlane,
  };
  // In direct mode no environment is asked, so none needs to be tried.
  const order =
    controlPlane === null
      ? resolveSandboxHost(selection).candidates.map((candidate) => candidate.environmentId)
      : [];
  const failed = useAtomValue(failedSandboxHostsAtom(order.join("\n")));
  return resolveSandboxHost({ ...selection, failed });
}
