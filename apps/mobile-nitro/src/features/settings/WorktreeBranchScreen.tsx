import { scopedSettingsAreMixed } from "@t3tools/client-runtime/scoped-settings";
import { msg } from "gt-i18n";
import { type StackNavigationProp, useNavigation } from "nitro-ui-navigation";
import { View } from "nitro-ui-renderer";

import { useMessages } from "../../i18n/messages.ts";
import type { SettingsRoutes } from "../../routes.ts";
import { GroupedRow, GroupedSection } from "../../ui/Grouped.tsx";
import { NavigationBar } from "../../ui/NavigationBar.tsx";
import { BranchPickerScreen } from "../newChat/NewChatBranchScreen.tsx";
import { ChoiceRow, Note, SettingsPage } from "./controls.tsx";
import { useScopedSettingsTargets } from "./useScopedSettingsTargets.ts";

/** Picks the branch that the selected project's new worktrees start from. */
export function WorktreeBranchScreen() {
  const navigation = useNavigation<StackNavigationProp<SettingsRoutes>>();
  const m = useMessages();
  const {
    availability,
    scopeConfigPending,
    selectableProjectGroups,
    selectedProject,
    selectProject,
    write,
  } = useScopedSettingsTargets();
  const { targets, disabled, note } = availability(["defaultWorktreeBaseBranch"]);
  const reference = targets[0];
  const project = selectedProject?.members.find(
    ({ project }) =>
      project.environmentId === reference?.environmentId && project.id === reference.projectId,
  )?.project;

  if (reference === undefined || selectedProject === undefined || project === undefined) {
    return (
      <View layout={{ flex: 1 }}>
        <NavigationBar itemStyle="standard" title={{ text: m(msg("Choose project")) }} />
        <SettingsPage lazy>
          {selectableProjectGroups.length === 0 ? (
            <Note>
              {scopeConfigPending
                ? m(msg("Loading…"))
                : m(msg("Select a project with a checkout on a connected environment."))}
            </Note>
          ) : (
            <GroupedSection>
              {selectableProjectGroups.map((candidate) => (
                <GroupedRow
                  key={candidate.key}
                  icon="folder"
                  title={candidate.label}
                  chevron
                  onPress={() => selectProject(candidate.key)}
                />
              ))}
            </GroupedSection>
          )}
        </SettingsPage>
      </View>
    );
  }

  const branch = scopedSettingsAreMixed(targets, ["defaultWorktreeBaseBranch"])
    ? undefined
    : reference.settings.defaultWorktreeBaseBranch;
  const choose = (name: string | null) => {
    if (disabled) return;
    void write({ defaultWorktreeBaseBranch: name }).then((saved) => {
      if (saved && navigation.isFocused()) navigation.goBack();
    });
  };
  return (
    <BranchPickerScreen
      key={`${project.environmentId}:${project.id}`}
      title={selectedProject.label}
      project={project}
      selected={branch ?? null}
      disabled={disabled}
      onSelect={(picked) => choose(picked.name)}
    >
      <View key="automatic" layout={{ paddingLeft: 16, paddingRight: 16, paddingBottom: 12 }}>
        <GroupedSection>
          <ChoiceRow
            title={m(msg("Automatic"))}
            description={
              note ??
              m(
                msg(
                  "Use the repository’s default branch, or the current branch if no default is available.",
                ),
              )
            }
            selected={branch === null}
            disabled={disabled}
            onPress={() => choose(null)}
          />
        </GroupedSection>
      </View>
    </BranchPickerScreen>
  );
}
