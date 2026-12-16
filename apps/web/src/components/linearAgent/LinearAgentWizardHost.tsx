import { useAtomValue } from "@effect/atom-react";
import {
  LINEAR_AGENT_RETURN_INSTALLED,
  LINEAR_AGENT_RETURN_PARAM,
} from "@t3tools/client-runtime/linear-agent/presentation";
import type { EnvironmentId } from "@t3tools/contracts";
import { lazy, Suspense, useEffect } from "react";

import { localEnvironmentIdAtom } from "../../state/primaryEnvironment";
import { LINEAR_AGENT_INSTALL_ENV_KEY, useLinearAgentWizardStore } from "./linearAgentWizardStore";

const LazyLinearAgentWizard = lazy(() =>
  import("./LinearAgentWizard").then((module) => ({ default: module.LinearAgentWizard })),
);

// Read before the router can rewrite the address: the install callback returns with this param.
const RETURNED_FROM_INSTALL =
  typeof window !== "undefined" &&
  new URLSearchParams(window.location.search).get(LINEAR_AGENT_RETURN_PARAM) ===
    LINEAR_AGENT_RETURN_INSTALLED;
let returnPending = RETURNED_FROM_INSTALL;

/** Mounted once under the app root: the wizard opens from Settings, the palette and install returns. */
export function LinearAgentWizardHost() {
  const open = useLinearAgentWizardStore((state) => state.open);
  const closeWizard = useLinearAgentWizardStore((state) => state.closeWizard);
  const localEnvironmentId = useAtomValue(localEnvironmentIdAtom);

  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- reopens the wizard once after the browser returns from Linear's install page, an external navigation.
  useEffect(() => {
    if (!returnPending) return;
    const stored = window.sessionStorage.getItem(LINEAR_AGENT_INSTALL_ENV_KEY);
    const environmentId = (stored ?? localEnvironmentId) as EnvironmentId | null;
    if (environmentId === null) return;
    returnPending = false;
    window.sessionStorage.removeItem(LINEAR_AGENT_INSTALL_ENV_KEY);
    const url = new URL(window.location.href);
    url.searchParams.delete(LINEAR_AGENT_RETURN_PARAM);
    window.history.replaceState(window.history.state, "", url);
    useLinearAgentWizardStore.getState().openWizard(environmentId, "install");
  }, [localEnvironmentId]);

  if (open === null) return null;
  return (
    <Suspense fallback={null}>
      <LazyLinearAgentWizard
        key={open.environmentId}
        environmentId={open.environmentId}
        initialStep={open.step}
        onClose={closeWizard}
      />
    </Suspense>
  );
}
