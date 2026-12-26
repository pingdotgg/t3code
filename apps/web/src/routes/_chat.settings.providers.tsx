import { createFileRoute } from "@tanstack/react-router";
import { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import { ProviderInstanceId } from "@t3tools/contracts/providerInstance";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import { useGT } from "gt-react";
import { BotIcon } from "lucide-react";

import { ProviderSettingsPanel } from "../components/settings/ProviderSettingsPanel";
import {
  SettingsLoadingNotice,
  SettingsPageContainer,
} from "../components/settings/settingsLayout";
import { EachMachine } from "../components/settings/EachMachine";
import { SettingsListIntro } from "../components/settings/SettingsListIntro";
import { MachineScope, useSettingsScope } from "../components/settings/SettingsScopeContext";

const decodeEnvironmentId = Schema.decodeUnknownOption(EnvironmentId);
const decodeProviderInstanceId = Schema.decodeUnknownOption(ProviderInstanceId);

function SettingsProvidersRoute() {
  const target = Route.useSearch();
  const { environment, scope } = useSettingsScope();
  const gt = useGT();
  const openOn = target.environmentId ?? environment?.environmentId;
  if (target.instanceId !== undefined && openOn !== undefined) {
    return (
      <MachineScope environmentId={openOn}>
        <MachineProviders instanceId={target.instanceId} />
      </MachineScope>
    );
  }
  return (
    <EachMachine
      intro={
        <SettingsListIntro
          icon={<BotIcon />}
          title={gt`Choose a provider`}
          description={
            scope.kind === "project" || scope.kind === "checkout"
              ? gt`Switches apply to this project. Account and model settings apply to every project.`
              : gt`Manage accounts, colors and models. Turn a provider off to hide it from the model picker.`
          }
        />
      }
    >
      <MachineProviders instanceId={undefined} />
    </EachMachine>
  );
}

function MachineProviders({ instanceId }: { readonly instanceId: ProviderInstanceId | undefined }) {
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
  return (
    <ProviderSettingsPanel
      environmentId={environment.environmentId}
      instanceId={instanceId}
      projectIds={
        scope.kind === "project" || scope.kind === "checkout"
          ? scope.members
              .filter((member) => member.environmentId === environment.environmentId)
              .map((member) => member.id)
          : []
      }
    />
  );
}

export const Route = createFileRoute("/_chat/settings/providers")({
  validateSearch: (
    raw: Record<string, unknown>,
  ): { environmentId?: EnvironmentId | undefined; instanceId?: ProviderInstanceId | undefined } => {
    const environmentId = Option.getOrUndefined(decodeEnvironmentId(raw.environmentId));
    return {
      ...(environmentId ? { environmentId } : {}),
      // An explicit undefined stops an invalid raw id from surviving the router's search merge.
      instanceId: Option.getOrUndefined(decodeProviderInstanceId(raw.instanceId)),
    };
  },
  component: SettingsProvidersRoute,
});
