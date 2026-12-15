import { scopedProjectKey, scopeProjectRef } from "@t3tools/client-runtime/environment";
import { filterSearchableThreads } from "@t3tools/client-runtime/state/thread-search";
import type { EnvironmentId, ThreadId } from "@t3tools/contracts";
import { CheckIcon, MessageSquareIcon } from "lucide-react";
import { T, useGT, Var } from "gt-react";
import { useState } from "react";

import { useProjects, useVisibleThreadShells } from "~/state/entities";
import { useConnectedEnvironmentIds, useEnvironment } from "~/state/environments";
import { useThreadSearch } from "~/state/queries";
import { textDirection } from "~/textDirection";

import { threadLinkCandidates, threadLinkMatcher } from "./ThreadLinkPicker.logic";
import { Command, CommandInput, CommandItem, CommandList } from "./ui/command";
import { PickerRowContent } from "./ui/picker-row-content";

type ThreadShell = ReturnType<typeof useVisibleThreadShells>[number];

/** Search over an environment's unarchived threads, to link one to a pull request or an issue. */
export function ThreadLinkPicker({
  environmentId,
  pending,
  isLinked,
  onSelect,
}: {
  environmentId: EnvironmentId;
  pending: boolean;
  isLinked: (thread: ThreadShell) => boolean;
  onSelect: (threadId: ThreadId) => void;
}) {
  const gt = useGT();
  const threads = useVisibleThreadShells();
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
  const projectNameFor = (thread: ThreadShell) =>
    projectNames.get(scopedProjectKey(scopeProjectRef(thread.environmentId, thread.projectId)));
  const matches = threadLinkMatcher(query);
  const { candidates, matchesElsewhere } = threadLinkCandidates(
    filterSearchableThreads(threads),
    environmentId,
    (thread) => matches(`${thread.title} ${projectNameFor(thread) ?? ""}`),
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
