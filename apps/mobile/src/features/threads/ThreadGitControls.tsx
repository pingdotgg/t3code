import { mSource, useGT, useMessages, select } from "gt-react-native";

import * as Dialog from "../../components/ui/Dialog";
import { useOpenPullRequest } from "../../native/useOpenPullRequest";
import type { AppBarMenu, AppBarMenuItem } from "../../components/ui/AppBar.types";
import {
  AuthSourceControlWriteScope,
  EnvironmentId,
  type GitRunStackedActionResult,
  type ProjectScript,
  ThreadId,
  type ThreadPullRequestLink,
  type VcsStatusResult,
} from "@t3tools/contracts";
import {
  buildMenuItems,
  secondaryGitMenuItems,
  type GitActionMenuItem,
  type GitActionRequestInput,
  requiresDefaultBranchConfirmation,
  resolveQuickAction,
} from "@t3tools/client-runtime/state/vcs";
import {
  linkedPullRequestMenuTitle,
  selectInlineLinkedPullRequests,
  threadPullRequestKeyOf,
} from "@t3tools/client-runtime/thread-pull-requests";
import { useNavigation } from "@react-navigation/native";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { changeRequestTermKind } from "../../lib/changeRequestTerm";

import type { MessageResolver } from "../../i18n/messages";
import { useThreadShell } from "../../state/entities";
import { useReconciledThreadPullRequests } from "../../state/pull-request-observations";
import { useEnvironmentScope } from "../../state/session";
import { useRemoteEnvironmentRuntime } from "../../state/use-remote-environment-registry";
import { PullRequestGlyph } from "../pull-requests/pullRequestGlyphs";
import { buildThreadTerminalMenu, type TerminalMenuSession } from "../terminal/terminalMenu";
import {
  compactMenuBranchLabel,
  compactMenuStatus,
  linkedPullRequestMenuIcon,
  linkedPullRequestMenuSubtitle,
} from "./ThreadGitControls.logic";
import { Pressable, View } from "react-native";
import { SymbolView } from "../../components/ui/AppSymbol";
import { AppText as Text } from "../../components/ui/AppText";
import { Menu } from "../../components/ui/Menu";
import { cn } from "../../lib/cn";
import { basename, getTerminalStatusLabel, projectScriptMenuIcon } from "../terminal/terminalMenu";
import { projectScriptMenuLabel } from "@t3tools/shared/projectScriptsCopy";

const NO_LINKED_PULL_REQUESTS: ReadonlyArray<ThreadPullRequestLink> = [];

const MENU_ACTION_ICONS = {
  commit: "checkmark.circle",
  push: "arrow.up.circle",
  pr: "arrow.up.right.circle",
} as const;

type QuickActionIcon =
  | "arrow.down.circle"
  | "arrow.up.right.circle"
  | "checkmark.circle"
  | "arrow.up.circle";

export type ThreadGitMenuProps = {
  readonly environmentId: EnvironmentId | string;
  readonly threadId: ThreadId | string;
  readonly currentBranch: string | null;
  readonly hasThread?: boolean;
  /** The project tracks repositories besides its folder, which then need not be one itself. */
  readonly tracksRepositories?: boolean;
  readonly gitStatus: VcsStatusResult | null;
  readonly gitOperationLabel: string | null;
  readonly onOpenFilesInspector?: () => void;
  readonly onOpenGitInspector?: () => void;
  readonly onMergeBack?: () => void;
  readonly onPull: () => Promise<void>;
  readonly onRunAction: (input: GitActionRequestInput) => Promise<GitRunStackedActionResult | null>;
};

export type ThreadGitControlsProps = ThreadGitMenuProps & {
  readonly canOpenTerminal: boolean;
  readonly canOperateTerminal: boolean;
  readonly canOpenFiles: boolean;
  readonly projectScripts: ReadonlyArray<ProjectScript>;
  readonly terminalSessions: ReadonlyArray<TerminalMenuSession>;
  readonly onOpenTerminal: (terminalId?: string | null) => void;
  readonly onOpenNewTerminal: () => void;
  readonly onRunProjectScript: (script: ProjectScript) => Promise<void>;
};

