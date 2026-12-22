import { useAtomValue } from "@effect/atom-react";
import {
  classifyMcpServerGroup,
  formatAgentSourcesCompact,
  GATEWAY_OFF_MESSAGES,
  gatewayOffImpact,
  groupMcpServers,
  isAgentMcpServerInT3,
  configOf,
  MCP_SERVER_GROUP_LABELS,
  mcpServerNote,
  mcpServerNoteCopy,
  mcpServerStartup,
  sortAgentMcpServers,
} from "@t3tools/client-runtime/tools-settings";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { writeAgentMcpServerOff } from "@t3tools/client-runtime/state/server";
import {
  type AgentMcpServer,
  AuthSettingsWriteScope,
  isManagedSettingPath,
  mcpServerTransportSummary,
  type McpGatewayServer,
  type McpServerConfig,
} from "@t3tools/contracts";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import { useGT, useMessages } from "gt-react-native";
import { useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { McpSignInSheet } from "../threads/McpSignInSheet";
import { SettingsScreen } from "./components/SettingsScreen";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSwitchRow } from "./components/SettingsSwitchRow";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";

/**
 * Settings → Tools, as on web: each environment's own MCP servers with the sign-ins T3 holds for
 * them, and the servers its agents load from their own configs. Adding and editing a server stay
 * on web and desktop.
 */
export function SettingsToolsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets, scopeConfigPending, selectedProjectKey } =
    useSettingsEnvironmentFilter();
  return (
    <SettingsScreen title={gt`Tools`} menus={[environmentMenu]}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {selectedTargets.length === 0 ? (
          <Text className="px-2 text-base text-foreground-muted">
            {scopeConfigPending
              ? gt`Loading…`
              : gt`Use the filter above to select a connected environment.`}
          </Text>
        ) : (
          selectedTargets.map((target) => (
            <EnvironmentTools
              key={target.environmentId}
              target={target}
              labelled={selectedTargets.length > 1}
              projectScoped={selectedProjectKey !== null}
            />
          ))
        )}
      </ScrollView>
    </SettingsScreen>
  );
}

type RenderStartup = (
  name: string,
  server: McpServerConfig | AgentMcpServer | undefined,
) => ReactNode;

function EnvironmentTools(props: {
  readonly target: SettingsTarget;
  readonly labelled: boolean;
  readonly projectScoped: boolean;
}) {
  const gt = useGT();
  const environmentId = props.target.environmentId;
  const settings = props.target.serverConfig.settings;
  const policy = props.target.serverConfig.managedPolicy;
  // Changing servers and reading other agents' configs both need the providers permission.
  const canManage = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(environmentId),
  );
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  // The environment's servers are environment-wide, like the other settings a project can't change.
  const canEdit = canManage && canWriteSettings && !props.projectScoped;
  const editDisabledReason =
    canManage && !canWriteSettings
      ? gt`This connection lacks permission to change settings on the selected environment.`
      : canManage && props.projectScoped
        ? gt`These servers apply to the whole environment. Select All projects to change them.`
        : undefined;
  const managed = policy && gt`Managed by ${{ organization: policy.organization }}.`;
  const lockedReason = (name: string) =>
    isManagedSettingPath(policy, `mcpServers.${name}`) ? managed : undefined;
  const agentServersLockedReason = isManagedSettingPath(policy, "disabledAgentMcpServers")
    ? managed
    : undefined;
  const gatewayLockedReason = isManagedSettingPath(policy, "mcpGatewayEnabled")
    ? managed
    : undefined;
  const update = useAtomCommand(serverEnvironment.updateSettings);
  const alertFailure = useFailureAlert();
  const startup: RenderStartup = (name, server) => {
    const state = mcpServerStartup(settings, policy, name, server);
    if (!canManage || !state) return null;
    const label = gt`Start with every Claude session`;
    return (
      <View className="min-h-12 flex-row items-center gap-3">
        <Text textRole="body" className="flex-1 text-foreground">
          {label}
        </Text>
        <ThemedSwitch
          accessibilityLabel={`${name}, ${label}`}
          disabled={!canEdit || state.disabled}
          value={state.value}
          onValueChange={(eager) =>
            void update({
              environmentId,
              input: { patch: { setMcpServerEager: { name, eager } } },
            }).then(alertFailure)
          }
        />
      </View>
    );
  };
  const titled = (title: string) =>
    props.labelled ? gt`${{ title }} · ${{ label: props.target.label }}` : title;

  return (
    <>
      <SettingsSection title={titled(gt`MCP gateway`)}>
        <SettingsSwitchRow
          icon="server.rack"
          label={gt`MCP gateway`}
          subtitle={
            gatewayLockedReason ??
            (props.projectScoped
              ? gt`Environment-wide setting. Select All projects to change it.`
              : gt`Agents reach HTTP MCP servers through T3 Code, which signs them in and keeps the sign-in out of the agent's config. Servers signed in elsewhere sign in again here. Open threads switch over when their agent restarts.`)
          }
          value={settings.mcpGatewayEnabled}
          disabled={!canWriteSettings || props.projectScoped || gatewayLockedReason !== undefined}
          onValueChange={(mcpGatewayEnabled) =>
            void update({
              environmentId,
              input: { patch: { mcpGatewayEnabled } },
            }).then(alertFailure)
          }
        />
      </SettingsSection>
      <McpServerSection
        environmentId={environmentId}
        title={titled(gt`MCP servers`)}
        configs={settings.mcpServers}
        startup={startup}
        canManage={canManage}
        canEdit={canEdit}
        editDisabledReason={editDisabledReason}
        lockedReason={lockedReason}
      />
      {canManage ? (
        <AgentMcpServerSection
          environmentId={environmentId}
          title={titled(gt`Found in your agents`)}
          settings={settings}
          startup={startup}
          canSwitch={
            canWriteSettings && !props.projectScoped && agentServersLockedReason === undefined
          }
          lockedReason={agentServersLockedReason}
        />
      ) : null}
    </>
  );
}

