import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentId, ProviderInstanceId } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../../components/ui/AppText";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRow } from "../../../components/ui/ListRow";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import type { SettingsTarget } from "../settings-environment-filter";
import {
  keyAgent,
  keyRows,
  keyRowSummary,
  keySuggestions,
  managedKeyLocks,
  type KeyAgent,
} from "./agent-keys";
import { useKeysServer } from "./keys-hooks";
import { KeysMessage, Separated } from "./keys-parts";

/** One agent's environment variables: what each holds (never a secret's value), and Add. */
export function SettingsAgentKeysRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
}>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environmentId, instanceId } = route.params;
  const { environment, canManage, providers } = useKeysServer(environmentId);
  const agent = environment
    ? keyAgent({
        providerInstances: environment.serverConfig.settings.providerInstances,
        providers,
        instanceId,
      })
    : undefined;
  return (
    <SettingsScreen title={agent?.name ?? gt`Agent keys`}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {!environment ? (
          <KeysMessage>
            <T>Connect this server to manage its keys.</T>
          </KeysMessage>
        ) : !canManage ? (
          <KeysMessage>
            <T>This session can't change this server's agents.</T>
          </KeysMessage>
        ) : !agent ? (
          <KeysMessage>
            <T>This agent is no longer on this server.</T>
          </KeysMessage>
        ) : (
          <AgentVariables environment={environment} agent={agent} />
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function AgentVariables({
  environment,
  agent,
}: {
  readonly environment: SettingsTarget;
  readonly agent: KeyAgent;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const environmentId = environment.environmentId;
  const instanceId = agent.instanceId;
  const variables = agent.instance?.environment ?? [];
  const locks = managedKeyLocks(environment.serverConfig.managedPolicy, agent, messages);
  const rows = keyRows(variables, locks);
  const secretProviders = environment.serverConfig.settings.secretProviders;
  const suggestions = locks?.whole ? [] : keySuggestions(agent.driver, variables);
  return (
    <>
      <SettingsSection
        title={gt`Environment variables`}
        footer={gt`Set each time ${{ agent: agent.name }} starts. Secret values stay in ${{ server: environment.label }}'s secret store and are never shown again.`}
      >
        {locks?.whole ? <Text className="p-4 text-foreground-muted">{locks.reason}</Text> : null}
        {rows.length === 0 ? (
          <Separated separated={locks?.whole === true}>
            <Text className="p-4 text-foreground-muted">
              <T>No variables yet.</T>
            </Text>
          </Separated>
        ) : (
          rows.map((row, index) => (
            <Separated key={row.name} separated={index > 0 || locks?.whole === true}>
              <ListRow
                label={row.name}
                description={
                  row.managed && locks && !locks.whole
                    ? `${keyRowSummary(row, secretProviders, messages)} · ${locks.reason}`
                    : keyRowSummary(row, secretProviders, messages)
                }
                disabled={row.managed}
                onPress={() =>
                  navigation.navigate("SettingsAgentKey", {
                    environmentId,
                    instanceId,
                    name: row.name,
                  })
                }
              />
            </Separated>
          ))
        )}
      </SettingsSection>
      {locks?.whole ? null : (
        <SettingsSection>
          {suggestions.map((suggestion, index) => (
            <Separated key={suggestion.name} separated={index > 0}>
              <ListActionRow
                icon="plus"
                label={gt`Add ${{ field: suggestion.label }}`}
                description={suggestion.name}
                onPress={() =>
                  navigation.navigate("SettingsAgentKey", {
                    environmentId,
                    instanceId,
                    suggested: suggestion.name,
                  })
                }
              />
            </Separated>
          ))}
          <Separated separated={suggestions.length > 0}>
            <ListActionRow
              icon="plus"
              label={gt`Add variable`}
              onPress={() => navigation.navigate("SettingsAgentKey", { environmentId, instanceId })}
            />
          </Separated>
        </SettingsSection>
      )}
    </>
  );
}
