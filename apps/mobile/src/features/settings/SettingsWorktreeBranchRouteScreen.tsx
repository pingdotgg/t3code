import { useNavigation } from "@react-navigation/native";
import { AuthSettingsWriteScope } from "@t3tools/contracts/auth";
import { sanitizeNewRefName } from "@t3tools/shared/git";
import { useGT, useMessages } from "gt-react-native";
import { useState } from "react";
import { View } from "react-native";

import { ScreenScrollView } from "../../components/ui/ScreenScrollView";
import { SelectionRow } from "../../components/ui/SelectionRow";
import { useDebouncedValue, usePaginatedBranches } from "../../state/queries";
import { useEnvironmentsWithScope } from "../../state/session";
import { BranchPickerScreen } from "../threads/NewTaskContextPickerScreens";
import { filterNewTaskBranches } from "../threads/new-task-context-presentation";
import { SettingsRow } from "./components/SettingsRow";
import { SettingsScreen } from "./components/SettingsScreen";
import { SettingsSection } from "./components/SettingsSection";
import { useSettingsEnvironmentFilter } from "./settings-environment-filter";
import {
  managedSettingReason,
  planMobileScopedSettingsPatch,
  resolveMobileSettingsTargets,
  uniformMobileSetting,
} from "./settings-scoped-server";
import { useSettingsWriter } from "./useSettingsWriter";

export function SettingsWorktreeBranchRouteScreen() {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const { selectedTargets, selectableProjectGroups, selectedProjectKey, selectProject } =
    useSettingsEnvironmentFilter();
  const group = selectableProjectGroups.find((candidate) => candidate.key === selectedProjectKey);
  const members = group?.members.map((member) => member.project) ?? [];
  const targets = resolveMobileSettingsTargets(selectedTargets, members);
  const first = targets[0];
  const project = members.find(
    (candidate) =>
      candidate.environmentId === first?.environment.environmentId &&
      candidate.id === first.projectId,
  );
  const writable = useEnvironmentsWithScope(selectedTargets, AuthSettingsWriteScope);
  const write = useSettingsWriter();
  const [saving, setSaving] = useState(false);
  const [query, setQuery] = useState("");
  const debounced = useDebouncedValue(query, 150);
  const branches = usePaginatedBranches({
    environmentId: project?.environmentId ?? null,
    cwd: project?.workspaceRoot || null,
    query: sanitizeNewRefName(debounced),
  });

  if (!project || !group) {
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

  const managed = managedSettingReason(targets, ["defaultWorktreeBaseBranch"], m);
  const disabled =
    saving ||
    managed !== undefined ||
    targets.some((target) => !writable.has(target.environment.environmentId));
  const choose = (branch: string | null) => {
    if (disabled) return;
    setSaving(true);
    const writes = planMobileScopedSettingsPatch(targets, true, {
      defaultWorktreeBaseBranch: branch,
    });
    void write(targets, writes).then((saved) => {
      setSaving(false);
      if (saved && navigation.isFocused()) navigation.goBack();
    });
  };
  return (
    <BranchPickerScreen
      title={group.label}
      project={project}
      branches={filterNewTaskBranches(branches.refs, query)}
      selectedBranchName={uniformMobileSetting(targets, "defaultWorktreeBaseBranch")}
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
              managed ??
              gt`Use the repository’s default branch, or the current branch if no default is available.`
            }
            selected={targets.every((target) => target.settings.defaultWorktreeBaseBranch === null)}
            disabled={disabled}
            onPress={() => choose(null)}
          />
        </View>
      }
    />
  );
}
