import { useGT } from "gt-react";
import { SearchIcon, SquarePenIcon, XIcon } from "lucide-react";
import {
  WORKING_THREAD_JUMP_KEYBINDING_COMMANDS,
  type ResolvedKeybindingsConfig,
  type ScopedThreadRef,
} from "@t3tools/contracts";
import {
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { cn } from "~/lib/utils";
import { shortcutLabelForCommand } from "../../keybindings";
import { threadShortcutContext, useWorkingJumpHintsVisible } from "../Sidebar.logic";
import { Button } from "../ui/button";
import { Kbd } from "../ui/kbd";
import { SidebarInput, SidebarMenuButton } from "../ui/sidebar";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";

interface WorkingThreadHeaderItem {
  key: string;
  label: string;
  current: "page" | undefined;
  projectName: string | null;
  title: string;
  icon: ReactNode;
  onSelect: () => void;
}

export interface SidebarThreadHeaderProps {
  hasProjects: boolean;
  projectScope: ReactNode;
  workingThreads: WorkingThreadHeaderItem[];
  keybindings: ResolvedKeybindingsConfig;
  routeThreadRef: ScopedThreadRef | null;
  onNewThread: (event: ReactMouseEvent) => void;
  newThreadDisabled: boolean;
  newThreadShortcutLabel: string | null | undefined;
  newThreadInProjectShortcutLabel: string | null | undefined;
  showNewThreadInProjectHint: boolean;
  searchInputRef: RefObject<HTMLInputElement | null>;
  searchQuery: string;
  onSearchQueryChange: (value: string) => void;
  onSearchKeyDown: (event: ReactKeyboardEvent<HTMLInputElement>) => void;
  isSearching: boolean;
  searchResultCount: number;
  activeSearchResultIndex: number;
  onClearSearch: () => void;
}

export function SidebarThreadHeader({
  hasProjects,
  projectScope,
  workingThreads,
  keybindings,
  routeThreadRef,
  onNewThread,
  newThreadDisabled,
  newThreadShortcutLabel,
  newThreadInProjectShortcutLabel,
  showNewThreadInProjectHint,
  searchInputRef,
  searchQuery,
  onSearchQueryChange,
  onSearchKeyDown,
  isSearching,
  searchResultCount,
  activeSearchResultIndex,
  onClearSearch,
}: SidebarThreadHeaderProps) {
  const gt = useGT();
  const showWorkingJumpHints = useWorkingJumpHintsVisible(workingThreads.length > 0);
  const shortcutOptions = showWorkingJumpHints
    ? { context: threadShortcutContext(routeThreadRef) }
    : undefined;
  const resultsVisible = isSearching && searchResultCount > 0;
  // Shrinking results can remove the active option; never leave aria-activedescendant pointing at it.
  const activeResultExists = resultsVisible && activeSearchResultIndex < searchResultCount;
  const newThreadLabel = newThreadShortcutLabel
    ? gt("New thread ({shortcut})", { shortcut: newThreadShortcutLabel })
    : gt("New thread");

  return (
    <div className={cn("flex items-center gap-1", showWorkingJumpHints && "flex-wrap")}>
      <div className="flex h-8 min-w-24 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70">
        <SearchIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
        <SidebarInput
          ref={searchInputRef}
          nativeInput
          type="search"
          data-thread-search-input=""
          value={searchQuery}
          onChange={(event) => onSearchQueryChange(event.currentTarget.value)}
          onKeyDown={onSearchKeyDown}
          placeholder={gt("Search", { $context: "search field placeholder" })}
          aria-label={gt("Search threads")}
          role="combobox"
          aria-autocomplete="list"
          aria-expanded={resultsVisible}
          aria-controls={resultsVisible ? "sidebar-thread-search-results" : undefined}
          aria-activedescendant={
            activeResultExists
              ? `sidebar-thread-search-result-${activeSearchResultIndex}`
              : undefined
          }
          className="min-w-0 flex-1"
        />
        {isSearching ? (
          <Button
            type="button"
            size="icon-micro"
            variant="ghost-muted"
            className="shrink-0"
            aria-label={gt("Clear thread search")}
            onClick={() => {
              onClearSearch();
              searchInputRef.current?.focus();
            }}
          >
            <XIcon className="size-3" />
          </Button>
        ) : null}
      </div>
      {workingThreads.length > 0 ? (
        <div
          role="group"
          aria-label={gt("Working", { $context: "sidebar section" })}
          className={cn(
            "scrollbar-gutter-both flex min-w-0 gap-0.5",
            showWorkingJumpHints
              ? "order-2 max-h-[40vh] w-full flex-col overflow-y-auto overscroll-y-contain"
              : "items-center overflow-x-auto overscroll-x-contain [scrollbar-width:none]",
          )}
        >
          {workingThreads.map(
            ({ key, label, current, projectName, title, icon, onSelect }, index) => {
              const shortcut = showWorkingJumpHints
                ? shortcutLabelForCommand(
                    keybindings,
                    WORKING_THREAD_JUMP_KEYBINDING_COMMANDS[index] ?? null,
                    shortcutOptions,
                  )
                : null;
              return (
                <SharedTooltipTrigger
                  key={key}
                  label={label}
                  render={
                    <SidebarMenuButton
                      type="button"
                      size={showWorkingJumpHints ? "sm" : "icon"}
                      aria-label={label}
                      aria-current={current}
                      isActive={current !== undefined}
                      onClick={onSelect}
                      className={cn("shrink-0", !showWorkingJumpHints && "size-7")}
                    />
                  }
                >
                  {icon}
                  {showWorkingJumpHints && projectName ? (
                    <span className="max-w-[38%] shrink-0 truncate font-normal text-sidebar-muted-foreground">
                      {projectName}
                    </span>
                  ) : null}
                  {showWorkingJumpHints ? (
                    <span className="min-w-0 flex-1 truncate text-sidebar-foreground">{title}</span>
                  ) : null}
                  {shortcut ? (
                    <Kbd aria-hidden className="shrink-0">
                      {shortcut}
                    </Kbd>
                  ) : null}
                </SharedTooltipTrigger>
              );
            },
          )}
        </div>
      ) : hasProjects ? (
        projectScope
      ) : null}
      <SidebarHeaderIconButton
        label={gt("New thread")}
        className="order-1"
        tooltip={
          showNewThreadInProjectHint ? (
            <span className="flex flex-col gap-0.5">
              <span>{newThreadLabel}</span>
              <span className="text-muted-foreground">
                {newThreadInProjectShortcutLabel
                  ? gt("New thread in current project: Shift+click ({shortcut})", {
                      shortcut: newThreadInProjectShortcutLabel,
                    })
                  : gt("New thread in current project: Shift+click")}
              </span>
            </span>
          ) : (
            newThreadLabel
          )
        }
        disabled={newThreadDisabled}
        onClick={onNewThread}
      >
        <SquarePenIcon />
      </SidebarHeaderIconButton>
    </div>
  );
}

export function SidebarHeaderIconButton({
  label,
  tooltip = label,
  className,
  children,
  ...rest
}: {
  label: string;
  tooltip?: ReactNode;
  className?: string | undefined;
  children?: ReactNode;
} & Omit<
  ComponentProps<typeof SidebarMenuButton>,
  "children" | "className" | "tooltip" | "aria-label"
>) {
  return (
    <SharedTooltipTrigger
      render={
        <SidebarMenuButton
          size="icon"
          type="button"
          aria-label={label}
          {...rest}
          className={cn("relative size-7 shrink-0", className)}
        />
      }
      label={tooltip}
    >
      {children}
      <span
        aria-hidden
        className="pointer-events-none absolute left-1/2 top-1/2 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
      />
    </SharedTooltipTrigger>
  );
}
