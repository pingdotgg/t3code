import { useNavigation } from "@react-navigation/native";
import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import { sanitizeNewRefName } from "@t3tools/shared/git";
import { useGT } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { useDebouncedValue, usePaginatedBranches } from "../../state/queries";
import { BranchPickerScreen } from "../threads/NewTaskContextPickerScreens";
import { filterNewTaskBranches } from "../threads/new-task-context-presentation";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useScopedSettingsTargets } from "./useScopedSettingsTargets";

export function SettingsWorktreeBranchRouteScreen() {
  const gt = useGT();
  const navigation = useNavigation();
  const { availability, selectableProjectGroups, selectedProject, selectProject, write } =
    useScopedSettingsTargets();
  const { targets, disabled, note } = availability(["defaultWorktreeBaseBranch"]);
  const reference = targets[0];
  const project = selectedProject?.members.find(
    ({ project }) =>
      project.environmentId === reference?.environmentId && project.id === reference.projectId,
  )?.project;
  const [query, setQuery] = useState("");
  const debounced = useDebouncedValue(query, 150);
  const branches = usePaginatedBranches({
    environmentId: project?.environmentId ?? null,
    cwd: project?.workspaceRoot || null,
    query: sanitizeNewRefName(debounced),
  });

  if (!reference || !project || !selectedProject) {
    return (
      <SettingsScreen title={gt`Choose project`}>
        <ScreenScrollView
          contentInsetAdjustmentBehavior="automatic"
          contentContainerClassName="p-5"
        >
          <SettingsSection
            footer={
              selectableProjectGroups.length === 0
                ? gt`Select a project with a checkout on a connected environment.`
                : undefined
            }
          >
            {selectableProjectGroups.map((candidate) => (
              <SettingsRow
                key={candidate.key}
                icon="folder"
                label={candidate.label}
                onPress={() => selectProject(candidate.key)}
              />
            ))}
          </SettingsSection>
        </ScreenScrollView>
      </SettingsScreen>
    );
  }

  const selected = scopedSettingsAreMixed(targets, ["defaultWorktreeBaseBranch"])
    ? undefined
    : reference.settings.defaultWorktreeBaseBranch;
  const choose = (branch: string | null) => {
    if (disabled) return;
    void write({ defaultWorktreeBaseBranch: branch }).then((saved) => {
      if (saved && navigation.isFocused()) navigation.goBack();
    });
  };
  return (
    <BranchPickerScreen
      title={selectedProject.label}
      project={project}
      branches={filterNewTaskBranches(branches.refs, query)}
      selectedBranchName={selected ?? null}
      query={query}
      onQueryChange={setQuery}
      loading={query !== debounced || (branches.isPending && branches.data === null)}
      error={branches.error}
      refreshing={branches.isFetchingNextPage}
      hasMore={branches.data?.nextCursor != null}
      onRefresh={branches.refresh}
      onLoadMore={branches.loadNext}
      selectionDisabled={disabled}
      onSelect={(branch) => choose(branch.name)}
      header={
        <View className="mb-3">
          <SelectionRow
            isFirst
            isLast
            title={gt`Automatic`}
            subtitle={
              note ??
              gt`Use the repository’s default branch, or the current branch if no default is available.`
            }
            selected={selected === null}
            disabled={disabled}
            onPress={() => choose(null)}
          />
        </View>
      }
    />
  );
}
