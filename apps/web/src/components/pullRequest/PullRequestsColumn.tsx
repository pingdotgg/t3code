import { T, useGT } from "gt-react";
import { SearchIcon } from "lucide-react";
import { type ReactNode, type RefObject } from "react";

import { isElectron } from "~/env";
import { cn } from "~/lib/utils";
import { CapyIconButton } from "../capy/CapyPage";
import { CapyRefreshButton, CapySearchRow } from "../capy/CapyListKit";
import { WorkspacePageHeader } from "../WorkspacePageHeader";
import { workspaceAreaProps } from "../../lib/workspaceFocus";

/**
 * The list half of the pull requests page in Capy's layout: a 44px title bar with search and
 * refresh, the search row it toggles, the toolbar (state pills and filter chips), then the list.
 */
export function PullRequestsColumn({
  refreshing,
  onRefresh,
  searchOpen,
  searchFocusKey,
  onSearchOpenChange,
  searchInput,
  toolbar,
  titlebarControls,
  rightPanelOpen,
  maximizedAway,
  listBody,
  scrollRef,
}: {
  refreshing: boolean;
  onRefresh: () => void;
  searchOpen: boolean;
  searchFocusKey: number;
  onSearchOpenChange: (open: boolean) => void;
  searchInput: ReactNode;
  toolbar: ReactNode;
  titlebarControls: ReactNode;
  rightPanelOpen: boolean;
  maximizedAway: boolean;
  listBody: ReactNode;
  scrollRef: RefObject<HTMLDivElement | null>;
}) {
  const gt = useGT();
  const contentArea = workspaceAreaProps("pull-requests", 1, gt`Pull requests`);
  return (
    <div
      {...contentArea}
      inert={maximizedAway}
      className={cn(
        "@container/pr-list flex min-h-0 min-w-0 flex-col overflow-x-hidden bg-background",
        maximizedAway ? "w-0 flex-none" : "flex-1",
      )}
    >
      <WorkspacePageHeader
        electron={isElectron}
        reserveNativeControls={!rightPanelOpen}
        className="relative gap-2 border-b border-border bg-background pr-2"
      >
        <h1 className="min-w-0 flex-1 truncate text-ui font-medium text-foreground">
          <T>Pull requests</T>
        </h1>
        <div className="flex shrink-0 items-center gap-0.5 [-webkit-app-region:no-drag]">
          <CapyIconButton
            label={gt`Search pull requests`}
            icon={SearchIcon}
            active={searchOpen}
            onClick={() => onSearchOpenChange(!searchOpen)}
          />
          <CapyRefreshButton
            label={gt`Refresh pull requests`}
            refreshing={refreshing}
            onRefresh={onRefresh}
          />
          {titlebarControls}
        </div>
      </WorkspacePageHeader>

      <div className="flex shrink-0 flex-col gap-2 px-2 pt-2">
        {searchOpen ? (
          <CapySearchRow focusKey={searchFocusKey} onClose={() => onSearchOpenChange(false)}>
            {searchInput}
          </CapySearchRow>
        ) : null}
        {toolbar}
      </div>

      <div ref={scrollRef} className="min-h-0 flex-1 overflow-y-auto px-2 pt-2 pb-6">
        {listBody}
      </div>
    </div>
  );
}
