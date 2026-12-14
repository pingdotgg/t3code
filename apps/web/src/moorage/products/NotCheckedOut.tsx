/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { FolderGit2Icon, GitForkIcon, PlusIcon } from "lucide-react";
import type { ReactNode } from "react";

import { PullRequestListGhost } from "~/components/pullRequest/PullRequestGhosts";
import { Button } from "~/components/ui/button";
import {
  Empty,
  EmptyContent,
  EmptyDescription,
  EmptyHeader,
  EmptyMedia,
  EmptyTitle,
} from "~/components/ui/empty";
import { useAllEnvironmentShellsBootstrapped } from "~/state/entities";
import type { ProjectEntry } from "./data";
import { setFirstStart } from "./firstStart";
import { listsPullRequestsOf, repositoryLabel } from "./repository";
import { useProjectScope } from "./scope";

export const notCheckedOutTitle = (project: ProjectEntry) =>
  `${project.name} is not on a connected computer`;

const WHAT = { threads: "threads", issues: "issues", "pull-requests": "pull requests" } as const;

export function NotCheckedOut({
  project,
  page,
}: {
  readonly project: ProjectEntry;
  readonly page: keyof typeof WHAT;
}) {
  return (
    <Empty>
      <EmptyMedia variant="icon">
        <FolderGit2Icon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>{notCheckedOutTitle(project)}</EmptyTitle>
        <EmptyDescription>
          {`Its ${WHAT[page]} show here once ${repositoryLabel(project.repository)} is checked out on one.`}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button size="sm" onClick={() => setFirstStart(project)}>
          <PlusIcon />
          Start work
        </Button>
      </EmptyContent>
    </Empty>
  );
}

/** What a list page shows instead of a list it cannot read for the Project. Null when it can. */
export function useListGap(page: "issues" | "pull-requests"): ReactNode {
  const scope = useProjectScope();
  const known = useAllEnvironmentShellsBootstrapped();
  if (scope === null) return null;
  if (scope.checkouts.length === 0)
    return known ? (
      <NotCheckedOut project={scope.project} page={page} />
    ) : (
      <PullRequestListGhost rows={7} />
    );
  if (
    page === "issues" ||
    scope.checkouts.some((checkout) => listsPullRequestsOf(scope.key, checkout))
  )
    return null;
  const upstream = scope.checkouts[0]?.repositoryIdentity?.displayName ?? "another repository";
  return (
    <Empty>
      <EmptyMedia variant="icon">
        <GitForkIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>{`This checkout reads the pull requests of ${upstream}`}</EmptyTitle>
        <EmptyDescription>
          {`${scope.project.name} is a fork. To read its own pull requests, run “gh repo set-default ${scope.key?.slice(scope.key.indexOf("/") + 1)}” in the checkout.`}
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}
