/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { WorkflowsEmpty } from "~/components/workflows/WorkflowsEmpty";
import { notCheckedOutTitle } from "./NotCheckedOut";
import { repositoryLabel } from "./repository";
import type { ProjectScope } from "./scope";

export function NoRunsInProject({ scope }: { readonly scope: ProjectScope }) {
  const { project, checkouts } = scope;
  return (
    <WorkflowsEmpty
      title={
        checkouts.length === 0 ? notCheckedOutTitle(project) : `No workflow runs in ${project.name}`
      }
      description={`A run shows here when its pull request, issue or thread is in ${repositoryLabel(project.repository)}. Choose All to see every run.`}
    />
  );
}
