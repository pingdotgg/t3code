import { T } from "gt-react";

import { cn } from "~/lib/utils";

import { EnvironmentMachineIcon } from "../EnvironmentMachineIcon";
import { Button } from "../ui/button";
import { CheckboxMark } from "../ui/checkbox";
import type { ForkUpdateMenuMachine, ForkUpdateMenuRow } from "./forkUpdateMenu.logic";
import { isForkUpdateRowDisabled } from "./forkUpdateMenu.logic";

function ForkUpdateMenuRowButton({
  row,
  selection,
  onToggle,
}: {
  readonly row: ForkUpdateMenuRow;
  readonly selection: ReadonlySet<string>;
  readonly onToggle: (id: string) => void;
}) {
  const checked = selection.has(row.id);
  const disabled = isForkUpdateRowDisabled(selection, row.id);
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onToggle(row.id)}
      className={cn(
        "grid h-8 w-full grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-3 rounded-md px-2.5 text-left outline-none transition-colors",
        disabled ? "cursor-default" : "cursor-pointer hover:bg-accent focus-visible:bg-accent",
      )}
    >
      <span
        className={cn(
          "truncate text-sm text-foreground",
          row.indented && "ps-3.5",
          disabled && "opacity-45",
        )}
      >
        {row.label}
      </span>
      <span
        className={cn(
          "text-right text-xs text-muted-foreground tabular-nums whitespace-nowrap",
          disabled && "opacity-45",
        )}
      >
        {row.detail}
      </span>
      <span className={cn("flex items-center justify-end", disabled && "opacity-40")}>
        <CheckboxMark checked={checked} />
      </span>
    </button>
  );
}

export function ForkUpdateMenu({
  machines,
  selection,
  onToggle,
  onCancel,
  onUpdate,
}: {
  readonly machines: ReadonlyArray<ForkUpdateMenuMachine>;
  readonly selection: ReadonlySet<string>;
  readonly onToggle: (id: string) => void;
  readonly onCancel: () => void;
  readonly onUpdate: () => void;
}) {
  const hasSelection = selection.size > 0;
  return (
    <div className="w-80 overflow-hidden">
      <div className="max-h-[560px] overflow-y-auto px-1.5 pt-1.5 pb-1">
        {machines.map((machine, machineIndex) => (
          <section
            key={machine.environmentId ?? "this-app"}
            className={cn(machineIndex > 0 && "mt-1.5 border-t border-border pt-1.5")}
          >
            <div className="flex items-center gap-2 px-2.5 pt-1 pb-1.5 text-sm font-semibold text-foreground">
              <EnvironmentMachineIcon
                kind={machine.icon}
                className="size-4 text-muted-foreground"
              />
              <span className="truncate">{machine.label}</span>
            </div>
            {machine.t3Rows.length > 0 ? (
              <>
                <div className="px-2.5 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">
                  <T>T3 Code</T>
                </div>
                {machine.t3Rows.map((row) => (
                  <ForkUpdateMenuRowButton
                    key={row.id}
                    row={row}
                    selection={selection}
                    onToggle={onToggle}
                  />
                ))}
              </>
            ) : null}
            {machine.providerRows.length > 0 ? (
              <>
                <div className="px-2.5 pt-1 pb-0.5 text-xs font-medium text-muted-foreground">
                  <T>Providers</T>
                </div>
                {machine.providerRows.map((row) => (
                  <ForkUpdateMenuRowButton
                    key={row.id}
                    row={row}
                    selection={selection}
                    onToggle={onToggle}
                  />
                ))}
              </>
            ) : null}
          </section>
        ))}
      </div>
      <div className="flex gap-2 border-t border-border p-3">
        <Button variant="outline" onClick={onCancel}>
          <T>Cancel</T>
        </Button>
        <Button className="flex-1" disabled={!hasSelection} onClick={onUpdate}>
          <T>Update</T>
        </Button>
      </div>
    </div>
  );
}
