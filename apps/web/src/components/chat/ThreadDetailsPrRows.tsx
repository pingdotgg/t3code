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
  resolveThreadPullRequestChains,
  threadPullRequestKeyOf,
} from "@t3tools/client-runtime/thread-pull-requests";
import { useMessages } from "gt-react";
import type { ComponentProps, MouseEvent as ReactMouseEvent } from "react";

import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  findProjectForChangeRequest,
  selectProjectForChangeRequest,
} from "@t3tools/client-runtime/change-request-links";
import type { ComposerThreadTarget } from "~/composerDraftStore";
import { useProjects, useQuietThreadShell } from "~/state/entities";
import { threadEnvironment } from "~/state/threads";
import { useAtomCommand } from "~/state/use-atom-command";
import { setThreadDetailsExpanded, useThreadDetailsExpanded } from "~/threadDetailsExpandedStore";

import { useOpenPrLink } from "../../lib/openPullRequestLink";
import {
  useLinkedPullRequestStatus,
  prStatusIndicator,
  useThreadDisplayedPullRequest,
} from "../ThreadStatusIndicators";

import { ThreadDetailsPrRow } from "./ThreadDetailsPrRow";

// The project a linked pull request is read through, as its stored summary picks it: the thread's
// own when it holds the repository, which needs no look at the other projects.
function linkedRowProject(
  projects: ReadonlyArray<EnvironmentProject>,
  environmentId: EnvironmentId,
  ownProject: EnvironmentProject | null,
  projectId: ProjectId | null,
  link: ThreadPullRequestLink,
): EnvironmentProject | null {
  if (ownProject !== null && findProjectForChangeRequest([ownProject], link)) return ownProject;
  return (
    selectProjectForChangeRequest(projects, link, {
      ownProjectId: projectId,
      environmentId,
      lendHostProject: true,
    }) ?? null
  );
}

function ThreadDetailsPrLinkRow({
  environmentId,
  projectId,
  ownProject,
  link,
  onOpen,
  onActed,
  onStopWatching,
  composerTarget,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  ownProject: EnvironmentProject | null;
  link: ThreadPullRequestLink;
  onOpen: (event: ReactMouseEvent<HTMLElement>) => void;
  onActed?: (() => void) | undefined;
  onStopWatching?: (() => void) | undefined;
  composerTarget?: ComposerThreadTarget | undefined;
}) {
  const m = useMessages();
  const projects = useProjects();
  const project =
    sourceControlClients.parseChangeRequestUrl(link.url)?.link === undefined
      ? null
      : linkedRowProject(projects, environmentId, ownProject, projectId, link);
  const linked = useLinkedPullRequestStatus(environmentId, projectId, link);
  const pr = linked?.pr ?? null;
  return (
    <ThreadDetailsPrRow
      environmentId={environmentId}
      pr={pr}
      checksState={linked?.checksState ?? null}
      number={link.number}
      reference={link}
      status={prStatusIndicator(pr, linked?.sourceControlProvider, m)}
      project={project}
      label={`#${link.number}${pr?.title ? `: ${pr.title}` : ""}`}
      onOpen={onOpen}
      onStopWatching={onStopWatching}
      composerTarget={composerTarget}
      {...(onActed ? { onActed } : {})}
    />
  );
}

function ThreadDetailsPrRows({
  threadRef,
  projectId,
  ownProject,
  links,
  currentLink,
  onOpenLink,
  ...row
}: ComponentProps<typeof ThreadDetailsPrRow> & {
  threadRef: ScopedThreadRef;
  projectId: ProjectId | null;
  ownProject: EnvironmentProject | null;
  links: ReadonlyArray<ThreadPullRequestLink>;
  currentLink: ThreadPullRequestLink | null;
  onOpenLink: (event: ReactMouseEvent<HTMLElement>, url: string) => void;
}) {
  const expanded = useThreadDetailsExpanded(threadRef, "pullRequests");
  const watch = useAtomCommand(threadEnvironment.watchPullRequest, { reportFailure: true });
  const stopWatching = (link: ThreadPullRequestLink | null) =>
    link?.watch === undefined
      ? undefined
      : () =>
          void watch({
            environmentId: threadRef.environmentId,
            input: {
              threadId: threadRef.threadId,
              host: link.host,
              repository: link.repository,
              number: link.number,
              watching: false,
            },
          });
  const currentRow = <ThreadDetailsPrRow {...row} onStopWatching={stopWatching(currentLink)} />;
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
              projectId={projectId}
              ownProject={ownProject}
              link={link}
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
  // Merge settings come from the project the pull request is read through.
  const rowProject =
    currentLink === null
      ? project
      : (linkedRowProject(
          projects,
          threadRef.environmentId,
          project,
          project?.id ?? thread?.projectId ?? null,
          currentLink,
        ) ?? project);
  if (number === undefined || url === undefined) return null;
  return (
    <ThreadDetailsPrRows
      threadRef={threadRef}
      projectId={thread?.projectId ?? null}
      ownProject={project}
      links={thread?.pullRequests ?? []}
      currentLink={currentLink}
      onOpenLink={openPrLink}
      environmentId={threadRef.environmentId}
      pr={pr}
      checksState={displayed.checksState}
      number={number}
      reference={currentLink}
      status={displayed.status}
      project={rowProject}
      label={`#${number}${pr?.title.trim() ? `: ${pr.title}` : ""}`}
      onOpen={(event) => openPrLink(event, url)}
      composerTarget={composerTarget}
      {...(onActed ? { onActed } : {})}
    />
  );
}
