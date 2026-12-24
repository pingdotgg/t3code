import { useAtomValue } from "@effect/atom-react";
import { useNavigation } from "@react-navigation/native";
import { resolveCheckoutBranch } from "@t3tools/client-runtime/checkout-branch";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import type { VcsStatusResult } from "@t3tools/contracts/git";
import { useGT, useMessages } from "gt-react-native";
import { use } from "react";
import { View } from "react-native";

import { ComposerInlineControl } from "../../components/ComposerToolbar";
import { AppText as Text } from "../../components/ui/AppText";
import { persistComposerContextAtom } from "../../state/preferences";
import { InspectorSheetContext } from "../layout/workspace-inspector-sheet";
import { resolveNewTaskWorkspaceLabel } from "./new-task-context-presentation";

/** The new-task branch control, kept above a started thread's composer by an Appearance setting. */
export function ThreadBranchControl(props: {
  readonly thread: EnvironmentThreadShell;
  readonly gitStatus: VcsStatusResult | null;
}) {
  const gt = useGT();
  const m = useMessages();
  const navigation = useNavigation();
  const closeInspectorSheet = use(InspectorSheetContext);
  const enabled = useAtomValue(persistComposerContextAtom);
  if (!enabled || props.gitStatus?.isRepo !== true) return null;
  const branch = resolveCheckoutBranch(props.gitStatus, props.thread.branch) ?? gt`Detached HEAD`;
  const workspace = resolveNewTaskWorkspaceLabel(
    { workspaceMode: "local", worktreePath: props.thread.worktreePath },
    m,
  );
  const openBranches = () =>
    navigation.navigate("GitBranches", {
      environmentId: String(props.thread.environmentId),
      threadId: String(props.thread.id),
    });
  return (
    <View className="flex-row items-center px-2 pb-1">
      <ComposerInlineControl
        accessibilityLabel={`${gt`Branch: ${{ branch }}`}, ${workspace}`}
        accessibilityHint={gt`Switch branch, create branch, or move to a worktree`}
        chevronDirection="right"
        icon="arrow.triangle.branch"
        label={branch}
        labelEllipsizeMode="middle"
        maxWidth="100%"
        suffix={
          <Text className="text-xs text-foreground-muted" numberOfLines={1}>
            {workspace}
          </Text>
        }
        onPress={() => (closeInspectorSheet ? closeInspectorSheet(openBranches) : openBranches())}
      />
    </View>
  );
}
