import { useAtomValue } from "@effect/atom-react";
import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import type { ThreadStructure } from "@t3tools/client-runtime/state/models";
import { runAtomCommand } from "@t3tools/client-runtime/state/runtime";
import { resolveMergeBackTargetThreadId } from "@t3tools/client-runtime/state/thread-relationships";
import { resolveLatestMergeBackRun } from "@t3tools/client-runtime/state/thread-workflows";
import { resolveQuickAction } from "@t3tools/client-runtime/state/vcs";
import {
  pullRequestListLines,
  resolveThreadPullRequestChains,
  threadPullRequestKeyOf,
} from "@t3tools/client-runtime/thread-pull-requests";
import type { ScopedThreadRef, ThreadPullRequestLink, VcsStatusResult } from "@t3tools/contracts";
import { splitsSurrogatePair } from "@t3tools/shared/assistantCitations";
import { msg, plural, part, select } from "gt-i18n";
import { useRef } from "react";
import type { StackNavigationProp } from "nitro-ui-navigation";

import { m as mNow, type MessageResolver, useMessages } from "../../../i18n/messages.ts";
import type { DetailRoutes } from "../../../routes.ts";
import { commandError } from "../../../state/forge.ts";
import { appAtomRegistry } from "../../../state/registry.ts";
import { environmentServerConfigsAtom } from "../../../state/threadList.ts";
import {
  environmentThreadShells,
  projectAtomOrNone,
  threadEnvironment,
} from "../../../state/threads.ts";
import type { MenuItem } from "../../../ui/NavigationBar.tsx";
import { showAlert } from "../../../ui/uikit.ts";
import {
  changeRequestTermKind,
  pullRequestStatus,
} from "../../pull-requests/pullRequestPresentation.ts";
import {
  openExistingPullRequest,
  pullThreadBranch,
  runThreadGitActionWithPrompt,
  termKind,
  useThreadGit,
} from "./threadGit.ts";

const MAX_INLINE_LINKED_PULL_REQUESTS = 3;
const MAX_LINKED_PR_SUBTITLE_LENGTH = 44;

const isOpenLink = (link: ThreadPullRequestLink) =>
  link.snapshot === null || link.snapshot.state === "open";

function linkedPullRequestMenuIcon(link: ThreadPullRequestLink) {
  const snapshot = link.snapshot;
  if (snapshot === null) return "arrow.triangle.pull";
  if (snapshot.state === "merged") return "arrow.triangle.merge";
  if (snapshot.state === "closed") return "git.pull-request.closed";
  return snapshot.isDraft ? "git.pull-request.draft" : "arrow.triangle.pull";
}

const REGIONAL_INDICATOR = /^\p{RI}$/u;
const EMOJI_SEQUENCE =
  /\p{Extended_Pictographic}[\p{Grapheme_Extend}\p{Emoji_Modifier}]*(?:\u200d\p{Extended_Pictographic}[\p{Grapheme_Extend}\p{Emoji_Modifier}]*)*/gu;

// Regional indicators pair into flags from the start of their run, so an odd
// count before the offset means it falls inside a flag.
function splitsFlag(value: string, offset: number): boolean {
  let before = 0;
  while (REGIONAL_INDICATOR.test(value.slice(offset - 2 * before - 2, offset - 2 * before))) {
    before += 1;
  }
  return before % 2 === 1 && REGIONAL_INDICATOR.test(value.slice(offset, offset + 2));
}

function truncateEnd(value: string, maxLength: number): string {
  if (value.length <= maxLength) return value;
  const limit = maxLength - 1;
  let end = splitsSurrogatePair(value, limit) ? limit - 1 : limit;
  for (const match of value.matchAll(EMOJI_SEQUENCE)) {
    const start = match.index;
    if (start >= limit) break;
    if (start < limit && limit < start + match[0].length) {
      end = start;
      break;
    }
  }
  if (/^\p{M}/u.test(value.slice(end))) {
    end = value.slice(0, end).search(/\P{M}?\p{M}*$/u);
  }
  if (splitsFlag(value, end)) end -= 2;
  return `${value.slice(0, Math.max(0, end)).trimEnd()}…`;
}

