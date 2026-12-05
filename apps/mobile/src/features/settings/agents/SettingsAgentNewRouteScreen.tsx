import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { providerClients } from "@t3tools/client-runtime/provider-clients";
import {
  isAtomCommandOutcomeUnknown,
  type AtomCommandResult,
} from "@t3tools/client-runtime/state/runtime";
import {
  ACP_REGISTRY_MAX_AGENTS,
  ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH,
  AuthProvidersManageScope,
  isManagedDriverAllowed,
  type EnvironmentId,
} from "@t3tools/contracts";
import { T, useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { TextInput, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ProviderIcon } from "../../../components/ProviderIcon";
import { AppActivityIndicator } from "../../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../../components/ui/AppText";
import { ControlPill } from "../../../components/ui/ControlPill";
import * as Dialog from "../../../components/ui/Dialog";
import { ListActionRow } from "../../../components/ui/ListActionRow";
import { ScreenScrollView } from "../../../components/ui/ScreenScrollView";
import { useSearchToolbarInset } from "../../../components/ui/useBarInset";
import { useDebouncedValue } from "../../../state/queries";
import { useEnvironmentQuery } from "../../../state/query";
import { serverEnvironment } from "../../../state/server";
import { readEnvironmentScope } from "../../../state/session";
import { useAtomCommand } from "../../../state/use-atom-command";
import { SettingsScreen } from "../components/SettingsScreen";
import { SettingsSection } from "../components/SettingsSection";
import type { SettingsTarget } from "../settings-environment-filter";
import {
  ACP_REGISTRY_DRIVER,
  addableAgentKinds,
  planAgentCreate,
  registryAgentChoices,
  type AgentKind,
} from "./agent-list";
import { readSavedAgents, useAgentCommand, useAgentServer } from "./agent-hooks";

const COMMAND_OPTIONS = { reportFailure: false, reportDefect: false } as const;
const REGISTRY_SEARCH_DEBOUNCE_MS = 300;

export function SettingsAgentNewRouteScreen({
  route,
}: StaticScreenProps<{ readonly environmentId: EnvironmentId }>) {
  return <AddAgent key={route.params.environmentId} environmentId={route.params.environmentId} />;
}

/** First what to add (a built-in agent, or one found in the ACP Registry), then its name. */
function AddAgent({ environmentId }: { readonly environmentId: EnvironmentId }) {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const { environment, canManage } = useAgentServer(environmentId);
  const [query, setQuery] = useState("");
  const [chosen, setChosen] = useState<{ readonly kind: AgentKind; readonly name: string } | null>(
    null,
  );
  const search =
    environment && canManage && chosen === null
      ? {
          value: query,
          onChangeText: (text: string) =>
            setQuery(text.slice(0, ACP_REGISTRY_SEARCH_QUERY_MAX_LENGTH)),
          placeholder: gt`Search agents`,
          accessibilityLabel: gt`Search agents`,
          clearAccessibilityLabel: gt`Clear agent search`,
          mode: "inline" as const,
          compactToolbar: true,
        }
      : undefined;
  const searchToolbarInset = useSearchToolbarInset(search);
  return (
    <SettingsScreen title={gt`Add agent`} search={search}>
      <ScreenScrollView
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{
          paddingBottom: searchToolbarInset
            ? searchToolbarInset + 18
            : Math.max(insets.bottom, 18) + 18,
        }}
      >
        {!environment ? (
          <Text className="px-2 text-base text-foreground-muted">
            <T>Connect this server to add an agent.</T>
          </Text>
        ) : !canManage ? (
          <Text className="px-2 text-base text-foreground-muted">
            <T>This connection can see the agents but can't add them.</T>
          </Text>
        ) : chosen ? (
          <NameAgent
            environment={environment}
            kind={chosen.kind}
            initialName={chosen.name}
            onBack={() => setChosen(null)}
          />
        ) : (
          <ChooseAgent
            environment={environment}
            query={query}
            onChoose={(kind, name) => setChosen({ kind, name })}
          />
        )}
      </ScreenScrollView>
    </SettingsScreen>
  );
}

