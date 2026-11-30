import { useAtomValue } from "@effect/atom-react";
import { msg, T, useGT, useMessages } from "gt-react-native";
import { NativeScrollView } from "../../native/NativeScrollViewMarker";
import { LegendList } from "@legendapp/list/react-native";
import { useNavigation } from "@react-navigation/native";
import { scheduledTaskWorktreeBaseRef } from "@t3tools/client-runtime/scheduled-task-worktree";
import {
  isListedThreadLineage,
  scheduledTaskFallbackModelIssue,
  trimAsciiWhitespace,
} from "@t3tools/contracts";
import * as Haptics from "expo-haptics";
import { useMemo, useState } from "react";
import { Platform } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { AppText as Text } from "../../components/ui/AppText";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { useSearchToolbarInset } from "../../components/ui/useBarInset";
import { buildModelOptions, groupByProvider } from "../../lib/modelOptions";
import { resolveProviderOptionDescriptors } from "../../lib/providerOptions";
import {
  useEnvironmentServerConfig,
  useProjects,
  useVisibleThreadShells,
} from "../../state/entities";
import { useDebouncedValue, usePaginatedBranches, useThreadSearch } from "../../state/queries";
import { BranchPickerScreen } from "../threads/NewTaskContextPickerScreens";
import { ThreadSettingsPickerScreen } from "../threads/ThreadSettingsSheet";
import { SettingsScreen } from "./components/SettingsScreen";
import {
  NEW_THREAD_DESTINATION_LABEL,
  useScheduledTaskDestinationLabel,
  useScheduledTaskEditor,
  useScheduledTaskThread,
} from "./scheduled-task-editor";
import {
  scheduledTaskModelPickerTargetAtom,
  setScheduledTaskModelPickerTarget,
} from "./scheduled-task-editor-state";
import {
  moveDraftToThread,
  pruneFallbackMatchingPrimary,
  unbindDraftFromThread,
} from "./scheduledTaskDraft";

function MissingTaskDraft() {
  const gt = useGT();
  return (
    <SettingsScreen title={gt("Scheduled task")}>
      <Text className="p-5 text-base text-foreground-muted">
        <T>Open a scheduled task form first.</T>
      </Text>
    </SettingsScreen>
  );
}

