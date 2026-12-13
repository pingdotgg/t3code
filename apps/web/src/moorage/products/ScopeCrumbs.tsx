import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ReactNode } from "react";

import {
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "~/components/WorkspaceBreadcrumb";
import { ALL, ProductCrumb, ProjectCrumb } from "./Crumbs";
import { PageCrumb, useScopeNavigation, type MooragePage } from "./PageCrumb";
import { isCheckoutOf } from "./scope";
import { ALL_SCOPE, allProjects, findProject, useLastProjectSlug, useProducts } from "./store";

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
  useProducts();
  const nav = useScopeNavigation(page);
  const project = findProject(useLastProjectSlug());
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
      {nav.dialog}
    </>
  );
}

/**
 * A thread's breadcrumb: `Product / Project / Threads / title`. Under All, and for a thread in a
 * folder that belongs to no Project, it is All and T3 Code's own project crumb (`children`).
 */
export function ThreadScopeCrumbs({
  project,
  children,
}: {
  readonly project: EnvironmentProject | null;
  readonly children: ReactNode;
}) {
  useProducts();
  const nav = useScopeNavigation("threads");
  const everything = useLastProjectSlug() === ALL_SCOPE;
  if (project === null) return children;
  // Under All the first crumb stays All, whichever Project the open thread belongs to: only a
  // choice in the breadcrumb changes the scope.
  const linked = everything
    ? undefined
    : allProjects().find((entry) => isCheckoutOf(entry, project));
  const scope = linked?.slug ?? ALL_SCOPE;
  return (
    <>
      <WorkspaceBreadcrumbItem className="shrink">
        <ProductCrumb productName={linked?.product ?? ALL} onPick={nav.switchProject} />
      </WorkspaceBreadcrumbItem>
      <WorkspaceBreadcrumbSeparator />
      {linked ? (
        <>
          <WorkspaceBreadcrumbItem className="shrink">
            <ProjectCrumb project={linked} current={false} onPick={nav.switchProject} />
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
          onPick={(target) => nav.goToPage(target, scope)}
        />
      </WorkspaceBreadcrumbItem>
      <WorkspaceBreadcrumbSeparator />
      {nav.dialog}
    </>
  );
}
