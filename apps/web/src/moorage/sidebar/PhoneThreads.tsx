/* oxlint-disable t3code/no-untranslated-copy -- prototype copy, English only */
import { ArrowLeftIcon } from "lucide-react";

import { Button } from "~/components/ui/button";
import { useSidebar, useSidebarMobile } from "~/components/ui/sidebar";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "~/components/WorkspaceBreadcrumb";
import { useHandleNewThread } from "~/hooks/useHandleNewThread";
import { useShownThreadRouteTarget } from "~/hooks/useShownThreadRouteTarget";
import { ScopeItems } from "../products/Crumbs";
import { ALL_SCOPE } from "../products/data";
import { PageCrumb, useScopeNavigation } from "../products/PageCrumb";
import { useLastScopeSlug, useScope } from "../products/store";
import { usePageSidebarName } from "./pages";

/**
 * Whether a phone shows a thread. Its title takes the whole top bar there, so the button beside it
 * leads back to the thread list, which has the crumbs at its top.
 */
export function useIsPhoneThread(): boolean {
  const { isMobile } = useSidebarMobile();
  return useShownThreadRouteTarget().shownTarget !== null && isMobile;
}

/** In place of T3 Code's sidebar button: the thread list is the sidebar. */
export function BackToThreads() {
  const { toggleSidebar } = useSidebar();
  return (
    <Button
      size="icon"
      variant="ghost"
      aria-label="Back to Threads"
      className="pointer-events-auto size-[var(--workspace-titlebar-control-size)]!"
      onClick={toggleSidebar}
    >
      <ArrowLeftIcon className="size-4" />
    </Button>
  );
}

function Crumbs() {
  const { activeThread, activeDraftThread } = useHandleNewThread();
  const open = activeThread ?? activeDraftThread;
  const nav = useScopeNavigation(
    "threads",
    open ? { environmentId: open.environmentId, id: open.projectId } : null,
  );
  const scope = useScope(useLastScopeSlug());
  const { setOpenMobile } = useSidebarMobile();
  return (
    <WorkspaceBreadcrumb
      ariaLabel="Project"
      className="@container/top-bar relative z-10 flex-[99] pl-1.5"
    >
      <ScopeItems scope={scope} onPick={nav.switchProject} />
      <WorkspaceBreadcrumbItem current className="shrink-0">
        <PageCrumb
          page="threads"
          onPick={(target) => {
            setOpenMobile(false);
            nav.goToPage(target, scope?.slug ?? ALL_SCOPE);
          }}
        />
      </WorkspaceBreadcrumbItem>
    </WorkspaceBreadcrumb>
  );
}

/** Where you are, at the top of a phone's thread list. */
export function PhoneThreadsCrumbs() {
  const { isMobile } = useSidebarMobile();
  return usePageSidebarName() === null && isMobile ? <Crumbs /> : null;
}
