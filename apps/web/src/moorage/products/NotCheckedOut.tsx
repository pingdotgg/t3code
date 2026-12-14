/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { FolderGit2Icon, MonitorDownIcon } from "lucide-react";
import { useEffect, type ComponentProps, type ReactNode } from "react";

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
import { WorkspacePageContainer } from "~/components/WorkspacePageContainer";
import { setFirstStart } from "./firstStart";
import { repositoryLabel } from "./repository";
import { rememberHiddenRepositories } from "./repositoryChoice";
import { useProjectScope, useRepositories, type ProjectScope } from "./scope";

const notCheckedOutTitle = ({ name, projects }: ProjectScope) =>
  projects.length === 1
    ? `${projects[0]!.name} is not on a connected computer`
    : `None of ${name}'s projects is on a connected computer`;

const WHAT = {
  threads: "threads",
  issues: "issues",
  "pull-requests": "pull requests",
  workflows: "workflow runs",
} as const;

/** What every page shows for a Project whose code is on no connected computer. */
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
          {`Its ${WHAT[page]} show here once the code of ${
            scope.projects.length === 1
              ? repositoryLabel(scope.projects[0]!.repository)
              : "one of them"
          } is on one.`}
        </EmptyDescription>
      </EmptyHeader>
      <EmptyContent>
        <Button size="sm" onClick={() => setFirstStart(scope.projects)}>
          <MonitorDownIcon />
          Get the code
        </Button>
      </EmptyContent>
    </Empty>
  );
}

/** The same on a page that is no list, at the height the lists show it. */
export function NotCheckedOutPage(props: ComponentProps<typeof NotCheckedOut>) {
  return (
    <div className="scrollbar-gutter-both min-h-0 flex-1 overflow-y-auto">
      <WorkspacePageContainer width="expanded" className="min-h-full">
        <NotCheckedOut {...props} />
      </WorkspacePageContainer>
    </div>
  );
}

/** What a list page shows instead of a list it cannot read for the Project. Null when it can. */
export function useListGap(page: "issues" | "pull-requests"): ReactNode {
  const scope = useProjectScope();
  const { known, hidden } = useRepositories();
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- keeps what this browser hid for the next visit's first request, which goes out before the folders are known
  useEffect(() => {
    if (known) rememberHiddenRepositories(hidden);
  }, [known, hidden]);
  if (scope === null) return null;
  if (scope.checkouts.length === 0)
    return known ? <NotCheckedOut scope={scope} page={page} /> : <PullRequestListGhost rows={7} />;
  return null;
}
