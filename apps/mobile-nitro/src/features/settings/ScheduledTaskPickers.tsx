import { useAtomValue } from "@effect/atom-react";
import { scheduledTaskDestinationRows } from "@t3tools/client-runtime/scheduled-task-destination";
import { scheduledTaskWorktreeBaseRef } from "@t3tools/client-runtime/scheduled-task-worktree";
import { quietThreadShellList } from "@t3tools/client-runtime/state/threads";
import {
  trimAsciiWhitespace,
  type EnvironmentId,
  type ThreadId,
} from "@t3tools/contracts/baseSchemas";
import { sanitizeNewRefName } from "@t3tools/shared/git";
import * as AsyncResult from "effect/reactivity/AsyncResult";
import * as Atom from "effect/reactivity/Atom";
import { msg } from "gt-i18n";
import { useState } from "react";
import { useNavigation } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import { useThreadSearch } from "../../state/threadList.ts";
import {
  environmentProjects,
  environmentThreadShells,
  threadFamilies,
} from "../../state/threads.ts";
import { useBranchPages } from "../../state/useBranchPages.ts";
import { GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../ui/ScrollPage.tsx";
import { useTheme } from "../../ui/theme.ts";
import { dismissKeyboard } from "../../ui/uikit.ts";
import { ListMessage } from "../forge/ForgeUI.tsx";
import { branchBadge, BranchFooter, BranchRow } from "../thread/git/BranchRows.tsx";
import { ChoiceRow, Note, SettingsPage, ToggleRow } from "./controls.tsx";
import { scheduledTaskEditorAtom, updateScheduledTaskEditorDraft } from "./scheduledTaskDraft.ts";

const NO_THREAD_SHELL = Atom.make(null);
const NO_THREAD_FAMILY = Atom.make(AsyncResult.initial<never, never>());

export function useScheduledTaskThread(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
) {
  const shell = useAtomValue(
    environmentId !== null && threadId !== null
      ? environmentThreadShells.quietThreadShellAtom({ environmentId, threadId })
      : NO_THREAD_SHELL,
  );
  // The shell can omit older settled threads; their family read still carries the row.
  const family = useAtomValue(
    environmentId !== null && threadId !== null && shell === null
      ? threadFamilies.familyAtom(environmentId, threadId)
      : NO_THREAD_FAMILY,
  );
  return (
    shell ??
    AsyncResult.getOrElse(family, () => null)?.threads.find((row) => row.id === threadId) ??
    null
  );
}

export function useScheduledTaskDestinationLabel(
  environmentId: EnvironmentId | null,
  threadId: ThreadId | null,
): string {
  const m = useMessages();
  const thread = useScheduledTaskThread(environmentId, threadId);
  if (environmentId === null || threadId === null) return m(msg("Started by the first run"));
  return thread?.title.trim() || m(msg`Thread ${{ id: threadId }}`);
}

function MissingDraft() {
  const m = useMessages();
  return (
    <SettingsPage>
      <Note>{m(msg("Open a scheduled task form first."))}</Note>
    </SettingsPage>
  );
}

export function ScheduledTaskBranchScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const session = useAtomValue(scheduledTaskEditorAtom);
  const projects = useAtomValue(environmentProjects.projectsAtom);
  const [query, setQuery] = useState("");
  const sanitizedQuery = sanitizeNewRefName(query);

  const project =
    session === null
      ? null
      : (projects.find(
          (entry) =>
            entry.environmentId === session.environmentId && entry.id === session.draft.projectId,
        ) ?? null);
  const pages = useBranchPages({
    environmentId: session?.environmentId ?? null,
    cwd: project?.workspaceRoot ?? null,
    query: sanitizedQuery,
    refKind: "local",
  });

  if (session === null) return <MissingDraft />;

  const selectedBranchName =
    trimAsciiWhitespace(session.draft.baseRef) || sanitizedQuery.length > 0 || !pages.loaded
      ? session.draft.baseRef
      : scheduledTaskWorktreeBaseRef("", pages.branches);

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Base branch")) }}
        search={{ placeholder: m(msg("Find a branch")), onChange: setQuery, debounceMs: 150 }}
      />
      <ScrollPage lazy paddingTop={12} paddingBottom={24}>
        <View key="origin" layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
          <GroupedSection
            footer={m(msg("Fetches the base branch and starts the worktree from its remote."))}
          >
            <ToggleRow
              title={m(msg("Start from remote"))}
              value={session.draft.startFromOrigin}
              onChange={(startFromOrigin) =>
                updateScheduledTaskEditorDraft((current) => ({ ...current, startFromOrigin }))
              }
            />
          </GroupedSection>
        </View>
        {pages.branches.map((branch, index) => (
          <BranchRow
            key={`branch:${branch.name}`}
            branch={branch}
            first={index === 0}
            last={index === pages.branches.length - 1}
            subtitle={branchBadge(branch, project, m)}
            selected={branch.name === selectedBranchName}
            disabled={false}
            onPress={() => {
              dismissKeyboard();
              updateScheduledTaskEditorDraft((current) => ({ ...current, baseRef: branch.name }));
              navigation.goBack();
            }}
          />
        ))}
        <BranchFooter
          key={`footer:${pages.nextCursor}`}
          pages={pages}
          emptyLabel={
            project === null
              ? m(msg("This project is no longer available."))
              : sanitizedQuery
                ? m(msg("No matching branches"))
                : m(msg("No branches found"))
          }
        />
      </ScrollPage>
    </View>
  );
}