function McpServerSection(props: {
  readonly environmentId: SettingsTarget["environmentId"];
  readonly title: string;
  readonly startup: RenderStartup;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly editDisabledReason: string | undefined;
  readonly lockedReason: (name: string) => string | undefined;
}) {
  const gt = useGT();
  const m = useMessages();
  const query = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({ environmentId: props.environmentId, input: {} }),
  );
  const [signingIn, setSigningIn] = useState<string | null>(null);
  const notices = [
    query.data === null ? null : gatewayOffImpact(query.data.enabled, query.data.servers),
  ].flatMap((impact) => (impact === null ? [] : [m(GATEWAY_OFF_MESSAGES[impact])]));
  if (props.editDisabledReason !== undefined) notices.push(props.editDisabledReason);
  const footer = notices.length > 0 ? notices.join("\n") : undefined;

  if (query.data === null) {
    return (
      <SettingsSection title={props.title} {...(footer === undefined ? {} : { footer })}>
        {query.error === null ? (
          <StatusRow>
            <AppActivityIndicator size="small" />
            <Text textRole="body" className="flex-1 text-foreground-muted">
              {gt`Checking your MCP servers…`}
            </Text>
          </StatusRow>
        ) : (
          <ToolRow
            title={gt`Couldn't check your MCP servers`}
            detail={query.error}
            actions={<RowAction label={gt`Try again`} onPress={() => query.refresh()} />}
          />
        )}
      </SettingsSection>
    );
  }
  if (query.data.servers.length === 0) {
    return (
      <SettingsSection title={props.title} {...(footer === undefined ? {} : { footer })}>
        <ToolRow
          title={gt`No MCP servers`}
          detail={gt`No MCP servers configured on this environment.`}
        />
      </SettingsSection>
    );
  }
  const { groups, showGroupHeaders } = groupMcpServers(query.data.servers);
  return (
    <View className="gap-6">
      {groups.map(({ group, servers }, index) => (
        <SettingsSection
          key={group}
          title={
            showGroupHeaders
              ? index === 0
                ? `${props.title} · ${m(MCP_SERVER_GROUP_LABELS[group])}`
                : m(MCP_SERVER_GROUP_LABELS[group])
              : props.title
          }
          {...(footer !== undefined && index === groups.length - 1 ? { footer } : {})}
        >
          {servers.map((server, rowIndex) => (
            <McpServerRow
              key={server.name}
              environmentId={props.environmentId}
              server={server}
              config={configOf(props.configs, server.name)}
              startup={props.startup}
              separated={rowIndex > 0}
              canManage={props.canManage}
              canEdit={props.canEdit && props.lockedReason(server.name) === undefined}
              lockedReason={props.lockedReason(server.name)}
              isRefreshing={query.isPending}
              onSignIn={() => setSigningIn(server.name)}
              onRecheck={() => query.refresh()}
            />
          ))}
        </SettingsSection>
      ))}
      {signingIn !== null ? (
        <McpSignInSheet
          environmentId={props.environmentId}
          target={{ gateway: true, server: signingIn }}
          onClose={() => setSigningIn(null)}
        />
      ) : null}
    </View>
  );
}

