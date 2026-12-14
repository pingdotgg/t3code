/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { SidebarInset } from "~/components/ui/sidebar";
import { WorkspaceBreadcrumb } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { NotCheckedOutPage } from "./NotCheckedOut";
import type { ProjectScope } from "./scope";
import { ScopeCrumbs } from "./ScopeCrumbs";

/** The Threads page of a Project, or a Product, that has no checkout, and so no thread to open. */
export function ThreadsNotCheckedOut({ scope }: { readonly scope: ProjectScope }) {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron} className="@container/top-bar">
        <WorkspaceBreadcrumb ariaLabel="Project" className="min-w-0">
          <ScopeCrumbs page="threads" />
        </WorkspaceBreadcrumb>
      </WorkspacePageHeader>
      <NotCheckedOutPage scope={scope} page="threads" />
    </SidebarInset>
  );
}
