import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ReactNode } from "react";

import {
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "~/components/WorkspaceBreadcrumb";
import { ALL, ProductCrumb, ProjectCrumb } from "./Crumbs";
import { PageCrumb, useScopeNavigation, type MooragePage } from "./PageCrumb";
import { inScope, useProjectScope } from "./scope";
import { ALL_SCOPE, useLastProjectSlug, useProject } from "./store";

/**
 * `Product / Project / Page` at the start of a page's breadcrumb (Pull requests, Issues,
 * Workflows). It replaces the page's own title crumb, which becomes the page switcher.
 */
export function ScopeCrumbs({
  page,
  pageClassName,
  showPage = true,
}: {
  readonly page: MooragePage;
  readonly pageClassName?: string;
  /** False where the page's title is a back link of its own (Workflows while editing). */
  readonly showPage?: boolean;
}) {
  const nav = useScopeNavigation(page);
  const project = useProject(useLastProjectSlug());
  return (
    <>
      <WorkspaceBreadcrumbItem className="shrink">
        <ProductCrumb productName={project?.product ?? ALL} onPick={nav.switchProject} />
      </WorkspaceBreadcrumbItem>
      <WorkspaceBreadcrumbSeparator />
      {project ? (
        <>
          <WorkspaceBreadcrumbItem className="shrink">
            <ProjectCrumb project={project} current={false} onPick={nav.switchProject} />
          </WorkspaceBreadcrumbItem>
          <WorkspaceBreadcrumbSeparator />
        </>
      ) : null}
      {showPage ? (
        <WorkspaceBreadcrumbItem current {...(pageClassName ? { className: pageClassName } : {})}>
          <h1 className="min-w-0">
            <PageCrumb
              page={page}
              onPick={(target) => nav.goToPage(target, project?.slug ?? ALL_SCOPE)}
            />
          </h1>
        </WorkspaceBreadcrumbItem>
      ) : null}
    </>
  );
}

/**
 * A thread's breadcrumb: `Product / Project / Threads / title`. Opening a thread never changes the
 * scope, so the first crumbs stay what was chosen, and a thread of another repository, like every
 * thread under All, also names T3 Code's own project (`children`).
 */
export function ThreadScopeCrumbs({
  project,
  children,
}: {
  readonly project: EnvironmentProject | null;
  readonly children: ReactNode;
}) {
  const nav = useScopeNavigation("threads", project);
  const scope = useProjectScope();
  const inside =
    scope !== null &&
    project !== null &&
    inScope(scope, { environmentId: project.environmentId, projectId: project.id });
  return (
    <>
      <WorkspaceBreadcrumbItem className="shrink">
        <ProductCrumb productName={scope?.project.product ?? ALL} onPick={nav.switchProject} />
      </WorkspaceBreadcrumbItem>
      <WorkspaceBreadcrumbSeparator />
      {scope ? (
        <>
          <WorkspaceBreadcrumbItem className="shrink">
            <ProjectCrumb project={scope.project} current={false} onPick={nav.switchProject} />
          </WorkspaceBreadcrumbItem>
          <WorkspaceBreadcrumbSeparator />
        </>
      ) : (
        children
      )}
      <WorkspaceBreadcrumbItem className="shrink-0">
        <PageCrumb
          page="threads"
          current={false}
          onPick={(target) => nav.goToPage(target, scope?.project.slug ?? ALL_SCOPE)}
        />
      </WorkspaceBreadcrumbItem>
      <WorkspaceBreadcrumbSeparator />
      {scope === null || inside ? null : children}
    </>
  );
}
