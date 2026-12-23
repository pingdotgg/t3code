import {
  matrixState,
  matrixStateLabel,
  needsAttention,
  sortMatrixEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import type { McpServerFormMode } from "@t3tools/client-runtime/mcp-server-form";
import {
  addCopiedServer,
  addsWithoutForm,
  gatewayOffEnvironments,
  isToolWriteAction,
  refreshToolsEnvironment,
  switchAgentCopy,
  switchCopyStartup,
  type ToolAction,
  toolActionLabel,
  toolAddSource,
  toolAddTargets,
  type ToolCell,
  toolCellActions,
  toolCellLock,
  toolCellNote,
  toolCopies,
  type ToolCopy,
  toolDefinitions,
  toolRemoval,
  toolRemovalCopy,
  type ToolRow,
  type ToolsEnvironment,
  unreadToolsEnvironments,
  writeToolAction,
} from "@t3tools/client-runtime/tools-matrix";
import type { EnvironmentId } from "@t3tools/contracts";
import { msg } from "gt-i18n";
import { useNavigation, useRoute } from "nitro-ui-navigation";
import type { StackNavigationProp } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { type ReactNode, useState } from "react";

import { m as mNow, useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment } from "../../state/server.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { Icon } from "../../ui/Icon.tsx";
import { McpServerIcon } from "../../ui/McpServerIcon.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { useTheme } from "../../ui/theme.ts";
import { confirmAlert } from "../../ui/uikit.ts";
import { ProviderIcon } from "../modelPicker/ProviderIcon.tsx";
import { openMcpSignInSheet } from "../thread/McpSignInSheet.tsx";
import { Note, SettingsPage } from "./controls.tsx";
import { MatrixListRow, type MatrixNote } from "./EnvironmentMatrix.tsx";
import { MACHINE_SYMBOLS } from "./EnvironmentRows.tsx";
import { startMcpServerEditor } from "./mcpServerEditor.ts";
import { runToolWrite, toolCommands, useTools } from "./tools.ts";
import { GatewayOffSection, UnreadToolsSection, useAddedServerSignIn } from "./ToolsScreen.tsx";

/** apps/mobile's server page: how each environment runs it, and what can be done with it there. */
export function ToolsServerScreen() {
  const m = useMessages();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { serverKey } = useRoute().params as SettingsRoutes["ToolsServer"];
  const tools = useTools();
  const row = tools.rows.find((entry) => entry.key === serverKey);
  // Keeps the title while the page slides away after Remove.
  const [name, setName] = useState(row?.name);
  if (row !== undefined && row.name !== name) setName(row.name);
  const openServer = (key: string) => {
    if (key !== serverKey) navigation.push("ToolsServer", { serverKey: key });
  };
  const onAdded = useAddedServerSignIn(tools.rows, openServer);
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: name ?? m(msg("MCP server")) }} />
      {row === undefined ? (
        <SettingsPage lazy>
          <Note>
            {tools.online.length === 0
              ? m(msg("Use the filter above to select a connected environment."))
              : m(msg("This MCP server no longer exists."))}
          </Note>
        </SettingsPage>
      ) : (
        <ServerPage
          row={row}
          environments={tools.environments}
          online={tools.online}
          projectSelected={tools.projectSelected}
          onAdded={onAdded}
          onOpenServer={openServer}
        />
      )}
    </View>
  );
}

