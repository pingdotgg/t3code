import { createFileRoute, Navigate, Outlet } from "@tanstack/react-router";
import { ProviderInstanceId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";

import { ContextAgentSettingsPanel } from "../components/settings/ContextAgentSettingsPanel";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { useHasContextAgentEnvironment } from "../components/settings/useAvailableSettingsSearchItems";
import { useEnvironments } from "../state/environments";

const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

/** Around every page of the context-agent app's settings; the address alone goes to Goals. */
function ContextAgentSettingsRoute() {
  const { instanceId } = Route.useSearch();
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  const available = useHasContextAgentEnvironment();
  // Only redirect once every environment reported; one may run the provider after another loads.
  const { isReady, environments } = useEnvironments();
  const allReported = isReady && environments.every((candidate) => candidate.serverConfig !== null);
  if (!available && allReported) return <Navigate to="/settings/providers" replace />;
  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt("Reconnect {label} to change its context-agent app.", { label: scope.label })
          : gt("Connect an environment to change its context-agent app.")}
      </p>
    );
  }
  return (
    <ContextAgentSettingsPanel environmentId={environment.environmentId} instanceId={instanceId}>
      <Outlet />
    </ContextAgentSettingsPanel>
  );
}

export const Route = createFileRoute("/_chat/settings/context-agent")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { instanceId?: ProviderInstanceId | undefined } => ({
    // An explicit undefined stops an invalid raw id from surviving the router's search merge.
    instanceId: Option.getOrUndefined(decodeProviderInstanceId(raw.instanceId)),
  }),
  component: ContextAgentSettingsRoute,
});
