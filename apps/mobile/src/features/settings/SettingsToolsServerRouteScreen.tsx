import {
  matrixState,
  matrixStateLabel,
  needsAttention,
  sortMatrixEnvironments,
} from "@t3tools/client-runtime/environment-matrix";
import {
  addCopiedServer,
  addsWithoutForm,
  isToolWriteAction,
  refreshToolsEnvironment,
  switchAgentCopy,
  switchCopyStartup,
  toolActionLabel,
  toolAddSource,
  toolAddTargets,
  type ToolAction,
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
  writeToolAction,
} from "@t3tools/client-runtime/tools-matrix";
import type { EnvironmentId } from "@t3tools/contracts";
import { type StaticScreenProps, useNavigation } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { Pressable, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { EnvironmentMachineSymbol } from "../../components/EnvironmentMachineSymbol";
import { McpServerIcon } from "../../components/McpServerIcon";
import { ProviderIcon } from "../../components/ProviderIcon";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { Menu } from "../../components/ui/Menu";
import { ScreenScrollView as ScrollView } from "../../components/ui/ScreenScrollView";
import { appAtomRegistry } from "../../state/atom-registry";
import { serverEnvironment } from "../../state/server";
import { useOpenWorkspaceDetail } from "../layout/useOpenWorkspaceDetail";
import { MatrixListRow, type MatrixNote } from "./components/EnvironmentMatrix";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { type McpServerForm, McpServerSheet } from "./McpServerSheet";
import { pushSettingsPage } from "./settings-navigation";
import { GatewayOffSection, useAddedServerSignIn } from "./SettingsToolsRouteScreen";
import { runToolWrite, toolCommands, useTools } from "./tools";
import { UnreadToolsSection } from "./UnreadToolsSection";

/** One MCP server: how each environment runs it, and what can be done with it there. */
export function SettingsToolsServerRouteScreen({
  route,
}: StaticScreenProps<{ readonly serverKey: string }>) {
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const tools = useTools();
  const row = tools.rows.find((entry) => entry.key === route.params.serverKey);
  // Keeps the page drawn while it slides away after Remove.
  const [last, setLast] = useState(row);
  if (row !== undefined && row !== last) setLast(row);
  const shown = row ?? last;
  const [form, setForm] = useState<McpServerForm | null>(null);
  const openServer = (serverKey: string) => {
    if (serverKey !== route.params.serverKey) {
      pushSettingsPage(navigation, "SettingsToolsServer", { serverKey });
    }
  };
  const signIn = useAddedServerSignIn(tools.rows, openServer);
  return (
    <SettingsScreen title={shown?.name ?? gt`MCP server`}>
      <ScrollView
        contentInsetAdjustmentBehavior="automatic"
        showsVerticalScrollIndicator={false}
        className="flex-1"
        contentContainerClassName="gap-6 px-5 pt-4"
        contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      >
        {row === undefined ? (
          <Text className="px-2 text-base text-foreground-muted">
            {tools.online.length === 0
              ? gt`Use the filter above to select a connected environment.`
              : gt`This MCP server no longer exists.`}
          </Text>
        ) : (
          <ServerSections
            row={row}
            environments={tools.environments}
            online={tools.online}
            projectSelected={tools.projectSelected}
            onForm={setForm}
            onSignIn={signIn.start}
            onAdded={signIn.added}
            onOpenServer={openServer}
            onRemoved={() => {
              if (navigation.isFocused()) navigation.goBack();
            }}
          />
        )}
      </ScrollView>
      {form === null ? null : (
        <McpServerSheet form={form} onAdded={signIn.added} onClose={() => setForm(null)} />
      )}
      {signIn.sheet}
    </SettingsScreen>
  );
}

function ServerSections(props: {
  readonly row: ToolRow;
  readonly environments: ReadonlyArray<ToolsEnvironment>;
  readonly online: ReadonlyArray<ToolsEnvironment>;
  readonly projectSelected: boolean;
  readonly onForm: (form: McpServerForm) => void;
  readonly onSignIn: ReturnType<typeof useAddedServerSignIn>["start"];
  readonly onAdded: ReturnType<typeof useAddedServerSignIn>["added"];
  readonly onOpenServer: (key: string) => void;
  readonly onRemoved: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const openDetail = useOpenWorkspaceDetail();
  const { row, environments, online, projectSelected } = props;
  const [busy, setBusy] = useState<ReadonlySet<EnvironmentId>>(new Set());
  const single = environments.length === 1;

  const whileBusy = async (targets: ReadonlyArray<ToolsEnvironment>, work: () => Promise<void>) => {
    const ids = targets.map(({ environmentId }) => environmentId);
    setBusy((current) => new Set([...current, ...ids]));
    await work();
    setBusy((current) => new Set([...current].filter((id) => !ids.includes(id))));
  };
  const add = (targets: ReadonlyArray<ToolsEnvironment>) => {
    const environmentIds = targets.map(({ environmentId }) => environmentId);
    const source = toolAddSource(row, environmentIds);
    if (source === null) return;
    if (source.kind === "import" || !addsWithoutForm(source)) {
      props.onForm({ mode: source, environmentIds });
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
  const perform = (action: ToolAction, cell: ToolCell) => {
    const { environment } = cell;
    const { environmentId } = environment;
    const session = cell.failures.find((failure) => failure.signIn);
    if (isToolWriteAction(action)) {
      const write = () =>
        void whileBusy([environment], () =>
          runToolWrite([environment], () => writeToolAction(action, row, [cell], toolCommands)),
        );
      if (action === "remove") confirmRemoval([cell], [], write);
      else write();
      return;
    }
    switch (action) {
      case "sign-in":
        props.onSignIn(environmentId, {
          gateway: true,
          server: row.name,
          ...(cell.project === undefined ? {} : { projectId: cell.project.id }),
        });
        return;
      case "session-sign-in":
        if (session?.signIn) {
          props.onSignIn(environmentId, { ...session.signIn, server: session.name });
        }
        return;
      case "open-thread":
        if (session?.signIn) {
          openDetail({
            name: "Thread",
            params: {
              environmentId: String(environmentId),
              threadId: String(session.signIn.threadId),
            },
          });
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
          props.onForm({
            mode: { kind: "edit", name: row.name, config: cell.config },
            environmentIds: [environmentId],
          });
        }
    }
  };
  const confirmRemoval = (
    cells: ReadonlyArray<ToolCell>,
    kept: ReadonlyArray<ToolsEnvironment>,
    onConfirm: () => void,
  ) =>
    void Dialog.confirm({
      title: gt`Remove ${{ server: row.name }}?`,
      message: toolRemovalCopy(cells, kept, !single)
        .map((line) => m(line))
        .join("\n"),
      confirmText: gt`Remove`,
      destructive: true,
      onConfirm,
    });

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

  return (
    <>
      <UnreadToolsSection environments={environments} />
      {definitions.length > 0 || row.project !== undefined ? (
        <SettingsSection
          separated
          {...(definitions.length > 1
            ? { footer: gt`Your environments run this server differently.` }
            : row.project !== undefined
              ? { footer: gt`Only agents working in this project get it.` }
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
                      ? gt`Command`
                      : gt({ context: "an MCP server's URL" })`Address`
                }
                note={{ tone: "muted", text: summary }}
                chevron={config !== undefined}
                onPress={
                  config === undefined
                    ? undefined
                    : () =>
                        props.onForm({
                          mode: { kind: "edit", name: row.name, config },
                          environmentIds: editable.map((cell) => cell.environment.environmentId),
                        })
                }
              />
            );
          })}
          {row.project === undefined ? null : (
            <MatrixListRow title={gt`Project`} value={row.project.label} />
          )}
        </SettingsSection>
      ) : null}
      <SettingsSection
        separated
        {...(single ? {} : { title: gt`Environments` })}
        {...(lockLines.length > 0 ? { footer: lockLines.join("\n") } : {})}
      >
        {shownEnvironments.flatMap((environment) => {
          const cells = row.cells.filter(
            (cell) => cell.environment.environmentId === environment.environmentId,
          );
          const leading = single ? undefined : (
            <EnvironmentMachineSymbol
              kind={environment.machine}
              size={22}
              tintColorClassName="accent-icon-muted"
            />
          );
          const title = single ? gt`Status` : environment.label;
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
                  onAction={(action) => perform(action, cell)}
                />
              ));
        })}
        {addTargets === null ? null : (
          <MatrixListRow
            tone="action"
            title={gt`Add to all ${{ count: online.length }} connected`}
            disabled={addTargets.some((target) => busy.has(target.environmentId))}
            onPress={() => add(addTargets)}
          />
        )}
      </SettingsSection>
      <GatewayOffSection
        environments={
          row.cells.some((cell) => cell.gateway?.unavailable === "labs-off")
            ? row.cells
                .filter((cell) => cell.gateway?.unavailable === "labs-off")
                .map((cell) => cell.environment)
            : []
        }
      />
      {row.overrides.length > 0 ? (
        <SettingsSection separated title={gt`Projects`}>
          {row.overrides.map((override) => (
            <MatrixListRow
              key={`${override.environment.environmentId}:${override.projectId}`}
              title={override.label}
              note={single ? null : { tone: "muted", text: override.environment.label }}
              value={
                override.kind === "own"
                  ? gt`Its own server`
                  : m(matrixStateLabel({ kind: override.kind }))
              }
              chevron={override.kind === "own"}
              onPress={
                override.kind === "own" ? () => props.onOpenServer(override.rowKey) : undefined
              }
            />
          ))}
        </SettingsSection>
      ) : null}
      {copies.length > 0 ? (
        <SettingsSection
          separated
          title={gt`Found in your agents`}
          footer={[
            gt`These are in the agents' own configs, which T3 Code never changes.`,
            ...(copies.some((copy) => copy.action !== null)
              ? [
                  gt`Turning one off stops Claude and Codex from loading it on that environment. Other agents still do.`,
                ]
              : []),
          ].join("\n")}
        >
          {copies.map((copy) => (
            <CopyRow
              key={copy.key}
              copy={copy}
              named={!single}
              busy={busy.has(copy.environment.environmentId)}
              onSwitch={() =>
                void whileBusy([copy.environment], () =>
                  runToolWrite([copy.environment], () =>
                    switchAgentCopy(
                      copy.environment,
                      copy.copy.name,
                      copy.action === "turn-off",
                      toolCommands,
                    ),
                  ),
                )
              }
              onStartup={() =>
                void whileBusy([copy.environment], () =>
                  runToolWrite([copy.environment], () =>
                    switchCopyStartup(copy.environment, copy.copy.name, toolCommands),
                  ),
                )
              }
              onAdd={(name) =>
                props.onForm({
                  mode: { kind: "import", name, server: copy.copy },
                  environmentIds: [copy.environment.environmentId],
                })
              }
            />
          ))}
        </SettingsSection>
      ) : null}
      {removal.cells.length > 0 ? (
        <SettingsSection>
          <MatrixListRow
            tone="danger"
            title={gt`Remove server`}
            disabled={removal.cells.some((cell) => busy.has(cell.environment.environmentId))}
            onPress={() => {
              const targets = [...new Set(removal.cells.map((cell) => cell.environment))];
              confirmRemoval(
                removal.cells,
                [...removal.kept, ...environments.filter((environment) => !environment.online)],
                () =>
                  void whileBusy(targets, () =>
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
                        if (removal.kept.length === 0 && copies.length === 0) props.onRemoved();
                      },
                    ),
                  ),
              );
            }}
          />
        </SettingsSection>
      ) : null}
    </>
  );
}

