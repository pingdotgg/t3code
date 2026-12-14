import { ThreadDetailsMoreButton } from "./ThreadDetailsControl";
import { LegendList } from "@legendapp/list/react";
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
import {
  useState,
  type ComponentProps,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
} from "react";

import { sourceControlClients } from "@t3tools/client-runtime/source-control-clients";
import {
  findProjectForChangeRequest,
  findProjectOnChangeRequestHost,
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

const MAX_UNVIRTUALIZED_LINKED_PR_ROWS = 8;

function scrollParentOf(node: HTMLElement): HTMLElement | null {
  for (let element = node.parentElement; element; element = element.parentElement) {
    const { overflowY } = getComputedStyle(element);
    if (overflowY === "auto" || overflowY === "scroll") return element;
  }
  return null;
}

/** Mounts only the rows near the surrounding scroller's viewport, since each row reads detail and checks. */
function VirtualizedLinkRows({
  links,
  renderLink,
}: {
  links: ReadonlyArray<ThreadPullRequestLink>;
  renderLink: (link: ThreadPullRequestLink) => ReactNode;
}) {
  // Scrolls with the card instead of nesting a scroller, so a long list keeps the card's layout.
  const [scroller, setScroller] = useState<HTMLElement | "window">();
  const findScroller = (node: HTMLDivElement | null) => {
    if (node) setScroller(scrollParentOf(node) ?? "window");
  };
  return (
    <div ref={findScroller} data-thread-details-pr-list>
      {scroller === undefined ? null : (
        <LegendList
          data={links}
          keyExtractor={threadPullRequestKeyOf}
          renderItem={({ item }) => renderLink(item)}
          extraData={renderLink}
          estimatedItemSize={28}
          recycleItems={false}
          {...(scroller === "window" ? { useWindowScroll: true } : { scrollElement: scroller })}
        />
      )}
    </div>
  );
}

function ThreadDetailsPrLinkRow({
  environmentId,
  projectId,
  link,
  onOpen,
  onActed,
  onStopWatching,
  composerTarget,
}: {
  environmentId: EnvironmentId;
  projectId: ProjectId | null;
  link: ThreadPullRequestLink;
  onOpen: (event: ReactMouseEvent<HTMLElement>) => void;
  onActed?: (() => void) | undefined;
  onStopWatching?: (() => void) | undefined;
  composerTarget?: ComposerThreadTarget | undefined;
}) {
  const m = useMessages();
  const projects = useProjects();
  const parsed = sourceControlClients.parseChangeRequestUrl(link.url)?.link;
  const project =
    parsed === undefined
      ? null
      : (findProjectOnChangeRequestHost(
          projects.filter((candidate) => candidate.environmentId === environmentId),
          parsed,
        ) ?? null);
  const linked = useLinkedPullRequestStatus(environmentId, projectId, link);
  const pr = linked?.pr ?? null;
  return (
    <ThreadDetailsPrRow
      environmentId={environmentId}
      pr={pr}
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
  links,
  currentLink,
  onOpenLink,
  ...row
}: ComponentProps<typeof ThreadDetailsPrRow> & {
  threadRef: ScopedThreadRef;
  projectId: ProjectId | null;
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

  const renderLink = (link: ThreadPullRequestLink) => (
    <ThreadDetailsPrLinkRow
      key={threadPullRequestKeyOf(link)}
      environmentId={row.environmentId}
      projectId={projectId}
      link={link}
      onOpen={(event) => onOpenLink(event, link.url)}
      onActed={row.onActed}
      onStopWatching={stopWatching(link)}
      composerTarget={row.composerTarget}
    />
  );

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
        rest.length > MAX_UNVIRTUALIZED_LINKED_PR_ROWS ? (
          <VirtualizedLinkRows links={rest} renderLink={renderLink} />
        ) : (
          <div data-thread-details-pr-list className="flex flex-col">
            {rest.map(renderLink)}
          </div>
        )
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
    currentLink === null
      ? undefined
      : sourceControlClients.parseChangeRequestUrl(currentLink.url)?.link;
  // Merge settings belong to the project holding the linked repository, the thread's own first.
  const rowProject =
    parsed === undefined || (project !== null && findProjectForChangeRequest([project], parsed))
      ? project
      : (findProjectForChangeRequest(
          projects.filter((candidate) => candidate.environmentId === threadRef.environmentId),
          parsed,
        ) ?? project);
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
