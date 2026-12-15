import { useGT } from "gt-react";
import { useUiTranslation } from "../../hooks/useUiTranslation";
import {
  HistoryIcon,
  SearchIcon,
  PlusIcon,
  SquarePenIcon,
  FolderIcon,
  FolderPlusIcon,
  XIcon,
} from "lucide-react";
import {
  useState,
  useEffect,
  useRef,
  type ComponentProps,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
  type ReactNode,
  type RefObject,
} from "react";

import { cn } from "~/lib/utils";
import { Button } from "../ui/button";
import { SidebarInput, SidebarMenuButton } from "../ui/sidebar";
import {
  Menu,
  MenuTrigger,
  MenuPopup,
  MenuItem,
  MenuItemLabel,
  MenuSeparator,
  MenuShortcut,
} from "../ui/menu";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { textDirection } from "~/textDirection";
import { useSearchQueryHistoryStore } from "../../searchQueryHistoryStore";

export interface SidebarThreadHeaderProps {
  projectScope: ReactNode;
  activeProjectScopeLabel?: string | null | undefined;
  onClearProjectScope?: (() => void) | undefined;
  onNewThread: (event: ReactMouseEvent) => void;
  newThreadDisabled: boolean;
  newThreadShortcutLabel: string | null | undefined;
  onAddProject: () => void;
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
  projectScope,
  activeProjectScopeLabel,
  onClearProjectScope,
  onNewThread,
  newThreadDisabled,
  newThreadShortcutLabel,
  onAddProject,
  searchInputRef,
  searchQuery,
  onSearchQueryChange,
  onSearchKeyDown,
  isSearching,
  searchResultCount,
  activeSearchResultIndex,
  onClearSearch,
}: SidebarThreadHeaderProps) {
  const t = useUiTranslation();
  const gt = useGT();
  const history = useSearchQueryHistoryStore();
  const [searchOpen, setSearchOpen] = useState(false);
  const [createOpen, setCreateOpen] = useState(false);
  const returnSearchFocus = useRef(false);
  const expanded = searchOpen || searchQuery.length > 0;
  // oxlint-disable-next-line t3code/no-unreasoned-state-sync -- focuses the search input after the user expands it
  useEffect(() => {
    if (searchOpen) searchInputRef.current?.focus();
  }, [searchOpen, searchInputRef]);
  const resultsVisible = isSearching && searchResultCount > 0;
  // Shrinking results can remove the active option; never leave aria-activedescendant pointing at it.
  const activeResultExists = resultsVisible && activeSearchResultIndex < searchResultCount;

  return (
    <div className="flex flex-col gap-1">
      <div className="isolate flex min-w-0 items-center gap-1">
        {!expanded ? <div className="min-w-0 flex-1">{projectScope}</div> : null}
        {!expanded ? (
          <SidebarHeaderIconButton
            label={t("Search threads")}
            ref={(node) => {
              if (node && returnSearchFocus.current) {
                node.focus();
                returnSearchFocus.current = false;
              }
            }}
            onClick={() => setSearchOpen(true)}
          >
            <SearchIcon />
          </SidebarHeaderIconButton>
        ) : null}
        {expanded ? (
          <div className="flex h-8 min-w-0 flex-1 items-center gap-2 rounded-md px-2 py-1.5 text-sm font-medium text-sidebar-muted-foreground hover:bg-sidebar-row-hover hover:text-sidebar-foreground focus-within:bg-sidebar-row-hover focus-within:text-sidebar-foreground focus-within:ring-1 focus-within:ring-inset focus-within:ring-ring/70">
            <SearchIcon className="size-4 shrink-0 text-(--sidebar-icon-color)" />
            <SidebarInput
              ref={searchInputRef}
              nativeInput
              type="search"
              dir={textDirection(searchQuery) ?? "auto"}
              value={searchQuery}
              onChange={(event) => onSearchQueryChange(event.currentTarget.value)}
              onKeyDown={(event) => {
                if (
                  event.key === "Escape" &&
                  !event.nativeEvent.isComposing &&
                  searchQuery.length === 0
                ) {
                  event.preventDefault();
                  event.stopPropagation();
                  returnSearchFocus.current = true;
                  setSearchOpen(false);
                } else onSearchKeyDown(event);
              }}
              placeholder={t("Search threads")}
              aria-label={t("Search threads")}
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
            {history.queries.length > 0 ? (
              <Menu>
                <MenuTrigger
                  render={
                    <Button
                      size="icon-micro"
                      variant="ghost-muted"
                      aria-label={gt`Recent searches`}
                    />
                  }
                >
                  <HistoryIcon className="size-3" />
                </MenuTrigger>
                <MenuPopup align="end" finalFocus={searchInputRef}>
                  {history.queries.map((query) => (
                    <MenuItem key={query} onClick={() => onSearchQueryChange(query)}>
                      <MenuItemLabel dir={textDirection(query)}>{query}</MenuItemLabel>
                    </MenuItem>
                  ))}
                  <MenuSeparator />
                  <MenuItem
                    onClick={() => {
                      onSearchQueryChange("");
                      history.clear();
                    }}
                  >
                    <MenuItemLabel>{gt`Clear search history`}</MenuItemLabel>
                  </MenuItem>
                </MenuPopup>
              </Menu>
            ) : null}
            <Button
              type="button"
              size="icon-micro"
              variant="ghost-muted"
              className="shrink-0"
              aria-label={t(isSearching ? "Clear thread search" : "Close thread search")}
              onClick={() => {
                if (searchQuery.length > 0) {
                  onClearSearch();
                  searchInputRef.current?.focus();
                } else {
                  returnSearchFocus.current = true;
                  setSearchOpen(false);
                }
              }}
            >
              <XIcon className="size-3" />
            </Button>
          </div>
        ) : null}
        <Menu open={createOpen} onOpenChange={setCreateOpen}>
          <MenuTrigger
            render={
              <SidebarMenuButton
                size="icon"
                type="button"
                aria-label={gt`New thread or project`}
                className="relative size-7 shrink-0 not-pointer-fine:overflow-visible"
              />
            }
          >
            <PlusIcon
              className={cn(
                "transition-transform duration-150 motion-reduce:transition-none",
                createOpen && "rotate-45",
              )}
            />
            <span
              aria-hidden
              className="absolute left-1/2 top-1/2 -z-10 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
            />
          </MenuTrigger>
          <MenuPopup align="end">
            <MenuItem disabled={newThreadDisabled} onClick={onNewThread}>
              <SquarePenIcon />
              {t("New thread")}
              {newThreadShortcutLabel ? (
                <MenuShortcut>{newThreadShortcutLabel}</MenuShortcut>
              ) : null}
            </MenuItem>
            <MenuItem onClick={onAddProject}>
              <FolderPlusIcon />
              {t("Add project")}
            </MenuItem>
          </MenuPopup>
        </Menu>
      </div>
      {expanded && activeProjectScopeLabel ? (
        <div className="flex min-w-0 items-center gap-1.5 px-1.5 text-2xs text-sidebar-muted-foreground">
          <FolderIcon className="size-3 shrink-0 text-(--sidebar-icon-color)" aria-hidden="true" />
          <span className="min-w-0 flex-1 truncate">
            {t("Searching in {projects}", { projects: activeProjectScopeLabel })}
          </span>
          {onClearProjectScope ? (
            <SharedTooltipTrigger
              label={t("Show all projects")}
              render={
                <Button
                  type="button"
                  size="icon-micro"
                  variant="ghost-muted"
                  className="shrink-0"
                  aria-label={t("Show all projects")}
                  onClick={() => {
                    onClearProjectScope();
                    searchInputRef.current?.focus();
                  }}
                />
              }
              side="bottom"
            >
              <XIcon className="size-3" />
            </SharedTooltipTrigger>
          ) : null}
        </div>
      ) : null}
    </div>
  );
}

function SidebarHeaderIconButton({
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
          className={cn("relative size-7 shrink-0 not-pointer-fine:overflow-visible", className)}
        />
      }
      label={tooltip}
      side="bottom"
    >
      {children}
      <span
        aria-hidden
        className="absolute left-1/2 top-1/2 -z-10 size-[max(100%,3rem)] -translate-1/2 pointer-fine:hidden"
      />
    </SharedTooltipTrigger>
  );
}
