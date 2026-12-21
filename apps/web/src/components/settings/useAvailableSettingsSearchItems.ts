import { useAtomValue } from "@effect/atom-react";
import { useMessages } from "gt-react";
import { hasFeatureFlag } from "@t3tools/client-runtime/state/server";
import { AuthEnvironmentMaintainScope } from "@t3tools/contracts";
import * as Option from "effect/Option";
import { Atom } from "effect/reactivity";
import { shallow } from "zustand/shallow";

import { usePrimaryCloudLinkState } from "~/cloud/cloudLinkState";
import { hasCloudPublicConfig } from "~/cloud/publicConfig";
import { isElectron } from "~/env";
import { isLocalEnvironmentDisabled } from "~/localEnvironment";
import { desktopWslStateAtom } from "~/state/desktopWslState";
import { usePrimaryEnvironmentId } from "~/state/environments";
import { usePeerLinkHosts } from "~/state/peerLinks";
import { environmentPresentations, hasMcpFailuresAtom } from "~/state/presentation";
import { useEnvironmentQuery } from "~/state/query";
import { useEnvironmentScope } from "~/state/session";
import { isWslSettingsRowVisible } from "./ConnectionsSettings.logic";
import { isProviderSettingsEnvironmentAvailable } from "./ProviderSettingsPanel.logic";
import {
  filterAvailableSettingsSearchItems,
  getThreadAutoSettlementSearchAvailability,
} from "./settingsSearch";

// What settings availability reads from the environments, as plain flags: a config push that
// flips none of them leaves the settings nav, search and command palette as they were.
const settingsAvailabilityAtom = Atom.make((get) => {
  const environments = Array.from(
    get(environmentPresentations.presentationsAtom),
    ([environmentId, presentation]) => ({ ...presentation, environmentId }),
  );
  const next = {
    hasEnvironment: environments.some((environment) => environment.serverConfig !== null),
    hasProviderSettingsEnvironment: environments.some((environment) =>
      isProviderSettingsEnvironmentAvailable({
        connectionPhase: environment.connection.phase,
        hasServerConfig: environment.serverConfig !== null,
      }),
    ),
    // Any machine that offers it; the row then shows for a settings scope where all selected ones do.
    hasFastWorktreeCheckoutEnvironment: environments.some(
      (environment) =>
        environment.connection.phase === "connected" &&
        environment.serverConfig?.environment.capabilities.fastWorktreeCheckout === true,
    ),
    hasAgentFeedbackEnvironment: environments.some(
      (environment) =>
        environment.connection.phase === "connected" &&
        environment.serverConfig?.environment.capabilities.agentFeedback === true,
    ),
    hasTextGeneratorsEnvironment: environments.some(
      (environment) =>
        environment.serverConfig !== null &&
        environment.serverConfig.managedPolicy?.limits?.providers?.allowedDrivers === undefined,
    ),
    hasSecretProvidersEnvironment: environments.some((environment) =>
      hasFeatureFlag(environment.serverConfig, "secretProviders"),
    ),
    hasMcpGatewaySettings: environments.some(
      ({ serverConfig }) =>
        serverConfig !== null &&
        (serverConfig.settings.mcpGatewayEnabled ||
          serverConfig.settings.disabledAgentMcpServers.length > 0 ||
          Object.keys(serverConfig.settings.mcpServers).length > 0),
    ),
    hasThreadAutoSettlement:
      getThreadAutoSettlementSearchAvailability(environments).eligibleEnvironmentIds.length > 0,
  };
  const previous = Option.getOrNull(get.self<typeof next>());
  return previous !== null && shallow(previous, next) ? previous : next;
}).pipe(Atom.withLabel("web-settings-availability"));

/** Any environment whose server enables secret providers; gates the Secrets page, nav and search. */
export function useHasSecretProvidersEnvironment() {
  return useAtomValue(settingsAvailabilityAtom).hasSecretProvidersEnvironment;
}

/** Keep Tools reachable after removal so the user can turn an agent's server back on. */
export function useHasMcpGatewayEnvironment() {
  const hasFailures = useAtomValue(hasMcpFailuresAtom);
  return useAtomValue(settingsAvailabilityAtom).hasMcpGatewaySettings || hasFailures;
}

export function useAvailableSettingsSearchItems() {
  const {
    hasEnvironment,
    hasProviderSettingsEnvironment,
    hasFastWorktreeCheckoutEnvironment,
    hasAgentFeedbackEnvironment,
    hasTextGeneratorsEnvironment,
    hasThreadAutoSettlement,
  } = useAtomValue(settingsAvailabilityAtom);
  const hasSecretProvidersEnvironment = useHasSecretProvidersEnvironment();
  const hasMcpGatewayEnvironment = useHasMcpGatewayEnvironment();
  const primaryEnvironmentId = usePrimaryEnvironmentId();
  const canMaintain = useEnvironmentScope(primaryEnvironmentId, AuthEnvironmentMaintainScope);
  const hasPeerLinkHost = usePeerLinkHosts().length > 0;
  const cloudLinkState = usePrimaryCloudLinkState().data;
  // Same fallback as the Connections row: older servers imply a tunnel from `linked`.
  const managedTunnelActive =
    cloudLinkState?.linkRevoked !== true &&
    (cloudLinkState?.managedTunnelActive ?? cloudLinkState?.linked ?? false) === true;
  const localEnvironmentDisabled = isLocalEnvironmentDisabled() === true;
  const canManageLocalBackend = !localEnvironmentDisabled && canMaintain;
  const desktopWsl = useEnvironmentQuery(
    isElectron && canManageLocalBackend ? desktopWslStateAtom : null,
    useMessages(),
  );
  const cloudPublicConfig = hasCloudPublicConfig() === true;
  const wslSettingsRowVisible =
    isWslSettingsRowVisible({ state: desktopWsl.data, error: desktopWsl.error }) === true;

  return filterAvailableSettingsSearchItems({
    localEnvironmentDisabled,
    hasCloudPublicConfig: cloudPublicConfig,
    hasEnvironment,
    hasProviderSettingsEnvironment,
    canManageLocalBackend,
    isWslSettingsRowVisible: wslSettingsRowVisible,
    hasThreadAutoSettlement,
    managedTunnelActive,
    hasPeerLinkHost,
    hasFastWorktreeCheckoutEnvironment,
    hasAgentFeedbackEnvironment,
    hasTextGeneratorsEnvironment,
    hasPrimaryEnvironment: primaryEnvironmentId !== null,
    hasSecretProvidersEnvironment,
    hasMcpGatewayEnvironment,
  });
}
