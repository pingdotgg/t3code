/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { SidebarInset } from "~/components/ui/sidebar";
import { WorkspaceBreadcrumb } from "~/components/WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "~/components/WorkspacePageHeader";
import { isElectron } from "~/env";
import { NotCheckedOut } from "./NotCheckedOut";
import type { ProjectScope } from "./scope";
import { ScopeCrumbs } from "./ScopeCrumbs";

/** The Threads page of a Project, or a Product, that has no checkout, and so no thread to open. */
export function ThreadsNotCheckedOut({ scope }: { readonly scope: ProjectScope }) {
  return (
    <SidebarInset className="h-dvh min-h-0 overflow-hidden overscroll-y-none">
      <WorkspacePageHeader electron={isElectron} className="border-b">
        <WorkspaceBreadcrumb ariaLabel="Project" className="min-w-0">
          <ScopeCrumbs page="threads" />
        </WorkspaceBreadcrumb>
      </WorkspacePageHeader>
      <div className="flex min-h-0 flex-1 flex-col justify-center p-6">
        <NotCheckedOut scope={scope} page="threads" />
      </div>
    </SidebarInset>
  );
}