function McpServerRow(props: {
  readonly environmentId: SettingsTarget["environmentId"];
  readonly server: McpGatewayServer;
  readonly startup: RenderStartup;
  readonly config: McpServerConfig | undefined;
  readonly separated: boolean;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly lockedReason: string | undefined;
  readonly isRefreshing: boolean;
  readonly onSignIn: () => void;
  readonly onRecheck: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { server, config } = props;
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut);
  const save = useAtomCommand(serverEnvironment.updateSettings);
  const [busy, setBusy] = useState(false);
  const note = mcpServerNote(server, config);
  const copy = note === null ? null : mcpServerNoteCopy(note, false);
  const offersSignIn = server.signIn === "signed-out" && server.unavailable === undefined;
  const alertFailure = useFailureAlert();
  const run = async (action: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    setBusy(true);
    alertFailure(await action());
    setBusy(false);
  };
  const remove = () =>
    void Dialog.confirm({
      title: gt`Remove ${{ server: server.name }}?`,
      message:
        config?.transport.type === "http"
          ? gt`T3 Code signs out unless another configuration uses this sign-in.`
          : gt`Agents stop getting it from T3 Code.`,
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: () =>
        void run(async () => {
          if (config?.transport.type === "http") {
            const result = await signOut({
              environmentId: props.environmentId,
              input: { server: server.name, removingFrom: null },
            });
            if (result._tag === "Failure") return result;
          }
          return save({
            environmentId: props.environmentId,
            input: { patch: { mcpServers: { [server.name]: null } } },
          });
        }),
    });

  const actions: ReactNode[] = [];
  if (props.canManage) {
    if (server.signIn === "signed-in") {
      actions.push(
        <RowAction
          key="sign-out"
          label={gt`Sign out`}
          accessibilityLabel={gt`Sign out of ${{ server: server.name }}`}
          disabled={busy}
          onPress={() =>
            void run(() =>
              signOut({ environmentId: props.environmentId, input: { server: server.name } }),
            )
          }
        />,
      );
    } else if (classifyMcpServerGroup(server) === "needs-sign-in") {
      actions.push(
        <RowAction
          key="sign-in"
          label={gt`Sign in`}
          accessibilityLabel={gt`Sign in to ${{ server: server.name }}`}
          disabled={!offersSignIn}
          onPress={props.onSignIn}
        />,
      );
    } else if (note?.kind === "unreachable") {
      actions.push(
        <RowAction
          key="recheck"
          label={props.isRefreshing ? gt`Checking…` : gt`Check again`}
          accessibilityLabel={gt`Check ${{ server: server.name }} again`}
          disabled={props.isRefreshing}
          onPress={props.onRecheck}
        />,
      );
    }
    if (config !== undefined && config.enabled === false) {
      actions.push(
        <RowAction
          key="turn-on"
          label={gt({ context: "lets agents load an MCP server again" })`Turn on`}
          accessibilityLabel={gt`Turn ${{ server: server.name }} back on for agents in T3 Code`}
          disabled={busy || !props.canEdit}
          onPress={() =>
            void run(() =>
              save({
                environmentId: props.environmentId,
                input: { patch: { mcpServers: { [server.name]: { ...config, enabled: true } } } },
              }),
            )
          }
        />,
      );
    }
    if (config !== undefined) {
      actions.push(
        <RowAction
          key="remove"
          label={gt`Remove`}
          accessibilityLabel={gt`Remove ${{ server: server.name }} from T3 Code`}
          tone="danger"
          disabled={busy || !props.canEdit}
          onPress={remove}
        />,
      );
    }
  }

  return (
    <ToolRow
      title={server.name}
      startup={props.startup(server.name, config)}
      dimmed={server.unavailable === "turned-off"}
      detail={server.summary}
      mono
      note={copy === null ? undefined : `${m(copy.label)} · ${m(copy.detail)}`}
      locked={props.lockedReason}
      separated={props.separated}
      actions={actions.length > 0 ? actions : undefined}
    />
  );
}

