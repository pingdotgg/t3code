import { useGT } from "gt-react";
import { LayersIcon, PlusIcon } from "lucide-react";
import {
  useRef,
  useState,
  type DragEvent,
  type MouseEvent as ReactMouseEvent,
  type WheelEvent,
} from "react";

import { cn, isMacPlatform } from "~/lib/utils";
import type { SidebarProjectSnapshot } from "~/sidebarProjectGrouping";
import { ProjectFavicon } from "../ProjectFavicon";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import {
  formatSpaceWorkspacePath,
  resolveArcSpaceColor,
  type ArcSpaceColorSpec,
} from "./arcSpaces";

export interface ArcSpaceBadgeSummary {
  readonly activeCount: number;
  readonly workingCount: number;
  readonly unreadCount: number;
}

export interface SidebarArcSpaceSwitcherProps {
  readonly spaces: ReadonlyArray<SidebarProjectSnapshot>;
  readonly activeSpaceKey: string | null;
  readonly customColorsByKey: Readonly<Record<string, string>>;
  readonly badgeBySpaceKey: ReadonlyMap<string, ArcSpaceBadgeSummary>;
  readonly onSelectSpace: (spaceKey: string | null) => void;
  readonly onAddSpace: () => void;
  readonly onReorderSpaces: (draggedKey: string, targetKey: string) => void;
  readonly onSpaceContextMenu: (event: ReactMouseEvent, space: SidebarProjectSnapshot) => void;
}

