import { useRef, useState } from "react";
import { useGT } from "gt-react-native";
import type { GitStackedAction } from "@t3tools/contracts/git";
import { useNavigation, type StaticScreenProps } from "@react-navigation/native";
import { Platform, ScrollView, useWindowDimensions, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";

import { ListChoiceRow } from "../../../components/ui/ListChoiceRow";
import { ListSection } from "../../../components/ui/ListSection";
import { ScreenContent } from "../../../components/ui/ScreenContent";
import { SheetHeader } from "../../../components/ui/SheetHeader";
import { useEnvironmentQuery } from "../../../state/query";
import {
  gitRepositoryTargetFromRoute,
  type GitRepositoryRouteParams,
} from "../../../state/thread-git-target";
import { useSelectedThreadGitActions } from "../../../state/use-selected-thread-git-actions";
import { useSelectedThreadWorktree } from "../../../state/use-selected-thread-worktree";
import { useThreadSelection } from "../../../state/use-thread-selection";
import { vcsEnvironment } from "../../../state/vcs";
import { useReturnToThread } from "../thread-inspector-navigation";

type GitRemoteSheetProps = StaticScreenProps<
  {
    readonly environmentId: string;
    readonly threadId: string;
    readonly expectedBranch?: string | undefined;
    /** Set when a git action is waiting on the choice; it runs once a remote is picked. */
    readonly action?: GitStackedAction;
    readonly commitMessage?: string;
    readonly featureBranch?: string;
    readonly filePaths?: string;
  } & GitRepositoryRouteParams
>;

export function GitRemoteSheet(props: GitRemoteSheetProps) {
  const { environmentId, threadId, action, expectedBranch, commitMessage } = props.route.params;
  const { featureBranch, filePaths } = props.route.params;
  const repository = gitRepositoryTargetFromRoute(props.route.params);
  const gt = useGT();
  const navigation = useNavigation();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const { selectedThread } = useThreadSelection();
  const threadWorktree = useSelectedThreadWorktree();
  const selectedThreadCwd = repository?.cwd ?? threadWorktree.selectedThreadCwd;
  const gitActions = useSelectedThreadGitActions(repository);
  const returnToThread = useReturnToThread();
  const gitStatus = useEnvironmentQuery(
    selectedThread !== null && selectedThreadCwd !== null
      ? vcsEnvironment.status({
          environmentId: selectedThread.environmentId,
          input: { cwd: selectedThreadCwd },
        })
      : null,
  );
  const selecting = useRef(false);
  const [isSelecting, setIsSelecting] = useState(false);
  const remotes = gitStatus.data?.remotes ?? [];
  const pushRemote = gitStatus.data?.pushRemote;

  const runSelection = async (remoteName: string) => {
    if (action) {
      returnToThread({ environmentId, threadId });
      await gitActions.onRunSelectedThreadGitAction({
        action,
        pushRemote: remoteName,
        ...(expectedBranch ? { expectedBranch } : {}),
        ...(commitMessage ? { commitMessage } : {}),
        ...(featureBranch === "true" ? { featureBranch: true } : {}),
        ...(filePaths ? { filePaths: JSON.parse(filePaths) as string[] } : {}),
      });
      return;
    }
    const result = await gitActions.onSetSelectedThreadPushRemote(remoteName);
    if (result !== null && navigation.isFocused()) navigation.goBack();
  };
  const selectRemote = async (remoteName: string) => {
    if (selecting.current) return;
    selecting.current = true;
    setIsSelecting(true);
    await runSelection(remoteName).finally(() => {
      selecting.current = false;
      setIsSelecting(false);
    });
  };

  return (
    <View
      collapsable={false}
      className="bg-sheet ios:flex-1 android:flex-col-reverse"
      style={Platform.OS === "android" ? { maxHeight: windowHeight * 0.92 } : undefined}
    >
      <ScreenContent fitToContents>
        <ScrollView
          nestedScrollEnabled
          className="android:shrink android:grow-0 ios:flex-1"
          contentInsetAdjustmentBehavior="automatic"
          showsVerticalScrollIndicator={false}
          contentInset={{ bottom: Math.max(insets.bottom, 18) + 18 }}
          contentContainerClassName="android:gap-2 android:p-2 ios:gap-4 ios:px-5 ios:pt-2"
        >
          <ListSection
            {...(action
              ? {
                  footer: gt(
                    "This repository has several remotes and the branch has none chosen yet. It will track the one you pick.",
                  ),
                }
              : {})}
          >
            {remotes.map((remoteName) => (
              <ListChoiceRow
                key={remoteName}
                label={remoteName}
                selected={remoteName === pushRemote}
                disabled={isSelecting || !gitActions.canWriteSourceControl}
                onPress={() => void selectRemote(remoteName)}
              />
            ))}
          </ListSection>
        </ScrollView>
      </ScreenContent>
      <SheetHeader
        title={action ? gt("Push to which remote?") : gt("Push remote")}
        onClose={() => navigation.goBack()}
      />
    </View>
  );
}