function AgentMcpServerSection(props: {
  readonly environmentId: SettingsTarget["environmentId"];
  readonly title: string;
  readonly startup: RenderStartup;
  readonly settings: SettingsTarget["serverConfig"]["settings"];
  readonly canSwitch: boolean;
  /** Why an administrator's policy keeps the agents' servers that are off as they are. */
  readonly lockedReason: string | undefined;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.agentMcpServers({ environmentId: props.environmentId, input: {} }),
  );
  const updateSettings = useAtomCommand(serverEnvironment.updateSettings);
  const perServerUpdates = useAtomValue(
    serverEnvironment.configValueAtom(props.environmentId),
    (config) => config?.environment.capabilities.agentMcpServerUpdates === true,
  );
  const { settings } = props;
  const isOff = (name: string) => isAgentMcpServerOff(settings, name);
  const alertFailure = useFailureAlert();
  const turnOn = async (name: string) => {
    if (perServerUpdates) {
      alertFailure(
        await updateSettings({
          environmentId: props.environmentId,
          input: { patch: { setAgentMcpServerOff: { name, off: false } } },
        }),
      );
      return;
    }
    const result = await writeAgentMcpServerOff(
      props.environmentId,
      settings.disabledAgentMcpServers,
      { server: name, off: false },
      (disabledAgentMcpServers) =>
        updateSettings({
          environmentId: props.environmentId,
          input: { patch: { disabledAgentMcpServers } },
        }),
    );
    alertFailure(result);
  };
  const turnOnAction = (name: string) => (
    <RowAction
      label={gt({ context: "lets agents load an MCP server again" })`Turn on`}
      accessibilityLabel={gt`Turn ${{ server: name }} back on for agents in T3 Code`}
      disabled={!props.canSwitch}
      onPress={() => void turnOn(name)}
    />
  );
  const footer = [
    gt`Servers from your agents' own configs. Add one to T3 Code from web or desktop.`,
    props.lockedReason,
  ]
    .filter((line) => line !== undefined)
    .join("\n");

  if (query.data === null) {
    return (
      <SettingsSection title={props.title} footer={footer}>
        {query.error === null ? (
          <StatusRow>
            <AppActivityIndicator size="small" />
            <Text textRole="body" className="flex-1 text-foreground-muted">
              {gt`Reading your agents' configs…`}
            </Text>
          </StatusRow>
        ) : (
          <ToolRow
            title={gt`Couldn't read your agents' configs`}
            detail={query.error}
            actions={<RowAction label={gt`Try again`} onPress={() => query.refresh()} />}
          />
        )}
        {/* Turning one back on needs only settings, not the configs being read. */}
        {settings.disabledAgentMcpServers.filter(isOff).map((name) => (
          <ToolRow key={`off:${name}`} title={name} dimmed separated actions={turnOnAction(name)} />
        ))}
      </SettingsSection>
    );
  }
  const servers = sortAgentMcpServers(query.data.servers, settings.mcpServers);
  // A disabled server may come from a file T3 doesn't read, such as a plugin's.
  const found = new Set(query.data.servers.map((server) => server.name));
  const unlisted = settings.disabledAgentMcpServers.filter(
    (name) => isOff(name) && !found.has(name),
  );
  return (
    <SettingsSection title={props.title} footer={footer}>
      {servers.length === 0 && unlisted.length === 0 ? (
        <ToolRow
          title={gt`No MCP servers found`}
          detail={gt`None of Claude, Codex, Grok Build, Kiro, Antigravity or fx names one in its config.`}
        />
      ) : null}
      {servers.map((server, index) => {
        const added = isAgentMcpServerInT3(server, settings.mcpServers);
        const off = isOff(server.name);
        const summary =
          server.transport === undefined
            ? server.unsupported === "sse"
              ? gt`SSE transport`
              : undefined
            : mcpServerTransportSummary(server.transport);
        return (
          <ToolRow
            key={`${server.name}\n${server.sources.map((source) => `${source.file}:${source.project ?? ""}`).join("\n")}`}
            title={server.name}
            startup={added ? null : props.startup(server.name, server)}
            dimmed={added || off || server.transport === undefined}
            detail={summary}
            mono={server.transport !== undefined}
            note={formatAgentSourcesCompact(server.sources)}
            status={
              off
                ? undefined
                : added
                  ? gt({ context: "agent MCP server already added to T3 Code" })`Added`
                  : server.transport === undefined
                    ? gt({ context: "agent MCP server uses unsupported transport" })`Unsupported`
                    : undefined
            }
            separated={index > 0}
            actions={off ? turnOnAction(server.name) : undefined}
          />
        );
      })}
      {unlisted.map((name, index) => (
        <ToolRow
          key={`off:${name}`}
          title={name}
          dimmed
          separated={servers.length + index > 0}
          actions={turnOnAction(name)}
        />
      ))}
    </SettingsSection>
  );
}

