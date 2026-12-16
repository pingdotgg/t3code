import { T, useGT, useMessages } from "gt-react";
import {
  CheckCheckIcon,
  CheckIcon,
  ChevronDownIcon,
  EllipsisIcon,
  LayersIcon,
  PinIcon,
  PinOffIcon,
  PlusIcon,
  RotateCcwIcon,
  SettingsIcon,
} from "lucide-react";
import { useState, type MouseEvent as ReactMouseEvent } from "react";

import { cn } from "~/lib/utils";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { ProjectFavicon } from "../ProjectFavicon";
import { Button } from "../ui/button";
import { Popover, PopoverPopup, PopoverTrigger } from "../ui/popover";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  ARC_SPACE_COLORS,
  formatSpaceWorkspacePath,
  type ArcSpaceColorId,
  type ArcSpaceColorSpec,
} from "./arcSpaces";

export interface SidebarArcSpaceHeaderProps {
  readonly activeSpace: SidebarProjectSnapshot | null;
  readonly spaceColor: ArcSpaceColorSpec | null;
  readonly hasCustomColor: boolean;
  readonly totalSpacesCount: number;
  readonly pinnedCount: number;
  readonly pinnedCollapsed: boolean;
  readonly activeThreadCount: number;
  readonly canPinSpace: boolean;
  readonly onTogglePinnedCollapsed: () => void;
  readonly onSelectColor: (color: ArcSpaceColorId | null) => void;
  readonly onTogglePinSpace: () => void;
  readonly onNewThread: (event: ReactMouseEvent<HTMLElement>) => void;
  readonly onOpenProjectSettings: (event: ReactMouseEvent<HTMLElement>) => void;
  readonly onAddSpace: () => void;
  readonly onCleanActiveThreads?: (() => void) | undefined;
}