/** apps/mobile's compactMenuBranchLabel: long branch names keep their start and end. */
export function compactBranchLabel(value: string, maxLength = 24): string {
  if (value.length <= maxLength) return value;
  const headLength = Math.ceil((maxLength - 1) / 2);
  const tailStart = value.length - Math.floor((maxLength - 1) / 2);
  let headEnd = splitsSurrogatePair(value, headLength) ? headLength - 1 : headLength;
  let tailFrom = splitsSurrogatePair(value, tailStart) ? tailStart + 1 : tailStart;
  for (const match of value.matchAll(EMOJI_SEQUENCE)) {
    const start = match.index;
    if (start >= tailStart) break;
    const end = start + match[0].length;
    if (start < headLength && headLength < end) headEnd = start;
    if (tailStart < end) tailFrom = end;
  }
  // Drop a letter whose marks cross the head cut, so the head never grows.
  if (/^\p{M}/u.test(value.slice(headEnd))) {
    headEnd = value.slice(0, headEnd).search(/\P{M}?\p{M}*$/u);
  }
  if (splitsFlag(value, headEnd)) headEnd -= 2;
  if (splitsFlag(value, tailFrom)) tailFrom += 2;
  const marks = /\p{M}*/uy;
  marks.lastIndex = tailFrom;
  marks.test(value);
  tailFrom = marks.lastIndex;
  return `${value.slice(0, headEnd)}…${value.slice(tailFrom)}`;
}

export function compactStatus(status: VcsStatusResult | null, resolve: MessageResolver): string {
  if (status === null) return resolve(msg("Checking status"));
  if (!status.isRepo) return resolve(msg("Not a repo"));
  const parts: string[] = [];
  if (status.hasWorkingTreeChanges) {
    parts.push(
      resolve(
        msg`${plural({ count: status.workingTree.files.length }, { one: part`${{ count: status.workingTree.files.length }} changed`, other: part`${{ count: status.workingTree.files.length }} changed` })}`,
      ),
    );
  } else if (status.aheadCount === 0 && status.behindCount === 0) {
    parts.push(resolve(msg({ context: "git working tree has no changes" })`Clean`));
  }
  if (status.aheadCount > 0)
    parts.push(
      resolve(
        msg`${plural({ count: status.aheadCount }, { one: part`${{ count: status.aheadCount }} ahead`, other: part`${{ count: status.aheadCount }} ahead` })}`,
      ),
    );
  if (status.behindCount > 0)
    parts.push(
      resolve(
        msg`${plural({ count: status.behindCount }, { one: part`${{ count: status.behindCount }} behind`, other: part`${{ count: status.behindCount }} behind` })}`,
      ),
    );
  if (status.pr?.state === "open") {
    const { shortLabel } = sourceControlClients.get(
      status.sourceControlProvider?.kind,
    ).changeRequest;
    parts.push(`${shortLabel} #${status.pr.number}`);
  }
  return parts.join(" · ");
}

/** apps/mobile's GitOverview status line: changes, ahead/behind and the open PR. */
export function statusSummary(status: VcsStatusResult | null, resolve: MessageResolver): string {
  if (status === null) return resolve(msg("Loading branch status\u2026"));
  if (!status.isRepo) return resolve(msg("Not a git repository"));
  const parts = [
    status.hasWorkingTreeChanges
      ? resolve(
          msg`${plural({ count: status.workingTree.files.length }, { one: part`${{ count: status.workingTree.files.length }} file changed`, other: part`${{ count: status.workingTree.files.length }} files changed` })}`,
        )
      : resolve(msg({ context: "git working tree has no changes" })`Clean`),
  ];
  if (status.aheadCount > 0)
    parts.push(
      resolve(
        msg`${plural({ count: status.aheadCount }, { one: part`${{ count: status.aheadCount }} ahead`, other: part`${{ count: status.aheadCount }} ahead` })}`,
      ),
    );
  if (status.behindCount > 0)
    parts.push(
      resolve(
        msg`${plural({ count: status.behindCount }, { one: part`${{ count: status.behindCount }} behind`, other: part`${{ count: status.behindCount }} behind` })}`,
      ),
    );
  if (status.pr?.state === "open") {
    parts.push(
      resolve(
        msg`${select({ term: termKind(status) }, { mr: part`MR #${{ number: status.pr.number }} open`, cr: part`change request #${{ number: status.pr.number }} open`, other: part`PR #${{ number: status.pr.number }} open` })}`,
      ),
    );
  }
  return parts.join(" · ");
}

export function quickActionIcon(kind: string, action: string | undefined): string {
  if (kind === "run_pull") return "arrow.down.circle";
  if (kind === "run_action" && action === "commit") return "checkmark.circle";
  if (kind === "run_action" && (action === "push" || action === "commit_push"))
    return "arrow.up.circle";
  return "arrow.up.right.circle";
}

/**
 * apps/mobile's thread git menu (useThreadGitMenuDefinition): branch and status, the quick
 * action, Review changes, Merge back for forks, and More for the git overview.
 */
