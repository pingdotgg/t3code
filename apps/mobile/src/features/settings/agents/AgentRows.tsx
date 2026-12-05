import { useNavigation } from "@react-navigation/native";
import type { ProviderInstanceId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { ProviderIcon } from "../../../components/ProviderIcon";
import { AppText as Text } from "../../../components/ui/AppText";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { serverEnvironment } from "../../../state/server";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsProviderRow } from "../components/SettingsProviderRow";
import { canUpdateEnvironmentProvider } from "../environment-maintenance";
import type { SettingsTarget } from "../settings-environment-filter";
import {
  agentControls,
  agentEnabled,
  agentName,
  agentRows,
  agentStatus,
  agentVersion,
  planAgentToggle,
  type AgentRow,
} from "./agent-list";
import { readSavedAgents, useAgentCommand, useServerProviders } from "./agent-hooks";

/**
 * Every agent on one server, each with its switch and its own page, then Add agent. Drawn at the
 * top of the server's section on the Providers page, above the sign-in rows that follow it.
 */
export function AgentRows({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const navigation = useNavigation();
  const providers = useServerProviders(environment.environmentId);
  const rows = agentRows({
    providerInstances: environment.serverConfig.settings.providerInstances,
    providers,
  });
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, {
    reportFailure: false,
    reportDefect: false,
  });
  const command = useAgentCommand();
  // The switch shows the value asked for until the server's settings answer.
  const [asked, setAsked] = useState<{
    readonly instanceId: ProviderInstanceId;
    readonly value: boolean;
  } | null>(null);
  function toggle(row: AgentRow, value: boolean) {
    setAsked({ instanceId: row.instanceId, value });
    const saved =
      readSavedAgents(environment.environmentId) ??
      environment.serverConfig.settings.providerInstances;
    void command
      .run(`toggle:${row.instanceId}`, () =>
        mutate({
          environmentId: environment.environmentId,
          input: { patch: {}, providerInstanceMutation: planAgentToggle(row, saved, value) },
        }),
      )
      .then(() => setAsked(null));
  }
  return (
    <>
      {rows.map((row, index) => (
        <AgentListRow
          key={row.instanceId}
          environment={environment}
          row={row}
          separated={index > 0}
          value={asked?.instanceId === row.instanceId ? asked.value : agentEnabled(row)}
          busy={command.pending !== null}
          onToggle={(value) => toggle(row, value)}
          onOpen={() =>
            navigation.navigate("SettingsAgent", {
              environmentId: environment.environmentId,
              instanceId: row.instanceId,
            })
          }
        />
      ))}
      <View className={rows.length > 0 ? "border-t border-border-subtle" : undefined}>
        <ListActionRow
          icon="plus"
          label={gt`Add agent`}
          description={gt`A built-in agent, or one from the ACP Registry.`}
          onPress={() =>
            navigation.navigate("SettingsAgentNew", { environmentId: environment.environmentId })
          }
        />
      </View>
      {command.error ? (
        <Text accessibilityRole="alert" className="px-4 pb-3 text-danger-foreground">
          {command.error}
        </Text>
      ) : null}
      <View className="border-t border-border-subtle px-4 pt-4 pb-1">
        <Text textRole="footnote" className="font-t3-medium text-foreground-muted">
          <T>Sign-in</T>
        </Text>
      </View>
    </>
  );
}

function AgentListRow(props: {
  readonly environment: SettingsTarget;
  readonly row: AgentRow;
  readonly separated: boolean;
  readonly value: boolean;
  readonly busy: boolean;
  readonly onToggle: (value: boolean) => void;
  readonly onOpen: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const { row } = props;
  const name = agentName(row);
  const status = agentStatus(row, messages);
  const controls = agentControls(row, props.environment.serverConfig.managedPolicy);
  const description = [
    status.headline,
    controls.lockedBy ? gt`Managed by ${{ organization: controls.lockedBy }}` : null,
    row.provider && agentEnabled(row) && canUpdateEnvironmentProvider(row.provider)
      ? gt`Update available`
      : null,
  ]
    .filter(Boolean)
    .join(" · ");
  return (
    <SettingsProviderRow
      icon={<ProviderIcon provider={row.driver} iconUrl={row.provider?.iconUrl} size={18} />}
      label={name}
      detail={agentVersion(row.provider)}
      description={description}
      ready={status.ready}
      separated={props.separated}
      onPress={props.onOpen}
      toggle={{
        accessibilityLabel: gt`Use ${{ agent: name }}`,
        value: props.value,
        disabled: props.busy || !controls.canToggle,
        onValueChange: props.onToggle,
      }}
    />
  );
}
