/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { WorkflowsEmpty } from "~/components/workflows/WorkflowsEmpty";
import { notCheckedOutTitle } from "./NotCheckedOut";
import { repositoryLabel } from "./repository";
import type { ProjectScope } from "./scope";

export function NoRunsInProject({ scope }: { readonly scope: ProjectScope }) {
  const where =
    scope.projects.length === 1
      ? repositoryLabel(scope.projects[0]!.repository)
      : `one of ${scope.name}'s repositories`;
  return (
    <WorkflowsEmpty
      title={
        scope.checkouts.length === 0
          ? notCheckedOutTitle(scope)
          : `No workflow runs in ${scope.name}`
      }
      description={`A run shows here when its pull request, issue or thread is in ${where}. Choose All to see every run.`}
    />
  );
}
