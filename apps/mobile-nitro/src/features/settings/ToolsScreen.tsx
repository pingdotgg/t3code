import { useAtomRefresh, useAtomValue } from "@effect/atom-react";
import {
  type AtomCommandResult,
  isAtomCommandInterrupted,
  runAtomCommand,
  squashAtomCommandFailure,
} from "@t3tools/client-runtime/state/runtime";
import { errorDisplayMessage } from "@t3tools/client-runtime/errors";
import { writeAgentMcpServerOff } from "@t3tools/client-runtime/state/server";
import {
  classifyMcpServerGroup,
  configOf,
  formatAgentSourcesCompact,
  GATEWAY_OFF_MESSAGES,
  gatewayOffImpact,
  groupMcpServers,
  isAgentMcpServerInT3,
  MCP_SERVER_GROUP_LABELS,
  mcpServerNote,
  mcpServerNoteCopy,
  mcpServerStartup,
  sortAgentMcpServers,
} from "@t3tools/client-runtime/tools-settings";
import {
  type AgentMcpServer,
  AuthSettingsWriteScope,
  type EnvironmentId,
  isManagedSettingPath,
  type McpGatewayServer,
  type McpServerConfig,
  mcpServerTransportSummary,
  type ServerSettingsPatch,
} from "@t3tools/contracts";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import { AsyncResult, type Atom } from "effect/reactivity";
import { msg } from "gt-i18n";
import { type ReactNode, useState } from "react";
import { Text, View } from "nitro-ui-renderer";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { formatQueryError } from "../../state/forge.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { Pressable } from "../../ui/Pressable.tsx";
import { useTheme } from "../../ui/theme.ts";
import { alert, confirmAlert } from "../../ui/uikit.ts";
import { openMcpSignInSheet } from "../thread/McpSignInSheet.tsx";
import { Note, SETTINGS_SECTION_GAP, SettingsPage, ToggleRow } from "./controls.tsx";
import {
  type SettingsTarget,
  useSettingsEnvironmentMenu,
  useSettingsScopeFilter,
} from "./EnvironmentPicker.tsx";

export const TOOLS_TITLE = msg("Tools");

function useQuery<A, E>(atom: Atom.Atom<AsyncResult.AsyncResult<A, E>>) {
  const result = useAtomValue(atom);
  const refresh = useAtomRefresh(atom);
  return {
    data: AsyncResult.getOrElse(result, () => null),
    error: result._tag === "Failure" ? formatQueryError(result.cause) : null,
    isPending: result.waiting,
    refresh,
  };
}

/** The commands here only log a failure, so the user hears about it this way. */
const alertFailure = (result: AtomCommandResult<unknown, unknown>) => {
  if (result._tag !== "Failure" || isAtomCommandInterrupted(result)) return;
  alert(
    mNow(msg("The settings could not be saved.")),
    errorDisplayMessage(squashAtomCommandFailure(result), mNow) ??
      mNow(msg("The environment request failed.")),
  );
};

const quiet = { reportFailure: false, reportDefect: false } as const;

/**
 * apps/mobile's Settings → Tools, as on web: each environment's own MCP servers with the sign-ins
 * T3 holds for them, and the servers its agents load from their own configs. Adding and editing a
 * server stay on web and desktop.
 */