function useThreadGitControlModel(props: ThreadGitMenuProps) {
  const navigation = useNavigation();
  const gt = useGT();
  const messages = useMessages();
  const environmentId = props.environmentId;
  const resolvedEnvironmentId = environmentId ? EnvironmentId.make(String(environmentId)) : null;
  const canWriteSourceControl = useEnvironmentScope(
    resolvedEnvironmentId,
    AuthSourceControlWriteScope,
  );
  const threadId = props.threadId;
  const threadRef =
    props.hasThread !== false && resolvedEnvironmentId !== null && String(threadId).length > 0
      ? { environmentId: resolvedEnvironmentId, threadId: ThreadId.make(String(threadId)) }
      : null;
  const thread = useThreadShell(threadRef);
  const runtime = useRemoteEnvironmentRuntime(resolvedEnvironmentId);
  const supportsPullRequestLinks = (runtime?.serverConfig ?? null) !== null;
  const reconciledPullRequests = useReconciledThreadPullRequests(
    thread?.environmentId ?? null,
    thread?.pullRequests ?? NO_LINKED_PULL_REQUESTS,
  );
  const linkedPullRequests = supportsPullRequestLinks
    ? reconciledPullRequests
    : NO_LINKED_PULL_REQUESTS;
  const openPullRequest = useOpenPullRequest({ context: thread ?? undefined });
  const { gitStatus, gitOperationLabel, onPull, onRunAction } = props;

  const currentBranchLabel = gitStatus?.refName ?? props.currentBranch ?? gt`Detached HEAD`;
  const busy = gitOperationLabel !== null;
  const isRepo = gitStatus?.isRepo ?? true;
  const hasPrimaryRemote = gitStatus?.hasPrimaryRemote ?? false;
  const isDefaultRef = gitStatus?.isDefaultRef ?? false;

  const quickAction = (() => {
    if (!isRepo) {
      return {
        label: gt`Git unavailable`,
        disabled: true,
        kind: "show_hint" as const,
        hint: gt`This workspace is not a git repository.`,
      };
    }
    const action = resolveQuickAction(gitStatus, busy, isDefaultRef, hasPrimaryRemote, messages);
    return !canWriteSourceControl && (action.kind === "run_pull" || action.kind === "run_action")
      ? {
          ...action,
          disabled: true,
          hint: gt`This connection cannot change source control.`,
        }
      : action;
  })();

  const quickActionHint = quickAction.disabled
    ? (quickAction.hint ?? gt`This action is unavailable.`)
    : null;

  const quickActionIcon: QuickActionIcon = (() => {
    if (quickAction.kind === "run_pull") return "arrow.down.circle";
    if (quickAction.kind === "open_pr") return "arrow.up.right.circle";
    if (quickAction.kind === "run_action") {
      if (quickAction.action === "commit") return "checkmark.circle";
      if (quickAction.action === "push" || quickAction.action === "commit_push")
        return "arrow.up.circle";
    }
    return "arrow.up.right.circle";
  })();

  const openPullRequestUrl = async (
    url: string,
    term: ReturnType<typeof changeRequestTermKind>,
  ) => {
    if (!(await openPullRequest(url))) {
      Dialog.alert(
        gt`${select(
          { term },
          {
            mr: "Unable to open MR",
            cr: "Unable to open change request",
            other: "Unable to open PR",
          },
        )}`,
        gt`${select(
          { term },
          {
            mr: "The merge request could not be opened.",
            cr: "The change request could not be opened.",
            other: "The pull request could not be opened.",
          },
        )}`,
      );
    }
  };
  // The same secondary actions as desktop's split button; the quick action already covers its own.
  const menuActions = isRepo
    ? secondaryGitMenuItems(
        buildMenuItems(gitStatus, busy, hasPrimaryRemote, messages),
        quickAction,
      ).map((item) =>
        canWriteSourceControl || item.kind === "open_pr" ? item : { ...item, disabled: true },
      )
    : [];

  const openExistingPr = async () => {
    const term = changeRequestTermKind(
      sourceControlClients.get(gitStatus?.sourceControlProvider?.kind).changeRequest,
    );
    const prUrl = gitStatus?.pr?.state === "open" ? gitStatus.pr.url : null;
    if (!prUrl) {
      Dialog.alert(
        gt`${select(
          { term },
          {
            mr: "No open MR",
            cr: "No open change request",
            other: "No open PR",
          },
        )}`,
        gt`${select(
          { term },
          {
            mr: "This branch does not have an open merge request.",
            cr: "This branch does not have an open change request.",
            other: "This branch does not have an open pull request.",
          },
        )}`,
      );
      return;
    }
    await openPullRequestUrl(prUrl, term);
  };

  const openLinkedPullRequest = async (link: ThreadPullRequestLink) => {
    const term = changeRequestTermKind(
      (sourceControlClients.findByChangeRequestUrl(link.url) ?? sourceControlClients.get(undefined))
        .changeRequest,
    );
    await openPullRequestUrl(link.url, term);
  };

  const openAllLinkedPullRequests = () => {
    navigation.navigate("ThreadPullRequests", {
      environmentId: String(environmentId),
      threadId: String(threadId),
    });
  };

  const runActionWithPrompt = async (input: GitActionRequestInput) => {
    if (!canWriteSourceControl) return;
    const confirmableAction =
      input.action === "push" ||
      input.action === "create_pr" ||
      input.action === "commit_push" ||
      input.action === "commit_push_pr"
        ? input.action
        : null;
    const branchName = gitStatus?.refName;
    if (
      branchName &&
      confirmableAction &&
      !input.featureBranch &&
      requiresDefaultBranchConfirmation(input.action, isDefaultRef)
    ) {
      if (props.hasThread === false) {
        Dialog.alert(
          gt`Choose a feature branch`,
          gt`Switch branches before publishing changes from this draft.`,
        );
        return;
      }
      navigation.navigate("GitConfirm", {
        environmentId: String(environmentId),
        threadId: String(threadId),
        confirmAction: confirmableAction,
      });
      return;
    }

    await onRunAction(input);
  };

  const runQuickAction = async () => {
    if (quickAction.disabled) return;
    if (quickAction.kind === "open_pr") {
      await openExistingPr();
      return;
    }
    if (quickAction.kind === "run_pull") {
      await onPull();
      return;
    }
    if (quickAction.kind === "run_action" && quickAction.action) {
      await runActionWithPrompt({ action: quickAction.action });
    }
  };

  const runMenuAction = async (item: GitActionMenuItem) => {
    if (item.disabled) return;
    if (item.kind === "open_pr") {
      await openExistingPr();
      return;
    }
    if (item.dialogAction) await runActionWithPrompt({ action: item.dialogAction });
  };

  const openReview = () => {
    navigation.navigate("ThreadReview", {
      environmentId: EnvironmentId.make(String(environmentId)),
      threadId: ThreadId.make(String(threadId)),
    });
  };

  const openGitInspector = () => {
    if (props.onOpenGitInspector) {
      props.onOpenGitInspector();
      return;
    }
    navigation.navigate("GitOverview", {
      environmentId: String(environmentId),
      threadId: String(threadId),
    });
  };

  return {
    currentBranchLabel,
    isRepo,
    linkedPullRequests,
    openAllLinkedPullRequests,
    menuActions,
    runMenuAction,
    openGitInspector,
    openLinkedPullRequest,
    openReview,
    quickAction,
    quickActionHint,
    quickActionIcon,
    runQuickAction,
  };
}

