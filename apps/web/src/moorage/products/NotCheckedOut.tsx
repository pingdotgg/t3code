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
import { setFirstStart } from "./firstStart";
import { isCheckoutOf, repositoryKey, repositoryLabel } from "./repository";
import { readsOwnPullRequests, useProjectScope, type ProjectScope } from "./scope";

export const notCheckedOutTitle = ({ name, projects }: ProjectScope) =>
  projects.length === 1
    ? `${projects[0]!.name} is not on a connected computer`
    : `None of ${name}'s projects is on a connected computer`;

const WHAT = { threads: "threads", issues: "issues", "pull-requests": "pull requests" } as const;

export function NotCheckedOut({
  scope,
  page,
}: {
  readonly scope: ProjectScope;
  readonly page: keyof typeof WHAT;
}) {
  return (
    <Empty>
      <EmptyMedia variant="icon">
        <FolderGit2Icon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>{notCheckedOutTitle(scope)}</EmptyTitle>
        <EmptyDescription>
          {`Its ${WHAT[page]} show here once ${
            scope.projects.length === 1
              ? repositoryLabel(scope.projects[0]!.repository)
              : "one of its repositories"
          } is checked out on one.`}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button size="sm" onClick={() => setFirstStart(scope.projects)}>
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
    return known ? <NotCheckedOut scope={scope} page={page} /> : <PullRequestListGhost rows={7} />;
  if (
    page === "issues" ||
    scope.checkouts.some((checkout) => readsOwnPullRequests(scope, checkout))
  )
    return null;
  const fork = scope.checkouts[0]!;
  const upstream = fork.repositoryIdentity?.displayName ?? "another repository";
  const project = scope.projects.find((entry) =>
    isCheckoutOf(repositoryKey(entry.repository), fork),
  )!;
  const repository = repositoryLabel(project.repository);
  return (
    <Empty>
      <EmptyMedia variant="icon">
        <GitForkIcon />
      </EmptyMedia>
      <EmptyHeader>
        <EmptyTitle>{`This checkout reads the pull requests of ${upstream}`}</EmptyTitle>
        <EmptyDescription>
          {`${project.name} is a fork. To read its own pull requests, run “gh repo set-default ${repository.slice(repository.indexOf("/") + 1)}” in the checkout.`}
        </EmptyDescription>
      </EmptyHeader>
    </Empty>
  );
}