function ServerPage(props: {
  readonly row: ToolRow;
  readonly environments: ReadonlyArray<ToolsEnvironment>;
  readonly online: ReadonlyArray<ToolsEnvironment>;
  readonly projectSelected: boolean;
  readonly onAdded: (name: string, environmentIds: ReadonlyArray<EnvironmentId>) => void;
  readonly onOpenServer: (key: string) => void;
}) {
  const m = useMessages();
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const { row, environments, online, projectSelected } = props;
  const [busy, setBusy] = useState<ReadonlySet<EnvironmentId>>(new Set());
  const single = environments.length === 1;

  const whileBusy = async (targets: ReadonlyArray<ToolsEnvironment>, work: () => Promise<void>) => {
    const ids = targets.map(({ environmentId }) => environmentId);
    setBusy((current) => new Set([...current, ...ids]));
    await work();
    setBusy((current) => new Set([...current].filter((id) => !ids.includes(id))));
  };
  const openForm = (mode: McpServerFormMode, environmentIds: ReadonlyArray<EnvironmentId>) => {
    startMcpServerEditor({ mode, environmentIds, onAdded: props.onAdded });
    navigation.navigate("McpServer");
  };
  const add = (targets: ReadonlyArray<ToolsEnvironment>) => {
    const environmentIds = targets.map(({ environmentId }) => environmentId);
    const source = toolAddSource(row, environmentIds);
    if (source === null) return;
    if (source.kind === "import" || !addsWithoutForm(source)) {
      openForm(source, environmentIds);
      return;
    }
    void whileBusy(targets, () =>
      runToolWrite(
        targets,
        (left) => addCopiedServer(source, left, toolCommands),
        () => props.onAdded(source.name, environmentIds),
      ),
    );
  };
  const confirmRemoval = (cells: ReadonlyArray<ToolCell>, kept: ReadonlyArray<ToolsEnvironment>) =>
    confirmAlert({
      title: mNow(msg`Remove ${{ server: row.name }}?`),
      message: toolRemovalCopy(cells, kept, !single)
        .map((line) => mNow(line))
        .join("\n"),
      confirmTitle: mNow(msg("Remove")),
      destructive: true,
    });
  const perform = async (action: ToolAction, cell: ToolCell) => {
    const { environment } = cell;
    const { environmentId } = environment;
    const session = cell.failures.find((failure) => failure.signIn);
    if (isToolWriteAction(action)) {
      if (action === "remove" && !(await confirmRemoval([cell], []))) return;
      await whileBusy([environment], () =>
        runToolWrite([environment], () => writeToolAction(action, row, [cell], toolCommands)),
      );
      return;
    }
    switch (action) {
      case "sign-in":
        openMcpSignInSheet({
          environmentId,
          target: {
            gateway: true,
            server: row.name,
            ...(cell.project === undefined ? {} : { projectId: cell.project.id }),
          },
        });
        return;
      case "session-sign-in":
        if (session?.signIn) {
          openMcpSignInSheet({
            environmentId,
            target: { ...session.signIn, server: session.name },
          });
        }
        return;
      case "open-thread":
        if (session?.signIn) {
          openAppLink({ kind: "thread", environmentId, threadId: session.signIn.threadId });
        }
        return;
      case "recheck":
        refreshToolsEnvironment(appAtomRegistry, serverEnvironment, environment);
        return;
      case "add":
        add([environment]);
        return;
      case "edit":
        if (cell.config) {
          openForm({ kind: "edit", name: row.name, config: cell.config }, [environmentId]);
        }
    }
  };

  const definitions = toolDefinitions(row);
  const addTargets = toolAddTargets(row, environments, projectSelected);
  const copies = toolCopies(row, projectSelected);
  const removal = toolRemoval(row, projectSelected);
  const shownEnvironments = sortMatrixEnvironments(row, environments).filter(
    (environment) =>
      row.project === undefined ||
      row.cells.some((cell) => cell.environment.environmentId === environment.environmentId),
  );
  const locks = row.cells.flatMap((cell) => {
    const { lock } = toolCellActions(row, cell, projectSelected);
    return lock === null ? [] : [{ label: cell.environment.label, text: m(lock) }];
  });
  const lockLines = locks.every(({ text }) => text === locks[0]?.text)
    ? locks.slice(0, 1).map(({ text }) => text)
    : locks.map(({ label, text }) => `${label}: ${text}`);
  const labsOff = row.cells
    .filter((cell) => cell.gateway?.unavailable === "labs-off")
    .map((cell) => cell.environment);

  const remove = async () => {
    const offline = environments.filter((environment) => !environment.online);
    if (!(await confirmRemoval(removal.cells, [...removal.kept, ...offline]))) return;
    const targets = [...new Set(removal.cells.map((cell) => cell.environment))];
    await whileBusy(targets, () =>
      runToolWrite(
        targets,
        (left) =>
          writeToolAction(
            "remove",
            row,
            removal.cells.filter((cell) => left.includes(cell.environment)),
            toolCommands,
          ),
        () => {
          if (removal.kept.length === 0 && copies.length === 0 && navigation.isFocused()) {
            navigation.goBack();
          }
        },
      ),
    );
  };

  return (
    <SettingsPage lazy>
      {unreadToolsEnvironments(environments).length > 0 ? (
        <UnreadToolsSection key="unread" environments={environments} />
      ) : null}
      {definitions.length > 0 || row.project !== undefined ? (
        <GroupedSection
          key="definition"
          separated
          {...(definitions.length > 1
            ? { footer: m(msg("Your environments run this server differently.")) }
            : row.project !== undefined
              ? { footer: m(msg("Only agents working in this project get it.")) }
              : {})}
        >
          {definitions.map(({ summary, transport, cells }) => {
            const editable = cells.filter(
              (cell) =>
                cell.config !== undefined &&
                cell.project === undefined &&
                toolCellLock(cell, row.name, projectSelected) === null,
            );
            const config = editable[0]?.config;
            return (
              <MatrixListRow
                key={summary + cells[0]!.environment.environmentId}
                leading={<McpServerIcon icon={row.icon} command={transport?.type === "stdio"} />}
                title={
                  definitions.length > 1
                    ? [...new Set(cells.map((cell) => cell.environment.label))].join(", ")
                    : transport?.type === "stdio"
                      ? m(msg("Command"))
                      : m(msg({ context: "an MCP server's URL" })`Address`)
                }
                note={{ tone: "muted", text: summary }}
                chevron={config !== undefined}
                onPress={
                  config === undefined
                    ? undefined
                    : () =>
                        openForm(
                          { kind: "edit", name: row.name, config },
                          editable.map((cell) => cell.environment.environmentId),
                        )
                }
              />
            );
          })}
          {row.project === undefined ? null : (
            <MatrixListRow key="project" title={m(msg("Project"))} value={row.project.label} />
          )}
        </GroupedSection>
      ) : null}
      <GroupedSection
        key="environments"
        separated
        {...(single ? {} : { title: m(msg("Environments")) })}
        {...(lockLines.length > 0 ? { footer: lockLines.join("\n") } : {})}
      >
        {shownEnvironments.flatMap((environment) => {
          const cells = row.cells.filter(
            (cell) => cell.environment.environmentId === environment.environmentId,
          );
          const leading = single ? undefined : (
            <Icon name={MACHINE_SYMBOLS[environment.machine]} size={22} color={theme.iconMuted} />
          );
          const title = single ? m(msg("Status")) : environment.label;
          return cells.length === 0
            ? [
                <MatrixListRow
                  key={environment.environmentId}
                  leading={leading}
                  title={title}
                  value={m(matrixStateLabel(matrixState(row, environment)))}
                  dimmed={!environment.online}
                />,
              ]
            : cells.map((cell) => (
                <CellRow
                  key={`${environment.environmentId}:${cell.project?.id ?? ""}`}
                  row={row}
                  cell={cell}
                  title={
                    cells.length > 1 && cell.project
                      ? `${title} · ${cell.project.workspaceRoot}`
                      : title
                  }
                  leading={leading}
                  named={!single}
                  projectSelected={projectSelected}
                  busy={busy.has(environment.environmentId)}
                  onAction={(action) => void perform(action, cell)}
                />
              ));
        })}
        {addTargets === null ? null : (
          <MatrixListRow
            key="add-to-all"
            tone="action"
            title={m(msg`Add to all ${{ count: online.length }} connected`)}
            disabled={addTargets.some((target) => busy.has(target.environmentId))}
            onPress={() => add(addTargets)}
          />
        )}
      </GroupedSection>
      {gatewayOffEnvironments(labsOff).length > 0 ? (
        <GatewayOffSection key="gateway" environments={labsOff} />
      ) : null}
      {row.overrides.length > 0 ? (
        <GroupedSection key="projects" separated title={m(msg("Projects"))}>
          {row.overrides.map((override) => (
            <MatrixListRow
              key={`${override.environment.environmentId}:${override.projectId}`}
              title={override.label}
              note={single ? null : { tone: "muted", text: override.environment.label }}
              value={
                override.kind === "own"
                  ? m(msg("Its own server"))
                  : m(matrixStateLabel({ kind: override.kind }))
              }
              chevron={override.kind === "own"}
              onPress={
                override.kind === "own" ? () => props.onOpenServer(override.rowKey) : undefined
              }
            />
          ))}
        </GroupedSection>
      ) : null}
      {copies.length > 0 ? (
        <GroupedSection
          key="copies"
          separated
          title={m(msg("Found in your agents"))}
          footer={[
            m(msg("These are in the agents' own configs, which T3 Code never changes.")),
            ...(copies.some((copy) => copy.action !== null)
              ? [
                  m(
                    msg(
                      "Turning one off stops Claude and Codex from loading it on that environment. Other agents still do.",
                    ),
                  ),
                ]
              : []),
          ].join("\n")}
        >
          {copies.map((copy) => {
            const { environment } = copy;
            const run = (write: Parameters<typeof runToolWrite>[1]) =>
              void whileBusy([environment], () => runToolWrite([environment], write));
            return (
              <CopyRow
                key={copy.key}
                copy={copy}
                named={!single}
                busy={busy.has(environment.environmentId)}
                onSwitch={() =>
                  run(() =>
                    switchAgentCopy(
                      environment,
                      copy.copy.name,
                      copy.action === "turn-off",
                      toolCommands,
                    ),
                  )
                }
                onStartup={() =>
                  run(() => switchCopyStartup(environment, copy.copy.name, toolCommands))
                }
                onAdd={(name) =>
                  openForm({ kind: "import", name, server: copy.copy }, [environment.environmentId])
                }
              />
            );
          })}
        </GroupedSection>
      ) : null}
      {removal.cells.length > 0 ? (
        <GroupedSection key="remove">
          <MatrixListRow
            tone="danger"
            title={m(msg("Remove server"))}
            disabled={removal.cells.some((cell) => busy.has(cell.environment.environmentId))}
            onPress={() => void remove()}
          />
        </GroupedSection>
      ) : null}
    </SettingsPage>
  );
}