export function threadTerminalMenu(
  props: ThreadGitControlsProps,
  resolve: MessageResolver = mSource,
): AppBarMenu | null {
  return buildThreadTerminalMenu(props, resolve);
}

/** The thread's git menu, shared by the thread bar and Review. */
export function useThreadGitMenuDefinition(props: ThreadGitMenuProps): AppBarMenu | null {
  const model = useThreadGitControlModel(props);
  const gt = useGT();
  const messages = useMessages();
  // A plain folder that tracks repositories has no branch of its own; its turns still have diffs.
  const repositoriesOnly = !model.isRepo && props.tracksRepositories === true;
  const linkedPrPlan = selectInlineLinkedPullRequests(
    model.linkedPullRequests,
    props.gitStatus?.pr?.state === "open" ? props.gitStatus.pr.url : null,
    model.quickAction.kind,
  );
  const linkedPrTerm = changeRequestTermKind(
    linkedPrPlan.inline[0]
      ? (
          sourceControlClients.findByChangeRequestUrl(linkedPrPlan.inline[0].link.url) ??
          sourceControlClients.get(undefined)
        ).changeRequest
      : sourceControlClients.get(props.gitStatus?.sourceControlProvider?.kind).changeRequest,
  );
  const linkedPrItems: AppBarMenuItem[] = [
    ...linkedPrPlan.inline.map((line) => ({
      id: `git-linked-pr-${threadPullRequestKeyOf(line.link)}`,
      title: linkedPullRequestMenuTitle(line.link),
      icon: linkedPullRequestMenuIcon(line.link),
      subtitle: linkedPullRequestMenuSubtitle(line.link, messages),
      onPress: () => {
        void model.openLinkedPullRequest(line.link);
      },
    })),
    ...(linkedPrPlan.hasOverflow
      ? [
          {
            id: "git-linked-prs-all",
            title: gt`${select(
              { term: linkedPrTerm },
              {
                mr: "Linked merge requests",
                cr: "Linked change requests",
                other: "Linked pull requests",
              },
            )}`,
            icon: PullRequestGlyph.stack,
            subtitle: gt`${{ open: linkedPrPlan.openCount }} open · ${{ linked: linkedPrPlan.totalCount }} linked`,
            onPress: model.openAllLinkedPullRequests,
          },
        ]
      : []),
  ];
  return {
    title: gt`Git controls`,
    icon: "point.topleft.down.curvedto.point.bottomright.up",
    separateBackground: false,
    items: [
      ...(repositoriesOnly
        ? // A worktree thread of such a folder still has a branch: its repositories are on it.
          props.currentBranch === null
          ? []
          : [
              {
                id: "git-status",
                title: compactMenuBranchLabel(props.currentBranch),
                icon: "point.topleft.down.curvedto.point.bottomright.up",
                disabled: true,
                subtitle: gt`Repository worktrees`,
                onPress: () => {},
              },
            ]
        : [
            {
              id: "git-status",
              title: compactMenuBranchLabel(model.currentBranchLabel),
              icon: "point.topleft.down.curvedto.point.bottomright.up",
              disabled: true,
              subtitle: compactMenuStatus(props.gitStatus, messages),
              onPress: () => {},
            },
          ]),
      ...(linkedPrItems.length > 0
        ? [
            {
              id: "git-linked-prs",
              inline: true,
              items: linkedPrItems,
            },
          ]
        : []),
      ...(!repositoriesOnly && !linkedPrPlan.quickActionDuplicatesLinkedPr
        ? [
            {
              id: "git-quick-action",
              title: model.quickAction.label,
              icon: model.quickActionIcon,
              disabled: model.quickAction.disabled,
              subtitle: model.quickActionHint ?? undefined,
              onPress: () => {
                void model.runQuickAction();
              },
            },
          ]
        : []),
      {
        id: "git-review",
        title: gt`Review changes`,
        icon: "text.bubble",
        disabled: !(model.isRepo || repositoriesOnly) || props.hasThread === false,
        subtitle:
          props.hasThread === false
            ? gt`Available after the first message`
            : repositoriesOnly
              ? gt`Turn diffs`
              : gt`Turn diffs and worktree changes`,
        onPress: model.openReview,
      },
      ...(props.onMergeBack
        ? [
            {
              id: "git-merge-back",
              title: gt`Merge back to source`,
              icon: PullRequestGlyph.merged,
              subtitle: gt`Bring this thread's latest turn into its source`,
              onPress: props.onMergeBack,
            },
          ]
        : []),
      {
        id: "git-more",
        title: gt({ context: "menu item that opens more git actions" })`More`,
        icon: "ellipsis",
        disabled: props.hasThread === false,
        subtitle:
          props.hasThread === false
            ? gt`Available after the first message`
            : repositoriesOnly
              ? gt`Repositories`
              : props.tracksRepositories === true
                ? gt`Commit, branches, repositories`
                : gt`Commit, files, branches`,
        onPress: model.openGitInspector,
      },
    ],
  };
}

