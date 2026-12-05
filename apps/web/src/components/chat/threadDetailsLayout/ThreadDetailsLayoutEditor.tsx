import {
  closestCenter,
  DndContext,
  KeyboardSensor,
  PointerSensor,
  useSensor,
  useSensors,
  type DragEndEvent,
} from "@dnd-kit/core";
import { SortableContext, sortableKeyboardCoordinates } from "@dnd-kit/sortable";
import { T, useGT } from "gt-react";

import { cn } from "../../../lib/utils";
import { Button } from "../../ui/button";
import {
  groupModuleRuns,
  isDefaultLayout,
  moveModule,
  resetLayout,
  setModuleDisplay,
  setModuleShowWhenCollapsed,
  setModuleVisible,
  setShowThreadDetailsByDefault,
  type ThreadDetailsGroupId,
  type ThreadDetailsLayoutConfig,
  type ThreadDetailsModuleId,
} from "./layoutModel";
import { ModuleRow } from "./ModuleRow";
import { ShowThreadDetailsByDefaultControl } from "./ShowThreadDetailsByDefaultControl";

export interface ThreadDetailsLayoutEditorProps {
  readonly value: ThreadDetailsLayoutConfig;
  readonly onChange: (next: ThreadDetailsLayoutConfig) => void;
  readonly onReset?: () => void;
  readonly className?: string;
}

/**
 * Controlled layout editor. It owns no settings and writes no files: the caller supplies
 * `value` from `resolveLayout(stored)` and persists `toStoredLayout(next)` on `onChange`.
 */
export function ThreadDetailsLayoutEditor({
  value,
  onChange,
  onReset,
  className,
}: ThreadDetailsLayoutEditorProps) {
  const gt = useGT();
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 4 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates }),
  );
  const runs = groupModuleRuns(value);
  const isDefault = isDefaultLayout(value);
  const groupTitle = (group: ThreadDetailsGroupId) =>
    group === "workspace" ? gt`Workspace` : gt`Version Control`;
  const handleDragEnd = ({ active, over }: DragEndEvent) => {
    if (over === null || active.id === over.id) return;
    onChange(
      moveModule(
        value,
        String(active.id) as ThreadDetailsModuleId,
        String(over.id) as ThreadDetailsModuleId,
      ),
    );
  };
  return (
    <div className={cn("flex flex-col gap-3", className)} data-thread-details-layout-editor>
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 flex-col gap-0.5">
          <span className="text-sm font-medium text-foreground">
            <T>Thread Details layout</T>
          </span>
          <span className="text-xs leading-relaxed text-muted-foreground">
            <T>
              Drag to reorder. Use the switches to choose what shows and what stays when the card
              collapses.
            </T>
          </span>
        </div>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={isDefault}
          onClick={onReset ?? (() => onChange(resetLayout()))}
        >
          <T>Reset</T>
        </Button>
      </div>

      <ShowThreadDetailsByDefaultControl
        checked={value.showThreadDetailsByDefault}
        onCheckedChange={(checked) => onChange(setShowThreadDetailsByDefault(value, checked))}
      />

      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        onDragEnd={handleDragEnd}
        accessibility={{
          screenReaderInstructions: {
            draggable: gt`To pick up a section, press Space or Enter. Use the arrow keys to move it, Space or Enter to drop it, and Escape to cancel.`,
          },
        }}
      >
        <SortableContext items={[...value.order]} strategy={() => null}>
          <div className="flex flex-col gap-2">
            {runs.map((run) => (
              <section
                key={run.key}
                aria-label={run.group === null ? undefined : groupTitle(run.group)}
                className="flex flex-col gap-0.5 rounded-lg border border-border/60 bg-muted/30 p-1.5"
              >
                {run.group === null ? null : (
                  <h4 className="px-1.5 pt-0.5 text-2xs font-medium tracking-wide text-muted-foreground uppercase">
                    {groupTitle(run.group)}
                  </h4>
                )}
                {run.ids.map((id) => (
                  <ModuleRow
                    key={id}
                    module={value.modules[id]}
                    onVisibleChange={(visible) => onChange(setModuleVisible(value, id, visible))}
                    onShowWhenCollapsedChange={(showWhenCollapsed) =>
                      onChange(setModuleShowWhenCollapsed(value, id, showWhenCollapsed))
                    }
                    onDisplayChange={(display) => onChange(setModuleDisplay(value, id, display))}
                  />
                ))}
              </section>
            ))}
          </div>
        </SortableContext>
      </DndContext>
    </div>
  );
}
