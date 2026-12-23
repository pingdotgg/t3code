import { useAtomValue } from "@effect/atom-react";
import type { McpServerFormMode } from "@t3tools/client-runtime/mcp-server-form";
import {
  agentMcpServerList,
  ALL_AGENTS,
  classifyMcpServerGroup,
  formatAgentSourcesCompact,
  GATEWAY_OFF_MESSAGES,
  gatewayOffImpact,
  groupMcpServers,
  isAgentMcpServerInT3,
  configOf,
  MCP_SERVER_GROUP_LABELS,
  mcpFailureKey,
  mcpFailureSettingPath,
  mcpFailureSource,
  mcpFailuresInScope,
  mcpServerNote,
  mcpServerNoteCopy,
  mcpServerStartup,
  offersMcpSignIn,
  projectCheckouts,
  projectMcpServerConfigs,
  removeMcpServer,
  removeMcpServerCopy,
  type McpServerFailure,
  type McpServerSource,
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
  type ProjectId,
  suggestMcpServerName,
} from "@t3tools/contracts";
import { isAgentMcpServerOff } from "@t3tools/shared/agentTools";
import { useGT, useMessages } from "gt-react-native";
import { useNavigation } from "@react-navigation/native";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { Menu } from "../../components/ui/Menu";
import { ThemedSwitch } from "../../components/ui/ThemedSwitch";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { mcpFailuresByEnvironmentAtom } from "../../state/presentation";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOpenWorkspaceDetail } from "../layout/useOpenWorkspaceDetail";
import { McpSignInSheet, type McpSignInTarget } from "../threads/McpSignInSheet";
import { SettingsScreen } from "./components/SettingsScreen";
import { useSettingsEnvironmentMenu } from "./components/SettingsEnvironmentFilterHeader";
import { SettingsSection } from "./components/SettingsSection";
import { McpServerSheet } from "./McpServerSheet";
import { useSettingsEnvironmentFilter, type SettingsTarget } from "./settings-environment-filter";
import { pushSettingsPage } from "./settings-navigation";

/**
 * Settings → Tools, as on web: each environment's own MCP servers with the sign-ins T3 holds for
 * them, and the servers its agents load from their own configs, ready to add. With a project
 * selected, the servers that project adds come first.
 */
