import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";

import { ProviderSettingsPanel } from "../components/settings/ProviderSettingsPanel";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { useLayoutPageLocation } from "../layout/pageNavigation";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

function SettingsProvidersRoute() {
  const { search } = useLayoutPageLocation();
  const instanceId =
    typeof search.instanceId === "string" && search.instanceId.trim()
      ? ProviderInstanceId.make(search.instanceId)
      : undefined;
  const { environment, scope } = useSettingsScope();
  const { resumeEnvironmentId } = Route.useSearch();
  const gt = useGT();
  if (!environment) {
    return (
      <p className="p-8 text-body text-muted-foreground">
        {scope.kind === "environment"
          ? gt("Reconnect {label} to set up its providers.", { label: scope.label })
          : gt("Connect an environment to set up its providers.")}
      </p>
    );
  }
  return (
    <ProviderSettingsPanel
      environmentId={environment.environmentId}
      {...(instanceId ? { instanceId } : {})}
      projectIds={
        scope.kind === "project" || scope.kind === "checkout"
          ? scope.members
              .filter((member) => member.environmentId === environment.environmentId)
              .map((member) => member.id)
          : []
      }
      scoped
      {...(resumeEnvironmentId ? { resumeEnvironmentId } : {})}
    />
  );
}

export const Route = createFileRoute("/_chat/settings/providers")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): {
    environmentId?: EnvironmentId;
    instanceId?: ProviderInstanceId | undefined;
    resumeEnvironmentId?: EnvironmentId;
  } => {
    const environmentId = Option.getOrUndefined(decodeEnvironmentId(raw.environmentId));
    const resumeEnvironmentId = Option.getOrUndefined(decodeEnvironmentId(raw.resumeEnvironmentId));
    return {
      ...(environmentId ? { environmentId } : {}),
      // An explicit undefined stops an invalid raw id from surviving the router's search merge.
      instanceId: Option.getOrUndefined(decodeProviderInstanceId(raw.instanceId)),
      ...(resumeEnvironmentId ? { resumeEnvironmentId } : {}),
    };
  },
  component: SettingsProvidersRoute,
});
