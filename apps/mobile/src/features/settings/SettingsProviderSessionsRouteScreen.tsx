import {
  acpSessionFailure,
  acpSessionText,
  canImportAcpSession,
  createAcpSessionList,
  needsAcpSessionImport,
} from "@t3tools/client-runtime/acp-sessions";
import type { AcpRegistrySession } from "@t3tools/contracts";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts";
import type { ProviderInstanceId } from "@t3tools/contracts";
import type { ServerProvider } from "@t3tools/contracts";
import { useAtomValue } from "@effect/atom-react";
import type { StaticScreenProps } from "@react-navigation/native";
import { useGT, useMessages } from "gt-react-native";
import { type ReactNode, useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";
import { View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppActivityIndicator } from "../../components/ui/AppActivityIndicator";
import { AppText as Text } from "../../components/ui/AppText";
import * as Dialog from "../../components/ui/Dialog";
import { ListActionRow } from "../../components/ui/ListActionRow";
import { Menu } from "../../components/ui/Menu";
import { RefreshControl } from "../../components/ui/RefreshControl";
import { RowPressable } from "../../components/ui/RowPressable";
import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { useProjects } from "../../state/entities";
import { useEnvironments } from "../../state/environments";
import { serverEnvironment } from "../../state/server";
import { useEnvironmentScope } from "../../state/session";
import { useAtomCommand } from "../../state/use-atom-command";
import { useOpenWorkspaceDetail } from "../layout/useOpenWorkspaceDetail";
import { MatrixListRow } from "./components/EnvironmentMatrix";
import { ProblemRow, useReasonAlert } from "./components/ProblemRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { SettingsSelectRow } from "./components/SettingsSelectRow";

/** Conversations an agent keeps itself, which can continue as threads. */
export function SettingsProviderSessionsRouteScreen({
  route,
}: StaticScreenProps<{
  readonly environmentId: EnvironmentId;
  readonly instanceId: ProviderInstanceId;
  readonly projectId?: ProjectId;
}>) {
  const gt = useGT();
  const { environmentId, instanceId } = route.params;
  const { environments } = useEnvironments();
  const environment = environments.find((entry) => entry.environmentId === environmentId);
  const online = environment?.connection.phase === "connected";
  const provider = useAtomValue(serverEnvironment.providersValueAtom(environmentId))?.find(
    (entry) => entry.instanceId === instanceId,
  );
  const projects = useProjects().filter((project) => project.environmentId === environmentId);
  const [projectId, setProjectId] = useState(route.params.projectId);
  const project = projects.find(({ id }) => id === projectId) ?? projects[0];
  const picker =
    projects.length < 2 || project === undefined ? null : (
      <SettingsSection>
        <SettingsSelectRow
          label={gt("Project")}
          value={project.title}
          actions={projects.map(({ id, title }) => ({
            id,
            title,
            state: id === project.id ? ("on" as const) : ("off" as const),
          }))}
          onSelect={(id) => setProjectId(projects.find((entry) => entry.id === id)?.id)}
        />
      </SettingsSection>
    );
  return (
    <SettingsScreen title={gt("Native sessions")}>
      {!online || provider === undefined || project === undefined ? (
        <SessionsPage>
          <Text className="px-2 text-base text-foreground-muted">
            {online && provider !== undefined
              ? gt("Add a project before importing sessions.")
              : gt("Connect an environment to change its settings.")}
          </Text>
        </SessionsPage>
      ) : (
        <SessionList
          key={project.id}
          environmentId={environmentId}
          environmentLabel={environment.label}
          provider={provider}
          projectId={project.id}
          picker={picker}
        />
      )}
    </SettingsScreen>
  );
}

function SessionsPage(props: {
  readonly refresh?: { readonly refreshing: boolean; readonly onRefresh: () => void };
  readonly children: ReactNode;
}) {
  const insets = useSafeAreaInsets();
  return (
    <ScreenScrollView
      contentInsetAdjustmentBehavior="automatic"
      className="flex-1"
      contentContainerClassName="gap-6 px-5 pt-4"
      contentContainerStyle={{ paddingBottom: Math.max(insets.bottom, 18) + 18 }}
      refreshControl={props.refresh ? <RefreshControl {...props.refresh} /> : undefined}
    >
      {props.children}
    </ScreenScrollView>
  );
}

function SessionList(props: {
  readonly environmentId: EnvironmentId;
  readonly environmentLabel: string;
  readonly provider: ServerProvider;
  readonly projectId: ProjectId;
  readonly picker: ReactNode;
}) {
  const { environmentId, provider, projectId } = props;
  const gt = useGT();
  const m = useMessages();
  const openDetail = useOpenWorkspaceDetail();
  const showReason = useReasonAlert();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const options = { reportFailure: false, reportDefect: false };
  const listSessions = useAtomCommand(serverEnvironment.listAcpRegistrySessions, options);
  const importSession = useAtomCommand(serverEnvironment.importAcpRegistrySession, options);
  const deleteSession = useAtomCommand(serverEnvironment.deleteAcpRegistrySession, options);
  const [list] = useState(() =>
    createAcpSessionList({ environmentId, instanceId: provider.instanceId, projectId }),
  );
  const { sessions, nextCursor, loaded, loading, failure, importingId, deletingId } =
    useSyncExternalStore(list.subscribe, list.getState);
  const problem = failure === null ? null : acpSessionFailure(failure, m);
  const load = (cursor?: string) => void list.load(listSessions, cursor);
  const loadFirst = useEffectEvent(() => load());
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- Opening the page is the request, and listing starts the agent on the environment.
  useEffect(() => loadFirst(), []);
  const open = (threadId: ThreadId) =>
    openDetail({
      name: "Thread",
      params: { environmentId: String(environmentId), threadId: String(threadId) },
    });
  const importOne = async (session: AcpRegistrySession) => {
    const result = await list.importSession(session, importSession);
    const reason = result === null ? null : acpSessionFailure(result, m);
    if (reason !== null) {
      showReason(gt("Could not import ACP session"), reason, () => void importOne(session));
    }
  };
  const deleteOne = (session: AcpRegistrySession) =>
    void Dialog.confirm({
      title: gt("Delete this session?"),
      message: gt("“{name}” is permanently deleted from {environment}.", {
        name: acpSessionText(session, m).name,
        environment: props.environmentLabel,
      }),
      confirmText: gt("Delete"),
      destructive: true,
      onConfirm: () => {
        void list.deleteSession(session, deleteSession).then((result) => {
          const reason = result === null ? null : acpSessionFailure(result, m);
          if (reason !== null) showReason(gt("Could not delete ACP session"), reason);
        });
      },
    });
  return (
    <SessionsPage refresh={{ refreshing: loading && loaded, onRefresh: () => load() }}>
      {props.picker}
      <SettingsSection separated>
        {problem === null ? null : (
          <ProblemRow
            key="problem"
            title={gt("Could not list ACP sessions")}
            reason={problem}
            retry={() => load()}
          />
        )}
        {sessions.length > 0 || (problem !== null && !loaded) ? null : (
          <MatrixListRow
            key="empty"
            dimmed
            title={loaded ? gt("No sessions in this project.") : gt("Loading…")}
          />
        )}
        {sessions.map((session) => (
          <SessionRow
            key={session.sessionId}
            provider={provider}
            session={session}
            busy={importingId === session.sessionId || deletingId === session.sessionId}
            canImport={canOperate && canImportAcpSession(provider) && importingId === null}
            canDelete={
              canOperate &&
              provider.nativeSessions?.canDelete === true &&
              session.importedThreadId === null &&
              deletingId === null
            }
            onImport={() => void importOne(session)}
            onOpen={open}
            onDelete={() => deleteOne(session)}
          />
        ))}
        {nextCursor === null ? null : (
          <ListActionRow
            key="more"
            icon="arrow.down.circle"
            label={gt("Load more")}
            loading={loading}
            onPress={() => load(nextCursor)}
          />
        )}
      </SettingsSection>
    </SessionsPage>
  );
}

function SessionRow(props: {
  readonly provider: ServerProvider;
  readonly session: AcpRegistrySession;
  readonly busy: boolean;
  readonly canImport: boolean;
  readonly canDelete: boolean;
  readonly onImport: () => void;
  readonly onOpen: (threadId: ThreadId) => void;
  readonly onDelete: () => void;
}) {
  const gt = useGT();
  const m = useMessages();
  const { session, busy } = props;
  const { name, line } = acpSessionText(session, m);
  const threadId = session.importedThreadId;
  const needsImport = needsAcpSessionImport(session, props.provider);
  const label = needsImport
    ? gt("Import", { $context: "verb" })
    : gt("Open", { $context: "verb, opens a link" });
  const disabled = busy || (needsImport && !props.canImport);
  // The whole row is one press target, so a long press for the menu can't also press a button.
  const row = (
    <RowPressable
      accessibilityRole="button"
      accessibilityLabel={`${label}, ${name}, ${line}`}
      accessibilityState={{ disabled, busy }}
      className="active:opacity-60"
      onPress={() => {
        if (disabled) return;
        if (needsImport) props.onImport();
        else if (threadId !== null) props.onOpen(threadId);
      }}
    >
      <MatrixListRow
        title={name}
        note={{ tone: "muted", text: line }}
        oneLine
        {...(busy
          ? {
              trailing: (
                <View className="size-11 items-center justify-center">
                  <AppActivityIndicator colorClassName="accent-icon" />
                </View>
              ),
            }
          : { action: label })}
        dimmed={!busy && disabled}
      />
    </RowPressable>
  );
  return props.canDelete && !busy ? (
    <Menu
      shouldOpenOnLongPress
      actions={[
        {
          id: "delete",
          title: gt("Delete", { $context: "verb, deletes a session" }),
          image: "trash",
          attributes: { destructive: true },
        },
      ]}
      onPressAction={props.onDelete}
    >
      {row}
    </Menu>
  ) : (
    row
  );
}