export function SettingsToolsRouteScreen() {
  const gt = useGT();
  const insets = useSafeAreaInsets();
  const environmentMenu = useSettingsEnvironmentMenu();
  const { selectedTargets, selectedProjectKey, projectGroups } = useSettingsEnvironmentFilter();
  const groups = projectGroups.map((group) => ({
    key: group.key,
    label: group.label,
    projects: group.members.map((member) => member.project),
  }));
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
            {gt`Use the filter above to select a connected environment.`}
          </Text>
        ) : (
          selectedTargets.map((target) => (
            <EnvironmentTools
              key={target.environmentId}
              target={target}
              labelled={selectedTargets.length > 1}
              groups={groups}
              selectedProjectKey={selectedProjectKey}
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

type EnvironmentProject = ReturnType<
  typeof useSettingsEnvironmentFilter
>["projectGroups"][number]["members"][number]["project"];

function EnvironmentTools(props: {
  readonly target: SettingsTarget;
  readonly labelled: boolean;
  readonly groups: ReadonlyArray<{
    readonly key: string;
    readonly label: string;
    readonly projects: ReadonlyArray<EnvironmentProject>;
  }>;
  readonly selectedProjectKey: string | null;
}) {
  const gt = useGT();
  const environmentId = props.target.environmentId;
  const settings = props.target.serverConfig.settings;
  const policy = props.target.serverConfig.managedPolicy;
  const projectScoped = props.selectedProjectKey !== null;
  // The selected project on this environment: one entry, or one per checkout it has here.
  const projects = (
    props.groups.find((group) => group.key === props.selectedProjectKey)?.projects ?? []
  ).filter((project) => project.environmentId === environmentId);
  const failures = mcpFailuresInScope(
    useAtomValue(mcpFailuresByEnvironmentAtom),
    environmentId,
    projectScoped ? projects.map((project) => project.id) : null,
  );
  const [form, setForm] = useState<{
    readonly id: number;
    readonly mode: McpServerFormMode;
  } | null>(null);
  const forms = useRef(0);
  const openForm = (mode: McpServerFormMode) => setForm({ id: ++forms.current, mode });
  const [signingIn, setSigningIn] = useState<McpSignInTarget | null>(null);
  // A server just added at an address signs in as soon as its row shows it offers one.
  const [signInNext, setSignInNext] = useState<string | null>(null);
  // Changing servers and reading other agents' configs both need the providers permission.
  const canManage = useAtomValue(
    serverEnvironment.mcpGatewaySignInStart.permissionAtom(environmentId),
  );
  const canWriteSettings = useEnvironmentScope(environmentId, AuthSettingsWriteScope);
  // The environment's servers are environment-wide, like the other settings a project can't change.
  const canChange = canManage && canWriteSettings;
  const canEdit = canChange && !projectScoped;
  const writeDisabledReason =
    canManage && !canWriteSettings
      ? gt`This connection lacks permission to change settings on the selected environment.`
      : undefined;
  const editDisabledReason =
    writeDisabledReason ??
    (canManage && projectScoped
      ? gt`These servers apply to the whole environment. Select All projects to change them.`
      : undefined);
  const managed = policy && gt`Managed by ${{ organization: policy.organization }}.`;
  const lockedReason = (name: string) =>
    isManagedSettingPath(policy, `mcpServers.${name}`) ? managed : undefined;
  const addLockedReason = policy?.lockedSettings.includes("mcpServers") ? managed : undefined;
  const agentServersLockedReason = isManagedSettingPath(policy, "disabledAgentMcpServers")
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
      {canManage && failures.length > 0 ? (
        <SettingsSection
          separated
          title={titled(gt`Needs attention`)}
          {...(editDisabledReason !== undefined &&
          failures.some(
            (failure) => failure.definedBy !== "project" && mcpFailureSource(settings, failure),
          )
            ? { footer: editDisabledReason }
            : {})}
        >
          {failures.map((failure) => {
            const { projectId } = failure;
            const checkout = projectId
              ? projectCheckouts(environmentId, props.groups).get(projectId)
              : undefined;
            const locked = isManagedSettingPath(policy, mcpFailureSettingPath(failure))
              ? managed
              : undefined;
            return (
              <McpFailureRow
                key={mcpFailureKey(failure)}
                environmentId={environmentId}
                failure={failure}
                source={mcpFailureSource(settings, failure)}
                checkoutLabel={projectId ? (checkout?.label ?? projectId) : undefined}
                projectLabel={
                  failure.definedBy === "project"
                    ? (checkout?.workspaceRoot ?? projectId ?? undefined)
                    : undefined
                }
                lockedReason={locked}
                canRemove={
                  locked === undefined &&
                  (failure.definedBy === "project" ? canWriteSettings : canEdit)
                }
                onSignIn={setSigningIn}
              />
            );
          })}
        </SettingsSection>
      ) : null}
      {projects.map((project) => {
        const configs = projectMcpServerConfigs(settings, project.id);
        return Object.keys(configs).length === 0 ? null : (
          <McpServerSection
            key={project.id}
            environmentId={environmentId}
            project={project}
            title={titled(gt`This project's servers`)}
            description={[
              gt`Only agents working in this project get these.`,
              ...(projects.length > 1 ? [project.workspaceRoot] : []),
            ].join("\n")}
            configs={configs}
            startup={noStartup}
            canManage={canManage}
            canEdit={canChange}
            editDisabledReason={writeDisabledReason}
            lockedReason={lockedReason}
            onSignIn={setSigningIn}
          />
        );
      })}
      <McpServerSection
        environmentId={environmentId}
        title={titled(gt`MCP servers`)}
        configs={settings.mcpServers}
        startup={startup}
        canManage={canManage}
        canEdit={canEdit}
        editDisabledReason={editDisabledReason}
        lockedReason={lockedReason}
        onSignIn={setSigningIn}
        onEdit={(name, config) => openForm({ kind: "edit", name, config })}
        signInNext={signInNext}
        onSignInNextHandled={() => setSignInNext(null)}
        {...(canManage
          ? {
              add: {
                disabled: !canEdit || addLockedReason !== undefined,
                lockedReason: addLockedReason,
                onPress: () => openForm({ kind: "add" }),
              },
            }
          : {})}
      />
      {canManage ? (
        <AgentMcpServerSection
          environmentId={environmentId}
          title={titled(gt`Found in your agents`)}
          settings={settings}
          startup={startup}
          canSwitch={canWriteSettings && !projectScoped && agentServersLockedReason === undefined}
          canAdd={canEdit && addLockedReason === undefined}
          lockedReason={agentServersLockedReason ?? addLockedReason}
          onImport={(server) =>
            openForm({
              kind: "import",
              server,
              name: suggestMcpServerName(server.name, new Set(Object.keys(settings.mcpServers))),
            })
          }
        />
      ) : null}
      {form === null ? null : (
        <McpServerSheet
          key={form.id}
          environmentId={environmentId}
          mode={form.mode}
          onAdded={(name, config) => {
            if (config.transport.type === "http") setSignInNext(name);
          }}
          onClose={() => setForm((current) => (current?.id === form.id ? null : current))}
        />
      )}
      {signingIn === null ? null : (
        <McpSignInSheet
          environmentId={environmentId}
          target={signingIn}
          onClose={() => setSigningIn(null)}
        />
      )}
    </>
  );
}

const noStartup: RenderStartup = () => null;

/** Confirms, then removes a server or turns an agent's own one off. */
function useRemoveMcpServer(environmentId: SettingsTarget["environmentId"]) {
  const gt = useGT();
  const m = useMessages();
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut);
  const save = useAtomCommand(serverEnvironment.updateSettings);
  const alertFailure = useFailureAlert();
  const [removing, setRemoving] = useState(false);
  const remove = (name: string, source: McpServerSource, projectLabel?: string) =>
    void Dialog.confirm({
      title: gt`Remove ${{ server: name }}?`,
      message: [...(projectLabel ? [projectLabel] : []), m(removeMcpServerCopy(source))].join("\n"),
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm: async () => {
        setRemoving(true);
        alertFailure(
          await removeMcpServer(name, source, {
            signOut: (input) => signOut({ environmentId, input }),
            save: (patch) => save({ environmentId, input: { patch } }),
          }),
        );
        setRemoving(false);
      },
    });
  return { removing, remove };
}

function McpFailureRow(props: {
  readonly environmentId: SettingsTarget["environmentId"];
  readonly failure: McpServerFailure;
  readonly source: McpServerSource | null;
  readonly checkoutLabel: string | undefined;
  readonly projectLabel: string | undefined;
  readonly lockedReason: string | undefined;
  readonly canRemove: boolean;
  readonly onSignIn: (target: McpSignInTarget) => void;
}) {
  const gt = useGT();
  const openDetail = useOpenWorkspaceDetail();
  const { removing, remove } = useRemoveMcpServer(props.environmentId);
  const { source } = props;
  const { name, provider, signIn } = props.failure;
  const actions: ToolAction[] = [];
  if (signIn) {
    actions.push(
      {
        id: "sign-in",
        label: gt`Sign in`,
        accessibilityLabel: gt`Sign in to ${{ server: name }}`,
        onPress: () => props.onSignIn({ ...signIn, server: name }),
        primary: true,
      },
      {
        id: "thread",
        label: gt`Open thread`,
        onPress: () =>
          openDetail({
            name: "Thread",
            params: {
              environmentId: String(props.environmentId),
              threadId: String(signIn.threadId),
            },
          }),
      },
    );
  }
  if (source !== null) {
    actions.push({
      id: "remove",
      label: gt`Remove`,
      accessibilityLabel: gt`Remove ${{ server: name }} from T3 Code`,
      destructive: true,
      disabled: removing || !props.canRemove,
      onPress: () => remove(name, source, props.projectLabel),
    });
  }
  return (
    <ToolRow
      title={name}
      detail={signIn ? gt`${{ provider }} needs a sign-in` : gt`Failed to start in ${{ provider }}`}
      note={props.checkoutLabel}
      locked={source === null ? undefined : props.lockedReason}
      trailing={actions.length > 0 ? <RowActions name={name} actions={actions} /> : undefined}
    />
  );
}

function McpServerSection(props: {
  readonly environmentId: SettingsTarget["environmentId"];
  /** Set for one project's own servers; the environment's otherwise. */
  readonly project?: { readonly id: ProjectId; readonly workspaceRoot: string };
  readonly title: string;
  readonly description?: string;
  readonly startup: RenderStartup;
  readonly configs: Readonly<Record<string, McpServerConfig>>;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly editDisabledReason: string | undefined;
  readonly lockedReason: (name: string) => string | undefined;
  readonly onSignIn: (target: McpSignInTarget) => void;
  /** Absent where servers can't be edited, as for a project's own. */
  readonly onEdit?: (name: string, config: McpServerConfig) => void;
  readonly add?: {
    readonly disabled: boolean;
    readonly lockedReason: string | undefined;
    readonly onPress: () => void;
  };
  readonly signInNext?: string | null;
  readonly onSignInNextHandled?: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { project, add, canManage, onSignIn, onSignInNextHandled } = props;
  const projectId = project?.id;
  const query = useEnvironmentQuery(
    serverEnvironment.mcpGatewayServers({
      environmentId: props.environmentId,
      input: projectId === undefined ? {} : { projectId },
    }),
  );
  const added = query.data?.servers.find((server) => server.name === props.signInNext);
  const signInAdded = added !== undefined && canManage && offersMcpSignIn(added);
  const addedName = added?.name;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- the sign-in a save asked for starts once the environment reports the new server's status
  useEffect(() => {
    if (addedName === undefined) return;
    onSignInNextHandled?.();
    if (signInAdded) onSignIn({ gateway: true, server: addedName });
  }, [addedName, signInAdded, onSignIn, onSignInNextHandled]);

  // An older server ignores the project and lists the environment's servers, shown below anyway.
  if (
    projectId !== undefined &&
    query.data !== null &&
    (query.data.projectId !== projectId || query.data.servers.length === 0)
  ) {
    return null;
  }
  const impact =
    query.data === null ? null : gatewayOffImpact(query.data.enabled, query.data.servers);
  const notices = [
    props.description,
    impact === null ? undefined : m(GATEWAY_OFF_MESSAGES[impact]),
    props.editDisabledReason,
    add?.lockedReason,
  ].filter((notice) => notice !== undefined);
  const footer = notices.length > 0 ? { footer: notices.join("\n") } : {};
  const hasActions = add !== undefined || impact !== null;
  const actions = hasActions ? (
    <SettingsSection separated {...footer}>
      {add === undefined ? null : (
        <ListActionRow
          icon="plus"
          label={gt`Add server`}
          disabled={add.disabled}
          onPress={add.onPress}
        />
      )}
      {impact === null ? null : (
        <ListActionRow
          icon="flask"
          label={gt`Open Labs`}
          onPress={() => pushSettingsPage(navigation, "SettingsLabs")}
        />
      )}
    </SettingsSection>
  ) : null;
  const listFooter = hasActions ? {} : footer;

  if (query.data === null) {
    return (
      <View className="gap-6">
        <SettingsSection title={props.title} {...listFooter}>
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
              trailing={<RowAction label={gt`Try again`} onPress={() => query.refresh()} />}
            />
          )}
        </SettingsSection>
        {actions}
      </View>
    );
  }
  if (query.data.servers.length === 0) {
    return (
      <View className="gap-6">
        <SettingsSection title={props.title} {...listFooter}>
          <ToolRow
            title={gt`No MCP servers`}
            detail={
              canManage
                ? gt`Add one here, or from the servers your agents use below.`
                : gt`No MCP servers configured on this environment.`
            }
          />
        </SettingsSection>
        {actions}
      </View>
    );
  }
  const { groups, showGroupHeaders } = groupMcpServers(query.data.servers);
  return (
    <View className="gap-6">
      {groups.map(({ group, servers }, index) => (
        <SettingsSection
          key={group}
          separated
          title={
            showGroupHeaders
              ? index === 0
                ? `${props.title} · ${m(MCP_SERVER_GROUP_LABELS[group])}`
                : m(MCP_SERVER_GROUP_LABELS[group])
              : props.title
          }
          {...(index === groups.length - 1 ? listFooter : {})}
        >
          {servers.map((server) => (
            <McpServerRow
              key={server.name}
              environmentId={props.environmentId}
              project={project}
              server={server}
              config={configOf(props.configs, server.name)}
              startup={props.startup}
              canManage={canManage}
              canEdit={props.canEdit && props.lockedReason(server.name) === undefined}
              lockedReason={props.lockedReason(server.name)}
              isRefreshing={query.isPending}
              onSignIn={() =>
                onSignIn({
                  gateway: true,
                  server: server.name,
                  ...(projectId === undefined ? {} : { projectId }),
                })
              }
              onEdit={props.onEdit}
              onRecheck={() => query.refresh()}
            />
          ))}
        </SettingsSection>
      ))}
      {actions}
    </View>
  );
}