/** The commands here only log a failure, so the user hears about it this way. */
function useFailureAlert() {
  const gt = useGT();
  const m = useMessages();
  return (result: AtomCommandResult<unknown, unknown>) => {
    if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
    Dialog.alert(
      gt`The settings could not be saved.`,
      errorDisplayMessage(squashAtomCommandFailure(result), m) ??
        gt`The environment request failed.`,
    );
  };
}

function StatusRow(props: { readonly children: ReactNode }) {
  return (
    <View
      accessibilityRole="progressbar"
      className="min-h-14 flex-row items-center gap-3 px-4 py-3"
    >
      {props.children}
    </View>
  );
}

function ToolRow(props: {
  readonly startup?: ReactNode;
  readonly title: string;
  readonly detail?: string | undefined;
  readonly mono?: boolean;
  readonly note?: string | undefined;
  readonly status?: string | undefined;
  readonly locked?: string | undefined;
  readonly dimmed?: boolean;
  readonly separated?: boolean;
  readonly actions?: ReactNode;
}) {
  return (
    <View
      className={`min-h-14 gap-2 px-4 py-3 ${props.separated ? "border-t border-border-subtle" : ""}`}
    >
      <View className="flex-row items-center gap-3">
        <Text
          textRole="body"
          numberOfLines={1}
          className={`flex-1 ${props.dimmed ? "text-foreground-muted" : "text-foreground"}`}
        >
          {props.title}
        </Text>
        {props.status === undefined ? null : (
          <Text textRole="footnote" className="text-foreground-muted">
            {props.status}
          </Text>
        )}
      </View>
      {props.detail === undefined ? null : (
        <Text
          textRole="footnote"
          numberOfLines={2}
          className={`text-foreground-muted ${props.mono ? "font-mono" : ""}`}
        >
          {props.detail}
        </Text>
      )}
      {props.note === undefined ? null : (
        <Text textRole="footnote" className="text-foreground-muted">
          {props.note}
        </Text>
      )}
      {props.locked === undefined ? null : (
        <Text textRole="footnote" className="text-foreground-muted">
          {props.locked}
        </Text>
      )}
      {props.startup}
      {props.actions === undefined ? null : (
        <View className="flex-row flex-wrap justify-end gap-1">{props.actions}</View>
      )}
    </View>
  );
}

function RowAction(props: {
  readonly label: string;
  readonly accessibilityLabel?: string;
  readonly tone?: "danger";
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={props.accessibilityLabel ?? props.label}
      accessibilityState={{ disabled: props.disabled === true }}
      className="min-h-[44px] justify-center px-3 active:opacity-60 disabled:opacity-45"
      disabled={props.disabled === true}
      onPress={props.onPress}
    >
      <Text
        className={`text-sm font-t3-medium ${props.tone === "danger" ? "text-danger-foreground" : "text-primary-text"}`}
      >
        {props.label}
      </Text>
    </Pressable>
  );
}
