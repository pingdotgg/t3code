import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import type { ReactNode } from "react";
import { cn } from "../../lib/utils";
import { SharedTooltipTrigger } from "../ui/shared-tooltip";
import { SidebarMenuButton, SidebarMenuItem } from "../ui/sidebar";

export type SidebarShortcutIndicator = "warning" | "primary";

export function SidebarShortcut({
  id,
  label,
  children,
  onClick,
  onIntent,
  current,
  indicator,
}: {
  id: string;
  label: string;
  children: ReactNode;
  onClick?: (() => void) | undefined;
  onIntent?: (() => void) | undefined;
  current?: boolean | undefined;
  indicator?: SidebarShortcutIndicator | undefined;
}) {
  const {
    attributes,
    listeners,
    setNodeRef,
    setActivatorNodeRef,
    transform,
    transition,
    isDragging,
  } = useSortable({ id });
  const button = (
    <SidebarMenuButton
      ref={setActivatorNodeRef}
      {...attributes}
      {...listeners}
      aria-label={label}
      aria-current={current ? "page" : undefined}
      isActive={current === true}
      onClick={onClick}
      onPointerEnter={onIntent}
      onFocus={onIntent}
      size="icon"
    >
      {children}
    </SidebarMenuButton>
  );
  return (
    <SidebarMenuItem
      ref={setNodeRef}
      data-shortcut={id}
      className={cn("shrink-0 touch-none select-none", isDragging && "z-10")}
      style={{ transform: CSS.Translate.toString(transform), transition }}
    >
      <div className={cn("relative rounded-md", isDragging && "bg-background shadow-sm")}>
        <SharedTooltipTrigger render={button} label={label} side="top" />
        {indicator ? (
          <span
            aria-hidden="true"
            data-shortcut-indicator={indicator}
            className={cn(
              "pointer-events-none absolute top-1 end-1 size-2 rounded-full ring-2 ring-sidebar",
              indicator === "warning" ? "bg-warning" : "bg-primary",
            )}
          />
        ) : null}
      </div>
    </SidebarMenuItem>
  );
}