// Only this screen reads it, so it reseeds from live rows each time the screen opens.
const destinationThreadShellsAtom = quietThreadShellList(
  environmentThreadShells.visibleThreadShellsAtom,
);

export function ScheduledTaskThreadScreen() {
  const theme = useTheme();
  const m = useMessages();
  const navigation = useNavigation();
  const session = useAtomValue(scheduledTaskEditorAtom);
  const shells = useAtomValue(destinationThreadShellsAtom);
  const [query, setQuery] = useState("");

  const environmentId = session?.environmentId ?? null;
  const projectId = session?.draft.projectId ?? null;
  const threadId = session?.draft.threadId ?? null;
  const currentLabel = useScheduledTaskDestinationLabel(environmentId, threadId);

  useThreadSearch(
    environmentId !== null && projectId !== null ? [environmentId] : [],
    query,
    environmentId === null || projectId === null
      ? { titlesOnly: true }
      : { titlesOnly: true, projectIdsByEnvironment: { [environmentId]: [projectId] } },
  );

  if (session === null) return <MissingDraft />;

  const rows = scheduledTaskDestinationRows(shells, {
    environmentId,
    projectId,
    current: threadId === null ? null : { id: threadId, title: currentLabel },
    query,
    untitledTitle: m(msg("Untitled thread")),
  });

  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        itemStyle="standard"
        title={{ text: m(msg("Destination")) }}
        search={{
          placeholder: m(msg("Search threads, including older ones")),
          onChange: setQuery,
          debounceMs: 150,
        }}
      />
      <ScrollPage paddingTop={16} paddingBottom={28} gap={16}>
        {rows.length === 0 ? (
          <ListMessage key="empty" icon="bubble.left" title={m(msg("No matching threads"))} />
        ) : (
          <View key="list" layout={{ paddingLeft: 16, paddingRight: 16 }}>
            <GroupedSection>
              {rows.map((row) => (
                <ChoiceRow
                  key={row.id}
                  title={row.title}
                  selected={row.id === threadId}
                  onPress={() => {
                    dismissKeyboard();
                    if (row.id !== threadId) {
                      updateScheduledTaskEditorDraft((current) => ({
                        ...current,
                        threadId: row.id,
                        // A live update can switch the task to a new thread each run while this is open.
                        threadMode:
                          current.threadMode === "new_thread" ? "continue" : current.threadMode,
                      }));
                    }
                    navigation.goBack();
                  }}
                />
              ))}
            </GroupedSection>
          </View>
        )}
      </ScrollPage>
    </View>
  );
}
