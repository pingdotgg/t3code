import { msg, T, useGT, useMessages } from "gt-react-native";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { LegendList } from "@legendapp/list/react-native";
import { useNavigation } from "@react-navigation/native";
import { scheduledTaskDestinationRows } from "@t3tools/client-runtime/scheduled-task-destination";
import {
  scheduledTaskBaseBranches,
  scheduledTaskWorktreeBaseRef,
} from "@t3tools/client-runtime/scheduled-task-worktree";
import { scheduledTaskRuntimeModeCwd } from "@t3tools/client-runtime/scheduled-task-runtime-mode";
import { trimAsciiWhitespace } from "@t3tools/contracts/baseSchemas";
import { clampManagedRuntimeMode } from "@t3tools/contracts/managedPolicy";
import { sanitizeNewRefName } from "@t3tools/shared/git";
import * as Haptics from "expo-haptics";
import { useMemo, useState } from "react";
import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { useSearchToolbarInset } from "../../components/ui/useBarInset";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import {
  useDestinationThreadShells,
  useEnvironmentServerConfig,
  useProjects,
} from "../../state/entities";
import { useDebouncedValue, usePaginatedBranches, useThreadSearch } from "../../state/queries";
import { useEnvironmentQuery } from "../../state/query";
import { serverEnvironment } from "../../state/server";
import { BranchPickerScreen } from "../threads/NewTaskContextPickerScreens";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { SettingsScreen } from "./components/SettingsScreen";
import { useScheduledTaskDestinationLabel, useScheduledTaskEditor } from "./scheduled-task-editor";
import { draftRuntimeMode } from "./scheduledTaskDraft";

function MissingTaskDraft() {
  const gt = useGT();
  return (
    <SettingsScreen title={gt`Scheduled task`}>
      <Text className="p-5 text-base text-foreground-muted">
        <T>Open a scheduled task form first.</T>
      </Text>
    </SettingsScreen>
  );
}

export function ScheduledTaskModelPickerRouteScreen() {
  const navigation = useNavigation();
  const { editor, setEditor } = useScheduledTaskEditor();
  const config = useEnvironmentServerConfig(editor?.environmentId ?? null);
  const tasks = useEnvironmentQuery(
    editor
      ? serverEnvironment.scheduledTasksLive({ environmentId: editor.environmentId, input: {} })
      : null,
  );
  const selectedModel = editor?.draft.modelSelection ?? null;
  const projectId = editor?.draft.projectId ?? null;
  const models = useMemo(
    () => buildModelOptions(config, selectedModel, undefined, projectId),
    [config, selectedModel, projectId],
  );
  const providerGroups = useMemo(() => groupByProvider(models), [models]);
  const projects = useProjects();

  if (!editor) return <MissingTaskDraft />;

  const runtimeMode = draftRuntimeMode(editor.draft, tasks.data?.tasks);
  const project = projects.find(
    (entry) => entry.environmentId === editor.environmentId && entry.id === projectId,
  );

  return (
    <ThreadSettingsPickerScreen
      environmentId={editor.environmentId}
      projectId={projectId}
      cwd={null}
      scheduledTaskCwd={scheduledTaskRuntimeModeCwd(editor.draft, project?.workspaceRoot)}
      providerGroups={providerGroups}
      selectedModel={selectedModel}
      prompt={editor.draft.prompt}
      onPromptChange={(prompt) =>
        setEditor((current) =>
          current ? { ...current, draft: { ...current.draft, prompt } } : current,
        )
      }
      onSelectModel={(option) =>
        setEditor((current) =>
          current
            ? {
                ...current,
                draft: {
                  ...current.draft,
                  modelSelection: option.selection,
                  modelSelectionIsExplicit: true,
                },
              }
            : current,
        )
      }
      onUpdateOptionSelections={(options) =>
        setEditor((current) =>
          current?.draft.modelSelection
            ? {
                ...current,
                draft: {
                  ...current.draft,
                  modelSelection: { ...current.draft.modelSelection, options },
                  modelSelectionIsExplicit: true,
                },
              }
            : current,
        )
      }
      runtimeMode={clampManagedRuntimeMode(config?.managedPolicy, runtimeMode) ?? runtimeMode}
      onUpdateRuntimeMode={(runtimeMode) =>
        setEditor((current) =>
          current
            ? {
                ...current,
                draft: { ...current.draft, runtimeMode },
              }
            : current,
        )
      }
      onClose={() => navigation.goBack()}
    />
  );
}

export function ScheduledTaskBranchPickerRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const { editor, setEditor } = useScheduledTaskEditor();
  const projects = useProjects();
  const project =
    projects.find(
      (entry) =>
        entry.environmentId === editor?.environmentId && entry.id === editor.draft.projectId,
    ) ?? null;
  const [query, setQuery] = useState("");
  const debouncedQuery = useDebouncedValue(query, 150);
  const branches = usePaginatedBranches({
    environmentId: editor?.environmentId ?? null,
    cwd: project?.workspaceRoot ?? null,
    query: sanitizeNewRefName(debouncedQuery),
  });
  const visibleBranches = scheduledTaskBaseBranches(branches.refs, query);

  if (!editor) return <MissingTaskDraft />;

  return (
    <BranchPickerScreen
      title={gt`Base branch`}
      project={project}
      branches={visibleBranches}
      selectedBranchName={
        trimAsciiWhitespace(editor.draft.baseRef) || debouncedQuery.trim() || branches.data === null
          ? editor.draft.baseRef
          : scheduledTaskWorktreeBaseRef("", branches.refs)
      }
      query={query}
      onQueryChange={setQuery}
      loading={
        query.trim() !== debouncedQuery.trim() || (branches.isPending && branches.data === null)
      }
      error={project ? branches.error : gt`This project is no longer available.`}
      refreshing={branches.isFetchingNextPage}
      hasMore={branches.data?.nextCursor != null}
      onRefresh={branches.refresh}
      onLoadMore={branches.loadNext}
      onSelect={(branch) => {
        void Haptics.selectionAsync();
        setEditor((current) =>
          current ? { ...current, draft: { ...current.draft, baseRef: branch.name } } : current,
        );
        navigation.goBack();
      }}
      worktree={{
        startFromOrigin: editor.draft.startFromOrigin,
        onChangeStartFromOrigin: (startFromOrigin) =>
          setEditor((current) =>
            current
              ? {
                  ...current,
                  draft: { ...current.draft, startFromOrigin },
                }
              : current,
          ),
      }}
    />
  );
}

const THREAD_SEARCH_PLACEHOLDER = msg("Search threads, including older ones");

export function ScheduledTaskThreadPickerRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { editor, setEditor } = useScheduledTaskEditor();
  const environmentId = editor?.environmentId ?? null;
  const projectId = editor?.draft.projectId ?? null;
  const threadId = editor?.draft.threadId ?? null;
  const currentLabel = useScheduledTaskDestinationLabel(environmentId, threadId);
  const shells = useDestinationThreadShells();
  const [query, setQuery] = useState("");
  const search = {
    value: query,
    onChangeText: setQuery,
    placeholder: m(THREAD_SEARCH_PLACEHOLDER),
    accessibilityLabel: gt`Search threads`,
    clearAccessibilityLabel: gt`Clear thread search`,
    mode: "inline" as const,
    compactToolbar: true,
  };
  const searchToolbarInset = useSearchToolbarInset(search);
  // Mounts older settled threads matching the query, which shells may leave out.
  useThreadSearch(
    environmentId !== null && projectId !== null ? [environmentId] : [],
    query,
    environmentId === null || projectId === null
      ? { titlesOnly: true }
      : { titlesOnly: true, projectIdsByEnvironment: { [environmentId]: [projectId] } },
  );

  if (!editor) return <MissingTaskDraft />;

  const rows = scheduledTaskDestinationRows(shells, {
    environmentId,
    projectId,
    current: threadId === null ? null : { id: threadId, title: currentLabel },
    query,
    untitledTitle: gt`Untitled thread`,
  });

  return (
    <SettingsScreen title={gt`Destination`} search={search}>
      <LegendList
        renderScrollComponent={NativeScrollView}
        data={rows}
        keyExtractor={(row) => row.id}
        extraData={threadId}
        estimatedItemSize={56}
        recycleItems
        className="flex-1"
        contentInsetAdjustmentBehavior="automatic"
        automaticallyAdjustKeyboardInsets={Platform.OS === "ios"}
        keyboardDismissMode={Platform.OS === "ios" ? "interactive" : "on-drag"}
        keyboardShouldPersistTaps="handled"
        showsVerticalScrollIndicator={false}
        contentContainerStyle={{
          paddingHorizontal: 16,
          paddingTop: 16,
          paddingBottom: searchToolbarInset
            ? searchToolbarInset + 16
            : Math.max(insets.bottom, 16) + 16,
        }}
        ListEmptyComponent={
          <Text className="p-5 text-center text-sm text-foreground-muted">
            <T>No matching threads</T>
          </Text>
        }
        renderItem={({ item, index }) => (
          <SelectionRow
            title={item.title}
            selected={item.id === threadId}
            isFirst={index === 0}
            isLast={index === rows.length - 1}
            onPress={() => {
              void Haptics.selectionAsync();
              if (item.id !== threadId) {
                setEditor((current) =>
                  current
                    ? { ...current, draft: { ...current.draft, threadId: item.id } }
                    : current,
                );
              }
              navigation.goBack();
            }}
          />
        )}
      />
    </SettingsScreen>
  );
}