function CellRow(props: {
  readonly row: ToolRow;
  readonly cell: ToolCell;
  readonly title: string;
  readonly leading: ReactNode;
  readonly named: boolean;
  readonly projectSelected: boolean;
  readonly busy: boolean;
  readonly onAction: (action: ToolAction) => void;
}) {
  const m = useMessages();
  const { cell, busy, onAction } = props;
  const { state } = cell;
  const { primary, menu, startup } = toolCellActions(props.row, cell, props.projectSelected);
  const label = (action: ToolAction) =>
    m(toolActionLabel(action, props.named ? cell.environment.label : null));
  const stateText = m(matrixStateLabel(state));
  const detail = toolCellNote(cell);
  const inNote = needsAttention(state) || state.kind === "found";
  const note: MatrixNote | null = inNote
    ? {
        tone: state.kind === "failed" ? "danger" : state.kind === "sign-in" ? "warning" : "muted",
        text: detail === null ? stateText : `${stateText}\n${m(detail)}`,
      }
    : detail === null
      ? null
      : { tone: "muted", text: detail };
  const checking = primary === "recheck" && cell.environment.gateway.pending;
  return (
    <MatrixListRow
      leading={props.leading}
      title={props.title}
      note={note}
      {...(inNote || (primary !== null && state.kind !== "off") ? {} : { value: stateText })}
      {...(primary === null
        ? {}
        : {
            action: checking ? m(msg("Checking…")) : label(primary),
            onPress: () => onAction(primary),
          })}
      disabled={busy || checking}
      {...(menu.length === 0
        ? {}
        : {
            menu: {
              items: menu.map((action) => ({
                id: action,
                title: label(action),
                group: "",
                on: action === "startup" && startup,
                destructive: action === "remove",
                disabled: busy,
              })),
              onSelect: (id) => {
                const action = menu.find((entry) => entry === id);
                if (action) onAction(action);
              },
            },
          })}
    />
  );
}