function CellRow(props: {
  readonly row: ToolRow;
  readonly cell: ToolCell;
  readonly title: string;
  readonly leading: React.ReactNode;
  readonly named: boolean;
  readonly projectSelected: boolean;
  readonly busy: boolean;
  readonly onAction: (action: ToolAction) => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { cell, title, leading, busy, onAction } = props;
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
      : { tone: "muted", text: m(detail) };
  const actions = menu.map((action) => ({
    id: action,
    title: label(action),
    attributes: { destructive: action === "remove", disabled: busy },
    ...(action === "startup" ? { state: startup ? ("on" as const) : ("off" as const) } : {}),
  }));
  const onPressAction = ({ nativeEvent }: { readonly nativeEvent: { readonly event: string } }) => {
    const action = menu.find((entry) => entry === nativeEvent.event);
    if (action) onAction(action);
  };
  const primaryLabel =
    primary === null
      ? undefined
      : primary === "recheck" && cell.environment.gateway.pending
        ? gt`Checking…`
        : label(primary);
  const primaryDisabled = busy || (primary === "recheck" && cell.environment.gateway.pending);

  if (primary !== null && primaryLabel !== undefined && actions.length === 0) {
    return (
      <MatrixListRow
        leading={leading}
        title={title}
        note={note}
        {...(state.kind === "off" ? { value: stateText } : {})}
        action={primaryLabel}
        disabled={primaryDisabled}
        onPress={() => onAction(primary)}
      />
    );
  }
  if (primary !== null) {
    return (
      <MatrixListRow
        leading={leading}
        title={title}
        note={note}
        {...(state.kind === "off" ? { value: stateText } : {})}
        trailing={
          <View className="flex-row items-center">
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${primaryLabel}, ${title}`}
              accessibilityState={{ disabled: primaryDisabled }}
              disabled={primaryDisabled}
              className="min-h-11 justify-center px-2 active:opacity-60 disabled:opacity-45"
              onPress={() => onAction(primary)}
            >
              <Text textRole="body" className="text-primary-text">
                {primaryLabel}
              </Text>
            </Pressable>
            <Menu actions={actions} onPressAction={onPressAction}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={gt`Actions for ${{ title }}`}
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
          </View>
        }
      />
    );
  }
  const content = (
    <MatrixListRow
      leading={leading}
      title={title}
      note={note}
      {...(inNote ? {} : { value: stateText })}
      {...(actions.length > 0
        ? {
            trailing: (
              <View className="min-h-11 justify-center pr-3">
                <SymbolView
                  name="chevron.down"
                  size={14}
                  tintColorClassName="accent-chevron"
                  type="monochrome"
                />
              </View>
            ),
          }
        : {})}
    />
  );
  return actions.length === 0 ? (
    content
  ) : (
    <Menu actions={actions} onPressAction={onPressAction}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[title, stateText, detail === null ? null : m(detail)]
          .filter(Boolean)
          .join(", ")}
        accessibilityState={{ busy }}
        className="active:opacity-60"
      >
        {content}
      </Pressable>
    </Menu>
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
  const gt = useGT();
  const m = useMessages();
  const { copy, busy } = props;
  const status =
    copy.state === "off"
      ? m(matrixStateLabel({ kind: "off" }))
      : copy.state === "added"
        ? gt({ context: "agent MCP server already added to T3 Code" })`Added`
        : copy.state === "unsupported"
          ? gt`Uses SSE, which T3 Code doesn't support.`
          : null;
  const { addAs, action, startup } = copy;
  const actions = [
    ...(addAs === null
      ? []
      : [{ id: "add", title: gt`Add as ${{ name: addAs }}`, attributes: { disabled: busy } }]),
    ...(action === null
      ? []
      : [
          {
            id: "switch",
            title: m(toolActionLabel(action, null)),
            attributes: { disabled: busy },
          },
        ]),
    ...(startup === null
      ? []
      : [
          {
            id: "startup",
            title: m(toolActionLabel("startup", null)),
            attributes: { disabled: busy },
            state: startup ? ("on" as const) : ("off" as const),
          },
        ]),
  ];
  const content = (
    <MatrixListRow
      leading={<ProviderIcon provider={copy.driver} size={22} />}
      title={copy.label}
      note={status === null ? null : { tone: "muted", text: status }}
      {...(props.named ? { value: copy.environment.label } : {})}
      {...(actions.length > 0
        ? {
            trailing: (
              <View className="min-h-11 justify-center pr-3">
                <SymbolView
                  name="chevron.down"
                  size={14}
                  tintColorClassName="accent-chevron"
                  type="monochrome"
                />
              </View>
            ),
          }
        : {})}
    />
  );
  return actions.length === 0 ? (
    content
  ) : (
    <Menu
      actions={actions}
      onPressAction={({ nativeEvent }) => {
        if (nativeEvent.event === "add" && addAs !== null) props.onAdd(addAs);
        else if (nativeEvent.event === "switch") props.onSwitch();
        else if (nativeEvent.event === "startup") props.onStartup();
      }}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={[copy.label, copy.environment.label, status].filter(Boolean).join(", ")}
        className="active:opacity-60"
      >
        {content}
      </Pressable>
    </Menu>
  );
}
