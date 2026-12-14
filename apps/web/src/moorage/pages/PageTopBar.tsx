/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { PlusIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { ScopeItems } from "../products/Crumbs";
import type { WorkScope } from "../products/data";
import { PageCrumb, useScopeNavigation } from "../products/PageCrumb";
import { useCutTooltip } from "../sidebar/cutTooltip";

/** Where you are, and New thread. Run is on the Milestone and Start on the item. */
export function PageTopBar({
  scope,
  view,
  onLeave,
  onNewThread,
}: {
  readonly scope: WorkScope;
  readonly view: "work" | "goals" | "milestones";
  /** Before another page is chosen, so an item open on a phone does not cover it. */
  readonly onLeave: () => void;
  readonly onNewThread: () => void;
}) {
  const nav = useScopeNavigation(view);
  const tooltip = useCutTooltip("New thread", "bottom");
  return (
    <WorkspacePageHeader electron={isElectron} className="@container/top-bar gap-2">
      <WorkspaceBreadcrumb ariaLabel="Project" className="min-w-0">
        <ScopeItems scope={scope} onPick={nav.switchProject} />
        <WorkspaceBreadcrumbItem current className="shrink-0">
          <h1 className="flex min-w-0">
            <PageCrumb
              page={view}
              onPick={(target) => {
                onLeave();
                nav.goToPage(target, scope.slug);
              }}
            />
          </h1>
        </WorkspaceBreadcrumbItem>
      </WorkspaceBreadcrumb>
      <div className="min-w-0 flex-1" />
      <Button size="sm" onClick={onNewThread} {...tooltip}>
        <PlusIcon />
        <span data-cut-name className="@max-xl/top-bar:sr-only">
          New thread
        </span>
      </Button>
    </WorkspacePageHeader>
  );
}