export function ScheduledTaskModelPickerRouteScreen() {
  const navigation = useNavigation();
  const { editor, setEditor } = useScheduledTaskEditor();
  const pickerTarget = useAtomValue(scheduledTaskModelPickerTargetAtom);
  const config = useEnvironmentServerConfig(editor?.environmentId ?? null);
  const boundThread = useScheduledTaskThread(
    editor?.environmentId ?? null,
    editor?.draft.threadId ?? null,
  );
  const primaryModel =
    editor?.draft.threadId !== null
      ? (boundThread?.modelSelection ?? null)
      : (editor?.draft.modelSelection ?? null);
  const fallbacks = editor?.draft.fallbackModelSelections ?? [];
  const selectedModel =
    pickerTarget.kind === "primary"
      ? (editor?.draft.modelSelection ?? null)
      : pickerTarget.kind === "fallback"
        ? (fallbacks[pickerTarget.index] ?? null)
        : null;
  const projectId = editor?.draft.projectId ?? null;
  const allModels = useMemo(
    () => buildModelOptions(config, selectedModel, undefined, projectId),
    [config, selectedModel, projectId],
  );
  const models = useMemo(() => {
    if (pickerTarget.kind === "primary") return allModels;
    return allModels.filter((option) => {
      const nextFallbacks =
        pickerTarget.kind === "add_fallback"
          ? [...fallbacks, option.selection]
          : fallbacks.map((entry, at) => (at === pickerTarget.index ? option.selection : entry));
      return scheduledTaskFallbackModelIssue(nextFallbacks, primaryModel) === null;
    });
  }, [allModels, fallbacks, pickerTarget, primaryModel]);
  const providerGroups = useMemo(() => groupByProvider(models), [models]);
  const selectedOption = models.find(
    (option) =>
      option.selection.instanceId === selectedModel?.instanceId &&
      option.selection.model === selectedModel.model,
  );
  const optionDescriptors = useMemo(
    () =>
      resolveProviderOptionDescriptors({
        capabilities: selectedOption?.capabilities,
        selections: selectedModel?.options,
      }),
    [selectedOption?.capabilities, selectedModel?.options],
  );

  if (!editor) return <MissingTaskDraft />;

  return (
    <ThreadSettingsPickerScreen
      environmentId={editor.environmentId}
      projectId={projectId}
      cwd={null}
      providerGroups={providerGroups}
      selectedModel={selectedModel}
      // The prompt is shared by the whole chain; only the primary may let it control effort.
      prompt={pickerTarget.kind === "primary" ? editor.draft.prompt : ""}
      onPromptChange={(prompt) => {
        if (pickerTarget.kind !== "primary") return;
        setEditor((current) =>
          current ? { ...current, draft: { ...current.draft, prompt } } : current,
        );
      }}
      onSelectModel={(option) => {
        if (pickerTarget.kind === "primary") {
          setEditor((current) =>
            current
              ? {
                  ...current,
                  draft: {
                    ...current.draft,
                    modelSelection: option.selection,
                    modelSelectionIsExplicit: true,
                    fallbackModelSelections: pruneFallbackMatchingPrimary(
                      current.draft.fallbackModelSelections,
                      option.selection,
                    ),
                  },
                }
              : current,
          );
          return;
        }
        if (pickerTarget.kind === "add_fallback") {
          const nextIndex = editor.draft.fallbackModelSelections.length;
          setEditor((current) =>
            current
              ? {
                  ...current,
                  draft: {
                    ...current.draft,
                    fallbackModelSelections: [
                      ...current.draft.fallbackModelSelections,
                      option.selection,
                    ],
                  },
                }
              : current,
          );
          setScheduledTaskModelPickerTarget({ kind: "fallback", index: nextIndex });
          return;
        }
        setEditor((current) =>
          current
            ? {
                ...current,
                draft: {
                  ...current.draft,
                  fallbackModelSelections: current.draft.fallbackModelSelections.map((entry, at) =>
                    at === pickerTarget.index ? option.selection : entry,
                  ),
                },
              }
            : current,
        );
      }}
      optionDescriptors={optionDescriptors}
      onUpdateOptionSelections={(options) => {
        if (pickerTarget.kind === "primary") {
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
          );
          return;
        }
        if (pickerTarget.kind === "fallback") {
          setEditor((current) => {
            if (!current) return current;
            const target = current.draft.fallbackModelSelections[pickerTarget.index];
            if (!target) return current;
            return {
              ...current,
              draft: {
                ...current.draft,
                fallbackModelSelections: current.draft.fallbackModelSelections.map((entry, at) =>
                  at === pickerTarget.index ? { ...target, options } : entry,
                ),
              },
            };
          });
        }
      }}
      runtimeMode={editor.draft.runtimeMode}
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
    query: debouncedQuery,
  });
  const visibleBranches = branches.refs.filter(
    (branch) => !branch.isRemote && branch.name.toLowerCase().includes(query.trim().toLowerCase()),
  );

  if (!editor) return <MissingTaskDraft />;

  return (
    <BranchPickerScreen
      title={gt("Base branch")}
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
      error={project ? branches.error : gt("This project is no longer available.")}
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
  const shells = useVisibleThreadShells();
  const [query, setQuery] = useState("");
  const search = {
    value: query,
    onChangeText: setQuery,
    placeholder: m(THREAD_SEARCH_PLACEHOLDER),
    accessibilityLabel: gt("Search threads"),
    clearAccessibilityLabel: gt("Clear thread search"),
    mode: "inline" as const,
    compactToolbar: true,
  };
  const searchToolbarInset = useSearchToolbarInset(search);
  // Mounts older settled threads matching the query, which shells may leave out.
  useThreadSearch(
    environmentId !== null && projectId !== null ? [environmentId] : [],
    query,
    projectId === null ? { titlesOnly: true } : { titlesOnly: true, projectIds: [projectId] },
  );

  if (!editor) return <MissingTaskDraft />;

  const needle = query.trim().toLocaleLowerCase();
  const rows = [
    ...(needle
      ? []
      : [{ key: "new-thread", title: m(NEW_THREAD_DESTINATION_LABEL), thread: null }]),
    ...(threadId !== null && currentLabel.toLocaleLowerCase().includes(needle)
      ? [{ key: threadId, title: currentLabel, thread: null }]
      : []),
    ...shells
      .filter(
        (thread) =>
          thread.environmentId === environmentId &&
          thread.projectId === projectId &&
          thread.id !== threadId &&
          thread.archivedAt === null &&
          isListedThreadLineage(thread.lineage) &&
          thread.title.toLocaleLowerCase().includes(needle),
      )
      .sort((left, right) => right.updatedAt.localeCompare(left.updatedAt))
      .map((thread) => ({
        key: thread.id,
        title: thread.title.trim() || gt("Untitled thread"),
        thread,
      })),
  ];
  const selectedKey = threadId ?? (editor.draft.threadMode === "new_thread" ? "new-thread" : null);

  return (
    <SettingsScreen title={gt("Destination")} search={search}>
      <LegendList
        renderScrollComponent={NativeScrollView}
        data={rows}
        keyExtractor={(row) => row.key}
        extraData={selectedKey}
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
            selected={item.key === selectedKey}
            isFirst={index === 0}
            isLast={index === rows.length - 1}
            onPress={() => {
              void Haptics.selectionAsync();
              if (item.key !== selectedKey) {
                setEditor((current) =>
                  current
                    ? {
                        ...current,
                        draft: item.thread
                          ? moveDraftToThread(current.draft, item.thread)
                          : { ...unbindDraftFromThread(current.draft), threadMode: "new_thread" },
                      }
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
