import { useAtomValue } from "@effect/atom-react";
import { ThreadDetailsMoreButton } from "./ThreadDetailsControl";
import type {
  EnvironmentId,
  ProjectId,
  ScopedThreadRef,
  ThreadPullRequestLink,
  VcsStatusResult,
} from "@t3tools/contracts";
import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import {
  pullRequestListLines,
  normalizeThreadPullRequestKey,
  resolveThreadPullRequestChains,
  threadPullRequestKeyOf,
} from "@t3tools/client-runtime/thread-pull-requests";
import { useMessages } from "gt-react";
import type { ComponentProps, MouseEvent as ReactMouseEvent } from "react";

import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import { findProjectOnChangeRequestHost } from "@t3tools/client-runtime/change-request-links";

import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useProjects, useQuietThreadShell } from "~/state/entities";
import { serverEnvironment } from "~/state/server";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { setThreadDetailsExpanded, useThreadDetailsExpanded } from "~/threadDetailsExpandedStore";

import { useThreadAutoMergeAction } from "~/hooks/useThreadAutoMergeAction";
import { useOpenPrLink } from "../../lib/openPullRequestLink";
import {
  useLinkedPullRequestStatus,
  prStatusIndicator,
  useThreadDisplayedPullRequest,
} from "../ThreadStatusIndicators";

import { ThreadDetailsPrRow } from "./ThreadDetailsPrRow";

function useSupportsWebTargets(environmentId: EnvironmentId) {
  return useAtomValue(
    serverEnvironment.configValueAtom(environmentId),
    (config) => config?.environment.capabilities.pullRequestWebTargets === true,
  );
}

function ThreadDetailsPrLinkRow({
  environmentId,
  projectId,
  link,
  mergePreferenceProjectId,
  onOpen,
  onActed,
  onStopWatching,
  composerTarget,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  link: ThreadPullRequestLink;
  mergePreferenceProjectId: ProjectId | null;
  onOpen: (event: ReactMouseEvent<HTMLElement>) => void;
  onActed?: (() => void) | undefined;
  onStopWatching?: (() => void) | undefined;
  composerTarget?: ComposerThreadTarget | undefined;
}) {
  const m = useMessages();
  const projects = useProjects();
  const supportsWebTargets = useSupportsWebTargets(environmentId);
  const parsed = sourceControlClients.parseChangeRequestUrl(link.url);
  const candidates = projects.filter((candidate) => candidate.environmentId === environmentId);
  const project =
    parsed === null
      ? null
      : (findProjectOnChangeRequestHost(
          candidates,
          parsed.link,
          parsed.definition.kind,
          () => supportsWebTargets,
        ) ?? null);
  const linked = useLinkedPullRequestStatus(environmentId, projectId, link);
  const pr = linked?.pr ?? null;
  return (
    <ThreadDetailsPrRow
      environmentId={environmentId}
      pr={pr}
      number={link.number}
      reference={normalizeThreadPullRequestKey(link)}
      status={prStatusIndicator(pr, linked?.sourceControlProvider, m)}
      project={project}
      mergePreferenceProjectId={mergePreferenceProjectId}
      label={`#${link.number}${pr?.title ? `: ${pr.title}` : ""}`}
      onOpen={onOpen}
      onStopWatching={onStopWatching}
      isAutoMergeArmed={link.watch?.autoMerge !== undefined}
      composerTarget={composerTarget}
      {...(onActed ? { onActed } : {})}
    />
  );
}