function CopyRow(props: {
  readonly copy: ToolCopy;
  readonly named: boolean;
  readonly busy: boolean;
  readonly onSwitch: () => void;
  readonly onStartup: () => void;
  readonly onAdd: (name: string) => void;
}) {
  const m = useMessages();
  const { copy, busy } = props;
  const { action, addAs, startup } = copy;
  const status =
    copy.state === "off"
      ? m(matrixStateLabel({ kind: "off" }))
      : copy.state === "added"
        ? m(msg({ context: "agent MCP server already added to T3 Code" })`Added`)
        : copy.state === "unsupported"
          ? m(msg("Uses SSE, which T3 Code doesn't support."))
          : null;
  const items = [
    ...(addAs === null
      ? []
      : [{ id: "add", title: m(msg`Add as ${{ name: addAs }}`), group: "", on: false }]),
    ...(action === null
      ? []
      : [{ id: "switch", title: m(toolActionLabel(action, null)), group: "", on: false }]),
    ...(startup === null
      ? []
      : [{ id: "startup", title: m(toolActionLabel("startup", null)), group: "", on: startup }]),
  ];
  return (
    <MatrixListRow
      leading={<ProviderIcon driver={copy.driver} size={22} />}
      title={copy.label}
      note={status === null ? null : { tone: "muted", text: status }}
      disabled={busy}
      {...(props.named ? { value: copy.environment.label } : {})}
      {...(items.length === 0
        ? {}
        : {
            menu: {
              items: items.map((item) => ({ ...item, disabled: busy })),
              onSelect: (id) => {
                if (id === "add" && addAs !== null) props.onAdd(addAs);
                else if (id === "switch") props.onSwitch();
                else if (id === "startup") props.onStartup();
              },
            },
          })}
    />
  );
}
