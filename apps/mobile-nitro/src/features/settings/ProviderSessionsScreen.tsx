import { useAtomValue } from "@effect/atom-react";
import {
  acpSessionFailure,
  acpSessionText,
  canImportAcpSession,
  createAcpSessionList,
  needsAcpSessionImport,
} from "@t3tools/client-runtime/acp-sessions";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import type { AcpRegistrySession } from "@t3tools/contracts/acpRegistry";
import { AuthOrchestrationOperateScope } from "@t3tools/contracts/auth";
import type { EnvironmentId, ProjectId, ThreadId } from "@t3tools/contracts/baseSchemas";
import type { ServerProvider } from "@t3tools/contracts/server";
import { msg } from "gt-i18n";
import { useRoute } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";
import { type ReactNode, useEffect, useEffectEvent, useState, useSyncExternalStore } from "react";

import { useMessages } from "../../i18n/messages.ts";
import { openAppLink } from "../../navigation/rootNavigation.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { environmentPresentations } from "../../state/environments.ts";
import { appAtomRegistry } from "../../state/registry.ts";
import { serverEnvironment, useEnvironmentScope } from "../../state/server.ts";
import { environmentProjects } from "../../state/threads.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { MenuOverlay } from "../../ui/MenuButton.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { confirm } from "../../ui/uikit.ts";
import { ActionRow, Note, SettingsPage, ValueRow } from "./controls.tsx";
import { MatrixListRow } from "./EnvironmentMatrix.tsx";
import { ProblemRow, showReason } from "./ProblemRow.tsx";

