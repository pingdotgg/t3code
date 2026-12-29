import { T, useGT } from "gt-react";
import type { ReactNode } from "react";

import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { WorkspaceBreadcrumb, WorkspaceBreadcrumbItem } from "../WorkspaceBreadcrumb";
import { WorkspacePageHeader } from "../WorkspacePageHeader";

/** Messaging's top bar. With a `title` it names an open conversation, at Slack's title size. */
export function MessagingHeader({
  title,
  icon,
  trailingEdge = true,
  hideTitle = false,
  children,
}: {
  readonly title?: string;
  readonly icon?: ReactNode;
  /** False when another pane's header sits to its right and reserves the window controls. */
  readonly trailingEdge?: boolean;
  /**
   * For pages with no conversation open, whose own heading already says Messaging: the title is
   * for screen readers only and the bar has no fill or divider, leaving just the window drag strip.
   */
  readonly hideTitle?: boolean;
  readonly children?: ReactNode;
}) {
  const gt = useGT();
  return (
    <WorkspacePageHeader
      data-chat-header={hideTitle ? undefined : ""}
      electron={isElectron}
      reserveNativeControls={isElectron && trailingEdge}
      className={cn("relative", !hideTitle && "border-border border-b bg-background")}
    >
      <div className="flex min-w-0 flex-1 items-center gap-2">
        {icon}
        <WorkspaceBreadcrumb ariaLabel={gt`Ping breadcrumb`} className="min-w-0 shrink">
          <WorkspaceBreadcrumbItem current>
            <h1
              className={cn(
                "truncate",
                title !== undefined && "font-bold text-lg",
                hideTitle && "sr-only",
              )}
            >
              {title ?? <T>Ping</T>}
            </h1>
          </WorkspaceBreadcrumbItem>
        </WorkspaceBreadcrumb>
        {children}
      </div>
    </WorkspacePageHeader>
  );
}
