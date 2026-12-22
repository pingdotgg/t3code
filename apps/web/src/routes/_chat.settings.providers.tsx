import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";

import { ProviderSettingsPanel } from "../components/settings/ProviderSettingsPanel";
import {
  SettingsLoadingNotice,
  SettingsPageContainer,
} from "../components/settings/settingsLayout";
import { useSettingsScope } from "../components/settings/SettingsScopeContext";
import { ProviderEnvironmentActions } from "../components/ProviderUpdatesAction";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

function SettingsProvidersRoute() {
  const target = Route.useSearch();
  const { environment, scope, configPending } = useSettingsScope();
  const gt = useGT();
  if (!environment && configPending) {
    return (
      <SettingsPageContainer>
        <SettingsLoadingNotice />
      </SettingsPageContainer>
    );
  }
  if (!environment) {
    return (
      <p className="p-8 text-sm text-muted-foreground">
        {scope.kind === "environment"
          ? gt`Reconnect ${{ label: scope.label }} to set up its providers.`
          : gt`Connect an environment to set up its providers.`}
      </p>
    );
  }
  const singleEnvironment =
    scope.kind === "environment" ||
    scope.kind === "checkout" ||
    (scope.kind === "project" && scope.environmentId !== null);
  const members = scope.kind === "project" || scope.kind === "checkout" ? scope.members : [];
  return (
    <ProviderSettingsPanel
      environmentId={environment.environmentId}
      environmentIds={scope.environmentIds}
      {...(target.instanceId ? { instanceId: target.instanceId } : {})}
      projectIdsByEnvironment={Object.fromEntries(
        scope.environmentIds.map((environmentId) => [
          environmentId,
          members
            .filter((member) => member.environmentId === environmentId)
            .map((member) => member.id),
        ]),
      )}
      {...(!singleEnvironment
        ? {
            headerAction: (
              <ProviderEnvironmentActions
                key={scope.environmentIds.join("\n")}
                environmentIds={scope.environmentIds}
              />
            ),
          }
        : {})}
      scoped={singleEnvironment}
    />
  );
}

export const Route = createFileRoute("/_chat/settings/providers")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { environmentId?: EnvironmentId; instanceId?: ProviderInstanceId | undefined } => {
    const environmentId = Option.getOrUndefined(decodeEnvironmentId(raw.environmentId));
    return {
      ...(environmentId ? { environmentId } : {}),
      // An explicit undefined stops an invalid raw id from surviving the router's search merge.
      instanceId: Option.getOrUndefined(decodeProviderInstanceId(raw.instanceId)),
    };
  },
  component: SettingsProvidersRoute,
});