/** Desktop's git split button: the quick action as the button, the other actions behind the chevron. */
export function ThreadGitSplitButton(props: ThreadGitMenuProps) {
  const gt = useGT();
  const messages = useMessages();
  const model = useThreadGitControlModel(props);
  const disabled = model.quickAction.disabled;
  const actions = [
    {
      id: "status",
      title: compactMenuBranchLabel(model.currentBranchLabel),
      subtitle: compactMenuStatus(props.gitStatus, messages),
      attributes: { disabled: true },
    },
    ...model.menuActions.map((item) => ({
      id: item.id,
      title: item.label,
      image: MENU_ACTION_ICONS[item.icon],
      attributes: { disabled: item.disabled },
    })),
    {
      id: "branches",
      title: gt`Branches & worktrees…`,
      image: "arrow.triangle.branch",
      subtitle:
        props.hasThread === false
          ? gt`Available after the first message`
          : gt`Switch branch, link a pull request`,
      attributes: { disabled: props.hasThread === false },
    },
  ];
  return (
    <View className="h-9 flex-row items-stretch overflow-hidden rounded-full border border-border-subtle bg-grouped-card">
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={model.quickAction.label}
        accessibilityHint={model.quickActionHint ?? undefined}
        accessibilityState={{ disabled }}
        disabled={disabled}
        onPress={() => void model.runQuickAction()}
        className="min-w-0 shrink justify-center pl-3.5 pr-3 active:opacity-70"
      >
        <Text
          numberOfLines={1}
          className={cn(
            "text-xs font-t3-semibold",
            disabled ? "text-foreground-muted" : "text-foreground",
          )}
        >
          {model.quickAction.label}
        </Text>
      </Pressable>
      <Menu
        title={gt`Git`}
        actions={actions}
        style={{ alignSelf: "stretch" }}
        onPressAction={({ nativeEvent }) => {
          if (nativeEvent.event === "branches") model.openGitInspector();
          const item = model.menuActions.find((candidate) => candidate.id === nativeEvent.event);
          if (item) void model.runMenuAction(item);
        }}
      >
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={gt`More git actions`}
          className="h-full w-11 items-center justify-center border-l border-border-subtle active:opacity-70"
        >
          <SymbolView
            name="chevron.down"
            size={11}
            tintColorClassName="accent-icon-muted"
            type="monochrome"
          />
        </Pressable>
      </Menu>
    </View>
  );
}
