import { useAtomValue } from "@effect/atom-react";
import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import type { EnvironmentThreadShell } from "@t3tools/client-runtime/state/shell";
import { filterSearchableThreads } from "@t3tools/client-runtime/state/thread-search";
import {
  threadPullRequestKeysEqual,
  visibleThreadPullRequests,
} from "@t3tools/client-runtime/thread-pull-requests";
import {
  type EnvironmentId,
  type ThreadId,
  type ThreadIssueLink,
  type ThreadPullRequestLink,
  threadIssueKeysEqual,
} from "@t3tools/contracts";
import { Atom } from "effect/reactivity";
import { CheckIcon, MessageSquareIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useProjects } from "~/state/entities";
import { useConnectedEnvironmentIds, useEnvironment } from "~/state/environments";
import { useThreadSearch } from "~/state/queries";
import { environmentThreadShells } from "~/state/threads";
import { textDirection } from "~/textDirection";

import { threadLinkCandidates, threadLinkMatcher } from "./ThreadLinkPicker.logic";
import { Command, CommandInput, CommandItem, CommandList } from "./ui/command";
import { PickerRowContent } from "./ui/picker-row-content";

function sameThreadIssues(
  previous: readonly ThreadIssueLink[] | undefined,
  next: readonly ThreadIssueLink[] | undefined,
): boolean {
  if (previous === next) return true;
  const a = previous ?? [];
  const b = next ?? [];
  if (a.length !== b.length) return false;
  return a.every((item, index) => {
    const other = b[index];
    return other !== undefined && threadIssueKeysEqual(item, other);
  });
}

function sameThreadPullRequests(
  previous: readonly ThreadPullRequestLink[] | undefined,
  next: readonly ThreadPullRequestLink[] | undefined,
): boolean {
  if (previous === next) return true;
  const a = visibleThreadPullRequests(previous ?? []);
  const b = visibleThreadPullRequests(next ?? []);
  if (a.length !== b.length) return false;
  return a.every((item, index) => {
    const other = b[index];
    return other !== undefined && threadPullRequestKeysEqual(item, other);
  });
}

const threadLinkPickerThreadsAtomFamily = Atom.family((environmentId: EnvironmentId) =>
  Atom.make((get) => {
    const searchable = filterSearchableThreads(
      get(environmentThreadShells.visibleThreadShellsAtom),
    ).filter((thread) => thread.archivedAt === null);
    const local = searchable
      .filter((thread) => thread.environmentId === environmentId)
      .toSorted((left, right) => right.updatedAt.localeCompare(left.updatedAt));
    const elsewhere = searchable
      .filter((thread) => thread.environmentId !== environmentId)
      .toSorted(
        (left, right) =>
          left.environmentId.localeCompare(right.environmentId) || left.id.localeCompare(right.id),
      );
    return [...local, ...elsewhere];
  }).pipe(
    Atom.withEquality(
      (
        previous: ReadonlyArray<EnvironmentThreadShell>,
        next: ReadonlyArray<EnvironmentThreadShell>,
      ) =>
        previous.length === next.length &&
        previous.every((thread, index) => {
          const other = next[index];
          return (
            other !== undefined &&
            thread.environmentId === other.environmentId &&
            thread.id === other.id &&
            thread.projectId === other.projectId &&
            thread.title === other.title &&
            (thread.environmentId !== environmentId ||
              (sameThreadIssues(thread.issues, other.issues) &&
                sameThreadPullRequests(thread.pullRequests, other.pullRequests)))
          );
        }),
    ),
    Atom.setIdleTTL(5 * 60_000),
  ),
);

/** Search over an environment's unarchived threads, to link one to a pull request or an issue. */
export function ThreadLinkPicker({
  environmentId,
  pending,
  isLinked,
  onSelect,
}: {
  environmentId: EnvironmentId;
  pending: boolean;
  isLinked: (thread: EnvironmentThreadShell) => boolean;
  onSelect: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const threads = useAtomValue(threadLinkPickerThreadsAtomFamily(environmentId));
  const projects = useProjects();
  const otherEnvironmentIds = useConnectedEnvironmentIds().filter((id) => id !== environmentId);
  const environmentName = useEnvironment(environmentId)?.label;
  const environmentLabel = environmentName ? (
    <span data-privacy="project">{environmentName}</span>
  ) : (
    gt`this environment`
  );
  const [query, setQuery] = useState("");
  // Mounts older settled threads matching the query, which shells may leave out.
  const localSearch = useThreadSearch([environmentId], query, { titlesOnly: true });
  const otherSearch = useThreadSearch(otherEnvironmentIds, query, { titlesOnly: true });
  const projectNames = new Map(
    projects.map((project) => [
      scopedProjectKey(scopeProjectRef(project.environmentId, project.id)),
      project.title,
    ]),
  );
  const projectNameFor = (thread: EnvironmentThreadShell) =>
    projectNames.get(scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)));
  const matches = threadLinkMatcher(query);
  const { candidates, matchesElsewhere } = threadLinkCandidates(threads, environmentId, (thread) =>
    matches(`${thread.title} ${projectNameFor(thread) ?? ""}`),
  );
  // An older match elsewhere only reaches the shells once its environment's search answers.
  const searchStatus = localSearch.isPending
    ? gt`Searching…`
    : localSearch.failed
      ? gt`Search failed`
      : otherSearch.isPending && !matchesElsewhere
        ? gt`Searching…`
        : null;
  return (
    <Command mode="none" value={query} onValueChange={setQuery} aria-label={gt`Choose a thread`}>
      <CommandInput placeholder={gt`Search threads or projects...`} disabled={pending} />
      <CommandList className="max-h-80 overflow-y-auto">
        {candidates.length === 0 ? (
          <div role="status" className="px-3 py-6 text-center text-sm text-muted-foreground">
            {searchStatus ??
              (matchesElsewhere ? (
                query.trim() === "" ? (
                  <T>
                    No active threads on <Var>{environmentLabel}</Var>. Threads on other
                    environments can't be linked here.
                  </T>
                ) : (
                  <T>
                    No matching active threads on <Var>{environmentLabel}</Var>. Threads on other
                    environments can't be linked here.
                  </T>
                )
              ) : (
                <T>No active threads found.</T>
              ))}
          </div>
        ) : (
          candidates.map((thread) => {
            const linked = isLinked(thread);
            const projectName = projectNameFor(thread);
            return (
              <CommandItem
                key={thread.id}
                value={thread.id}
                disabled={pending || linked}
                onClick={() => onSelect(thread.id)}
              >
                <PickerRowContent
                  icon={<MessageSquareIcon aria-hidden className="size-4 shrink-0" />}
                  title={
                    <span
                      data-privacy={thread.title ? "title" : undefined}
                      className="truncate"
                      dir={textDirection(thread.title)}
                    >
                      {thread.title || gt`Untitled thread`}
                    </span>
                  }
                  description={
                    projectName ? (
                      <span
                        data-privacy="project"
                        className="truncate text-xs text-muted-foreground"
                        dir={textDirection(projectName)}
                      >
                        {projectName}
                      </span>
                    ) : null
                  }
                />
                {linked ? (
                  <>
                    <CheckIcon aria-hidden className="size-3.5" />
                    <span className="text-xs text-muted-foreground">
                      <T context="thread is linked">Linked</T>
                    </span>
                  </>
                ) : null}
              </CommandItem>
            );
          })
        )}
      </CommandList>
    </Command>
  );
}