export function ThreadDetailsPrRows({
  threadRef,
  projectId,
  links,
  currentLink,
  onOpenLink,
  ...row
}: ComponentProps<typeof ThreadDetailsPrRow> & {
  threadRef: ScopedThreadRef;
  projectId?: ProjectId | null | undefined;
  links: ReadonlyArray<ThreadPullRequestLink>;
  currentLink: ThreadPullRequestLink | null;
  onOpenLink: (event: ReactMouseEvent<HTMLElement>, url: string) => void;
}) {
  const expanded = useThreadDetailsExpanded(threadRef, "pullRequests");
  const watch = useAtomCommand(threadEnvironment.watchPullRequest, { reportFailure: true });
  const { cancelAutoMerge } = useThreadAutoMergeAction();
  const stopWatching = (link: ThreadPullRequestLink | null) =>
    link?.watch === undefined
      ? undefined
      : link.watch.autoMerge !== undefined
        ? () => void cancelAutoMerge(threadRef, link)
        : () =>
            void watch({
              environmentId: threadRef.environmentId,
              input: {
                threadId: threadRef.threadId,
                ...normalizeThreadPullRequestKey(link),
                watching: false,
              },
            });
  const currentRow = (
    <ThreadDetailsPrRow
      {...row}
      reference={
        currentLink === null ? (row.reference ?? null) : normalizeThreadPullRequestKey(currentLink)
      }
      onStopWatching={stopWatching(currentLink)}
      isAutoMergeArmed={currentLink?.watch?.autoMerge !== undefined}
    />
  );
  const mergePreferenceProjectId =
    row.mergePreferenceProjectId === undefined
      ? (row.project?.id ?? null)
      : row.mergePreferenceProjectId;
  const rest =
    currentLink === null
      ? []
      : pullRequestListLines(resolveThreadPullRequestChains(links))
          .map((line) => line.link)
          .filter((link) => threadPullRequestKeyOf(link) !== threadPullRequestKeyOf(currentLink));
  if (rest.length === 0) return currentRow;

  // Open, the toggle stays where it was pressed, above the rows it revealed, so it folds them
  // without a scroll past the list.
  return (
    <>
      {currentRow}
      <ThreadDetailsMoreButton
        expanded={expanded}
        remaining={rest.length}
        onToggle={() => setThreadDetailsExpanded(threadRef, "pullRequests", !expanded)}
      />
      {expanded ? (
        <div data-thread-details-pr-list className="flex flex-col">
          {rest.map((link) => (
            <ThreadDetailsPrLinkRow
              key={threadPullRequestKeyOf(link)}
              environmentId={row.environmentId}
              projectId={projectId ?? mergePreferenceProjectId}
              link={link}
              mergePreferenceProjectId={mergePreferenceProjectId}
              onOpen={(event) => onOpenLink(event, link.url)}
              onActed={row.onActed}
              onStopWatching={stopWatching(link)}
              composerTarget={row.composerTarget}
            />
          ))}
        </div>
      ) : null}
    </>
  );
}

/** Linked pull requests need no repository; only the branch's own pull request comes from git. */
export function ThreadDetailsThreadPrRows({
  threadRef,
  project,
  branchPr = null,
  branchSourceControlProvider,
  onActed,
  composerTarget,
}: {
  threadRef: ScopedThreadRef;
  project: EnvironmentProject | null;
  branchPr?: VcsStatusResult["pr"];
  branchSourceControlProvider?: VcsStatusResult["sourceControlProvider"];
  onActed?: () => void;
  composerTarget?: ComposerThreadTarget | undefined;
}) {
  const thread = useQuietThreadShell(threadRef);
  const displayed = useThreadDisplayedPullRequest(
    threadRef.environmentId,
    thread,
    branchPr,
    branchSourceControlProvider,
  );
  const openPrLink = useOpenPrLink(threadRef);
  const { currentLink, pr, number, url } = displayed;
  const projects = useProjects();
  const parsed =
    currentLink === null ? null : sourceControlClients.parseChangeRequestUrl(currentLink.url);
  const candidates = [
    ...(project === null ? [] : [project]),
    ...projects.filter(
      (candidate) =>
        candidate.environmentId === threadRef.environmentId && candidate.id !== project?.id,
    ),
  ];
  const supportsWebTargets = useSupportsWebTargets(threadRef.environmentId);
  const rowProject =
    currentLink === null
      ? project
      : parsed === null
        ? null
        : (findProjectOnChangeRequestHost(
            candidates,
            parsed.link,
            parsed.definition.kind,
            () => supportsWebTargets,
          ) ?? null);
  if (number === undefined || url === undefined) return null;
  return (
    <ThreadDetailsPrRows
      threadRef={threadRef}
      projectId={thread?.projectId ?? null}
      links={thread?.pullRequests ?? []}
      currentLink={currentLink}
      onOpenLink={openPrLink}
      environmentId={threadRef.environmentId}
      pr={pr}
      number={number}
      status={displayed.status}
      project={rowProject}
      mergePreferenceProjectId={project?.id ?? null}
      label={`#${number}${pr?.title.trim() ? `: ${pr.title}` : ""}`}
      onOpen={(event) => openPrLink(event, url)}
      composerTarget={composerTarget}
      {...(onActed ? { onActed } : {})}
    />
  );
}
