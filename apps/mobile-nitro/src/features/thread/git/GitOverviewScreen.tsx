import { useAtomValue } from "@effect/atom-react";
import { resolveCheckoutBranch } from "@t3tools/client-runtime/checkout-branch";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts/baseSchemas";
import {
  buildMenuItems,
  type GitActionMenuItem,
  getGitActionDisabledReason,
} from "@t3tools/client-runtime/state/vcs";
import { msg, plural, part, select } from "gt-i18n";
import { useState } from "react";
import { type StackNavigationProp, useNavigation, useRoute } from "nitro-ui-navigation";
import { Text, View } from "nitro-ui-renderer";

import { useMessages } from "../../../i18n/messages.ts";
import { useInspectorPane } from "../../../navigation/splitView.ts";
import type { DetailRoutes } from "../../../routes.ts";
import { environmentServerConfigsAtom } from "../../../state/threadList.ts";
import { projectAtomOrNone } from "../../../state/threads.ts";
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

export interface GitOverviewInspectorProps {
  readonly environmentId: EnvironmentId;
  readonly threadId: ThreadId;
  readonly onReviewChanges?: () => void;
  readonly onOpenGitGraph?: () => void;
}

/** apps/mobile's GitOverviewSheet: commit, push and PR, pull, review, branches, the worktree. */
export function GitOverviewScreen(props?: { readonly inspector?: GitOverviewInspectorProps }) {
  const theme = useTheme();
  const m = useMessages();
  const noWrite = m(msg("This connection cannot change source control."));
  const navigation = useNavigation<StackNavigationProp<DetailRoutes>>();
  const routeParams = useRoute().params as DetailRoutes["GitOverview"];
  const inspectorPane = useInspectorPane();
  const inspector = props?.inspector;
  const openFromInspector = (present: () => void) => {
    if (inspectorPane?.presentedInSheet) inspectorPane.closeAndRun(present);
    else present();
  };
  const environmentId = inspector?.environmentId ?? routeParams.environmentId;
  const threadId = inspector?.threadId ?? routeParams.threadId;
  const [threadRef] = useState(() => ({
    environmentId,
    threadId,
  }));
  const git = useThreadGit(threadRef);
  const { status, target } = git;
  const project = useAtomValue(projectAtomOrNone(environmentId, git.shell?.projectId));
  const tracksRepositories = (project?.trackedFolders?.length ?? 0) > 0;
  const busy = git.operationLabel !== null;
  const isRepo = status?.isRepo ?? true;
  const supportsCommitGraph = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(environmentId)?.environment.capabilities.commitGraph === true,
  );
  const [refreshing, setRefreshing] = useState(false);

  const items = (
    isRepo ? buildMenuItems(status, busy, status?.hasPrimaryRemote ?? false, m) : []
  ).map((item) => {
    const blocked = !git.canWrite && item.kind !== "open_pr";
    return {
      item: { ...item, disabled: item.disabled || blocked },
      reason: blocked
        ? noWrite
        : getGitActionDisabledReason(
            {
              item,
              gitStatus: status,
              isBusy: busy,
              hasOriginRemote: status?.hasPrimaryRemote ?? false,
            },
            m,
          ),
    };
  });

  const detail = (item: GitActionMenuItem): string | undefined => {
    if (status === null) return undefined;
    if (item.dialogAction === "commit" && status.hasWorkingTreeChanges) {
      const fileCount = status.workingTree.fileCount ?? status.workingTree.files.length;
      return m(
        msg`${plural({ count: fileCount }, { one: part`${{ count: fileCount }} file changed`, other: part`${{ count: fileCount }} files changed` })}`,
      );
    }
    if (item.dialogAction === "push" && status.aheadCount > 0) {
      return m(
        msg`${plural({ count: status.aheadCount }, { one: part`${{ count: status.aheadCount }} commit ahead`, other: part`${{ count: status.aheadCount }} commits ahead` })}`,
      );
    }
    if (item.kind === "open_pr" && status.pr?.number != null) {
      return m(
        msg`${select({ term: termKind(status) }, { mr: part`MR #${{ number: status.pr.number }} ${select({ state: status.pr.state ?? "open" }, { open: "open", closed: "closed", merged: "merged", other: part`${{ state: status.pr.state ?? "open" }}` })}`, cr: part`change request #${{ number: status.pr.number }} ${select({ state: status.pr.state ?? "open" }, { open: "open", closed: "closed", merged: "merged", other: part`${{ state: status.pr.state ?? "open" }}` })}`, other: part`PR #${{ number: status.pr.number }} ${select({ state: status.pr.state ?? "open" }, { open: "open", closed: "closed", merged: "merged", other: part`${{ state: status.pr.state ?? "open" }}` })}` })}`,
      );
    }
    return undefined;
  };

  const press = (item: GitActionMenuItem) => {
    if (item.disabled || target === null) return;
    if (item.kind === "open_pr") {
      openFromInspector(() => openExistingPullRequest(navigation, target, status));
      return;
    }
    if (!git.canWrite) return;
    if (item.dialogAction === "commit") {
      openFromInspector(() => navigation.push("GitCommit", threadRef));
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
          text: resolveCheckoutBranch(status, git.shell?.branch ?? null) ?? m(msg("Detached HEAD")),
          subtitle: git.operationLabel ?? statusSummary(status, m),
        }}
        actions={{
          items: [
            {
              id: "refresh",
              title: m(msg("Refresh repository status")),
              systemImage: "arrow.clockwise",
            },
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
                      title={m(msg("Pull latest"))}
                      subtitle={
                        git.canWrite
                          ? m(
                              msg`${plural({ count: behind }, { one: part`${{ count: behind }} commit behind upstream`, other: part`${{ count: behind }} commits behind upstream` })}`,
                            )
                          : noWrite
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
            title={m(msg("Review changes"))}
            subtitle={m(msg("Inspect changes, uncommitted edits, and turn diffs"))}
            disabled={busy || (!isRepo && !git.project?.trackedFolders?.length)}
            chevron
            onPress={() => {
              if (inspector?.onReviewChanges !== undefined) {
                openFromInspector(inspector.onReviewChanges);
              } else if (inspector !== undefined) {
                openFromInspector(() => navigation.push("ThreadReview", threadRef));
              } else {
                navigation.replace("ThreadReview", threadRef);
              }
            }}
          />
          <GroupedRow
            icon="point.topleft.down.curvedto.point.bottomright.up"
            title={m(msg("Git graph"))}
            subtitle={m(msg("Commit history and branches"))}
            disabled={busy || !(isRepo || tracksRepositories) || !supportsCommitGraph}
            chevron
            onPress={() => {
              if (inspector?.onOpenGitGraph !== undefined) {
                openFromInspector(inspector.onOpenGitGraph);
              } else {
                openFromInspector(() => navigation.push("GitGraph", threadRef));
              }
            }}
          />
          <GroupedRow
            icon="point.topleft.down.curvedto.point.bottomright.up"
            title={m(msg("Branches & worktrees"))}
            subtitle={
              git.canChangeBranch
                ? m(msg("Switch branch, create branch, or move to a worktree"))
                : m(msg("View branches and worktrees"))
            }
            disabled={busy || !isRepo}
            chevron
            onPress={() => openFromInspector(() => navigation.push("GitBranches", threadRef))}
          />
        </GroupedSection>
        {worktreePath === null ? null : (
          <GroupedSection key="worktree" title={m(msg("Worktree"))}>
            <View layout={{ paddingLeft: 18, paddingRight: 18, paddingTop: 14, paddingBottom: 14 }}>
              <Text fontSize={14} color={theme.secondary} numberOfLines={0}>
                {worktreePath}
              </Text>
            </View>
            <GroupedRow
              icon="doc.on.doc"
              title={m(msg("Copy path"))}
              onPress={() => copyText(worktreePath)}
            />
          </GroupedSection>
        )}
      </ScrollPage>
    </View>
  );
}
