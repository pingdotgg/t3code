import type { EnvironmentProject } from "@t3tools/client-runtime/state/shell";
import type { ReactNode } from "react";

import { cn } from "~/lib/utils";
import {
  WorkspaceBreadcrumbItem,
  WorkspaceBreadcrumbSeparator,
} from "~/components/WorkspaceBreadcrumb";
import { useMediaQuery } from "~/hooks/useMediaQuery";
import { ScopeItems } from "./Crumbs";
import { ALL_SCOPE } from "./data";
import { PageCrumb, useScopeNavigation, type MooragePage } from "./PageCrumb";
import { inScope, useProjectScope } from "./scope";
import { useLastScopeSlug, useScope } from "./store";

/**
 * `Product / Project / Page` at the start of a page's breadcrumb (Pull requests, Issues,
 * Workflows). It replaces the page's own title crumb, which becomes the page switcher.
 */
export function ScopeCrumbs({
  page,
  pageClassName,
  showPage = true,
  yieldsScope = false,
}: {
  readonly page: MooragePage;
  readonly pageClassName?: string;
  /** False where the page's title is a back link of its own (Workflows while editing). */
  readonly showPage?: boolean;
  /** A narrow bar that also holds the page's filters leaves Product and Project out. */
  readonly yieldsScope?: boolean;
}) {
  const nav = useScopeNavigation(page);
  const scope = useScope(useLastScopeSlug());
  return (
    <>
      <ScopeItems scope={scope} onPick={nav.switchProject} yields={yieldsScope} />
      {showPage ? (
        <WorkspaceBreadcrumbItem current className={cn("shrink-0", pageClassName)}>
          <h1 className="flex min-w-0">
            <PageCrumb
              page={page}
              onPick={(target) => nav.goToPage(target, scope?.slug ?? ALL_SCOPE)}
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
 * thread under All, also names T3 Code's own project (`children`). On a phone the title needs the
 * room, and the crumbs are at the top of the thread list (see PhoneThreads).
 */
export function ThreadScopeCrumbs({
  project,
  children,
}: {
  readonly project: EnvironmentProject | null;
  readonly children: ReactNode;
}) {
  const nav = useScopeNavigation("threads", project);
  const found = useScope(useLastScopeSlug());
  const scope = useProjectScope();
  const phone = useMediaQuery("max-md");
  const inside =
    scope !== null &&
    project !== null &&
    inScope(scope, { environmentId: project.environmentId, projectId: project.id });
  return (
    <>
      {phone ? null : (
        <>
          <ScopeItems scope={found} onPick={nav.switchProject} />
          <WorkspaceBreadcrumbItem className="shrink-0">
            <PageCrumb
              page="threads"
              current={false}
              onPick={(target) => nav.goToPage(target, found?.slug ?? ALL_SCOPE)}
            />
          </WorkspaceBreadcrumbItem>
          <WorkspaceBreadcrumbSeparator />
        </>
      )}
      {inside ? null : children}
    </>
  );
}