function ChooseAgent({
  environment,
  query,
  onChoose,
}: {
  readonly environment: SettingsTarget;
  readonly query: string;
  readonly onChoose: (kind: AgentKind, name: string) => void;
}) {
  const gt = useGT();
  const environmentId = environment.environmentId;
  const policy = environment.serverConfig.managedPolicy;
  const needle = query.trim().toLocaleLowerCase();
  const kinds = addableAgentKinds(policy).filter((kind) =>
    kind.label.toLocaleLowerCase().includes(needle),
  );
  const registryAllowed = isManagedDriverAllowed(policy, ACP_REGISTRY_DRIVER);
  const searched = useDebouncedValue(query.trim(), REGISTRY_SEARCH_DEBOUNCE_MS);
  const search = useEnvironmentQuery(
    registryAllowed
      ? serverEnvironment.searchAcpRegistry({
          environmentId,
          input: searched ? { query: searched } : { query: "", limit: ACP_REGISTRY_MAX_AGENTS },
        })
      : null,
  );
  const choices = search.data
    ? registryAgentChoices(search.data.agents, environment.serverConfig.settings.providerInstances)
    : null;
  const waiting = search.isPending || searched !== query.trim();

  return (
    <>
      {kinds.length > 0 ? (
        <SettingsSection title={gt`Built in`}>
          {kinds.map((kind, index) => (
            <View
              key={kind.driverKind}
              className={index > 0 ? "border-t border-border-subtle" : undefined}
            >
              <ListActionRow
                leading={<ProviderIcon provider={kind.driverKind} size={20} />}
                label={kind.label}
                onPress={() => onChoose({ type: "driver", driver: kind.driverKind }, kind.label)}
              />
            </View>
          ))}
        </SettingsSection>
      ) : null}
      {registryAllowed ? (
        <SettingsSection
          title={gt`ACP Registry`}
          trailing={waiting ? <AppActivityIndicator colorClassName="accent-icon" /> : undefined}
        >
          {search.error ? (
            <Text
              accessibilityRole="alert"
              selectable
              className="p-4 text-sm text-danger-foreground"
            >
              {search.error}
            </Text>
          ) : null}
          {choices === null ? (
            search.error ? null : (
              <Text className="p-4 text-sm text-foreground-muted">
                <T>Searching the registry…</T>
              </Text>
            )
          ) : choices.length === 0 ? (
            <Text className="p-4 text-sm text-foreground-muted">
              <T>No agents found. Try a broader search.</T>
            </Text>
          ) : (
            choices.map(({ agent, added }, index) => (
              <View
                key={agent.id}
                className={index > 0 ? "border-t border-border-subtle" : undefined}
              >
                <ListActionRow
                  leading={
                    <ProviderIcon provider={ACP_REGISTRY_DRIVER} iconUrl={agent.icon} size={20} />
                  }
                  label={agent.name}
                  description={agent.description || undefined}
                  detail={added ? gt`Added` : agent.version}
                  disabled={added}
                  onPress={() => onChoose({ type: "registry", agent }, agent.name)}
                />
              </View>
            ))
          )}
        </SettingsSection>
      ) : null}
      {kinds.length === 0 && !registryAllowed ? (
        <Text className="px-2 text-base text-foreground-muted">
          <T>This server's policy allows no other agents.</T>
        </Text>
      ) : null}
    </>
  );
}

