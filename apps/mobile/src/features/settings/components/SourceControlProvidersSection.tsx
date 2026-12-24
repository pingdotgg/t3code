import { useAtomValue } from "@effect/atom-react";
import { isSourceControlProviderOffered } from "@t3tools/client-runtime/operations/projects";
import { squashAtomCommandFailure } from "@t3tools/client-runtime/state/runtime";
import {
  sourceControlClients,
  sourceControlProviderReady,
  sourceControlProviderSummary,
} from "@t3tools/client-runtime/source-control-clients";
import type { EnvironmentId } from "@t3tools/contracts/baseSchemas";
import * as Option from "effect/Option";
import { useNavigation } from "@react-navigation/native";
import { type M, msg, useGT, useMessages } from "gt-react-native";
import { Platform, View } from "react-native";

import { Button } from "../../../components/ui/Button";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { sourceControlEnvironment } from "../../../state/sourceControl";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SourceControlIcon } from "../../projects/SourceControlIcon";
import type { SettingsTarget } from "../settings-environment-filter";
import { SettingsProviderRow } from "./SettingsProviderRow";
import { SettingsSection } from "./SettingsSection";

export const saveFailure = (result: Parameters<typeof squashAtomCommandFailure>[0], m: M) => {
  const error = squashAtomCommandFailure(result);
  return error instanceof Error ? error.message : m(msg("The settings could not be saved."));
};

/**
 * Every hosting integration each selected environment knows: whether it works there, whether
 * the project pickers offer it, and its credentials where the app can set them.
 */
export function SourceControlProvidersSection(props: {
  readonly environments: readonly SettingsTarget[];
  readonly canWrite: (environmentId: EnvironmentId) => boolean;
}) {
  const gt = useGT();
  return (
    <>
      {props.environments.map((environment) => (
        <EnvironmentProviders
          key={environment.environmentId}
          environment={environment}
          title={
            props.environments.length > 1
              ? gt`Source control providers · ${{ environment: environment.label }}`
              : gt`Source control providers`
          }
          disabled={!props.canWrite(environment.environmentId)}
        />
      ))}
    </>
  );
}

function EnvironmentProviders(props: {
  readonly environment: SettingsTarget;
  readonly title: string;
  readonly disabled: boolean;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { environment } = props;
  const { environmentId } = environment;
  const discovery = useEnvironmentQuery(
    sourceControlEnvironment.discovery({ environmentId, input: {} }),
  );
  const canUpdate = useAtomValue(serverEnvironment.updateSettings.permissionAtom(environmentId));
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings, {
    label: "save source control providers",
  });
  const navigation = useNavigation();
  const items = discovery.data?.sourceControlProviders ?? [];
  const offered = environment.serverConfig.settings.offeredSourceControlProviders;
  const disabled = props.disabled || !canUpdate;
  if (items.length === 0) {
    return discovery.error ? (
      <SettingsSection title={props.title} footer={discovery.error}>
        <View className="p-4">
          <Button label={gt`Scan again`} tone="secondary" onPress={discovery.refresh} />
        </View>
      </SettingsSection>
    ) : null;
  }
  return (
    <SettingsSection title={props.title}>
      {items.map((item, index) => {
        const definition = sourceControlClients.find(item.kind);
        return (
          <SettingsProviderRow
            key={item.kind}
            icon={
              <SourceControlIcon
                icon={definition?.icon ?? null}
                size={Platform.OS === "android" ? 20 : 18}
                colorClassName="accent-icon"
              />
            }
            label={item.label}
            detail={Option.getOrNull(item.version)}
            description={sourceControlProviderSummary(item, messages)}
            ready={sourceControlProviderReady(item)}
            separated={index > 0}
            {...(definition?.credentials || definition?.settings
              ? {
                  onPress: () =>
                    navigation.navigate("SettingsSourceControlProvider", {
                      environmentId,
                      kind: item.kind,
                    }),
                }
              : {})}
            toggle={{
              accessibilityLabel: gt`Offer ${{ provider: item.label }} when adding or publishing a project`,
              value: isSourceControlProviderOffered(offered, item.kind),
              disabled,
              onValueChange: (value) =>
                void updateSettings({
                  environmentId,
                  input: { patch: { offeredSourceControlProviders: { [item.kind]: value } } },
                }),
            }}
          />
        );
      })}
    </SettingsSection>
  );
}
