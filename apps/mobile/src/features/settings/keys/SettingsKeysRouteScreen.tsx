import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import type { EnvironmentId, ServerProvider } from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon } from "../../../components/ProviderIcon";
import { AppText as Text } from "../../../components/ui/AppText";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ListRow } from "../../../components/ui/ListRow";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import type { SettingsTarget } from "../settings-environment-filter";
import { keyAgents } from "./agent-keys";
import { useKeysServer } from "./keys-hooks";
import { KeysMessage, Separated } from "./keys-parts";
import { secretProviderRows, secretProvidersOnServer } from "./secret-providers";

/** One server's keys: each agent's environment variables, and the secret providers they read. */
export function SettingsKeysRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environment, canManage, providers } = useKeysServer(route.params.environmentId);
  return (
    <SettingsScreen title={gt`API keys and secrets`}>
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
            <T>This session can't change this server's agents or secret providers.</T>
          </KeysMessage>
        ) : (
          <>
            <AgentsSection environment={environment} providers={providers} />
            <SecretProvidersSection environment={environment} />
          </>
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function AgentsSection({
  environment,
  providers,
}: {
  readonly environment: SettingsTarget;
  readonly providers: ReadonlyArray<ServerProvider>;
}) {
  const gt = useGT();
  const navigation = useNavigation();
  const agents = keyAgents({
    providerInstances: environment.serverConfig.settings.providerInstances,
    providers,
  });
  return (
    <SettingsSection
      title={gt`Agents`}
      footer={gt`The environment variables each agent starts with: API keys, base URLs and other settings its CLI reads.`}
    >
      {agents.length === 0 ? (
        <Text className="p-4 text-foreground-muted">
          <T>This server reports no agents yet.</T>
        </Text>
      ) : (
        agents.map((agent, index) => (
          <Separated key={agent.instanceId} separated={index > 0}>
            <ListRow
              leading={<ProviderIcon provider={agent.driver} size={20} />}
              label={agent.name}
              description={
                agent.variableCount === 0
                  ? gt`No variables`
                  : agent.variableCount === 1
                    ? gt`1 variable`
                    : gt`${{ count: agent.variableCount }} variables`
              }
              onPress={() =>
                navigation.navigate("SettingsAgentKeys", {
                  environmentId: environment.environmentId,
                  instanceId: agent.instanceId,
                })
              }
            />
          </Separated>
        ))
      )}
    </SettingsSection>
  );
}

function SecretProvidersSection({ environment }: { readonly environment: SettingsTarget }) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const environmentId = environment.environmentId;
  const availability = secretProvidersOnServer(environment.serverConfig);
  if (availability !== "on") {
    return (
      <SettingsSection title={gt`Secret providers`}>
        <Text className="p-4 text-foreground-muted">
          {availability === "off"
            ? gt`Secret providers are turned off on ${{ server: environment.label }}. Agent variables can still hold secrets typed here.`
            : gt`Update ${{ server: environment.label }} to manage its secret providers.`}
        </Text>
      </SettingsSection>
    );
  }
  const rows = secretProviderRows(environment.serverConfig.settings.secretProviders, messages);
  return (
    <SettingsSection
      title={gt`Secret providers`}
      footer={gt`Agent variables can name a secret in one of these instead of holding it. ${{ server: environment.label }} reads it when the agent starts; it never reaches this device.`}
    >
      {rows.map((row, index) => (
        <Separated key={row.id} separated={index > 0}>
          <ListRow
            label={row.label}
            description={
              row.tokenMissing ? gt`${{ detail: row.detail }} · Access token missing` : row.detail
            }
            onPress={() =>
              navigation.navigate("SettingsSecretProvider", { environmentId, id: row.id })
            }
          />
        </Separated>
      ))}
      <Separated separated={rows.length > 0}>
        <ListActionRow
          icon="plus"
          label={gt`Add a 1Password account`}
          onPress={() =>
            navigation.navigate("SettingsSecretProvider", { environmentId, form: "one_password" })
          }
        />
      </Separated>
      <Separated separated>
        <ListActionRow
          icon="plus"
          label={gt`Add Bitwarden Secrets Manager`}
          onPress={() =>
            navigation.navigate("SettingsSecretProvider", { environmentId, form: "bitwarden" })
          }
        />
      </Separated>
    </SettingsSection>
  );
}