export function useThreadGitMenu(input: {
  readonly threadRef: ScopedThreadRef;
  readonly projection: ThreadStructure | null;
  readonly navigation: StackNavigationProp<DetailRoutes>;
  readonly onOpenReview?: () => void;
  readonly onOpenGitOverview?: () => void;
}): {
  readonly title: string;
  readonly items: ReadonlyArray<MenuItem>;
  readonly busy: string | null;
} {
  const { threadRef, projection, navigation } = input;
  const m = useMessages();
  const git = useThreadGit(threadRef);
  const { status, target, shell } = git;
  const project = useAtomValue(projectAtomOrNone(threadRef.environmentId, shell?.projectId));
  const supportsPullRequestLinks = useAtomValue(
    environmentServerConfigsAtom,
    (configs) => configs.get(threadRef.environmentId) !== undefined,
  );
  const busy = git.operationLabel !== null;
  const isRepo = status?.isRepo ?? true;
  const tracksRepositories = (project?.trackedFolders?.length ?? 0) > 0;
  // A plain folder that tracks repositories has no branch of its own; its turns still have diffs.
  const repositoriesOnly = !isRepo && tracksRepositories;

  const linkedPrChains = resolveThreadPullRequestChains(
    supportsPullRequestLinks ? (shell?.pullRequests ?? []) : [],
  );
  const linkedPrLines = pullRequestListLines(linkedPrChains);
  const openLinkedPrLines = linkedPrLines.filter((line) => isOpenLink(line.link));
  const inlineLinkedPrs = [
    ...openLinkedPrLines,
    ...linkedPrLines.filter((line) => !isOpenLink(line.link)),
  ].slice(0, MAX_INLINE_LINKED_PULL_REQUESTS);
  const openLinkedPrCount = openLinkedPrLines.length;

  const quickAction = (() => {
    if (!isRepo) {
      return {
        label: m(msg("Git unavailable")),
        disabled: true,
        kind: "show_hint" as const,
        hint: m(msg("This workspace is not a git repository.")),
      };
    }
    const action = resolveQuickAction(
      status,
      busy,
      status?.isDefaultRef ?? false,
      status?.hasPrimaryRemote ?? false,
      m,
    );
    return !git.canWrite && (action.kind === "run_pull" || action.kind === "run_action")
      ? { ...action, disabled: true, hint: m(msg("This connection cannot change source control.")) }
      : action;
  })();

  const runQuickAction = () => {
    if (quickAction.disabled || target === null) return;
    if (quickAction.kind === "open_pr") openExistingPullRequest(navigation, target, status);
    else if (quickAction.kind === "run_pull") void pullThreadBranch(target);
    else if (quickAction.kind === "run_action" && quickAction.action)
      void runThreadGitActionWithPrompt(
        navigation,
        { target, status, canWrite: git.canWrite, canChangeBranch: git.canChangeBranch },
        { action: quickAction.action },
      );
  };

  const mergeBackTarget = resolveMergeBackTargetThreadId(projection);
  const mergeBackRun = projection === null ? null : resolveLatestMergeBackRun(projection);
  const mergingBack = useRef(false);
  const mergeBack = async () => {
    if (mergingBack.current || mergeBackTarget === null || mergeBackRun === null) return;
    mergingBack.current = true;
    const result = await runAtomCommand(
      appAtomRegistry,
      threadEnvironment.mergeBack,
      {
        environmentId: threadRef.environmentId,
        input: {
          sourceThreadId: threadRef.threadId,
          targetThreadId: mergeBackTarget,
          runId: mergeBackRun.id,
          creationSource: "mobile",
        },
      },
      { reportFailure: false },
    );
    mergingBack.current = false;
    const failure = commandError(result);
    if (failure !== null) {
      void showAlert(mNow(msg("Couldn't merge back")), failure);
      return;
    }
    const targetShell = appAtomRegistry.get(
      environmentThreadShells.threadShellAtom({
        environmentId: threadRef.environmentId,
        threadId: mergeBackTarget,
      }),
    );
    navigation.replace("Thread", {
      environmentId: threadRef.environmentId,
      threadId: mergeBackTarget,
      title: targetShell?.title ?? mNow(msg("Thread")),
      subtitle: project?.title ?? "",
    });
  };

  const branchLabel = status?.refName ?? shell?.branch ?? m(msg("Detached HEAD"));
  const statusPrUrl = status?.pr?.state === "open" ? status.pr.url : null;
  const quickActionDuplicatesLinkedPr =
    quickAction.kind === "open_pr" &&
    statusPrUrl !== null &&
    inlineLinkedPrs.some((line) =>
      sourceControlClients.isSameChangeRequest(line.link.url, statusPrUrl),
    );
  const linkedPrTerm = changeRequestTermKind(
    (inlineLinkedPrs[0]
      ? (sourceControlClients.findByChangeRequestUrl(inlineLinkedPrs[0].link.url) ??
        sourceControlClients.get(undefined))
      : sourceControlClients.get(status?.sourceControlProvider?.kind)
    ).changeRequest.singular,
  );
  const linkedPrMenuItems: MenuItem[] = [
    ...inlineLinkedPrs.map((line) => {
      const { link } = line;
      const { shortLabel } = (
        sourceControlClients.findByChangeRequestUrl(link.url) ?? sourceControlClients.get(undefined)
      ).changeRequest;
      return {
        id: `git-linked-pr-${threadPullRequestKeyOf(link)}`,
        title: `${shortLabel} #${link.number}`,
        icon: linkedPullRequestMenuIcon(link),
        subtitle:
          link.snapshot === null
            ? m(msg("Waiting for host state"))
            : truncateEnd(
                `${m(pullRequestStatus(link.snapshot).label)} · ${link.snapshot.title}`,
                MAX_LINKED_PR_SUBTITLE_LENGTH,
              ),
        onPress: () => {
          if (shell === null) return;
          navigation.push("PullRequest", {
            environmentId: shell.environmentId,
            projectId: shell.projectId,
            host: link.host,
            repository: link.repository,
            number: link.number,
            title: link.snapshot?.title ?? `#${link.number}`,
          });
        },
      };
    }),
    ...(linkedPrLines.length > inlineLinkedPrs.length
      ? [
          {
            id: "git-linked-prs-all",
            title: m(
              msg`${select(
                { term: linkedPrTerm },
                {
                  mr: "Linked merge requests",
                  cr: "Linked change requests",
                  other: "Linked pull requests",
                },
              )}`,
            ),
            icon: "square.3.layers.3d",
            subtitle: m(
              msg`${{ open: openLinkedPrCount }} open · ${{ linked: linkedPrLines.length }} linked`,
            ),
            onPress: () => navigation.push("ThreadPullRequests", threadRef),
          },
        ]
      : []),
  ];
  const items: MenuItem[] = [
    ...(repositoriesOnly
      ? // A worktree thread of such a folder still has a branch: its repositories are on it.
        shell?.branch == null
        ? []
        : [
            {
              id: "git-status",
              title: compactBranchLabel(shell.branch),
              icon: "point.topleft.down.curvedto.point.bottomright.up",
              disabled: true,
              subtitle: m(msg("Repository worktrees")),
              onPress: () => {},
            },
          ]
      : [
          {
            id: "git-status",
            title: compactBranchLabel(branchLabel),
            icon: "point.topleft.down.curvedto.point.bottomright.up",
            disabled: true,
            subtitle: compactStatus(status, m),
            onPress: () => {},
          },
        ]),
    ...linkedPrMenuItems,
    ...(!repositoriesOnly && !quickActionDuplicatesLinkedPr
      ? [
          {
            id: "git-quick-action",
            title: quickAction.label,
            icon: quickActionIcon(quickAction.kind, quickAction.action),
            disabled: quickAction.disabled,
            ...(quickAction.disabled
              ? { subtitle: quickAction.hint ?? m(msg("This action is unavailable.")) }
              : {}),
            onPress: runQuickAction,
          },
        ]
      : []),
    {
      id: "git-review",
      title: m(msg("Review changes")),
      icon: "text.bubble",
      disabled: !(isRepo || repositoriesOnly),
      subtitle: repositoriesOnly ? m(msg("Turn diffs")) : m(msg("Turn diffs and worktree changes")),
      onPress: () =>
        input.onOpenReview ? input.onOpenReview() : navigation.push("ThreadReview", threadRef),
    },
    ...(mergeBackTarget !== null && mergeBackRun !== null
      ? [
          {
            id: "git-merge-back",
            title: m(msg("Merge back to source")),
            icon: "arrow.triangle.merge",
            subtitle: m(msg("Bring this thread's latest turn into its source")),
            onPress: () => void mergeBack(),
          },
        ]
      : []),
    {
      id: "git-more",
      title: m(msg({ context: "menu item that opens more git actions" })`More`),
      icon: "ellipsis",
      subtitle: repositoriesOnly
        ? m(msg("Repositories"))
        : tracksRepositories
          ? m(msg("Commit, branches, repositories"))
          : m(msg("Commit, files, branches")),
      onPress: () =>
        input.onOpenGitOverview
          ? input.onOpenGitOverview()
          : navigation.push("GitOverview", threadRef),
    },
  ];
  return { title: m(msg("Git controls")), items, busy: git.operationLabel };
}