/** apps/mobile's Native sessions: conversations an agent keeps itself, to continue as threads. */
export function ProviderSessionsScreen() {
  const m = useMessages();
  const params = useRoute().params as SettingsRoutes["ProviderSessions"];
  const { environmentId, instanceId } = params;
  const presentation = useAtomValue(environmentPresentations.presentationAtom(environmentId));
  const online = presentation?.connection.phase === "connected";
  const provider = useAtomValue(serverEnvironment.providersValueAtom(environmentId))?.find(
    (entry) => entry.instanceId === instanceId,
  );
  const projects = useAtomValue(environmentProjects.projectsAtom).filter(
    (project) => project.environmentId === environmentId,
  );
  const [projectId, setProjectId] = useState(params.projectId);
  const project = projects.find(({ id }) => id === projectId) ?? projects[0];
  return (
    <View layout={{ flex: 1 }}>
      <NavigationBar itemStyle="standard" title={{ text: m(msg("Native sessions")) }} />
      {!online || provider === undefined || project === undefined ? (
        <SettingsPage>
          <Note>
            {online && provider !== undefined
              ? m(msg("Add a project before importing sessions."))
              : m(msg("Connect an environment to change its settings."))}
          </Note>
        </SettingsPage>
      ) : (
        <SessionList
          key={project.id}
          environmentId={environmentId}
          environmentLabel={presentation.entry.target.label}
          provider={provider}
          projectId={project.id}
          picker={
            projects.length < 2 ? null : (
              <GroupedSection key="project">
                <ValueRow
                  label={m(msg("Project"))}
                  value={project.title}
                  chevron="down"
                  menu={
                    <MenuOverlay
                      accessibilityTitle={`${m(msg("Project"))}, ${project.title}`}
                      items={projects.map(({ id, title }) => ({
                        id,
                        title,
                        group: "",
                        on: id === project.id,
                      }))}
                      onSelect={(id) => setProjectId(projects.find((entry) => entry.id === id)?.id)}
                    />
                  }
                />
              </GroupedSection>
            )
          }
        />
      )}
    </View>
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
  const m = useMessages();
  const canOperate = useEnvironmentScope(environmentId, AuthOrchestrationOperateScope);
  const [list] = useState(() =>
    createAcpSessionList({ environmentId, instanceId: provider.instanceId, projectId }),
  );
  const { sessions, nextCursor, loaded, loading, failure, importingId, deletingId } =
    useSyncExternalStore(list.subscribe, list.getState);
  const problem = failure === null ? null : acpSessionFailure(failure, m);
  const load = (cursor?: string) =>
    void list.load(
      (target) =>
        runAtomCommand(appAtomRegistry, serverEnvironment.listAcpRegistrySessions, target),
      cursor,
    );
  const loadFirst = useEffectEvent(() => load());
  // Opening the page is the request, and listing starts the agent on the environment.
  useEffect(() => loadFirst(), []);
  const importOne = async (session: AcpRegistrySession) => {
    const result = await list.importSession(session, (target) =>
      runAtomCommand(appAtomRegistry, serverEnvironment.importAcpRegistrySession, target),
    );
    const reason = result === null ? null : acpSessionFailure(result, m);
    if (reason !== null) {
      void showReason(
        m(msg("Could not import ACP session")),
        reason,
        () => void importOne(session),
      );
    }
  };
  const deleteOne = async (session: AcpRegistrySession) => {
    const confirmed = await confirm({
      title: m(msg("Delete this session?")),
      message: m(
        msg`“${{ name: acpSessionText(session, m).name }}” is permanently deleted from ${{ environment: props.environmentLabel }}.`,
      ),
      confirmText: m(msg("Delete")),
      destructive: true,
    });
    if (!confirmed) return;
    const result = await list.deleteSession(session, (target) =>
      runAtomCommand(appAtomRegistry, serverEnvironment.deleteAcpRegistrySession, target),
    );
    const reason = result === null ? null : acpSessionFailure(result, m);
    if (reason !== null) void showReason(m(msg("Could not delete ACP session")), reason);
  };
  const open = (threadId: ThreadId) => openAppLink({ kind: "thread", environmentId, threadId });
  return (
    <SettingsPage lazy refreshControl={{ refreshing: loading && loaded, onRefresh: () => load() }}>
      {props.picker}
      <GroupedSection key="sessions" separated>
        {problem === null ? null : (
          <ProblemRow
            key="problem"
            title={m(msg("Could not list ACP sessions"))}
            reason={problem}
            retry={() => load()}
          />
        )}
        {sessions.length > 0 || (problem !== null && !loaded) ? null : (
          <MatrixListRow
            key="empty"
            dimmed
            title={loaded ? m(msg("No sessions in this project.")) : m(msg("Loading…"))}
          />
        )}
        {sessions.map((session) => {
          const { sessionId, importedThreadId } = session;
          const { name, line } = acpSessionText(session, m);
          const needsImport = needsAcpSessionImport(session);
          const importing = importingId === sessionId;
          const deleting = deletingId === sessionId;
          const canDelete =
            canOperate &&
            provider.nativeSessions?.canDelete === true &&
            importedThreadId === null &&
            deletingId === null &&
            !importing;
          return (
            <MatrixListRow
              key={sessionId}
              title={name}
              note={{ tone: "muted", text: line }}
              oneLine
              action={
                importing
                  ? m(msg("Importing…"))
                  : deleting
                    ? m(msg("Deleting…"))
                    : needsImport
                      ? m(msg({ context: "verb" })`Import`)
                      : m(msg({ context: "verb, opens a link" })`Open`)
              }
              disabled={
                deleting ||
                (needsImport &&
                  (!canOperate || !canImportAcpSession(provider) || importingId !== null))
              }
              onPress={() => {
                if (needsImport) void importOne(session);
                else if (importedThreadId !== null) open(importedThreadId);
              }}
              {...(canDelete
                ? {
                    menu: {
                      items: [
                        {
                          id: "delete",
                          title: m(msg({ context: "verb, deletes a session" })`Delete`),
                          systemImage: "trash",
                          group: "",
                          on: false,
                          destructive: true,
                        },
                      ],
                      onSelect: () => void deleteOne(session),
                    },
                  }
                : {})}
            />
          );
        })}
        {nextCursor === null ? null : (
          <ActionRow
            key="more"
            icon="arrow.down.circle"
            title={m(msg("Load more"))}
            busyTitle={m(msg("Loading…"))}
            busy={loading}
            spinner
            onPress={() => load(nextCursor)}
          />
        )}
      </GroupedSection>
    </SettingsPage>
  );
}