export function ToolsScreen() {
  const m = useMessages();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets, selectedProjectKey } = useSettingsScopeFilter();
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(TOOLS_TITLE) }}
        {...(environmentMenu.filters === null ? {} : { filters: environmentMenu.filters })}
      />
      <SettingsPage lazy>
        {selectedTargets.length === 0 ? (
          <Note>{m(msg("Use the filter above to select a connected environment."))}</Note>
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
      </SettingsPage>
    </View>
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
  const m = useMessages();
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
      ? m(msg("This connection lacks permission to change settings on the selected environment."))
      : canManage && props.projectScoped
        ? m(
            msg(
              "These servers apply to the whole environment. Select All projects to change them.",
            ),
          )
        : undefined;
  const managed =
    policy === undefined ? undefined : m(msg`Managed by ${{ organization: policy.organization }}.`);
  const lockedReason = (name: string) =>
    isManagedSettingPath(policy, `mcpServers.${name}`) ? managed : undefined;
  const agentServersLockedReason = isManagedSettingPath(policy, "disabledAgentMcpServers")
    ? managed
    : undefined;
  const titled = (title: string) =>
    props.labelled ? m(msg`${{ title }} · ${{ label: props.target.label }}`) : title;
  const run = async (command: Promise<AtomCommandResult<unknown, unknown>>) => {
    const result = await command;
    alertFailure(result);
    return result;
  };

  const startup: RenderStartup = (name, server) => {
    const state = mcpServerStartup(settings, policy, name, server);
    if (!canManage || !state) return null;
    return (
      <ToggleRow
        title={m(msg("Start with every Claude session"))}
        value={state.value}
        disabled={!canEdit || state.disabled}
        onChange={(eager) =>
          void run(
            runAtomCommand(
              appAtomRegistry,
              serverEnvironment.updateSettings,
              { environmentId, input: { patch: { setMcpServerEager: { name, eager } } } },
              quiet,
            ),
          )
        }
      />
    );
  };
  // SettingsPage spaces only its own blocks, and this component is one block.
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      <McpServerSections
        environmentId={environmentId}
        title={titled(m(msg("MCP servers")))}
        configs={settings.mcpServers}
        startup={startup}
        canManage={canManage}
        canEdit={canEdit}
        editDisabledReason={editDisabledReason}
        lockedReason={lockedReason}
        run={run}
      />
      {canManage ? (
        <AgentMcpServerSection
          environmentId={environmentId}
          title={titled(m(msg("Found in your agents")))}
          settings={settings}
          startup={startup}
          canSwitch={
            canWriteSettings && !props.projectScoped && agentServersLockedReason === undefined
          }
          lockedReason={agentServersLockedReason}
          run={run}
        />
      ) : null}
    </View>
  );
}

type Run = (
  command: Promise<AtomCommandResult<unknown, unknown>>,
) => Promise<AtomCommandResult<unknown, unknown>>;

function McpServerSections(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly startup: RenderStartup;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly editDisabledReason: string | undefined;
  readonly lockedReason: (name: string) => string | undefined;
  readonly run: Run;
}) {
  const m = useMessages();
  const query = useQuery(
    serverEnvironment.mcpGatewayServers({ environmentId: props.environmentId, input: {} }),
  );
  const notices: string[] = [];
  const impact =
    query.data === null ? null : gatewayOffImpact(query.data.enabled, query.data.servers);
  if (impact !== null) notices.push(m(GATEWAY_OFF_MESSAGES[impact]));
  if (props.editDisabledReason !== undefined) notices.push(props.editDisabledReason);
  const footer = notices.length > 0 ? notices.join("\n") : undefined;
  const footerProps = footer === undefined ? {} : { footer };

  if (query.data === null) {
    return (
      <GroupedSection title={props.title} {...footerProps}>
        {query.error === null ? (
          <ToolRow title={m(msg("Checking your MCP servers…"))} dimmed />
        ) : (
          <ToolRow
            title={m(msg("Couldn't check your MCP servers"))}
            detail={query.error}
            actions={[
              <RowAction key="retry" label={m(msg("Try again"))} onPress={query.refresh} />,
            ]}
          />
        )}
      </GroupedSection>
    );
  }
  if (query.data.servers.length === 0) {
    return (
      <GroupedSection title={props.title} {...footerProps}>
        <ToolRow
          title={m(msg("No MCP servers"))}
          detail={m(msg("No MCP servers configured on this environment."))}
        />
      </GroupedSection>
    );
  }
  const { groups, showGroupHeaders } = groupMcpServers(query.data.servers);
  // SettingsPage spaces only its own blocks, and this component is one block.
  return (
    <View layout={{ gap: SETTINGS_SECTION_GAP }}>
      {groups.map(({ group, servers }, index) => (
        <GroupedSection
          key={group}
          title={
            showGroupHeaders
              ? index === 0
                ? `${props.title} · ${m(MCP_SERVER_GROUP_LABELS[group])}`
                : m(MCP_SERVER_GROUP_LABELS[group])
              : props.title
          }
          {...(index === groups.length - 1 ? footerProps : {})}
        >
          {servers.map((server) => (
            <McpServerRow
              key={server.name}
              environmentId={props.environmentId}
              server={server}
              config={configOf(props.configs, server.name)}
              startup={props.startup}
              canManage={props.canManage}
              canEdit={props.canEdit && props.lockedReason(server.name) === undefined}
              lockedReason={props.lockedReason(server.name)}
              isRefreshing={query.isPending}
              onRecheck={query.refresh}
              run={props.run}
            />
          ))}
        </GroupedSection>
      ))}
    </View>
  );
}