export function SidebarArcSpaceSwitcher({
  spaces,
  activeSpaceKey,
  customColorsByKey,
  badgeBySpaceKey,
  onSelectSpace,
  onAddSpace,
  onReorderSpaces,
  onSpaceContextMenu,
}: SidebarArcSpaceSwitcherProps) {
  const gt = useGT();
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const lastScrolledSpaceKeyRef = useRef<string | null | undefined>(undefined);
  const isMac = typeof navigator !== "undefined" && isMacPlatform(navigator.platform);
  const ctrlGlyph = isMac ? "⌃" : "Ctrl+";
  const [draggedSpaceKey, setDraggedSpaceKey] = useState<string | null>(null);

  const scrollActivePillRef = (button: HTMLButtonElement | null) => {
    if (!button || lastScrolledSpaceKeyRef.current === activeSpaceKey) return;
    lastScrolledSpaceKeyRef.current = activeSpaceKey;
    if (typeof button.scrollIntoView === "function") {
      button.scrollIntoView({ behavior: "smooth", block: "nearest", inline: "nearest" });
    }
  };

  const handleWheel = (event: WheelEvent<HTMLDivElement>) => {
    const container = scrollRef.current;
    if (!container) return;
    if (Math.abs(event.deltaY) > Math.abs(event.deltaX) && event.deltaY !== 0) {
      container.scrollLeft += event.deltaY;
    }
  };

  if (spaces.length === 0) return null;

  return (
    <div
      data-arc-space-switcher=""
      className="relative flex shrink-0 items-center gap-1 border-t border-sidebar-border/70 px-2 py-1.5"
    >
      <div
        ref={scrollRef}
        role="tablist"
        aria-label={gt("Project spaces")}
        onWheel={handleWheel}
        className="arc-space-switcher-scroll flex min-w-0 flex-1 items-center gap-1 overflow-x-auto py-0.5 pr-3"
      >
        <SharedTooltipTrigger
          render={
            <button
              ref={activeSpaceKey === null ? scrollActivePillRef : undefined}
              type="button"
              role="tab"
              aria-selected={activeSpaceKey === null}
              aria-label={gt("All Spaces")}
              data-arc-space-pill="all"
              onClick={() => onSelectSpace(null)}
              className={cn(
                "relative flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-full px-2 text-xs font-medium transition-all duration-150",
                activeSpaceKey === null
                  ? "bg-sidebar-row-active text-sidebar-foreground shadow-xs ring-1 ring-sidebar-border"
                  : "text-sidebar-muted-foreground opacity-75 hover:bg-sidebar-row-hover hover:text-sidebar-foreground hover:opacity-100",
              )}
            >
              <LayersIcon className="size-3.5 shrink-0" aria-hidden />
              {activeSpaceKey === null ? (
                <span className="max-w-20 truncate">{gt("All")}</span>
              ) : null}
            </button>
          }
          label={
            <span className="flex flex-col gap-0.5">
              <span className="font-medium">
                {gt("All Spaces ({shortcut})", { shortcut: `${ctrlGlyph}0` })}
              </span>
              <span className="text-muted-foreground">
                {gt("{count, plural, one {# space} other {# spaces}}", {
                  count: spaces.length,
                })}
              </span>
            </span>
          }
          side="top"
        />

        {spaces.map((space, index) => {
          const isActive = activeSpaceKey === space.projectKey;
          const colorSpec: ArcSpaceColorSpec = resolveArcSpaceColor(space, customColorsByKey);
          const badge = badgeBySpaceKey.get(space.projectKey);
          const hasWorking = (badge?.workingCount ?? 0) > 0;
          const hasUnread = (badge?.unreadCount ?? 0) > 0;
          const shortcutHint = index < 9 ? `${ctrlGlyph}${index + 1}` : null;
          const workspacePath = formatSpaceWorkspacePath(space.workspaceRoot);

          return (
            <SharedTooltipTrigger
              key={space.projectKey}
              render={
                <button
                  ref={isActive ? scrollActivePillRef : undefined}
                  type="button"
                  role="tab"
                  aria-selected={isActive}
                  aria-label={space.displayName}
                  draggable
                  data-arc-space-pill={space.projectKey}
                  data-arc-space-active={isActive ? "true" : "false"}
                  onClick={() => onSelectSpace(space.projectKey)}
                  onDragStart={(event: DragEvent<HTMLButtonElement>) => {
                    setDraggedSpaceKey(space.projectKey);
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData("text/plain", space.projectKey);
                  }}
                  onDragOver={(event: DragEvent<HTMLButtonElement>) => {
                    if (draggedSpaceKey && draggedSpaceKey !== space.projectKey) {
                      event.preventDefault();
                      event.dataTransfer.dropEffect = "move";
                    }
                  }}
                  onDrop={(event: DragEvent<HTMLButtonElement>) => {
                    event.preventDefault();
                    const draggedKey = draggedSpaceKey ?? event.dataTransfer.getData("text/plain");
                    if (draggedKey && draggedKey !== space.projectKey) {
                      onReorderSpaces(draggedKey, space.projectKey);
                    }
                    setDraggedSpaceKey(null);
                  }}
                  onDragEnd={() => setDraggedSpaceKey(null)}
                  onContextMenu={(event) => onSpaceContextMenu(event, space)}
                  className={cn(
                    "relative flex h-7 shrink-0 cursor-grab items-center justify-center gap-1.5 rounded-full transition-all duration-150 active:cursor-grabbing",
                    isActive
                      ? "max-w-36 bg-sidebar-row-active px-2.5 text-xs font-medium text-sidebar-foreground shadow-xs"
                      : "w-7 px-0 text-sidebar-muted-foreground opacity-80 hover:bg-sidebar-row-hover hover:text-sidebar-foreground hover:opacity-100",
                  )}
                  style={
                    isActive
                      ? {
                          boxShadow: `inset 0 0 0 1px color-mix(in srgb, ${colorSpec.accent} 48%, transparent), 0 1px 3px rgb(0 0 0 / 8%)`,
                        }
                      : undefined
                  }
                >
                  <span className="relative flex shrink-0 items-center justify-center">
                    <ProjectFavicon project={space} className="size-3.5" />
                    {!isActive && (hasWorking || hasUnread) ? (
                      <span
                        aria-hidden
                        className={cn(
                          "pointer-events-none absolute -top-1 -right-1 size-1.5 rounded-full ring-1 ring-sidebar",
                          hasWorking && "animate-pulse",
                        )}
                        style={{ backgroundColor: colorSpec.accent }}
                      />
                    ) : null}
                  </span>
                  {isActive ? (
                    <>
                      <span className="min-w-0 truncate">{space.displayName}</span>
                      <span
                        aria-hidden
                        className="size-1.5 shrink-0 rounded-full"
                        style={{ backgroundColor: colorSpec.accent }}
                      />
                    </>
                  ) : null}
                </button>
              }
              label={
                <span className="flex flex-col gap-0.5">
                  <span className="flex items-center gap-1.5 font-medium">
                    <span
                      className="size-2 shrink-0 rounded-full"
                      style={{ backgroundColor: colorSpec.swatch }}
                    />
                    <span>{space.displayName}</span>
                    {shortcutHint ? (
                      <span className="text-muted-foreground">({shortcutHint})</span>
                    ) : null}
                  </span>
                  {workspacePath ? (
                    <span className="text-muted-foreground">{workspacePath}</span>
                  ) : null}
                  {badge && (badge.workingCount > 0 || badge.activeCount > 0) ? (
                    <span className="text-muted-foreground">
                      {badge.workingCount > 0
                        ? gt("{working} working · {active} active", {
                            working: badge.workingCount,
                            active: badge.activeCount,
                          })
                        : gt("{count, plural, one {# active thread} other {# active threads}}", {
                            count: badge.activeCount,
                          })}
                    </span>
                  ) : null}
                </span>
              }
              side="top"
            />
          );
        })}
      </div>

      <SharedTooltipTrigger
        render={
          <button
            type="button"
            aria-label={gt("Add project space")}
            data-arc-add-space=""
            onClick={onAddSpace}
            className="flex size-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-sidebar-muted-foreground transition-colors hover:bg-sidebar-row-hover hover:text-sidebar-foreground"
          >
            <PlusIcon className="size-3.5" aria-hidden />
          </button>
        }
        label={gt("Add project space")}
        side="top"
      />
    </div>
  );
}