function NameAgent({
  environment,
  kind,
  initialName,
  onBack,
}: {
  readonly environment: SettingsTarget;
  readonly kind: AgentKind;
  readonly initialName: string;
  readonly onBack: () => void;
}) {
  const gt = useGT();
  const messages = useMessages();
  const navigation = useNavigation();
  const [name, setName] = useState(initialName);
  const mutate = useAtomCommand(serverEnvironment.mutateProviderInstance, COMMAND_OPTIONS);
  const prepare = useAtomCommand(serverEnvironment.prepareAcpRegistryAgent, COMMAND_OPTIONS);
  const uninstall = useAtomCommand(
    serverEnvironment.uninstallAcpRegistryManagedBinary,
    COMMAND_OPTIONS,
  );
  const command = useAgentCommand();
  const [invalid, setInvalid] = useState<string | null>(null);
  const plan = planAgentCreate(
    {
      providerInstances: environment.serverConfig.settings.providerInstances,
      policy: environment.serverConfig.managedPolicy,
      kind,
      name,
    },
    messages,
  );
  const driver = kind.type === "driver" ? kind.driver : ACP_REGISTRY_DRIVER;
  const label =
    kind.type === "registry" ? kind.agent.name : (providerClients.get(driver)?.label ?? driver);

  function add() {
    const environmentId = environment.environmentId;
    if (!readEnvironmentScope(environmentId, AuthProvidersManageScope)) return;
    // Against the newest saved agents, before a registry agent is prepared: a create the server
    // would refuse downloads nothing. It saves under the id shown, refused once another agent has it.
    const checked = planAgentCreate(
      {
        providerInstances:
          readSavedAgents(environmentId) ?? environment.serverConfig.settings.providerInstances,
        policy: environment.serverConfig.managedPolicy,
        kind,
        name,
        ...("mutation" in plan ? { shownInstanceId: plan.mutation.instanceId } : {}),
      },
      messages,
    );
    if ("error" in checked) {
      setInvalid(checked.error);
      return;
    }
    setInvalid(null);
    const mutation = checked.mutation;
    const create = () =>
      mutate({ environmentId, input: { patch: {}, providerInstanceMutation: mutation } });
    // Preparing downloads or installs a registry agent on the server, so it waits for Add.
    const addRegistryAgent = async (
      agentId: string,
    ): Promise<AtomCommandResult<unknown, unknown>> => {
      const prepared = await prepare({ environmentId, input: { agentId } });
      if (prepared._tag === "Failure") return prepared;
      const created = await create();
      // A binary is the download the server can remove; an add whose reply was lost may have landed.
      if (
        created._tag === "Failure" &&
        !isAtomCommandOutcomeUnknown(created) &&
        prepared.value.distribution === "binary"
      ) {
        const cleaned = await uninstall({ environmentId, input: { agentId } });
        if (cleaned._tag === "Failure" || !cleaned.value.removed) {
          Dialog.alert(
            gt`${{ agent: label }} was not added`,
            gt`What was downloaded for it is still on ${{ server: environment.label }}. Adding it again uses it; to remove it, add the agent, then remove it.`,
          );
        }
      }
      return created;
    };
    void command
      .run("add", () => (kind.type === "registry" ? addRegistryAgent(kind.agent.id) : create()))
      .then((added) => {
        // Only from this page: Back while it ran already left it, and goBack would pop another.
        if (added && navigation.isFocused() && navigation.canGoBack()) navigation.goBack();
      });
  }

  return (
    <SettingsSection title={gt`New agent on ${{ server: environment.label }}`}>
      <View className="flex-row items-center gap-3 p-4">
        <ProviderIcon
          provider={driver}
          iconUrl={kind.type === "registry" ? kind.agent.icon : undefined}
          size={22}
        />
        <View className="min-w-0 flex-1 gap-0.5">
          <Text textRole="body" className="text-foreground" numberOfLines={1}>
            {label}
          </Text>
          {kind.type === "registry" ? (
            <Text textRole="footnote" className="text-foreground-muted" numberOfLines={1}>
              {gt`ACP Registry · ${{ version: kind.agent.version }}`}
            </Text>
          ) : null}
        </View>
      </View>
      <View className="gap-2 border-t border-border-subtle px-4 py-3">
        <TextInput
          accessibilityLabel={gt`Agent name`}
          className="rounded-lg border border-border-subtle px-3 py-2 text-base text-foreground"
          placeholderTextColorClassName="accent-foreground-muted"
          placeholder={gt`Name, e.g. Work`}
          autoCapitalize="words"
          autoCorrect={false}
          autoFocus
          editable={command.pending === null}
          maxLength={64}
          returnKeyType="done"
          value={name}
          onChangeText={(value) => {
            setInvalid(null);
            setName(value);
          }}
          onSubmitEditing={add}
        />
        {"mutation" in plan ? (
          <Text selectable textRole="footnote" className="text-foreground-muted">
            {gt`Saved as ${{ id: plan.mutation.instanceId }}`}
          </Text>
        ) : null}
        {kind.type === "registry" && kind.agent.distribution !== "binary" ? (
          // The server's uninstall removes only downloaded binaries, never an npm or uv package.
          <Text textRole="footnote" className="text-foreground-muted">
            {kind.agent.distribution === "npx"
              ? gt`Adding it installs its npm package on ${{ server: environment.label }}. Removing the agent later leaves the package there.`
              : gt`Adding it installs its Python package (uv) on ${{ server: environment.label }}. Removing the agent later leaves the package there.`}
          </Text>
        ) : null}
        {invalid || command.error ? (
          <Text accessibilityRole="alert" selectable className="text-danger-foreground">
            {invalid ?? command.error}
          </Text>
        ) : null}
        <View className="flex-row justify-end gap-2">
          <ControlPill
            variant="pill"
            label={gt`Back`}
            disabled={command.pending !== null}
            onPress={onBack}
          />
          <ControlPill
            variant="primary"
            label={
              command.pending !== "add"
                ? gt({ context: "verb, adds an agent" })`Add`
                : kind.type !== "registry"
                  ? gt`Adding…`
                  : kind.agent.distribution === "binary"
                    ? gt`Downloading…`
                    : gt`Preparing…`
            }
            disabled={command.pending !== null}
            onPress={add}
          />
        </View>
      </View>
    </SettingsSection>
  );
}
