import { normalizeSandboxControlPlaneUrl } from "@t3tools/client-runtime/state/sandbox";
import type { EnvironmentId } from "@t3tools/contracts";
import { AsyncResult } from "effect/reactivity";
import { msg } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { m } from "../../i18n/messages";
import { appAtomRegistry } from "../../state/atom-registry";
import { projectEnvironmentPresentation } from "../../state/environments";
import { mobilePreferencesAtom } from "../../state/preferences";
import { environmentPresentations } from "../../state/presentation";
import { dismissSandboxOperation, openSandbox, sandboxOperationAtom } from "../../state/sandbox";
import { resolveSandboxHost } from "./sandbox-presentation";

/**
 * Wakes the sandbox behind a saved environment, through a connected host or the control plane
 * itself, and reconnects it. A sandbox that went to sleep cannot be reached by retrying its own
 * connection. False when the environment is not a known sandbox or nothing can wake it.
 */
export async function wakeSandboxEnvironment(environmentId: EnvironmentId): Promise<boolean> {
  const preferences = appAtomRegistry.get(mobilePreferencesAtom);
  const saved = AsyncResult.isSuccess(preferences) ? preferences.value : {};
  const sandboxEnvironments = saved.sandboxEnvironments ?? {};
  const name = sandboxEnvironments[environmentId];
  if (!name) return false;
  const { host } = resolveSandboxHost({
    environments: [...appAtomRegistry.get(environmentPresentations.presentationsAtom)]
      .filter(([candidateId]) => candidateId !== environmentId)
      .map(([candidateId, presentation]) =>
        projectEnvironmentPresentation(candidateId, presentation),
      ),
    preferredEnvironmentId: saved.sandboxHostEnvironmentId,
    sandboxEnvironments,
    controlPlaneUrl: normalizeSandboxControlPlaneUrl(saved.sandboxControlPlaneUrl),
  });
  if (host === null) return false;
  const workspace = await openSandbox({
    hostEnvironmentId: host.environmentId,
    rpcInput: { mode: "existing", name },
  });
  if (workspace !== null) return true;
  // Away from the Sandboxes page nothing shows the failed operation, so say it here.
  const operation = appAtomRegistry.get(sandboxOperationAtom);
  if (operation?.phase === "failed" && operation.sandboxName === name) {
    Dialog.alert(m(msg`Could not wake ${{ sandbox: name }}`), operation.message);
    dismissSandboxOperation();
  }
  return false;
}
