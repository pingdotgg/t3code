import { useSortable } from "@dnd-kit/sortable";
import { CSS } from "@dnd-kit/utilities";
import { useGT, useMessages } from "gt-react";
import { GripVerticalIcon } from "lucide-react";

import { cn } from "../../../lib/utils";
import { Switch } from "../../ui/switch";
import type { ModuleDisplay, ThreadDetailsModuleLayout } from "./layoutModel";
import { ModuleDisplayPopover } from "./ModuleDisplayPopover";

export interface ModuleRowProps {
  readonly module: ThreadDetailsModuleLayout;
  readonly onVisibleChange: (visible: boolean) => void;
  readonly onShowWhenCollapsedChange: (showWhenCollapsed: boolean) => void;
  readonly onDisplayChange: (display: ModuleDisplay) => void;
}

/** One sortable module with a visibility switch, a collapsed-panel switch, and its display popover. */
export function ModuleRow({
  module,
  onVisibleChange,
  onShowWhenCollapsedChange,
  onDisplayChange,
}: ModuleRowProps) {
  const gt = useGT();
  const m = useMessages();
  const { attributes, listeners, setNodeRef, setActivatorNodeRef, transform, isDragging } =
    useSortable({ id: module.id });
  const name = m(module.label);
  const group =
    module.group === "workspace"
      ? gt`Workspace`
      : module.group === "versionControl"
        ? gt`Version Control`
        : null;
  return (
    <div
      ref={setNodeRef}
      style={{ transform: CSS.Transform.toString(transform), opacity: isDragging ? 0.5 : 1 }}
      data-layout-module={module.id}
      className={cn(
        "flex min-h-9 items-center gap-2 rounded-md px-1.5 py-1",
        "has-[[data-slot=switch][data-focused]]:bg-accent/40 hover:bg-muted/50",
      )}
    >
      <button
        type="button"
        ref={setActivatorNodeRef}
        {...attributes}
        {...listeners}
        aria-label={gt`Move ${{ name }}`}
        className="flex size-6 shrink-0 cursor-grab touch-none items-center justify-center rounded-sm text-muted-foreground outline-none hover:text-foreground focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring active:cursor-grabbing"
      >
        <GripVerticalIcon className="size-3.5" aria-hidden />
      </button>
      <span className="min-w-0 flex-1 truncate text-xs text-foreground">{name}</span>
      {group ? <span className="shrink-0 text-2xs text-muted-foreground">{group}</span> : null}
      <Switch
        size="sm"
        checked={module.visible}
        onCheckedChange={onVisibleChange}
        aria-label={gt`Show ${{ name }}`}
      />
      <Switch
        size="sm"
        checked={module.showWhenCollapsed}
        onCheckedChange={onShowWhenCollapsedChange}
        disabled={!module.visible}
        aria-label={gt`Show ${{ name }} when collapsed`}
      />
      <ModuleDisplayPopover
        module={module}
        onDisplayChange={onDisplayChange}
        disabled={!module.visible}
      />
    </div>
  );
}