function McpServerRow(props: {
  readonly environmentId: EnvironmentId;
  readonly server: McpGatewayServer;
  readonly startup: RenderStartup;
  readonly config: McpServerConfig | undefined;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly lockedReason: string | undefined;
  readonly isRefreshing: boolean;
  readonly onRecheck: () => void;
  readonly run: Run;
}) {
  const m = useMessages();
  const { server, config, environmentId } = props;
  const [busy, setBusy] = useState(false);
  const note = mcpServerNote(server, config);
  const copy = note === null ? null : mcpServerNoteCopy(note, false);
  const offersSignIn = server.signIn === "signed-out" && server.unavailable === undefined;
  const busyWhile = async (action: () => Promise<unknown>) => {
    setBusy(true);
    await action();
    setBusy(false);
  };
  const signOut = (removingFrom?: null) =>
    props.run(
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.mcpGatewaySignOut,
        {
          environmentId,
          input: { server: server.name, ...(removingFrom === null ? { removingFrom } : {}) },
        },
        quiet,
      ),
    );
  const save = (patch: ServerSettingsPatch) =>
    props.run(
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch } },
        quiet,
      ),
    );
  const remove = async () => {
    if (config === undefined) return;
    const http = config.transport.type === "http";
    const confirmed = await confirmAlert({
      title: m(msg`Remove ${{ server: server.name }}?`),
      message: http
        ? m(msg("T3 Code signs out unless another configuration uses this sign-in."))
        : m(msg("Agents stop getting it from T3 Code.")),
      confirmTitle: m(msg("Remove")),
      destructive: true,
    });
    if (!confirmed) return;
    await busyWhile(async () => {
      if (http && (await signOut(null))._tag === "Failure") return;
      await save({ mcpServers: { [server.name]: null } });
    });
  };

  const actions: ReactNode[] = [];
  if (props.canManage) {
    if (server.signIn === "signed-in") {
      actions.push(
        <RowAction
          key="sign-out"
          label={m(msg("Sign out"))}
          disabled={busy}
          onPress={() => void busyWhile(() => signOut())}
        />,
      );
    } else if (classifyMcpServerGroup(server) === "needs-sign-in") {
      actions.push(
        <RowAction
          key="sign-in"
          label={m(msg("Sign in"))}
          disabled={!offersSignIn}
          onPress={() =>
            openMcpSignInSheet({ environmentId, target: { gateway: true, server: server.name } })
          }
        />,
      );
    } else if (note?.kind === "unreachable") {
      actions.push(
        <RowAction
          key="recheck"
          label={props.isRefreshing ? m(msg("Checking…")) : m(msg("Check again"))}
          disabled={props.isRefreshing}
          onPress={props.onRecheck}
        />,
      );
    }
    if (config !== undefined && config.enabled === false) {
      actions.push(
        <RowAction
          key="turn-on"
          label={m(msg({ context: "lets agents load an MCP server again" })`Turn on`)}
          disabled={busy || !props.canEdit}
          onPress={() =>
            void busyWhile(() =>
              save({ mcpServers: { [server.name]: { ...config, enabled: true } } }),
            )
          }
        />,
      );
    }
    if (config !== undefined) {
      actions.push(
        <RowAction
          key="remove"
          label={m(msg("Remove"))}
          tone="danger"
          disabled={busy || !props.canEdit}
          onPress={() => void remove()}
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
      notes={[
        copy === null ? undefined : `${m(copy.label)} · ${m(copy.detail)}`,
        props.lockedReason,
      ]}
      actions={actions}
    />
  );
}

function AgentMcpServerSection(props: {
  readonly environmentId: EnvironmentId;
  readonly title: string;
  readonly startup: RenderStartup;
  readonly settings: SettingsTarget["serverConfig"]["settings"];
  readonly canSwitch: boolean;
  /** Why an administrator's policy keeps the agents' servers that are off as they are. */
  readonly lockedReason: string | undefined;
  readonly run: Run;
}) {
  const m = useMessages();
  const query = useQuery(
    serverEnvironment.agentMcpServers({ environmentId: props.environmentId, input: {} }),
  );
  const perServerUpdates = useAtomValue(
    serverEnvironment.configValueAtom(props.environmentId),
    (config) => config?.environment.capabilities.agentMcpServerUpdates === true,
  );
  const { settings, environmentId } = props;
  const updateSettings = (patch: ServerSettingsPatch) =>
    props.run(
      runAtomCommand(
        appAtomRegistry,
        serverEnvironment.updateSettings,
        { environmentId, input: { patch } },
        quiet,
      ),
    );
  const turnOn = (name: string) =>
    perServerUpdates
      ? updateSettings({ setAgentMcpServerOff: { name, off: false } })
      : writeAgentMcpServerOff(
          environmentId,
          settings.disabledAgentMcpServers,
          { server: name, off: false },
          (disabledAgentMcpServers) => updateSettings({ disabledAgentMcpServers }),
        );
  const turnOnAction = (name: string) => [
    <RowAction
      key="turn-on"
      label={m(msg({ context: "lets agents load an MCP server again" })`Turn on`)}
      disabled={!props.canSwitch}
      onPress={() => void turnOn(name)}
    />,
  ];
  const footer = [
    m(msg("Servers from your agents' own configs. Add one to T3 Code from web or desktop.")),
    props.lockedReason,
  ]
    .filter((line) => line !== undefined)
    .join("\n");

  if (query.data === null) {
    return (
      <GroupedSection title={props.title} footer={footer}>
        {query.error === null ? (
          <ToolRow title={m(msg("Reading your agents' configs…"))} dimmed />
        ) : (
          <ToolRow
            title={m(msg("Couldn't read your agents' configs"))}
            detail={query.error}
            actions={[
              <RowAction key="retry" label={m(msg("Try again"))} onPress={query.refresh} />,
            ]}
          />
        )}
        {/* Turning one back on needs only settings, not the configs being read. */}
        {settings.disabledAgentMcpServers
          .filter((name) => isAgentMcpServerOff(settings, name))
          .map((name) => (
            <ToolRow key={`off:${name}`} title={name} dimmed actions={turnOnAction(name)} />
          ))}
      </GroupedSection>
    );
  }
  const servers = sortAgentMcpServers(query.data.servers, settings.mcpServers);
  // A disabled server may come from a file T3 doesn't read, such as a plugin's.
  const found = new Set(query.data.servers.map((server) => server.name));
  const unlisted = settings.disabledAgentMcpServers.filter(
    (name) => isAgentMcpServerOff(settings, name) && !found.has(name),
  );
  if (servers.length === 0 && unlisted.length === 0) {
    return (
      <GroupedSection title={props.title} footer={footer}>
        <ToolRow
          title={m(msg("No MCP servers found"))}
          detail={m(
            msg(
              "None of Claude, Codex, Grok Build, Kiro, Antigravity or fx names one in its config.",
            ),
          )}
        />
      </GroupedSection>
    );
  }
  return (
    <GroupedSection title={props.title} footer={footer}>
      {[
        ...servers.map((server) => {
          const added = isAgentMcpServerInT3(server, settings.mcpServers);
          const off = isAgentMcpServerOff(settings, server.name);
          return (
            <ToolRow
              key={`${server.name}\n${server.sources.map((source) => `${source.file}:${source.project ?? ""}`).join("\n")}`}
              title={server.name}
              startup={added ? null : props.startup(server.name, server)}
              dimmed={added || off || server.transport === undefined}
              detail={
                server.transport === undefined
                  ? server.unsupported === "sse"
                    ? m(msg("SSE transport"))
                    : undefined
                  : mcpServerTransportSummary(server.transport)
              }
              notes={[formatAgentSourcesCompact(server.sources)]}
              status={
                off
                  ? undefined
                  : added
                    ? m(msg({ context: "agent MCP server already added to T3 Code" })`Added`)
                    : server.transport === undefined
                      ? m(
                          msg({
                            context: "agent MCP server uses unsupported transport",
                          })`Unsupported`,
                        )
                      : undefined
              }
              actions={off ? turnOnAction(server.name) : []}
            />
          );
        }),
        ...unlisted.map((name) => (
          <ToolRow key={`off:${name}`} title={name} dimmed actions={turnOnAction(name)} />
        )),
      ]}
    </GroupedSection>
  );
}

function ToolRow(props: {
  readonly startup?: ReactNode;
  readonly title: string;
  readonly detail?: string | undefined;
  readonly notes?: ReadonlyArray<string | undefined>;
  readonly status?: string | undefined;
  readonly dimmed?: boolean;
  readonly actions?: ReadonlyArray<ReactNode>;
}) {
  const theme = useTheme();
  const notes = (props.notes ?? []).filter((note): note is string => note !== undefined);
  return (
    <View layout={{ gap: 4, paddingLeft: 18, paddingRight: 18, paddingTop: 12, paddingBottom: 12 }}>
      <View layout={{ flexDirection: "row", alignItems: "center", gap: 12 }}>
        <Text
          fontSize={17}
          color={props.dimmed === true ? theme.muted : theme.foreground}
          numberOfLines={1}
          layout={{ flex: 1 }}
        >
          {props.title}
        </Text>
        {props.status === undefined ? null : (
          <Text fontSize={14} color={theme.muted}>
            {props.status}
          </Text>
        )}
      </View>
      {props.detail === undefined ? null : (
        <Text fontSize={14} color={theme.muted} numberOfLines={2}>
          {props.detail}
        </Text>
      )}
      {notes.length === 0 ? null : (
        <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
          {notes.join("\n")}
        </Text>
      )}
      {props.startup == null ? null : (
        <View layout={{ marginLeft: -18, marginRight: -18 }}>{props.startup}</View>
      )}
      {props.actions === undefined || props.actions.length === 0 ? null : (
        <View
          layout={{ flexDirection: "row", flexWrap: "wrap", justifyContent: "flex-end", gap: 4 }}
        >
          {props.actions}
        </View>
      )}
    </View>
  );
}

function RowAction(props: {
  readonly label: string;
  readonly tone?: "danger";
  readonly disabled?: boolean;
  readonly onPress: () => void;
}) {
  const theme = useTheme();
  const disabled = props.disabled === true;
  const label = (
    <Text
      fontSize={15}
      fontWeight="medium"
      color={disabled ? theme.tertiary : props.tone === "danger" ? theme.danger : theme.primaryText}
    >
      {props.label}
    </Text>
  );
  const layout = {
    minHeight: 44,
    justifyContent: "center",
    paddingLeft: 12,
    paddingRight: 12,
  } as const;
  return disabled ? (
    <View layout={layout}>{label}</View>
  ) : (
    <Pressable onPress={props.onPress} layout={layout}>
      {label}
    </Pressable>
  );
}