export function SidebarArcSpaceHeader({
  activeSpace,
  spaceColor,
  hasCustomColor,
  totalSpacesCount,
  pinnedCount,
  pinnedCollapsed,
  activeThreadCount,
  canPinSpace,
  onTogglePinnedCollapsed,
  onSelectColor,
  onTogglePinSpace,
  onNewThread,
  onOpenProjectSettings,
  onAddSpace,
  onCleanActiveThreads,
}: SidebarArcSpaceHeaderProps) {
  const gt = useGT();
  const messages = useMessages();
  const [optionsOpen, setOptionsOpen] = useState(false);

  if (!activeSpace) {
    return (
      <div
        data-arc-space-header="all"
        className="mt-1.5 flex items-center justify-between gap-2 px-1.5 py-1"
      >
        <div className="flex min-w-0 items-center gap-2">
          <span className="flex size-5 shrink-0 items-center justify-center rounded-md bg-sidebar-control-surface text-sidebar-muted-foreground">
            <LayersIcon className="size-3.5" aria-hidden />
          </span>
          <div className="min-w-0">
            <div className="truncate text-sm font-semibold tracking-tight text-sidebar-foreground">
              <T>All Spaces</T>
            </div>
          </div>
          <span className="rounded-full bg-sidebar-control-surface px-1.5 py-0.5 text-3xs font-medium tabular-nums text-sidebar-muted-foreground">
            {totalSpacesCount}
          </span>
        </div>
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt("Add project space")}
              onClick={onAddSpace}
              className="size-6 shrink-0"
            >
              <PlusIcon className="size-3.5" />
            </Button>
          }
          label={gt("Add project space")}
        />
      </div>
    );
  }

  const workspacePath = formatSpaceWorkspacePath(activeSpace.workspaceRoot);

  return (
    <div
      data-arc-space-header={activeSpace.projectKey}
      className="group/space-header mt-1.5 flex items-center justify-between gap-1.5 px-1 py-1"
    >
      <div className="flex min-w-0 flex-1 items-center gap-1.5">
        {pinnedCount > 0 ? (
          <SharedTooltipTrigger
            render={
              <button
                type="button"
                aria-label={
                  pinnedCollapsed ? gt("Expand pinned threads") : gt("Collapse pinned threads")
                }
                aria-expanded={!pinnedCollapsed}
                onClick={onTogglePinnedCollapsed}
                className={cn(
                  "flex size-5 shrink-0 cursor-pointer items-center justify-center rounded text-sidebar-muted-foreground transition-all hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
                  !pinnedCollapsed && "opacity-60 group-hover/space-header:opacity-100",
                )}
              >
                <ChevronDownIcon
                  className={cn(
                    "size-3.5 transition-transform duration-150",
                    pinnedCollapsed && "-rotate-90",
                  )}
                  aria-hidden
                />
              </button>
            }
            label={pinnedCollapsed ? gt("Show pinned threads") : gt("Hide pinned threads")}
          />
        ) : null}
        <span
          className="relative flex size-5 shrink-0 items-center justify-center rounded-md"
          style={
            spaceColor
              ? {
                  boxShadow: `0 0 0 1px color-mix(in srgb, ${spaceColor.accent} 38%, transparent)`,
                  backgroundColor: `color-mix(in srgb, ${spaceColor.accent} 14%, transparent)`,
                }
              : undefined
          }
        >
          <ProjectFavicon project={activeSpace} className="size-3.5" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex items-center gap-1.5">
            <span className="truncate text-sm font-semibold leading-tight tracking-tight text-sidebar-foreground">
              {activeSpace.displayName}
            </span>
            {activeSpace.pinned ? (
              <PinIcon className="size-2.5 shrink-0 text-sidebar-muted-foreground/70" aria-hidden />
            ) : null}
          </div>
          {workspacePath ? (
            <div className="truncate text-2xs leading-tight text-sidebar-muted-foreground/75">
              {workspacePath}
            </div>
          ) : null}
        </div>
      </div>

      <div className="flex shrink-0 items-center gap-0.5">
        <SharedTooltipTrigger
          render={
            <Button
              type="button"
              size="icon-xs"
              variant="ghost-muted"
              aria-label={gt("New thread in {project}", { project: activeSpace.displayName })}
              onClick={onNewThread}
              className="size-6"
            >
              <PlusIcon className="size-3.5" />
            </Button>
          }
          label={gt("New thread in {project}", { project: activeSpace.displayName })}
        />

        <Popover open={optionsOpen} onOpenChange={setOptionsOpen}>
          <PopoverTrigger
            render={
              <Button
                type="button"
                size="icon-xs"
                variant="ghost-muted"
                aria-label={gt("Space options for {project}", { project: activeSpace.displayName })}
                className="size-6"
              >
                <EllipsisIcon className="size-3.5" />
              </Button>
            }
          />
          <PopoverPopup align="end" side="bottom" padding="compact" className="w-56">
            <div className="flex flex-col gap-2">
              <div className="flex items-center justify-between px-1">
                <span className="text-2xs font-medium text-muted-foreground">
                  <T>Space theme</T>
                </span>
                {hasCustomColor ? (
                  <button
                    type="button"
                    onClick={() => onSelectColor(null)}
                    className="inline-flex cursor-pointer items-center gap-1 rounded px-1 py-0.5 text-3xs text-muted-foreground transition-colors hover:bg-accent hover:text-foreground"
                  >
                    <RotateCcwIcon className="size-2.5" aria-hidden />
                    <T>Auto</T>
                  </button>
                ) : null}
              </div>

              <div
                role="radiogroup"
                aria-label={gt("Space theme color")}
                className="grid grid-cols-4 gap-2 px-1 py-0.5"
              >
                {ARC_SPACE_COLORS.map((swatch) => {
                  const selected = spaceColor?.id === swatch.id;
                  const swatchLabel = messages(swatch.label);
                  return (
                    <SharedTooltipTrigger
                      key={swatch.id}
                      render={
                        <button
                          type="button"
                          role="radio"
                          aria-checked={selected}
                          aria-label={swatchLabel}
                          onClick={() => onSelectColor(swatch.id)}
                          className={cn(
                            "mx-auto flex size-6 cursor-pointer items-center justify-center rounded-full transition-transform hover:scale-110 focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
                            selected && "ring-2 ring-inset ring-white/90 shadow-xs",
                          )}
                          style={{ backgroundColor: swatch.swatch }}
                        >
                          {selected ? (
                            <CheckIcon
                              className="size-3 text-white drop-shadow-xs"
                              strokeWidth={3}
                            />
                          ) : null}
                        </button>
                      }
                      label={swatchLabel}
                      side="top"
                    />
                  );
                })}
              </div>

              <div className="h-px bg-border" />

              <div className="flex flex-col gap-0.5">
                {canPinSpace ? (
                  <button
                    type="button"
                    onClick={() => {
                      onTogglePinSpace();
                      setOptionsOpen(false);
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
                  >
                    {activeSpace.pinned ? (
                      <>
                        <PinOffIcon className="size-3.5 text-muted-foreground" aria-hidden />
                        <T>Unpin space</T>
                      </>
                    ) : (
                      <>
                        <PinIcon className="size-3.5 text-muted-foreground" aria-hidden />
                        <T>Pin space</T>
                      </>
                    )}
                  </button>
                ) : null}

                {onCleanActiveThreads && activeThreadCount > 0 ? (
                  <button
                    type="button"
                    onClick={() => {
                      onCleanActiveThreads();
                      setOptionsOpen(false);
                    }}
                    className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
                  >
                    <CheckCheckIcon className="size-3.5 text-muted-foreground" aria-hidden />
                    <span>{gt("Clean {count} active", { count: activeThreadCount })}</span>
                  </button>
                ) : null}

                <button
                  type="button"
                  onClick={(event) => {
                    setOptionsOpen(false);
                    onOpenProjectSettings(event);
                  }}
                  className="flex w-full cursor-pointer items-center gap-2 rounded-md px-2 py-1.5 text-left text-xs text-foreground transition-colors hover:bg-accent"
                >
                  <SettingsIcon className="size-3.5 text-muted-foreground" aria-hidden />
                  <T>Project settings</T>
                </button>
              </div>
            </div>
          </PopoverPopup>
        </Popover>
      </div>
    </div>
  );
}

export function SidebarArcSpaceDivider({
  activeThreadCount,
  onCleanActiveThreads,
}: {
  readonly activeThreadCount: number;
  readonly onCleanActiveThreads?: (() => void) | undefined;
}) {
  const gt = useGT();
  return (
    <li
      role="presentation"
      data-arc-space-divider=""
      className="my-1.5 flex list-none items-center gap-2 px-1.5"
    >
      <div className="h-px flex-1 bg-sidebar-border/80" />
      {onCleanActiveThreads && activeThreadCount > 0 ? (
        <SharedTooltipTrigger
          render={
            <button
              type="button"
              onClick={onCleanActiveThreads}
              className="shrink-0 cursor-pointer rounded px-1.5 py-0.5 text-2xs font-medium text-sidebar-muted-foreground/80 transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
            >
              <T>Clean</T>
            </button>
          }
          label={gt("Settle all active threads in this space")}
          side="top"
        />
      ) : null}
    </li>
  );
}

export function SidebarArcNewThreadButton({
  spaceName,
  disabled,
  onClick,
}: {
  readonly spaceName: string | null;
  readonly disabled: boolean;
  readonly onClick: (event: ReactMouseEvent<HTMLElement>) => void;
}) {
  const gt = useGT();
  return (
    <div className="shrink-0 px-2 pb-1.5 pt-1">
      <button
        type="button"
        disabled={disabled}
        onClick={onClick}
        data-arc-new-thread-btn=""
        className={cn(
          "flex h-8 w-full cursor-pointer items-center gap-2 rounded-lg px-2.5 text-xs font-medium text-sidebar-muted-foreground transition-colors",
          "bg-sidebar-control-surface/65 hover:bg-sidebar-row-hover hover:text-sidebar-foreground",
          "disabled:cursor-not-allowed disabled:opacity-45",
        )}
      >
        <PlusIcon className="size-3.5 shrink-0" aria-hidden />
        <span className="truncate">
          {spaceName ? gt("New thread in {project}", { project: spaceName }) : gt("New thread")}
        </span>
      </button>
    </div>
  );
}