function McpServerRow(props: {
  readonly environmentId: SettingsTarget["environmentId"];
  /** The project whose own server this is; one of the environment's otherwise. */
  readonly project: { readonly id: ProjectId; readonly workspaceRoot: string } | undefined;
  readonly server: McpGatewayServer;
  readonly startup: RenderStartup;
  readonly config: McpServerConfig | undefined;
  readonly canManage: boolean;
  readonly canEdit: boolean;
  readonly lockedReason: string | undefined;
  readonly isRefreshing: boolean;
  readonly onSignIn: () => void;
  readonly onEdit: ((name: string, config: McpServerConfig) => void) | undefined;
  readonly onRecheck: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { server, config, project, onEdit } = props;
  const { removing, remove } = useRemoveMcpServer(props.environmentId);
  const signOut = useAtomCommand(serverEnvironment.mcpGatewaySignOut);
  const save = useAtomCommand(serverEnvironment.updateSettings);
  const [running, setRunning] = useState(false);
  const busy = running || removing;
  const note = mcpServerNote(server, config);
  const copy = note === null ? null : mcpServerNoteCopy(note, project !== undefined);
  const alertFailure = useFailureAlert();
  const run = async (action: () => Promise<AtomCommandResult<unknown, unknown>>) => {
    setRunning(true);
    alertFailure(await action());
    setRunning(false);
  };

  const actions: ToolAction[] = [];
  if (props.canManage) {
    if (server.signIn === "signed-in") {
      actions.push({
        id: "sign-out",
        label: gt`Sign out`,
        accessibilityLabel: gt`Sign out of ${{ server: server.name }}`,
        disabled: busy,
        onPress: () =>
          void run(() =>
            signOut({
              environmentId: props.environmentId,
              input: {
                server: server.name,
                ...(project === undefined ? {} : { projectId: project.id }),
              },
            }),
          ),
      });
    } else if (classifyMcpServerGroup(server) === "needs-sign-in") {
      actions.push({
        id: "sign-in",
        label: gt`Sign in`,
        accessibilityLabel: gt`Sign in to ${{ server: server.name }}`,
        disabled: !offersMcpSignIn(server),
        onPress: props.onSignIn,
        primary: true,
      });
    } else if (note?.kind === "unreachable") {
      actions.push({
        id: "recheck",
        label: props.isRefreshing ? gt`Checking…` : gt`Check again`,
        accessibilityLabel: gt`Check ${{ server: server.name }} again`,
        disabled: props.isRefreshing,
        onPress: props.onRecheck,
        primary: true,
      });
    }
    if (onEdit && config !== undefined && config.enabled === false) {
      actions.push({
        id: "turn-on",
        label: gt({ context: "lets agents load an MCP server again" })`Turn on`,
        accessibilityLabel: gt`Turn ${{ server: server.name }} back on for agents in T3 Code`,
        disabled: busy || !props.canEdit,
        onPress: () =>
          void run(() =>
            save({
              environmentId: props.environmentId,
              input: { patch: { mcpServers: { [server.name]: { ...config, enabled: true } } } },
            }),
          ),
        primary: true,
      });
    }
    if (config !== undefined) {
      actions.push({
        id: "remove",
        label: gt`Remove`,
        accessibilityLabel: gt`Remove ${{ server: server.name }} from T3 Code`,
        destructive: true,
        disabled: busy || !props.canEdit,
        onPress: () =>
          remove(
            server.name,
            {
              transport: config.transport,
              ...(project === undefined ? {} : { projectId: project.id }),
            },
            project?.workspaceRoot,
          ),
      });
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
      {...(onEdit && config !== undefined && props.canEdit && !busy
        ? {
            press: {
              label: gt`Edit ${{ server: server.name }}`,
              onPress: () => onEdit(server.name, config),
            },
          }
        : {})}
      trailing={
        actions.length > 0 ? (
          <RowActions name={server.name} actions={actions} opensOnTap={onEdit !== undefined} />
        ) : undefined
      }
    />
  );
}

function AgentMcpServerSection(props: {
  readonly environmentId: SettingsTarget["environmentId"];
  readonly title: string;
  readonly startup: RenderStartup;
  readonly settings: SettingsTarget["serverConfig"]["settings"];
  readonly canSwitch: boolean;
  readonly canAdd: boolean;
  /** Why an administrator's policy keeps the list, or the agents' servers that are off, as is. */
  readonly lockedReason: string | undefined;
  readonly onImport: (server: AgentMcpServer) => void;
}) {
  const gt = useGT();
  const query = useEnvironmentQuery(
    serverEnvironment.agentMcpServers({ environmentId: props.environmentId, input: {} }),
  );
  const [agentFilter, setAgentFilter] = useState<string>(ALL_AGENTS);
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
    gt`Servers from your agents' own configs. Adding one copies it to T3 Code without changing their files.`,
    props.lockedReason,
  ]
    .filter((line) => line !== undefined)
    .join("\n");

  const { agents, shown, servers, unlisted } = agentMcpServerList(
    query.data?.servers ?? null,
    settings,
    agentFilter,
  );
  if (query.data === null) {
    return (
      <SettingsSection separated title={props.title} footer={footer}>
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
            trailing={<RowAction label={gt`Try again`} onPress={() => query.refresh()} />}
          />
        )}
        {/* Turning one back on needs only settings, not the configs being read. */}
        {unlisted.map((name) => (
          <ToolRow key={`off:${name}`} title={name} dimmed trailing={turnOnAction(name)} />
        ))}
      </SettingsSection>
    );
  }
  const shownLabel = agents.find((source) => source.driver === shown)?.agent ?? gt`All agents`;
  const filter =
    agents.length < 2 ? undefined : (
      <Menu
        actions={[
          { id: ALL_AGENTS, title: gt`All agents` },
          ...agents.map((source) => ({ id: source.driver as string, title: source.agent })),
        ].map((action) => ({ ...action, state: action.id === shown ? "on" : "off" }))}
        onPressAction={({ nativeEvent }) => setAgentFilter(nativeEvent.event)}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={`${gt`Show servers from`}, ${shownLabel}`}
          hitSlop={12}
          className="flex-row items-center gap-1 px-2 active:opacity-60"
        >
          <Text textRole="footnote" className="font-t3-medium text-primary-text">
            {shownLabel}
          </Text>
          <SymbolView
            name="chevron.down"
            size={12}
            tintColorClassName="accent-primary-text"
            type="monochrome"
          />
        </Pressable>
      </Menu>
    );
  return (
    <SettingsSection separated title={props.title} footer={footer} trailing={filter}>
      {servers.length === 0 && unlisted.length === 0 ? (
        <ToolRow
          title={gt`No MCP servers found`}
          detail={gt`None of Claude, Codex, Grok Build, Kiro, Antigravity or fx names one in its config.`}
        />
      ) : null}
      {servers.map((server) => {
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
            trailing={
              off ? (
                turnOnAction(server.name)
              ) : added || server.transport === undefined ? undefined : (
                <RowAction
                  label={gt({ context: "verb, adds an agent's MCP server to T3 Code" })`Add`}
                  accessibilityLabel={gt`Add ${{ server: server.name }} to T3 Code`}
                  disabled={!props.canAdd}
                  onPress={() => props.onImport(server)}
                />
              )
            }
          />
        );
      })}
      {unlisted.map((name) => (
        <ToolRow key={`off:${name}`} title={name} dimmed trailing={turnOnAction(name)} />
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
  readonly trailing?: ReactNode;
  /** Opens the row; its text takes the tap, so the switch and the actions keep theirs. */
  readonly press?: { readonly label: string; readonly onPress: () => void };
}) {
  const className = "min-h-14 min-w-0 flex-1 gap-2 py-3 pl-4 pr-3";
  const text = (
    <>
      <Text
        textRole="body"
        numberOfLines={1}
        className={props.dimmed ? "text-foreground-muted" : "text-foreground"}
      >
        {props.title}
      </Text>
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
    </>
  );
  return (
    <View>
      <View className="flex-row items-start pr-1">
        {props.press ? (
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={props.press.label}
            accessibilityHint={[props.detail, props.note].filter(Boolean).join(", ")}
            className={`${className} active:opacity-60`}
            onPress={props.press.onPress}
          >
            {text}
          </Pressable>
        ) : (
          <View className={className}>{text}</View>
        )}
        {props.status === undefined ? null : (
          <Text textRole="footnote" className="py-3 pr-3 text-foreground-muted">
            {props.status}
          </Text>
        )}
        {props.trailing}
      </View>
      {props.startup ? <View className="px-4 pb-3">{props.startup}</View> : null}
    </View>
  );
}

interface ToolAction {
  readonly id: string;
  readonly label: string;
  readonly accessibilityLabel?: string;
  readonly destructive?: boolean;
  readonly disabled?: boolean;
  /** Shown as a button; the others wait in the row's menu. */
  readonly primary?: boolean;
  readonly onPress: () => void;
}

/** One button for what the row needs now, and a menu with the rest. A lone action needs no menu. */
function RowActions(props: {
  readonly name: string;
  readonly actions: readonly ToolAction[];
  /** The tap does the row's main thing, so even a lone Remove waits in the menu. */
  readonly opensOnTap?: boolean;
}) {
  const gt = useGT();
  const buttons =
    props.actions.length === 1 && !props.opensOnTap
      ? props.actions
      : props.actions.filter((action) => action.primary);
  const rest = props.actions.filter((action) => !buttons.includes(action));
  return (
    <View className="flex-row items-center">
      {buttons.map(({ id, destructive, primary: _primary, ...action }) => (
        <RowAction key={id} {...action} {...(destructive ? { tone: "danger" as const } : {})} />
      ))}
      {rest.length === 0 ? null : (
        <Menu
          actions={rest.map((action) => ({
            id: action.id,
            title: action.label,
            attributes: { destructive: action.destructive, disabled: action.disabled },
          }))}
          onPressAction={({ nativeEvent }) =>
            rest.find((action) => action.id === nativeEvent.event)?.onPress()
          }
        >
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={gt`Actions for ${{ title: props.name }}`}
            className="size-11 items-center justify-center active:opacity-60"
          >
            <SymbolView
              name="ellipsis"
              size={18}
              tintColorClassName="accent-icon"
              type="monochrome"
            />
          </Pressable>
        </Menu>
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
