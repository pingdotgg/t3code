import {
  buildMenuItems,
  type GitActionMenuItem,
  getGitActionDisabledReason,
} from "@t3tools/client-runtime/state/vcs";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "react-nitro-navigation";
import { Text, View } from "react-nitro-renderer";

import type { DetailRoutes } from "../../../routes.ts";
import { GroupedRow, GroupedSection } from "../../../ui/Grouped.tsx";
import { NavigationBar } from "../../../ui/NavigationBar.tsx";
import { ScrollPage } from "../../../ui/ScrollPage.tsx";
import { useTheme } from "../../../ui/theme.ts";
import { copyText } from "../../../ui/uikit.ts";
import {
  openExistingPullRequest,
  pullThreadBranch,
  refreshThreadGitStatus,
  runThreadGitActionWithPrompt,
  termKind,
  useThreadGit,
} from "./threadGit.ts";
import { statusSummary } from "./useThreadGitMenu.ts";

const ITEM_ICONS: Record<GitActionMenuItem["icon"], string> = {
  commit: "checkmark.circle",
  push: "arrow.up.circle",
  pr: "arrow.up.right.circle",
};

const TERM_SHORT = { pr: "PR", mr: "MR", cr: "change request" } as const;
const NO_WRITE = "This connection cannot change source control.";

/** apps/mobile's GitOverviewSheet: commit, push and PR, pull, review, branches, the worktree. */
export function GitOverviewScreen() {
  const theme = useTheme();
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const params = useRoute().params as DetailRoutes["GitOverview"];
  const [threadRef] = useState(() => ({
    environmentId: params.environmentId,
    threadId: params.threadId,
  }));
  const git = useThreadGit(threadRef);
  const { status, target } = git;
  const busy = git.operationLabel !== null;
  const isRepo = status?.isRepo ?? true;
  const [refreshing, setRefreshing] = useState(false);

  const items = (isRepo ? buildMenuItems(status, busy, status?.hasPrimaryRemote ?? false) : []).map(
    (item) => {
      const blocked = !git.canWrite && item.kind !== "open_pr";
      return {
        item: { ...item, disabled: item.disabled || blocked },
        reason: blocked
          ? NO_WRITE
          : getGitActionDisabledReason({
              item,
              gitStatus: status,
              isBusy: busy,
              hasOriginRemote: status?.hasPrimaryRemote ?? false,
            }),
      };
    },
  );

  const detail = (item: GitActionMenuItem): string | undefined => {
    if (status === null) return undefined;
    if (item.dialogAction === "commit" && status.hasWorkingTreeChanges) {
      const count = status.workingTree.files.length;
      return `${count} ${count === 1 ? "file" : "files"} changed`;
    }
    if (item.dialogAction === "push" && status.aheadCount > 0) {
      return `${status.aheadCount} ${status.aheadCount === 1 ? "commit" : "commits"} ahead`;
    }
    if (item.kind === "open_pr" && status.pr?.number != null) {
      return `${TERM_SHORT[termKind(status)]} #${status.pr.number} ${status.pr.state ?? "open"}`;
    }
    return undefined;
  };

  const press = (item: GitActionMenuItem) => {
    if (item.disabled || target === null) return;
    if (item.kind === "open_pr") {
      openExistingPullRequest(navigation, target, status);
      return;
    }
    if (!git.canWrite) return;
    if (item.dialogAction === "commit") {
      navigation.push("GitCommit", threadRef);
      return;
    }
    const action = item.dialogAction === "push" ? "push" : "create_pr";
    void runThreadGitActionWithPrompt(
      navigation,
      { target, status, canWrite: git.canWrite, canChangeBranch: git.canChangeBranch },
      { action },
    );
  };

  const refresh = async () => {
    if (target === null || refreshing) return;
    setRefreshing(true);
    await refreshThreadGitStatus(target);
    setRefreshing(false);
  };

  const behind = status?.behindCount ?? 0;
  const worktreePath = target?.worktreePath ?? null;
  return (
    <View layout={{ flex: 1 }} style={{ background: theme.screen }}>
      <NavigationBar
        title={{
          text: status?.refName ?? git.shell?.branch ?? "Detached HEAD",
          subtitle: git.operationLabel ?? statusSummary(status),
        }}
        actions={{
          items: [
            { id: "refresh", title: "Refresh repository status", systemImage: "arrow.clockwise" },
          ],
          onSelect: () => void refresh(),
        }}
      />
      <ScrollPage
        gap={24}
        paddingTop={16}
        paddingBottom={24}
        paddingHorizontal={16}
        refreshControl={{ refreshing, onRefresh: () => void refresh() }}
      >
        {items.length > 0 || behind > 0 ? (
          <GroupedSection key="actions">
            {[
              ...items.map(({ item, reason }) => (
                <GroupedRow
                  key={`${item.id}-${item.label}`}
                  icon={ITEM_ICONS[item.icon]}
                  title={item.label}
                  {...((reason ?? detail(item)) === undefined
                    ? {}
                    : { subtitle: reason ?? detail(item) })}
                  disabled={item.disabled}
                  onPress={() => press(item)}
                />
              )),
              ...(behind > 0
                ? [
                    <GroupedRow
                      key="pull"
                      icon="arrow.down.circle"
                      title="Pull latest"
                      subtitle={
                        git.canWrite
                          ? `${behind} ${behind === 1 ? "commit" : "commits"} behind upstream`
                          : NO_WRITE
                      }
                      disabled={!git.canWrite || busy || !isRepo}
                      onPress={() => {
                        if (target !== null) void pullThreadBranch(target);
                      }}
                    />,
                  ]
                : []),
            ]}
          </GroupedSection>
        ) : null}
        <GroupedSection key="navigate">
          <GroupedRow
            icon="text.bubble"
            title="Review changes"
            subtitle="Inspect changes, uncommitted edits, and turn diffs"
            disabled={busy || !isRepo}
            chevron
            onPress={() => navigation.push("ThreadReview", threadRef)}
          />
          <GroupedRow
            icon="point.topleft.down.curvedto.point.bottomright.up"
            title="Branches & worktrees"
            subtitle={
              git.canChangeBranch
                ? "Switch branch, create branch, or move to a worktree"
                : "View branches and worktrees"
            }
            disabled={busy || !isRepo}
            chevron
            onPress={() => navigation.push("GitBranches", threadRef)}
          />
        </GroupedSection>
        {worktreePath === null ? null : (
          <GroupedSection key="worktree" title="Worktree">
            <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}>
              <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                {worktreePath}
              </Text>
            </View>
            <GroupedRow
              icon="doc.on.doc"
              title="Copy path"
              onPress={() => copyText(worktreePath)}
            />
          </GroupedSection>
        )}
      </ScrollPage>
    </View>
  );
}
